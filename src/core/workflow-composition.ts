import { NodulusError } from "./shared/nodulus-error.js";
import { validateGraphDefinition, validateGraphOutputs, type GraphDefinition } from "./workflow-graph.js";
import { inputMappingError, resolveOutputReference, type InputMapping, type OutputDeclaration } from "./workflow-mapping.js";

type RecordValue = Record<string, unknown>;
type SourceNode = { id: string; inputs: RecordValue; expectedOutputs: OutputDeclaration["outputs"] };
type Step = { id: string; kind: "node"; node: string } | { id: string; kind: "workflow"; workflow: string; inputs: RecordValue };
export type CompositionManifest = Array<{ id: string; kind: Step["kind"]; sourceNodes: string[] }>;
type Group<T extends SourceNode> = {
  step: Step;
  nodes: T[];
  child?: ReturnType<typeof validateGraphDefinition>;
  physical: Map<string, string>;
  sources: OutputDeclaration[];
  exposed: Map<string, string>;
  roots: Set<string>;
  tails: string[];
};

function fail(message: string): never {
  throw new NodulusError("CONFIGURATION_INVALID", message);
}

export function compositionNodeId(stepId: string, sourceNodeId?: string): string {
  const id = sourceNodeId === undefined ? stepId : `${stepId}--${sourceNodeId}`;
  return /^caller\./i.test(id) ? `composition--${id}` : id;
}

function isRecord(value: unknown): value is RecordValue {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value);
}

function parseStep(value: unknown): Step {
  if (!isRecord(value) || !isId(value.id)) return fail("Invalid composed workflow step ID.");
  const { id, kind } = value;
  if (kind === "node" && isId(value.node) && Object.keys(value).length === 3) return { id, kind, node: value.node };
  if (kind === "workflow" && isId(value.workflow) && isRecord(value.inputs) && Object.keys(value).length === 4) {
    return { id, kind, workflow: value.workflow, inputs: value.inputs };
  }
  return fail(`Invalid definition for step '${id}'.`);
}

function checkedMapping(
  owner: string, name: string, value: unknown, sources: OutputDeclaration[], inputs: NonNullable<GraphDefinition["inputs"]>,
): InputMapping {
  if (!isRecord(value) || typeof value.from !== "string" || Object.keys(value).some((key) => key !== "from" && key !== "contract")) {
    return fail(`Step or node '${owner}' input '${name}' has an invalid mapping.`);
  }
  if (value.from.startsWith("caller.") && resolveOutputReference(value.from, sources).status !== "missing") {
    return fail(`Step or node '${owner}' input '${name}' uses the reserved caller selector '${value.from}' for an ancestor output. Rename that ancestor.`);
  }
  const diagnostic = inputMappingError(owner, name, value, sources, inputs);
  if (diagnostic) return fail(diagnostic);
  return { from: value.from, ...(typeof value.contract === "string" ? { contract: value.contract } : {}) };
}

function outputSource(from: string, sources: OutputDeclaration[]): { nodeId: string; outputName: string } {
  const result = resolveOutputReference(from, sources);
  if (result.status !== "resolved") return fail(`Cannot resolve workflow output source '${from}'.`);
  return result;
}

