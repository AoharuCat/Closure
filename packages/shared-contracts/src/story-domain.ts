/**
 * `@closure/shared-contracts/story-domain`
 *
 * Pure creative-writing domain models, schemas, and deterministic narrative
 * algorithms (narrative time, scene graphs, world state, arcs/promises/cognition,
 * character/setting cards, chapter ordering/splitting/chunking, stylometry,
 * revision guards, and rating-track adjudication).
 *
 * Boundary invariants:
 * - Zero Node.js built-ins (`node:*`) — safe in main, agent, local-bff, and renderer.
 * - Excludes IPC transport, CLI bridges, Electron/shell plumbing, and raw filesystem writes.
 */

// ── Core narrative enums, domain vocabulary, and creative fields ──
export * from './contracts/narrative-enums';
export * from './contracts/narrative-domain';
export * from './contracts/narrative-state';
export * from './contracts/creativeFields/fieldMetadata';
export * from './contracts/creativeFields/plotRulerPresetsSpecAndResolver';
export * from './contracts/creativeFields/creativeBriefAndWorld';
export * from './contracts/creativeFields/outlineV2SchemaAndHelpers';
export * from './contracts/creativeFields/episodeActions';
export * from './contracts/creativeFields/outlineAndEpisodeActions';
export * from './contracts/creativeFields/promiseRegistry';
export * from './contracts/creativeFields/promiseActions';
export * from './contracts/creativeFields/curvesAndInfoRelease';
export * from './contracts/creativeFields/assetCardDomainFields';
export * from './contracts/creativeFields/assetCardWorldFields';
export * from './contracts/creativeFields/assetCardUnionSchema';
export * from './contracts/creativeFields/assetCardLockGuard';
export * from './contracts/creativeFields/assetCardActions';
export * from './contracts/creativeFields/characterTierCompleteness';
export * from './contracts/creativeFields/relationshipGraph';
export * from './contracts/creativeFields/sceneGraph';
export * from './contracts/literaryTime';
export * from './contracts/narrativeAccessors';
export * from './contracts/promiseUnified';
export * from './contracts/curveResolver';
export * from './contracts/character-design-schools';
export * from './contracts/character-pipeline-radar';
export * from './contracts/craft-type-vocab';
export * from './contracts/genre-taxonomy';
export * from './contracts/genre-bundles';
export * from './contracts/effective-rating-track';
export * from './contracts/pattern-seeds';

// ── Narrative time & scene-plan queries ──
export * from './contracts/narrative-time';
export {
  scenePlanTimeQuerySchema,
  parseScenePlanTimeQuery,
} from './contracts/narrative-time/scene-plan-query-contract';
export type {
  ScenePlanTimeQuery,
  ScenePlanTimeQuestion,
  ScenePlanTimeEndpoint,
} from './contracts/narrative-time/scene-plan-query-contract';
export {
  queryScenePlanTime,
  serializeScenePlanTimeQueryOutput,
} from './contracts/narrative-time/scene-plan-query';
export type {
  ScenePlanTimeAnswer,
  ScenePlanTimeQueryResult,
  EffectiveAuthorTimeEndpoint,
  EffectiveAuthorPlanTiming,
} from './contracts/narrative-time/scene-plan-query';
export { authorCalendarReceiptOutput } from './contracts/narrative-time/scene-plan-receipt-output';

// ── Scene graph, world state, ripple impact & spatial invariants ──
export * from './contracts/scene-graph-analytics';
export * from './contracts/scene-graph-structure';
export * from './contracts/world-state';
export * from './contracts/world-state-reduce';
export * from './contracts/ripple-impact';
// `ripple-source-impact` depends on `workflow-sync` (`node:crypto`) at runtime;
// expose its DTO types erased at runtime to keep `./story-domain` 100% Node-free.
export type * from './contracts/ripple-source-impact';
export * from './contracts/spatial-world-issue';
export * from './contracts/as-of-invariants';
export * from './contracts/storytime-drift';

// ── Arcs, pacing, emotion, foreshadowing, promises & cognition ──
export * from './contracts/arc-registry';
export * from './contracts/arc-coverage';
export * from './contracts/pacing-breath';
export * from './contracts/emotion-verify';
export * from './contracts/foreshadow-migration';
export * from './contracts/promise-projection';
export * from './contracts/cognition';
export * from './contracts/story-memory';
export * from './contracts/story-decision';

// ── Asset cards, character graph & setting compilation ──
export * from './contracts/card-schema';
export * from './contracts/card-stage-resolver';
export * from './contracts/card-temporal-state';
export * from './contracts/character-graph';
export * from './contracts/setting-prefix';
export * from './contracts/setting-assembly';
export * from './contracts/setting-coverage';

// ── Chapter domain: ordering, frontmatter, splitting, chunking, integration, guards & stylometry ──
export * from './contracts/chapter-ordering';
export * from './contracts/chapter-frontmatter';
export * from './contracts/chapter-chunking';
export * from './contracts/chapter-splitting';
export * from './contracts/chapter-integration';
export * from './contracts/chapter-brief';
export * from './contracts/compile-report';
export * from './contracts/passage-splice';
export * from './contracts/revision-intent';
export * from './contracts/revision-guard-l1';
export * from './contracts/revision-guard';
export * from './contracts/stylometry';
export * from './contracts/style-stats';
export * from './contracts/wordbanks';
export * from './contracts/lint';

// ── Atlas domain bindings & presets (full atlas engine stays on `./atlas`) ──
export {
  extractAtlasBindingTargetId,
  type AtlasBindingTargetInput,
  type AtlasBindingTargetKind,
} from './atlas/bindingTargetId';
export * from './atlas/genre-presets';
