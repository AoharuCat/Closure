# LCM runtime — accepted M4 integration contract

## 1. Scope / Trigger

The optional Tier-2 layer in `main/runtime/lcm/` derives context indexes from
native entries and committed `closure_pi_compaction` provenance. M4 acceptance
is recorded in `../../research/archive/2026-10/10-02-mr-lcm-context-dag/legacy/review/main-m4-stage-acceptance-2026-10-05.md`.
App consumers, historical-fork acceptance and shipped notices remain later work.

## 2. Signatures

```ts
openClosureLcmLayer(options: ClosureLcmLayerOptions): ClosureLcmLayer
// Integration: openClosurePiDurableRuntime({ ..., lcm: { projectPath, budgets? } })
recordPlacements(tx: BetterSqliteTransactionContext, nowMs: number): LcmPlacementRecording
observeCompact(input: LcmObserveCompactInput): void
sync(): Promise<LcmSyncResult>
expand(root: LcmEntryRef, override?: Partial<LcmExpandOptions>): Promise<LcmExpandResult>
assembleView(conversationId: string, override?: Partial<LcmAssembleOptions>): Promise<LcmAssembleResult>
search(query: string, opts?: { limit?: number; scopes?: readonly LcmRetrievalScope[] }): Promise<LcmUnifiedSearchResult>
```

Use the actual exports in `main/runtime/lcm/index.ts`. The layer also exposes
usage calibration, legacy import, revocation, maintenance and close ports.
`closure_lcm_schema` v1 is independent of host schema5 and MR1 schema7.

## 3. Contracts

- The storage `extraSchema(tx, nowMs)` callback applies LCM schema inside the
  host bootstrap transaction. Factory construction does not call a redundant
  standalone `bootstrap()` transaction.
- `beforeCommit` calls native `compaction.correlate` first, then LCM
  `recordPlacements` on that same transaction. Derive only committed native
  provenance; do not add another summary generator, raw store or recovery queue.
- `LcmIndexGapError` propagates out of placement, rejecting the whole batch.
  Native critical-save handling latches the runtime. Rollback preserves raw
  entries; afterCommit lifecycle markers do not simulate another durable ACK.
- `attempt_id` and source identities come from accepted native provenance.
  LCM `task_id` is optional observation enrichment, matched by conversation and
  anchor; it is not an independent producer/permission/receipt authority.
- Equal text does not merge source identities. Summaries retain explicit
  fact/inference/hypothesis/fiction/author-decision status and never promote it.
- Content-addressed oversized part references (`closure_lcm_blob_refs`) are
  idempotent across both `blob_id` primary key and `(conversation_id, entry_id,
  message_index, part_index)` (`INSERT OR IGNORE`, counting only newly inserted
  rows). Repeated identical `>= 16 KiB` parts within the same conversation or
  across conversations must not trigger `UNIQUE constraint failed` inside
  `recordPlacements` (`beforeCommit`) or `maintenance.rebuild()`; distinct source
  entry identities remain preserved in `part_coverage_json` and DAG edges.
- Expand clamps request limits to host caps: depth, items, tokens, bytes and
  time. Depth zero means no expansion. Missing sources fail closed; cycles are
  bounded. Required reasoning/tool pairing and pinned content survive view edits.
- Standalone sync/reopen are idempotent. Revocation suppresses summary text and
  purges affected retrieval projections. Native raw history remains authoritative.
- P1 convergence #1 revocation closure (`revocation.ts` / `assemble.ts` / `retrieval.ts` / `expand.ts`):
  `summarySuppressionState(tx, conversationId, summaryEntryId, projectPath)` requires `projectPath`
  (closing `scope = 'project'` suppression/purge and checking `selectAnyPartRevocationForEntry` on both
  the summary entry itself and DAG source ancestors to suppress summaries); `assembleLcmView` closes
  `scope = 'part'` revocation in `view.tail` per `(messageIndex, partIndex)` via
  `filterRevokedPartsFromMessages` (including downstream `toolCall`/`toolResult` pairing closure);
  `searchLcmArchive` routes `source_kind === 'summary'` items through `summarySuppressionState` and
  passes `messageIndex` / `partIndex` for `entry-part` items (and checks `project`/`conversation`
  revocation for `entry_id === null`); `purgeRevokedRetrievalItems` and `expandLcmSummary` forward
  `projectPath` / `messageIndex` / `partIndex` (part-level revocation in `expandLcmSummary` clears
  `digest`, omits `textExcerpt`, sets `revoked: true`, and leaves sibling parts intact).
- Adopted lossless-claw 1.1.1 subset is pinned at
  `ed5b088eabd52afdeea09e95959fa2485c1f92d2`; nine candidate files match the earlier
  read commit. Near-verbatim prompt text retains the MIT attribution obligation.

## 4. Validation / Error Matrix

| Condition | Behavior |
| --- | --- |
| No `lcm` option | No LCM tables/layer; native compaction retains its behavior |
| Placement source disappears inside transaction | Typed gap error; whole batch rollback and raw retained |
| Summary producer fails/retries | Keep physical attempts/usage; derive only actual committed successful provenance |
| Reopen or sync already-derived provenance | No duplicate nodes/edges |
| Missing source during expansion | `LcmExpandSourceMissingError`, not a silently shortened result |
| View cannot retain required baseline within cap | `LcmViewOverflowError` with the required baseline |
| Revoked source | Suppressed body and retrieval content; no text leakage |

## 5. Good / Base / Bad Cases

- Good: real `conv.compact()` commits provenance and derived nodes together;
  consumer reads `runtime.lcm` without a follow-up `sync()`.
- Base: omit the optional layer and retain recorded native behavior.
- Bad: treat LCM's observed task label or summary prose as an approval or a
  stronger source identity than native provenance.

## 6. Required Evidence

Recorded workspace and private complete-program evidence: 41 tests in four
files, including five actual factory-seam cases; private whole-program tsc and
scoped lint exit0. The merge-time DELETE negative proves whole-batch rollback.
All three independent GLM5.3 fixture leaves returned. Reuse these results unless
new changes invalidate them. Cross-project/fork consumers, actual app quality,
migration and shipped notices retain their documented later obligations.

## 7. Wrong / Correct

```ts
// Wrong: commit native placement, then start a separate LCM persistence step.
await nativeCommit();
await lcm.sync();

// Correct: existing factory beforeCommit ordering on the same transaction.
compaction.correlate(tx, nowMs);
lcm?.recordPlacements(tx, nowMs);
```

