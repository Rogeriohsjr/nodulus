import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { initializeProject } from "../../src/core/initialize-project.js";
import { LocalProjectFiles } from "../../src/adapters/storage/local-project-files.js";
import { runCli } from "../../src/cli.js";

export type FixtureProviderKind = "codex" | "cursor" | "opencode" | "claude";

export async function createProviderScenario(kind: FixtureProviderKind, mode = "success", options: Record<string, unknown> = {}): Promise<{ project: string; logPath: string; probePath: string; invocationPath: string }> {
  const project = mkdtempSync(path.join(tmpdir(), `Nodulus ${kind} & % ü `));
  await initializeProject(new LocalProjectFiles(project));
  const fixtureDirectory = path.join(project, ".nodulus", "fixtures");
  mkdirSync(fixtureDirectory, { recursive: true });
  const scriptPath = path.join(fixtureDirectory, `${kind}-fixture.mjs`);
  const logPath = path.join(fixtureDirectory, "provider-invocations.jsonl");
  const probePath = path.join(fixtureDirectory, "provider-probes.jsonl");
  const invocationPath = path.join(fixtureDirectory, "provider-invocation-order.jsonl");
  const controlPath = path.join(fixtureDirectory, "provider-control.json");
  writeFileSync(controlPath, JSON.stringify({ mode }), "utf8");
  writeFileSync(scriptPath, providerFixtureSource(kind, logPath, probePath, invocationPath, controlPath), "utf8");
  const executable = writeWrapper(project, kind, scriptPath);

  const settingsPath = path.join(project, ".nodulus", "settings.json");
  const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  settings.providerProfiles.fixture = {
    kind,
    enabled: true,
    executable,
    model: kind === "opencode" ? "ollama/qwen3.5:9b" : "fixture-model",
    timeoutMs: 5000,
    capabilities: mode.startsWith("repair-") ? ["responseRepair"] : [],
    credentials: { token: "fixture-secret-must-not-be-captured" },
    ...options,
  };
  writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
  const nodePath = path.join(project, ".nodulus", "nodes", "example.json");
  const node = JSON.parse(readFileSync(nodePath, "utf8"));
  node.providerProfile = "fixture";
  node.inputs = { request: { from: "request", contract: "request.v1" } };
  if (mode === "stream-validator-reject" || mode === "stream-multiple-blocks") {
    node.expectedOutputs[0].validator = ".nodulus/validators/reject.mjs";
    mkdirSync(path.join(project, ".nodulus", "validators"), { recursive: true });
    const artifactPath = path.join(project, ".nodulus", "fixtures", "provider-artifact.json");
    const markerPath = path.join(project, ".nodulus", "fixtures", "validator-ran.txt");
    writeFileSync(artifactPath, JSON.stringify({ message: mode === "stream-validator-reject" ? "mismatched disk artifact" : "fixture result" }), "utf8");
    const expectedData = mode === "stream-multiple-blocks" ? "joined blocks" : "fixture result";
    const source = [
      "import { readFileSync, writeFileSync } from 'node:fs';",
      "let input = ''; for await (const chunk of process.stdin) input += chunk;",
      "const artifact = JSON.parse(input);",
      `const diskArtifact = JSON.parse(readFileSync(${JSON.stringify(artifactPath)}, 'utf8'));`,
      `writeFileSync(${JSON.stringify(markerPath)}, 'validator executed');`,
      "const valid = JSON.stringify(artifact) === JSON.stringify(diskArtifact);",
      `process.stdout.write(JSON.stringify({ valid, errors: valid ? [] : ['fixture validator rejected disk artifact; expected artifact data to match ${expectedData}'] }));`,
      "",
    ].join("\n");
    writeFileSync(path.join(project, ".nodulus", "validators", "reject.mjs"), source, "utf8");
  }
  if (mode === "named-outputs") {
    node.expectedOutputs = [
      { name: "primary", contract: "example.v1" },
      { name: "secondary", contract: "example.v1" },
    ];
    writeFileSync(path.join(project, ".nodulus", "instructions", "example.md"), "# Example workflow\n\nRead the request and return the configured output artifacts.\n", "utf8");
  }
  if (mode.startsWith("stream-") && mode !== "stream-multiple-blocks") {
    const workflowPath = path.join(project, ".nodulus", "workflows", "example.json");
    const workflow = JSON.parse(readFileSync(workflowPath, "utf8"));
    workflow.nodes.push("successor");
    writeFileSync(workflowPath, `${JSON.stringify(workflow, null, 2)}\n`, "utf8");
    const successor = { ...node, id: "successor", expectedOutputs: [{ name: "example", contract: "example.v1" }] };
    writeFileSync(path.join(project, ".nodulus", "nodes", "successor.json"), `${JSON.stringify(successor, null, 2)}\n`, "utf8");
  }
  writeFileSync(nodePath, `${JSON.stringify(node, null, 2)}\n`, "utf8");
  return { project, logPath, probePath, invocationPath };
}

