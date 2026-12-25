const list = (s: string): readonly string[] => s.trim().split(/\s+/);

export const COCREATION_NON_CRAFT_CHANNELS = list(`
  cocreation:zero-llm-recall-preview cocreation:final-context-snapshots-list
  cocreation:final-context-snapshots-clear cocreation:foreshadow-footer-reminder
  cocreation:foreshadow-gantt cocreation:foreshadow-upsert
  cocreation:volume-retrospective-build cocreation:volume-retrospective-get
  cocreation:volume-retrospective-update-notes cocreation:next-volume-opening-context
  cocreation:chapter-pov-audit cocreation:draw-variants-run
  cocreation:draw-variants-select cocreation:entity-rename-preview
  cocreation:entity-rename-execute cocreation:entity-rename-undo
  cocreation:turn-write-journals-list cocreation:turn-reverse-undo-execute
`);

export const WORLD_EXCLUDED_CHANNELS = list(`
  deepInquiry:adoptSandboxToUndercurrent cocreation:foreshadow-footer-reminder
  cocreation:foreshadow-gantt cocreation:foreshadow-upsert cocreation:volume-retrospective-build
  cocreation:volume-retrospective-get cocreation:volume-retrospective-update-notes
  cocreation:next-volume-opening-context cocreation:chapter-pov-audit
  world:macro-review-list world:macro-review-run-pulse world:macro-review-run-layer2
  world:macro-review-cancel world:macro-review-update-decisions world:macro-review-read-telemetry
`);

export const MACRO_REVIEW_CHANNELS = list(`
  world:macro-review-list world:macro-review-run-pulse world:macro-review-run-layer2
  world:macro-review-cancel world:macro-review-update-decisions world:macro-review-read-telemetry
`);

export const CHAPTER_CHAIN_EXCLUDED_CHANNELS = list(`
  chapter:set-provenance-lock closure:index-status closure:rebuild-story-index
  chapter:list-swipes chapter:switch-swipe closure:focused-repair-preview
  closure:focused-repair-commit closure:focused-repair-undo author-profile:apply
  setting:get-card-schema setting:save-card-schema setting:apply-card-preset
`);

export const WORKSPACE_AUX_CHANNELS = list(`
  scene-plan:read scene-plan:preview scene-plan:commit
  promise-workspace:read promise-workspace:commit promise-workspace:open-source
  task:list task:upsert task:update-status task:delete
  asset:list asset:upsert asset:update asset:delete asset:import-files
  mcp:servers mcp:discover-external-configs credits:read-electron-notice
  style-exemplars:load style-exemplars:mutate chapter:list-swipes
  chapter:switch-swipe chapter:set-provenance-lock closure:focused-repair-preview
  closure:focused-repair-commit closure:focused-repair-undo author-profile:apply
  setting:get-card-schema setting:save-card-schema setting:apply-card-preset
  setting:generate-cultural-names project:write-file-cas usage:drilldown
  models:list-capability-probes models:probe-capabilities writing-rules:dry-run
`);
