# Pi Durable runtime — accepted D1/G1, D2 and Closure 0.5.0+ contracts

> **Closure 0.5.0 / W2A 状态提示**：当前生产 **`CLOSURE_PI_HOST_SCHEMA_VERSION = 20`**（见 `apps/desktop/client/shell/main/runtime/piDurable/hostSchema.ts`、`gatewaySchema.ts` 与 `compactionStagingStore.ts`；下文历史段落中的 schema 5→10 / MR1 schema 7 记录早期 R1–R5 演进里程碑，旧 `runs.sqlite` 已于 W2A 彻底退役）。0.5.0 写章链穿透修复、W2A 单轨收编与 v20 压缩 Staging 持久化/毒丸队列自愈契约见文末章节。

> **2026-11-08 user decision:** Internal rounds/tokens/reservations/unknown billing/overruns/generation deadlines are observational, including old records. Remove their admission, preparation, continuation, completion and cold-checkpoint stop consequences. Preserve exact actor/project/model/source/permissions, owner/fence, cancellation, real provider/auth limits and unknown-operation/effect no-replay. Monetary holds never substitute for these proofs. Historical hard-budget wording below is superseded by this decision; shutdown/transport/resource timeouts are separate. See [pi-native-consumers.md](pi-native-consumers.md) for the current consumer/council contract.


> **Current scope — 2026-10-07:** fully replace old releases with the native system. Historical-record import, old-version readers/export/compatibility shims, and rollback to old versions are no longer acceptance requirements. Preserve current native recovery, cancellation, budget and author/source facts. Historical statements below are superseded only in those compatibility portions.


## 1. Scope / Trigger

This contract covers the implemented shell runtime at
`apps/desktop/client/shell/main/runtime/piDurable/` and the five finite public
ports supplied by the pinned Pi 1.0.0 integration. D1/G1 stage acceptance is
recorded in `../../research/archive/2026-10/10-02-mr-pi-agent-runtime/legacy/review/main-d1-g1-stage-acceptance-2026-10-04.md`.
D2 additionally covers the implemented opt-in native dialogue/child host and
card runtime ports described below. All-provider/remaining-entry migration,
the Misaka product caller, real project migration, packaging and final cleanup
remain subsequent work; they are not D1/D2 results.

Shell owns SQLite, credentials, filesystem, network and processes. Agent/UI
consume injected JSON DTOs from shared-contracts; they do not import shell
runtime modules. The public shell import is `runtime/piDurable/index.ts`.
Keep one project Storage/Harness/Session commit line; do not introduce a second
scheduler, recovery queue or tool loop around the native runtime.

## 2. Signatures

```ts
openClosurePiDurableRuntime(options: ClosurePiDurableOptions): Promise<ClosurePiDurableRuntime>
wrapModelsForAdmission(inner: Models, services: PiGatewayServices, compaction?: PiCompactionTracker): WrappedModels
PiDomainGate.asHook(): DomainBoundaryHook
PiCompactionTracker.stage(input: {
  conversationId: string; taskId: string; reason: string;
  entryIds: readonly string[]; firstKept: string; now: number;
}): void
PiCompactionTracker.noteSummaryAttempt(conversationId: string, taskId: string, firstKept: string, attemptId: string): void
PiCompactionTracker.correlate(tx: BetterSqliteTransactionContext, now: number): PiCompactionMatchRef[]
PiCompactionTracker.consumeMatched(refs: readonly PiCompactionMatchRef[]): void
```

The runtime returns the single `harness`, `storage`, `adapter`, `owner`,
`services`, `gate`, `compaction`, `authority`, `facts`, wrapped `models`,
`registry` and asynchronous `close()` handle. Use actual exported types and
the frozen D1 API snapshot when assembling consumers; these names are not
permission to guess new signatures.

Three independent database version lines coexist: MR1 runtime schema **7**,
upstream `durable_schema`, and `CLOSURE_PI_HOST_SCHEMA_VERSION = 9` in
`closure_pi_host_schema`. Finite R1 added the two research tables in host
migration5-to-6; finite R2 adds the four activity tables in migration6-to-7.
Finite R3 adds the domain tables and columns in migration7-to-8; see
[research-domain-runtime.md](research-domain-runtime.md).
See [research-native-runtime.md](research-native-runtime.md) and
[research-activity-runtime.md](research-activity-runtime.md). Host migrations
do not bump MR1's version. This does not establish full Misaka product or
normal-app/package acceptance.

## 3. Contracts

- Public upstream `SqliteStorage` uses the complete `BetterSqliteAdapter`
  protocol. Transactions are queued, use explicit `BEGIN IMMEDIATE`, WAL,
  `synchronous=FULL` and FK, then fence/native writes/host correlation and
  validation/COMMIT on one connection. Never use an async callback with
  `better-sqlite3.transaction()` or silently nest the MR1 sync writer.
- D-PORT-01 reads `metadata['org.closure.invocation']` with actual native
  conversation/task/phase/attempt/model identity. Admission and each physical
  attempt's intent/reservation commit precede I/O. Strip host metadata before
  provider dispatch. No carrier preserves stock delegation; malformed carrier
  is rejected. Late facts update the original attempt, not a new execution.
- D-PORT-02 binds request ID to the complete canonical payload. Same key/same
  payload is idempotent; conflicting payload rolls back the admission batch.
- D-PORT-03 is a host-installed domain boundary, not a removable extension.
  Latch, unknown and author waiting block subsequent admission/generation
  according to the trusted gate. Native terminal/model prose is not a trusted
  application receipt or author acceptance.
- Tool approval binds host qualification, canonical arguments and the manifest
  version at decision issuance. Current authority and real execution manifest
  are read before dedupe/intent in the same transaction. Mandatory confirmation
  comes from host policy; legacy NULL anchors and stale approvals fail closed.
  Current actor/project/input/cancel cannot be caller-authorized overrides.
- D-PORT-04 stages the native `HookApi.taskId`; model attempts bind the same
  `carrier.task`. At placement, identify the actual producer **before** choosing
  staging, using same-transaction native metadata: a submission record's
  `entry` plus `requestId = compaction:<taskId>`, or a pi.compaction task's
  terminal `state.outcome.result.entryId`. The former includes immediate and
  queued write placement; the latter covers task-owned direct append.
- Only that producer's retained staging is eligible. Compare anchor/source
  existence and current qualification with the selection-time snapshot in the
  placement transaction. Within the producing task, exactly one successful
  normalized summary hash must identify the currently bound physical attempt.
  Cross-task identical text is valid when origin identifies each producer;
  same-task identical text from multiple attempts is conservatively ambiguous.
- Summary entry and provenance commit together; consume matched staging only
  after COMMIT. Rollback retains raw entries and staging. Existing committed
  provenance makes entry-less transaction rescans idempotent.
- D-PORT-05 `responseMode: 'json'` reaches the real nonstream provider wire for
  the implemented Anthropic/OpenAI adapters through the same provider/codec and
  options. Default mode retains stock streaming. Unsupported deferred/provider
  modes are explicit errors, not fabricated success.

## 4. Validation & Error Matrix

| Condition | Required behavior |
| --- | --- |
| Existing-only open with absent database | Typed rejection; create no database/directory |
| Live owner conflict or stale epoch/fence | Reject; zero writes; normal conflict does not poison the new owner |
| Mandatory confirmation absent/stale manifest basis | Reject before effect intent/dispatch |
| Canonical arguments or current qualification drift | Reject; do not reuse an old confirmed occurrence |
| Unknown COMMIT, actually written or not written | Persistent fail-closed latch; stop new model/tool/publication; reopen from actual state; do not replay unknown or clear its claim/fee |
| Known zero-write callback rejection | Ordinary rollback; do not misclassify as unknown COMMIT |
| Placement producer absent/ambiguous | `origin-unidentified`; whole placement batch rejected |
| Producer staging evicted while other staging remains | `origin-staging-missing`; never borrow another task's matching text |
| Producer staging window empty | `no-staging` |
| Wrong head/source/qualification | `head-drift`, missing-source/anchor, or `qualification-drift`; zero summary/provenance writes |
| No bound attempt, malformed/mismatched summary | `attempt-unbound` or `summary-mismatch`; zero batch writes |
| Multiple same-task physical attempts with same summary hash | `summary-ambiguous`; staging/raw facts retained |
| Trusted unknown/author-waiting/latch | Boundary holds/waits with persisted audit; no inferred domain success |

