import {
  readScenePlanDocumentInputSchema,
  readScenePlanDocumentResultSchema,
  scenePlanChangeInputSchema,
  scenePlanChangeResultSchema,
  commitSceneGraphStructureInputSchema,
  commitSceneGraphStructureResultSchema,
  episodeOutlinesSchema,
  type ReadScenePlanDocumentInput,
  type ScenePlanChangeInput,
  type CommitSceneGraphStructureInput,
  type EpisodeOutline,
} from '@closure/shared-contracts';
import { bindDesktop } from './callDesktop';

const UNAVAILABLE = 'scene-plan-bridge-unavailable';
const readRaw = bindDesktop('setting', 'readScenePlanDocument', UNAVAILABLE);
const previewRaw = bindDesktop('setting', 'previewScenePlanChange', UNAVAILABLE);
const commitRaw = bindDesktop('setting', 'commitScenePlanChange', UNAVAILABLE);
const commitStructureRaw = bindDesktop('setting', 'commitSceneGraphStructure', UNAVAILABLE);
const syncFieldRaw = bindDesktop('setting', 'syncField', 'episode-write-bridge-unavailable');

export const readScenePlanDocument = async (input: ReadScenePlanDocumentInput) =>
  readScenePlanDocumentResultSchema.parse(
    await readRaw(readScenePlanDocumentInputSchema.parse(input)),
  );
export const previewScenePlanChange = async (input: ScenePlanChangeInput) =>
  scenePlanChangeResultSchema.parse(await previewRaw(scenePlanChangeInputSchema.parse(input)));
export const commitScenePlanChange = async (input: ScenePlanChangeInput) =>
  scenePlanChangeResultSchema.parse(await commitRaw(scenePlanChangeInputSchema.parse(input)));
export const commitSceneGraphStructure = async (input: CommitSceneGraphStructureInput) =>
  commitSceneGraphStructureResultSchema.parse(
    await commitStructureRaw(commitSceneGraphStructureInputSchema.parse(input)),
  );
export async function persistSceneGraphEpisodes(projectPath: string, episodes: EpisodeOutline[]) {
  const normalized = episodeOutlinesSchema.parse(episodes);
  await syncFieldRaw(projectPath, 'episode_outlines', normalized);
  return normalized;
}
