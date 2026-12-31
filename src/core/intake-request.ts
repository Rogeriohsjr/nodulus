import { createHash, randomUUID } from "node:crypto";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { AnySchema } from "ajv";
import path from "node:path";
import { parseProjectSettings, type ProjectSettings } from "./project-settings.js";
import { inputMappingError } from "./workflow-mapping.js";
import type { IntakeStorage, RunFiles } from "./ports/intake-storage.js";
import { NodulusError } from "./shared/nodulus-error.js";
import { createPricingSnapshot } from "./pricing-snapshot.js";
import type { PricingSnapshot } from "./cost-estimate.js";
import { feedbackRoutingSchema, validateFeedbackRouting, validateFeedbackRuntimeInputs, type FeedbackRoutingDefinition } from "./feedback-definition.js";
import { validateGraphDefinition, validateGraphOutputs } from "./workflow-graph.js";
import { compileWorkflowComposition, type CompositionManifest } from "./workflow-composition.js";

export type RequestSource =
  | { kind: "inline"; text: string }
  | { kind: "file"; path: string }
  | { kind: "stdin"; text: string };

export type IntakeRequest = {
  projectRoot: string;
  cwd: string;
  workflow: string;
  sources: RequestSource[];
  referencesFile?: string;
  callerInputs?: Record<string, unknown>;
};

export type IntakeResult = { runId: string; runDirectory: string };

type WorkflowDefinition = { schemaVersion: 1; id: string; nodes: string[]; inputs?: Record<string, { contract: string }>; feedbackRouting?: FeedbackRoutingDefinition };
type NodeDefinition = {
  schemaVersion: 1;
  id: string;
  providerProfile: string;
  instructions: string[];
  inputs: Record<string, unknown>;
  expectedOutputs: Array<{ name: string; contract: string; validator?: string; validatorTimeoutMs?: number }>;
};
type ResolvedReference = { path: string; mode: "snapshot" | "workspace"; sha256: string; content?: string };
type ResolvedProviderProfile = {
  kind?: "codex" | "cursor" | "opencode" | "claude";
  enabled: boolean;
  executable: string;
  model?: string;
  timeout?: number;
  timeoutMs?: number;
  capabilities?: string[];
  sandbox?: "read-only" | "workspace-write";
  reasoningEffort?: "minimal" | "low" | "medium" | "high" | "xhigh";
  maxTurns?: number;
  maxBudgetUsd?: number;
  tools?: string;
  safeMode?: boolean;
};

const idPattern = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const requestContractSchema = { type: "string", minLength: 1 };

export const workflowDefinitionSchema = {
  type: "object",
  required: ["schemaVersion", "id", "nodes"],
  properties: {
    schemaVersion: { const: 1 },
    id: { type: "string", minLength: 1 },
    nodes: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
    inputs: {
      type: "object",
      additionalProperties: {
        type: "object",
        required: ["contract"],
        properties: { contract: { type: "string", minLength: 1 } },
        additionalProperties: false,
      },
    },
    feedbackRouting: feedbackRoutingSchema,
  },
  additionalProperties: false,
};

export const nodeDefinitionSchema = {
  type: "object",
  required: ["schemaVersion", "id", "providerProfile", "instructions", "inputs", "expectedOutputs"],
  properties: {
    schemaVersion: { const: 1 },
    id: { type: "string", minLength: 1 },
    providerProfile: { type: "string", minLength: 1 },
    instructions: { type: "array", minItems: 1, items: { type: "string", minLength: 1 } },
    inputs: { type: "object" },
    expectedOutputs: {
      type: "array",
      minItems: 1,
      items: {
        type: "object",
        required: ["name", "contract"],
        properties: {
          name: { type: "string", minLength: 1 },
          contract: { type: "string", minLength: 1 },
          validator: { type: "string", minLength: 1 },
          validatorTimeoutMs: { type: "integer", minimum: 1 },
        },
        additionalProperties: false,
      },
    },
  },
  additionalProperties: false,
};

