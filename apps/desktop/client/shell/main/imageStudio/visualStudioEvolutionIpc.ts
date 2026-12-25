/**
 * Wave 1B · Guarded IPC registration for C-Tier Visual Studio capabilities:
 * - Project-level single-image Evolution Graph (`evolutionGraph` / `evolutionFork` / `evolutionBranchMutate` / `evolutionDiff`)
 * - Lightweight Director tools (`directorToolRun`) & Image ops (`imageOpRun`: outpaint / upscale / enhance)
 * - Pause-before-run batch queue (`queueEnqueuePaused` / `queueBatchControl`)
 * - Positive/Negative Prompt Blocks & Full Prompt Presets (`promptPresetsList` / `promptPresetsMutate`)
 */

import {
  directorToolRunInputSchema,
  evolutionBranchMutateInputSchema,
  evolutionDiffInputSchema,
  evolutionForkInputSchema,
  evolutionGraphQuerySchema,
  imageOpRunInputSchema,
  promptPresetsMutateInputSchema,
  queueBatchControlInputSchema,
  visualStudioLiveDraftSnapshotSchema,
} from '@closure/shared-contracts';
import {
  VISUAL_STUDIO_EVENT_CHANNELS,
  VISUAL_STUDIO_IPC_CHANNELS,
} from '@closure/shared-contracts/contracts/channels';
import { assertSafePath } from '@closure/shell-core/core/pathGuard';
import { createDomainActionRegistrar } from '../security/domainAction';
import { liveStudioDraftMirror } from './liveStudioDraftMirror';
import {
  asRecord,
  assertNotShowcaseSandboxVisualBilling,
  assertNotShowcaseSandboxVisualWrite,
  assertSenderMatchesProjectScope,
  broadcastVisualEvent,
  extractProjectDirFromReq,
  extractVisualShowcaseTarget,
  isJobAdultOnly,
  isProposalAdultOnly,
  resolveAuthoritativeProjectAllowAdult,
  resolveAuthoritativeStylePackAllowAdult,
} from '../ipc/visualDirectorAuthHelpers';
import {
  buildProjectEvolutionGraph,
  diffEvolutionNodes,
  forkEvolutionNode,
  mutateEvolutionBranch,
  runDirectorToolDirect,
  runImageOpDirect,
  type DirectVisualOpDeps,
} from '@closure/media-research/imageStudio/visualEvolutionAndToolsService';
import {
  deleteFullPromptPreset,
  deletePromptBlock,
  listPromptBlocksAndPresets,
  saveFullPromptPreset,
  savePromptBlock,
} from '@closure/media-research/imageStudio/visualPromptPresetsStore';
import type {
  VisualPipelineAnlasReader,
  VisualPipelineItemExecutor,
  VisualPipelineService,
} from '@closure/media-research/imageStudio/visualPipelineService';

export interface RegisterVisualStudioEvolutionIpcOptions {
  readonly getProfileDir: () => string;
  readonly pipeline: VisualPipelineService;
  readonly getPipelineExecutor: () => VisualPipelineItemExecutor | undefined;
  readonly readAnlasBalance?: VisualPipelineAnlasReader;
  readonly directOpDeps?: DirectVisualOpDeps;
}

