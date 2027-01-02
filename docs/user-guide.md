# Nodulus user guide

Nodulus runs ordered workflows and explicit parallel DAGs whose outputs are checked against JSON Schema contracts. The `nodulus` CLI writes project definitions under `.nodulus/` and keeps run state under `.nodulus/runs/`.

## Install and upgrade

Use Node.js 24 and its bundled npm. The public package name is `@rogeriohsjr/nodulus`; the executable remains `nodulus`.

Version 1.0.0 is available on the [public npm registry](https://www.npmjs.com/package/@rogeriohsjr/nodulus). Install or upgrade with:

```sh
npm install --global @rogeriohsjr/nodulus@latest
nodulus --help
nodulus --version
```

For reproducible installs, replace `latest` with an exact published version. Nodulus does not update itself. Installing a new version leaves project definitions and saved runs in their project directories; resume still checks compatibility.

To install directly from a source checkout, build and pack locally:

```sh
npm ci
npm run build
npm pack
npm install --global ./rogeriohsjr-nodulus-1.0.0.tgz
```

Use the actual archive filename printed by `npm pack` when the checkout version changes.

## Initialize and configure a project

Run `nodulus init` in an empty project directory, or pass `--project <path>`. Initialization creates a starter example:

```text
.nodulus/settings.json
.nodulus/workflows/example.json
.nodulus/nodes/example.json
.nodulus/instructions/example.md
.nodulus/contracts/example.v1.schema.json
```

The `example.v1` contract requires an object with a non-empty `message` string. The example has an unconfigured provider profile so you can choose and authenticate the provider you intend to use before running it. Add a profile to `providerProfiles` in settings and set the example node's `providerProfile` to that profile name. The built-in Codex, Cursor, OpenCode and Claude Code adapters use `kind: "codex"`, `kind: "cursor"`, `kind: "opencode"` or `kind: "claude"`, `enabled: true`, and an `executable` path or command name. Authentication and local model configuration remain in the provider's own CLI/configuration; do not store credentials in Nodulus settings.

The Cursor adapter uses `agent -p --output-format stream-json` and the project workspace. It selects text from the last complete assistant message and requires a successful terminal result and process exit. Cursor's aggregate result text is not treated as the Nodulus outcome.

Set `providerProfiles.<name>.timeoutMs` in `.nodulus/settings.json` to configure provider-operation timeouts in milliseconds. The default is 600000 ms (10 minutes); for example, `"timeoutMs": 1200000` sets 20 minutes. Finite values are floored at 1 ms and capped at Node's maximum timer delay; omitted or non-finite values use the default. This is not a whole-workflow budget. Sequential workflows apply the timeout separately to each provider subprocess inference or supported response-only repair; readiness probes retain their own safeguards. DAGs apply separate guards to availability, invocation and response-only repair operations. OpenCode's sequential `--version` probe keeps its separate 10-minute budget.

Use `nodulus doctor --json` to inspect settings and executable availability. The doctor check does not sign in or run a model.

## Preflight a workflow

Check a workflow before deciding to run it:

```sh
nodulus preflight --workflow example --json
nodulus preflight --workflow example --live --json
```

Offline preflight loads and structurally inspects the workflow and its definitions. It executes no workflow nodes, providers, or executable validators and creates no run. As with `inspect workflow`, use it to catch invalid/missing wiring and configuration, not to establish that a provider is reachable.

`--live` adds bounded model probes, grouped by effective target. Today the only supported probe is a tool-free request to an unauthenticated, OpenAI-compatible Ollama endpoint declared in the project's explicit `opencode.json`. Nodulus does **not** launch OpenCode or verify its merged configuration, global configuration, auth state, or any other provider. Environment overrides, `opencode.jsonc`, plugins, provider options beyond the supported shape, and non-Ollama profiles make the target unsupported/unverified. Failed or unverified groups make preflight exit nonzero; inspect each group's model, affected `nodeIds`, profiles, status and diagnostic. The probe uses a fixed short prompt, may consume time or incur endpoint cost, and a ready response only establishes that this probe was answered—not that your actual workflow or task will succeed. Running the probe is at your discretion.

The supported configuration is deliberately narrow. Declare the provider/model identifier in the project's `opencode.json` like this (example values):

```json
{
  "provider": {
    "ollama": {
      "npm": "@ai-sdk/openai-compatible",
      "options": { "baseURL": "http://localhost:11434/v1" },
      "models": {
        "qwen3.5:9b": { "name": "qwen3.5:9b" }
      }
    }
  }
}
```

Use an exact model declaration with a simple name and no extra model properties. The OpenCode profile's complete model ID must match the declared key, for example `ollama/qwen3.5:9b`. If a probe fails, check the endpoint's model listing as a troubleshooting step. If the endpoint returns a tag such as `qwen3.5:9b:latest`, include `:latest` explicitly in both the profile's model ID and the `models` key. The route is used only when the endpoint is a plain HTTP(S) `/v1` base URL without embedded credentials, query or fragment and no detected unsupported OpenCode/Ollama environment override is set. This check does not validate OpenCode's full permission/provider configuration.

## Run a workflow

```sh
nodulus run --workflow example --request "Summarize this document" --json
nodulus run --workflow example --request-file brief.md --references-file refs.json --json
nodulus run --workflow example --request-stdin --json
```

Machine output is one JSON envelope on stdout. Exit 0 means `success`, exit 2 means `needs_input`, and exit 1 means `error`. A successful result contains validated artifacts with their declared names and contracts. The runtime validates output schemas even when the provider supports structured output.

## Rerun from a saved node

```sh
nodulus rerun <run-id> --from <node-id> --confirm --json
nodulus rerun <run-id> --from <node-id> --model <model-id> --confirm --json
```

Rerun forks stable saved evidence into a new run, leaving the source untouched. For `A → B → C`, rerunning from B reuses A's verified accepted output, executes B again, then executes C with the new B output. You may choose a previously successful node or the first unaccepted node, including a node that failed or paused. All preceding nodes must have been accepted. A selected `--model` applies only to that node; later nodes retain their captured configuration. `--confirm` is required because providers, validators, or workflow actions may repeat side effects. The suffix restarts, so do not assume replayed actions are idempotent.

The source must be settled and verifiable: schema-version-1 sequential execution on the current engine, with status `success`, `error`, or an unanswered node pause. Active runs are not continued by rerun. Caller-input pauses need `resume` with answers instead. Feedback-routed runs and sources with previously submitted clarification answers are unsupported. Existing rerun lineage can be followed only within the verification-depth limit (32 runs including the source); malformed or inconsistent evidence is rejected. Rerun will not skip an unaccepted prerequisite, repair an unsafe artifact-path prefix, or reuse a prefix output that needed response-only repair. If the new child pauses for clarification, continue with that new run ID; a later clarification child gets its own new ID as well.

## Route bounded feedback

A workflow may declare a `feedbackRouting` region with a decision artifact, an allowlist of route codes, reentry-safe nodes, and positive safe-integer limits for iterations, provider calls, and elapsed time. A decision can re-enter an allowed node in that region or continue to the next workflow node. Earlier outputs are reused; outputs in the replayed suffix receive new generation identities. Review nodes should return the exact artifact references supplied by the runtime with their decision. Built-in CLI adapters check the persisted region deadline around version and authentication/model readiness and before inference dispatch; local child-process fixtures verify this behavior without live-provider calls.

The [normalization and review example](../examples/feedback-routing/README.md) shows a `FIX_TEXT` correction route followed by an `ACCEPT` continuation. Its local fixture demonstrates Unicode normalization, empty text, finite limits, and an installed-package runnable flow without contacting a model provider. Feedback routing is part of this source branch; use the branch build or a package release containing the feature.

## Inspect a workflow

This source change adds a read-only workflow inspection command and API. It reads the workflow, node, contract, instruction and settings files under the selected project and returns the resolved graph, mappings, declared contracts, and allowlisted effective profile policies. It does not start providers or validators, or create or change run records.

```sh
nodulus inspect workflow example --project . --json
```

The JSON response contains the inspection result or structured diagnostics for invalid and missing references. The public API is `inspectWorkflow(projectRoot, workflowId)`. When a Codex profile omits `sandbox`, inspection reports the effective default as `read-only`. This is configured policy data; inspection does not verify provider enforcement. Use a source build or package release containing the described features; source/archive validation does not establish registry publication.

### Run a schema-version-2 graph

A DAG definition declares dependencies, a positive safe-integer `maxConcurrency`, and ordered named output aliases. Node declaration order breaks ties between ready nodes; dependencies define topology. After `prepare`, `audit` follows its own path while `security` and `quality` form the two branches feeding `join`. The node files must declare the referenced `report` outputs with contract `report.v1` and map only declared ancestor artifacts into their inputs.

```mermaid
flowchart LR
  prepare --> security --> join
  prepare --> quality --> join
  prepare --> audit
```

```json
{
  "schemaVersion": 2,
  "id": "parallel-review",
  "nodes": ["prepare", "security", "quality", "join", "audit"],
  "execution": {
    "kind": "dag",
    "maxConcurrency": 3,
    "dependsOn": {
      "prepare": [],
      "security": ["prepare"],
      "quality": ["prepare"],
      "join": ["security", "quality"],
      "audit": ["prepare"]
    },
    "resources": {
      "prepare": [],
      "security": [],
      "quality": [],
      "join": [],
      "audit": []
    }
  },
  "outputs": [
    { "name": "review", "from": "join.report", "contract": "report.v1" },
    { "name": "audit", "from": "audit.report", "contract": "report.v1" }
  ]
}
```

`execution.resources` is optional. A node omitted from that map defaults to `workspace`, which conflicts with every nonempty resource set. An explicit empty array claims no shared resources and can run even alongside a workspace reservation. Use [] here for nodes consuming captured inputs without conflicting access to mutable workspace data. These declarations do not sandbox tools or prove they avoid side effects.

Use the existing workflow inspection CLI with this workflow ID:

```sh
nodulus inspect workflow parallel-review --project . --json
nodulus run --workflow parallel-review --project . --request "Review these captured inputs" --json
```

Schema-2 inspection reports `workflow.executionSupported: true`. Runtime admits ready nodes up to the concurrency/resource bounds, joins only validated predecessor outputs, and returns aliases in their declared order. Schema-version-1 ordered workflows keep their existing behavior. A node error or failed required validation closes admission of later work. Every required output must be valid; a contract can allow an empty result or a message saying there are no findings.

The built archive includes a complete [parallel review example](../examples/parallel-review/README.md). It prepares a brief, runs security and quality reviews before a join, and produces a separate audit output. Its README explains local archive installation, provider configuration and the installed CLI commands. The example's validator is pure; resource-free nodes consume captured inputs without writing shared workspace data. A local archive test does not establish registry publication or live-provider compatibility.

### Call a reusable workflow as a step

Use a schema-version-3 workflow when a DAG should call other workflows. A `node` step references a node definition (`{ "id": "summarize", "kind": "node", "node": "summary-node" }`); a `workflow` step references a same-project schema-version-2 DAG. Assign a distinct step `id` per call, even when calling the same workflow twice. Each child remains runnable on its own. A call supplies one `{ "from", "contract" }` mapping per child caller input and exposes only the child's declared output aliases. `caller.` is reserved for caller inputs in mappings; rename an ancestor step if its output reference would use that prefix.

```json
{
  "schemaVersion": 3,
  "id": "development-lifecycle",
  "steps": [
    { "id": "implement", "kind": "workflow", "workflow": "develop", "inputs": { "requirements": { "from": "request", "contract": "request.v1" } } },
    { "id": "verify", "kind": "workflow", "workflow": "test", "inputs": { "changes": { "from": "implement.changes", "contract": "change.v1" } } }
  ],
  "execution": { "kind": "dag", "maxConcurrency": 1, "dependsOn": { "implement": [], "verify": ["implement"] } },
  "outputs": [{ "name": "testReport", "from": "verify.testReport", "contract": "test-report.v1" }]
}
```

All child nodes must finish successfully before a downstream step can run, even if the mapped output is produced early. The entire graph shares one run ID, so answer a child clarification through the parent run. Workflow inspection shows named steps and their expanded nodes; run inspection shows `workflowGroups` beside node evidence. Resume uses the captured expansion, not a newly edited child definition.

This version permits only same-project schema-2 targets, not calls to sequential or other composed workflows. The child must declare `maxConcurrency` at least as large as the parent; setting both to `1` is the simplest sequential setup. Resource declarations belong to actual nodes, not to call steps. Named locks are shared across the full expanded DAG; a node without a declaration takes `workspace`, and `[]` explicitly opts out. Export and replay operate on the expanded DAG, not the authoring call structure. See the [development lifecycle example](../examples/development-lifecycle/README.md) for standalone and composed runs.

## Inspect a saved run

Use the saved checkpoint and event evidence to explain a run without resuming it:

```sh
nodulus inspect run <run-id> --project . --json
```

The report includes status, attempts, provider-call evidence, accepted artifact references, validation evidence, uncertainty and conservative next actions. For routed runs it also reports the captured route policy, last selected route code and target, region budget counters, event-derived generation status, and whether each generation still matches its live artifact file. Active elapsed usage is marked as checkpoint-reported until completion evidence freezes it. Damaged generation or route evidence is diagnostic and is not listed as current. If the checkpoint is missing or unreadable, the result reports `status: "unavailable"` with diagnostics. An incomplete or possibly launched provider call blocks actions that could replay uncertain work.

The public API is `inspectRun(projectRoot, runId)`. Inspection only reads the run. It does not invoke providers or executable validators.

For graphs, accepted artifacts can be verified while another branch runs and after completion. Saved hashes, schemas and ordered call/validation/acceptance evidence establish acceptance; a raw accepted phase or completed-node list alone does not. Corrupt evidence produces diagnostics while independently verified outputs remain visible. Recovery inspection names unresolved provider operations and unverified cleanup separately and does not recommend replaying uncertain work.

## Export a diagnostic

```sh
nodulus inspect export <run-id> --project . --json
```

Export returns a deterministic, versioned diagnostic envelope. It includes saved workflow metadata, attempts, timeline, artifact references and validation summaries. Routed runs add structural policy, last decision code/target, budget usage/reached flags, and generation metadata without feedback text or artifact contents. It omits request and caller-input text, instructions and prompts, provider responses, credentials, profile names/model identifiers/capabilities, schema literal values and annotations, and absolute machine paths. Captured contract schemas are represented by safe structural summaries. The source run is not changed. The public API is `exportRunDiagnostic(projectRoot, runId)`.

Graph exports retain dependency edges, concurrency bounds, node input mappings and ordered output aliases. Custom resource labels become deterministic opaque names that preserve sharing and distinction; the workspace sentinel, omitted entries and explicit [] remain distinct. The timeline includes acceptance events, nullable launch measurements and repair parents verified against matching ordered call records. Malformed saved fields are omitted individually while useful safe fields remain; acceptance continues to require the inspector's saved evidence. A recorded call relationship does not by itself establish that an external process launched.

## Replay captured schemas offline

```sh
nodulus inspect replay <run-id> --project . --json
```

Replay revalidates saved provider candidates against the JSON Schemas captured with that run. For routed runs, it can label candidate attempts with their saved generation status; schema validity remains separate from route acceptance. It reports candidate results, contract and engine-version drift, and executable validators it skipped. It never starts a provider or project validator script; those external checks are not repeated. A candidate with an unknown or mismatched captured contract is reported as unknown rather than treated as valid or invalid. The public API is `replaySavedRun(projectRoot, runId)`.

Graph candidates also include `acceptanceStatus`:

| Value | Meaning |
| --- | --- |
| `accepted` | Saved acceptance is verified for this exact node, attempt, output name, contract and data. |
| `not_accepted` | The verified saved snapshot establishes that this candidate has no committed acceptance. |
| `unverified` | Missing, corrupt or contradictory evidence prevents an acceptance decision; diagnostics explain the uncertainty. |

`valid: true` means the candidate passes its captured JSON Schema. A real executable validator may have rejected it during execution, leaving it `not_accepted`. Changing the current schema or validator script does not grant acceptance. Replay keeps independently verifiable candidate facts when another node's evidence is damaged; it does not change the run or permit failed nodes to continue.

The evidence records distinguish source and locally built archive validation from package publication. Use a release containing the features you need or build the source checkout.

## Answer and resume

When a workflow returns `needs_input`, save its run ID, pending request ID, and requested answer contract. Write a JSON object satisfying that answer contract, then resume the same run:

```sh
nodulus status <run-id> --json
nodulus resume <run-id> --request-id <pending-request-id> --answers-file answers.json --json
```

The CLI returns immediately on clarification. It persists the pending request and accepted earlier work, and resume does not replay completed nodes. Use the ID returned by Nodulus; model-provided labels are not trusted as runtime IDs.

A graph can return multiple questions in result.requests, with result.request as the first-item compatibility alias. Status uses pendingRequests and pendingRequest instead. Caller-input questions come first, then node questions in declaration order. Resume one exact request ID per invocation. Partial answers are saved without dispatch while other runtime questions remain unanswered; after the final answer, eligible nodes continue and accepted siblings are reused.

## Errors and saved runs

Errors use the same JSON envelope shape and include an actionable `code` and `message`. Errors that occur before a run is created have `runId: null`; errors during execution retain the run and attempt records for inspection with `nodulus status <run-id> --json`. Credentials are excluded from captured provider settings. Unknown usage and cost values are reported as `null`.

The project's `.nodulus/runs/` directory is generated state. Keep it out of source control unless your project deliberately needs to retain run history.

## Codex node execution policies

The development-workflow change adds Codex profile `sandbox` (`read-only` by default, or explicit `workspace-write`) and optional `reasoningEffort` (`minimal`, `low`, `medium`, `high`, `xhigh`). Supported effort still depends on the selected model. Nodulus captures these choices for resume and passes them to Codex with approval policy `never`; unsupported values fail before provider probes. No sandbox-bypass mode or arbitrary CLI argument list is accepted. These settings are not available in npm 1.0.1; use a release including this change or build this branch.

## OpenCode local execution

An OpenCode profile requires a complete model ID such as `ollama/qwen3.5:9b`. Nodulus verifies the OpenCode version and exact model listing before inference, sends the captured prompt on stdin, and runs with `--thinking`. It consumes raw JSON events only from the final assistant message whose `step_finish` reason is `stop`: text parts take precedence, with reasoning parts used only when that final message has no text. The selected content goes to the normal Nodulus outcome validator. If that validation rejects an OpenCode response with a captured session ID, a profile that explicitly lists `"capabilities": ["responseRepair"]` can request up to two corrections through the same session's `nodulus-response` agent; it saves each correction's transport separately and never replays the writing `build` invocation. Define that primary agent in the project's `opencode.json` with every tool denied, using the development-workflow example as the reference. OpenCode permissions are enforced by the project configuration; inspect them before allowing edits or shell commands. Nodulus rejects arbitrary provider argument arrays.

## Claude Code execution

Set `kind: "claude"` and the `executable` path or command in a provider profile. Nodulus checks the CLI version and `claude auth status` before a run, then sends the captured prompt on stdin in print mode with JSON structured output. Optional `model`, `maxTurns`, `maxBudgetUsd`, `tools`, and `safeMode` profile values are captured for resume; invalid turn/budget values stop before inference. When `tools` is the empty string, Nodulus also disables MCP configuration for that call. See [provider compatibility](https://github.com/Rogeriohsjr/nodulus/blob/main/docs/implementation/07-provider-adapters/compatibility.md) for the supported flags and [Claude smoke example](https://github.com/Rogeriohsjr/nodulus/tree/main/examples/claude-smoke) for additive local setup. Run the example's copy commands from a Nodulus source checkout. A bounded Windows run with the installed archive and Claude Code CLI 2.1.295 captured Haiku success and a controlled inner Nodulus error. The CLI reported `$0.0007042` and `$0.000527845` respectively; these are usage estimates, not verified invoices. Fixture replays make no additional provider calls. Sonnet live smoke and macOS/Linux compatibility remain pending.

See the repository's [development example](https://github.com/Rogeriohsjr/nodulus/tree/main/examples/development-workflow) for test-author, test-review, implementation and final-review nodes. Workflow sequencing does not automatically repair rejected reviews or commit changes.


## Inspect effective requests and the timeline

OBS-001/002 are available in this source change; use a release containing it or build this branch. Each built-in provider inference call writes `.nodulus/runs/<run-id>/calls/<call-id>/request.json` and `stdin.txt` **before launch**. The stdin file contains the exact UTF-8 text sent after adapter instructions or repair feedback were added. If that persistence fails, inference does not start. Readiness/version probes are separate and are not model calls.

`request.json` records run/node/attempt/call identity, operation, parent repair call, profile ID, requested model, command arguments and cwd. Its run-relative `refs` link the base prompt, effective stdin, call transport, raw response, validation, invocation and accepted attempt result. A result ref is an expected location: failed/invalid attempts need not have an accepted `result.json`. `transport.json` records bounded stdout/stderr, exit/timeout/output-limit diagnostics and elapsed time. Existing `provider/` records remain available. The new metadata does not serialize environment variables or arbitrary profile fields; prompt/output content is preserved as supplied and can contain sensitive data.

Every newly written `events.jsonl` record has a UTC ISO timestamp and an increasing per-run sequence. Order by sequence. `provider.call.started`, `provider.call.completed` and `node.validation.completed` join on `callId`; response-only repairs have their own IDs, logical attempts and parent IDs. Resume continues the sequence without rewriting older events. A completed call means the provider boundary returned or threw, not that its artifact passed validation. Its `failed` flag describes a thrown/invalid-return boundary failure; inspect validation and terminal outcomes separately. Core timing includes the adapter/readiness work; transport timing measures the child process, not model compute time.

Use these files directly for detailed inspection. OBS-003–009 save call-level telemetry and expose coverage-aware status summaries, including interrupted and resumed calls. Optional OBS-010 pricing captures a validated rate card at intake and reports reproducible estimates separately from provider-reported cost; see [provider usage](provider-usage.md). A custom ProviderPort gets optional call IDs/events but must implement its own transport capture and verified telemetry to qualify for estimates. Do not commit generated runs or treat logs as the authoritative resume checkpoint.

## Plan and implement small tasks

Use [the task workflow guide](task-workflow.md) for `nodulus-task setup`, repository context manifests, local Qwen planning, reviewed-test selection, execution and receipts. This is a supervised workflow; failed phases require bounded recovery and independent review.