Unknown outcomes still admit late factual accounting/observation; they do not
grant stale owners business authority. Physical power loss and packaged-app
acceptance remain D5/D6/MR7 obligations.

## 5. Good / Base / Bad Cases

- Good: native stock compaction selects once, failed physical attempt releases
  its binding, stock retry binds the same task to a new attempt, and placement
  records that attempt's provenance in the same transaction.
- Base: absent optional seams retain the recorded stock/default behavior.
- Bad: A is evicted from the three-entry staging window; retained B has the
  same head and text. A placement must reject for missing A staging, without
  consuming B or writing B's attempt as A's origin.
- Bad: an approval issued for manifest revision 1 is presented after revision 2
  becomes current. Reissuing a caller payload cannot revive that approval.

## 6. Tests Required

Trust the recorded accepted D1 checks unless new changes invalidate them.
Assertions live in `shell/test/piDurable/`: complete upstream Storage
conformance; same-commit/failure phases; owner CAS/fence across actual
processes; authority and gateway qualification; model attempt accounting;
true JSON wire; stock/default equivalence; deterministic unknown written and
not-written recovery; native compaction happy/retry; and compaction origin
eviction/unidentified/direct-task/same-task ambiguity controls.

Latest D1 evidence: 92 passed + one environment child-runner skip, shell
typecheck exit 0 and scoped lint exit 0. The skipped runner is exercised by
the actual parent fresh-process fixtures. D2 must add checks for its actual
dialogue/child/card assembly, role/model/media/revisions, permission updates
and receipt/fact atomicity; DTO declarations do not prove those consumers.

## 8. D2 Scope / Trigger

`ORISON_PI_DIALOGUE=native` injects the per-project shell host through
`agentIpc.createWorkflowRuntime`. Native HTTP sendMessage/streamMessage and
ordinary logical children use Harness/Session as their execution authority.
The external CLI bridge retains its own single executor and passively writes
user/assistant history through `recordExternalTurn`. YAML explicit-system
children and other embedded/text consumers remain D3 work.

## 9. D2 Signatures

```ts
openClosureDialogueHost(options: ClosureDialogueHostOptions): Promise<ClosureDialogueHost>
// The host returns ports: NativeDialoguePorts and close(): Promise<void>.
runNativeTurn(input: PiNativeTurnInput, executeTool: PiNativeToolExecute): Promise<PiNativeTurnResult>
runNativeChild(input: PiNativeChildInput, executeTool: PiNativeToolExecute): Promise<PiNativeChildResult>
runNativeCard(input: PiNativeCardRunInput, executeTool: PiNativeToolExecute): Promise<PiNativeCardRunResult>
sealCardRun(projectPath: string, runId: string, sealed: Record<string, unknown>): Promise<boolean>
cancelCardRuns(input: PiNativeCardCancelInput): Promise<PiNativeCardCancelResult>
recordExternalTurn(input: PiNativeBridgeTurnInput): Promise<void>
BetterSqliteAdapter.transactionSyncQueued<T>(fn: (tx: BetterSqliteTransactionContext) => T): Promise<T>
PiGatewayServices.beginModelAttemptQueued(carrier: PiInvocationCarrier): Promise<ModelAttemptAdmission>
PiGatewayServices.markAttemptDispatchingQueued(attemptId: string): Promise<void>
PiGatewayServices.settleModelAttemptQueued(attemptId: string, outcome: ModelAttemptSettlement): Promise<void>
```

Use the actual `packages/shared-contracts/src/contracts/piDialoguePorts.ts`
DTOs; agent code must not import the shell implementation. Host schema5 adds
business/native session mapping and card run/binding facts, independently of
MR1 schema7. Native entries/tasks remain execution truth.

## 10. D2 Contracts

- Admission guards precede mutation of the active conversation's authority,
  configuration or tool executor. Identity includes the complete assignment
  and request payload; only the owning turn token cleans up its bindings.
- Each admitted assignment freezes its fallback chain through a distinct
  `::fb<chain-hash>` provider identity. Wire dispatch resolves the real key;
  concurrent conversations/children do not share mutable fallback selection.
- Every physical model attempt evaluates admitted input/model/role/media and
  supplied revision facts. The existing same-transaction authority/intent
  check remains. Child tool calls recompute live ancestor cancellation and
  the strictest permission mode, with a bounded ancestor walk.
- Busy model-attempt lifecycle transactions use the queued short-transaction
  variants, sharing the synchronous transaction bodies, FULL/fence/hooks and
  FIFO connection queue. Admission/dispatch intent still commits before I/O;
  unrelated failures are not retried as queue contention.
- A card conversation stays ownerless. Each new accepted command/follow-up
  creates an actual conversation-owned native `closure.cardRun` task and
  persists its ID, run/command/inputRevision and advancing ownerEpoch. Identical
  complete commands reuse; changed payload conflicts. Stale cancel/late result
  cannot mutate the newer run; sealed results are immutable.
- `cumulativeUsage` sums settled attempts on the same conversation using Pi
  Usage keys (input/output/reasoning/cacheRead). It is a settled-only token
  projection, not a reconciled total monetary budget. Local model `aborted`
  status permits a same-card follow-up, while physical attempt rows and late
  facts remain. Abort or absent usage does not prove remote zero charge or
  authorize releasing uncertain cost/effect claims. Tool unknown semantics
  and the persistent critical-save latch are unchanged.
- Ordinary HTTP wire usage observations use the main-owned admitted preparation
  callback and exact original attempt identity. Queue cumulative snapshots before
  terminal settlement; preserve reported cache/reasoning fields without summing
  repeated snapshots or adding them again to total tokens. The observer updates
  cache reads using the installed carrier's nullish precedence: nested
  `prompt_tokens_details.cached_tokens`, then `prompt_cache_hit_tokens`, then
  top-level `cached_tokens`. Explicit zero wins; unreported or invalid cache
  values do not become known zero in observations. Existing numeric validation
  and the trusted SDK complete-usage convention remain unchanged. It updates
  only `usage_json`, never status/outcome/hold. The terminal path separately records
  error/author abort while keeping incomplete original consumption fully reserved.
  A delayed partial must
  not replace a trusted settled result. Machine call records remain separate;
  they do not substitute for native attempt/family accounting or authorize retry.
  Main HTTP compaction summaries use a separate text-only variant of that same
  private context. Constructor-owned private branding identifies Models from
  the actual main gateway and classifies this dispatch; it grants no
  authority. A marked HTTP summary must still refuse missing project/source
  identity before physical I/O; unavailable monetary bounds do not refuse it. Generic/faux Models with a project association
  keep native stock compaction, placement and provenance; a project path alone
  is not a main HTTP marker. The main summary context is qualified by the
  actual dispatched `pi.compaction` task,
  summarize checkpoint/ordinal, staging, actor/model and current captured source.
  Reservation fields remain observations, not preparation authority. It has no generation/image witness. Recheck source
  before trusted terminal settlement; error/abort observations preserve the
  original reservation. A stock retry needs its own admitted physical attempt;
  no inner stream-to-JSON replay shares an attempt. Observed HTTP usage on an
  unknown/aborted row cannot reduce its hold in a later admission; only trusted
  settlement may do so. CLI observed-budget accounting remains separate.

## 11. D2 Validation / Error Matrix

