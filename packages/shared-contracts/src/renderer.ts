/**
 * `@closure/shared-contracts/renderer`
 *
 * Renderer-safe subpath entrypoint for `@closure/desktop-ui` and the Electron
 * renderer bundle.
 *
 * Boundary invariants:
 * - Zero Node.js built-ins (`node:*`).
 * - Zero runtime Zod schema root barrel — DTO contracts are exported via
 *   `export type *` (completely erased at runtime) alongside lightweight,
 *   zero-Zod runtime helpers & registries.
 * - Callers needing runtime Zod parsers on the renderer side should import
 *   the specific contract subpath (e.g. `@closure/shared-contracts/contracts/image-studio`)
 *   instead of pulling the full server schema barrel.
 */

// ── Lightweight, zero-Zod runtime helpers & registries safe for renderer ──
export * from './ipc/channelRegistry';
export * from './utils/pureHelpers';
export * from './utils/novelAiStealthPng';
export * from './fs/naming';
export * from './contracts/chapter-frontmatter';
export * from './contracts/chapter-ordering';
export * from './contracts/narrative-enums';
export * from './contracts/craft-type-vocab';
export * from './contracts/genre-taxonomy';
export * from './contracts/agentMessagePresentation';
export * from './contracts/modelRetry';
export * from './contracts/toolEffectPolicy';
export type { GatewayBlockedClaimDto } from './contracts/piDialoguePorts';
export * from './contracts/workspace-paths';
export * from './contracts/windowTray';
export * from './contracts/agyQuotaSaver';
export * from './contracts/creativePreferencesConstants';
export * from './contracts/tavernNovelizerConstants';
export * from './contracts/tavernTrackBindingHelpers';
export * from './contracts/tavernBindingResolver';
export * from './contracts/sessionTrackScope';
export * from './contracts/narrativeAccessors';
export * from './contracts/curveResolver';
export * from './contracts/settingGateSummary';
export {
  BLIND_REF_TOKEN_PREFIX,
  BLIND_REF_TOKEN_SUFFIX,
  SETTING_MD_LOCK_OPEN_MARKER,
  SETTING_MD_LOCK_CLOSE_MARKER,
  SETTING_MD_HEADING_LOCK_MARKER,
  hasBlindRefTokenReference,
  containsLockOrRestrictedMarker,
  parseSettingMdLockedSegments,
  stripSettingMdLockMarkersForIndex,
  type LockedSegmentKind,
  type LockedSegmentSpan,
} from './contracts/setting-md-section-lock';
export {
  POST_WRITE_MODES,
  DEFAULT_POST_WRITE_MODE,
  normalizePostWriteMode,
  type PostWriteModePreference,
} from './contracts/user-preferences';
export * from './model-registry';
export * from './model-thinking-profiles';
export * from './logging/eventNames';
export type * from './logging/recentRecords';
export * from './logging/sanitize';

export {
  stripUtf8Bom,
  normalizeLineEndings,
  normalizeChapterId,
  normalizeChapterTitle,
  formatChapterLabel,
  TOKEN_ESTIMATE_CHARS_PER_TOKEN,
  estimateTextTokens,
} from './utils/textNormalize';

