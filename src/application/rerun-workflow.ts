import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { Ajv2020, type AnySchema } from "ajv/dist/2020.js";
import { LocalIntakeStorage } from "../adapters/storage/local-intake-storage.js";
import { ProcessArtifactValidator } from "../adapters/validation/process-artifact-validator.js";
import { executeWorkflow, validateOutputSet, type CapturedInputs, type DefinitionContext, type Node, type OutputArtifact } from "../core/execute-workflow.js";
import type { IntakeStorage, RunFiles } from "../core/ports/intake-storage.js";
import { parsePricingSnapshot } from "../core/pricing-snapshot.js";
import { NodulusError } from "../core/shared/nodulus-error.js";
import type { ApplicationRunResult, ProviderPort, RunWorkflowDependencies } from "./run-workflow.js";

export type RerunWorkflowRequest = { projectRoot: string; runId: string; fromNodeId: string; confirmed: boolean; model?: string };

type SourceCheckpoint = { schemaVersion: number; engineVersion: string; runId: string; status: string; activeNode: string | null; completedNodes: string[]; attempt?: number; error?: { code?: string }; pendingKind?: string; pendingNodeId?: string; requestId?: string };
type SavedEvent = { event: string; runId: string; nodeId?: string; attempt?: number; requestId?: string; code?: string; error?: { code?: string }; artifactNames?: string[]; valid?: boolean; validationRef?: string; callId?: string; operation?: string; failed?: boolean; sourceRunId?: string; fromNodeId?: string; reusedNodes?: string[]; prefixDigests?: Record<string, string> };
type RerunLineage = { sourceRunId: string; fromNodeId: string; reusedNodes: string[]; prefixDigests: Record<string, string> };
type SavedReference = { path: string; mode: "snapshot" | "workspace"; sha256: string; content?: string };
type SourceSnapshot = { workflowId: string; inputs: CapturedInputs; prefix: string[]; files: RunFiles };

const engineVersion = "1.0.0";
const safeId = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

/** Fork stable saved results and hand off the selected suffix to the ordinary executor. */
export async function rerunWorkflow(
  request: RerunWorkflowRequest,
  provider: ProviderPort,
  dependencies: RunWorkflowDependencies = {},
): Promise<ApplicationRunResult> {
  if (!request.confirmed) {
    throw new NodulusError("RERUN_CONFIRMATION_REQUIRED", "Rerun requires explicit --confirm because workflow nodes may have side effects.");
  }
  const storage = dependencies.storage ?? new LocalIntakeStorage();
  const { projectRoot, fromNodeId, runId: sourceRunId } = request;
  if (request.model !== undefined && (request.model.startsWith("-") || request.model.trim() === "" || request.model !== request.model.trim() || request.model.split("").some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127))) {
    throw new NodulusError("RERUN_MODEL_INVALID", "Rerun model must be a non-empty model identifier, not an option or padded value.");
  }
  if (!storage.acquireRunLock) throw unsupported("Rerun requires storage with exclusive run-lock support.");
  const snapshot = await captureSource(request, storage);
  if (request.model !== undefined) {
    const context = JSON.parse(snapshot.files["context/definitions.json"]!) as DefinitionContext;
    const selected = context.nodes.find(({ id }) => id === fromNodeId);
    if (!selected) throw new NodulusError("RERUN_NODE_UNKNOWN", `Node '${fromNodeId}' is not in the captured workflow.`);
    const sourceProfile = context.providerProfiles[selected.providerProfile];
    if (!sourceProfile) throw damaged(`Captured provider profile for '${fromNodeId}' is unavailable.`);
    let profileId = `rerun-${fromNodeId}`;
    for (let n = 2; Object.hasOwn(context.providerProfiles, profileId); n++) profileId = `rerun-${fromNodeId}-${n}`;
    context.providerProfiles[profileId] = { ...sourceProfile, model: request.model };
    selected.providerProfile = profileId;
    snapshot.files["context/definitions.json"] = json(context);
  }
  const runId = randomUUID();
  const prefixDigests = Object.fromEntries(Object.entries(snapshot.files)
    .filter(([file]) => file.startsWith("nodes/") && file.includes("/artifacts/"))
    .map(([file, contents]) => [file, createHash("sha256").update(contents).digest("hex")]));
  const lineage = { sourceRunId, fromNodeId, reusedNodes: snapshot.prefix, prefixDigests };
  const files: RunFiles = {
    ...snapshot.files,
    "context/rerun.json": json(lineage),
    "events.jsonl": `${JSON.stringify({ event: "run.rerun.created", runId, ...lineage, sequence: 1, timestamp: new Date().toISOString() })}\n`,
    // Not resumable until the ordinary executor has published a real pending request.
    // Publish a non-running state first: a failed lock claim must not leave a
    // child that appears to have an interrupted provider call.
    "run.json": json({ schemaVersion: 1, engineVersion, runId, phase: "execution", status: "created", activeNode: null, completedNodes: snapshot.prefix, attempt: 0 }),
  };
  const runDirectory = await storage.createRun(projectRoot, runId, files);
  const lock = await storage.acquireRunLock!(projectRoot, runId);
  try {
    await storage.writeRunFiles(projectRoot, runId, { "run.json": json({ schemaVersion: 1, engineVersion, runId, phase: "execution", status: "running", activeNode: fromNodeId, completedNodes: snapshot.prefix, attempt: 0 }) });
    return await executeWorkflow(
      { projectRoot, cwd: projectRoot, workflow: snapshot.workflowId, sources: [{ kind: "inline", text: snapshot.inputs.request }] },
      { runId, runDirectory }, provider, storage, new ProcessArtifactValidator(),
      { startNodeId: fromNodeId, completedNodes: snapshot.prefix, callerInputs: snapshot.inputs.callerInputs },
    );
  } finally {
    await lock?.release();
  }
}