| Condition | Required behavior |
| --- | --- |
| Same conversation has an active turn | `conversation-busy`; no authority/config/executor/history replacement |
| Same request key, changed complete assignment | `turn-assignment-conflict`; zero new dispatch |
| Concurrent conversations with different chains | Independent streams/executors/fallbacks; abort affects only its conversation |
| Input/role/model/media/revision qualification drifts | Fail closed before the next physical request |
| Parent/ancestor cancellation or permission tightening | Current child leaf gate denies the next affected call |
| Busy SQLite model lifecycle queue | FIFO queued transaction; no would-block business fault or intent-after-I/O |
| Card changed command payload / stale owner | Typed conflict / `stale-owner`; no new dispatch or wrong-owner cancellation |
| Legitimate card cancellation followed by new command | Old run remains aborted; fresh task/epoch and normal follow-up dispatch |
| Provider failure has unobservable outcome | Retain unknown admission gate and facts; do not replay unknown |

## 12. D2 Good / Base / Bad Cases

- Good: two dialogues and one child submit in one burst with different chains;
  aborting one does not stop or reconfigure the others.
- Base: absent native injection retains the legacy opt-in baseline until D3
  and the later migration/activation gates replace remaining consumers.
- Bad: a rejected second call swaps the first call's executor, an older owner
  cancels a new card run, or an aborted usage projection is treated as zero
  billed cost. None is an allowed consumer interpretation.

## 13. D2 Required Evidence / Remaining Consumers

Recorded D2 phase2: all three independent GLM5.3 leaves returned; qualification
17/17, isolation6/6 and card binding7/7 after owner repairs. The affected shared
runtime regression is 135 passed + one environment-gated child-runner skip;
shell/agent/shared-contracts typechecks and scoped production/fixture lint
exit0. Reuse these results unless actual changes/environment invalidate them.

Source-revision DTOs have a fail-closed consumer, but the live research source
producer is MR6. Card ports have no live Misaka caller yet. Mid-turn live drift
is covered by the qualified seam and per-attempt wiring, not claimed as a
public-port end-to-end case. The host models direct-parent cancellation;
deeper ancestor ceilings are recomputed in the agent leaf gate. Assignment
identity across restart is not yet cross-process dedupe proof. Preserve these
explicit obligations in subsequent implementation/acceptance; D5/D6 app,
migration, shipping and parent final quality remain pending.

## 14. D2 Wrong / Correct

```ts
// Wrong: lane-wide mutable fallback state lets another conversation rewrite it.
setLaneFallbacks('dialogue', nextTurn.fallbacks);

// Correct: resolveAssignmentProviderId fingerprints the admitted chain.
// Configure that provider for the admitted turn; dispatch uses its snapshot.
// Busy admission is resolved before configuration/executor mutation.
```

## 7. Wrong vs Correct

```ts
// Wrong: text uniqueness among retained candidates does not establish origin.
const selected = retained.find(s => hashOf(s.attemptId) === placedHash);

// Correct: derive actual placement task/submission origin in the same commit.
const producer = identifyNativePlacementProducer(tx, placedEntry);
const staged = retained.find(s => s.taskId === producer);
// Missing producer/staging => whole-batch rejection.
// Require exactly the bound physical attempt within producer scope.
// Write provenance with placement; consume staged only after COMMIT.
```

The second snippet describes the validation order; the actual private helper
is `findProducingTaskId` in `compaction.ts`, not a new public API.

Finite R4 migration8-to-9 and immutable full report publication binding are
qualified in [research-material-report-runtime.md](research-material-report-runtime.md);
MR1 remains schema7. R5/R6/normal App/shipping remain pending.


Finite R5 successor acceptance (2026-10-06) supersedes earlier R5-pending wording.
Current host schema10 adds the native author-application projection; MR1 remains
independent schema7. See [research-author-application-runtime.md](research-author-application-runtime.md)
for the qualified public/native contract. Historical R1-R4 schema/evidence remain
unchanged. R6/full M6, normal App, D5/D6 and parent real-App/UI remain pending.


## D5 monetary observations and original identity

Missing/corrupt monetary holds, incomplete billing and recorded overruns do not veto new model work or completed output. Admission no longer calls `checkRunBudgetDomainTx`. Current operation/source/task/owner/cancellation and same-task unknown-execution checks remain independent. Recover accounting from exact original bindings when available; incomplete history stays unknown without selecting an arbitrary latest domain. Preserve original outcome/usage/binding bytes and diagnostic facts. No new ledger, guessed zero usage, large-limit workaround or automatic operation replay is introduced.

## Canonical storage readiness before ordinary source writes

### 1. Scope / Trigger

Host schema can commit before the awaited upstream `SqliteStorage.open` finishes
creating `entries`/`submissions`. A source writer must not mistake that interval
for a corrupt cold store, or bypass restore admission to hide the race. This is
connection lifecycle coordination only; the native store remains the authority.
The modernization implementation and actual SQLite evidence are under
`10-17-source-lifecycle-integrity/research/native-restore-initialization-20261023`;
its composed independent check and final App acceptance remain separate gates.

### 2. Signatures

```ts
openClosurePiStorage(options: ClosurePiStorageOptions): Promise<ClosurePiStorageHandle>
pendingClosurePiStorageOpen(dbPath: string): Promise<unknown> | undefined
withProjectLock<T>(projectDir: string, op: () => Promise<T> | T): Promise<T>
```

The first two belong to `runtime/piDurable/storage.ts`; the last belongs to the
existing `fs/projectWriteLock.ts`. No new database connection, schema writer,
permission grant or recovery queue belongs in a readiness consumer.

### 3. Contracts

- Register each actual canonical open promise before any host bootstrap becomes
  visible. Concurrent opens retain separate owner-qualified connections. A
  process-local set tracks lifecycle; it never shares a connection or grants
  authority. Remove that opening on either success or failure.
- Producer and consumer derive the same database readiness key for an accepted
  physical project alias, slash spelling and Windows case spelling. The project
  FIFO's canonical key alone does not normalize a separate map of database paths.
  Normalize the lifecycle key, preserving the original connection options.
- Ordinary FIFO callbacks join already-started opens, then recheck native restore
  facts and the workbench write guard before effects. A readiness lookup must not
  create/open an arbitrary store. Synchronous restore sealing stays synchronous.
- Missing database, incomplete existing database, pending original/checkpoint and
  failed initialization remain different cases. No environment/global settings
  or host schema version changes are implied by this coordination.

### 4. Validation & Error Matrix

| Condition | Required result |
| --- | --- |
| Same database is still opening | Wait for that actual open before cold restore inspection/effect |
| That opening rejects | Waiting writer refuses; no effect; remove lifecycle registration |
| Unrelated project's database opens | Do not borrow its readiness or delay its independent writer |
| Existing store lacks host restore table | Refuse `native-restore-store-incomplete`; never treat it as a fresh project |
| Existing native tables are incomplete | Cold guard refuses; do not bootstrap from a source reader |
| Pending original/checkpoint or restore latch | Preserve refusal after readiness; no replay or implicit restore |
| Same physical database, accepted path alias | Same pending-open coordination, not a second lexical readiness domain |

### 5. Good / Base / Bad Cases

Good: a real native open publishes host schema; an ordinary writer waits for the
native migration, then observes current restore facts before its callback.
Base: an absent database retains existing fresh-project semantics; a fully opened
empty store follows the ordinary FIFO. Bad: catch `no such table: entries` and
pretend restore is absent, or call `SqliteStorage.open` from a cold source guard.

### 6. Tests Required

Use actual SQLite bootstrap and the production lock/restore guard. Cover waiting
before effect, failed-open cleanup, project isolation, restore latch established
during opening, genuine pending native original/checkpoint, incomplete cold
store, opening inside an already-held source lock, FIFO order and accepted
slash/case/physical-alias spellings. Keep alias fixtures owned and retained.
Assertion success plus an empty owned Job does not prove clean Vitest thread
teardown; retain any worker-stop warning explicitly.

### 7. Wrong vs Correct

