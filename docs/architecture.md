# Architecture and protocol

Status: versioned ordered-workflow and DAG contracts. The implementation index and parallel evidence distinguish focused checks, full local/hosted gates, publication and live-provider proof. Update affected scenarios before changing this contract.

## Scope and stack

TypeScript strict mode, Node.js 24 (supported range `>=24.0.0 <25`), npm, Commander, Ajv/JSON Schema, Vitest, GitHub Actions, semantic-release. Distribute compiled JavaScript and declarations. One package initially, exporting an application API and a CLI binary.

```text
CLI / future UI -> application core -> domain contracts and ports
composition root -> concrete adapters implementing the ports
```

Source layout: `src/cli.ts`, `src/application`, `src/core` (including `ports` and `shared`), `src/adapters/{providers,storage,validation}`, and `src/system-contracts`. The application layer composes the concrete adapters with core operations. Core code never imports adapters, CLI or application composition; lint enforces these import boundaries. Ports include provider execution, project files/settings, intake storage and artifact validation. Add methods only as scenarios need them.

Schema-version-1 workflows retain ordered execution. Schema-version-2 definitions use a separate validated DAG executor with explicit dependencies and bounded concurrency. Dynamic graph rewrites, LLM supervisors, remote databases, UI, and MCP servers remain outside this contract.

## Domain

- nInstruction: one or more ordered Markdown files per node.
- nArtifact: named data governed by a versioned JSON Schema, optionally checked by a real validation script.
- nNode: provider profile reference, instructions, named input mappings, expected outputs.
- nWorkflow: schema-1 ordered nodes or a schema-2 DAG mapping workflow inputs and eligible accepted artifacts into node inputs.
- Provider profile: named tool/executable, model, enabled flag, capabilities, and timeout. Changing a profile affects new runs; existing runs retain their resolved configuration.
- System outcome: exactly `success`, `needs_input`, or `error`; these names replace earlier draft synonyms. Package-owned system contracts cannot be overridden by project contracts.

An optional author-owned `feedbackRouting` workflow definition may declare a bounded region, decision output, route-code-to-node table, reentry-safe node names, and positive integer iteration, provider-call, and elapsed-time limits. Intake and read-only workflow inspection validate the strict definition and resolve its nodes and decision output against the ordered workflow and loaded contracts. Inspection returns it unchanged; intake captures it with the run definition context. During sequential execution, only a declared decision code can select its mapped target; continuation proceeds forward, while an in-region target replays the declared suffix and reuses the preceding outputs. The checkpoint records each accepted output generation, its digest and attempt path, plus invalidation, iteration, feedback and budget state. Decision responses must echo the exact references supplied for mapped accepted outputs. Independent Sol review accepted the durable checkpoint-tampering and fresh-operation resume checks in FB-045 on 2026-10-09, with local tests for a separate-process resume from captured definitions. Hosted platform validation is tracked by the current PR checks; no live-provider proof is claimed for feedback routing. Author-declared reentry safety does not prove arbitrary external code lacks side effects.

The feedback-routing source branch also provides read-only run inspection, diagnostic export, and schema-only replay. Inspection derives routed generation status from saved transition events and validates generation manifests against successful attempt payloads before listing current artifacts; damaged or inconsistent history is diagnostic and cannot promote a stale artifact. Export includes only structural route policy, budget, and generation metadata. Replay may label saved attempts with generation status but does not treat schema validity as routing acceptance. These APIs do not invoke providers or validators or write to the run tree. FB-050 has independent Sol acceptance. Feedback limits are positive safe integers; local Codex and Claude CLI fixtures verify persisted deadline checks at readiness and inference dispatch without live provider calls. The FB-080 runtime correction has focused independent Sol acceptance, and the final Windows `npm run check` passed (478 runtime tests and 17 installed-package tests).

## CLI baseline

Commands: `init`, `doctor`, `run`, `inspect workflow`, `inspect run`, `inspect export`, `inspect replay`, `status`, `resume`, `rerun`, `--help`, `--version`.
`--project <path>` is explicit; otherwise find the nearest ancestor with `.nodulus/settings.json`. Init defaults to cwd.

