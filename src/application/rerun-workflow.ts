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

export type RerunWorkflowRequest = { projectRoot: string; runId: string; fromNodeId: string; confirmed: boolean };

type SourceCheckpoint = { schemaVersion: number; engineVersion: string; runId: string; status: string; activeNode: string | null; completedNodes: string[] };
type SavedEvent = { event: string; runId: string; nodeId?: string; attempt?: number; artifactNames?: string[]; valid?: boolean; validationRef?: string; callId?: string };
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
  const snapshot = await captureSource(request, storage);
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
  const lock = await storage.acquireRunLock?.(projectRoot, runId);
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

async function captureSource(request: RerunWorkflowRequest, storage: IntakeStorage): Promise<SourceSnapshot> {
  const { projectRoot, runId, fromNodeId } = request;
  const lock = await storage.acquireRunLock?.(projectRoot, runId);
  const read = (file: string) => storage.readRunFile(projectRoot, runId, file);
  try {
    const checkpoint = JSON.parse(await read("run.json")) as SourceCheckpoint;
    if (checkpoint.schemaVersion !== 1 || checkpoint.engineVersion !== engineVersion || checkpoint.status !== "success") {
      throw unsupported("Only settled successful schema-1 sequential runs on the current engine can be rerun.");
    }
    const result = JSON.parse(await read("result.json")) as { runId?: string; status?: string; artifacts?: unknown };
    if (checkpoint.runId !== runId || checkpoint.activeNode !== null || result.runId !== runId || result.status !== "success" || !Array.isArray(result.artifacts)) {
      throw damaged("The saved checkpoint and terminal result do not establish a completed run.");
    }
    const files: RunFiles = {};
    for (const file of ["context/definitions.json", "inputs.json", "references.json", "request.md"]) files[file] = await read(file);
    const context = JSON.parse(files["context/definitions.json"]) as DefinitionContext & { schemaVersion: number; engineVersion: string };
    if (context.schemaVersion !== 1 || context.engineVersion !== engineVersion || context.workflow.feedbackRouting !== undefined) {
      throw unsupported("Rerun currently supports schema-1 sequential runs without feedback routing.");
    }
    const ordered = context.workflow.nodes;
    if (!isSafeId(context.workflow.id) || !Array.isArray(ordered) || new Set(ordered).size !== ordered.length ||
        !Array.isArray(context.nodes) || !isDeepStrictEqual(context.nodes.map(({ id }) => id), ordered) ||
        !isDeepStrictEqual(checkpoint.completedNodes, ordered)) {
      throw damaged("The saved workflow, node definitions and completed-node order disagree.");
    }
    for (const node of context.nodes) validateCapturedNode(projectRoot, node);
    const start = ordered.indexOf(fromNodeId);
    if (start === -1) throw new NodulusError("RERUN_NODE_UNKNOWN", `Node '${fromNodeId}' is not in the captured workflow.`);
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
    if (events.some(({ event }) => event === "run.resumed" || event === "run.rerun.created")) {
      throw unsupported("The source must be an original run that completed without clarification.");
    }
    const successes = events.filter(({ event }) => event === "node.succeeded");
    if (events.some(({ runId: owner }) => owner !== runId) || !isDeepStrictEqual(successes.map(({ nodeId }) => nodeId), ordered)) {
      throw damaged("Saved events do not establish ordered successful node execution.");
    }
    await validateReferences(projectRoot, JSON.parse(files["references.json"]) as SavedReference[], storage);
    try {
      const pricing = await read("pricing.json");
      parsePricingSnapshot(pricing);
      files["pricing.json"] = pricing;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    for (const [index, node] of context.nodes.slice(0, start).entries()) {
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
      validationEvents[0].validationRef !== `${root}/attempt-${String(attempt).padStart(3, "0")}/validation.json`) {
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

function isSafeId(value: unknown): value is string { return typeof value === "string" && safeId.test(value); }

function insideProject(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function damaged(message: string): NodulusError { return new NodulusError("RERUN_SOURCE_DAMAGED", message); }
function unsupported(message: string): NodulusError { return new NodulusError("RERUN_SOURCE_UNSUPPORTED", message); }