```ts
// Wrong: a table error is not evidence that restore admission is clear.
try { assertNoPendingNativeRestore(projectDir); } catch { /* continue writing */ }

// Correct ordering (use the canonical lifecycle key on both sides):
await pendingClosurePiStorageOpen(dbPath);
assertNoPendingNativeRestore(projectDir);
await assertWorkbenchWriteGuard(projectDir);
// Only then enter the already-serialized ordinary effect callback.
```

The ordering snippet is not a second public writer API. Preserve the actual
`withProjectLock` implementation's restore-owner/fencing rules.

## Native read-context source-validation reentry

### 1. Scope and failure mechanism

Ordinary owned chapter children requalify the frozen native reading question
before using source receipts. The host reading-question resolver also invokes
that child's current source validator. These calls can legitimately form
`A -> context -> B -> context -> A`. Reinvoking the same source validator without
a bounded active-call identity creates Promise recursion and can exhaust the
heap before a child makes its first physical model attempt. Missing attempts
alone do not prove a lock, model resolver or transport hang.

### 2. Ownership

`dialogueHost.ts` owns the private source-validator invocation lifecycle.
`agent/src/nodes/native-chapter-operation.ts` owns the chain's reading-context
locator. Reuse existing native questions, operation/binding records, source
validators, receipt readers and child lifecycle. No public recursion bypass,
new authority port, restored expired validator or additional source ledger.

### 3. Contracts

- Always perform the existing exact operation/current/history qualification,
  required-validator presence check and persisted binding read before any
  recursive-call suppression. The normal reading-context transaction still
  runs and must qualify its actual question, answer, ancestry, context and source.
- A host-private asynchronous linked scope may suppress only an identical
  continuously active validator invocation. Identity includes exact operation,
  conversation, persisted binding hash and actual validator function identity.
  Independent callers and a replaced validator do not borrow a matching name.
- An inactive scope fences all of its ancestors. Do not skip an ended child
  and borrow a still-active parent from its detached asynchronous callback.
  Invalidate the token in `finally` for success, rejection and cancellation.
- Preserve all outer raw source/revision/receipt, cancellation and effect checks.
  Suppression deduplicates a recursive proof call; it grants neither a reading
  scope nor mutation permission and is not a cross-request validation cache.
- Requalify a chain's frozen original reading-context project/session/request,
  expected context hash, mutual scope narrowing and source witness. Binding a
  later model child must not replace this question locator with that temporary
  child's identity. The current child operation still owns its source binding,
  receipts, budget, effects and cancellation checks.
- A completed child loses its live validator normally. Do not retain or revive
  it to make a later reviewer resolve an obsolete locator. Resuming artifacts
  still requires the existing exact scope/source checks; a locator is no grant.
- Source drift invalidation is monotonic for that native basis. Restoring bytes
  after observed drift does not restore authority. Test independent later
  invalidations with genuinely fresh hosts/operations rather than resetting a
  guard or reusing a poisoned basis.

### 4. Validation and error matrix

| Condition | Required result |
| --- | --- |
| Same active operation/binding/function recurses | Bound the invocation; still execute context qualification |
| Required validator missing | Refuse before suppression; do not treat absence as valid |
| Same names but new binding or validator function | Run the actual current validator independently |
| Two independent concurrent context reads | Each validates; no shared in-flight permission |
| Callback descends from an ended child | Stop ancestor search and validate again |
| Validator throws or caller cancels | Invalidate its token; preserve actual refusal/cancellation |
| Director completed, reviewer begins | Requalify original frozen question, without reviving director |
| Source changed, path revoked or native operation aborted | Previously qualified read becomes unavailable |

### 5. Good, base and bad cases

Good: the actual parent question and owned director/writer/reviewer chain
complete, and its final displayed answer resolves exactly the owned initial
input CompileReport. Base: a non-recursive validation runs normally. Bad: use
one process-global validating boolean, skip every validator when any ancestor
is present, retain completed children, or turn a failed/pending test into green.

### 6. Necessary evidence

Use real native hosts with two owned live children and actual source validators.
Cover A/B/A composition, an ended-child callback while its ancestor remains
active, independent parallel reads, exception cleanup, separate source drift,
path revocation and cancellation. Preserve real physical preparation assertions,
source receipt readers and meaningful testcase ceilings. A scripted physical
model response is not physical provider-delivery evidence. If actual function
replacement has no existing test seam, disclose that dynamic-test limit and
inspect its exact identity guard; do not add a public bypass for a test.

The readonly owned-report case must leave original chapter bytes unchanged and
use the current exact completed status. Discussion/readonly static checkpoint
policy has no automatic pause stages; an old paused expectation cannot be
preserved by reintroducing manual patch approvals or accepting arbitrary states.

### 7. Evidence and wrong diagnosis

Current bounded repair evidence is Task4
`research/ui6b-backend-integration-20261023/native-report-diagnosis/sealed-native-reentry-20261023`.
Actual4/4, source quiescence and scoped checks do not replace the independent
review, full Task4 or App gates. Retain the original OOM and invalid fixture
attempts. A Vitest JSON success flag with pending tests or an empty owned Job
does not establish a passing test; likewise, a missing last log marker does not
establish the caller that stalled.

## Owner-qualified external authority snapshots

### 1. Scope / Trigger

`PiAuthorityBinding.ownerScope` already carries native owner proof. An ordinary
registered project supplies it even when legacy-shaped direct-host fixtures do
not. Snapshot consumers must accept and revalidate that existing project proof;
removing it from the submission binding is not a compatibility repair. The
modernization source outcome is Task3 `research/owner-scope-binding-20261028`;
its actual App acceptance is a separate gate.

### 2. Signatures

The existing private `piDurable/externalAuthoritySnapshot.ts` exports:

```ts
captureExternalAuthoritySnapshot(binding: PiAuthorityBinding): ExternalAuthoritySnapshot
externalAuthorityMatches(snapshot: unknown, binding: PiAuthorityBinding): boolean
externalAuthorityRowMatches(snapshot: unknown, row: unknown): boolean
```

The current authority row's `owner_scope_json` is projected into this comparison.
This repair does not introduce a column, migration, authority grant or new ledger.

### 3. Contracts

- The external carrier remains project-only. Its optional owner is exactly
  `{kind:'project', projectPath, workId, registryId}`: four keys, nonempty strings,
  and a path equal to the enclosing snapshot's project path. Both shapes remain
  strict. Native global-material authority keeps its own existing union/guards;
  a valid global owner is not thereby a valid project-only external snapshot.
- Preserve actor, role, model/media, permissions, revision/cancel/basis epoch and
  the full owner in canonical comparison. Do not use a snapshot as an issuer.
- Native submission serialization retains owner proof at its existing top-level
  and nested-authority positions. Persisted-row comparison must also include the
  current owner; accepting the snapshot but omitting the row field still fails.
- A current unscoped native binding and absent/SQL NULL owner column retain their
  existing shape. Explicit JSON null is not an omitted owner. This is not a new
  requirement to migrate historical release data.
- Tests need no externally provisioned recovery file for ordinary execution.
  Real registry writes use a fixture-owned root, including ordinary runner use.
  An optional captured C9 refusal fixture is separate, validated and bounded;
  a controlled historical-state seed must be labelled as controlled data.

### 4. Validation & Error Matrix

| Condition | Required behavior |
| --- | --- |
| Valid exact project owner and matching current row | Parse and compare the complete canonical proof |
| Current unscoped native row; absent/SQL NULL owner column | Preserve the existing unscoped representation |
| Supplied owner object lacks a required field, has extra keys, is JSON null or names another path | Reject the malformed scoped proof; never strip it to retry |
| Global owner/null project in this external project carrier | Reject here; retain separate native global-owner rules |
| Persisted work/registry/path owner changes at the guarded boundary | Current-owner comparison refuses the affected dispatch |
| Invalid owner JSON cannot pass SQLite CHECK | Record storage rejection; do not claim a corrupted row reached the reader |
| Recovery fixture is primitive, partial, vacuous or names no refused conversation | Refuse before fresh-fixture/projection fallback |
| Handler/listen failure in a TEST endpoint | Retain the fault; ordinary response/end and actual turn settlement precede teardown |

