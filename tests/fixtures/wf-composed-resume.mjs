import { runWorkflow, resumeWorkflow } from "../../dist/index.js";

const [projectRoot, mode, runId, requestId] = process.argv.slice(2);
const calls = [];
const artifact = (name, contract, text) => JSON.stringify({ status: "success", artifacts: [{ name, contract, data: { text } }] });
const provider = {
  async invoke({ prompt, inputs, answers }) {
    const role = /Instructions for (produce|review|verify)\./.exec(prompt)?.[1];
    calls.push(role);
    if (role === "produce") return artifact("change", "change.v1", "captured change");
    if (role === "review" && !answers) return JSON.stringify({
      status: "needs_input", request: {
        id: "confirm", questions: [{ id: "confirmed", message: "Accept the change?" }],
        answerContract: { type: "object", properties: { confirmed: { type: "boolean" } }, required: ["confirmed"], additionalProperties: false },
      },
    });
    if (role === "review" && answers.confirmed === true) return artifact("review", "report.v1", "confirmed");
    if (role === "verify") return artifact("report", "report.v1", `Tested: ${inputs.change.text}`);
    throw new Error(`Unexpected role or input: ${role}`);
  },
};
const result = mode === "start"
  ? await runWorkflow({ projectRoot, cwd: projectRoot, workflow: "development-lifecycle", sources: [{ kind: "inline", text: "Review the change" }] }, provider)
  : await resumeWorkflow({ projectRoot, runId, requestId, answers: { confirmed: true } }, provider);
process.stdout.write(JSON.stringify({ calls, result }));