async function captureSource(request: RerunWorkflowRequest, storage: IntakeStorage, ancestors: readonly string[] = []): Promise<SourceSnapshot> {
  const { projectRoot, runId, fromNodeId } = request;
  if (ancestors.includes(runId) || ancestors.length >= 32) throw damaged("Rerun lineage is circular or exceeds the verification depth limit.");
  const lock = await storage.acquireRunLock!(projectRoot, runId);
  const read = (file: string) => storage.readRunFile(projectRoot, runId, file);
  try {
    const checkpoint = JSON.parse(await read("run.json")) as SourceCheckpoint;
    const settled = checkpoint.status === "success" || checkpoint.status === "error" || checkpoint.status === "needs_input";
    if (checkpoint.schemaVersion !== 1 || checkpoint.engineVersion !== engineVersion || !settled) {
      throw unsupported("Only settled schema-1 sequential runs on the current engine can be rerun.");
    }
    if (checkpoint.runId === runId && checkpoint.status === "needs_input" && checkpoint.pendingKind === "caller_inputs") {
      throw unsupported("Caller-input pauses cannot be rerun; provide answers with resume.");
    }
    if (checkpoint.runId !== runId || (checkpoint.status === "success" && checkpoint.activeNode !== null) ||
        (checkpoint.status === "error" && typeof checkpoint.activeNode !== "string") ||
        (checkpoint.status === "needs_input" && (checkpoint.pendingKind !== "node" || typeof checkpoint.activeNode !== "string" || checkpoint.pendingNodeId !== checkpoint.activeNode || typeof checkpoint.requestId !== "string"))) {
      throw damaged("The saved checkpoint and terminal result do not establish a settled run.");
    }
    let pending: { id?: string; questions?: unknown; answerContract?: unknown } | undefined;
    if (checkpoint.status === "needs_input") {
      pending = JSON.parse(await read("pending/request.json")) as NonNullable<typeof pending>;
      if (pending.id !== checkpoint.requestId || !Array.isArray(pending.questions) || !pending.questions.length || pending.answerContract === undefined ||
          (await exists(read, `answers/${checkpoint.requestId}.json`)) || !Number.isSafeInteger(checkpoint.attempt) || checkpoint.attempt! < 1 ||
          !(await exists(read, `nodes/${checkpoint.activeNode}/attempt-${String(checkpoint.attempt).padStart(3, "0")}/result.json`))) {
        throw damaged("The pending request does not establish an unanswered settled node pause.");
      }
    } else {
      const result = JSON.parse(await read("result.json")) as { runId?: string; status?: string; error?: { code?: string }; artifacts?: unknown };
      if (result.runId !== runId || result.status !== checkpoint.status || (result.status === "success" && !Array.isArray(result.artifacts)) ||
          (result.status === "error" && (typeof result.error?.code !== "string" || (checkpoint.error?.code !== undefined && result.error.code !== checkpoint.error.code)))) {
        throw damaged("The saved terminal result does not match the run checkpoint.");
      }
    }
    const files: RunFiles = {};
    for (const file of ["context/definitions.json", "inputs.json", "references.json", "request.md"]) files[file] = await read(file);
    const context = JSON.parse(files["context/definitions.json"]) as DefinitionContext & { schemaVersion: number; engineVersion: string };
    if (context.schemaVersion !== 1 || context.engineVersion !== engineVersion || context.workflow.feedbackRouting !== undefined) {
      throw unsupported("Rerun currently supports schema-1 sequential runs without feedback routing.");
    }
    const ordered = context.workflow.nodes;
    const acceptedPrefix = checkpoint.completedNodes;
    if (!isSafeId(context.workflow.id) || !Array.isArray(ordered) || new Set(ordered).size !== ordered.length ||
        !Array.isArray(context.nodes) || !isDeepStrictEqual(context.nodes.map(({ id }) => id), ordered) ||
        !Array.isArray(acceptedPrefix) || acceptedPrefix.some((id, index) => id !== ordered[index]) ||
        (checkpoint.status === "success" && !isDeepStrictEqual(acceptedPrefix, ordered)) ||
        ((checkpoint.status === "error" || checkpoint.status === "needs_input") && checkpoint.activeNode !== ordered[acceptedPrefix.length])) {
      throw damaged("The saved workflow, node definitions and completed-node order disagree.");
    }
    for (const node of context.nodes) validateCapturedNode(projectRoot, node);
    const start = ordered.indexOf(fromNodeId);
    if (start === -1) throw new NodulusError("RERUN_NODE_UNKNOWN", `Node '${fromNodeId}' is not in the captured workflow.`);
    if (start > acceptedPrefix.length) {
      throw new NodulusError("RERUN_PREREQUISITE_UNACCEPTED", `Cannot rerun '${fromNodeId}' before its preceding workflow nodes have been accepted.`);
    }
    const inputs = JSON.parse(files["inputs.json"]) as CapturedInputs;
    if (typeof inputs.request !== "string" || files["request.md"] !== inputs.request || !Array.isArray(inputs.instructions) ||
        inputs.instructions.some((item) => typeof item.path !== "string" || typeof item.content !== "string")) {
      throw damaged("Captured request or instructions are invalid.");
    }
    const suffix = context.nodes.slice(start);
    const schemaValidator = new Ajv2020({ strict: false });
    const compiledContracts = new Set<string>();
    for (const node of suffix) {
      for (const { contract } of node.expectedOutputs) {
        if (!isSafeId(contract) || !Object.hasOwn(context.contracts, contract)) {
          throw damaged(`A captured output contract for '${node.id}' is missing.`);
        }
        if (!compiledContracts.has(contract)) {
          schemaValidator.compile(context.contracts[contract] as AnySchema);
          compiledContracts.add(contract);
        }
      }
      for (const instruction of node.instructions) {
        const captured = inputs.instructions.find((item) => path.resolve(projectRoot, item.path) === path.resolve(projectRoot, instruction));
        if (!captured || typeof captured.content !== "string") throw damaged(`Captured instruction '${instruction}' for '${node.id}' is unavailable.`);
      }
      if (!isSafeId(node.providerProfile) || !context.providerProfiles || !context.providerProfiles[node.providerProfile] ||
          !node.inputs || typeof node.inputs !== "object" || Array.isArray(node.inputs) || !Array.isArray(node.expectedOutputs)) {
        throw damaged(`Captured definition for '${node.id}' is incomplete.`);
      }
      for (const [name, mapping] of Object.entries(node.inputs)) {
        if (!isSafeId(name) || !mapping || typeof mapping !== "object" || Array.isArray(mapping) ||
            typeof (mapping as { from?: unknown }).from !== "string") throw damaged(`Captured input mapping for '${node.id}' is invalid.`);
      }
    }
    const events = (await read("events.jsonl")).split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as SavedEvent);
    if (events.some(({ event }) => event === "run.resumed")) {
      throw unsupported("Sources with previously submitted clarification answers are not yet supported.");
    }
    const inheritance = events.filter(({ event }) => event === "run.rerun.created");
    const inherited = inheritance[0];
    let reusedCount = 0;
    if (inheritance.length > 0) {
      if (inheritance.length !== 1 || inherited !== events[0]) throw damaged("Rerun creation evidence is inconsistent.");
      const lineage = JSON.parse(await read("context/rerun.json")) as RerunLineage;
      if (!isSafeId(lineage.sourceRunId) || !isSafeId(lineage.fromNodeId) || !Array.isArray(lineage.reusedNodes) ||
          !lineage.prefixDigests || lineage.sourceRunId !== inherited.sourceRunId || lineage.fromNodeId !== inherited.fromNodeId ||
          !isDeepStrictEqual(lineage.reusedNodes, inherited.reusedNodes) || !isDeepStrictEqual(lineage.prefixDigests, inherited.prefixDigests) ||
          lineage.reusedNodes.length > acceptedPrefix.length || lineage.reusedNodes.some((node, index) => node !== acceptedPrefix[index]) ||
          ordered[lineage.reusedNodes.length] !== lineage.fromNodeId) {
        throw damaged("Rerun lineage does not match the captured workflow and accepted nodes.");
      }
      const parent = await captureSource({ ...request, runId: lineage.sourceRunId, fromNodeId: lineage.fromNodeId }, storage, [...ancestors, runId]);
      if (parent.workflowId !== context.workflow.id || !isDeepStrictEqual(parent.prefix, lineage.reusedNodes)) throw damaged("Rerun lineage does not match its source run.");
      const parentContext = JSON.parse(parent.files["context/definitions.json"]!) as DefinitionContext;
      const childInheritedNodes = context.nodes.slice(0, lineage.reusedNodes.length);
      const parentInheritedNodes = parentContext.nodes.slice(0, lineage.reusedNodes.length);
      if (!isDeepStrictEqual(childInheritedNodes.map(({ id, inputs, expectedOutputs }) => ({ id, inputs, expectedOutputs })), parentInheritedNodes.map(({ id, inputs, expectedOutputs }) => ({ id, inputs, expectedOutputs }))) ||
          !isDeepStrictEqual(context.contracts, parentContext.contracts)) throw damaged("Inherited output declarations or contracts drifted from the accepted source.");
      const inheritedFiles = Object.keys(parent.files).filter((file) => file.startsWith("nodes/") && file.includes("/artifacts/"));
      if (!isDeepStrictEqual(inheritedFiles.sort(), Object.keys(lineage.prefixDigests).sort())) throw damaged("Rerun lineage artifact list does not match its source run.");
      for (const file of inheritedFiles) {
        const bytes = await read(file);
        if (bytes !== parent.files[file] || createHash("sha256").update(bytes).digest("hex") !== lineage.prefixDigests[file]) throw damaged("An inherited artifact does not match its accepted source.");
        if (ordered.slice(0, start).some((node) => file.startsWith(`nodes/${node}/artifacts/`))) files[file] = bytes;
      }
      reusedCount = lineage.reusedNodes.length;
    }
    const successes = events.filter(({ event }) => event === "node.succeeded");
    if (events.some(({ runId: owner }) => owner !== runId) || !isDeepStrictEqual(successes.map(({ nodeId }) => nodeId), acceptedPrefix.slice(reusedCount))) {
      throw damaged("Saved events do not establish the accepted ordered prefix.");
    }
    if (checkpoint.status === "error") {
      const terminalIndex = events.length - 1;
      const failedEvent = events[terminalIndex];
      const active = ordered[acceptedPrefix.length];
      const terminalMatches = failedEvent?.event === "run.failed" ? failedEvent.code === checkpoint.error?.code : failedEvent?.event === "node.error" && failedEvent.nodeId === active;
      const terminalResult = JSON.parse(await read("result.json")) as { error?: { code?: string } };
      const eventCodeMatches = failedEvent?.event === "run.failed" || failedEvent?.error?.code === terminalResult.error?.code;
      if (failedEvent?.runId !== runId || checkpoint.activeNode !== active || !terminalMatches || !eventCodeMatches || typeof terminalResult.error?.code !== "string" ||
          (checkpoint.error?.code !== undefined && checkpoint.error.code !== terminalResult.error.code) ||
          (checkpoint.attempt !== undefined && (!Number.isSafeInteger(checkpoint.attempt) || checkpoint.attempt < 0))) {
        throw damaged("Saved terminal event and active node do not establish the settled failure.");
      }
      if (checkpoint.attempt !== undefined && checkpoint.attempt > 0) {
        const attemptResult = JSON.parse(await read(`nodes/${active}/attempt-${String(checkpoint.attempt).padStart(3, "0")}/result.json`)) as { status?: string; error?: { code?: string } };
        if (!events.some(({ event, nodeId, attempt }) => event === "node.started" && nodeId === active && attempt === checkpoint.attempt) ||
            attemptResult.status !== "error" || attemptResult.error?.code !== terminalResult.error.code) {
          throw damaged("Saved attempt evidence does not establish the terminal node failure.");
        }
      }
    }
    if (checkpoint.status === "needs_input") {
      const pauseIndex = events.findIndex(({ event, nodeId, requestId }) => event === "node.needs_input" && nodeId === checkpoint.activeNode && requestId === checkpoint.requestId);
      const startedIndex = events.findIndex(({ event, nodeId, attempt }) => event === "node.started" && nodeId === checkpoint.activeNode && attempt === checkpoint.attempt);
      const pausedResult = JSON.parse(await read(`nodes/${checkpoint.activeNode}/attempt-${String(checkpoint.attempt).padStart(3, "0")}/result.json`)) as { status?: string; request?: { id?: string } };
      if (pauseIndex !== events.length - 1 || startedIndex < 0 || startedIndex >= pauseIndex || pausedResult.status !== "needs_input" || !isDeepStrictEqual(pausedResult.request, pending)) {
        throw damaged("Saved events and the exact attempt outcome do not establish the paused node after the accepted prefix.");
      }
    }
    await validateReferences(projectRoot, JSON.parse(files["references.json"]) as SavedReference[], storage);
    try {
      const pricing = await read("pricing.json");
      parsePricingSnapshot(pricing);
      files["pricing.json"] = pricing;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    for (const [index, node] of context.nodes.slice(reusedCount, start).entries()) {
      await capturePrefixNode(read, events, successes[index], node, context.contracts, files);
    }
    return { workflowId: context.workflow.id, inputs, prefix: ordered.slice(0, start), files };
  } catch (error) {
    if (error instanceof NodulusError) throw error;
    throw damaged("Required source evidence is unavailable or malformed.");
  } finally {
    await lock?.release();
  }
}