### 5. Good / Base / Bad Cases

Good: a saved project is really registered, the real identity resolver supplies
its exact owner, and native/default-gateway HTTP persists that canonical proof.
Base: a current unscoped native row is unchanged. Bad: every HTTP test omits the
work resolver, so a strict snapshot missing ownerScope appears qualified while
the normal App cannot reach its first main request.

### 6. Tests Required

Assert real registration and resolver identity, actual strict parse, canonical
binding/hash/current-row proof, observed HTTP and truthful native usage. Include
valid legacy-shaped current rows, strict malformed/foreign owners and an actual
persisted-owner drift case at a reachable pre-HTTP boundary. Separate comparator
unit evidence from physical dispatch evidence.

Cold-open proof must identify the real refused conversation, mapping and issued
authority, and its exact empty native input/binding/task/entry/attempt sets when
that is the observed refusal boundary. Reject empty table sets/nonexistent rows;
compare stable row sets. A distinct explicitly requested new original may run
while the rejected original stays unchanged and is not automatically replayed.
This does not impose a blanket ban on an explicitly requested retry.

Run the focused suite without mandatory recovery env keys and verify owned
registry isolation. Retain/await the actual turn promise on fixture faults; do
not silently abort, destroy sockets or increase time/pool limits for teardown.
Unknown native outcomes remain unknown. Assertions, normal owned Job closure
and Vitest worker-stop diagnostics are separate qualification facts.

### 7. Wrong vs Correct

```ts
// Wrong: discarding the proof hides a strict-consumer omission.
const { ownerScope: discarded, ...unscoped } = binding;
return captureExternalAuthoritySnapshot(unscoped);

// Correct: validate and compare the already issued, complete current proof.
const snapshot = captureExternalAuthoritySnapshot(binding);
return externalAuthorityRowMatches(snapshot, currentAuthorityRow);
```

## Verified workbench absence at the first ordinary input

### 1. Scope / Trigger

An ordinary new discussion can reach its first public workflow stream before a
native workbench mapping exists. The private modernization C12 source correction
is accepted at Task3 `research/ordinary-authority-absence-review-20261029/ROOT-D4-PRODUCTION-GATE.json`.
This does not accept the whole workbench or its actual App lifecycle. App65/66
physical FIFO/UI passed while the outer owned Job failed; retain both facts.

### 2. Signatures

The existing `NativeDialoguePorts['readNativeWorkbench']` takes the exact
`{projectPath, sessionId}` locator. Its explicit optional `undefined` result is
different from a thrown owner error. `WorkflowRuntime.refreshWorkbenchAuthority`
updates the existing session only from a matching real projection.

`createWorkflowRuntime` owns the private `VerifiedWorkbenchAuthorityAbsentError`.
Only that runtime's reader result `authority === undefined` may produce it.
It is not a shared grant, a native error tag, or a new persisted authority field.

### 3. Contracts

- Direct refresh still rejects absence. Only the ordinary public-stream caller
  may catch that exact local error instance and retain its already existing cap.
- Before preflight or native intake, the cap must exist and satisfy
  `stricterMode(mode, 'readonly') === mode`. Cached execution is not native
  authority; do not reset it to discussion, fabricate a projection or mint a grant.
- Do not catch `error.message === 'workbench-session-not-found'`. The real host
  uses that same public message for refused duplicate session/child mappings.
  All host errors and invalid/null/false projections keep their original refusal.
- A matching real projection follows the normal existing permission update.
  Actual session creation already normalizes accepted retired labels; no new UI
  migration, host fallback, authority store or permission is introduced here.
- Discussion/read-only intake preserves the real manifest and effect guards.
  A provider requesting an unavailable mutating tool does not authorize it.

### 4. Validation & Error Matrix

| Observed fact | Required behavior before preflight/intake |
| --- | --- |
| Reader returns exactly undefined; existing discussion/read-only cap | Local typed absence may continue ordinary fresh intake |
| Direct refresh sees exactly undefined | Reject with the local absence error; no successful projection |
| Missing cap or cached execution with absent projection | Refuse `workbench-authority-absence-requires-discussion`, retaining the cause |
| Duplicate session or child mapping throws old not-found message | Propagate the host refusal; no message-based exemption |
| Null/false or a foreign session projection | Refuse owner projection; never classify as absence |
| Foreign project/work or infrastructure fault | Preserve original refusal and all after-fault native state |
| Matching real projection | Apply only its existing authoritative state |

### 5. Good / Base / Bad Cases

Good: a genuinely cold public first stream reaches the actual registered host
and default TEST HTTP, preserving the original author input and committed answer.
Base: a normal matching projection still refreshes as before. Bad: a stale
execution mirror, duplicate mapping or generic falsy value enters intake because
its error text resembles an absent fresh session.

### 6. Tests Required

Retain exact original/native input/physical-wire/committed-user assertions and
exact assistant content in native rows, session projection and assistant events.
Exercise both the inspected zero-map case and a truly cold first stream without
a preliminary store/read/state call. Compare complete relevant after-fault row
sets, including both owned stores in the foreign-project case.

Use a real mutating tool requested by a controlled provider and assert the actual
paired native refusal plus unchanged owned target. Record the first real guard:
the current unavailable-tool/after-tools ownership refusal is not proof that a
later workflow effect callback executed. Qualify any direct effect-guard test
separately. Named/default homedir must agree on the owned fixture; evidence IO
failure must aggregate earlier errors and attempt every global-state restore.

The accepted focused evidence is15 cases, strict2119/fallback0, changed lint0/0,
two unchanged full-file warnings and11 natural owned Jobs. Failed intermediate
framework/types/lint attempts stay failed. These checks do not qualify physical
preflight when GenerateFn was controlled, selected CLI, real provider cost, or
the normal App. Public App/context/returned-child/stdio closure and a self-reported
App quit event cannot override a forced outer Job. Prospective owned-object facts
do not establish the identity of an unobserved member or authorize an OS survey.

### 7. Wrong vs Correct

```ts
// Wrong: an owner exception with this message can describe duplicate mappings.
if (error instanceof Error && error.message === 'workbench-session-not-found') return;

// Correct: only the local classification of exactly undefined is eligible,
// and continuing must retain an existing discussion/read-only cap.
if (!(error instanceof VerifiedWorkbenchAuthorityAbsentError)) throw error;
if (mode === undefined || stricterMode(mode, 'readonly') !== mode) {
  throw new Error('workbench-authority-absence-requires-discussion', { cause: error });
}
```

## Native host ownership through App quit

### 1. Scope / Trigger

Project unwatch and App quit may overlap an original host opening, native close,
or another project close. The accepted source contract is Task3
`research/native-host-quit-review-20261029/ROOT-D4-PRODUCTION-GATE.json`.
It closes nine review findings and is composed into private C13. Actual
initialized Harness/SQLite/App qualification and whole-Job completion remain
separate; a source gate does not establish the cause of an unidentified process.

### 2. Signatures

- `closeDialogueHostsForProject(projectPath: string): Promise<void>` preserves
  the existing best-effort public unwatch contract. Its fulfillment alone is
  not evidence of successful physical close.
- `closeAllDialogueHosts(): Promise<void>` synchronously stops new host
  admission and returns the cached quit cohort's original close barrier.
- Main's `beginQuitResourceDrain` publishes and retains that native barrier;
  native close joins precede global owner close and final gateway/SQLite close.

### 3. Contracts

- Publish the original opening identity before configuration or factory
  callbacks can reenter shutdown. Capture pending openings and retained closes;
  repeated/reentrant quit must not create another physical close.
- Both direct author-profile paths use the canonical project key and recheck
  admission and the same opening's closing state after their awaited opening,
  immediately before port dispatch. Closing does not grant new authority or
  cancel an already-admitted callback's existing settlement semantics.
