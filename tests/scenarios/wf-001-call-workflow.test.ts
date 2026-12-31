import { readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { runWorkflow } from "../../src/application/run-workflow.js";
import { inspectWorkflow } from "../../src/application/inspect-workflow.js";
import { inspectRun } from "../../src/application/inspect-run.js";
import { createInitializedProject } from "../support/intake-project.js";
import { writeJson } from "../support/workflow-sequence.js";

type ProviderInvocation = Parameters<Parameters<typeof runWorkflow>[1]["invoke"]>[0];

function role(call: ProviderInvocation): string | undefined {
  return /Instructions for (produce|review|verify)\./.exec(call.prompt)?.[1];
}

function configureWorkflow(project: string): void {
  const settingsPath = path.join(project, ".nodulus/settings.json");
  const settings = JSON.parse(readFileSync(settingsPath, "utf8")) as Record<string, unknown>;
  settings.providerProfiles = { fixture: { enabled: true, executable: process.execPath, model: "fixture", timeoutMs: 5000 } };
  writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`);

  const contracts = {
    "change.v1": { type: "object", required: ["text"], properties: { text: { type: "string", minLength: 1 } }, additionalProperties: false },
    "report.v1": { type: "object", required: ["text"], properties: { text: { type: "string", minLength: 1 } }, additionalProperties: false },
  };
  for (const [id, schema] of Object.entries(contracts)) writeJson(project, `.nodulus/contracts/${id}.schema.json`, schema);

  const node = (id: string, input: Record<string, unknown>, output: string, contract: string): void => {
    writeJson(project, `.nodulus/nodes/${id}.json`, {
      schemaVersion: 1, id, providerProfile: "fixture", instructions: [`.nodulus/instructions/${id}.md`],
      inputs: input, expectedOutputs: [{ name: output, contract }],
    });
    writeFileSync(path.join(project, ".nodulus/instructions", `${id}.md`), `Instructions for ${id}.\n`);
  };
  node("produce", { request: { from: "request", contract: "request.v1" } }, "change", "change.v1");
  node("review", { change: { from: "produce.change", contract: "change.v1" } }, "review", "report.v1");
  node("verify", { change: { from: "caller.change", contract: "change.v1" } }, "report", "report.v1");

  const child = (id: string, nodes: string[], dependsOn: Record<string, string[]>, outputFrom: string, outputName: string, outputContract: string, inputs?: Record<string, { contract: string }>): void => {
    writeJson(project, `.nodulus/workflows/${id}.json`, {
      schemaVersion: 2, id, nodes, execution: {
        kind: "dag", maxConcurrency: 2, dependsOn, resources: Object.fromEntries(nodes.map((node) => [node, []])),
      },
      ...(inputs === undefined ? {} : { inputs }),
      outputs: [{ name: outputName, from: outputFrom, contract: outputContract }],
    });
  };
  child("develop", ["produce", "review"], { produce: [], review: ["produce"] }, "produce.change", "change", "change.v1");
  child("test", ["verify"], { verify: [] }, "verify.report", "report", "report.v1", { change: { contract: "change.v1" } });
  writeJson(project, ".nodulus/workflows/development-lifecycle.json", {
    schemaVersion: 3,
    id: "development-lifecycle",
    steps: [
      { id: "implement", kind: "workflow", workflow: "develop", inputs: {} },
      { id: "verify", kind: "workflow", workflow: "test", inputs: { change: { from: "implement.change", contract: "change.v1" } } },
    ],
    execution: { kind: "dag", maxConcurrency: 2, dependsOn: { implement: [], verify: ["implement"] } },
    outputs: [{ name: "change", from: "implement.change", contract: "change.v1" }, { name: "report", from: "verify.report", contract: "report.v1" }],
  });
}

function success(name: string, contract: string, text: string): string {
  return JSON.stringify({ status: "success", artifacts: [{ name, contract, data: { text } }] });
}

function providerFor(options: { rejectReview?: boolean; calls: ProviderInvocation[] }): Parameters<typeof runWorkflow>[1] {
  return {
    async invoke(invocation) {
      options.calls.push(invocation);
      const node = role(invocation);
      if (node === "review") {
        await setTimeout(125);
        if (options.rejectReview) return JSON.stringify({ status: "error", error: { code: "REVIEW_REJECTED", message: "Change needs revision." } });
        return success("review", "report.v1", "review accepted the change");
      }
      if (node === "produce") return success("change", "change.v1", "validated change from develop");
      if (node === "verify") {
        const change = invocation.inputs.change as { text: string };
        return success("report", "report.v1", `Tested: ${change.text}`);
      }
      throw new Error(`Unexpected provider invocation: ${invocation.nodeId}`);
    },
  };
}

function request(project: string, workflow: string, callerInputs?: Record<string, unknown>) {
  return { projectRoot: project, cwd: project, workflow, ...(callerInputs === undefined ? {} : { callerInputs }), sources: [{ kind: "inline" as const, text: "Implement and verify a change." }] };
}

test("WF-001 runs standalone workflows and composes validated child outputs", async () => {
  const project = createInitializedProject("wf-001 composed workflows café");
  configureWorkflow(project);
  const calls: ProviderInvocation[] = [];
  try {
    const provider = providerFor({ calls });
    expect((await runWorkflow(request(project, "develop"), provider)).status).toBe("success");
    expect((await runWorkflow(request(project, "test", { change: { text: "standalone validated change" } }), provider)).status).toBe("success");

    const result = await runWorkflow(request(project, "development-lifecycle"), provider);
    expect(result.status).toBe("success");
    expect(result.result).toEqual({ artifacts: [
      { name: "change", contract: "change.v1", data: { text: "validated change from develop" } },
      { name: "report", contract: "report.v1", data: { text: "Tested: validated change from develop" } },
    ] });
    expect(calls.map(role)).toEqual(["produce", "review", "verify", "produce", "review", "verify"]);
    expect(calls.slice(-3).map(({ runId }) => runId)).toEqual([result.runId, result.runId, result.runId]);
    expect(calls.at(-1)?.inputs.change).toEqual({ text: "validated change from develop" });
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test.each([false, true])("WF-001 does not launch test when develop review fails (independent tail: %s)", async (independent) => {
  const project = createInitializedProject("wf-001 failed child review café");
  configureWorkflow(project);
  if (independent) {
    const childFile = ".nodulus/workflows/develop.json";
    const nodeFile = ".nodulus/nodes/review.json";
    const definition = JSON.parse(readFileSync(path.join(project, childFile), "utf8"));
    const review = JSON.parse(readFileSync(path.join(project, nodeFile), "utf8"));
    definition.execution.dependsOn.review = [];
    review.inputs = {};
    writeJson(project, childFile, definition);
    writeJson(project, nodeFile, review);
  }
  const calls: ProviderInvocation[] = [];
  try {
    const result = await runWorkflow(request(project, "development-lifecycle"), providerFor({ calls, rejectReview: true }));
    expect(result.status).toBe("error");
    expect(calls).toHaveLength(2);
    expect(calls.map(role)).toEqual(expect.arrayContaining(["produce", "review"]));
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test("WF-003 inspects reusable calls in the definition and in a saved run", async () => {
  const project = createInitializedProject("wf-inspection");
  try {
    configureWorkflow(project);
    const groups = { implement: ["implement--produce", "implement--review"], verify: ["verify--verify"] };
    expect(await inspectWorkflow(project, "development-lifecycle")).toMatchObject({ workflow: {
      schemaVersion: 3, executionSupported: true, workflowGroups: groups,
      steps: [{ id: "implement", kind: "workflow", workflow: "develop" }, { id: "verify", kind: "workflow", workflow: "test" }],
    } });
    const result = await runWorkflow(request(project, "development-lifecycle"), providerFor({ calls: [], rejectReview: true }));
    expect(await inspectRun(project, result.runId)).toMatchObject({
      workflowGroups: groups,
      checkpoint: { graph: { nodes: { "implement--review": { phase: "failed" }, "verify--verify": { phase: "not_started" } } } },
    });
    const directory = `.nodulus/runs/${result.runId}`;
    const definitionFile = `${directory}/context/definitions.json`;
    const checkpointFile = `${directory}/run.json`;
    const definitions = JSON.parse(readFileSync(path.join(project, definitionFile), "utf8"));
    definitions.workflowGroups = { implement: groups.verify, verify: groups.implement };
    writeJson(project, definitionFile, definitions);
    const changed = await inspectRun(project, result.runId);
    expect(changed).not.toHaveProperty("workflowGroups");
    expect(changed.diagnostics).toMatchObject({ messages: expect.arrayContaining([expect.stringMatching(/saved hashes/)]) });
    const checkpoint = JSON.parse(readFileSync(path.join(project, checkpointFile), "utf8"));
    checkpoint.graph.captured.definitionsSha256 = createHash("sha256").update(readFileSync(path.join(project, definitionFile))).digest("hex");
    writeJson(project, checkpointFile, checkpoint);
    const inconsistent = await inspectRun(project, result.runId);
    expect(inconsistent).not.toHaveProperty("workflowGroups");
    expect(inconsistent.diagnostics).toMatchObject({ messages: expect.arrayContaining([expect.stringMatching(/workflow groups/)]) });
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test.each([
  ["missing workflow", "nonexistent", { from: "implement.change", contract: "change.v1" }, ["implement"]],
  ["recursive workflow", "development-lifecycle", { from: "implement.change", contract: "change.v1" }, ["implement"]],
  ["private output", "test", { from: "implement.review", contract: "report.v1" }, ["implement"]],
  ["mismatched contract", "test", { from: "implement.change", contract: "report.v1" }, ["implement"]],
  ["non-ancestor output", "test", { from: "implement.change", contract: "change.v1" }, []],
] as const)("WF-002 rejects %s before invoking providers", async (_description, workflow, change, dependencies) => {
  const project = createInitializedProject("wf-invalid-call");
  try {
    configureWorkflow(project);
    const file = ".nodulus/workflows/development-lifecycle.json";
    const definition = JSON.parse(readFileSync(path.join(project, file), "utf8"));
    definition.steps[1] = { id: "verify", kind: "workflow", workflow, inputs: { change } };
    definition.execution.dependsOn.verify = dependencies;
    writeJson(project, file, definition);
    const calls: ProviderInvocation[] = [];
    await expect(runWorkflow(request(project, "development-lifecycle"), providerFor({ calls }))).rejects.toMatchObject({ code: "CONFIGURATION_INVALID" });
    expect(calls).toHaveLength(0);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test.each([
  "legacy child", "nested recursion", "duplicate instance", "expanded collision", "extra input", "missing input", "child cap", "call resource",
])("WF-002 rejects unsupported or ambiguous composition: %s", async (scenario) => {
  const project = createInitializedProject("wf-invalid-composition");
  try {
    configureWorkflow(project);
    const parentFile = ".nodulus/workflows/development-lifecycle.json";
    const childFile = ".nodulus/workflows/test.json";
    const read = (file: string) => JSON.parse(readFileSync(path.join(project, file), "utf8"));
    const parent = read(parentFile);
    const child = read(childFile);
    if (scenario === "legacy child") writeJson(project, childFile, { id: "test", schemaVersion: 1, nodes: ["verify"] });
    if (scenario === "nested recursion") writeJson(project, childFile, { id: "test", schemaVersion: 3, steps: [
      { id: "again", kind: "workflow", workflow: "development-lifecycle", inputs: {} },
    ] });
    if (scenario === "duplicate instance") parent.steps.push(parent.steps[0]);
    if (scenario === "expanded collision") {
      parent.steps.push({ id: "IMPLEMENT--produce", kind: "node", node: "produce" });
      parent.execution.dependsOn["IMPLEMENT--produce"] = [];
    }
    if (scenario === "extra input") parent.steps[1].inputs.extra = parent.steps[1].inputs.change;
    if (scenario === "missing input") parent.steps[1].inputs = {};
    if (scenario === "child cap") {
      child.execution.maxConcurrency = 1;
      writeJson(project, childFile, child);
    }
    if (scenario === "call resource") parent.execution.resources = { verify: ["shared"] };
    writeJson(project, parentFile, parent);
    const calls: ProviderInvocation[] = [];
    await expect(runWorkflow(request(project, "development-lifecycle"), providerFor({ calls }))).rejects.toMatchObject({ code: "CONFIGURATION_INVALID" });
    expect(calls).toHaveLength(0);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test.each(["default", "named", "none"])("WF-002 preserves %s resource ownership between a child and a parent node", async (policy) => {
  const project = createInitializedProject("wf-resource-policy");
  try {
    configureWorkflow(project);
    const parentFile = ".nodulus/workflows/development-lifecycle.json";
    const childFile = ".nodulus/workflows/develop.json";
    const parent = JSON.parse(readFileSync(path.join(project, parentFile), "utf8"));
    const child = JSON.parse(readFileSync(path.join(project, childFile), "utf8"));
    parent.steps.push({ id: "parent-node", kind: "node", node: "produce" });
    parent.execution.dependsOn["parent-node"] = [];
    if (policy === "default") delete child.execution.resources.produce;
    else {
      const resources = policy === "named" ? ["shared"] : [];
      parent.execution.resources = { "parent-node": resources };
      child.execution.resources.produce = resources;
    }
    writeJson(project, parentFile, parent);
    writeJson(project, childFile, child);
    const calls: ProviderInvocation[] = [];
    const fixture = providerFor({ calls });
    let activeProducers = 0;
    let overlap = false;
    const result = await runWorkflow(request(project, "development-lifecycle"), {
      async invoke(call) {
        if (role(call) !== "produce") return fixture.invoke(call);
        activeProducers += 1;
        overlap ||= activeProducers > 1;
        try {
          await setTimeout(500);
          return await fixture.invoke(call);
        } finally {
          activeProducers -= 1;
        }
      },
    });
    expect(result.status).toBe("success");
    expect(calls.filter((call) => role(call) === "produce")).toHaveLength(2);
    expect(overlap).toBe(policy === "none");
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test("WF-003 resumes a child in a fresh process after its live definition changes", () => {
  const project = createInitializedProject("wf-resume-call");
  const driver = fileURLToPath(new URL("../fixtures/wf-composed-resume.mjs", import.meta.url));
  const invoke = (...args: string[]) => JSON.parse(execFileSync(process.execPath, [driver, project, ...args], { encoding: "utf8", timeout: 8000 }));
  try {
    configureWorkflow(project);
    const started = invoke("start");
    expect(started.calls).toEqual(["produce", "review"]);
    expect(started.result.status).toBe("needs_input");
    writeJson(project, ".nodulus/workflows/develop.json", { replacement: "This definition cannot run." });
    const resumed = invoke("resume", started.result.runId, started.result.result.request.id);
    expect(resumed.calls).toEqual(["review", "verify"]);
    expect(resumed.result).toMatchObject({ runId: started.result.runId, status: "success", result: { artifacts: [
      { name: "change", data: { text: "captured change" } }, { name: "report", data: { text: "Tested: captured change" } },
    ] } });
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}, 18000);

test("WF-002 isolates two instances of one child and accepts an ordinary node step", async () => {
  const project = createInitializedProject("wf-two-calls");
  try {
    configureWorkflow(project);
    writeJson(project, ".nodulus/workflows/two-tests.json", {
      schemaVersion: 3, id: "two-tests", inputs: { first: { contract: "change.v1" }, second: { contract: "change.v1" } },
      steps: [
        { id: "first", kind: "workflow", workflow: "test", inputs: { change: { from: "caller.first", contract: "change.v1" } } },
        { id: "second", kind: "workflow", workflow: "test", inputs: { change: { from: "caller.second", contract: "change.v1" } } },
        { id: "regular", kind: "node", node: "produce" },
      ],
      execution: { kind: "dag", maxConcurrency: 2, dependsOn: { first: [], second: [], regular: ["first", "second"] } },
      outputs: [
        { name: "first", from: "first.report", contract: "report.v1" },
        { name: "second", from: "second.report", contract: "report.v1" },
        { name: "regular", from: "regular.change", contract: "change.v1" },
      ],
    });
    const calls: ProviderInvocation[] = [];
    const result = await runWorkflow(request(project, "two-tests", { first: { text: "alpha" }, second: { text: "beta" } }), providerFor({ calls }));
    expect(result.status).toBe("success");
    expect(result.result).toMatchObject({ artifacts: [
      { name: "first", data: { text: "Tested: alpha" } }, { name: "second", data: { text: "Tested: beta" } },
      { name: "regular", data: { text: "validated change from develop" } },
    ] });
    expect(new Set(calls.map(({ nodeId }) => nodeId)).size).toBe(3);
    expect(calls.at(-1)?.nodeId).toBe("regular");
    const verifyPrompts = calls.filter((call) => role(call) === "verify").map((call) => call.prompt);
    expect(verifyPrompts).toHaveLength(2);
    expect(verifyPrompts.map((prompt) => prompt.split("Instructions for verify.\n").length - 1)).toEqual([1, 1]);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test.each([false, true])("WF-002 keeps internal child artifacts distinct from colliding caller input (caller input present: %s)", async (includeCallerInput) => {
  const project = createInitializedProject("wf-caller-prefix-collision");
  try {
    configureWorkflow(project);
    writeJson(project, ".nodulus/workflows/caller-collision.json", {
      schemaVersion: 3, id: "caller-collision",
      ...(includeCallerInput ? { inputs: { "injected--produce.change": { contract: "change.v1" } } } : {}),
      steps: [{ id: "caller.injected", kind: "workflow", workflow: "develop", inputs: {} }],
      execution: { kind: "dag", maxConcurrency: 2, dependsOn: { "caller.injected": [] } },
      outputs: [{ name: "change", from: "caller.injected.change", contract: "change.v1" }],
    });
    const calls: ProviderInvocation[] = [];
    const result = await runWorkflow(request(project, "caller-collision", includeCallerInput ? { "injected--produce.change": { text: "unrelated caller value" } } : undefined), providerFor({ calls }));
    expect(result.status).toBe("success");
    expect(calls.find((call) => role(call) === "review")?.inputs.change).toEqual({ text: "validated change from develop" });
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test.each([false, true])("WF-002 rejects caller-selector/ancestor-alias ambiguity (declared caller input: %s)", async (withInput) => {
  const project = createInitializedProject("wf-ambiguous-selector");
  try {
    configureWorkflow(project);
    const file = ".nodulus/workflows/development-lifecycle.json";
    const definition = JSON.parse(readFileSync(path.join(project, file), "utf8"));
    definition.steps[0].id = "caller.injected";
    definition.execution.dependsOn = { "caller.injected": [], verify: ["caller.injected"] };
    definition.steps[1].inputs.change.from = "caller.injected.change";
    definition.outputs[0].from = "caller.injected.change";
    if (withInput) definition.inputs = { "injected.change": { contract: "change.v1" } };
    writeJson(project, file, definition);
    const calls: ProviderInvocation[] = [];
    const input = withInput ? { "injected.change": { text: "unrelated caller value" } } : undefined;
    await expect(runWorkflow(request(project, "development-lifecycle", input), providerFor({ calls }))).rejects.toMatchObject({
      code: "CONFIGURATION_INVALID", message: expect.stringMatching(/reserved caller selector/),
    });
    expect(calls).toHaveLength(0);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test("WF-002 exposes aliases from an ordinary step whose physical ID is escaped", async () => {
  const project = createInitializedProject("wf-escaped-node");
  try {
    configureWorkflow(project);
    writeJson(project, ".nodulus/workflows/escaped-node.json", {
      schemaVersion: 3, id: "escaped-node", steps: [{ kind: "node", id: "caller.injected", node: "produce" }],
      execution: { kind: "dag", maxConcurrency: 1, dependsOn: { "caller.injected": [] } },
      outputs: [{ name: "change", from: "caller.injected.change", contract: "change.v1" }],
    });
    const calls: ProviderInvocation[] = [];
    const result = await runWorkflow(request(project, "escaped-node"), providerFor({ calls }));
    expect(result).toMatchObject({ status: "success", result: { artifacts: [{ name: "change", data: { text: "validated change from develop" } }] } });
    expect(calls.map(role)).toEqual(["produce"]);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});

test("WF-002 requires an explicit contract for composed request mappings before invoking", async () => {
  const project = createInitializedProject("wf-missing-call-contract");
  try {
    configureWorkflow(project);
    writeJson(project, ".nodulus/workflows/test.json", {
      schemaVersion: 2, id: "test", nodes: ["verify"],
      inputs: { change: { contract: "request.v1" } },
      execution: { kind: "dag", maxConcurrency: 2, dependsOn: { verify: [] } },
      outputs: [{ name: "report", from: "verify.report", contract: "report.v1" }],
    });
    const calls: ProviderInvocation[] = [];
    const definition = JSON.parse(readFileSync(path.join(project, ".nodulus/workflows/development-lifecycle.json"), "utf8"));
    const nodeFile = ".nodulus/nodes/verify.json";
    const node = JSON.parse(readFileSync(path.join(project, nodeFile), "utf8"));
    node.inputs.change.contract = "request.v1";
    writeJson(project, nodeFile, node);
    definition.steps[1].inputs.change = { from: "request" };
    writeJson(project, ".nodulus/workflows/development-lifecycle.json", definition);
    await expect(runWorkflow(request(project, "development-lifecycle"), providerFor({ calls }))).rejects.toMatchObject({ code: "CONFIGURATION_INVALID", message: expect.stringMatching(/explicit contract/) });
    expect(calls).toHaveLength(0);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});