export async function createIntake(request: IntakeRequest, storage: IntakeStorage): Promise<IntakeResult> {
  const projectRoot = path.resolve(request.projectRoot);
  const cwd = path.resolve(request.cwd);
  if (!isSafeId(request.workflow)) configError(`Workflow ID '${String(request.workflow)}' is invalid.`);
  const text = await normalizeRequest(request.sources, cwd, storage);
  const settings = await readSettings(projectRoot, storage);
  const pricingSnapshot = await readPricingSnapshot(projectRoot, settings, storage);
  const workflowValue = await readJson(storage, path.join(projectRoot, ".nodulus", "workflows", `${request.workflow}.json`), `Workflow '${request.workflow}'`);
  if (isRecord(workflowValue) && workflowValue.schemaVersion === 2) {
    return createGraphIntake(request, projectRoot, text, settings, pricingSnapshot, workflowValue, storage);
  }
  if (isRecord(workflowValue) && workflowValue.schemaVersion === 3) {
    const composition = await compileWorkflowComposition(workflowValue, request.workflow,
      (id) => readJson(storage, path.join(projectRoot, ".nodulus", "workflows", `${id}.json`), `Workflow '${id}'`),
      (id) => readNode(projectRoot, id, storage));
    return createGraphIntake(request, projectRoot, text, settings, pricingSnapshot, composition.workflow, storage, composition);
  }
  const workflow = validateWorkflow(request.workflow, workflowValue);
  const nodes: NodeDefinition[] = [];
  const contracts: Record<string, unknown> = {};
  const providerProfiles: Record<string, ResolvedProviderProfile> = {};
  const instructions: Array<{ path: string; content: string }> = [];
  const declaredOutputs = new Map<string, Map<string, string>>();
  contracts["request.v1"] = requestContractSchema;
  for (const [name, declaration] of Object.entries(workflow.inputs ?? {})) {
    if (!isSafeId(name) || !isSafeId(declaration.contract)) configError(`Workflow '${workflow.id}' has an invalid caller input declaration '${name}'.`);
    if (declaration.contract !== "request.v1") contracts[declaration.contract] = await readContract(projectRoot, declaration.contract, storage);
  }

  for (let index = 0; index < workflow.nodes.length; index += 1) {
    const nodeId = workflow.nodes[index];
    if (!isSafeId(nodeId)) configError(`Workflow '${workflow.id}' contains invalid node ID '${String(nodeId)}'.`);
    const node = await readNode(projectRoot, nodeId, storage);
    if (node.id !== nodeId) configError(`Node file for '${nodeId}' declares a different ID.`);
    const profile = validateProvider(settings, node.providerProfile, nodeId);
    providerProfiles[node.providerProfile] = safeProfileSnapshot(profile);
    validateMappings(node, workflow.nodes.slice(0, index), declaredOutputs, workflow.inputs ?? {});
    for (const candidate of Object.values(node.inputs)) {
      if (!isRecord(candidate)) continue;
      const contractId = typeof candidate.contract === "string"
        ? candidate.contract
        : candidate.from === "request" ? "request.v1" : undefined;
      if (!contractId) continue;
      if (contractId !== "request.v1" && !Object.hasOwn(contracts, contractId)) {
        contracts[contractId] = await readContract(projectRoot, contractId, storage);
      }
    }
    const outputContracts = new Map<string, string>();
    for (const output of node.expectedOutputs) {
      if (!isSafeId(output.name) || outputContracts.has(output.name)) {
        configError(`Node '${nodeId}' has an invalid or duplicate output name '${output.name}'.`);
      }
      outputContracts.set(output.name, output.contract);
      const contract = await readContract(projectRoot, output.contract, storage);
      contracts[output.contract] = contract;
      if (output.validator) {
        const validatorPath = resolveProjectFile(projectRoot, output.validator, `Validator for '${nodeId}.${output.name}'`);
        await readUtf8(storage, validatorPath, "CONFIGURATION_INVALID", `Could not read validator '${output.validator}'.`);
      }
    }
    declaredOutputs.set(nodeId, outputContracts);
    nodes.push(node);

    for (const relativeInstructionPath of node.instructions) {
      const absolute = resolveProjectFile(projectRoot, relativeInstructionPath, `Instruction for node '${nodeId}'`);
      const contents = await readUtf8(storage, absolute, "CONFIGURATION_INVALID", `Could not read instruction '${relativeInstructionPath}'.`);
      instructions.push({ path: absolute, content: contents });
    }
  }

  if (workflow.feedbackRouting !== undefined) {
    validateFeedbackRouting(workflow.feedbackRouting, nodes.map((node) => ({ id: node.id, outputs: node.expectedOutputs.map(({ name, contract }) => ({ name, contract })) })), contracts);
    validateFeedbackRuntimeInputs(workflow.feedbackRouting, nodes.map((node) => ({ id: node.id, inputs: node.inputs })));
  }

  const references = request.referencesFile
    ? await readReferences(request.referencesFile, cwd, projectRoot, storage)
    : [];
  const runId = randomUUID();
  const runFiles: RunFiles = {
    "request.md": text,
    "inputs.json": json({ schemaVersion: 1, workflow: workflow.id, request: text, callerInputs: request.callerInputs ?? {}, instructions }),
    "references.json": json(references),
    "context/definitions.json": json({ schemaVersion: 1, engineVersion: "1.0.0", workflow, nodes, contracts, providerProfiles, ...(workflow.feedbackRouting ? { feedbackRouting: workflow.feedbackRouting } : {}) }),
    "run.json": json({ schemaVersion: 1, runId, phase: "intake", workflow: workflow.id }),
    "events.jsonl": `${JSON.stringify({ event: "run.intake.completed", runId, workflow: workflow.id, timestamp: new Date().toISOString(), sequence: 1 })}\n`,
    ...(pricingSnapshot === null ? {} : { "pricing.json": json(pricingSnapshot) }),
  };

  let runDirectory: string;
  try {
    runDirectory = await storage.createRun(projectRoot, runId, runFiles);
  } catch (error) {
    throw new NodulusError("RUN_STORAGE_FAILED", `Could not persist the intake run: ${messageOf(error)}`);
  }
  return { runId, runDirectory };
}