```text
nodulus run --workflow example --request "Short task" --json
nodulus run --workflow example --request-file brief.md --references-file refs.json --json
nodulus run --workflow example --request-stdin --json
nodulus inspect workflow example --project <path> --json
nodulus inspect run <run-id> --project <path> --json
nodulus inspect export <run-id> --project <path> --json
nodulus inspect replay <run-id> --project <path> --json
nodulus status <run-id> --json
nodulus resume <run-id> --request-id <id> --answers-file answers.json --json
nodulus preflight --workflow example [--live] --json
nodulus rerun <run-id> --from <node-id> [--model <model-id>] --confirm --json
```

Workflows may also declare named caller inputs as `inputs: {goal: {contract: "goal.v1"}}`. Supply these separately through the application `callerInputs` object or CLI `--inputs-file values.json`. Missing/invalid declared caller data produces a persisted clarification before any node invocation; request text remains a separate required source.

Node input mappings use `{from: "request"}`, `{from: "caller.goal", contract: "goal.v1"}`, or `{from: "analyze.findings", contract: "finding.v1"}`. Prior-artifact mappings require an exact matching declared contract ID. References match declared node/output pairs, including dotted names; ambiguous pairs fail preflight. An empty mapping supplies no inputs. Each node gets its own instructions and only its mapped input values.

Exactly one request source. CLI file arguments resolve against caller cwd; manifest entries and definition paths resolve against project root. Read UTF-8 text. Never silently truncate required instructions/context.

`inspect workflow` is read-only. It resolves declared caller-input contracts and node mappings against request contracts and earlier workflow outputs, and returns structured diagnostics for invalid references. For a declared `feedbackRouting` definition it also validates the region and route declarations and the named decision output against the ordered nodes and loaded contracts. It does not invoke providers or validators or touch the run tree. Inspection reports effective configured profile policy, including Codex's `read-only` sandbox default when omitted; it does not establish provider enforcement.

`inspect run` reads saved checkpoints, events, call evidence, artifacts, and validation records. Contradictory or mispointed validation evidence is diagnosed and not treated as accepted. Damaged checkpoints return an unavailable status with diagnostics. `inspect export` emits a deterministic versioned redacted envelope without changing the run; contract schemas and provider-profile metadata are summarized to avoid copying private schema literals or arbitrary profile strings. `inspect replay` revalidates persisted candidates with captured Ajv schemas and reports current-schema/engine drift; it never invokes providers or executable validators. Graph replay separately projects verified acceptance, proven non-acceptance or unverified evidence. It binds the captured context and complete event sequence, compares exact accepted candidate data, and keeps node-local evidence failures local; schema validity alone cannot grant acceptance.

Machine mode returns immediately on clarification. One JSON object on stdout; diagnostics on stderr. Exit 0 = success, 2 = needs_input, 1 = error, including usage/configuration failures. Normalize parser errors when `--json` is present.

### Preflight and rerun contracts

`preflight --workflow <id> [--live] --json` calls the same workflow inspection/definition loading path as structural inspection. Offline mode is read-only: no provider, node, validator, or run creation. Live mode groups nodes by supported effective target and currently probes only the project's explicit plain `opencode.json` Ollama declaration. It sends a fixed `Reply with OK.` user message with `stream:false` and `max_tokens:16` to the configured unauthenticated OpenAI-compatible `/v1/chat/completions` endpoint; no OpenCode process is launched. A supported response must be HTTP success with matching model, assistant role, nonempty string content, and no tool/function call. Probe groups have a shared 15-second overall budget and at most 5 seconds per request. Unsupported profiles/routes are `unverified`; any failed/unverified group makes the CLI exit nonzero. This probe is not execution or a workflow-success guarantee.

