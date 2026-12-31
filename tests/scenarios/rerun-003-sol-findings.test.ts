import { readFileSync, readdirSync, writeFileSync, rmSync } from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { runCli, type CliDependencies } from "../../src/cli.js";
import type { ProviderInvocation } from "../../src/application/run-workflow.js";
import { createInitializedProject } from "../support/intake-project.js";
import { configureSequenceProject, sequenceSuccess } from "../support/workflow-sequence.js";

async function run(args: string[], project: string, calls: ProviderInvocation[], replies: string[]) {
  let out = "";
  const dependencies: CliDependencies = { cwd: project, provider: { async invoke(invocation) { calls.push(invocation); return replies.shift()!; } } };
  const code = await runCli(["node", "nodulus", ...args], { writeOut: (value) => { out += value; }, writeErr: () => {} }, dependencies);
  return { code, envelope: JSON.parse(out) };
}
const success = (...args: Parameters<typeof sequenceSuccess>) => sequenceSuccess(...args);
const originalReplies = () => [success("A", "findings", "finding.v1"), success("B", "implementation", "implementation.v1"), success("C", "review", "review.v1")];

test.each(["invalid provider output", "validator failure"])("RERUN-003 accepts settled run.failed evidence for %s before a retry", async (failureKind) => {
  const project = createInitializedProject(`rerun-failed-${failureKind.replaceAll(" ", "-")}`); const calls: ProviderInvocation[] = [];
  try {
    configureSequenceProject(project);
    let replies: string[];
    if (failureKind === "invalid provider output") {
      replies = [success("A", "findings", "finding.v1"), JSON.stringify({ status: "success", artifacts: [{ name: "wrong", contract: "implementation.v1", data: { text: "bad" } }] }), success("fixed B", "implementation", "implementation.v1"), success("C", "review", "review.v1")];
    } else {
      const nodeFile = path.join(project, ".nodulus", "nodes", "build.json");
      const node = JSON.parse(readFileSync(nodeFile, "utf8")); node.expectedOutputs[0].validator = "reject.mjs"; writeFileSync(nodeFile, JSON.stringify(node));
      writeFileSync(path.join(project, "reject.mjs"), 'process.stdout.write(JSON.stringify({valid:false,errors:["no"]}));');
      replies = [success("A", "findings", "finding.v1"), success("bad B", "implementation", "implementation.v1"), success("fixed B", "implementation", "implementation.v1"), success("C", "review", "review.v1")];
    }
    const original = await run(["run", "--project", project, "--workflow", "example", "--request", "go", "--json"], project, calls, replies);
    expect(original.envelope.status).toBe("error");
    if (failureKind === "validator failure") writeFileSync(path.join(project, "reject.mjs"), 'process.stdout.write(JSON.stringify({valid:true,errors:[]}));');
    const rerun = await run(["rerun", original.envelope.runId, "--from", "build", "--project", project, "--confirm", "--json"], project, calls, replies);
    expect(rerun.envelope.status).toBe("success");
    expect(calls.map((call) => call.nodeId)).toEqual(failureKind === "invalid provider output" ? ["analyze", "build", "build", "review"] : ["analyze", "build", "build", "review"]);
  } finally { rmSync(project, { recursive: true, force: true }); }
});

