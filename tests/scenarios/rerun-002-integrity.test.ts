import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync, rmSync } from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { runCli, type CliDependencies } from "../../src/cli.js";
import type { ProviderInvocation } from "../../src/application/run-workflow.js";
import { createInitializedProject } from "../support/intake-project.js";
import { configureSequenceProject, sequenceSuccess } from "../support/workflow-sequence.js";

async function run(args: string[], project: string, calls: ProviderInvocation[], replies: ReturnType<typeof sequenceSuccess>[]) {
  let out = "";
  const dependencies: CliDependencies = { cwd: project, provider: { async invoke(invocation) { calls.push(invocation); return replies.shift()!; } } };
  const code = await runCli(["node", "nodulus", ...args], { writeOut: (value) => { out += value; }, writeErr: () => {} }, dependencies);
  return { code, envelope: JSON.parse(out) };
}

test("RERUN-002 resumes a clarified B rerun and sends only B's new output to C", async () => {
  const project = createInitializedProject("rerun-clarification"); const calls: ProviderInvocation[] = [];
  try {
    configureSequenceProject(project);
    const original = await run(["run", "--project", project, "--workflow", "example", "--request", "go", "--json"], project, calls, [sequenceSuccess("A", "findings", "finding.v1"), sequenceSuccess("B", "implementation", "implementation.v1"), sequenceSuccess("C", "review", "review.v1")]);
    calls.length = 0;
    const paused = await run(["rerun", original.envelope.runId, "--from", "build", "--project", project, "--confirm", "--json"], project, calls, [JSON.stringify({ status: "needs_input", request: { id: "clarify-b", questions: [{ id: "choice", message: "Choose" }], answerContract: { type: "object", required: ["choice"], properties: { choice: { type: "string" } }, additionalProperties: false } } })]);
    expect(paused.envelope.status).toBe("needs_input"); const answer = path.join(project, "answers.json"); writeFileSync(answer, JSON.stringify({ choice: "continue" }));
    const resumed = await run(["resume", paused.envelope.runId, "--project", project, "--request-id", paused.envelope.result.request.id, "--answers-file", answer, "--json"], project, calls, [sequenceSuccess("new B data", "implementation", "implementation.v1"), sequenceSuccess("new C data", "review", "review.v1")]);
    expect(resumed.envelope.status).toBe("success"); expect(calls.map(call => call.nodeId)).toEqual(["build", "build", "review"]);
    expect(calls[2]?.inputs).toEqual({ implementation: { text: "new B data" } });
    expect(calls[0]?.runId).toBe(calls[1]?.runId); expect(calls[1]?.runId).toBe(calls[2]?.runId);
  } finally { rmSync(project, { recursive: true, force: true }); }
});

test("RERUN-002 does not invoke C when rerun B fails", async () => {
  const project = createInitializedProject("rerun-fail-b"); const calls: ProviderInvocation[] = [];
  try {
    configureSequenceProject(project);
    const replies = [sequenceSuccess("A", "findings", "finding.v1"), sequenceSuccess("B", "implementation", "implementation.v1"), sequenceSuccess("C", "review", "review.v1")];
    const original = await run(["run", "--project", project, "--workflow", "example", "--request", "go", "--json"], project, calls, replies);
    const source = original.envelope.runId; calls.length = 0;
    const rerun = await run(["rerun", source, "--from", "build", "--project", project, "--confirm", "--json"], project, calls, [JSON.stringify({ status: "error", error: { code: "FIXTURE_FAILURE", message: "B failed" } })]);
    expect(rerun.envelope.status).toBe("error"); expect(calls.map(call => call.nodeId)).toEqual(["build"]);
  } finally { rmSync(project, { recursive: true, force: true }); }
});

