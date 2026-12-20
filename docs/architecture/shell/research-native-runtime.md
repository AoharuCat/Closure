# Finite native research bridge — accepted R1

## 1. Scope / Trigger

R1 supplies one real research-card lane through the existing Pi
Harness/Storage/Session and `.closure/runtime/pi-durable.sqlite`.
This covers card binding, local source-read receipts, immutable artifacts,
current acceptance authority, finite budgets and the evidenced cold-recovery
paths. Full research DAG, parallel creative candidates, author application,
UI, web/MCP producers, reconciliation tooling and app/package remain
MR6 R2..R6/D5/D6 obligations. Keep one runtime and commit line.

Shell owns the lane, files, DB and native IDs. Agent/UI consume injected
contracts from `packages/shared-contracts/src/contracts/researchBridge.ts`.
The shared request types also contain host-local callback/AbortSignal seams;
do not serialize those callbacks or infer a renderer IPC contract from them.

## 2. Signatures

```ts
openClosureDialogueHost(options: ClosureDialogueHostOptions): Promise<ClosureDialogueHost>
// options.research?: true; host.research: ResearchLane | undefined
host.ensureResearchLane(): Promise<ResearchLane>
lane.runResearchCard(input: ResearchCardRunInput): Promise<ResearchCardRunResult>
lane.readResearchSource(request: ResearchSourceReadRequest): Promise<ResearchSourceReadResult>
lane.stageResearchArtifact(input: { content: string }): Promise<ResearchArtifactStagingRef>
lane.acceptResearchArtifact(input: { manifest: ResearchArtifactManifest }): Promise<ResearchArtifactAcceptance>
```

Run creation takes a researchRunId, optional nodeId, complete
ResearchBudgetSpec and ResearchBudgetLineage. Executor version is `'1'`;
the native task is `closure.researchCardRun`, conversation-owned background.
Host schema6 adds `closure_research_runs`/`closure_research_card_runs` and
indexes. MR1 schema7 and upstream durable_schema retain independent versions.

## 3. Contracts

- `research: true` explicitly installs this lane. Absent configuration
  retains default host behavior. Installing research does not install LCM,
  CodeMode or tools; explicit `tools: []` exposes none.
- Host issues the complete ResearchCardBinding: business run/card/version/
  command, cardRunId, native conversation/task/submission, domain and native
  admitted input revisions, attempt, ownerEpoch, cancelGeneration and lineage.
  Same command and complete payload reuse the identity; changed payload
  requires a new command/revision. A completed native turn is not acceptance.
- A local read uses current path/access checks and actual bytes. Receipts
  record raw/decoded hashes, lengths, range, truncation and host revision.
  Card source revision keys are `source:<sourceKey>`. A pinned old snapshot
  discloses newerRevision and still requires current access.
- Stage/flush/hash immutable bytes first. Acceptance verifies the complete
  manifest and CURRENT run/card/authority/input/owner/cancel/source/budget
  facts in Storage's beforeCommit hook. Receipt, domain state and a permitted
  successor commit together; ACK follows COMMIT. Staged files and DB are not
  claimed to form a filesystem-wide atomic transaction.
- Session doc families `closure.researchRun`, `closure.researchCard`,
  `closure.researchReceipt`, `closure.researchSourceSnapshot` have version1.
  Receipt/source versions are immutable. acceptedArtifactKeys is a bounded
  recent projection; enumerate full receipts through their document family.
- All budget fields are required: maxRoundsPerCard,
  maxModelAttemptsPerCard, maxTotalTokens, wallTimeMs,
  maxConcurrentCardTasks. The run freezes observations and lineage. Attempts,
  rounds, tokens, elapsed time and unknown billing never deny/abort generation;
  admission still counts each actual attempt. Follow-ups preserve lineage.
  maxConcurrentCardTasks remains a resource-scheduling limit.
