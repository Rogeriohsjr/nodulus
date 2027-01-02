import { expect, test } from "vitest";
import { runCli } from "../../src/cli.js";
import { createInitializedProject } from "../support/intake-project.js";
import { configureSequenceProject, readProjectJson, setNodeInput, writeJson } from "../support/workflow-sequence.js";
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";

test("PRE-001 preflight validates a workflow offline without starting provider, validator, or run writes", async () => {
  const project = createInitializedProject("pre-001 offline");
  configureSequenceProject(project);
  const runs = path.join(project, ".nodulus", "runs");
  mkdirSync(runs, { recursive: true });
  const before = readdirSync(runs);
  const out: string[] = [];
  try {
    const code = await runCli(["node", "nodulus", "preflight", "--workflow", "example", "--project", project, "--json"], { writeOut: value => out.push(value), writeErr: () => {} });
    expect(code).toBe(0);
    expect(JSON.parse(out[0])).toMatchObject({ status: "success", runId: null, result: { workflow: { id: "example" }, nodes: [{ id: "analyze" }, { id: "build" }, { id: "review" }] } });
    expect(readdirSync(runs)).toEqual(before);
    out.length = 0;
    setNodeInput(project, "review", "implementation", { from: "missing.output", contract: "implementation.v1" });
    expect(await runCli(["node", "nodulus", "preflight", "--workflow", "example", "--project", project, "--live", "--json"], { writeOut: value => out.push(value), writeErr: () => {} })).toBe(1);
    expect(JSON.parse(out[0])).toMatchObject({ status: "error", runId: null, result: { code: "CONFIGURATION_INVALID" } });
    expect(readdirSync(runs)).toEqual(before);
  } finally { rmSync(project, { recursive: true, force: true }); }
});

test("PRE-001 offline preflight rejects duplicate final-node outputs without run writes", async () => {
  const project = createInitializedProject("pre-001 duplicate output");
  configureSequenceProject(project);
  const file = ".nodulus/nodes/review.json";
  const node = readProjectJson(project, file);
  node.expectedOutputs.push({ ...node.expectedOutputs[0] });
  writeJson(project, file, node);
  const out: string[] = [];
  try {
    expect(await runCli(["node", "nodulus", "preflight", "--workflow", "example", "--project", project, "--json"], { writeOut: value => out.push(value), writeErr: () => {} })).toBe(1);
    expect(JSON.parse(out[0])).toMatchObject({ status: "error", result: { code: "CONFIGURATION_INVALID" } });
    expect(existsSync(path.join(project, ".nodulus", "runs"))).toBe(false);
  } finally { rmSync(project, { recursive: true, force: true }); }
});