export function registerVisualStudioEvolutionIpc(
  options: RegisterVisualStudioEvolutionIpcOptions,
): () => void {
  const disposers: Array<() => void> = [];
  const registrar = createDomainActionRegistrar({ frame: 'main', auth: 'optional-project-bound' });
  const handle = <Args extends unknown[], Result>(
    channel: string,
    handler: (event: Electron.IpcMainInvokeEvent, ...args: Args) => Promise<Result> | Result,
  ): void => {
    disposers.push(
      registrar.action<Args, Result>({
        channel,
        sandboxWrite: 'allow',
        resolveProjectTarget: (...args: Args) => {
          const t = extractVisualShowcaseTarget(args[0]);
          const str = (v: unknown) => (typeof v === 'string' ? v : undefined);
          return {
            projectId: str(t.projectId),
            projectDir: str(t.projectDir),
            projectPath: str(t.projectPath),
          };
        },
        handler: (ctx, ...args: Args) => handler(ctx.event, ...args),
      }),
    );
  };

  // ── 1. Project-level Single-Image Evolution Graph ──

  handle(VISUAL_STUDIO_IPC_CHANNELS.evolutionGraph, (event, raw) => {
    const query = evolutionGraphQuerySchema.parse(raw);
    const req = asRecord(raw);
    const scope = assertSenderMatchesProjectScope(event, {
      projectId: query.projectId,
      projectDir: extractProjectDirFromReq(req),
      errorCode: 'VISUAL_EVOLUTION_CROSS_PROJECT_FORBIDDEN',
      actionLabel: '读取单图分支演化图谱',
    });
    const allowAdult = resolveAuthoritativeProjectAllowAdult(event, req, query.projectId);
    return buildProjectEvolutionGraph({
      query,
      projectDir: scope.projectDir,
      allowAdult,
    });
  });

  handle(VISUAL_STUDIO_IPC_CHANNELS.evolutionFork, (event, raw) => {
    assertNotShowcaseSandboxVisualWrite(raw, event);
    const parsed = evolutionForkInputSchema.parse(raw);
    const req = asRecord(raw);
    const scope = assertSenderMatchesProjectScope(event, {
      projectId: parsed.projectId,
      projectDir: extractProjectDirFromReq(req),
      errorCode: 'VISUAL_EVOLUTION_CROSS_PROJECT_FORBIDDEN',
      actionLabel: '从节点分叉演化分支',
    });
    const allowAdult = resolveAuthoritativeProjectAllowAdult(event, req, parsed.projectId);
    const res = forkEvolutionNode({
      req: parsed,
      projectDir: scope.projectDir,
      allowAdult,
      pipeline: options.pipeline,
    });
    if (res.proposal) {
      broadcastVisualEvent(
        VISUAL_STUDIO_EVENT_CHANNELS.jobProgress,
        { kind: 'proposal_created', proposal: res.proposal },
        {
          projectId: res.proposal.projectId,
          adultOnly: isProposalAdultOnly(options.pipeline, res.proposal),
        },
      );
    }
    return res;
  });

  handle(VISUAL_STUDIO_IPC_CHANNELS.evolutionBranchMutate, (event, raw) => {
    assertNotShowcaseSandboxVisualWrite(raw, event);
    const parsed = evolutionBranchMutateInputSchema.parse(raw);
    const req = asRecord(raw);
    const scope = assertSenderMatchesProjectScope(event, {
      projectId: parsed.projectId,
      projectDir: extractProjectDirFromReq(req),
      errorCode: 'VISUAL_EVOLUTION_CROSS_PROJECT_FORBIDDEN',
      actionLabel: '管理演化分支或采纳徽章',
    });
    const allowAdult = resolveAuthoritativeProjectAllowAdult(event, req, parsed.projectId);
    const res = mutateEvolutionBranch({
      req: parsed,
      projectDir: scope.projectDir,
      allowAdult,
    });
    broadcastVisualEvent(
      VISUAL_STUDIO_EVENT_CHANNELS.assetsChanged,
      { projectId: parsed.projectId, evolutionAction: parsed.action },
      { projectId: parsed.projectId, adultOnly: res.adultOnly },
    );
    return res;
  });

  handle(VISUAL_STUDIO_IPC_CHANNELS.evolutionDiff, (event, raw) => {
    const parsed = evolutionDiffInputSchema.parse(raw);
    const req = asRecord(raw);
    const scope = assertSenderMatchesProjectScope(event, {
      projectId: parsed.projectId,
      projectDir: extractProjectDirFromReq(req),
      errorCode: 'VISUAL_EVOLUTION_CROSS_PROJECT_FORBIDDEN',
      actionLabel: '对比演化版本差异',
    });
    const allowAdult = resolveAuthoritativeProjectAllowAdult(event, req, parsed.projectId);
    return diffEvolutionNodes({
      req: parsed,
      projectDir: scope.projectDir,
      allowAdult,
    });
  });

  // ── 2. Lightweight Director Tools & Outpaint / Upscale / Enhance ──

  handle(VISUAL_STUDIO_IPC_CHANNELS.directorToolRun, async (event, raw) => {
    assertNotShowcaseSandboxVisualBilling(raw, event);
    const parsed = directorToolRunInputSchema.parse(raw);
    const req = asRecord(raw);
    const scope = assertSenderMatchesProjectScope(event, {
      projectId: parsed.projectId,
      projectDir: extractProjectDirFromReq(req),
      errorCode: 'VISUAL_DIRECTOR_TOOL_CROSS_PROJECT_FORBIDDEN',
      actionLabel: '执行轻量导演工具',
    });
    if (!scope.projectDir) {
      throw new Error(
        'VISUAL_DIRECTOR_TOOL_PROJECT_DIR_REQUIRED: 执行轻量导演工具必须绑定有效项目目录。',
      );
    }
    const allowAdult = resolveAuthoritativeProjectAllowAdult(event, req, parsed.projectId);
    const res = await runDirectorToolDirect(parsed, {
      projectDir: scope.projectDir,
      allowAdult,
      deps: options.directOpDeps,
    });
    if (res.assets.length > 0) {
      broadcastVisualEvent(
        VISUAL_STUDIO_EVENT_CHANNELS.assetsChanged,
        {
          projectId: parsed.projectId,
          assetIds: res.assets.map((a) => a.assetId),
          tool: parsed.tool,
        },
        { projectId: parsed.projectId, adultOnly: res.assets.some((a) => a.rail === 'adult_only') },
      );
    }
    return res;
  });

  handle(VISUAL_STUDIO_IPC_CHANNELS.imageOpRun, async (event, raw) => {
    assertNotShowcaseSandboxVisualBilling(raw, event);
    const parsed = imageOpRunInputSchema.parse(raw);
    const req = asRecord(raw);
    const scope = assertSenderMatchesProjectScope(event, {
      projectId: parsed.projectId,
      projectDir: extractProjectDirFromReq(req),
      errorCode: 'VISUAL_IMAGE_OP_CROSS_PROJECT_FORBIDDEN',
      actionLabel: '执行图像精修操作',
    });
    if (!scope.projectDir) {
      throw new Error(
        'VISUAL_IMAGE_OP_PROJECT_DIR_REQUIRED: 执行图像精修操作必须绑定有效项目目录。',
      );
    }
    const allowAdult = resolveAuthoritativeProjectAllowAdult(event, req, parsed.projectId);
    const res = await runImageOpDirect(parsed, {
      projectDir: scope.projectDir,
      allowAdult,
      deps: options.directOpDeps,
    });
    if (res.assets.length > 0) {
      broadcastVisualEvent(
        VISUAL_STUDIO_EVENT_CHANNELS.assetsChanged,
        {
          projectId: parsed.projectId,
          assetIds: res.assets.map((a) => a.assetId),
          operation: parsed.operation,
        },
        { projectId: parsed.projectId, adultOnly: res.assets.some((a) => a.rail === 'adult_only') },
      );
    }
    return res;
  });

  // ── 3. Pause-Before-Run Queue Accumulation ──

  handle(VISUAL_STUDIO_IPC_CHANNELS.queueEnqueuePaused, (event, raw) => {
    assertNotShowcaseSandboxVisualWrite(raw, event);
    const req = asRecord(raw);
    const proposalId = String(req.proposalId ?? '').trim();
    const authorActionId = String(req.authorActionId ?? '').trim();
    const existingProposal = proposalId ? options.pipeline.getProposal(proposalId) : null;
    if (existingProposal) {
      assertSenderMatchesProjectScope(event, {
        projectId: existingProposal.projectId,
        projectDir: extractProjectDirFromReq(req),
        errorCode: 'VISUAL_PIPELINE_CROSS_PROJECT_FORBIDDEN',
        actionLabel: '暂停态入队生图提案',
      });
      if (
        isProposalAdultOnly(options.pipeline, existingProposal) &&
        !resolveAuthoritativeProjectAllowAdult(event, req, existingProposal.projectId)
      ) {
        throw new Error(
          'VISUAL_PIPELINE_ADULT_RAIL_FORBIDDEN: 全龄轨道下禁止将 adult_only 提案加入队列。',
        );
      }
    }
    const job = options.pipeline.enqueuePaused({
      proposalId,
      authorActionId,
      ...(typeof req.stopAnlas === 'number' && Number.isFinite(req.stopAnlas)
        ? { stopAnlas: req.stopAnlas }
        : {}),
      ...(typeof req.initialAnlas === 'number' && Number.isFinite(req.initialAnlas)
        ? { initialAnlas: req.initialAnlas }
        : {}),
    });
    broadcastVisualEvent(
      VISUAL_STUDIO_EVENT_CHANNELS.jobProgress,
      { kind: 'job_enqueued_paused', job },
      { projectId: job.projectId, adultOnly: isJobAdultOnly(options.pipeline, job) },
    );
    return job;
  });

  handle(VISUAL_STUDIO_IPC_CHANNELS.queueBatchControl, async (event, raw) => {
    const parsed = queueBatchControlInputSchema.parse(raw);
    const req = asRecord(raw);
    assertSenderMatchesProjectScope(event, {
      projectId: parsed.projectId,
      projectDir: extractProjectDirFromReq(req),
      errorCode: 'VISUAL_PIPELINE_CROSS_PROJECT_FORBIDDEN',
      actionLabel: '管理生图批量队列状态',
    });
    const allowAdult = resolveAuthoritativeProjectAllowAdult(event, req, parsed.projectId);
    const filterJob = allowAdult
      ? undefined
      : (job: Parameters<typeof isJobAdultOnly>[1]) => !isJobAdultOnly(options.pipeline, job);
    if (parsed.action === 'status') {
      return options.pipeline.getQueueBatchStatus(parsed.projectId, filterJob);
    }
    if (parsed.action === 'pauseQueue') {
      assertNotShowcaseSandboxVisualWrite(raw, event);
      return options.pipeline.pauseQueue(parsed.projectId, filterJob);
    }
    if (parsed.action === 'reorderQueue') {
      assertNotShowcaseSandboxVisualWrite(raw, event);
      return options.pipeline.reorderQueue(parsed.projectId, parsed.jobIds, filterJob);
    }
    // resumeQueue triggers billing dispatches
    assertNotShowcaseSandboxVisualBilling(raw, event);
    const executeItem = options.getPipelineExecutor();
    const res = await options.pipeline.resumeQueue(parsed.projectId, {
      ...(parsed.authorActionId ? { authorActionId: parsed.authorActionId } : {}),
      ...(parsed.stopAnlas !== undefined ? { stopAnlas: parsed.stopAnlas } : {}),
      ...(options.readAnlasBalance ? { readAnlasBalance: options.readAnlasBalance } : {}),
      ...(executeItem ? { executeItem } : {}),
      ...(filterJob ? { filterJob } : {}),
      onProgress: (job) => {
        broadcastVisualEvent(
          VISUAL_STUDIO_EVENT_CHANNELS.jobProgress,
          { kind: 'job_progress', job },
          { projectId: job.projectId, adultOnly: isJobAdultOnly(options.pipeline, job) },
        );
      },
    });
    return res;
  });

  // ── 4. Positive/Negative Prompt Blocks & Full Prompt Presets ──

  handle(VISUAL_STUDIO_IPC_CHANNELS.promptPresetsList, (event, raw) => {
    const req = asRecord(raw);
    const rawProjectId =
      typeof req.projectId === 'string' && req.projectId.trim() ? req.projectId.trim() : undefined;
    const scope = assertSenderMatchesProjectScope(event, {
      projectId: rawProjectId,
      projectDir: extractProjectDirFromReq(req),
      errorCode: 'VISUAL_PROMPT_PRESET_CROSS_PROJECT_FORBIDDEN',
      actionLabel: '读取提示词常用块与模板',
    });
    const allowAdult = resolveAuthoritativeStylePackAllowAdult(
      event,
      req,
      scope,
      options.getProfileDir(),
    );
    return listPromptBlocksAndPresets({
      profileDir: options.getProfileDir(),
      projectDir: scope.projectDir,
      allowAdult,
    });
  });

  handle(VISUAL_STUDIO_IPC_CHANNELS.promptPresetsMutate, (event, raw) => {
    assertNotShowcaseSandboxVisualWrite(raw, event);
    const parsed = promptPresetsMutateInputSchema.parse(raw);
    const req = asRecord(raw);
    const scope = assertSenderMatchesProjectScope(event, {
      projectId: parsed.projectId,
      projectDir: extractProjectDirFromReq(req),
      errorCode: 'VISUAL_PROMPT_PRESET_CROSS_PROJECT_FORBIDDEN',
      actionLabel: '保存或删除提示词常用块/模板',
    });
    const allowAdult = resolveAuthoritativeStylePackAllowAdult(
      event,
      req,
      scope,
      options.getProfileDir(),
    );
    const profileDir = options.getProfileDir();
    if (parsed.action === 'saveBlock') {
      return {
        ok: true,
        block: savePromptBlock({
          profileDir,
          projectDir: scope.projectDir,
          projectId: scope.projectId ?? parsed.projectId,
          allowAdult,
          block: parsed.block,
        }),
      };
    }
    if (parsed.action === 'deleteBlock') {
      return {
        ok: true,
        ...deletePromptBlock({
          profileDir,
          projectDir: scope.projectDir,
          allowAdult,
          blockId: parsed.blockId,
          scope: parsed.scope,
        }),
      };
    }
    if (parsed.action === 'savePreset') {
      return {
        ok: true,
        preset: saveFullPromptPreset({
          profileDir,
          projectDir: scope.projectDir,
          projectId: scope.projectId ?? parsed.projectId,
          allowAdult,
          preset: parsed.preset,
        }),
      };
    }
    return {
      ok: true,
      ...deleteFullPromptPreset({
        profileDir,
        projectDir: scope.projectDir,
        allowAdult,
        presetId: parsed.presetId,
        scope: parsed.scope,
      }),
    };
  });

  // ── 5. Live Multi-Tab Draft Mirror Sync (in-memory, zero disk I/O, zero billing) ──

  handle(VISUAL_STUDIO_IPC_CHANNELS.syncLiveDraft, (event, raw) => {
    const parsed = visualStudioLiveDraftSnapshotSchema.parse(raw);
    assertSafePath(parsed.projectPath);
    assertSenderMatchesProjectScope(event, {
      projectDir: parsed.projectPath,
      errorCode: 'VISUAL_LIVE_DRAFT_CROSS_PROJECT_FORBIDDEN',
      actionLabel: '同步生图实时草稿',
    });
    return liveStudioDraftMirror.upsertSnapshot(parsed, { sender: event.sender });
  });

  return () => {
    liveStudioDraftMirror.clearAll();
    for (const dispose of disposers) {
      try {
        dispose();
      } catch {
        // Ignore teardown races
      }
    }
    disposers.length = 0;
  };
}