- Missing/partial usage preserves host knownness via the
  `closure.usage-unknown` diagnostic, attempt NULL usage and research budget
  facts. Finite Pi numeric projection can coexist with unknown truth.
  Unknown/aborted never proves zero remote fee; keep claims and late facts.
- Fresh and cold research terminals reconstruct the same complete original-run
  accounting domain from native physical attempts. One readonly snapshot binds
  exact project/card commands, admission windows, actor, generation task,
  submission/input and immutable binding hashes plus frozen model identity.
  Reused conversations, predecessor/successor commands and foreign work are not
  membership. Missing/corrupt source proof refuses rather than inventing zero.
  Each attempt is counted once; whole-run projections merge by monotonic max/OR,
  never by adding a previously cumulative mirror or maxing disjoint card deltas.
  Committed assistant IDs supply the round lower bound. Finite observed usage
  on unknown/aborted attempts remains a lower bound in the existing numeric
  field with `hasUnknownUsage:true`, not a settlement. Missing usage is distinct
  from genuinely reported zero. Historical unknownness stays sticky; trusted
  late native facts may increase the projection but this reader never changes
  attempt status, reservation or settlement. Cold done/unanswered recovery
  writes these facts before its research terminal commit; read projections also
  consult native facts without opening another model request or minting a grant.
- Automatic research summaries have a separate accounting origin, never a
  generation preparation witness. In the existing fenced creation commit, a
  file-must-exist/query-only WAL connection reads the exact prior committed
  task/live/input frame; the primary frame must prove one new compaction and
  its exact stock generation prepare-to-request (background) or waiting
  (blocking) transition. A bounded v1 `research-summary-accounting-origin`
  boundary observation is appended atomically with creation. Repeated equal
  capture is idempotent; duplicate/conflicting/corrupt candidates refuse.
  No ID watermark, latest generation/card, model name or nearby timestamp
  supplies creator identity. The readonly snapshot ends before primary COMMIT
  and its connection closes on every factory exit. The common physical
  mark-dispatching transaction rechecks original input/binding/source,
  actor/project/model/ordinal/coverage/anchors, then
  persists only `outcome.nativeResearchSummaryOrigin` for that exact attempt;
  HTTP and external CLI use this same accounting point. Cold reads verify the
  immutable original domain and successful placement where present; today's
  cancel epoch/card state cannot erase historical fees. Existing blocking
  summaries may use an exact persisted owner-generation origin, but missing
  old creator facts are never backfilled. Neither observation nor physical
  accounting fact grants execution, modifies settlement/holds, or authorizes
  replay. CLI transport interruption is a separate enforced runtime duty;
  truthful cold accounting does not by itself qualify immediate cancellation.
- A cold registered host refuses the same native task's persisted
  `dispatching` residue before I/O. The evidenced post-settle/pre-checkpoint
  `unknown` residue is also refused when the new process's unknown mirror
  is empty, including native retry rounds. Quarantine preserves original
  IDs/raw rows and places the research run in waiting-reconciliation.
- `GatewayServicesOptions['onAttemptSettled']` is the optional host diagnostic
  seam after settlement COMMIT and before returning facts to native. Its
  exported option type supplies the exact attemptId/status callback shape.
  Production leaves it undefined. The fixture kills a real process here;
  it never changes status by manual SQL.

The mirror passport is conversation-scoped and preserves stock in-process
retry. The owner documents a theoretical cross-instance under-block if a
new instance first populates that passport with a different unknown attempt
before driving an older task residue. This construction is not a qualified
R1 product path. Do not infer arbitrary concurrent/reconciliation coverage;
MR6/MR3 retain it for AC07 and the next consumer's supported-path qualification.

## 4. Validation & Error Matrix