/** Compile authoring-time groups into one captured DAG; never run the child separately. */
export async function compileWorkflowComposition<T extends SourceNode>(
  value: RecordValue, workflowId: string, readWorkflow: (id: string) => Promise<unknown>, readNode: (id: string) => Promise<T>,
): Promise<{ workflow: GraphDefinition; nodes: Map<string, T>; groups: Record<string, string[]>; nodeSources: Map<string, string>; steps: Step[]; manifest: CompositionManifest }> {
  if (value.schemaVersion !== 3 || !Array.isArray(value.steps) || Object.hasOwn(value, "nodes")) {
    return fail(`Invalid composed workflow '${workflowId}'.`);
  }
  const { steps: authoringSteps, ...rest } = value;
  const steps = authoringSteps.map(parseStep);
  const { workflow: parent, ancestors } = validateGraphDefinition({ ...rest, schemaVersion: 2, nodes: steps.map(({ id }) => id) }, workflowId);
  const groups = new Map<string, Group<T>>();
  const physicalIds = new Set<string>();
  const parentSources: OutputDeclaration[] = [];

  for (const step of steps) {
    let child: Group<T>["child"];
    if (step.kind === "workflow") {
      if (step.workflow === workflowId) fail(`Workflow '${workflowId}' cannot call itself.`);
      const target = await readWorkflow(step.workflow);
      if (!isRecord(target) || target.schemaVersion !== 2) fail(`Workflow call '${step.id}' requires a schema-2 DAG target.`);
      child = validateGraphDefinition(target, step.workflow);
      if (child.workflow.execution.maxConcurrency < parent.execution.maxConcurrency) {
        fail(`Workflow call '${step.id}' requires a child concurrency limit at least as high as its parent.`);
      }
      if (Object.hasOwn(parent.execution.resources ?? {}, step.id)) fail(`Workflow call '${step.id}' cannot declare call-level resources.`);
    }
    const nodes: T[] = [];
    const physical = new Map<string, string>();
    const exposed = new Map<string, string>();
    const originals = step.kind === "node" ? [step.node] : child?.workflow.nodes ?? [];
    for (const id of originals) {
      const node = await readNode(id);
      if (node.id !== id) fail(`Node file for '${id}' declares a different ID.`);
      const instance = compositionNodeId(step.id, step.kind === "node" ? undefined : id);
      const physicalKey = instance.toLowerCase();
      if (physicalIds.has(physicalKey)) fail(`Duplicate expanded node ID '${instance}'.`);
      physicalIds.add(physicalKey);
      physical.set(id, instance);
      nodes.push(node);
    }
    const sources: OutputDeclaration[] = nodes.map(({ id, expectedOutputs }) => ({ nodeId: id, outputs: expectedOutputs }));
    const dependencies = child?.workflow.execution.dependsOn ?? {};
    const roots = new Set(originals.filter((id) => !Object.hasOwn(dependencies, id) || dependencies[id].length === 0));
    const nonTails = new Set(Object.values(dependencies).flat());
    const tails = originals.filter((id) => !nonTails.has(id)).map((id) => physicalId(physical, id));
    if (child) {
      validateGraphOutputs(child.workflow, sources);
      for (const alias of child.workflow.outputs) {
        const source = outputSource(alias.from, sources);
        exposed.set(alias.name, `${physicalId(physical, source.nodeId)}.${source.outputName}`);
      }
      parentSources.push({ nodeId: step.id, outputs: child.workflow.outputs });
    } else {
      const node = nodes[0];
      const outputs = node.expectedOutputs;
      for (const output of outputs) exposed.set(output.name, `${physicalId(physical, node.id)}.${output.name}`);
      parentSources.push({ nodeId: step.id, outputs });
    }
    groups.set(step.id, { step, nodes, ...(child === undefined ? {} : { child }), physical, sources, exposed, roots, tails });
  }

  const exposedSource = (from: string, sources: OutputDeclaration[]): string => {
    const source = outputSource(from, sources);
    return groups.get(source.nodeId)?.exposed.get(source.outputName) ?? fail(`Unknown exposed source '${from}'.`);
  };
  const nodes = new Map<string, T>();
  const nodeSources = new Map<string, string>();
  const dependencyEntries: Array<[string, string[]]> = [];
  const resourceEntries: Array<[string, string[]]> = [];
  const groupEntries: Array<[string, string[]]> = [];
  for (const { step, nodes: originals, physical, child, sources, roots } of groups.values()) {
    const parentAncestors = parentSources.filter(({ nodeId }) => ancestors.get(step.id)?.has(nodeId));
    const resolveParent = (mapping: InputMapping): InputMapping => ({
      ...mapping,
      from: mapping.from === "request" || mapping.from.startsWith("caller.") ? mapping.from : exposedSource(mapping.from, parentAncestors),
    });
    const passedInputs = new Map<string, InputMapping>();
    if (step.kind === "workflow") {
      const declarations = child?.workflow.inputs ?? {};
      if (Object.keys(step.inputs).length !== Object.keys(declarations).length || Object.keys(declarations).some((name) => !Object.hasOwn(step.inputs, name))) {
        fail(`Workflow call '${step.id}' must map every declared child input and no others.`);
      }
      for (const [name, declaration] of Object.entries(declarations)) {
        const mapping = checkedMapping(step.id, name, step.inputs[name], parentAncestors, parent.inputs ?? {});
        if (typeof mapping.contract !== "string") fail(`Workflow call '${step.id}' input '${name}' requires an explicit contract.`);
        if (mapping.contract !== declaration.contract) fail(`Workflow call '${step.id}' input '${name}' must match '${declaration.contract}'.`);
        passedInputs.set(name, resolveParent(mapping));
      }
    }
    groupEntries.push([step.id, [...physical.values()]]);
    for (const node of originals) {
      const id = physicalId(physical, node.id);
      const allowed = child ? sources.filter(({ nodeId }) => child.ancestors.get(node.id)?.has(nodeId)) : parentAncestors;
      const inputs = Object.fromEntries(Object.entries(node.inputs).map(([name, value]) => {
        const mapping = checkedMapping(node.id, name, value, allowed, (child ? child.workflow.inputs : parent.inputs) ?? {});
        if (!child) return [name, resolveParent(mapping)];
        if (mapping.from === "request") return [name, mapping];
        if (mapping.from.startsWith("caller.")) return [name, passedInputs.get(mapping.from.slice(7)) ?? fail(`Unmapped child input '${mapping.from}'.`)];
        const source = outputSource(mapping.from, allowed);
        return [name, { ...mapping, from: `${physicalId(physical, source.nodeId)}.${source.outputName}` }];
      }));
      nodes.set(id, { ...node, id, inputs });
      nodeSources.set(id, node.id);
      const internal = child?.workflow.execution.dependsOn[node.id] ?? [];
      const upstream = roots.has(node.id) ? parent.execution.dependsOn[step.id].flatMap((prior) => groups.get(prior)?.tails ?? []) : [];
      dependencyEntries.push([id, [...new Set([...internal.map((prior) => physicalId(physical, prior)), ...upstream])]]);
      const resources = child ? child.workflow.execution.resources : parent.execution.resources;
      const resourceKey = child ? node.id : step.id;
      if (resources !== undefined && Object.hasOwn(resources, resourceKey)) resourceEntries.push([id, resources[resourceKey]]);
    }
  }
  validateGraphOutputs(parent, parentSources);
  const workflow: GraphDefinition = {
    ...parent,
    nodes: [...nodes.keys()],
    execution: { kind: "dag", maxConcurrency: parent.execution.maxConcurrency, dependsOn: Object.fromEntries(dependencyEntries), resources: Object.fromEntries(resourceEntries) },
    outputs: parent.outputs.map((alias) => ({ ...alias, from: exposedSource(alias.from, parentSources) })),
  };
  const manifest = [...groups.values()].map(({ step, physical }) => ({ id: step.id, kind: step.kind, sourceNodes: [...physical.keys()] }));
  return { workflow, nodes, groups: Object.fromEntries(groupEntries), nodeSources, steps, manifest };
}