export async function runDefaultProviderCli(project: string, request: string): Promise<{ code: number; stdout: string; stderr: string; envelope: any }> {
  let stdout = "";
  let stderr = "";
  const code = await runCli(
    ["node", "nodulus", "run", "--project", project, "--request", request, "--json"],
    { writeOut: (text) => { stdout += text; }, writeErr: (text) => { stderr += text; } },
    { cwd: project },
  );
  return { code, stdout, stderr, envelope: JSON.parse(stdout) };
}

export async function resumeDefaultProviderCli(project: string, runId: string, requestId: string, answersPath: string): Promise<{ code: number; stdout: string; stderr: string; envelope: any }> {
  let stdout = "";
  let stderr = "";
  const code = await runCli(
    ["node", "nodulus", "resume", runId, "--request-id", requestId, "--answers-file", answersPath, "--project", project, "--json"],
    { writeOut: (text) => { stdout += text; }, writeErr: (text) => { stderr += text; } },
    { cwd: project },
  );
  return { code, stdout, stderr, envelope: JSON.parse(stdout) };
}

export function readProviderCalls(logPath: string): any[] {
  try {
    return readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  } catch { return []; }
}

export function cleanupProviderProject(project: string): void {
  rmSync(project, { recursive: true, force: true });
}

function writeWrapper(project: string, kind: FixtureProviderKind, scriptPath: string): string {
  if (process.platform === "win32") {
    const wrapper = path.join(project, ".nodulus", "fixtures", `${kind} fixture & % ü.cmd`);
    // The runner sets cwd to the project. Keep the batch script's own literal
    // free of the temporary directory's shell-sensitive characters.
    const relativeScript = path.relative(project, scriptPath);
    writeFileSync(wrapper, `@echo off\r\n"${process.execPath}" "${relativeScript}" %*\r\nexit /b %ERRORLEVEL%\r\n`, "utf8");
    return wrapper;
  }
  const wrapper = path.join(project, ".nodulus", "fixtures", `${kind} fixture & % ü.sh`);
  writeFileSync(wrapper, `#!/bin/sh\nexec '${process.execPath}' '${scriptPath}' "$@"\n`, "utf8");
  chmodSync(wrapper, 0o755);
  return wrapper;
}