| Condition | Observed contract |
| --- | --- |
| Research option absent | ensureResearchLane rejects; no implied product enablement |
| Same command, changed payload | Payload conflict; use a new command/revision |
| Stale source or unsupported revision namespace | `research-source-stale` / `research-source-revision-domain-unsupported`; zero new dispatch |
| Wrong actor/binding, cancel drift or stale acceptance | Typed rejection; zero domain write/successor |
| Same artifact/version, same complete manifest | Original accepted receipt replayed |
| Same artifact/version, changed manifest | `conflict` with recordedManifestSha256 |
| Staged bytes absent or hash mismatch | `research-blob-missing` / `research-blob-hash-mismatch` |
| Attempt/round/token/elapsed observation exceeded | Continue valid generation; preserve actual counters |
| Concurrent-card capacity exhausted | Existing resource-scheduling refusal |
| Missing/partial billing facts | Preserve unknown, continue distinct hot/cold requests |
| Unresolved operation/source/lifecycle | `research-operation-unresolved`; retain quarantine and no-replay rules |
| Cold same-task dispatching residue | `crash-dispatch-refused`; denied audit, zero physical call |
| Evidenced cold same-task unknown residue | `unknown-replay-refused`; original attempt retained, zero physical call |
| Crash signature quarantined | Card quarantined, run waiting-reconciliation; replay does not become a fresh answer |
| Repeat public call to waiting-reconciliation run | `research-run-not-active`; empty preAdmission placeholder, original durable binding retained |

## 5. Good / Base / Bad Cases

- Good: registered model completes a card; host stages bytes and accepts its
  exact manifest/qualification in one native commit. Cold completed replay
  returns the original identity with no new physical call.
- Base: a permitted new command has a new task/card-run identity and one
  actual call; unrelated work is not blocked by a blanket conversation query.
- Bad: the process dies after unknown settlement and before native
  checkpoint. A new registered host must refuse re-dispatch before I/O,
  retain the original attempt and expose truthful quarantine/waiting.

## 6. Tests Required / Accepted Evidence

The recorded six GLM5.3 leaves all ended. Reuse original source5/5,
recovery4/4, acceptance12/12, owner4/4; registered dispatching recovery4/4
and usage truth6/6. The final unknown-window leaf adds3/3 actual fresh-process
cases, including zero-call recovery/repeated recovery and settled/new-command
controls. Parent fixtures launch the three environment-gated child runners;
their full-suite skips are not counted as passed scenarios.

Latest integrated researchBridge38 pass +3 environment skips; affected
piDurable148 pass +1 environment skip; live/private typechecks and real
scoped ESLint exit0. Private runner is Electron37.10.3/embeddedNode22.21.1
ABI136 with retained native/source/dependency evidence. Root did not rerun
passed checks. Later mutations or new environments require only justified
affected checks. Full original MR6 nineAC/31T-E-H/U30 and human quality
remain product obligations, not results of this finite bridge.

## 7. Wrong vs Correct

Wrong: accept a model's prose, treat missing usage as known zero, or reopen
an unknown dispatched task as a new execution after finding an empty memory
mirror. Same-key retries must not mint replacement effects.

Correct: use the persisted identity, host source/qualification/budget facts
and same-commit acceptance receipt. At cold admission inspect exact task
residue before I/O; retain unknown facts and expose reconciliation waiting.
Keep artifact acceptance distinct from author approval/canon writes.

## Additive finite R2 activity consumer

Host schema7 now includes the four activity tables in migration6-to-7.
R1 table/family contracts and MR1 schema7 remain independent. The actual
R2 activity, controlled messages and quarantine-budget convergence are in
[research-activity-runtime.md](research-activity-runtime.md). Full DAG,
source expansion, author application and real App/package remain later.


## Accepted finite R3 successor

Current host schema9 extends historical R1/R2 and accepted R3 migration7-to-8
with finite R4 migration8-to-9. MR1 remains independent schema7.
See [research-domain-runtime.md](research-domain-runtime.md) for the
accepted DAG/frontier/versions/followup/stale and actual new-process proof.
Finite R4 is in [research-material-report-runtime.md](research-material-report-runtime.md).
R5 author application, R6 full product, D5/D6 and parent real App UI remain pending.


