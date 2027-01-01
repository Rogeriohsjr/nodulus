import { expect, test, vi } from "vitest";
import { cleanupProviderProject, createProviderScenario, readProviderCalls, runDefaultProviderCli } from "../support/provider-adapter-scenarios.js";
import { createInitializedProject } from "../support/intake-project.js";
import { configureParallelProject, readParallelWorkflow } from "../support/parallel-project.js";
import { runWorkflow } from "../../src/index.js";
import { rmSync } from "node:fs";
import { readProjectJson, writeJson } from "../support/workflow-sequence.js";

const oldLimitMs = 600_000;
const configuredMs = 1_200_000;

// Step only long deadline timers. Real subprocess I/O, polling and cleanup
// keep using the normal event loop and short timers.
function controlLongDeadlines() {
  const nativeSet = globalThis.setTimeout;
  const nativeClear = globalThis.clearTimeout;
  const start = performance.now();
  let elapsed = 0;
  const pending = new Map<ReturnType<typeof setTimeout>, { at: number; fire: () => void }>();
  const monotonic = vi.spyOn(performance, "now").mockImplementation(() => start + elapsed);
  const set = vi.spyOn(globalThis, "setTimeout").mockImplementation((callback, delay, ...args) => {
    const timer = nativeSet(callback, delay, ...args);
    if (typeof delay === "number" && delay >= oldLimitMs) pending.set(timer, { at: elapsed + delay, fire: () => callback(...args) });
    return timer;
  });
  const clear = vi.spyOn(globalThis, "clearTimeout").mockImplementation((timer) => {
    if (typeof timer === "object" && timer !== null) pending.delete(timer);
    nativeClear(timer);
  });
  return {
    advance(ms: number) {
      elapsed += ms;
      let fired = 0;
      for (const [timer, deadline] of pending) {
        if (deadline.at > elapsed) continue;
        pending.delete(timer);
        nativeClear(timer);
        deadline.fire();
        fired++;
      }
      return fired;
    },
    restore() {
      for (const timer of pending.keys()) nativeClear(timer);
      monotonic.mockRestore();
      set.mockRestore();
      clear.mockRestore();
    },
  };
}

test("sequential inference survives ten minutes and expires at the configured timeout", async () => {
  const { project, logPath } = await createProviderScenario("opencode", "timeout", { timeoutMs: configuredMs });
  const clock = controlLongDeadlines();
  const run = runDefaultProviderCli(project, "Exercise the configured provider timeout.");
  try {
    // The child logs inference after both readiness probes have completed.
    await vi.waitFor(() => expect(readProviderCalls(logPath)).toHaveLength(1), { timeout: 5_000 });
    const atOldLimit = clock.advance(oldLimitMs);
    const beforeDeadline = clock.advance(configuredMs - oldLimitMs - 1);
    const atDeadline = clock.advance(1);
    const result = await run;
    expect([atOldLimit, beforeDeadline, atDeadline]).toEqual([0, 0, 1]);
    expect(result.envelope.result.error.code).toBe("PROVIDER_TIMEOUT");
  } finally {
    clock.restore();
    cleanupProviderProject(project);
  }
});

test("DAG inference survives ten minutes and aborts at the configured timeout", async () => {
  const project = createInitializedProject("provider-timeout");
  configureParallelProject(project);
  const settings = readProjectJson(project, ".nodulus/settings.json");
  settings.providerProfiles.fixture.timeoutMs = configuredMs;
  writeJson(project, ".nodulus/settings.json", settings);
  const workflow = readParallelWorkflow(project);
  workflow.nodes = ["audit"];
  workflow.execution.dependsOn = { audit: [] };
  workflow.execution.resources = { audit: [] };
  workflow.outputs = [{ name: "audit", from: "audit.report", contract: "report.v1" }];
  writeJson(project, ".nodulus/workflows/example.json", workflow);

  const clock = controlLongDeadlines();
  let signal: AbortSignal | undefined;
  const run = runWorkflow({ projectRoot: project, cwd: project, workflow: "example", sources: [{ kind: "inline", text: "Run graph timeout fixture." }] }, {
    invoke: (invocation) => new Promise((_resolve, reject) => {
      signal = invocation.signal;
      if (signal === undefined) { reject(new Error("Expected a graph operation signal")); return; }
      const operation = signal;
      operation.addEventListener("abort", () => reject(operation.reason), { once: true });
    }),
  });
  try {
    await vi.waitFor(() => expect(signal).toBeDefined(), { timeout: 5_000 });
    clock.advance(oldLimitMs);
    const abortedAtOldLimit = signal?.aborted;
    clock.advance(configuredMs - oldLimitMs - 1);
    const abortedBeforeDeadline = signal?.aborted;
    clock.advance(1);
    const result = await run;
    expect([abortedAtOldLimit, abortedBeforeDeadline, signal?.aborted]).toEqual([false, false, true]);
    expect(result).toMatchObject({ status: "error", result: { error: { code: "PROVIDER_TIMEOUT" } } });
  } finally {
    clock.restore();
    rmSync(project, { recursive: true, force: true });
  }
});
