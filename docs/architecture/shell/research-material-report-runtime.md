# Research material and report runtime

## 1. Scope / Trigger

Finite R4 extends the accepted R1/R2/R3 host to schema9 (8-to-9); MR1 schema7
and upstream durable_schema remain independent. Existing native factory,
authority, executor and pi-durable.sqlite remain the execution authority.
Material/report projections add no scheduler, queue, DB or publication journal.
R5 author effects and R6/D5/D6/real App acceptance remain later.

## 2. Signatures

The host opts into materials:true inside the research gate; registry installs
the public facade. Shared JSON DTOs are researchMaterial.ts/researchReport.ts.
Public materials.queryResearchContext(ResearchContextQueryInput) returns the
typed query result; getResearchMaterialDetail(projectPath,activityId),
buildSourceManifest(activityId,productRefs), assembleContextPacket(input),
callMcpTool(input), readMcpRawEnvelope(projectPath,occurrenceKey),
readCodeModeRunEvidence(projectPath,runKey), searchMaterials(input) and
expandMaterial(input) consume existing qualified ports. Activity lane delegates
query/detail and getResearchReportDetail({projectPath,activityId}). IPC channels
research-material:detail/query-context and research-report:detail are native-gated.

Host schema9 adds consultations/citations/material manifests/packets/tool_raw
and report state/sections/drafts/reviews/adjudications/manifests. Reporting
substates are surveying/drafting/reviewing/adjudicating/publishing/published;
domainLimits absent retains R2 deterministic finalization with zero report turns.
reportLimits.maxFinalReviews is frozen at creation, default3.

## 3. Contracts

Consultations retain requested/retrieved/inspected/failed, actual returnedRanges,
deliveredTextSha256/charCount, truncation/failure and execution/occurrence/source
revision refs. Inspected means bytes delivered, not understood. Citations use
typed claim refs and direct/transitive/inherited/second_hand/consulted-not-cited;
URL mention alone creates no citation edge. Manifest/packet versions append.
Context query binds project/activity/snapshotRevision/view/filter/cursor,
finite maxBytes capped128KiB, truthful truncation/omitted counts across eight
views: graph/nodes/cards/issues/findings/materials/artifacts/context-packet.

Survey inputs exclude the report's own outputs; exact inputRefsDigest allows
reuse and precise stale rebuild. Review binds draft version/hash/inputRevision/
attempt and explicit nonempty critique/issues; missing/old/partial is not clean.
Adjudication maps each issue once to accept/rebut/retain. Substantive changes
need applicable independent review or honest partial at the cap.

Publish freezes {content,manifestRef,reportManifest} in the SAME native R1
acceptance. reportManifest includes coverage/source/claim/late-evidence refs,
exact review/adjudication/input refs, costs knownness, unresolved/not-pursued,
assumptions/counterexamples/nextExperiment, partial/degraded and publishedAtMs.
projectReportManifestFromAcceptedBytes reads accepted bytes and inserts their
canonical manifest projection idempotently, with frozen time; never recompute
publication facts after acceptance. Legal re-drive gap-fills acceptance-before-
projection; existing projection closes phase. No automatic open convergence claim.

## 4. Validation & Error Matrix

- Cross-project/unknown activity or mismatched cursor: same-shape typed refusal.
- Unknown MCP host: typed refusal before I/O. Reuse without result: retrieved,
  no fabricated inspected bytes or SHA of null. Envelope SHA mismatch: refusal.
- Missing/old/degraded review: incomplete reasons, never silently clean.
- Pre-fix accepted report lacks bound manifest: failed binding/conflict recovery,
  no computed substitute; code-level branch is not separately fixture-qualified.
- Completed report resume: unchanged/completed-not-resumable, zero effects.
- Missing usage/unknown claims: retain existing runtime facts and qualifications.

MCP capture covers qualified facade calls, not direct native-extension execution.
LCM search/expand retains delivered receipt/truncation; search adds no cursor.
CodeMode projects run+leaf audits; raw values stay in existing M5 store/load.
Installed capabilities and tools:[] are separate; exposure requires current
actor/access/permissions/phase/budget. Report publication never authorizes canon.

## 5. Good / Base / Bad Cases

Base: materials absent and domainLimits absent preserve existing behavior.
Good: exact-version report is accepted with its full manifest; later legal
re-drive derives the missing SQL row from those same bytes with zero new calls.
Bad: treat references or model agreement as quality, recompute publishedAt after
reopen, turn a partial review into clean, or ingest staged research into canon.

## 6. Tests Required

Retain consultation/citation/query scope and cursor fixtures, real LCM/MCP/
CodeMode consumer fixtures, report exact-review/cap cases and R2 zero-report-
turn guard. Actual initial pass evidence is recorded in the R4 receipt.
New publication parent1/1 launches real former/resumer/reopener ordinary-model
children on private SQLite/ABI136: accepted-before-projection kill, frozen
time before resumer start, unchanged draft, zero new calls, budget9/135,
repeat reopen no report:v2 and unchanged projection bytes. Recovery used
pause/resume; child self-SIGKILL credit only. Affected report suites12/12,
scoped lint0/tsc0 are recorded; root did not repeat passed commands.
Generic corrupt/concurrent/unknown report and other phase crash windows are
not inferred from this fixture. Functional cursor UI and actual App remain
R6/parent gates after D6 and final independent Closure review.

## 7. Wrong vs Correct

Wrong: accept only the body, compute a full manifest later, and treat its SQL
row as immutable publication truth. Wrong: call same-process reopen cold restart.
Correct: freeze body+full manifest in existing accepted bytes, derive projection
from those bytes and qualify actual fresh child recovery precisely. Retain
original red leaf finals separately from owner repairs and preserve unknown facts.


Finite R5 successor acceptance (2026-10-06) supersedes earlier R5-pending wording.
Current host schema10 adds the native author-application projection; MR1 remains
independent schema7. See [research-author-application-runtime.md](research-author-application-runtime.md)
for the qualified public/native contract. Historical R1-R4 schema/evidence remain
unchanged. R6/full M6, normal App, D5/D6 and parent real-App/UI remain pending.