test("RERUN-002 forks a settled node pause without answering or changing the source", async () => {
  const project = createInitializedProject("rerun-paused-source"); const calls: ProviderInvocation[] = [];
  try {
    configureSequenceProject(project);
    const original = await run(["run", "--workflow", "example", "--request", "go", "--json"], project, calls, [
      sequenceSuccess("A", "findings", "finding.v1"),
      JSON.stringify({ status: "needs_input", request: { id: "prompt-b", questions: [{ id: "choice", message: "Choose" }], answerContract: { type: "object" } } }),
    ]);
    expect(original.code).toBe(2);
    const id = original.envelope.runId;
    const base = path.join(project, ".nodulus", "runs", id);
    const source = ["run.json", "pending/request.json", "events.jsonl"].map((file) => readFileSync(path.join(base, file), "utf8"));
    calls.length = 0;
    for (const [file, tamper, originalBytes] of [
      ["pending/request.json", (bytes: string) => bytes.replace("Choose", "Injected question"), source[1]],
      ["events.jsonl", (bytes: string) => bytes.split("\n").filter(line => !line.includes('"event":"provider.call.completed"') || !line.includes('"nodeId":"analyze"')).join("\n"), source[2]],
    ] as const) {
      const bytes = tamper(originalBytes);
      expect(bytes).not.toBe(originalBytes);
      writeFileSync(path.join(base, file), bytes);
      const blocked = await run(["rerun", id, "--from", "build", "--confirm", "--json"], project, calls, []);
      expect(blocked.envelope.result.code).toBe("RERUN_SOURCE_DAMAGED");
      expect(readdirSync(path.dirname(base))).toEqual([id]);
      expect(calls).toHaveLength(0);
      writeFileSync(path.join(base, file), originalBytes);
    }
    const child = await run(["rerun", id, "--from", "build", "--model", "replacement", "--confirm", "--json"], project, calls, [
      sequenceSuccess("new B", "implementation", "implementation.v1"), sequenceSuccess("new C", "review", "review.v1"),
    ]);
    expect(child.envelope).toMatchObject({ status: "success" });
    expect(child.envelope.runId).not.toBe(id);
    expect(calls.map((call) => call.nodeId)).toEqual(["build", "review"]);
    expect(calls[0]?.providerProfile.model).toBe("replacement");
    expect(calls[1]?.inputs).toEqual({ implementation: { text: "new B" } });
    expect(["run.json", "pending/request.json", "events.jsonl"].map((file) => readFileSync(path.join(base, file), "utf8"))).toEqual(source);
  } finally { rmSync(project, { recursive: true, force: true }); }
});

test("RERUN-002 can retry a failed retry using inherited artifacts, but rejects tampering", async () => {
  const project = createInitializedProject("rerun-repeated"); const calls: ProviderInvocation[] = [];
  const error = JSON.stringify({ status: "error", error: { code: "FIXTURE_MODEL_UNAVAILABLE", message: "model retired" } });
  try {
    configureSequenceProject(project);
    const first = await run(["run", "--workflow", "example", "--request", "go", "--json"], project, calls, [sequenceSuccess("original A", "findings", "finding.v1"), error]);
    expect(first.envelope.status).toBe("error");
    const retry = (id: string, model: string, responses: string[]) => run(["rerun", id, "--from", "build", "--model", model, "--confirm", "--json"], project, calls, responses);
    const second = await retry(first.envelope.runId, "missing-replacement", [error]);
    expect(second.envelope.status).toBe("error");
    const third = await retry(second.envelope.runId, "working-replacement", [sequenceSuccess("new B", "implementation", "implementation.v1"), sequenceSuccess("new C", "review", "review.v1")]);
    expect(third.envelope.status).toBe("success");
    expect(calls.map((call) => call.nodeId)).toEqual(["analyze", "build", "build", "build", "review"]);
    expect(calls[3]?.providerProfile.model).toBe("working-replacement");
    expect(calls[4]?.inputs).toEqual({ implementation: { text: "new B" } });
    const runs = path.join(project, ".nodulus", "runs");
    const secondDefinitions = path.join(runs, second.envelope.runId, "context", "definitions.json");
    const drifted = JSON.parse(readFileSync(secondDefinitions, "utf8")); drifted.nodes[0].expectedOutputs[0].name = "renamed-findings"; writeFileSync(secondDefinitions, JSON.stringify(drifted));
    const beforeDrift = readdirSync(runs);
    const driftRejected = await retry(second.envelope.runId, "working-replacement", []);
    expect(driftRejected.envelope.result.code).toBe("RERUN_SOURCE_DAMAGED");
    expect(readdirSync(runs)).toEqual(beforeDrift);
    const file = path.join(runs, second.envelope.runId, "nodes", "analyze", "artifacts", "findings.json");
    const artifact = JSON.parse(readFileSync(file, "utf8")); artifact.data.text = "tampered"; writeFileSync(file, JSON.stringify(artifact));
    const before = readdirSync(runs);
    const rejected = await retry(second.envelope.runId, "working-replacement", []);
    expect(rejected.envelope.result.code).toBe("RERUN_SOURCE_DAMAGED");
    expect(readdirSync(runs)).toEqual(before);
    expect(calls).toHaveLength(5);
  } finally { rmSync(project, { recursive: true, force: true }); }
});

