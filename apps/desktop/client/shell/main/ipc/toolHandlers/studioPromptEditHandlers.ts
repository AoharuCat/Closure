import path from 'node:path';
import {
  STUDIO_PROMPT_EDIT_TOOL_ID,
  getAgentSession,
  studioPromptEditInputSchema,
  type StudioPromptEditInput,
} from '@closure/desktop-agent';
import {
  foldPathForDenyOrKey,
  type VisualStudioDraftPatchFields,
  type VisualStudioDraftPatchPayload,
  type VisualStudioDraftPatchedEvent,
  type VisualStudioLiveDraftSnapshot,
  type VisualStudioLiveTabSummary,
  type VisualStudioLockedStylePackSummary,
  type VisualStudioRecentAssetSummary,
} from '@closure/shared-contracts';
import {
  LiveStudioDraftMirror,
  LiveStudioDraftMirrorError,
  liveStudioDraftMirror,
  readLockedStylePackSummaryForProject,
  readRecentVisualAssetsForProject,
} from '../../imageStudio/liveStudioDraftMirror';
import {
  SecurityMiddlewareError,
  runWithSecurityAndScopeMiddleware,
  type MainRatingTrackResolver,
  type SessionPermissionMode,
} from '@closure/shell-core/security/securityAndScopeMiddleware';
import type { ToolExecuteResponse, ToolHandler } from './types';

function normalizePathKey(p: string): string {
  return foldPathForDenyOrKey(path.resolve(p.trim()));
}

/**
 * Authoritative main-process session permission resolver (Fail-Closed to `'discussion'`).
 * Preserves monotonic `'readonly'` conservation when `capabilityMode === 'readonly'`.
 */
export function resolveAuthoritativeStudioPromptSessionMode(
  sessionId: string,
  projectDir: string,
): SessionPermissionMode {
  try {
    const session = getAgentSession(sessionId.trim());
    if (!session || !session.projectPath) return 'discussion';
    if (normalizePathKey(session.projectPath) !== normalizePathKey(projectDir)) {
      return 'discussion';
    }
    if ((session as { capabilityMode?: unknown }).capabilityMode === 'readonly') {
      return 'readonly';
    }
    const mode = session.permissionMode;
    if (
      mode === 'execution' ||
      mode === 'auto' ||
      mode === 'suggest' ||
      mode === 'readonly' ||
      mode === 'discussion'
    ) {
      return mode;
    }
    return 'discussion';
  } catch {
    return 'discussion';
  }
}

export interface StudioPromptEditHandlerDeps {
  readonly mirror?: LiveStudioDraftMirror;
  readonly resolveSessionMode?: (sessionId: string, projectDir: string) => SessionPermissionMode;
  readonly resolveRatingTrack?: MainRatingTrackResolver;
  readonly sendEvent?: (event: VisualStudioDraftPatchedEvent) => void;
  readonly readLockedStylePack?: (
    projectDir: string,
    allowAdult: boolean,
  ) => VisualStudioLockedStylePackSummary | undefined;
  readonly readRecentAssets?: (
    projectDir: string,
    allowAdult: boolean,
    limit?: number,
  ) => VisualStudioRecentAssetSummary[];
}

function buildPatchFields(input: StudioPromptEditInput): VisualStudioDraftPatchFields | undefined {
  const patch: VisualStudioDraftPatchFields = {
    ...(input.positive !== undefined ? { positive: input.positive } : {}),
    ...(input.addTags !== undefined ? { addTags: input.addTags } : {}),
    ...(input.removeTags !== undefined ? { removeTags: input.removeTags } : {}),
    ...(input.negative !== undefined ? { negative: input.negative } : {}),
    ...(input.sceneAtmosphere !== undefined ? { sceneAtmosphere: input.sceneAtmosphere } : {}),
    ...(input.sizeKey !== undefined ? { sizeKey: input.sizeKey } : {}),
    ...(input.steps !== undefined ? { steps: input.steps } : {}),
    ...(input.engine !== undefined ? { engine: input.engine } : {}),
    ...(input.charPointsPatch !== undefined ? { charPointsPatch: input.charPointsPatch } : {}),
    ...(input.parentAssetId !== undefined ? { parentAssetId: input.parentAssetId } : {}),
    ...(input.branchId !== undefined ? { branchId: input.branchId } : {}),
    ...(input.sourceProposalId !== undefined ? { sourceProposalId: input.sourceProposalId } : {}),
  };
  return Object.keys(patch).length > 0 ? patch : undefined;
}