test("RERUN-002 refuses an active source under its production run lock without creating a child or calling providers", async () => {
  const project = createInitializedProject("rerun-active-lock"); const calls: ProviderInvocation[] = [];
  let releaseProvider!: (value: string) => void;
  let observedProvider!: () => void;
  const providerStarted = new Promise<void>((resolve) => { observedProvider = resolve; });
  const response = new Promise<string>((resolve) => { releaseProvider = resolve; });
  const invoke = (args: string[], provider: CliDependencies["provider"]) => {
    let stdout = "";
    const pending = runCli(["node", "nodulus", ...args], { writeOut: (value) => { stdout += value; }, writeErr: () => {} }, { cwd: project, provider });
    return { pending, output: () => stdout };
  };
  try {
    configureSequenceProject(project);
    const active = invoke(["run", "--workflow", "example", "--request", "go", "--json"], { async invoke(call) { calls.push(call); observedProvider(); return response; } });
    await providerStarted;
    const runs = path.join(project, ".nodulus", "runs"); const before = readdirSync(runs);
    let rerunOutput = "";
    const rejectedCode = await runCli(["node", "nodulus", "rerun", before[0]!, "--from", "analyze", "--project", project, "--confirm", "--json"], { writeOut: (value) => { rerunOutput += value; }, writeErr: () => {} }, { cwd: project, provider: { async invoke(call) { calls.push(call); return ""; } } });
    expect(rejectedCode).toBe(1);
    expect(JSON.parse(rerunOutput).result.code).toBe("RERUN_SOURCE_UNSUPPORTED");
    expect(readdirSync(runs)).toEqual(before);
    expect(calls).toHaveLength(1);
    releaseProvider(success("A", "findings", "finding.v1"));
    await active.pending;
  } finally { releaseProvider(success("A", "findings", "finding.v1")); rmSync(project, { recursive: true, force: true }); }
});

test("RERUN-002 rejects deleted suffix instruction from saved inputs", async () => {
  const project = createInitializedProject("rerun-missing-instruction"); const calls: ProviderInvocation[] = [];
  try {
    configureSequenceProject(project);
    const original = await run(["run", "--project", project, "--workflow", "example", "--request", "go", "--json"], project, calls, originalReplies());
    const root = path.join(project, ".nodulus", "runs", original.envelope.runId);
    const file = path.join(root, "context", "definitions.json"); const definitions = JSON.parse(readFileSync(file, "utf8"));
    const instruction = definitions.nodes.find((node: { id: string }) => node.id === "build").instructions[0];
    const inputFile = path.join(root, "inputs.json"); const inputs = JSON.parse(readFileSync(inputFile, "utf8"));
    inputs.instructions = inputs.instructions.filter((item: { path: string }) => path.resolve(project, item.path) !== path.resolve(project, instruction)); writeFileSync(inputFile, JSON.stringify(inputs));
    const result = await run(["rerun", original.envelope.runId, "--from", "build", "--project", project, "--confirm", "--json"], project, calls, []);
    expect(result.envelope.status).toBe("error"); expect(calls).toHaveLength(3); expect(readdirSync(path.join(project, ".nodulus", "runs"))).toHaveLength(1);
  } finally { rmSync(project, { recursive: true, force: true }); }
});

test("RERUN-002 rejects contradictory saved successful-attempt validation", async () => {
  const project = createInitializedProject("rerun-validation-contradiction"); const calls: ProviderInvocation[] = [];
  try {
    configureSequenceProject(project);
    const original = await run(["run", "--project", project, "--workflow", "example", "--request", "go", "--json"], project, calls, originalReplies());
    const validation = path.join(project, ".nodulus", "runs", original.envelope.runId, "nodes", "analyze", "attempt-001", "validation.json");
    writeFileSync(validation, JSON.stringify({ valid: false, outcome: "success", errors: [] }));
    const result = await run(["rerun", original.envelope.runId, "--from", "build", "--project", project, "--confirm", "--json"], project, calls, []);
    expect(result.envelope.status).toBe("error"); expect(calls).toHaveLength(3); expect(readdirSync(path.join(project, ".nodulus", "runs"))).toHaveLength(1);
  } finally { rmSync(project, { recursive: true, force: true }); }
});