test("RERUN-002 rejects schema-valid tampered prefix output before creating a child or invoking a provider", async () => {
  const project = createInitializedProject("rerun-tampered"); const calls: ProviderInvocation[] = [];
  try {
    configureSequenceProject(project);
    const original = await run(["run", "--project", project, "--workflow", "example", "--request", "go", "--json"], project, calls, [sequenceSuccess("A", "findings", "finding.v1"), sequenceSuccess("B", "implementation", "implementation.v1"), sequenceSuccess("C", "review", "review.v1")]);
    const id = original.envelope.runId; const artifact = path.join(project, ".nodulus", "runs", id, "nodes", "analyze", "artifacts", "findings.json");
    const saved = JSON.parse(readFileSync(artifact, "utf8")); saved.data = { text: "tampered but valid" }; writeFileSync(artifact, JSON.stringify(saved));
    const before = readFileSync(path.join(project, ".nodulus", "runs", id, "run.json"), "utf8"); const n = calls.length;
    const result = await run(["rerun", id, "--from", "build", "--project", project, "--confirm", "--json"], project, calls, []);
    expect(result.envelope.status).toBe("error"); expect(calls).toHaveLength(n);
    expect(readFileSync(path.join(project, ".nodulus", "runs", id, "run.json"), "utf8")).toBe(before);
    expect(() => readFileSync(path.join(project, ".nodulus", "runs", id, "context", "rerun.json"), "utf8")).toThrow();
  } finally { rmSync(project, { recursive: true, force: true }); }
});

test("RERUN-002 rejects captured node order drift before creating a child", async () => {
  const project = createInitializedProject("rerun-order-drift"); const calls: ProviderInvocation[] = [];
  try {
    configureSequenceProject(project);
    const original = await run(["run", "--project", project, "--workflow", "example", "--request", "go", "--json"], project, calls, [sequenceSuccess("A", "findings", "finding.v1"), sequenceSuccess("B", "implementation", "implementation.v1"), sequenceSuccess("C", "review", "review.v1")]);
    const file = path.join(project, ".nodulus", "runs", original.envelope.runId, "context", "definitions.json");
    const definitions = JSON.parse(readFileSync(file, "utf8")); definitions.nodes.reverse(); writeFileSync(file, JSON.stringify(definitions));
    const before = calls.length;
    const result = await run(["rerun", original.envelope.runId, "--from", "build", "--project", project, "--confirm", "--json"], project, calls, []);
    expect(result.envelope.status).toBe("error"); expect(calls).toHaveLength(before);
    expect(readdirSync(path.join(project, ".nodulus", "runs"))).toHaveLength(1);
  } finally { rmSync(project, { recursive: true, force: true }); }
});