- A source-backed stage at the original factory callsite may establish that a
  failed configuration never invoked the factory. The original request still
  rejects. Factory rejection, or no returned host, does not prove no allocation.
  Retain uncertain ownership and failed actual close; refuse overlapping reuse.
- Preserve public unwatch cleanup while keeping the raw close rejection for
  mandatory overall quit. Structured logs retain the original Error, project
  path/key and nested causes; unrelated warnings cannot prove owner settlement.
- Keep the original quit deadline. A pending native barrier at that deadline,
  or a missing quit event that cannot prevent default exit, uses the honest
  failed-quit path. Late settlement cannot become clean finalization. Do not
  add a grace period or destroy final stores to make failure appear complete.

### 4. Validation & Error Matrix

| Observed fact | Required outcome |
| --- | --- |
| Pending original opening/close; repeated or reentrant quit | Join the same original ownership and close identity |
| Direct author-profile await races project unwatch | Refuse new port dispatch after the await |
| Proven pre-factory configuration failure | Preserve request failure; permit a fresh nonoverlapping opening |
| Factory invoked then opening rejects, or physical close rejects | Retain uncertainty/raw failure; no clean overall quit |
| Public project unwatch observes failed close | Continue existing remaining project cleanup; overall quit still fails |
| One close fails while another is physically pending | Keep joining the pending close before reporting the cohort failure |
| Original deadline expires or quit event is unavailable | Failed quit; no successful gateway/SQLite finalization |

### 5. Good / Base / Bad Cases

Good: a pending native close holds the actual main quit callback until its
original promise settles. Base: no-host quit preserves existing global close
ordering. Bad: `void closeAllDialogueHosts()` starts work that the main barrier
never joins, or a public best-effort unwatch promise is treated as physical proof.

### 6. Tests Required

Use the actual registry/main/project-unwatch handlers with declared controlled
I/O seams. Cover both direct admission paths, an await race, proven pre-factory
failure, uncertain post-factory failure, multiple closes, missing event and the
original deadline. Require event presence/count before ordering comparisons.

Fixture teardown settles its controlled opening/native/global dependencies and
joins the actual main success or failure callback before watchdog cleanup or
mock reset. Joining only the registry is insufficient. Retain fixtures and all
failed attempts; do not replace their qualification with a subset or extra time.

Accepted D4 evidence: 29 assertions, strict2583/fallback0/unbound0 including the
same40 genuine approved semver declaration endpoints, changed lint0/0 and eight
naturally emptied original Jobs. The actual lazy-host fixtures do not open its
Harness/SQLite. C13 build passed but package13 timed out and was forcibly cleaned;
it is not an accepted package or App. App65/66 and the separate no-utility/ORT
baseline retain their own failed whole-Job outcomes without a common-cause claim.

### 7. Wrong vs Correct

```ts
// Wrong: best-effort public fulfillment cannot attest the original close.
await closeDialogueHostsForProject(projectPath);
// ... claim every native owner has physically settled ...

// Correct: overall quit owns and joins the original cohort barrier.
const nativeBarrier = closeAllDialogueHosts();
await nativeBarrier;
await closeAllGlobalMaterialOwners();
```

---

## Closure 0.5.0 U4 与增量闭环契约（原方案 B P2-2 / P2-3 / SourceUpdates，2026-11-24 已全量落地）

### 1. Wave U4：导演降级跳过穿透与已终止外部章节尝试证明（已落地 `cf6eab68`）
- **`allowUnansweredChapterLocalRoot`（`dialogueHost/ownerReadSelectors.ts`）**：
  - 当 `acceptedToolSource === undefined` 且处于合法的 chapter-chain 本地根场景（如 `director-agent` 降级跳过或未产生回答即转入后续规划节点）时，允许沿本地根保留上游证明并标记 `unansweredChapterLocalRoot: true`，避免 `brief-reviewer-node` 在 Step 2 `规划审核` 因 `native-one-shot-original-submission-unavailable` 被误拦。
- **`isTerminatedExternalChapterAttempt`（`externalInvocationFacts.ts` & `nativeOriginalRequestWitness.ts`）**：
  - 严格限定 CLI 协议（`isCliProtocol(invocation.target.protocol)`），且强制校对 `cliInvocation.version === 1`、`invocation.originalRequestId === originalRequestId`、`externalTargetMatchesSelection(invocation.target, controls)` 及 `invocationKey` / `attempt` 绑定；
  - 保留已发生的 unknown 计费事实，同时允许已终止的外部章节尝试不再误触发 `attempt-unsettled` 死锁。

### 2. P2-2 `currentChapterReview` 规划暂停与中止区分语义
- **按 `episodeId` 承载规划暂停**：`currentChapterReview.ts` 放宽 `brief` / `planEscalate` 阶段对 `chapterId` 的强依赖，允许在尚未生成正式 `chapterId` 前按 `episodeId` 投影可操作的逐项裁决卡或修改规划入口；
- **认可 `unanswered + domain-wait` paused director 根**：当 `closure_pi_chapter_checkpoints` 中 `status === 'paused'` 且 `operation_json.sessionId` 指向合法的 `director` 子代理、`review === null` 时，认可 `unanswered + domain-wait` 暂停根并正确关联至 `parent_session_id`，不再一律折叠为 `workbench.continuation.unavailable`；
- **`cancelled = 1` 明确区分语义**：当父会话在 `closure_pi_authority` 中已置 `cancelled = 1` 或处于 `aborted` 态时，向上层暴露明确的「该会话已中止」语义提示，与损坏/缺失检查点导致的 `currentChapterReviewUnavailable` 严格区分。

### 3. P2-3 `agent:get-session` 进度复水与 `reExtractChapter` 主链等价
- **`agent:get-session` 附带检查点进度**：除既有只读 `currentChapterReview` 外，直接从 `closure_pi_chapter_checkpoints`（只读快照，不打开 native host、不 claim/写盘）附带当前 run 的 `completedNodes`、`currentNodeId`、`status`、`runId`、`revision`，喂给渲染端 `hydrateChainModelProjection`，确保冷重启后 `ChainRunCard` 准确还原已完成节点进度与「继续写章（从第 N 步续跑）」按钮；
- **`reExtractChapter` 主链 E 段等价（`backfillAndReExtractRuntime.ts`）**：
  - 链外单章重提取（`closure:re-extract-chapter` 与 Leader 工具 `sync_chapter_state` 共享单源引擎）必须与 23 步写章主链 E 段等价：接入 **`publishWorldGeneration`**（不再退回旧 per-slice 写盘）、写入终稿 **Lint 账**、执行 **`runArcAuditPostSettle`**，并在完整落账后清除章节持久化 `stale` 标记；
  - 配合写章主链禁止瞬态 `auto-ep-scene-*` 伪场绕阀契约，确保重提取时真实场景时间窗线索完整可回溯。

### 4. `SourceUpdatesWorkspace` 全量阶段扩展（WS-4）
- `runtime/sourceUpdates/sourceUpdateProducer.ts` 的 `SourceUpdateStage` 从早期 3 阶段（`'world' | 'summary' | 'index'`）扩展覆盖完整写后衍生闭环阶段：**`world` / `summary` / `index` / `promise` / `arc` / `mention` / `story-sync` / `atlas` / `world-sim`**；
- 扩展后继续严格遵守既有四条根裁定：① **零第二账本**（只读既有资格层，不另造运行队列）；② **先选后截断**（`selectedEpisodeIds` 优先）；③ **仅 exact current 复用**（`current-reused` 零重算）；④ **确定性阶段零假模型调用**（完成输出仅在真实 sink 成功后发布）。