async function capturePrefixNode(
  read: (file: string) => Promise<string>, events: SavedEvent[], succeeded: SavedEvent, node: Node,
  contracts: DefinitionContext["contracts"], files: RunFiles,
): Promise<void> {
  const attempts = events.filter(({ event, nodeId }) => event === "node.started" && nodeId === node.id);
  const attempt = attempts[0]?.attempt;
  if (attempts.length !== 1 || typeof attempt !== "number" || !Number.isSafeInteger(attempt) || attempt < 1 ||
      events.indexOf(attempts[0]) >= events.indexOf(succeeded) ||
      !Array.isArray(succeeded.artifactNames) || !isDeepStrictEqual([...succeeded.artifactNames].sort(), node.expectedOutputs.map(({ name }) => name).sort())) {
    throw damaged(`Accepted attempt evidence for '${node.id}' is inconsistent.`);
  }
  const root = `nodes/${node.id}`;
  const validationEvents = events.filter((event) => event.event === "node.validation.completed" && event.nodeId === node.id && event.attempt === attempt);
  if (validationEvents.length !== 1 || validationEvents[0].valid !== true ||
      validationEvents[0].validationRef !== `${root}/attempt-${String(attempt).padStart(3, "0")}/validation.json` ||
      events.indexOf(validationEvents[0]) <= events.indexOf(attempts[0]) || events.indexOf(validationEvents[0]) >= events.indexOf(succeeded)) {
    throw damaged(`Successful validation evidence for '${node.id}' is missing or inconsistent.`);
  }
  const validation = JSON.parse(await read(validationEvents[0].validationRef)) as {
    valid?: unknown; outcome?: unknown; validators?: Array<{ name: string; valid: boolean; errors: string[] }>;
  };
  const invocation = JSON.parse(await read(`${root}/attempt-${String(attempt).padStart(3, "0")}/invocation.json`)) as { nodeId?: unknown; attempt?: unknown; callId?: unknown };
  if (validation.valid !== true || validation.outcome !== "success" || invocation.nodeId !== node.id || invocation.attempt !== attempt ||
      typeof invocation.callId !== "string" || validationEvents[0].callId !== invocation.callId) {
    throw damaged(`Successful validation linkage for '${node.id}' is inconsistent.`);
  }
  const physicalEvents = events.filter((event) => event.callId === invocation.callId && (event.event === "provider.call.started" || event.event === "provider.call.completed"));
  if (physicalEvents.length !== 2 || physicalEvents.some((event) => event.nodeId !== node.id || event.attempt !== attempt || event.operation !== "invoke") ||
      physicalEvents[0].event !== "provider.call.started" || physicalEvents[1].event !== "provider.call.completed" || physicalEvents[1].failed !== false ||
      events.indexOf(physicalEvents[0]) <= events.indexOf(attempts[0]) || events.indexOf(physicalEvents[1]) >= events.indexOf(validationEvents[0])) {
    throw damaged(`Completed provider call evidence for '${node.id}' is inconsistent.`);
  }
  const expectedValidators = node.expectedOutputs.filter(({ validator }) => validator !== undefined).map(({ name }) => name).sort();
  if (!Array.isArray(validation.validators) || validation.validators.some((verdict) => !verdict || verdict.valid !== true ||
      !Array.isArray(verdict.errors) || verdict.errors.some((error) => typeof error !== "string")) ||
      !isDeepStrictEqual(validation.validators.map(({ name }) => name).sort(), expectedValidators)) {
    throw damaged(`Saved validator verdicts for '${node.id}' are missing or inconsistent.`);
  }
  const payload = JSON.parse(await read(`${root}/attempt-${String(attempt).padStart(3, "0")}/result.json`)) as { status: string; artifacts: OutputArtifact[] };
  if (payload.status !== "success" || !Array.isArray(payload.artifacts) || !validateOutputSet(payload.artifacts, node.expectedOutputs, contracts).valid) {
    throw damaged(`Saved successful payload for '${node.id}' does not match its output contract.`);
  }
  for (const { name } of node.expectedOutputs) {
    const file = `${root}/artifacts/${name}.json`;
    const bytes = await read(file);
    if (!isDeepStrictEqual(JSON.parse(bytes), payload.artifacts.find((artifact) => artifact.name === name))) {
      throw damaged(`Materialized output '${node.id}.${name}' differs from its accepted payload.`);
    }
    files[file] = bytes;
  }
}