test("RERUN-002 rejects a missing terminal result before creating a child", async () => {
  const project = createInitializedProject("rerun-no-result"); const calls: ProviderInvocation[] = [];
  try {
    configureSequenceProject(project);
    const original = await run(["run", "--project", project, "--workflow", "example", "--request", "go", "--json"], project, calls, [sequenceSuccess("A", "findings", "finding.v1"), sequenceSuccess("B", "implementation", "implementation.v1"), sequenceSuccess("C", "review", "review.v1")]);
    rmSync(path.join(project, ".nodulus", "runs", original.envelope.runId, "result.json"));
    const before = calls.length;
    const result = await run(["rerun", original.envelope.runId, "--from", "build", "--project", project, "--confirm", "--json"], project, calls, []);
    expect(result.envelope.status).toBe("error"); expect(calls).toHaveLength(before);
    expect(readdirSync(path.join(project, ".nodulus", "runs"))).toHaveLength(1);
  } finally { rmSync(project, { recursive: true, force: true }); }
});

test.each(["malformed", "outside", "unconfirmed"])("RERUN-002 refuses %s source requests without creating a child", async (variant) => {
  const project = createInitializedProject(`rerun-${variant}`);
  const calls: ProviderInvocation[] = [];
  try {
    configureSequenceProject(project);
    const original = await run(["run", "--project", project, "--request", "go", "--json"], project, calls, [
      sequenceSuccess("A", "findings", "finding.v1"),
      sequenceSuccess("B", "implementation", "implementation.v1"),
      sequenceSuccess("C", "review", "review.v1"),
    ]);
    expect(original.code).toBe(0);
    const runs = path.join(project, ".nodulus", "runs");
    const id = original.envelope.runId;
    if (variant === "malformed") writeFileSync(path.join(runs, id, "inputs.json"), "{");
    if (variant === "outside") {
      const outside = path.resolve("AGENTS.md");
      const digest = createHash("sha256").update(readFileSync(outside, "utf8")).digest("hex");
      writeFileSync(path.join(runs, id, "references.json"), JSON.stringify([{ path: outside, mode: "workspace", sha256: digest }]));
    }
    const confirm = variant === "unconfirmed" ? [] : ["--confirm"];
    const result = await run(["rerun", id, "--from", "build", "--project", project, ...confirm, "--json"], project, calls, []);
    expect(result.envelope.result).toMatchObject({ code: variant === "unconfirmed" ? "RERUN_CONFIRMATION_REQUIRED" : "RERUN_SOURCE_DAMAGED" });
    expect(calls).toHaveLength(3);
    expect(readdirSync(runs)).toEqual([id]);
    expect(readdirSync(path.join(runs, id))).not.toContain(".resume.lock");
  } finally { rmSync(project, { recursive: true, force: true }); }
});

test("RERUN-002 rejects a missing empty workspace reference before provider calls", async () => {
  const project = createInitializedProject("rerun-empty-ref"); const calls: ProviderInvocation[] = [];
  try {
    configureSequenceProject(project);
    const original = await run(["run", "--project", project, "--workflow", "example", "--request", "go", "--json"], project, calls, [sequenceSuccess("A", "findings", "finding.v1"), sequenceSuccess("B", "implementation", "implementation.v1"), sequenceSuccess("C", "review", "review.v1")]);
    const root = path.join(project, ".nodulus", "runs", original.envelope.runId, "references.json"); const refs = JSON.parse(readFileSync(root, "utf8"));
    refs.push({ path: path.join(project, "missing-empty-reference.txt"), mode: "workspace", sha256: createHash("sha256").update("").digest("hex") }); writeFileSync(root, JSON.stringify(refs));
    const n = calls.length; const result = await run(["rerun", original.envelope.runId, "--from", "build", "--project", project, "--confirm", "--json"], project, calls, []);
    expect(result.envelope.status).toBe("error"); expect(calls).toHaveLength(n);
  } finally { rmSync(project, { recursive: true, force: true }); }
});