async function createGraphIntake(
  request: IntakeRequest,
  projectRoot: string,
  requestText: string,
  settings: ProjectSettings,
  pricingSnapshot: PricingSnapshot | null,
  value: Record<string, unknown>,
  storage: IntakeStorage,
  composition?: { nodes: Map<string, NodeDefinition>; groups: Record<string, string[]>; manifest: CompositionManifest },
): Promise<IntakeResult> {
  const { workflow, ancestors } = validateGraphDefinition(value, request.workflow);
  const contracts: Record<string, unknown> = { "request.v1": requestContractSchema };
  const callerInputs: Record<string, { contract: string }> = workflow.inputs ?? {};
  for (const declaration of Object.values(callerInputs)) {
    if (declaration.contract !== "request.v1") contracts[declaration.contract] = await readContract(projectRoot, declaration.contract, storage);
  }

  const nodes: NodeDefinition[] = [];
  const providerProfiles: Record<string, ResolvedProviderProfile> = {};
  const instructions: Array<{ path: string; content: string }> = [];
  const declaredOutputs: Array<{ nodeId: string; outputs: Array<{ name: string; contract: string }> }> = [];
  const validatorHashes: Record<string, string> = {};
  const instructionContents = new Map<string, string>();

  // Resolve every node and output first so forward-declared ancestors and aliases are valid.
  for (const nodeId of workflow.nodes) {
    const node = composition ? composition.nodes.get(nodeId) : await readNode(projectRoot, nodeId, storage);
    if (!node) configError(`Expanded node '${nodeId}' is missing.`);
    if (node.id !== nodeId) configError(`Node file for '${nodeId}' declares a different ID.`);
    const profile = validateProvider(settings, node.providerProfile, nodeId);
    providerProfiles[node.providerProfile] = safeProfileSnapshot(profile);
    const outputNames = new Set<string>();
    for (const output of node.expectedOutputs) {
      if (!isSafeId(output.name) || outputNames.has(output.name)) configError(`Node '${nodeId}' has an invalid or duplicate output name '${output.name}'.`);
      outputNames.add(output.name);
      contracts[output.contract] = await readContract(projectRoot, output.contract, storage);
      if (output.validator !== undefined) {
        const validatorPath = resolveProjectFile(projectRoot, output.validator, `Validator for '${nodeId}.${output.name}'`);
        const validatorContents = await readUtf8(storage, validatorPath, "CONFIGURATION_INVALID", `Could not read validator '${output.validator}'.`);
        validatorHashes[output.validator] = createHash("sha256").update(validatorContents, "utf8").digest("hex");
      }
    }
    for (const relativeInstructionPath of node.instructions) {
      const absolute = resolveProjectFile(projectRoot, relativeInstructionPath, `Instruction for node '${nodeId}'`);
      let contents = instructionContents.get(absolute);
      if (composition === undefined || contents === undefined) {
        contents = await readUtf8(storage, absolute, "CONFIGURATION_INVALID", `Could not read instruction '${relativeInstructionPath}'.`);
        instructionContents.set(absolute, contents);
        instructions.push({ path: absolute, content: contents });
      }
    }
    nodes.push(node);
    declaredOutputs.push({ nodeId, outputs: node.expectedOutputs.map(({ name, contract }) => ({ name, contract })) });
  }
  validateGraphOutputs(workflow, declaredOutputs);

  for (const node of nodes) {
    const ancestorIds = ancestors.get(node.id) ?? new Set<string>();
    const ancestorOutputs = declaredOutputs.filter(({ nodeId }) => ancestorIds.has(nodeId));
    for (const [inputName, mapping] of Object.entries(node.inputs)) {
      if (!isRecord(mapping) || Object.keys(mapping).some((key) => key !== "from" && key !== "contract")) {
        configError(`Node '${node.id}' input '${inputName}' has an invalid mapping.`);
      }
      const diagnostic = inputMappingError(node.id, inputName, mapping, ancestorOutputs, callerInputs);
      if (diagnostic) configError(diagnostic);
      if (typeof mapping.contract === "string" && mapping.contract !== "request.v1" && !Object.hasOwn(contracts, mapping.contract)) {
        contracts[mapping.contract] = await readContract(projectRoot, mapping.contract, storage);
      }
    }
  }

  const references = request.referencesFile
    ? await readReferences(request.referencesFile, request.cwd, projectRoot, storage)
    : [];
  const runId = randomUUID();
  const definitions = {
    schemaVersion: 2,
    engineVersion: "1.0.0",
    workflow,
    nodes,
    contracts,
    providerProfiles,
    validatorHashes,
    ...(composition === undefined ? {} : { workflowGroups: composition.groups, workflowComposition: composition.manifest }),
  };
  const inputs = { schemaVersion: 2, workflow: workflow.id, request: requestText, callerInputs: request.callerInputs ?? {}, instructions };
  const definitionsText = json(definitions);
  const inputsText = json(inputs);
  const referencesText = json(references);
  const pricingText = pricingSnapshot === null ? undefined : json(pricingSnapshot);
  const files: RunFiles = {
    "request.md": requestText,
    "inputs.json": inputsText,
    "references.json": referencesText,
    "context/definitions.json": definitionsText,
    "run.json": json({
      schemaVersion: 2,
      engineVersion: "1.0.0",
      runId,
      workflow: workflow.id,
      phase: "intake",
      status: "ready",
      completedNodes: [],
      graph: {
        nodes: Object.fromEntries(workflow.nodes.map((nodeId) => [nodeId, { phase: "not_started", attempt: 0 }])),
        pendingRequests: {},
        admissionClosed: false,
        nextEventSequence: 2,
        captured: {
          definitionsSha256: hash(definitionsText),
          inputsSha256: hash(inputsText),
          referencesSha256: hash(referencesText),
          ...(pricingText === undefined ? {} : { pricingSha256: hash(pricingText) }),
        },
        callerInputs: request.callerInputs ?? {},
      },
    }),
    "events.jsonl": `${JSON.stringify({ event: "run.intake.completed", runId, workflow: workflow.id, timestamp: new Date().toISOString(), sequence: 1 })}\n`,
    "metrics.json": "[]\n",
    ...(pricingText === undefined ? {} : { "pricing.json": pricingText }),
  };

  let runDirectory: string;
  try {
    runDirectory = await storage.createRun(projectRoot, runId, files);
  } catch (error) {
    throw new NodulusError("RUN_STORAGE_FAILED", `Could not persist the intake run: ${messageOf(error)}`);
  }
  return { runId, runDirectory };
}