### 5. W2A PiDurable 1.6.0 单轨收编与 `OwnerFence` 24h 单机租期
- **单轨落库（v18）**：彻底淘汰旧独立 `runs.sqlite` 及 `durableRunStore` / `childBindingStore` / `effectBroker` / `invocation_occurrences`，`CLOSURE_PI_HOST_SCHEMA_VERSION` 升至 **`18`**，新增 6 张 `closure_pi_gateway_*` 表（`invocations` / `claims` / `decisions` / `checkpoints` / `outbox` / `events`，DDL 单源位于 `runtime/piDurable/gatewaySchema.ts`，对账逻辑位于 `gatewayReconcile.ts`，入口门面位于 `runtime/durableGatewayFacade.ts`）。
- **`OwnerFence` 单机 24h 租期 + PID 存活探测（`runtime/piDurable/ownerFence.ts`）**：`DEFAULT_SINGLE_INSTANCE_LEASE_MS = 24 * 60 * 60 * 1000`（24 小时），`hostTurnEngine.ts` 彻底取消脆弱的 60s 后台定时心跳轮询，改为轮次入口按需调用一次 `host.runtime.owner.renewQueued(host.runtime.adapter)`；同时内置 Fail-Closed **OS PID 存活探测**（`parseOwnerPid` 解析 `<prefix>:<pid>:<uuid>` + `isOwnerProcessAlive` 执行 `process.kill(pid, 0)`，仅在 `ESRCH` 确证前任进程已死时立即 `epoch + 1` 接管，防硬崩锁死 24h），并完整保留活体双实例数据库 CAS 冲突拒入（`OwnerRejectedError`）与提交期 epoch 围栏（`FenceViolationError`）。
- **纯只读 100% 旁路与不可逆副作用严格收据**：纯只读工具调用在 `durableBeginInvocation` 100% 旁路网关写库；不可逆写盘与外部计费工具严格落账与资源锁，冷启 `reconcileStaleBlockedUnknownClaims` 永不自动释放非幂等外部/生图计费 `blocked-unknown` 锁（写入 `cold-start-external-blocked-unknown-retained` 审计事件待人工核验解除）。

### 6. `onReport` 错误落盘与僵尸 Host 自动自愈
- **`onReport` 结构化落盘（`runtime/piDurable/factory.ts`）**：`openClosurePiDurableRuntime` 默认将 `harnessOptions.onReport` 接入 `getLogger()`（`storage_failed` / `task_faulted` / `migration_failed` / `host_error` 记 `error`，其余记 `warn`，通过脱敏字段 `errorSummary` / `reportReason` / `kind` 留存根因并透传外部 `onReport`，不再静默吞掉 `Session.fail()` 根错）。
- **僵尸 Host 同步封口与自动剔除（`dialogueHost/hostKernel.ts` / `hostFacadeAndMcp.ts` / `dialogueHostRegistry.ts`）**：通过 `harness.subscribeClose`（同步标记）与 `harness.closed`（异步排空清理）观测意外关闭；自动标记 `closed`、排空并释放挂起的物理 SQLite 句柄、从 `dialogueHostRegistry` 剔除失效条目；仅在确证 `host.close()` 仅因已知 `harness` 根错失败且所有物理资源已关闭后，通过私有 `releaseAfterEviction()` 释放 `documentToolDeliveries` 与 `documentParserRegistration`（独立 `host.close()` 保留既有 fail-closed 语义）；`ensureHost()` / `ensureDocumentParserOwnerForProject()` 返回缓存前同步检查不可用态并合并并发重开，`closeDialogueHostForIdentityMigration` / `sealNativeDialogueForRestore` / `closeDialogueHostsForProject` / `closeAllDialogueHosts` 均 join 活跃 `pendingZombieDrains`（迁移与退出保留失败传播）；外部主动关闭先行时监听严格幂等不重入、不双重关闭。
- **Fail-Closed 守恒**：僵尸回收绝不跳过或自动解除 `closure_pi_admission_latch`；重开后的 Host 仍从磁盘加载 `latched=1`，使只读读取与状态刷新正常恢复，同时继续严格拦截新模型准入。

### 7. 压缩 Staging 持久化（v20）与过期/毒丸压缩队列提交前安全撤回
- **Staging 持久化与同事务消费（`hostSchema.ts` v20 + `compactionStagingStore.ts` + `compaction.ts` + `factory.ts` + `gatewayServices.ts`）**：
  - `CLOSURE_PI_HOST_SCHEMA_VERSION` 升至 **`20`**，新增 `STRICT` 表 `closure_pi_compaction_staging`（PK `(conversation_id, task_id)`），持久化 `reason`、`source_entry_ids_json`、`first_kept`、`source_tail`、`staged_at_ms`、`qualification_json`、`attempt_id`；
  - `beforeCompact` 经 `compaction.stageQueued(...)` 走 `transactionSyncQueued` 落盘并按每会话 `MAX_PER_CONVERSATION = 3` 清理溢出旧行；`admitModelAttemptTx` 与 `settleAttemptTx` 在尝试准入/结算**同一事务**内原子同步 `attempt_id`（避免异步队列忙时触发 `SqliteQueueBusyError`）；`openClosurePiDurableRuntime` 启动按 `staged_at_ms DESC, rowid DESC` 水合回内存；
  - `correlate()` 匹配成功写入 `closure_pi_compaction` 的**同一事务 `tx`** 中同步 `DELETE FROM closure_pi_compaction_staging`（COMMIT 消费、ROLLBACK 自动保留，`afterCommit` 清理内存），**绝不放宽 `correlate()` 任何 fail-closed 校验**（`no-staging` / `origin-staging-missing` / `qualification-drift` / `attempt-unbound` / `summary-mismatch` / `summary-ambiguous` 均维持整批回滚）。
- **提交前毒丸压缩队列安全撤回（`compactionInboxHygiene.ts` + 全量 model-bearing 提交入口）**：
  - 覆盖全部非 display-only（携带 `model`/`edits`/`head` 或 `input`）的提交入口：`dialogueHost/hostTurnEngine.ts`（`executeTurn` 在 `coldLive.run` 中止与 `issueAuthority` 之后、`configure`/`seedHistoryIfMissing`/`omitTrailingUnansweredUserInputs`/`compact`/`conversation.submit` 之前）、`dialogueHost/hostEnhancedAndChapterSupport.ts`（`service.publish` 增强对话/报告发布前）、`dialogueHost/hostDomainAndEnhancedPorts.ts`（`answerNativeManualChapterQuestion` 提交前）、`workbenchHost.ts`（`notifyParent` 与 `sendNativeWorkbenchMessage` 提交前）及 `dialogueHost/hostCorePorts.ts`（`runNativeChild` 增强历史预种提交前），均统一调用 `withdrawStaleQueuedCompactions`；
  - 快路径先读 `InboxDoc`（无待落位 `pi.compaction` 写项时零 SQLite 读开销）；仅对 `mode === 'write' && entry.kind === 'pi.compaction'` 项复用与 `correlate()` 单源共享的 `evaluateCompactionPlacementTx` 做只读判定；
  - 仅当确证该排队压缩项永久无法通过 `correlate()`（如历史库无 staging、或跨轮 `qualification-drift`、或 anchor/source/attempt/hash 失效）时，经上游公开 API `harness.abortSubmission(item.id, context, conversationId)` 将其干净撤回（标 `unanswered/aborted` 并移出 `pi.inbox`），同步写 `closure_pi_boundary` 审计行并清理对应失效 staging，**绝不绕过 `correlate()` 强行落位、绝不撤回普通用户消息或尚未漂移的合法排队压缩项、绝不自动解除 `closure_pi_admission_latch`**。

### 8. 设定摘要脱钩、增强目标终态闭环与在途 `heldTokens` 口径对齐（2026-12-13）
- **后台设定文档摘要彻底脱钩 `closure_pi_enhanced_goals`（`dialogueHost/hostWorkflowSupport.ts` + `db/docSummary.ts`）**：
  - `captureDocSummaryNativeContext` 固定 `enhancedArmed: false`，`routeNativeDocSummary` 始终走轻量直连 `selectedRoleCall`，不再向 `closure_pi_enhanced_goals` 或 `closure_pi_enhanced_summary_inputs` 落持久化增强目标（即使会话启用 `enhancedGeneration` / `safetyRefusalFallback: true`）；
  - `resolveDocSummary` 在无 `nativeRoute.context`（后台重扫如 `reindexAllSettingMd`）时静默短路返回空摘要零 `warn`；真实失败使用静态事件名 `'doc-summary-failed'` 并传入 `{ err: Error }` 供日志脱敏器保留结构化类型与安全堆栈。