/** Read only group metadata that agrees with the saved authoring manifest and execution order. */
export function validatedWorkflowGroups(groups: unknown, manifest: unknown, expanded: string[]): Record<string, string[]> | undefined {
  if (!isRecord(groups) || !Array.isArray(manifest) || Object.keys(groups).length !== manifest.length) return undefined;
  const entries = new Map<string, string[]>();
  for (const entry of manifest) {
    if (!isRecord(entry) || !isId(entry.id) || entries.has(entry.id) || !Object.hasOwn(groups, entry.id) ||
      (entry.kind !== "node" && entry.kind !== "workflow") || !Array.isArray(entry.sourceNodes) ||
      !entry.sourceNodes.every(isId) || entry.sourceNodes.length === 0 || (entry.kind === "node" && entry.sourceNodes.length !== 1)) return undefined;
    const { id, kind } = entry;
    const expected = entry.sourceNodes.map((sourceId) => compositionNodeId(id, kind === "workflow" ? sourceId : undefined));
    const saved = groups[id];
    if (!Array.isArray(saved) || saved.length !== expected.length || expected.some((nodeId, index) => nodeId !== saved[index])) return undefined;
    entries.set(id, expected);
  }
  const ordered = [...entries.values()].flat();
  if (ordered.length !== expanded.length || ordered.some((id, index) => id !== expanded[index])) return undefined;
  return Object.fromEntries(entries);
}

function physicalId(ids: Map<string, string>, name: string): string {
  return ids.get(name) ?? fail(`Cannot resolve expanded node '${name}'.`);
}