test("PRE-001 live preflight makes one bounded tool-free Ollama request per effective target", async () => {
  const project = createInitializedProject("pre-001 fixture live");
  configureSequenceProject(project);
  const calls: unknown[] = [];
  const server = await import("node:http").then(({ createServer }) => createServer((request, response) => {
    let body = "";
    request.on("data", chunk => { body += String(chunk); });
    request.on("end", () => {
      const payload = JSON.parse(body);
      calls.push({ url: request.url, body: payload });
      if (payload.model === "retired" || payload.model === "forbidden") {
        response.writeHead(payload.model === "retired" ? 404 : 403);
        response.end("raw provider details must not be printed");
        return;
      }
      if (payload.model === "redirect") {
        response.writeHead(307, { location: "/must-not-follow" });
        response.end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      if (payload.model === "malformed") { response.end("not JSON"); return; }
      if (payload.model === "oversized") { response.end("x".repeat(40_000)); return; }
      response.end(JSON.stringify({ model: payload.model === "wrong" ? "other" : payload.model, choices: [{ message: { role: "assistant", content: "ready" } }] }));
    });
  }));
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("fixture server did not bind");
  const settingsPath = path.join(project, ".nodulus", "settings.json");
  const { readFileSync, writeFileSync } = await import("node:fs");
  const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  settings.providerProfiles.fixture = { enabled: true, executable: "opencode", kind: "opencode", model: "ollama/qwen-local" };
  writeFileSync(settingsPath, JSON.stringify(settings));
  const config = { provider: { ollama: { npm: "@ai-sdk/openai-compatible", options: { baseURL: `http://127.0.0.1:${address.port}/v1` }, models: Object.fromEntries(["qwen-local", "retired", "forbidden", "redirect", "malformed", "oversized", "wrong"].map((name) => [name, { name }])) } } };
  writeJson(project, "opencode.json", config);
  const out: string[] = [];
  try {
    const code = await runCli(["node", "nodulus", "preflight", "--workflow", "example", "--project", project, "--live", "--json"], { writeOut: value => out.push(value), writeErr: () => {} });
    expect(code).toBe(0);
    expect(JSON.parse(out[0])).toMatchObject({ status: "success", result: { live: { status: "ready", groups: [{ nodeIds: ["analyze", "build", "review"] }] } } });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: "/v1/chat/completions", body: { model: "qwen-local", stream: false, max_tokens: 16 } });
    expect(JSON.stringify(calls[0])).not.toContain("tools");
    const reviewFile = ".nodulus/nodes/review.json";
    writeJson(project, reviewFile, { ...readProjectJson(project, reviewFile), providerProfile: "reviewer" });
    for (const [model, code] of [["retired", "PREFLIGHT_MODEL_OR_ENDPOINT_UNAVAILABLE"], ["forbidden", "PREFLIGHT_AUTH_FAILED"], ["redirect", "PREFLIGHT_REQUEST_FAILED"], ["malformed", "PREFLIGHT_REQUEST_FAILED"], ["oversized", "PREFLIGHT_REQUEST_FAILED"], ["wrong", "PREFLIGHT_INVALID_RESPONSE"]]) {
      settings.providerProfiles.reviewer = { ...settings.providerProfiles.fixture, model: `ollama/${model}` };
      writeFileSync(settingsPath, JSON.stringify(settings));
      out.length = 0; calls.length = 0;
      expect(await runCli(["node", "nodulus", "preflight", "--workflow", "example", "--project", project, "--live", "--json"], { writeOut: value => out.push(value), writeErr: () => {} })).toBe(1);
      expect(JSON.parse(out[0])).toMatchObject({ status: "error", runId: null, result: { live: { status: "not_ready", groups: [
        { model: "ollama/qwen-local", nodeIds: ["analyze", "build"], status: "ready" }, { model: `ollama/${model}`, nodeIds: ["review"], status: "failed", code },
      ] } } });
      expect(calls).toHaveLength(2);
      expect(out[0]).not.toContain("raw provider details");
      expect(existsSync(path.join(project, ".nodulus", "runs"))).toBe(false);
    }
    settings.providerProfiles.fixture.model = "ollama/unlisted";
    settings.providerProfiles.reviewer.model = "ollama/unlisted";
    writeFileSync(settingsPath, JSON.stringify(settings));
    out.length = 0; calls.length = 0;
    expect(await runCli(["node", "nodulus", "preflight", "--workflow", "example", "--project", project, "--live", "--json"], { writeOut: value => out.push(value), writeErr: () => {} })).toBe(1);
    expect(calls).toHaveLength(0);
    expect(JSON.parse(out[0]).result.live.groups.map(({ status }: { status: string }) => status)).toEqual(["unverified", "unverified"]);
  } finally { server.close(); rmSync(project, { recursive: true, force: true }); }
});

test("PRE-001 live preflight fails closed as unverified and nonzero without running workflow", async () => {
  const project = createInitializedProject("pre-001 live");
  configureSequenceProject(project);
  const out: string[] = [];
  try {
    const code = await runCli(["node", "nodulus", "preflight", "--workflow", "example", "--project", project, "--live", "--json"], { writeOut: value => out.push(value), writeErr: () => {} });
    expect(code).toBe(1);
    expect(JSON.parse(out[0])).toMatchObject({ status: "error", result: { live: { status: "not_ready", groups: [{ code: "PREFLIGHT_LIVE_UNVERIFIED", nodeIds: ["analyze", "build", "review"] }] } } });
  } finally { rmSync(project, { recursive: true, force: true }); }
});