- **增强目标取消/终态保存闭环、冷重启孤儿自动收敛与同目标覆写（`enhancedGoalLifecycle.ts` + `nativeEnhancedGoal.ts` + `dialogueHost/hostDomainAndEnhancedPorts.ts`）**：
  - `classifyEnhancedStopReason` / `isEnhancedGoalCancellationCause` 完整将全部 `turn-parent-*`、`turn-conversation-cancelled`、`native-original-request-cancelled`、`native-budget-original-cancelled`、`turn-cancel-generation-mismatch`、`authority-conversation-cancelled`、`enhanced-author-cancel` 与 `AbortError` 归类为 `{ kind: 'cancelled' }`；
  - `host.save` 对终态取消或非恢复的停止暂停态（`isEnhancedGoalStopSaveState`）允许基于 `'history'` 绑定提交终态，防止父 turn 退出后抛 `native-one-shot-original-live-generation-unavailable` 留下永久 `completed=false, stage='normal'` 死行；
  - `resolveNativeEnhancedGoals` 经 `reconcileOrphanEnhancedGoalsInTx` 对 DB 中 `completed=false && stage ∈ {'normal','tagged','validating','tvd'}` 且当前进程无 live controller 的孤儿行自动收敛归档（`stage='cancelled', processingReason='cancelled', archiveReason='orphan-cold-reconciled'`，保留 SQLite 审计行、不删表、不碰 `closure_pi_admission_latch`）且不再向 UI 吐出；同一 `(sessionId, family, targetKey)` 启动新目标时经 `supersedePriorEnhancedGoalsInTx` 将旧未完成/失败态非活体目标归档为 `archiveReason='superseded'`。
- **在途 `heldTokens` 口径对齐 2026-11-08 决策（`nativeOperationUsage.ts` + `gatewayServices.ts`）**：
  - 对齐 `readDynamicRunBudgetAccounting`：`readNativeOperationUsageInTx` 与 `checkRunBudgetDomainTx` 仅对物理在途 `status ∈ ('admitted', 'dispatching')` 且未结算的 attempt 计入 `heldTokens` / `budgetUnits.held`；已结束的 `settled`/`aborted`/`unknown`（含 `cli-observed`）行 `heldTokens = 0`，同时完整保留 `hasUnknown: true` 与 `reservedTokens` 观测事实（绝不伪造零成本）。

### 9. ACP 调度防饿死/按 attempt 持槽、`RunPhase` 阶段事件透传与 HTTP SSE 看门狗（2026-12-13）
- **前台同步 OneShot 显式优先级透传（`piDialoguePorts.ts` + `agentIpc.ts` + `nativeOneShotRouting.ts` + `hostCorePorts.ts` + `acpPriorityContext.ts` + `antigravityAcpPriority.ts`）**：
  - `PiNativeOneShotInput` 支持可选 `priorityHint?: 'P1' | 'P2'`；`agentIpc.ts` (`source: 'agent-generate'`)、`runRoutedHostContextOneShot` 与 `runUnifiedSlotOneShot` 在 `origin.lane === 'dialogue'` 时显式透传 `priorityHint: 'P1'`，后台任务（Deep Inquiry / `lane: 'background'` / 摘要卡）透传 `priorityHint: 'P2'`；
  - `hostCorePorts.ts` (`runNativeOneShot`) 经 `withAcpTurnPriorityHint({ projectPath, requestId, priority })` 同时绑定请求级 Map 与 ALS；`classifyAcpTurnPriority()` 在保留 `P0` 父工具等待死锁逃生最高优先级的前提下优先尊重显式 `P1`，**绝不**仅因 `oneshot:` 前缀或 `closure_pi_session_map.map_kind === 'oneshot'` 将前台同步前置调用降级为 `P2`。
- **单次 attempt 内持槽、重试退避即时放槽（`antigravityAcpAdapter.ts` + `antigravityAcpRetry.ts`）**：
  - `gate.acquireSlot()` / `slot.release()` 严格收窄在 `runAcpTurnWithPolicyRetry` 每次 attempt 执行体内（`try { ... } finally { slotLease?.release(); slotLease = null; }`），并在 `waitForAcpEpochRetry` 退避前同步放槽；确保 `3s/5s/10s/30s/60s/300s` 退避睡眠期间不死握 ACP 并发槽，同时在单次 attempt 命中上游风控错误（429/GOAWAY）时及时更新 AIMD 限流并严格保留 `AbortSignal` 取消语义。
- **`effectiveCap === 1` 时 `P1` 受控 `+1` 防饿死逃生槽（`antigravityAcpScheduler.ts`）**：
  - 当 AIMD 降容或策略使 `effectiveCap === 1` 且 `P2` 后台任务占着唯一槽（`activeP2 > 0`）时，若 `queueP0.length === 0 && activeP1 === 0 && activeEscape < ACP_MAX_ESCAPE_SLOTS`，允许首个 `P1` 交互主对话触发受控 `+1` 逃生槽（`isEscapeSlot = true`），防止后台 Deep Inquiry 长时间锁死前台交互；绝不对 `P2` 放宽，且只要存在活跃或排队的 `P1`/`P0`，`computeP2Cap()` 恒返回 `0`。
- **全周期 `AgentRunPhaseEvent` 契约与脱离 ALS 显式桥接（`shared-contracts/src/contracts/runPhase.ts` + `runPhaseContext.ts` + `nativeExternalTurn.ts` + `antigravityAcpTurn.ts` + `hostToolsAndProjection.ts` + `agentIpc.ts`）**：
  - 共享契约导出 `AgentRunPhaseKind`（`preflight | queued_slot | connecting | waiting_first_token | retrying | tool_running`）、`AgentRunPhaseDetailKey` 与 `AgentRunPhaseEvent`，并合入 `PiNativeTurnEvent`（`{ kind: 'run_phase', phase }`），复用既有 `agent:stream-event` 通道以 `{ type: 'run_phase', data }` 推送（零新增 IPC 通道）；
  - `hostToolsAndProjection.ts` 在 `startProjection` 登记每会话 `registerConversationRuntimeSink`（`stop()` 清理），`NativeExternalTurn` 在构造期捕获调用方 `retryObserver`/`runPhaseObserver` 并在 `nativeExternalTurn.ts` 显式透传 `onRetry` 与 `onRunPhase` 到 `CliTurnCallbacks`，确保经 PiDurable Harness 脱离 ALS 后重试与阶段事件仍准确送达 UI；
  - `antigravityAcpScheduler.ts` 入队等待时上报 `queued_slot`（含 `queuePosition`/`activeHolders`/`slotLimit`），`antigravityAcpTurn.ts` 上报 `connecting`（`acp_handshake`/`acp_seed`）、`waiting_first_token`（`model_wait`）与 `tool_running`（`tool_call` + `toolName`），`antigravityAcpRetry.ts` 与 `hostToolsAndProjection.ts` 重试期上报 `retrying`。
- **HTTP 内置 SSE 首字与分片空闲看门狗（`packages/model-protocols/src/sseIdleWatchdog.ts` + `unifiedSseDriver.ts`）**：
  - 采用零 `setInterval` 的 `setTimeout` + `finally { clearTimeout }` 看门狗：`fetchFn` 首字节默认超时 `120_000ms`，`reader.read()` 分片间空闲默认超时 `90_000ms`（均支持参数覆写）；超时时触发内部 `AbortController` 终止挂起连接并抛出可重试的 `ProtocolTimeoutError`，外部 `AbortSignal` 取消严格保留 `AbortError` 语义不被误判为超时。