function validateCapturedNode(projectRoot: string, node: Node): void {
  if (!node || typeof node !== "object" || !isSafeId(node.id) || !Array.isArray(node.instructions) ||
      node.instructions.some((instruction) => typeof instruction !== "string") || !isSafeId(node.providerProfile) ||
      !node.inputs || typeof node.inputs !== "object" || Array.isArray(node.inputs) || !Array.isArray(node.expectedOutputs) || node.expectedOutputs.some(({ name, validator }) =>
    !isSafeId(name) || (validator !== undefined && (typeof validator !== "string" || validator.trim() === "" ||
      path.isAbsolute(validator) || validator.split(/[\\/]/).includes("..") || !insideProject(projectRoot, path.resolve(projectRoot, validator)))))) {
    throw damaged("Captured node identifiers or validator paths are invalid.");
  }
}

async function validateReferences(projectRoot: string, references: SavedReference[], storage: IntakeStorage): Promise<void> {
  if (!Array.isArray(references)) throw damaged("Captured references are invalid.");
  for (const reference of references) {
    if (typeof reference.path !== "string" || !path.isAbsolute(reference.path) || !insideProject(projectRoot, reference.path) ||
        !["snapshot", "workspace"].includes(reference.mode) || !/^[0-9a-f]{64}$/.test(reference.sha256)) {
      throw damaged("A captured reference has an invalid path, mode or digest.");
    }
    const contents = reference.mode === "workspace" ? await storage.readUtf8(reference.path) : reference.content;
    if (typeof contents !== "string" || createHash("sha256").update(contents).digest("hex") !== reference.sha256) {
      throw damaged("A captured reference changed since the original run.");
    }
  }
}

async function exists(read: (file: string) => Promise<string>, file: string): Promise<boolean> {
  try { await read(file); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}

function isSafeId(value: unknown): value is string { return typeof value === "string" && safeId.test(value); }

function insideProject(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function damaged(message: string): NodulusError { return new NodulusError("RERUN_SOURCE_DAMAGED", message); }
function unsupported(message: string): NodulusError { return new NodulusError("RERUN_SOURCE_UNSUPPORTED", message); }
