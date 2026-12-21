/**
 * `@closure/shared-contracts/agent-tools`
 *
 * Heavy agent/LLM tool schemas, prompt/brief/cognition/auditing/orchestration
 * runtime exports kept out of the renderer-safe default barrel.
 *
 * Forbidden for import from `apps/desktop/client/ui/src/**` (Rule 9 in check-architecture.mjs).
 */

export * from './contracts/pre-write-valve';
export * from './contracts/pre-write-valve-checks';
export * from './contracts/character-design-schools';
export * from './contracts/character-pipeline-radar';
export * from './contracts/cognition';
export * from './naming/nameAudit';
export * from './naming/nameGenerator';
export * from './contracts/chapter-brief';
export * from './contracts/style-stats';
export * from './contracts/pipeline-stage';
export * from './contracts/revision-intent';
export * from './contracts/retrieval-eval';
export * from './contracts/ripple-impact';
export * from './contracts/setting-assembly';
export * from './contracts/setting-coverage';
export * from './contracts/narrative-state';
export * from './contracts/ripple-source-impact';
export * from './contracts/as-of-invariants';
export * from './contracts/toolArgumentCoercion';
export * from './contracts/agent-contract';
export * from './contracts/toolGateway';
export * from './contracts/canon-evidence';
export * from './contracts/cast-declaration';
export * from './contracts/novel-orchestration';
export * from './contracts/story-memory';
export * from './contracts/memory-tags';
export * from './contracts/read-evidence';
export * from './contracts/epistemic-gating';
export * from './contracts/epistemic-partition';