Finite R5 successor acceptance (2026-10-06) supersedes earlier R5-pending wording.
Current host schema10 adds the native author-application projection; MR1 remains
independent schema7. See [research-author-application-runtime.md](research-author-application-runtime.md)
for the qualified public/native contract. Historical R1-R4 schema/evidence remain
unchanged. R6/full M6, normal App, D5/D6 and parent real-App/UI remain pending.
## Durable automatic summary accounting (2026-10-17)

Main-only optional `accountingCoverage` v1 binds an aggregate observation to the
exact project/run/start/window and at most4096 independently proven physical
attempt IDs/immutable identities. A newer complete view may clear a transient
unknown observation only when it contains every old ID with the same identity
and each current row is known settled. Counts or token dominance alone cannot
prove coverage. This changes no native row, usage, reservation or settlement.
Old missing/corrupt/gapped coverage with unknown history stays incomplete; a
projection must not install a new complete stamp and clear it on a second read.
Only the original zero observation can bootstrap complete coverage. The document
commit compares the exact previously read coverage plus aggregates; a newer
concurrent observation is preserved conservatively. Fresh/cold financial mirrors
seed from this exact projection, preserving unknown HTTP/CLI telemetry and full
historical holds. Financial coverage is not admission authority.

Research cold budget projection consumes actual physical generation rows and
separately proven stock summary rows. A summary's accounting-only creator is
captured in the same fenced creation transaction by comparing the exact prior
WAL image with its current native generation/live transition. A short read-only,
file-must-exist prior snapshot closes before the writer COMMIT. Bounded exact
card/command/source/input/actor/model/original-budget facts are captured again
before summary I/O, for both HTTP and CLI. They do not mint a generation witness,
execution permission or settlement. Missing/conflicting historical capture is
refused rather than guessed from a conversation's latest task.

Cold/read/repeat paths reconstruct the exact card/run/window before projecting
terminal state, preserve independent attempts and known token lower bounds, and
retain unknown/aborted partial usage and the complete original reservation. They
do not require today's cancellation epoch/card version to equal an immutable
historical billing fact. Disjoint card domains are summed before monotonic
whole-window projections merge by max/OR. A later placed summary winner may prove
an earlier failed ordinal's billing membership; it cannot prove that ordinal's
successful completion. Any telemetry-only continuation exception must separately
prove each unknown CLI row's own provider completion and accepted output/placement.

Hot admission and cold continuation retain current run lifecycle and exact
physical source/identity checks in the native SQL transaction. Financial document
coverage, aggregate discrepancies, missing fees and historical threshold excess
cannot veto generation. A settled HTTP response with unavailable billing is not
an unresolved operation. Unknown CLI effects still require their own accepted
completion/placement proof; a neighbor cannot prove the original operation.
Summary creator/dispatch/historical capture likewise uses exact card/run/task,
original input, model, actor, qualification and coverage. Stored ceiling values
and legacy hold hashes remain observations; absent/drifting fee holds cannot
invalidate that independent source proof. New summary facts do not mint a hold
hash as execution authority. Immutable binding/source hashes remain unchanged.
This does not settle fees, mint authority or replay unknown work.

Background provider completion precedes placement. The CLI outer owner waits for
its exact admitted native summaries to reach placement or a real failure/cancel
terminal before returning a completed card; no timer, whole-conversation idle,
new request or guessed latest task substitutes for that commit boundary.

## Budget strategy replacement (2026-11-08)

The authorized collaboration-failure repair supersedes the historical hard
budget statements above: internal generation amounts/time and fee uncertainty
are observational. No ceiling increase, fake known zero or new enforcement
configuration implements this policy. Source/actor/fence/permissions, actual
provider limits, user cancellation, quarantined operations and exact-task replay
protection remain independent. Automated checks are owned by the task's main
session; this specification update is not new runtime acceptance evidence.