`rerun <run-id> --from <node-id> [--model <model-id>] --confirm --json` requires settled, current-engine schema-1 sequential evidence. It verifies success, error, or unanswered node-pause snapshots, accepted ordered prefix outputs and any parent rerun lineage before creating a child run. Child capture records source run, selected node, reused prefix nodes and prefix artifact digests. The ordinary executor starts at the selected node with the verified prefix and captured request/caller inputs; an optional model override changes only the selected node's captured profile. It does not continue active runs or accept caller-input pauses, feedback routing, sources with `run.resumed` events, skipped failed prerequisites, or prefix outputs needing response-only repair. Lineage verification is bounded to 32 runs including the source. The child's suffix may repeat side effects, hence explicit confirmation; source evidence is not modified. See the user guide for operator commands and caveats.

CLI envelope: `{schemaVersion:1,status,runId:string|null,result}`. Errors before run creation have null runId. Runtime assigns trusted identity and source metadata; do not trust model-supplied identity.

Provider proposal shapes:

```text
success: {status:"success",artifacts:[{name,contract,data}]}
needs_input: {status:"needs_input",request:{id,questions:[{id,message}],answerContract}}
error: {status:"error",error:{code,message}}
```

Slice 03 implements the exact schemas and additional-property policy. Validate outcome first, then expected artifact names/contracts/data and script checks. Reject missing, duplicate, and unexpected output names. Contract IDs are versioned (e.g. review.v1); normal validation does not fetch remote schemas.

Each node prompt includes the exact expected artifact name/contract pairs and the package-owned schemas for `success`, `needs_input`, and `error`. Artifact names are distinct even when multiple expected outputs share one contract. The prompt asks providers to return only the raw JSON outcome object, without Markdown fences or explanatory text. These prompt details explain the existing protocol to providers; runtime validation remains authoritative and unchanged.

## Execution

Run states: running, needs_input, success, error. Track active node, attempts, completed nodes, and accepted outputs. Persist before advancing or returning.

Default budget: one initial execution plus two response-only corrections. Save all raw responses and validation reports. Corrections must not replay tool actions; if the provider cannot support response-only correction, return an actionable error instead of retrying a full agent execution.

Schema validity does not establish semantic correctness. Every required output must still be a valid artifact; its contract can represent no findings or an empty result. A node error or failed required validation stops admission of later work.

Missing caller data creates a pending request with an answer contract. Missing predecessor outputs are configuration/execution defects, not user questions. Validate request ID and answers before mutating a paused run. Pending request IDs are runtime-generated; use the returned saved ID rather than a model-provided label. Accepted answers are saved by request ID, with subsequent clarifications receiving fresh IDs. Never replay completed nodes. A crashed attempt with uncertain side effects requires explicit recovery, not automatic re-execution.

### Parallel graph execution

Schema-2 workflows declare a DAG, positive safe-integer maxConcurrency, one dependency entry per node and ordered output aliases. Node declaration order breaks ready-node ties; dependencies define topology. Artifact mappings can reference only transitive ancestors with matching declared output/contract identities. A join waits for all declared predecessors and required accepted inputs. Independent terminal branches remain valid, and final aliases follow their declared order. Graphs cannot be combined with schema-1 feedbackRouting.

The graph executor, node runner and serialized graph-state writer are separate Core operations. A node holds its slot and resource reservations through readiness, invocation, response repair, validation and confirmed cleanup. Omitted resource entries default to workspace. A workspace reservation conflicts with every nonempty resource set; explicit [] claims no shared resources and can run alongside it. These declarations coordinate nodes rather than sandbox tools. Nodes using [] must avoid conflicting access to mutable workspace data; captured immutable inputs are suitable for the review example.

Clarification closes new admission while admitted work settles. Graph run/resume results expose ordered requests and a compatibility request alias. Status exposes pendingRequests and its first-item pendingRequest alias; caller-input questions precede node questions, which follow captured node order. Partial answers persist without dispatch while unanswered runtime requests remain. The final answer permits eligible work to continue without replaying accepted nodes. Errors close admission and drain owned work; uncertain operations or cleanup require recovery rather than automatic re-execution.

Read-only graph inspection distinguishes raw checkpoint phases from verified accepted artifacts, including while other branches remain active. It checks captured hashes and call/validation/acceptance chronology and preserves independently verified outputs when another node is corrupt. Recovery messages distinguish unresolved completion from unverified cleanup. Portable export deeply projects topology, mappings, aliases and call evidence, replacing custom resource labels with deterministic opaque names. Repair parents require matching ordered start/completion records for the same node at consecutive attempts; launch measurement remains separate. Graph replay acceptance and installed-archive delivery are tracked separately until their gates pass.

