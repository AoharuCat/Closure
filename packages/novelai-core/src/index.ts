/**
 * @closure/novelai-core
 *
 * Pure TypeScript/JavaScript NovelAI prompt, parameter, inpaint/outpaint, version-tree,
 * version-diff, duplicate-tag, V5 precise-reference, and workbench session algorithms
 * extracted from LBEILC/NovelAIPromptStudio v2.0.10 + main
 * (commit 582b61638e3aa1599d72e5b0cd708b0ae8ff78d5, GPL-3.0-only).
 *
 * Zero React, DOM-framework, or UI icon/markdown dependencies.
 */
export * from './shared/params';
export * from './shared/inpaint';
export * from './shared/outpaint';
export * from './shared/generationSize';
export * from './shared/nsfw';
export type * from './shared/types';
export type * from './shared/commands';
export type {
  OutpaintBlock,
  OutpaintEstimate,
  GenerationSettings as NovelAiGenerationSettings,
  NovelAISubscription,
  GenerationEstimate,
  VersionImage,
  EnhanceScale,
  DirectorTool,
  DirectorEmotion,
  DirectorInput,
  ImageOperation,
  WorkVersion,
  WorkOrigin,
  GenerationJob,
  GenerationStatus,
} from './shared/generation';
export type * from './shared/ipc';
export type * from './shared/materials';
export type * from './shared/usage';
export * from './lib/prompt.js';
export * from './lib/novelaiAutoPrompt.js';
export * from './lib/promptStructure.js';
export * from './lib/promptOverview.js';
export * from './lib/randomPrompt';
export * from './lib/promptDocument';
export * from './lib/workbenchSession.js';
export * from './lib/workbenchConnection';
export * from './lib/versionTree';
export * from './lib/versionDiff';
export * from './lib/duplicateTags';
export * from './lib/preciseReference';
export * from './lib/v5Controls';
