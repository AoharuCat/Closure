# Native research domain runtime

## 1. Scope and trigger

Finite R3 extends the accepted R2 activity lane when createActivity supplies
domainLimits. Omission preserves R2 behavior. Current actor/input/source,
access, owner/cancel and run budget still gate native admission and commit.
One pi-durable.sqlite, conversation-owned background and the existing typed
step executor remain authoritative; no second scheduler, loop or database.
Finite R4 report/material expansion is accepted under its separate qualified
[contract](research-material-report-runtime.md); R5 canon and real App/shipping remain later.

## 2. Signatures

Use packages/shared-contracts/src/contracts/researchDomain.ts and additive
researchActivity.ts DTOs. CreateInput.domainLimits has eight finite positive
caps: maxNodes, maxDepth, maxConcurrentNodes, maxCardsPerNode,
maxResearchFollowups, maxErrorRevisions, maxGapRevisions,maxTotalRevisions.
Existing activity create/send/pause/resume/decide/detail are the driver.
MessageInput.seenArtifactKey is a NUL-free artifact key, not receiptKey;
MessageReceipt.responseArtifactKey identifies the accepted answer.
DecisionInput adds selectedOptionIds, frontierDigest and joinGroups.

lane.getResearchDomainDetail({ projectPath, activityId }) returns issues,
errata, versionRefs, staleConsumers, pinnedInputs, similarQuestions and
sourceReads. lane.pinResearchDomainSource({ projectPath, activityId,
sourceKey, revision, reason }) returns pinned/replayed/rejected.
research-domain:detail and research-domain:pin-source IPC use the existing
ensureResearchActivityLane under ORISON_PI_DIALOGUE=native. UI reads typed
DTOs through the preload adapter; bridge failure remains an explicit error.

## 3. Contracts

Host schema8 adds migration7-to-8 and six domain table families: nodes,
options, issues, errata, version_refs and pinned_inputs. Options and errata
have composite (activity_id, option_id)/(activity_id, erratum_id) keys.
Issue disposition columns belong to issues; no separate dispositions table.
MR1 schema7 and upstream durable_schema are independent version lines.
R2 step family/document v1 and old rows retain their behavior.

A run has one root and immutable acyclic parent edges. Join needs accepted
closed non-ancestor parents and a reason; each multi-parent node counts once.
Frontier kinds are new_question, alternative_premise, complementary_card,
already_covered and gap. Current digest binds exactly one outcome to every
pending option within the same native transaction and current finite caps.
Gaps do not silently become branches; ownership trees are separate from DAGs.

Accepted synthesis/error-review/response/independent-divergence are exact
version inputs. Each issue gets one reasoned revise/rebut/concede/covered/
park/branch disposition. Covered requires current accepted support. Later
reviews have fresh issue IDs; unresolved issues remain visible. Error caps
count accepted review rounds, not fabricated successful revisions.

Immutable bytes/manifest versions append; errata do not rewrite history.
Actual usedVersionRefs determine stale consumers including join dependents;
unrelated consumers stay current and stale does not auto-rerun or write canon.
Pin accepts an existing host-observed r<counter>-<sha8> revision and reason.
sourceReads supplies that vocabulary; newerRevision is recomputed at read.
Questions on one card serialize, preserving ask:<requestId>:v1 answers.
Changed same requestId payload conflicts; accepted answer receipts are stable.
New domain revisions share the run budget and retain unknown usage/claims.

## 4. Validation and errors

Reject invalid finite limits, changed request payload, stale frontier digest,
incomplete/duplicate outcomes, cyclic/invalid joins, exhausted caps, invalid
seen artifact or unobserved pin revision before new physical effects.
Recheck current authority/source/input and ownership at native commit.
Internal degraded revision notes are retained; full public per-item explanation
is PF-MR6-R3-01 at R4 if naturally consumed, otherwise R6/parent final.
Missing usage never becomes proven zero through Pi's finite projection.
The R1 conversation unknown-passport qualification/limits remain applicable
when future consumers enlarge supported recovery paths.

## 5. Good, base and bad cases

Base: domainLimits absent uses the accepted R2 chain. Good: author settles
each current frontier option, joins valid parent conclusions with a reason,
then follows the same card while other eligible activities continue.
Bad: infer source revision from file time, treat a receiptKey as artifactKey,
clear unknown on a successor, or mutate a conclusion and rerun all nodes.

## 6. Checks and assertions

Accepted R3 evidence is domain31/31, combined52+1 env skip, bridge38+3,
piDurable148+1, UI code161/161 and type/scoped lint0. B original7/8 exposed
the synthesis selection defect; owner post-fix B8/8 plus smoke9/9/full31/31
proved closure. A12/12 and C10/10 actual finals remain recorded.
The new parent fixture domainFreshProcess.test.ts really starts and kills
child processes via domainFreshProcessChild.test.ts with ordinary model,
private SQLite and ABI136. Fresh reopen dispatches zero, preserves q1 bytes,
q2 pending, run/card/source/version refs and budget8/120. Explicit resume
answers q2 once and reaches11/165; repeated resume is non-dispatching.
Parent1/1 and combined11/11 passed. Standalone child skip is not this proof.
This finite paused/pending-question qualification is not a generic crash
matrix or a separate fresh-process multi-parent qualification. Root reused
recorded checks without rerunning them; real UI stays at parent closeout.

## 7. Wrong and correct

Wrong: call host.close/open in one process a cold restart, promote a leaf's
red final to green, publish old-version review as current, or enable all
tools just because their modules are installed.
Correct: retain actual leaf and owner results separately, qualify a real new
process through public production paths, bind accepted immutable inputs and
current authority in one native commit, and select optional tools only for
an authorized current consumer. See the R3 root acceptance receipt and
read-only review/m6-r3-accepted-20261005 evidence snapshot.

Current host schema9 includes R4 additive projections; historical R3 schema8
migration and its accepted finite proofs above remain unchanged.


Finite R5 successor acceptance (2026-10-06) supersedes earlier R5-pending wording.
Current host schema10 adds the native author-application projection; MR1 remains
independent schema7. See [research-author-application-runtime.md](research-author-application-runtime.md)
for the qualified public/native contract. Historical R1-R4 schema/evidence remain
unchanged. R6/full M6, normal App, D5/D6 and parent real-App/UI remain pending.