## Persistence

Version definitions under `.nodulus/{settings.json,workflows/,nodes/,instructions/,contracts/,validators/}`. Ignore generated runs in Git.

```text
.nodulus/runs/<run-id>/
  run.json
  events.jsonl                     # UTC timestamp and per-run sequence
  calls/<call-id>/
    request.json                  # allowlisted command/model metadata and refs
    stdin.txt                     # exact effective request before inference
    transport.json                # bounded stdout/stderr and timing
  request.md
  inputs.json
  references.json
  context/
  nodes/<node-id>/attempt-001/
    invocation.json
    prompt.md
    response.raw.txt
    stderr.log
    validation.json
    result.json
  nodes/<node-id>/artifacts/
  pending/
  answers/
  result.json
```

run.json is the checkpoint; logs alone cannot resume a run. Use atomic same-directory state replacement and exclusive per-run locking. Terminal result.json exists only after success/error. A pause lives in run.json and pending/. Attempt result.json records only an accepted outcome.

Capture definitions, instructions, schema/engine versions, and resolved configuration. References choose snapshot or workspace mode. Save paths and hashes; detect changed workspace references on resume and require an explicit decision rather than silently adopting changes.

Record elapsed time, available usage/cache counts, and costs. Unknown metrics are null; estimates identify pricing provenance. Keep credentials out of captured configuration/logs. Diagnose an incomplete trailing JSONL line without treating it as checkpoint corruption.

The concrete Codex/Cursor/OpenCode/Claude adapters save exact effective stdin and allowlisted request metadata before inference, then bounded transport diagnostics under calls/<call-id>. Core allocates call IDs (including separate response-repair IDs/parents) and appends timestamped, sequenced events through the storage port. Intake starts sequence 1; resume continues the existing sequence. Call start/completion and validation events join through callId and attempt. Existing attempt/provider files remain compatible. Custom ProviderPort implementations receive optional call metadata; their private transports are not automatically captured. The adapters parse the same captured transport into call-keyed telemetry and persist telemetry.json. Provider-specific protocol parsing stays outside core; metrics/status retain reported counters, exact-version normalization, source references and diagnostics. Legacy custom-provider hooks remain supported. [Provider usage](provider-usage.md) describes current semantics; [folder 12](implementation/12-execution-observability/README.md) records completed OBS-001–007 and the remaining aggregation and pricing work. Optional launch evidence distinguishes prelaunch failures; read-only call evidence preserves interrupted-call uncertainty without replay.

## Platform and version compatibility

Windows/macOS are primary; test Linux too. Use Node path/process APIs and argument arrays, no bash-only runtime dependency. Exercise spaces, Unicode, executable wrappers, cancellation, timeout, and child cleanup.

Engine and schema versions are separate. Resume checks compatibility and provider availability without adopting current profile changes. Unsupported formats fail clearly; no silent migration or overwrite.

## Design provenance

This portable handoff consolidates the user's Nodulus module notes, execution canvas, and Design workflow orchestration discussion. No private vault/chat access is required to implement it.
References: [TypeScript](https://www.typescriptlang.org/tsconfig/strict.html), [Commander](https://github.com/tj/commander.js), [Ajv](https://ajv.js.org/), [Vitest](https://vitest.dev/guide/).

## Development-node policy follow-up

Codex profiles can explicitly request `read-only` (the default) or `workspace-write` sandbox access and an allowlisted reasoning effort. These values are captured with each run and reused on resume, rather than adopting edited settings. Non-interactive calls use approval policy `never`; Nodulus does not expose sandbox-bypass flags. OpenCode profiles require a complete provider/model ID and use the project's own permission configuration. The provider owns actual sandbox and permission enforcement. The [development workflow](../examples/development-workflow/README.md) uses OpenCode/Qwen for writing, test review and an additional code review, followed by GPT-5.6 Sol for final review; rejection stops the sequence rather than creating an automatic correction loop.
