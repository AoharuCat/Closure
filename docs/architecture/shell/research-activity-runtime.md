# Native research activities — accepted finite R2

## 1. Scope / Trigger

R2 adds the minimal activity chain and a Workbench consumer to the accepted
R1 lane.
It covers native execution, durable activity/control/message state and the
evidenced recovery windows. Real App UI acceptance, full Misaka domain,
author canon application and shipping remain later obligations.

## 2. Signatures

DTO single source: `packages/shared-contracts/src/contracts/researchActivity.ts`.
Use its `ResearchActivityCreateInput/Result`, `ResearchActivityRecord`,
`ResearchActivityMessageInput/Result`, `ResearchActivityConversationView`,
control-result unions and `ResearchActivityRecoverySummary`.
Do not guess IPC fields from a host-local callback.

```ts
// Existing native executor and document family, both version1:
// closure.researchActivityStep; closure.researchActivity
lane.pauseResearchActivity({ projectPath, activityId })
researchLane.convergeWaitingRunDoc(researchRunId): Promise<void>
```

Host schema7 adds `closure_research_activities`,
`closure_research_activity_cards`, `closure_research_activity_steps` and
`closure_research_activity_messages`. This is the host6-to-7 migration;
MR1's separate schema7 and upstream durable_schema do not change.

## 3. Contracts

- One project host, native scheduler and `.orison/runtime/pi-durable.sqlite`.
  The research option assembles the activity lane. No second loop, DB or
  pending-command queue. LCM/CodeMode/tools remain explicitly selected.
- Activity ID and full canonical payload are idempotent together; changed
  payload conflicts. Per-step identity is `activityId:phase:stepIndex` on the
  stable coordinator conversation. Native idle is not artifact acceptance.
- Phase and status are separate. Paused retains phase; awaiting-author and
  waiting-reconciliation halt further chain advancement. Only accepted
  exact-version artifacts feed synthesis, reviews, decisions and reports.
- Messages have question/requirement/premise scopes and durable receipts.
  Key is `activityId + '\0' + requestId`; pending, delivered and responded
  are distinct. A busy-card question waits for a safe step and then uses a
  new command on the same stable card. Requirements increment card inputs;
  premises increment activity inputs. Prior accepted output is retained.
- Pause blocks new dispatch and reports actual draining card runs. Stop
  cancels current bound work and compiles deterministic partial output
  without a model call. Neither scope cancels unrelated foreground work.
- Waiting recovery requires the reviewed digest to match both the anchored
  value and recomputed substantive state. Display timestamps are excluded.
  Explicit digest succession is new work, not unknown-task replay.
- Activity/read models are bounded projections. Preserve their native
  records, immutable artifacts and author-history references; the word
  projection is not permission to erase unreconstructible research history.
- SQL quarantine may commit before run-document state. Recover through the
  existing native re-drive/step guard: inspect durable run/card states,
  converge the run document, then anchor activity waiting/digest. Do not
  require a lost in-memory firstQuarantine return value to repair the doc.
- Budget repair uses this run's durable card-conversation bindings and
  attempt window, ending at the first persisted quarantine observation.
  Denied attempts are excluded; successor attempts after that window are
  excluded. Merge admitted/tokens with max and unknown with OR; do not add
  again on reopen or clear claims. Missing usage never proves remote zero.
- Missing/partial HTTP or CLI billing telemetry preserves `hasUnknownUsage`,
  known token lower bounds and historical holds without halting the activity.
  Internal attempt/round/token/elapsed thresholds and financial coverage are
  observational. They never turn running/paused/awaiting-author into waiting.
  Source/actor/lifecycle and physical-operation uncertainty are separate: real
  quarantined cards, unknown dispatch outcomes and unplaced CLI summaries still
  require exact completion/placement or explicit recovery. The activity reads
  those native facts, never classifies arbitrary error strings as quarantine.
  A later winner cannot prove an earlier unresolved operation. Cancelled/stopped
  work and exact-task no-replay retain their original boundaries; cold sweep
  preserves paused/awaiting-author when the only unknown fact is billing.
- The optional host `onResearchQuarantineTransitioned` diagnostic hook fires
  after SQL transition and before document convergence. Product assembly
  leaves it undefined; it is not a renderer capability or new scheduler.

## 4. Validation & Error Matrix

| Condition | Behavior |
| --- | --- |
| Same activity/message key, changed payload | Typed conflict, no duplicate execution |
| Cross-project/path/recipient mismatch | Existing ingress qualification rejects |
| Busy card question | Durable pending receipt; serial later command |
| Activity-level premise supplied with card scope | Typed rejection |
| Pause with running cards | New dispatch blocked; actual draining IDs retained |
| Missing/mismatched recovery digest | Typed recovery digest mismatch |
| Substantive state changed after summary | Typed recovery digest stale |
| Cold exact-task unsettled dispatch residue | Pre-I/O refusal; original attempt preserved |
| SQL quarantine committed, document commit interrupted | Legal re-drive converges budget/status and waits; zero original physical replay |
| Repeat repaired reopen | Same cumulative budget and unknown truth, no double count |
| Corrupt/missing persisted quarantine time | Do not invent an unbounded window; expanded failure qualification remains pending |

## 5. Good / Base / Bad Cases

- Good: activity finishes its real minimal plan/cards/synthesis/exact review
  chain, then waits for author decision. Sister questions have real receipts.
- Base: research and independent foreground work coexist; opening or leaving
  a view does not implicitly approve canon or stop the activity.
- Bad: a registered host dies between quarantine SQL and document commit.
  A new process must not rerun the old physical request or keep a false
  known-zero budget. Recover the persisted facts before digest succession.

## 6. Tests Required / Accepted Evidence

Three independent GLM5.3 leaves completed with actual finals read. Reuse
activity/isolation16/16, latest real fresh-process recovery5/5, affected
researchBridge38 pass+3 environment child skips, real scoped ESLint0 and
shell typecheck0. Parent fixtures actually launch the child runners;
standalone child skips are not passed scenarios. UI unit169/169 and
guards33/33 are code evidence, not real App acceptance.

The quarantine seam crash is real. Cold recovery waits at 2 admitted/15
finite token projection/unknowntrue with zero physical redispatch. Digest
successor reaches cumulative6/75/unknowntrue = physical2+4. A fourth
read-only process reads the same projection twice without dispatch; the
original attempt remains dispatching with NULL usage/settlement. Runner:
Electron37.10.3 embeddedNode22.21.1 ABI136, private test DB, injected gateway.
Root did not rerun passed checks. Other faults/whole repository are not
claimed green. Real UI is deferred to parent closeout after cleanup and
independent review; original R3..R6/9AC/31T-E-H/U30 remain required.

## 7. Wrong vs Correct

Wrong: commit SQL quarantine, lose the process, then skip budget repair
because the next call did not itself perform the first status transition.
Wrong: count a locally denied replay as a physical call or clear unknown
when a later successor has finite usage.

Correct: use durable run/card evidence to converge the same document on
legal re-drive before digest anchoring, preserve original identities and
claims, and exclude later-run attempts from the repaired run's window.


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