function providerFixtureSource(kind: FixtureProviderKind, logPath: string, probePath: string, invocationPath: string, controlPath: string): string {
  return [
    "import { spawn } from 'node:child_process'; import { appendFileSync, existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'; import path from 'node:path';",
    "const args = process.argv.slice(2);",
    `const kind = ${JSON.stringify(kind)};`,
    `const logPath = ${JSON.stringify(logPath)};`,
    `const probePath = ${JSON.stringify(probePath)};`,
    `const invocationPath = ${JSON.stringify(invocationPath)};`,
    `const controlPath = ${JSON.stringify(controlPath)};`,
    `const observedFixtureDirectory = ${JSON.stringify(path.resolve("tests/fixtures/providers/claude"))};`,
    "const mode = JSON.parse(readFileSync(controlPath, 'utf8')).mode;",
    "const readFlag = (flag) => { const index = args.indexOf(flag); return index < 0 ? undefined : args[index + 1]; };",
    "let stdin = ''; for await (const chunk of process.stdin) stdin += chunk;",
    "const v2 = mode.startsWith('v2-') || mode === 'repair-v2'; const strictEnvelope = mode.startsWith('strict-envelope-');",
    "const strictMode = strictEnvelope ? mode.slice('strict-envelope-'.length) : mode;",
    "const logInvocation = (type) => appendFileSync(invocationPath, JSON.stringify({ type, argv: args, cwd: process.cwd(), pid: process.pid }) + '\\n');",
    "const logProbe = () => { appendFileSync(probePath, JSON.stringify({ kind, argv: args, cwd: process.cwd() }) + '\\n'); logInvocation('probe'); };",
    "if (args[0] === '--version') { logProbe(); process.stdout.write(mode.startsWith('observed-') && kind === 'claude' ? 'claude 2.1.295' : mode === 'unrecognized-version' || mode === 'unsupported-version' && kind === 'claude' ? 'provider fixture version unavailable' : mode === 'unsupported-version' || mode === 'old-version' ? (kind === 'codex' ? 'codex-cli 0.0.1' : kind === 'opencode' ? 'opencode 0.0.1' : kind === 'claude' ? 'claude 2.0.0' : 'Cursor fixture version unavailable') : (kind === 'codex' ? 'codex-cli 0.144.4' : kind === 'opencode' ? (mode === 'future-version' ? 'opencode v3.0.0' : v2 ? 'opencode v2.7.0' : 'opencode 1.18.32') : kind === 'claude' ? 'claude 2.1.294' : 'agent fixture version 1.0.0')); process.exit(0); }",
    "if (kind === 'opencode' && (args[0] === 'models' || args[0] === '--standalone' && args[1] === 'models')) { logProbe(); if (args.includes('--format')) { process.stderr.write('unknown option --format'); process.exit(2); } if (JSON.stringify(args) !== JSON.stringify(v2 ? ['--standalone', 'models'] : ['models', 'ollama'])) { process.stderr.write('fixture requires opencode models ollama'); process.exit(64); } if ((mode === 'model-unavailable' || mode === 'v2-model-unavailable')) { process.stdout.write('ollama/qwen3.5:9b-extended\\nollama/other:latest\\n'); process.exit(0); } process.stdout.write('ollama/qwen3.5:9b-extended\\nollama/qwen3.5:9b\\nollama/other:latest\\n' + (v2 ? 'anthropic/fixture:latest\\n' : '')); process.exit(0); }",
    "if (kind === 'codex' && args[0] === 'login' && args[1] === 'status') { logProbe(); if (mode === 'auth-failure') { process.stderr.write('fixture reports login required'); process.exit(1); } process.stdout.write('Logged in'); process.exit(0); }",
    "if (kind === 'cursor' && args[0] === 'status' && args.includes('--format') && readFlag('--format') === 'json') { logProbe(); if (mode === 'auth-failure') { process.stderr.write('fixture status check failed'); process.exit(1); } if (mode === 'auth-json-unauthenticated') { process.stdout.write(JSON.stringify({ status: 'unauthenticated', isAuthenticated: false, hasAccessToken: false, hasRefreshToken: false, message: 'Not logged in' }, null, 2)); process.exit(0); } process.stdout.write(JSON.stringify({ status: 'authenticated', isAuthenticated: true, hasAccessToken: true, hasRefreshToken: true })); process.exit(0); }",
    "if (kind === 'claude' && args[0] === 'auth' && args[1] === 'status') { logProbe(); if (mode === 'auth-failure') { process.stderr.write('fixture auth probe failed'); process.exit(1); } process.stdout.write(JSON.stringify({ loggedIn: mode !== 'signed-out' })); process.exit(0); }",
    "let promptFile;",
    "if (kind === 'cursor') { const prompt = readFlag('-p') ?? ''; const prefix = 'Read the complete captured prompt at '; if (prompt.startsWith(prefix)) { promptFile = prompt.slice(prefix.length); } }",
    "const promptContents = promptFile && existsSync(promptFile) ? readFileSync(promptFile, 'utf8') : '';",
    "const callCount = (() => { try { return readFileSync(logPath, 'utf8').split('\\n').filter(Boolean).length; } catch { return 0; } })();",
    "const repairMode = mode.startsWith('repair-');",
    "const isOpenCodeRepair = kind === 'opencode' && readFlag('--agent') === 'nodulus-response';",
    "const capturedProviderResult = mode === 'observed-success' ? JSON.parse(readFileSync(path.join(observedFixtureDirectory, 'haiku-success.json'), 'utf8')).payload : mode === 'observed-controlled-error' ? JSON.parse(readFileSync(path.join(observedFixtureDirectory, 'haiku-controlled-error.json'), 'utf8')).payload : null;",
    "const rawResponse = capturedProviderResult ? capturedProviderResult.structured_output?.response ?? '' : mode === 'error-response' ? JSON.stringify({ status: 'error', error: { code: 'FIXTURE_STOP', message: 'Stop the workflow.' } }) : mode === 'invalid-artifact' ? JSON.stringify({ status: 'success', artifacts: [{ name: 'example', contract: 'example.v1', data: { unexpected: true } }] }) : strictMode === 'invalid' ? JSON.stringify({ response: 42 }) : mode === 'invalid-outcome' ? JSON.stringify({ status: 'success', artifacts: [] }) : repairMode ? JSON.stringify({ status: 'success', artifacts: [{ name: 'example', contract: 'example.v1', data: { message: 'fixture result' } }] }).slice(0, -1) : strictMode === 'malformed' || strictMode === 'invalid-response' || mode === 'invalid-response' ? 'not JSON' : strictMode === 'error' ? JSON.stringify({ status: 'error', error: { code: 'FIXTURE_ERROR', message: 'Fixture requested an error outcome.' } }) : (strictMode === 'pause-then-success' || mode === 'pause-then-success') && callCount === 0 ? JSON.stringify({ status: 'needs_input', request: { id: 'fixture-question', questions: [{ id: 'confirmed', message: 'Confirm?' }], answerContract: { type: 'object', properties: { confirmed: { type: 'boolean' } }, required: ['confirmed'], additionalProperties: false } } }) : mode === 'named-outputs' ? JSON.stringify({ status: 'success', artifacts: [{ name: 'primary', contract: 'example.v1', data: { message: 'fixed primary fixture' } }, { name: 'secondary', contract: 'example.v1', data: { message: 'fixed secondary fixture' } }] }) : JSON.stringify({ status: 'success', artifacts: [{ name: 'example', contract: 'example.v1', data: { message: mode === 'split-unicode-response' ? 'split Ω 🦊 response' : kind === 'claude' && readFlag('--model') === 'haiku' ? 'haiku accepted artifact' : kind === 'claude' && readFlag('--model') === 'sonnet' ? 'sonnet final result' : 'fixture result' } }] });",
    "if (kind === 'cursor' && mode === 'stream-multiple-blocks') writeFileSync(process.cwd() + '/.nodulus/fixtures/provider-artifact.json', JSON.stringify({ message: 'joined blocks' })); if (kind === 'cursor' && mode === 'stream-validator-reject') writeFileSync(process.cwd() + '/.nodulus/fixtures/provider-artifact.json', JSON.stringify({ message: 'mismatched disk artifact' }));",
    "let schemaValid = !strictEnvelope; if (kind === 'codex' && strictEnvelope) { try { const schema = JSON.parse(readFileSync(readFlag('--output-schema'), 'utf8')); schemaValid = schema.type === 'object' && schema.additionalProperties === false && Object.keys(schema.properties ?? {}).length === 1 && schema.properties.response?.type === 'string' && JSON.stringify(schema.required) === JSON.stringify(['response']); } catch { schemaValid = false; } }",
    "const response = kind === 'codex' ? strictMode === 'invalid' ? JSON.stringify({ response: 42 }) : JSON.stringify({ response: rawResponse }) : rawResponse;",
    "if (kind === 'claude') { const valued = new Set(['--output-format', '--json-schema', '--model', '--max-turns', '--max-budget-usd', '--tools', '--mcp-config']); const flags = new Set(['-p', '--no-session-persistence', '--safe-mode', '--strict-mcp-config']); for (let i = 0; i < args.length; i++) { if (valued.has(args[i])) { if (i + 1 >= args.length) { process.stderr.write('missing Claude flag value'); process.exit(91); } i++; } else if (!flags.has(args[i])) { process.stderr.write('unexpected Claude flag: ' + args[i]); process.exit(92); } } if (args[0] !== '-p' || readFlag('--output-format') !== 'json' || !args.includes('--json-schema') || !args.includes('--no-session-persistence')) { process.stderr.write('required Claude transport flag missing'); process.exit(93); } if (readFlag('--tools') === '' && (!args.includes('--strict-mcp-config') || readFlag('--mcp-config') !== JSON.stringify({ mcpServers: {} }))) { appendFileSync(logPath, JSON.stringify({ kind, argv: args, cwd: process.cwd(), stdin, promptFile, promptContents, pid: process.pid }) + '\\n'); process.stderr.write('Error: Invalid MCP configuration:\\nmcpServers: Invalid input: expected record, received undefined\\n'); process.exit(1); } if (callCount >= 2) { process.stderr.write('unexpected extra Claude inference'); process.exit(94); } }",
    "if (kind === 'opencode') { const probes = (() => { try { return readFileSync(probePath, 'utf8').split('\\n').filter(Boolean).map(line => JSON.parse(line).argv); } catch { return []; } })(); if (JSON.stringify(probes) !== JSON.stringify([['--version'], v2 ? ['--standalone', 'models'] : ['models', 'ollama']])) { process.stderr.write('fixture requires successful version and exact model discovery before OpenCode inference'); process.exit(64); } }",
    "appendFileSync(logPath, JSON.stringify({ kind, argv: args, cwd: process.cwd(), stdin, promptFile, promptContents, pid: process.pid, ...(strictEnvelope ? { schemaValid } : {}) }) + '\\n'); logInvocation('run');",
    "if (kind === 'codex' && strictEnvelope && strictMode !== 'invalid' && !schemaValid) { process.stderr.write('fixture requires strict response-string output schema'); process.exit(65); }",
    "if (kind === 'claude' && mode === 'observed-mcp-startup-failure') { const captured = JSON.parse(readFileSync(path.join(observedFixtureDirectory, 'mcp-empty-config-startup-failure.json'), 'utf8')); process.stdout.write(captured.stdout); process.stderr.write(captured.stderr); process.exit(captured.exitCode); }",
    "if (kind === 'opencode') { if (v2 && !isOpenCodeRepair && JSON.stringify(args) !== JSON.stringify(['--standalone', 'run', '--format', 'json', '--thinking', '--model', 'ollama/qwen3.5:9b', '--agent', 'build'])) { process.stderr.write('fixture requires OpenCode v2 standalone build without legacy --dir'); process.exit(64); } const emit = (type, part) => process.stdout.write(JSON.stringify({ type, part }) + '\\n'); if (isOpenCodeRepair) { const repairDirectory = readFlag('--dir'); const expected = [...(v2 ? ['--standalone'] : []), 'run', '--format', 'json', '--thinking', '--model', 'ollama/qwen3.5:9b', '--agent', 'nodulus-response', '--session', 'fixture-response-only-session', ...(v2 ? [] : ['--dir', repairDirectory])]; if (!v2 && (!repairDirectory || realpathSync(repairDirectory) !== realpathSync(process.cwd()))) { process.stderr.write('fixture requires the repair directory to resolve to the project cwd'); process.exit(67); } if (!repairMode || JSON.stringify(args) !== JSON.stringify(expected)) { process.stderr.write('fixture rejects repair without the response-only agent and captured session'); process.exit(66); } if (mode === 'repair-process-failure') { process.stdout.write('fixture response-only repair stdout'); process.stderr.write('fixture response-only repair stderr'); process.exit(24); } const earlierRepairMessageID = 'fixture-repair-earlier-tool'; const finalMessageID = `fixture-repair-final-${callCount}`; const repaired = JSON.stringify({ status: 'success', artifacts: [{ name: 'example', contract: 'example.v1', data: { message: mode === 'repair-multiple' ? 'fixture second repair result' : 'fixture repaired result' } }] }); const repairResponse = mode === 'repair-multiple' && callCount === 1 ? repaired.slice(0, -1) : repaired; emit('step_start', { messageID: earlierRepairMessageID }); emit('reasoning', { messageID: earlierRepairMessageID, text: JSON.stringify({ status: 'error', error: { code: 'EARLIER_REPAIR_REASONING', message: 'Ignore this earlier repair reasoning.' } }) }); emit('text', { messageID: earlierRepairMessageID, text: JSON.stringify({ status: 'success', artifacts: [{ name: 'example', contract: 'example.v1', data: { message: 'earlier repair text distractor' } }] }) }); emit('step_finish', { messageID: earlierRepairMessageID, reason: 'tool-calls' }); emit('step_start', { messageID: finalMessageID, sessionID: 'fixture-response-only-session' }); emit('reasoning', { messageID: finalMessageID, text: JSON.stringify({ status: 'error', error: { code: 'REPAIR_REASONING', message: 'Do not select this when text exists.' } }) }); emit('text', { messageID: finalMessageID, text: repairResponse }); emit('step_finish', { messageID: finalMessageID, reason: 'stop' }); process.exit(0); } if (mode === 'timeout') { process.stdout.write('fixture OpenCode timeout stdout'); process.stderr.write('fixture OpenCode timeout stderr'); await new Promise(resolve => setTimeout(resolve, 3000)); } if (mode === 'nonzero-exit') { process.stderr.write('fixture OpenCode failure'); process.exit(23); } if (mode === 'output-limit') { await new Promise(resolve => process.stdout.write('x'.repeat(3 * 1024 * 1024), resolve)); process.exit(0); } if (mode === 'malformed-event') { process.stdout.write('{not JSON}\\n'); process.exit(0); } const earlierMessageID = 'fixture-earlier-tool'; const finalMessageID = 'fixture-final-assistant'; const earlierText = JSON.stringify({ status: 'success', artifacts: [{ name: 'example', contract: 'example.v1', data: { message: 'earlier text distractor' } }] }); const finalReasoning = JSON.stringify({ status: 'success', artifacts: [{ name: 'example', contract: 'example.v1', data: { message: 'final reasoning distractor' } }] }); emit('step_start', { messageID: earlierMessageID }); emit('reasoning', { messageID: earlierMessageID, text: JSON.stringify({ status: 'error', error: { code: 'EARLIER_REASONING', message: 'Ignore this earlier reasoning.' } }) }); emit('text', { messageID: earlierMessageID, text: earlierText }); emit('tool', { messageID: earlierMessageID, tool: 'write' }); emit('step_finish', { messageID: earlierMessageID, reason: 'tool-calls' }); emit('step_start', { messageID: finalMessageID, ...(mode === 'repair-missing-session' ? {} : repairMode ? { sessionID: 'fixture-response-only-session' } : {}) }); if (mode === 'reasoning-only') { emit('reasoning', { messageID: finalMessageID, text: rawResponse }); } else if (mode !== 'missing-text') { emit('reasoning', { messageID: finalMessageID, text: finalReasoning }); const midpoint = Math.ceil(rawResponse.length / 2); emit('text', { messageID: finalMessageID, text: rawResponse.slice(0, midpoint) }); emit('text', { messageID: finalMessageID, text: rawResponse.slice(midpoint) }); } emit('step_finish', { messageID: finalMessageID, reason: 'stop' }); }",
    "else if (kind === 'claude') { const schemaText = readFlag('--json-schema'); let schemaValid = false; try { const schema = JSON.parse(schemaText); schemaValid = schema.type === 'object' && schema.additionalProperties === false && Object.keys(schema.properties ?? {}).length === 1 && schema.properties.response?.type === 'string' && JSON.stringify(schema.required) === JSON.stringify(['response']); } catch {} if (!schemaValid) { process.stderr.write('fixture requires the Claude response-string schema'); process.exit(93); } if (mode === 'timeout') { const child = spawn(process.execPath, ['-e', 'setInterval(() => undefined, 1000)'], { stdio: 'ignore' }); writeFileSync(path.join(path.dirname(controlPath), 'timeout-child.pid'), String(child.pid), 'utf8'); setInterval(() => undefined, 1000); } else if (mode === 'overflow') { process.stdout.write('x'.repeat(3 * 1024 * 1024)); } else if (mode === 'provider-rejected-model') { process.stderr.write('model is unavailable'); process.exit(42); } else if (mode === 'invalid-response') { process.stdout.write('not JSON'); } else if (capturedProviderResult) { process.stdout.write(JSON.stringify(capturedProviderResult)); } else { const transport = mode === 'api-failure' ? { type: 'result', subtype: 'error_max_turns', is_error: true, errors: ['turn limit reached'] } : mode === 'budget-failure' ? { type: 'result', subtype: 'error_max_budget_usd', is_error: true, errors: ['budget limit reached'] } : mode === 'missing-structured-output' ? { type: 'result', subtype: 'success', is_error: false, result: response } : { type: 'result', subtype: 'success', is_error: false, structured_output: { response }, ...(callCount === 0 ? { usage: { input_tokens: 17, output_tokens: 8, cache_read_input_tokens: 3, cache_creation_input_tokens: 0 }, total_cost_usd: 0.001 } : {}) }; const transportText = JSON.stringify(transport); if (mode === 'split-unicode-response') { const transport = Buffer.from(transportText, 'utf8'); const omega = Buffer.from('Ω'); const fox = Buffer.from('🦊'); const omegaOffset = transport.indexOf(omega); const foxOffset = transport.indexOf(fox); if (omegaOffset < 0 || foxOffset < 0) throw new Error('split Unicode fixture markers were not found in the transport'); const slices = [transport.subarray(0, omegaOffset + 1), transport.subarray(omegaOffset + 1, foxOffset + 2), transport.subarray(foxOffset + 2)]; for (let index = 0; index < slices.length; index += 1) { process.stdout.write(slices[index]); if (index < slices.length - 1) await new Promise(resolve => setTimeout(resolve, 1)); } } else process.stdout.write(transportText); } } else if (kind === 'codex') { const output = readFlag('--output-last-message'); if (output) writeFileSync(output, response, 'utf8'); process.stdout.write(JSON.stringify({ type: 'turn.completed' }) + '\\n'); }",
    "else if (kind === 'cursor' && mode === 'stream-multiple-blocks' && readFlag('--output-format') === 'json') { const aggregate = 'I will inspect the project first.\\n' + JSON.stringify({ status: 'success', artifacts: [{ name: 'example', contract: 'example.v1', data: { message: 'earlier duplicate outcome' } }] }) + '\\n' + JSON.stringify({ status: 'success', artifacts: [{ name: 'example', contract: 'example.v1', data: { message: 'joined blocks' } }] }); process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: aggregate })); } else if (kind === 'cursor' && mode.startsWith('stream-')) { const emit = event => process.stdout.write(JSON.stringify(event) + '\\n'); const outcome = mode === 'stream-needs-input' ? JSON.stringify({ status: 'needs_input', request: { id: 'fixture-question', questions: [{ id: 'confirmed', message: 'Confirm?' }], answerContract: { type: 'object', properties: { confirmed: { type: 'boolean' } }, required: ['confirmed'], additionalProperties: false } } }) : mode === 'stream-error' ? JSON.stringify({ status: 'error', error: { code: 'FIXTURE_ERROR', message: 'Fixture requested an error outcome.' } }) : mode === 'stream-final-malformed' ? 'not JSON' : mode === 'stream-final-empty' ? '' : rawResponse; emit({ type: 'system', subtype: 'init' }); emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'I will inspect the project first.' }] } }); emit({ type: 'tool_call', subtype: 'started', tool_call: { name: 'read_file' } }); emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: JSON.stringify({ status: 'success', artifacts: [{ name: 'example', contract: 'example.v1', data: { message: 'earlier duplicate outcome' } }] }) }] } }); emit({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: mode === 'stream-multiple-blocks' ? '{\"status\":\"success\",' : outcome.slice(0, Math.ceil(outcome.length / 2)) }, ...(mode === 'stream-multiple-blocks' ? [{ type: 'text', text: '\"artifacts\":[{\"name\":\"example\",\"contract\":\"example.v1\",\"data\":{\"message\":\"joined blocks\"}}]}' }] : [{ type: 'text', text: outcome.slice(Math.ceil(outcome.length / 2)) }])] } }); if (mode !== 'stream-missing-terminal') emit({ type: 'result', subtype: mode === 'stream-failed-terminal' ? 'error' : 'success', is_error: mode === 'stream-failed-terminal', result: 'aggregate text is deliberately not authoritative', model: 'fixture-cursor-model', usage: { inputTokens: 17, outputTokens: 9 } }); if (mode === 'stream-malformed-line') process.stdout.write('not-json\\n'); if (mode === 'stream-nonzero') { process.stderr.write('fixture stream failure'); process.exit(23); } } else { const output = kind === 'cursor' && readFlag('--output-format') === 'stream-json' ? JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: response }] } }) + '\\n' + JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '' }) + '\\n' : JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: response }); const transport = Buffer.from(output, 'utf8'); if (mode === 'split-unicode-response') { const omega = Buffer.from('Ω'); const fox = Buffer.from('🦊'); const omegaOffset = transport.indexOf(omega); const foxOffset = transport.indexOf(fox); if (omegaOffset < 0 || foxOffset < 0) throw new Error('split Unicode fixture markers were not found in the transport'); const slices = [transport.subarray(0, omegaOffset + 1), transport.subarray(omegaOffset + 1, foxOffset + 2), transport.subarray(foxOffset + 2)]; for (let index = 0; index < slices.length; index += 1) { process.stdout.write(slices[index]); if (index < slices.length - 1) await new Promise(resolve => setTimeout(resolve, 1)); } } else process.stdout.write(transport); }",
    "",
  ].join("\n");
}
