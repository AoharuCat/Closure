# Native-only cutover

## 1. Scope / trigger

The human cancelled historical release compatibility on 2026-10-07. New projects use Pi Durable/native storage. This overrides historical import/export/old-reader/old-version rollback requirements, not the current native correctness contracts. See the MR3 review/native-only-scope-decision-2026-10-07.md decision.

## 2. Signatures

Keep the existing `openClosurePiDurableRuntime(options)` and native consumer/authority APIs. `migrateLegacyProjectData`, `reverseMigrateNativeToLegacy`, and legacy `SessionRunBudgetFacts` metadata/sidecar compatibility are removal candidates; trace actual call sites before deleting them. No replacement migration API, compatibility issuer, ledger or schema is introduced. A current initializer must open native state directly rather than invoke historical migration.

## 3. Contracts

Normal admission and recovery use current native IDs, frozen original-run bindings, reservations and exact task/domain authority. Missing/corrupt current native facts fail closed before provider I/O; this requirement survives deletion of old readers. Fresh projects must work without legacy session JSONL/meta, mapping files or budget sidecars. Old project files are neither automatically imported nor deleted. Nontext services, external CLI bridges, author/source/domain workflows and original shipped license obligations retain their own responsibilities.

## 4. Validation and error matrix

| Input/state | Required behavior |
| --- | --- |
| Fresh current project | Initialize and use native state, one execution/commit path. |
| Historical release files only | No automatic migration, shadow fallback or rewrite; leave files intact. |
| Invalid current native original binding/budget/hold | Existing typed refusal before provider I/O; do not treat as absent or unlimited. |
| Stop current native run, then intentional new turn | Preserve cancelled old facts; permit valid new native work under the existing run contract. |
| Removed compatibility API | Remove consumers/exports/tests together; no placeholder successful no-op. |

## 5. Good / base / bad cases

Good: a fresh project boots and writes through the native runtime with no historical importer. Base: current native restart reconstructs original identity/holds using supported existing facts. Bad: retaining a second text engine or silently converting old session JSON merely to satisfy superseded compatibility tests.

## 6. Required checks

For each removal slice, inspect the caller/consumer closure; run affected type-check/lint and native tests for changed paths once. Assert fresh-project operation, zero migration/fallback calls, preserved native refusal/cancellation/recovery, and no maintained references to deleted exports. Historical migration roundtrip tests are no longer release gates. Comprehensive real App/design/novel acceptance runs at parent closeout; fixture/build/hash alone is not product acceptance.

## 7. Wrong versus correct

Wrong: use a sidecar or old reader as a prerequisite for accepting the new runtime, or interpret the waiver as permission to clear current native budget facts.

Correct: remove compatibility-only code after proving its callers are closed, and keep current native authority, recovery and physical-effect accounting intact.


## One-off approval boundary

The human further clarified that this incompatibility approval applies **only to this Pi Durable/Misaka architecture upgrade**. Future changes default to backward compatibility. A future exception requires a major architecture change and explicit human approval to waive compatibility; ordinary or small architecture changes remain compatible. Do not generalize this decision into a standing permission to break stored records or APIs.

## Trusted generate context at the actual assembly boundary

Normal chapter-chain assembly in `apps/desktop/agent/src/runtime/workflow.ts` injects the generation callback as `generateImpl(messages, system, tools, abort, { ...opts, lane: 'background', sessionId: childSession.id })`. `createChapterChainNodes` passes this supplied callback through `llmDepsFor` to plain LLM, reader-audit and completeness nodes. The shell still validates the received session/project association; a string supplied by a caller is not authority by itself.

A bare node's `generate(..., opts)` lacking an explicit `sessionId` is not sufficient evidence that the production seam lacks it. Follow the injected callback and capture the options received at the actual seam. Do not invent `RunSnapshot.runId` as a session identity or add a second node-level authority source. Normal generation must still preserve its original run/plan/cancellation/budget context, and unsupported association must refuse before paid fallback. This source wiring observation alone is not an actual App/normal-feature acceptance pass.

## Latest human verification timing

Continue implementation and necessary affected type/lint/functional checks during D5/D6. Independent Closure review is consolidated at parent final after all known bugs are fixed, including parent-closeout App/UI/novel refinements. Earlier current-stage review prerequisites and review-before-App ordering are superseded in timing only. Deferred review is not a pass; final findings still require fixes and targeted confirmation. Preserve all original findings, reds and evidence.

## Current native replay and initial authority contracts

A completed request is a replay admission, not a bypass of current own/parent actor, project, source and cancellation checks. Compare its immutable original assignment and own/parent cancellation-generation witnesses; a valid new turn must not revive an older cancelled answer. Existing bindings/holds/unknown/late facts remain untouched. Missing or unsupported original witnesses precisely refuse; the historical-release waiver does not excuse current-native fact loss.

Initial authority may be seeded only for positively new native conversation IDs through existing native commit/rollback witnesses. Missing authority on an already-existing native conversation stays missing and refuses; no default regrant, new issuer, table or ledger. Selected development regressions qualify their actual actor/birth windows; they do not establish universal concurrent/power-loss conformance, App behavior or host12 acceptance.

## Current native branch and continuation consumers

`forkSession` is asynchronous and requires the exact committed `nativeEntryId` plus the native fork port. It admits the real native fork before creating/linking the business session projection. Business message IDs, content matching and JSON snapshot reconstruction never select or recreate native history. Missing projection/native capability or current source refusal fails explicitly. Current UI/author/model/reasoning/media projections remain projections, and original holds/cancellation/source facts remain in native authority.

Current continuation snapshots retain that exact original native entry reference. Restoring them uses the saved point, not the latest message or compacted text, and preserves complete projections through the selected point. Missing/foreign anchors refuse before native/provider effects. Normal history/fork IPC contracts, preload and handlers are aligned; history forwards only validated cursor/limit alongside the host-resolved session/project. A renderer option cannot override that association.

Ordinary native dialogue no longer seeds model history from mutable business `SessionMessage` arrays. Current pinned/core content uses the existing `renderPinnedContext` priority/size policy in the admitted native instructions. One-shot repair and external CLI passive history have their separate retained roles. Consumer fixture/type receipts qualify selected development paths only; real App/UI, complete current package and parent acceptance remain pending.

Dynamic model-facing tool refresh retains a finite original candidate manifest, current policy/ancestor visibility and native after-tools configuration before successor preparation. It never grants the resident registry union or widens a genuine original empty tool grant. Hook failure alone is insufficient; current physical admission must refuse missing/failed required refresh before provider I/O. This integration is being implemented and has no completed runtime acceptance claim yet.
