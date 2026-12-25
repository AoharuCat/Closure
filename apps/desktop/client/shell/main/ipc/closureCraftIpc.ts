/**
 * Closure craft KB manual-rebuild IPC (Story 2.1 CR-craft-kb-011, design §4).
 *
 * `closure:rebuild-craft-kb` is the manual escape hatch complementary to the
 * startup scan + the file watcher: a full `reindexAllCraft` (DROP+reCREATE the
 * vec0 table on a dim change + re-embed every craft doc). It is the IPC surface
 * for a future "Rebuild craft KB" UI action (Epic 3 settings / command-bar); 2.1
 * ships no UI button (agent-facing story), so this handler is the deliverable.
 *
 * Returns a typed `CraftRebuildResult`: the missing-embedding-model state is an
 * expected user condition, not an invariant violation, so it is reported as
 * `{ ok:false, error:'no-embedding-model' }` rather than a thrown IPC rejection
 * (模式 A — ipc-handlers spec). A model-swap reindex that needs network embeds
 * is slow (minutes on a large library), so the handler awaits + the renderer
 * shows a progress affordance (the startup scan + watcher are fire-and-forget;
 * this manual path is user-initiated and synchronous-to-the-click).
 */
import type { CraftRebuildResult } from '@closure/shared-contracts';
import { reindexAllCraft } from '../db/closureCraftIndexer';
import {
  isEmbeddingSweepInflight,
  startBackgroundEmbeddingSweep,
} from '@closure/storage-engine/db/embeddingSweepGate';
import { resetAutoBackfillCooldown } from '../db/embeddingAutoBackfill';
import { vectorIntegrationAvailable, vectorIntegrationDescriptor } from '../db/vectorIntegration';
import { getLogger } from '@closure/shell-core/logger';
import { defineDomainAction } from '../security/domainAction';

export interface RegisterClosureCraftIpcOptions {
  /** Cooperative abort signal wired from app quit drain. */
  signal?: AbortSignal;
}

export function registerClosureCraftIpc(options: RegisterClosureCraftIpcOptions = {}): void {
  defineDomainAction<[], CraftRebuildResult>({
    channel: 'closure:rebuild-craft-kb',
    frame: 'main',
    auth: 'frame-only',
    sandboxWrite: 'allow',
    idempotent: false,
    handler: async (): Promise<CraftRebuildResult> => {
      if (!vectorIntegrationAvailable()) {
        getLogger().warn('craft KB manual rebuild rejected - no active embedding model');
        return { ok: false, error: 'no-embedding-model' };
      }
      const newDim = vectorIntegrationDescriptor()?.dimension ?? null;
      if (isEmbeddingSweepInflight()) {
        getLogger().info('craft KB manual rebuild coalesced - embedding sweep already in flight');
        return { ok: true, reindexed: 0, dimChanged: false, newDim };
      }
      resetAutoBackfillCooldown();
      const started = startBackgroundEmbeddingSweep(
        async () => {
          if (options.signal?.aborted) return;
          const result = await reindexAllCraft({ force: true, signal: options.signal });
          getLogger().info(
            {
              reindexed: result.reindexed,
              dimChanged: result.dimChanged,
              newDim: result.newDim,
              cardsReembedded: result.cardsReembedded,
            },
            'craft KB background rebuild succeeded',
          );
        },
        (err) => {
          const msg = err instanceof Error ? err.message : String(err);
          getLogger().warn({ err: msg }, 'craft KB background rebuild failed');
        },
      );
      if (!started) {
        getLogger().info('craft KB manual rebuild coalesced - embedding sweep already in flight');
      }
      // 立即非阻塞返回：扫闸已同步置 true，后台分批异步推进，绝不阻塞 Electron 主进程事件循环。
      return { ok: true, reindexed: 0, dimChanged: false, newDim };
    },
  });
}