// ── Erased type-only DTO exports (0 bytes emitted into renderer JS bundle) ──
export type * from './contracts/onboarding';
export type * from './contracts/project';
export type * from './contracts/project-patch';
export type * from './contracts/tasks';
export type * from './contracts/creativeFields/fieldMetadata';
export type * from './contracts/creativeFields/plotRulerPresetsSpecAndResolver';
export type * from './contracts/creativeFields/creativeBriefAndWorld';
export type * from './contracts/creativeFields/outlineV2SchemaAndHelpers';
export type * from './contracts/creativeFields/episodeActions';
export type * from './contracts/creativeFields/outlineAndEpisodeActions';
export type * from './contracts/creativeFields/promiseRegistry';
export type * from './contracts/creativeFields/promiseActions';
export type * from './contracts/creativeFields/curvesAndInfoRelease';
export type * from './contracts/creativeFields/assetCardDomainFields';
export type * from './contracts/creativeFields/assetCardWorldFields';
export type * from './contracts/creativeFields/assetCardUnionSchema';
export type * from './contracts/creativeFields/assetCardLockGuard';
export type * from './contracts/creativeFields/assetCardActions';
export type * from './contracts/creativeFields/characterTierCompleteness';
export type * from './contracts/creativeFields/relationshipGraph';
export type * from './contracts/creativeFields/sceneGraph';
export type * from './contracts/literaryTime';
export type * from './contracts/promiseUnified';
export type * from './contracts/character-design-schools';
export type * from './contracts/character-pipeline-radar';
export type * from './contracts/scene-graph-analytics';
export type * from './contracts/scene-graph-structure';
export type * from './contracts/scene-plan-ui';
export type * from './contracts/workbench';
export type * from './contracts/workbench-discussion';
export type * from './contracts/workbench-task-view';
export type * from './contracts/workbench-source-update';
export type * from './contracts/read-context';
export type * from './contracts/read-context-question';
export type * from './contracts/read-evidence';
export type * from './contracts/generation';
export type * from './contracts/usage';
export type * from './contracts/model';
export type * from './contracts/enhancedGeneration';
export type * from './contracts/enhanced-generation-runtime';
export type * from './contracts/contentRating';
export type * from './contracts/effective-rating-track';
export type * from './contracts/decision';
export type * from './contracts/decisionRouting';
export type * from './contracts/openrouter';
export type * from './contracts/google';
export type * from './contracts/chatgpt';
export type * from './contracts/codex-login';
export type * from './contracts/cliBridge';
export type * from './contracts/mcpEntry';
export type * from './contracts/local-llama-resources';
export type * from './contracts/local-embedding';
export type * from './contracts/local-reranker-resources';
export type * from './contracts/document-parse';
export type * from './contracts/mineruResources';
export type * from './contracts/source-lifecycle-ui';
export type * from './contracts/source-update-ui';
export type * from './contracts/source-bound-annotations';
export type * from './contracts/browser-research-ui';
export type * from './contracts/promise-author-workspace';
export type * from './contracts/promise-projection';
export type * from './contracts/chapter-review-presentation';
export type * from './contracts/chapter-chain-artifacts';
export type * from './contracts/atlas-workspace';
export type * from './contracts/atlas-sync-review';
export type * from './contracts/world-panel';
export type * from './contracts/world-sim-precheck';
export type * from './contracts/world-sim-v2';
export type * from './contracts/world-custom-tables';
export type * from './contracts/pre-write-valve';
export type * from './contracts/safe-delete';
export type * from './contracts/manuscript-export';
export type * from './contracts/image-studio';
export type * from './contracts/image-operation';
export type * from './contracts/visual-operation';
export type * from './contracts/visual-recipe';
export type * from './contracts/visual-director';
export type * from './contracts/publish';
export type * from './contracts/preset-hub';
export type * from './contracts/writing-rules';
export type * from './contracts/leader-persona';
export type * from './contracts/author-profile';
export type * from './contracts/observability';
export type * from './contracts/researchActivity';
export type * from './contracts/researchReport';
export type * from './contracts/researchAuthorApplication';
export type * from './contracts/agent-resumability';
export type * from './contracts/batch-runs';
export type * from './contracts/git-restore';
export type * from './contracts/sdk-nwm-settings';
export type * from './contracts/media-evidence';
export type * from './contracts/native-cue-artifact';
export type * from './contracts/attachment';
export type * from './contracts/character-graph';
export type * from './contracts/character-graph-bridge';
export type * from './contracts/episode-batch-review';
export type * from './contracts/story-decision';
export type * from './contracts/card-schema';
export type * from './contracts/card-temporal-state';
export type * from './contracts/lint';
export type * from './contracts/deconQueryAndOverrideSchemas';
export type * from './contracts/depiction-drift-epistemic';
export type * from './ipc';
export * from './ipc/cocreationKernelTypes';
