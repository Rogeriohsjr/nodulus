import { readFileSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { runCli, type CliDependencies } from "../../src/cli.js";
import type { ProviderInvocation } from "../../src/application/run-workflow.js";
import { createInitializedProject } from "../support/intake-project.js";
import { configureSequenceProject, sequenceSuccess } from "../support/workflow-sequence.js";

test("RERUN-001 recovers a settled failed B with a model override and uses its new output in C", async () => {
  const project = createInitializedProject("rerun-001");
  const providerCalls: ProviderInvocation[] = [];
  const outputs = [
    sequenceSuccess("original A data", "findings", "finding.v1"),
    JSON.stringify({ status: "error", error: { code: "RETIRED_MODEL", message: "Model retired" } }),
    sequenceSuccess("replacement B data", "implementation", "implementation.v1"),
    sequenceSuccess("recovered C data", "review", "review.v1"),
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
    expect(original.exitCode).toBe(1);
    const originalEnvelope = JSON.parse(original.stdout);
    expect(originalEnvelope.status).toBe("error");
    originalRunId = originalEnvelope.runId;
    expect(providerCalls.map((call) => call.nodeId)).toEqual(["analyze", "build"]);
    expect(providerCalls[1]?.inputs).toEqual({ findings: { text: "original A data" } });

    const originalFiles = snapshotRunFiles(originalRunId);
    const callsBeforeRejectedTargets = providerCalls.length;
    const skipped = await invokeCli(["rerun", originalRunId, "--from", "review", "--project", project, "--confirm", "--json"]);
    expect(JSON.parse(skipped.stdout).result.code).toBe("RERUN_PREREQUISITE_UNACCEPTED");
    const invalidModel = await invokeCli(["rerun", originalRunId, "--from", "build", "--model", "  ", "--project", project, "--confirm", "--json"]);
    expect(JSON.parse(invalidModel.stdout).result.code).toBe("RERUN_MODEL_INVALID");
    expect(providerCalls).toHaveLength(callsBeforeRejectedTargets);
    const rerun = await invokeCli(["rerun", originalRunId, "--from", "build", "--model", "replacement-model", "--project", project, "--confirm", "--json"]);
    expect(rerun.exitCode, `${rerun.stderr} ${rerun.stdout}`).toBe(0);
    const rerunEnvelope = JSON.parse(rerun.stdout);
    expect(rerunEnvelope.status).toBe("success");
    expect(rerunEnvelope.runId).not.toBe(originalRunId);
    expect(providerCalls.map((call) => call.nodeId)).toEqual(["analyze", "build", "build", "review"]);
    expect(providerCalls[2]?.providerProfile.model).toBe("replacement-model");
    expect(providerCalls[3]?.providerProfile.model).toBe("captured-model");
    expect(providerCalls[2]?.inputs).toEqual({ findings: { text: "original A data" } });
    expect(providerCalls[3]?.inputs).toEqual({ implementation: { text: "replacement B data" } });
    expect(rerunEnvelope.result).toMatchObject({ artifacts: [{ name: "review", contract: "review.v1", data: { text: "recovered C data" } }] });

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
