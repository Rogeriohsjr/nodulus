import { cp, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { runWorkflow } from "@rogeriohsjr/nodulus";

const workflow = process.argv[2] ?? "development-lifecycle";
if (!["develop", "test", "development-lifecycle"].includes(workflow)) throw new Error(`Unknown example workflow '${workflow}'.`);
const projectRoot = await mkdtemp(path.join(tmpdir(), "nodulus-lifecycle-"));
await cp(new URL("./.nodulus/", import.meta.url), path.join(projectRoot, ".nodulus"), { recursive: true });
const requirements = "Add a health-check command";
const artifact = (name, contract, data) => JSON.stringify({ status: "success", artifacts: [{ name, contract, data }] });
const response = await runWorkflow({
  projectRoot, cwd: projectRoot, workflow, sources: [{ kind: "inline", text: requirements }],
  ...(workflow === "develop" ? { callerInputs: { requirements } } : {}),
  ...(workflow === "test" ? { callerInputs: { changes: { summary: "Standalone example change" } } } : {}),
}, {
  async invoke({ nodeId, inputs }) {
    if (nodeId.endsWith("prepare-change")) return artifact("changes", "change.v1", { summary: `Proposed: ${inputs.requirements}` });
    if (nodeId.endsWith("verify-change")) return artifact("testReport", "test-report.v1", { result: `Fixture verified: ${inputs.changes.summary}` });
    throw new Error(`Unknown example node '${nodeId}'.`);
  },
});
process.stdout.write(`${JSON.stringify({ projectRoot, ...response }, null, 2)}\n`);
if (response.status !== "success") process.exitCode = 1;
