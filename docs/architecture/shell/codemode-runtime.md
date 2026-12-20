# CodeMode module and public factory contract

## 1. Scope / Trigger

`main/runtime/codeMode/` implements bounded QuickJS Worker execution using
pi-codemode1.0.0 and quickjs-wasi3.6.2. Its module evidence is accepted in
`../../research/archive/2026-10/10-02-mr-codemode-tools/legacy/review/main-m5-module-acceptance-2026-10-05.md`.
MR3 public factory/registry/native assembly is accepted in
`../../research/archive/2026-10/10-02-mr-codemode-tools/legacy/review/main-m5-stage-acceptance-2026-10-05.md`.
The factory option is opt-in; no current product caller enables it. This
document does not claim creative UI, installed app or shipping acceptance.

## 2. Signatures

```ts
runCodeModeScript(options: CodeModeRunOptions): Promise<CodeModeRunResult>
runCodeModeWorker(options: CodeModeWorkerHostOptions): Promise<CodeModeHostOutcome>
buildCodeModeExtension(options: CodeModeExtensionOptions): Extension
openClosureCodeModeLayer(options): ClosureCodeModeLayer
registerCodeModeManifests(authority, options): void
setCodeModeResources(resources | undefined): void
```

`ClosureDialogueHostOptions.codeMode` is optional:

```ts
codeMode?: {
  layer?: ClosureCodeModeLayer;
  localTools?: readonly CodeModeLocalTool[];
  globalTools?: readonly CodeModeGlobalTool[];
  mcpLeaves?: readonly CodeModeMcpLeaf[];
  budgets?: Partial<CodeModeBudgets>;
  scriptVersion?: string;
  onInstalled?: (installed: {
    services: PiGatewayServices;
    authority: ClosurePiAuthority;
  }) => void;
};
```

The first project-host work opens the layer on its existing adapter, installs
the extension in its one registry and registers host manifests. `onInstalled`
is a trusted host callback, not a renderer or script authority endpoint.

`CodeModeLeafRouter.settleExternalLeaf(reservation, outcome)` requires an
explicit `dispatched: boolean` alongside the real confirmed/failed-no-effect/
unknown/reused status. The router records the caller's host-validated fact;
status alone does not determine dispatch.

## 3. Contracts

- Outer extension `closure.codemode` exposes `code_mode` with unsafe replay.
  Installing or approving an outer tool does not authorize nested leaves.
  Every local/global/store/load operation uses the actual current leaf
  gateway. MCP keeps its existing owner-guarded binding sandwich exactly once.
- Factory absence creates no CodeMode tables or extension. Explicit installation
  does not expose a tool: native `tools:[]` remains empty. Once installed,
  `ensureTools` excludes `code_mode` from the synthesized agent-tools extension
  so later registration cannot shadow the actual Worker executor.
- `closure_codemode` schema v1 uses the project adapter; it is separate from
  MR1 schema7 and host schema5. Host store/load identity, digest/version,
  budgets and retention cannot be chosen as an authority by the script.
- Store ACK follows durable host write. A matching existing receipt can settle
  a narrow crash window without another write. Partial/unknown scripts and
  completed run identities do not replay or resume a VM heap.
- Concurrency admission checks `localInFlight + externalInFlight`. Refusal
  precedes leaf begin/I/O and leaves no native occurrence or external call;
  settlement releases the slot for a legitimate next operation.
- Begin/dispatch refusal and pre-send rejection are zero new dispatch; reused
  facts are zero new dispatch. Actual post-send unknown remains dispatched
  unknown, retaining its claim. Worker abort does not prove remote zero cost.
- Audit includes every global/unawaited leaf. Drain is bounded; facts after VM
  settlement are marked late. Full raw/audit/value refs remain retrievable by
  the permitted host path; final output is bounded.
- Scripts receive no host Tx/Session/Harness/fs/process/fetch/environment or
  credential capability. Busy loops, memory/output/calls/concurrency and
  wall-clock time are bounded by the host and Worker resources.

## 4. Validation / Error Matrix

| State/input | Required behavior |
| --- | --- |
| No factory `codeMode` option | Base turn behavior; zero CodeMode tables |
| Installed with `tools:[]` / unknown selected tool | Empty wire tools / typed selection refusal before run creation |
| Missing/stale decision or changed actor/input/manifest | Current leaf refuses before external effect |
| Combined local/MCP concurrency full | Budget refusal, audit dispatched0, zero occurrence/I/O |
| Refused MCP begin / physical pre-send rejection | Audit dispatched0, preserve exact refusal facts |
| Confirmed sent MCP result | Audit dispatched1 with raw/evidence |
| Unknown post-send / unproven throw | Preserve unknown claim and late reconciliation; no replay |
| Reused confirmed fact | Audit dispatched0 for this new attempt |
| Completed or already-running run identity | Typed `run-completed` / `run-in-flight` conflict |
| Missing Worker/WASM resource | Typed resource failure, not empty success |

## 5. Good / Base / Bad Cases

Good: actual host approval gates each nested call and a scoped store returns
after durable ACK. Base: a pure script has no external effects. Bad: grant the
outer script once, bypass leaf checks, infer dispatch from status, or replay a
partial script because its Worker terminated.

## 6. Required Evidence

Recorded48 tests use a complete private program with real Worker/WASM and
Electron37.10.3 embedded Node22.21.1/ABI136 SQLite. Five GLM5.3 leaves ended;
typecheck and real scoped ESLint exit0. Combined MCP-only and both mixed
concurrency orders prove rejection and release. Real audit tests distinguish
begin/pre-send/confirmed/unknown and router receipt reuse. Root trusts these
checks without repeating them. MR3's real public factory suite passed6/6:
base/selection, registry-Harness-SQLite-Worker-WASM execution, durable store/load
ACK, canonical decision/input drift, latch and completed-run non-replay. Its
affected dialogueHost consumers passed75/75 in12 files; live/private typecheck
and scoped ESLint exit0. These are runtime seam results, not a UI or
installed-app pass. Installed Electron/asar, shipped resources, license NOTICE
and author workflow remain subsequent gate obligations. A completed-run reuse
refusal is not evidence of unknown-run recovery; preserve the module's separate
unknown/partial evidence and claims.

## 7. Wrong / Correct

```ts
// Wrong: local-only counting leaves external MCP calls unbounded.
if (localInFlight >= maxConcurrent) refuse();
// Wrong: failed-no-effect includes both unsent refusals and real call outcomes.
audit({ dispatched: status !== 'reused' });

// Correct: share the admission cap and preserve actual binding facts.
if (localInFlight + externalInFlight >= maxConcurrent) refuseBeforeBegin();
audit({ dispatched: outcome.dispatched });
```

The examples state the admission/recording contracts, not alternative
schedulers. Use the existing router and actual M2 outcome producer.