function hash(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

async function readPricingSnapshot(
  projectRoot: string,
  settings: ProjectSettings,
  storage: IntakeStorage,
): Promise<PricingSnapshot | null> {
  const policy = settings.observability?.pricing;
  if (policy === undefined) return null;
  const rateCardPath = resolveProjectFile(projectRoot, policy.rateCard, "Pricing rate card");
  const contents = await readUtf8(
    storage,
    rateCardPath,
    "CONFIGURATION_INVALID",
    `Could not read pricing rate card '${policy.rateCard}'.`,
  );
  return createPricingSnapshot(policy, contents);
}

async function normalizeRequest(sources: RequestSource[], cwd: string, storage: IntakeStorage): Promise<string> {
  if (!Array.isArray(sources) || sources.length !== 1) {
    throw new NodulusError("REQUEST_SOURCE_INVALID", "Provide exactly one request source: inline text, a request file, or stdin.");
  }
  const source = sources[0];
  if (!source || !["inline", "file", "stdin"].includes(source.kind)) {
    throw new NodulusError("REQUEST_SOURCE_INVALID", "The request source type is invalid.");
  }
  let requestText: string;
  if (source.kind === "file") {
    if (typeof source.path !== "string" || source.path.trim() === "") {
      throw new NodulusError("REQUEST_SOURCE_INVALID", "The request file path must be non-empty.");
    }
    const absolutePath = path.resolve(cwd, source.path);
    requestText = await readUtf8(storage, absolutePath, "REQUEST_SOURCE_INVALID", `Could not read request file '${source.path}'.`);
  } else {
    if (typeof source.text !== "string") {
      throw new NodulusError("REQUEST_SOURCE_INVALID", "The request text must be a string.");
    }
    requestText = source.text;
  }
  if (requestText.trim() === "") {
    throw new NodulusError("REQUEST_SOURCE_INVALID", "The request must contain non-whitespace text.");
  }
  return requestText;
}

async function readSettings(projectRoot: string, storage: IntakeStorage): Promise<ProjectSettings> {
  const text = await readUtf8(storage, path.join(projectRoot, ".nodulus", "settings.json"), "CONFIGURATION_INVALID", "Could not read project settings.");
  try {
    return parseProjectSettings(text);
  } catch (error) {
    configError(`Invalid project settings: ${messageOf(error)}`);
  }
}

function validateWorkflow(workflowId: string, value: unknown): WorkflowDefinition {
  const valid = new Ajv2020({ strict: false }).compile(workflowDefinitionSchema);
  if (!valid(value)) configError(`Invalid workflow '${workflowId}': ${formatAjvErrors(valid.errors)}.`);
  const workflow = value as WorkflowDefinition;
  if (workflow.id !== workflowId || !workflow.nodes.every(isSafeId) || new Set(workflow.nodes).size !== workflow.nodes.length) {
    configError(`Workflow '${workflowId}' must have a matching ID and unique safe node IDs.`);
  }
  return workflow;
}

async function readNode(projectRoot: string, nodeId: string, storage: IntakeStorage): Promise<NodeDefinition> {
  const value = await readJson(storage, path.join(projectRoot, ".nodulus", "nodes", `${nodeId}.json`), `Node '${nodeId}'`);
  const valid = new Ajv2020({ strict: false }).compile(nodeDefinitionSchema);
  if (!valid(value)) configError(`Invalid node '${nodeId}': ${formatAjvErrors(valid.errors)}.`);
  return value as NodeDefinition;
}

async function readContract(projectRoot: string, contractId: string, storage: IntakeStorage): Promise<unknown> {
  if (!isSafeId(contractId)) configError(`Invalid contract ID '${String(contractId)}'.`);
  const contractPath = path.join(projectRoot, ".nodulus", "contracts", `${contractId}.schema.json`);
  const schema = await readJson(storage, contractPath, `Contract '${contractId}'`);
  try {
    new Ajv2020({ strict: false }).compile(schema as AnySchema);
  } catch (error) {
    configError(`Invalid contract '${contractId}': ${messageOf(error)}`);
  }
  return schema;
}

export function validateProvider(settings: ProjectSettings, profileName: string, nodeId: string): ProjectSettings["providerProfiles"][string] {
  const profile = settings.providerProfiles[profileName];
  if (!profile) configError(`Node '${nodeId}' references unknown provider profile '${profileName}'.`);
  if (!profile.enabled) configError(`Provider profile '${profileName}' used by node '${nodeId}' is disabled.`);
  if (profile.kind === "codex") {
    if (profile.sandbox !== undefined && profile.sandbox !== "read-only" && profile.sandbox !== "workspace-write") {
      configError(`Codex provider profile '${profileName}' sandbox must be 'read-only' or 'workspace-write'.`);
    }
    if (profile.reasoningEffort !== undefined && !isCodexReasoningEffort(profile.reasoningEffort)) {
      configError(`Codex provider profile '${profileName}' reasoningEffort must be one of: minimal, low, medium, high, xhigh.`);
    }
  }
  if (profile.kind === "opencode" && profile.arguments !== undefined) {
    configError(`OpenCode provider profile '${profileName}' does not permit arbitrary arguments.`);
  }
  if (profile.kind === "claude") {
    if (profile.maxTurns !== undefined && (typeof profile.maxTurns !== "number" || !Number.isInteger(profile.maxTurns) || profile.maxTurns <= 0)) {
      configError(`Provider profile '${profileName}' maxTurns must be a positive integer.`);
    }
    if (profile.maxBudgetUsd !== undefined && (typeof profile.maxBudgetUsd !== "number" || !Number.isFinite(profile.maxBudgetUsd) || profile.maxBudgetUsd <= 0)) {
      configError(`Provider profile '${profileName}' maxBudgetUsd must be a positive finite number.`);
    }
    if (profile.tools !== undefined && typeof profile.tools !== "string") configError(`Provider profile '${profileName}' tools must be a string.`);
    if (profile.safeMode !== undefined && typeof profile.safeMode !== "boolean") configError(`Provider profile '${profileName}' safeMode must be a boolean.`);
  }
  return profile;
}

function safeProfileSnapshot(profile: ProjectSettings["providerProfiles"][string]): ResolvedProviderProfile {
  const snapshot: ResolvedProviderProfile = {
    enabled: profile.enabled,
    executable: profile.executable,
  };
  if (profile.kind === "codex" || profile.kind === "cursor" || profile.kind === "opencode" || profile.kind === "claude") snapshot.kind = profile.kind;
  if (typeof profile.model === "string") snapshot.model = profile.model;
  if (typeof profile.timeout === "number") snapshot.timeout = profile.timeout;
  if (typeof profile.timeoutMs === "number") snapshot.timeoutMs = profile.timeoutMs;
  if (Array.isArray(profile.capabilities) && profile.capabilities.every((item) => typeof item === "string")) {
    snapshot.capabilities = profile.capabilities;
  }
  if (profile.kind === "codex") {
    snapshot.sandbox = profile.sandbox === undefined ? "read-only" : profile.sandbox as ResolvedProviderProfile["sandbox"];
    if (isCodexReasoningEffort(profile.reasoningEffort)) snapshot.reasoningEffort = profile.reasoningEffort;
  }
  if (profile.kind === "claude") {
    if (typeof profile.maxTurns === "number") snapshot.maxTurns = profile.maxTurns;
    if (typeof profile.maxBudgetUsd === "number") snapshot.maxBudgetUsd = profile.maxBudgetUsd;
    if (typeof profile.tools === "string") snapshot.tools = profile.tools;
    if (typeof profile.safeMode === "boolean") snapshot.safeMode = profile.safeMode;
  }
  return snapshot;
}

function isCodexReasoningEffort(value: unknown): value is NonNullable<ResolvedProviderProfile["reasoningEffort"]> {
  return value === "minimal" || value === "low" || value === "medium" || value === "high" || value === "xhigh";
}

function validateMappings(
  node: NodeDefinition,
  earlierNodeIds: string[],
  earlierOutputs: Map<string, Map<string, string>>,
  callerInputs: Record<string, { contract: string }>,
): void {
  for (const [inputName, candidate] of Object.entries(node.inputs)) {
    const diagnostic = inputMappingError(node.id, inputName, candidate, earlierNodeIds.map((nodeId) => ({
      nodeId,
      outputs: [...(earlierOutputs.get(nodeId) ?? new Map())].map(([name, contract]) => ({ name, contract })),
    })), callerInputs);
    if (diagnostic) configError(diagnostic);
  }
}

async function readReferences(
  manifestArgument: string,
  cwd: string,
  projectRoot: string,
  storage: IntakeStorage,
): Promise<ResolvedReference[]> {
  if (manifestArgument.trim() === "") throw new NodulusError("REFERENCE_INVALID", "The references manifest path must be non-empty.");
  const manifestPath = path.resolve(cwd, manifestArgument);
  const manifest = await readJson(storage, manifestPath, "References manifest", "REFERENCE_INVALID");
  if (!isRecord(manifest) || !Array.isArray(manifest.references)) {
    throw new NodulusError("REFERENCE_INVALID", "References manifest must contain a references array.");
  }
  const result: ResolvedReference[] = [];
  for (const [index, candidate] of manifest.references.entries()) {
    if (!isRecord(candidate) || typeof candidate.path !== "string" || !["snapshot", "workspace"].includes(String(candidate.mode))) {
      throw new NodulusError("REFERENCE_INVALID", `Reference ${index + 1} must have a project-relative path and snapshot/workspace mode.`);
    }
    const absolutePath = resolveProjectFile(projectRoot, candidate.path, `Reference ${index + 1}`);
    let content: string;
    try {
      content = await storage.readUtf8(absolutePath);
    } catch (error) {
      throw new NodulusError("REFERENCE_INVALID", `Could not read reference '${candidate.path}': ${messageOf(error)}`);
    }
    const reference: ResolvedReference = {
      path: absolutePath,
      mode: candidate.mode as ResolvedReference["mode"],
      sha256: createHash("sha256").update(content, "utf8").digest("hex"),
    };
    if (reference.mode === "snapshot") reference.content = content;
    result.push(reference);
  }
  return result;
}

async function readJson(storage: IntakeStorage, absolutePath: string, description: string, code = "CONFIGURATION_INVALID"): Promise<unknown> {
  const text = await readUtf8(storage, absolutePath, code, `${description} could not be read.`);
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new NodulusError(code, `${description} contains invalid JSON: ${messageOf(error)}`);
  }
}

async function readUtf8(storage: IntakeStorage, absolutePath: string, code: string, description: string): Promise<string> {
  try {
    return await storage.readUtf8(absolutePath);
  } catch (error) {
    throw new NodulusError(code, `${description} ${messageOf(error)}`);
  }
}

function resolveProjectFile(projectRoot: string, relativePath: string, description: string): string {
  if (typeof relativePath !== "string" || relativePath.trim() === "" || path.isAbsolute(relativePath) || relativePath.split(/[\\/]/).includes("..")) {
    configError(`${description} path must stay relative to the project root.`);
  }
  const absolute = path.resolve(projectRoot, relativePath);
  const relative = path.relative(projectRoot, absolute);
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    configError(`${description} path escapes the project root.`);
  }
  return absolute;
}

function isSafeId(value: unknown): value is string {
  return typeof value === "string" && idPattern.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function configError(message: string): never {
  throw new NodulusError("CONFIGURATION_INVALID", message);
}

function formatAjvErrors(errors: { instancePath?: string; message?: string }[] | null | undefined): string {
  return (errors ?? []).map((error) => `${error.instancePath || "/"} ${error.message ?? "is invalid"}`).join("; ") || "schema mismatch";
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}