function defaultSummaryForAction(input: StudioPromptEditInput): string {
  if (input.summary?.trim()) return input.summary.trim();
  if (input.action === 'create_tab') {
    return input.title ? `新建生图对比标签「${input.title}」` : '新建生图对比标签页';
  }
  if (input.action === 'switch_tab') {
    return input.targetTabId ? `切换生图标签页至 ${input.targetTabId}` : '切换生图活跃标签页';
  }
  return '更新生图提示词草稿';
}

function appendStyleAndAssetsSections(
  lines: string[],
  lockedStylePack: VisualStudioLockedStylePackSummary | undefined,
  recentAssets: readonly VisualStudioRecentAssetSummary[],
): void {
  if (lockedStylePack) {
    lines.push(
      '',
      `### 当前锁定全书画风包（${lockedStylePack.name} / ${lockedStylePack.id}）`,
      ...(lockedStylePack.artistString ? [`- 画师串：${lockedStylePack.artistString}`] : []),
      ...(lockedStylePack.qualityPrefix ? [`- 质量前缀：${lockedStylePack.qualityPrefix}`] : []),
      ...(lockedStylePack.eraAndMediumTags.length > 0
        ? [`- 时代/媒介标签：${lockedStylePack.eraAndMediumTags.join(', ')}`]
        : []),
      ...(lockedStylePack.negativeGuardUc
        ? [`- 负向护栏：${lockedStylePack.negativeGuardUc}`]
        : []),
      ...(lockedStylePack.naturalLanguageStyleGuide.medium ||
      lockedStylePack.naturalLanguageStyleGuide.lighting
        ? [
            `- 自然语言画风：${[
              lockedStylePack.naturalLanguageStyleGuide.medium,
              lockedStylePack.naturalLanguageStyleGuide.lighting,
              lockedStylePack.naturalLanguageStyleGuide.palette,
            ]
              .filter(Boolean)
              .join(' / ')}`,
          ]
        : []),
    );
  }
  if (recentAssets.length > 0) {
    lines.push('', `### 最近生图成图初稿（${recentAssets.length} 条）`);
    for (const asset of recentAssets) {
      const metaParts = [
        asset.model ? `模型:${asset.model}` : '',
        asset.seed != null ? `Seed:${asset.seed}` : '',
        asset.branchId ? `分支:${asset.branchId}` : '',
      ]
        .filter(Boolean)
        .join(' | ');
      const promptPreview = asset.prompt
        ? asset.prompt.length > 140
          ? `${asset.prompt.slice(0, 139)}…`
          : asset.prompt
        : '(无持久化提示词)';
      lines.push(
        `- \`${asset.assetId}\`${asset.label ? `「${asset.label}」` : ''} (${asset.relativePath})${metaParts ? ` [${metaParts}]` : ''} | 提示词：${promptPreview}`,
      );
    }
  }
}

