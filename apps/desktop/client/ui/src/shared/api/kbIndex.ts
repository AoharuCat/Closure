import type {
  CraftRebuildResult,
  IndexStatus,
  StoryRebuildResult,
} from '@closure/shared-contracts';
import { callDesktopOptional } from './callDesktop';

export const fetchIndexStatus = async (projectId?: string): Promise<IndexStatus | null> =>
  (await callDesktopOptional('chapter', 'getIndexStatus', { projectId: projectId ?? undefined })) ??
  null;
export const rebuildCraft = async (): Promise<CraftRebuildResult | null> =>
  (await callDesktopOptional('craft', 'rebuildCraftKb')) ?? null;
export const rebuildStory = async (projectId: string): Promise<StoryRebuildResult | null> =>
  (await callDesktopOptional('chapter', 'rebuildStoryIndex', { projectId })) ?? null;
