# Provider usage

Use a release containing OBS-003–005 or build this branch. Each launched built-in inference call writes `.nodulus/runs/<run-id>/calls/<call-id>/telemetry.json` beside its request, stdin and transport records. `nodulus status <run-id> --json` exposes `metrics.calls[].telemetry`; the legacy `usage` projection remains null when all its fields are unknown. Parsing reads the original captured response and makes no extra inference call.

## Provider rules

- **Codex 0.144.4:** terminal `turn.completed.usage` only. Input already includes cached tokens and output already includes reasoning; normalized totals do not add them again. Provider cost is unknown.
- **Cursor:** optional camelCase usage on the terminal JSON result. Missing fields remain null. Cache/reasoning inclusion is unverified, so normalized input/output remain null even with reported counts.
- **OpenCode 1.18.32:** sum unique `step_finish` parts by `(sessionID, part.id)`; ignore assistant totals. Reported input excludes cache read/write and output excludes reasoning. Normalization adds those buckets once. A missing required bucket leaves the affected total null. OpenCode 1.19.6 and 2.7.0 live Windows smokes captured complete raw step counters but their exact tagged-source inclusion semantics are not established here; normalized input/output remain null. A passing transport smoke does not prove normalization or actual billing.
- **Claude Code 2.1.294 and 2.1.295:** parse one successful JSON `result` record and its aggregate `usage` counters, optional `usage.output_tokens_details.thinking_tokens`, and top-level `total_cost_usd`. Missing fields stay null. Normalize input as `input_tokens + cache_read_input_tokens + cache_creation_input_tokens`; output is already inclusive of thinking tokens. This normalization is enabled only for these exact CLI versions. Report `event.model` when valid, otherwise use `modelUsage[onlyKey].canonicalModel` only when exactly one model entry exists; absent, empty or multi-model metadata stays null. The numeric `modelUsage` breakdown is parallel detail and is never added to aggregate `usage`. Anthropic's [pricing usage notes](https://docs.anthropic.com/en/docs/about-claude/pricing) document the input-token sum. Windows CLI 2.1.295 captured Haiku success and a controlled inner Nodulus error; Sonnet and macOS/Linux live compatibility remain pending. The two observed CLI-reported costs were `$0.0007042` and `$0.000527845`; provider-reported cost is not a verified invoice.

Other Claude CLI versions, including 2.1.296, retain recognized reported counters but leave normalization unknown. The exact-version evidence is recorded in `semantics.evidence`.

## Coverage and unknowns

`reported` preserves nullable input, output, cache-read, cache-write, reasoning and USD counters. Missing values never become zero; numeric strings are not coerced. Explicit provider zero survives. `reportedModel` may be null and is separate from `request.json`'s requested model.

`complete` means the relevant record sequence is complete, not that every optional counter is known. `partial` retains observed reported subtotals; conflicts and missing completion invalidate normalized totals. `unavailable` means no recognized usage records. Diagnostics and source event/record IDs link measurements to the saved transport. CLI version is on the telemetry object.

## Limits

OBS-006/007 failure-capture and validity cases and OBS-008/009 resume aggregation have local fixture coverage. The optional OBS-010 rate-card path produces reproducible estimates from a captured run snapshot; see the [cost-estimate guide](cost-estimates.md). OBS-011 covers installed-archive CLI/status and public invoke-only/legacy provider compatibility. OBS-012 has one authorized Windows OpenCode/Ollama result through a freshly installed local archive; all Codex/Cursor and non-Windows live cells remain pending. Provider USD is not a verified invoice. Local Ollama zero does not mean hardware or electricity is free.

## Optional reproducible estimates

Set `observability.pricing` in `.nodulus/settings.json` with `mode`, a project-relative `rateCard`, and optional `hypotheticalApiEquivalent`. Nodulus validates and hashes the rate card before inference, saves `pricing.json` in the run, and uses that snapshot for resume and status. JSON status exposes `metrics.estimates` and `metrics.estimateCoverage`; text status keeps reported and estimated USD on separate lines. Missing or incompatible evidence stays null with diagnostics. API estimates are not invoices, and local/subscription usage remains unknown unless an explicitly hypothetical API equivalent is requested.

## Launch and interrupted-call evidence

`metrics.calls[].launched` is true after completed built-in process capture, false when a built-in readiness check prevented inference, and null when certainty is unavailable (including custom providers without the optional hook). A captured process failure can still report launched true; it does not imply artifact success.

Status also returns `callEvidence`, correlated to valid UUID call-start events. Matching request/transport records distinguish completed capture, incomplete evidence, explicitly not launched, and unavailable capture. A process killed after saving its request has incomplete evidence and unknown launch certainty if no metric or transport resolves it. Status reads existing files without inference or automatic recovery. The run checkpoint remains authoritative. Invalid capture JSON or mismatched identity produces a diagnostic rather than a fabricated record.

Timeout, nonzero exit and output-limit cases preserve whatever bounded output was captured and mark telemetry partial. Invalid counters/cost fields remain null with diagnostics; valid raw fields survive and valid artifacts are not retried just to obtain usage. A failed optional telemetry write does not discard the accepted artifact.

On Windows, a provider or validator root can exit while a descendant still holds its output pipes. If termination is then requested, Nodulus closes its captured output streams and skips `taskkill` for the root it has already observed exiting. The process result preserves captured output, the root exit code and the termination reason, with `PROCESS_TREE_UNVERIFIED` because descendant exit remains uncertain. Natural completion adds no cleanup uncertainty. This guard covers observed root exit; it does not provide OS-level process containment.