function formatReadSnapshotOutput(
  snapshot: VisualStudioLiveDraftSnapshot,
  lockedStylePack: VisualStudioLockedStylePackSummary | undefined,
  recentAssets: readonly VisualStudioRecentAssetSummary[],
): string {
  const activeTab: VisualStudioLiveTabSummary | undefined =
    snapshot.tabs.find((t) => t.tabId === snapshot.activeTabId) ?? snapshot.tabs[0];
  const lines: string[] = [
    `## 生图工作台实时草稿（共 ${snapshot.tabs.length} 个标签，当前活跃：${snapshot.activeTabId}）`,
    '',
    '### 标签页列表',
    ...snapshot.tabs.map((tab) => {
      const marker = tab.tabId === snapshot.activeTabId ? ' [当前活跃]' : '';
      const preview =
        tab.positive.length > 80 ? `${tab.positive.slice(0, 79)}…` : tab.positive || '(空)';
      return `- \`${tab.tabId}\`「${tab.title}」${marker} | ${tab.engine} | ${tab.sizeKey} | ${tab.steps}步 | 正向：${preview}`;
    }),
  ];

  if (activeTab) {
    lines.push(
      '',
      `### 当前活跃标签详情（${activeTab.tabId} · ${activeTab.title}）`,
      `- 引擎 / 尺寸 / 步数：${activeTab.engine} / ${activeTab.sizeKey} / ${activeTab.steps} 步${activeTab.seed != null ? ` / Seed ${activeTab.seed}` : ''}`,
      ...(activeTab.activeNodeId ? [`- 演化节点：${activeTab.activeNodeId}`] : []),
      ...(activeTab.parentAssetId
        ? [
            `- 父资产谱系：${activeTab.parentAssetId}${activeTab.branchId ? ` (分支 ${activeTab.branchId})` : ''}`,
          ]
        : []),
      ...(activeTab.sceneAtmosphere ? [`- 场景氛围：${activeTab.sceneAtmosphere}`] : []),
      `- 正向提示词：${activeTab.positive || '(空)'}`,
      `- 负向排除词：${activeTab.negative || '(空)'}`,
    );
    if (activeTab.charPoints && activeTab.charPoints.length > 0) {
      lines.push('- 角色槽位：');
      for (const cp of activeTab.charPoints) {
        lines.push(
          `  - \`${cp.id}\`「${cp.label || cp.id}」(${cp.genderTag}, 坐标 ${cp.x.toFixed(2)}, ${cp.y.toFixed(2)}) DNA: ${cp.dna || '(空)'} | 服饰: ${cp.outfit || '(空)'}`,
        );
      }
    }
  }

  appendStyleAndAssetsSections(lines, lockedStylePack, recentAssets);
  return lines.join('\n');
}

function isShowcaseSandboxError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    err.name === 'ShowcaseSandboxReadonlyError' ||
    err.message.includes('SHOWCASE_SANDBOX_READONLY') ||
    err.message.includes('showcase-sandbox-readonly') ||
    err.message.includes('00000')
  );
}

/**
 * Shell execution handler factory for `studio_prompt_edit`.
 * - Pure in-memory draft mirror read/write — zero disk I/O, zero image generation, zero Anlas billing.
 * - Enforces all 4 gates via `SecurityAndScopeMiddleware` (`sandbox` -> `permission` -> `readContext` -> `ratingTrack`).
 */
