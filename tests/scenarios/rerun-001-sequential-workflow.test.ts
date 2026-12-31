import { readFileSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { runCli, type CliDependencies } from "../../src/cli.js";
import type { ProviderInvocation } from "../../src/application/run-workflow.js";
import { createInitializedProject } from "../support/intake-project.js";
import { configureSequenceProject, sequenceSuccess } from "../support/workflow-sequence.js";

test("RERUN-001 forks a sequential run from B and uses B's new output in C", async () => {
  const project = createInitializedProject("rerun-001");
  const providerCalls: ProviderInvocation[] = [];
  const outputs = [
    sequenceSuccess("original A data", "findings", "finding.v1"),
    sequenceSuccess("original B data", "implementation", "implementation.v1"),
    sequenceSuccess("original C data", "review", "review.v1"),
    sequenceSuccess("rerun B data", "implementation", "implementation.v1"),
    sequenceSuccess("rerun C data", "review", "review.v1"),
  ];
  let originalRunId = "";
  const dependencies: CliDependencies = {
    provider: {
      async invoke(invocation) {
        const index = providerCalls.length;
        providerCalls.push(invocation);
        expect(index).toBeLessThan(outputs.length);
        return outputs[index];
      },
    },
    cwd: project,
  };
  const invokeCli = async (args: string[]) => {
    let stdout = "";
    let stderr = "";
    const exitCode = await runCli(["node", "nodulus", ...args], {
      writeOut: (message) => { stdout += message; },
      writeErr: (message) => { stderr += message; },
    }, dependencies);
    return { exitCode, stdout, stderr };
  };
  const snapshotRunFiles = (runId: string): Record<string, string> => {
    const root = path.join(project, ".nodulus", "runs", runId);
    const files: Record<string, string> = {};
    const visit = (directory: string, relative = "") => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const childRelative = path.join(relative, entry.name);
        const childPath = path.join(directory, entry.name);
        if (entry.isDirectory()) visit(childPath, childRelative);
        else files[childRelative] = readFileSync(childPath, "utf8");
      }
    };
    visit(root);
    return files;
  };

  try {
    configureSequenceProject(project);
    const original = await invokeCli(["run", "--project", project, "--workflow", "example", "--request", "Run the sequence.", "--json"]);
    expect(original.exitCode, original.stderr).toBe(0);
    const originalEnvelope = JSON.parse(original.stdout);
    expect(originalEnvelope.status).toBe("success");
    originalRunId = originalEnvelope.runId;
    expect(providerCalls.map((call) => call.nodeId)).toEqual(["analyze", "build", "review"]);
    expect(providerCalls[1]?.inputs).toEqual({ findings: { text: "original A data" } });

    const originalFiles = snapshotRunFiles(originalRunId);
    const rerun = await invokeCli(["rerun", originalRunId, "--from", "build", "--project", project, "--confirm", "--json"]);
    expect(rerun.exitCode, rerun.stderr).toBe(0);
    const rerunEnvelope = JSON.parse(rerun.stdout);
    expect(rerunEnvelope.status).toBe("success");
    expect(rerunEnvelope.runId).not.toBe(originalRunId);
    expect(providerCalls.map((call) => call.nodeId)).toEqual(["analyze", "build", "review", "build", "review"]);
    expect(providerCalls[3]?.inputs).toEqual({ findings: { text: "original A data" } });
    expect(providerCalls[4]?.inputs).toEqual({ implementation: { text: "rerun B data" } });
    expect(rerunEnvelope.result).toMatchObject({ artifacts: [{ name: "review", contract: "review.v1", data: { text: "rerun C data" } }] });

    const rerunRoot = path.join(project, ".nodulus", "runs", rerunEnvelope.runId);
    expect(JSON.parse(readFileSync(path.join(rerunRoot, "result.json"), "utf8")).status).toBe("success");
    expect(JSON.parse(readFileSync(path.join(rerunRoot, "context", "rerun.json"), "utf8"))).toMatchObject({
      sourceRunId: originalRunId,
      fromNodeId: "build",
    });
    expect(snapshotRunFiles(originalRunId)).toEqual(originalFiles);
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
});