test.each(["contract ID", "contract schema"])("rejects a suffix output with a missing %s before creating a child", async (missing) => {
  const project = createInitializedProject("rerun-missing-contract");
  const calls: ProviderInvocation[] = [];
  try {
    configureSequenceProject(project);
    const original = await run(["run", "--project", project, "--request", "go", "--json"], project, calls, originalReplies());
    expect(original.code).toBe(0);
    const runs = path.join(project, ".nodulus", "runs");
    const file = path.join(runs, original.envelope.runId, "context", "definitions.json");
    const definitions = JSON.parse(readFileSync(file, "utf8"));
    if (missing === "contract ID") delete definitions.nodes[1].expectedOutputs[0].contract;
    else delete definitions.contracts["implementation.v1"];
    writeFileSync(file, JSON.stringify(definitions));
    const result = await run(["rerun", original.envelope.runId, "--from", "build", "--project", project, "--confirm", "--json"], project, calls, []);
    expect(result.envelope.result).toMatchObject({ code: "RERUN_SOURCE_DAMAGED" });
    expect(calls).toHaveLength(3);
    expect(readdirSync(runs)).toEqual([original.envelope.runId]);
  } finally { rmSync(project, { recursive: true, force: true }); }
});

test("rejects a failed recorded validator despite a top-level success", async () => {
  const project = createInitializedProject("rerun-conflicting-validator");
  const calls: ProviderInvocation[] = [];
  try {
    configureSequenceProject(project);
    const nodeFile = path.join(project, ".nodulus", "nodes", "analyze.json");
    const node = JSON.parse(readFileSync(nodeFile, "utf8"));
    node.expectedOutputs[0].validator = "check.mjs";
    writeFileSync(nodeFile, JSON.stringify(node));
    writeFileSync(path.join(project, "check.mjs"), 'process.stdout.write(JSON.stringify({valid: true, errors: []}));');
    const original = await run(["run", "--project", project, "--request", "go", "--json"], project, calls, originalReplies());
    expect(original.code).toBe(0);
    const runs = path.join(project, ".nodulus", "runs");
    const file = path.join(runs, original.envelope.runId, "nodes", "analyze", "attempt-001", "validation.json");
    const validation = JSON.parse(readFileSync(file, "utf8"));
    expect(validation.validators).toMatchObject([{ name: "findings", valid: true }]);
    validation.validators[0].valid = false;
    writeFileSync(file, JSON.stringify(validation));
    const result = await run(["rerun", original.envelope.runId, "--from", "build", "--project", project, "--confirm", "--json"], project, calls, []);
    expect(result.envelope.result).toMatchObject({ code: "RERUN_SOURCE_DAMAGED" });
    expect(calls).toHaveLength(3);
    expect(readdirSync(runs)).toEqual([original.envelope.runId]);
  } finally { rmSync(project, { recursive: true, force: true }); }
});

test("RERUN-002 verifies exact inherited prefix bytes before resumed dispatch", async () => {
  const project = createInitializedProject("rerun-child-prefix-tamper"); const calls: ProviderInvocation[] = [];
  try {
    configureSequenceProject(project);
    const original = await run(["run", "--project", project, "--workflow", "example", "--request", "go", "--json"], project, calls, originalReplies()); calls.length = 0;
    const pauseResponse = JSON.stringify({ status: "needs_input", request: { id: "clarify-b", questions: [{ id: "choice", message: "Choose" }], answerContract: { type: "object", required: ["choice"], properties: { choice: { type: "string" } }, additionalProperties: false } } });
    const paused = await run(["rerun", original.envelope.runId, "--from", "build", "--project", project, "--confirm", "--json"], project, calls, [pauseResponse]);
    const child = path.join(project, ".nodulus", "runs", paused.envelope.runId); const artifact = path.join(child, "nodes", "analyze", "artifacts", "findings.json");
    const saved = JSON.parse(readFileSync(artifact, "utf8")); saved.data = { text: "different but valid" }; writeFileSync(artifact, JSON.stringify(saved));
    const answer = path.join(project, "answers.json"); writeFileSync(answer, JSON.stringify({ choice: "continue" })); const count = calls.length;
    const result = await run(["resume", paused.envelope.runId, "--project", project, "--request-id", paused.envelope.result.request.id, "--answers-file", answer, "--json"], project, calls, []);
    expect(result.envelope.status).toBe("error"); expect(calls).toHaveLength(count);
  } finally { rmSync(project, { recursive: true, force: true }); }
});