export function createStudioPromptEditHandler(deps?: StudioPromptEditHandlerDeps): ToolHandler {
  const mirror = deps?.mirror ?? liveStudioDraftMirror;
  const resolveSessionMode =
    deps?.resolveSessionMode ?? resolveAuthoritativeStudioPromptSessionMode;
  const readLockedStylePack = deps?.readLockedStylePack ?? readLockedStylePackSummaryForProject;
  const readRecentAssets = deps?.readRecentAssets ?? readRecentVisualAssetsForProject;

  return async (ctx): Promise<ToolExecuteResponse> => {
    const rawParams =
      ctx.params && typeof ctx.params === 'object' && !Array.isArray(ctx.params)
        ? (ctx.params as Record<string, unknown>)
        : {};
    const rawTargetChapterId =
      typeof rawParams.targetChapterId === 'string' && rawParams.targetChapterId.trim()
        ? rawParams.targetChapterId.trim()
        : typeof rawParams.chapterId === 'string' && rawParams.chapterId.trim()
          ? rawParams.chapterId.trim()
          : undefined;
    const schemaShape = (studioPromptEditInputSchema as { shape?: Record<string, unknown> }).shape;
    let paramsForParse: unknown = ctx.params;
    if (
      rawTargetChapterId &&
      ctx.params &&
      typeof ctx.params === 'object' &&
      !Array.isArray(ctx.params) &&
      schemaShape &&
      !('targetChapterId' in schemaShape || 'chapterId' in schemaShape)
    ) {
      const { targetChapterId: _t, chapterId: _c, ...rest } = rawParams;
      paramsForParse = rest;
    }
    const parsed = studioPromptEditInputSchema.safeParse(paramsForParse);
    if (!parsed.success) {
      return {
        title: STUDIO_PROMPT_EDIT_TOOL_ID,
        output: `studio_prompt_edit 参数校验失败：${parsed.error.message}`,
        metadata: { ok: false, isError: true, reason: 'invalid-params' },
      };
    }

    const input = parsed.data;
    const action = input.action ?? 'read';
    const operationKind = action === 'read' ? 'read' : 'write';
    const sessionMode = resolveSessionMode(ctx.sessionId, ctx.projectDir);

    try {
      return await runWithSecurityAndScopeMiddleware(
        {
          operationName: `${STUDIO_PROMPT_EDIT_TOOL_ID}:${action}`,
          operationKind,
          projectDir: ctx.projectDir,
          ...(rawTargetChapterId ? { targetChapterId: rawTargetChapterId } : {}),
          ...(ctx.readContext !== undefined
            ? { readContextResolution: { status: 'qualified' as const, context: ctx.readContext } }
            : {}),
          sandboxTarget: { projectDir: ctx.projectDir, projectPath: ctx.projectDir },
          sessionMode,
          input,
        },
        async (_in, scope) => {
          if (action === 'read') {
            const allowAdult = scope.ratingTrack.allowAdult;
            const snapshot = mirror.getSnapshot(ctx.projectDir);
            const lockedStylePack = readLockedStylePack(ctx.projectDir, allowAdult);
            const recentAssets = readRecentAssets(ctx.projectDir, allowAdult, 5);
            if (!snapshot || snapshot.tabs.length === 0) {
              const emptyLines = [
                '当前项目尚未从生图工作台同步实时草稿（作者可能还未打开生图工作台）。可请作者先打开生图工作台，或在执行态使用 action="create_tab" / "patch" 创建协作草稿。',
              ];
              appendStyleAndAssetsSections(emptyLines, lockedStylePack, recentAssets);
              return {
                title: `${STUDIO_PROMPT_EDIT_TOOL_ID}(read)`,
                output: emptyLines.join('\n'),
                metadata: {
                  ok: true,
                  action: 'read',
                  hasLiveSnapshot: false,
                  activeTabId: null,
                  tabs: [],
                  ...(lockedStylePack ? { lockedStylePack } : {}),
                  recentAssets,
                  effectiveRatingTrack: scope.ratingTrack.track,
                },
              };
            }
            const activeTab =
              snapshot.tabs.find((t) => t.tabId === snapshot.activeTabId) ??
              snapshot.tabs[0] ??
              null;
            return {
              title: `${STUDIO_PROMPT_EDIT_TOOL_ID}(read:${snapshot.tabs.length} tabs)`,
              output: formatReadSnapshotOutput(snapshot, lockedStylePack, recentAssets),
              metadata: {
                ok: true,
                action: 'read',
                hasLiveSnapshot: true,
                projectPath: snapshot.projectPath,
                activeTabId: snapshot.activeTabId,
                tabs: snapshot.tabs,
                activeTab,
                ...(lockedStylePack ? { lockedStylePack } : {}),
                recentAssets,
                effectiveRatingTrack: scope.ratingTrack.track,
              },
            };
          }

          const patchFields = buildPatchFields(input);
          if (action === 'patch' && !patchFields && !input.title) {
            return {
              title: `${STUDIO_PROMPT_EDIT_TOOL_ID}(patch)`,
              output:
                'studio_prompt_edit(action="patch") 需要至少提供一个修改字段（positive / addTags / removeTags / negative / sceneAtmosphere / sizeKey / steps / engine / charPointsPatch / title）。',
              metadata: { ok: false, isError: true, reason: 'empty-patch' },
            };
          }

          const payload: VisualStudioDraftPatchPayload = {
            projectPath: ctx.projectDir,
            ...(input.targetTabId !== undefined ? { targetTabId: input.targetTabId } : {}),
            action,
            ...(input.title !== undefined ? { title: input.title } : {}),
            summary: defaultSummaryForAction(input),
            ...(patchFields !== undefined ? { patch: patchFields } : {}),
          };

          const applied = mirror.applyAgentPatch(payload, {
            resolveRatingTrack: () => scope.ratingTrack,
            ...(deps?.sendEvent ? { sendEvent: deps.sendEvent } : {}),
          });

          const { event, activeTab, snapshot } = applied;
          return {
            title: `${STUDIO_PROMPT_EDIT_TOOL_ID}(${action}:${event.targetTabId})`,
            output: [
              `已实时更新生图工作台草稿（未触发付费生图）：${event.summary}`,
              `- 动作：${action} | 标签：\`${activeTab.tabId}\`「${activeTab.title}」（当前共 ${snapshot.tabs.length} 个标签）`,
              `- 引擎 / 尺寸 / 步数：${activeTab.engine} / ${activeTab.sizeKey} / ${activeTab.steps} 步`,
              `- 当前正向提示词：${activeTab.positive || '(空)'}`,
            ].join('\n'),
            metadata: {
              ok: true,
              action,
              patchId: event.patchId,
              appliedAt: event.appliedAt,
              targetTabId: event.targetTabId,
              summary: event.summary,
              tab: activeTab,
              tabCount: snapshot.tabs.length,
              event,
              billedAnlas: 0,
            },
          };
        },
        deps?.resolveRatingTrack ? { resolveRatingTrack: deps.resolveRatingTrack } : undefined,
      );
    } catch (err) {
      if (err instanceof SecurityMiddlewareError && err.code === 'permission-denied') {
        return {
          title: `${STUDIO_PROMPT_EDIT_TOOL_ID}(${action})`,
          output: `当前会话处于「${sessionMode}」模式，仅允许使用 action="read" 查看生图草稿，不能直接修改提示词或标签页。请先请作者切换到「执行（execution）」模式（点击输入框右下角盾牌按钮，或调用 workbench_request_execution 请求执行授权）后再重试。`,
          metadata: {
            ok: false,
            isError: true,
            reason: 'workbench-execution-required',
            currentMode: sessionMode,
          },
        };
      }
      if (isShowcaseSandboxError(err)) {
        return {
          title: `${STUDIO_PROMPT_EDIT_TOOL_ID}(${action})`,
          output: '00000 示范书为只读沙盒，严禁通过 AI 工具修改生图提示词草稿。',
          metadata: {
            ok: false,
            isError: true,
            reason: 'showcase-sandbox-readonly',
          },
        };
      }
      if (err instanceof LiveStudioDraftMirrorError) {
        return {
          title: `${STUDIO_PROMPT_EDIT_TOOL_ID}(${action})`,
          output: err.message,
          metadata: {
            ok: false,
            isError: true,
            reason: err.code,
            ...(err.matchedTag ? { matchedTag: err.matchedTag } : {}),
          },
        };
      }
      throw err;
    }
  };
}

export const studioPromptEditHandler: ToolHandler = createStudioPromptEditHandler();
