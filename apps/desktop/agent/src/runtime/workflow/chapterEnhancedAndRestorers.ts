import { logger } from '../../logger';
import type { PiNativeEnhancedGoalRestorer } from '@closure/shared-contracts';
import type { ChapterCheckpointsAndOperations } from './chapterCheckpointsAndOperations';
import { createChapterEnhancedConsumerFactory } from './chapterEnhancedConsumer';
import { createChapterEnhancedHelpers } from './chapterEnhancedHelpers';
import { registerChapterAndSyncGoalRestorers } from './enhancedGoalRestorersChapterSync';
import { registerChatAndResearchGoalRestorers } from './enhancedGoalRestorersChatResearch';
import type { NativeDialogueBridge } from './nativeDialogueBridge';
import type { WorkflowRuntimeContext } from './types/runtimeOptionsAndLeaderTypes';

export function createChapterEnhancedAndRestorers(
  ctx: WorkflowRuntimeContext,
  bridge: NativeDialogueBridge,
  chapterOps: ChapterCheckpointsAndOperations,
) {
  const { nativeDialogue } = ctx;
  const helpers = createChapterEnhancedHelpers(ctx, chapterOps);
  const chapterEnhancedConsumer = createChapterEnhancedConsumerFactory(ctx, bridge, chapterOps);

  const registerEnhancedGoalRestorers = (): void => {
    const registerRestorerSafe = (restorer: PiNativeEnhancedGoalRestorer) => {
      try {
        nativeDialogue?.registerNativeEnhancedGoalRestorer?.(restorer);
      } catch (err) {
        if (err instanceof Error && err.message === 'native-enhanced-restorer-conflict') {
          logger.debug(
            { family: restorer.family },
            'enhanced goal restorer already installed by host; retaining host restorer',
          );
          return;
        }
        throw err;
      }
    };

    registerChatAndResearchGoalRestorers(ctx, bridge, registerRestorerSafe);
    registerChapterAndSyncGoalRestorers(
      ctx,
      bridge,
      chapterOps,
      {
        chapterRevisionInputs: helpers.chapterRevisionInputs,
        chapterEnhancedConsumer,
      },
      registerRestorerSafe,
    );
  };

  return {
    ...helpers,
    chapterEnhancedConsumer,
    registerEnhancedGoalRestorers,
  };
}

export type ChapterEnhancedAndRestorers = ReturnType<typeof createChapterEnhancedAndRestorers>;
