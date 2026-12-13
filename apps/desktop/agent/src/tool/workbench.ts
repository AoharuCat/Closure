import {
  WORKBENCH_EXECUTION_QUESTION_PREFIX,
  workbenchRequestSchemas,
  type WorkbenchTarget,
} from '@closure/shared-contracts';
import { defineTool } from './define';
import { executeRemoteTool } from './remote';

const CANONICAL_FIELD_ALIASES: Readonly<Record<string, readonly string[]>> = {
  genre_contract: ['creative_brief', 'world_setting'],
  genre_contract_update: ['creative_brief', 'world_setting'],
  promise_ledger: ['promise_registry'],
  promise_ledger_update: ['promise_registry'],
  arc_ledger: ['arc_registry'],
  arc_ledger_update: ['arc_registry'],
  outline_update: ['outline'],
  overview_update: ['overview'],
  scene_graph_update: ['scene_graph'],
  info_release_map_update: ['info_release_map'],
  emotion_curve_update: ['emotion_curve'],
  growth_curve_update: ['growth_curve'],
  pacing_curve_update: ['pacing_curve'],
  episode_outlines_update: ['episode_outlines'],
  creative_brief_update: ['creative_brief'],
  creative_preferences_update: ['creative_preferences'],
  asset_cards_update: ['asset_cards'],
  story_decisions_update: ['story_decisions'],
  screenwriting_blueprint_commit: [
    'creative_brief',
    'creative_preferences',
    'asset_cards',
    'growth_curve',
    'outline',
    'episode_outlines',
    'scene_graph',
    'info_release_map',
    'story_decisions',
  ],
};

/**
 * 写章工作流（write_chapter）申请执行授权时，一并纳入提交给作者显式批准的写前就绪补齐工具集，
 * 避免作者已点「允许开始」进入执行态写章后，因 PreWriteReadinessValve 需补齐 creative_brief /
 * asset_cards / scene_graph / outline / episode_outlines / writing-rules 而被 workbench-scope-exceeded 卡死。
 * 注意：仅在向作者发出授权申请前规范化 proposed scope，绝不绕过作者确认或修改已签发授权。
 */
export const WRITE_CHAPTER_PREWRITE_REMEDIATION_TOOLS = [
  'creative_brief_update',
  'asset_cards_update',
  'scene_graph_update',
  'outline_update',
  'episode_outlines_update',
  'genre_contract_update',
  'configure_writing_style_and_rules',
  'screenwriting_blueprint_commit',
] as const;

const WORKBENCH_SCOPE_MAX_TOOL_IDS = 100;
const WORKBENCH_SCOPE_MAX_TARGETS = 200;

export function normalizeWorkbenchTargets(targets: readonly WorkbenchTarget[]): WorkbenchTarget[] {
  const out: WorkbenchTarget[] = [];
  const seen = new Set<string>();
  const push = (target: WorkbenchTarget) => {
    if (out.length >= WORKBENCH_SCOPE_MAX_TARGETS) return;
    const key = `${target.domain}:${target.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(target);
  };
  for (const target of targets) {
    if (target.domain === 'field') {
      const mapped = CANONICAL_FIELD_ALIASES[target.id];
      if (mapped) {
        for (const id of mapped) push({ domain: 'field', id });
        continue;
      }
    }
    push(target);
  }
  return out;
}

/**
 * 规范化提交给作者批准的执行授权 scope：
 * 1. 当 scope.toolIds 包含 `write_chapter` 时，将写前就绪补齐工具纳入同一写章工作流授权草案；
 * 2. 为 scope.toolIds 中每个创作字段工具自动补齐对应规范 `field:*`（或 `file:settings/writing-rules.json`）目标，
 *    防止模型误填 `file:project.yaml` 导致获批后仍被 `workbench-scope-exceeded` 拒之门外；
 * 3. 严格遵守 `workbenchScopeSchema` 上限（`toolIds <= 100`, `targets <= 200`）。
 */
export function normalizeWorkbenchScopeForRequest<
  T extends { readonly targets: readonly WorkbenchTarget[]; readonly toolIds: readonly string[] },
>(scope: T): T & { targets: WorkbenchTarget[]; toolIds: string[] } {
  const toolIds: string[] = [];
  const seenTools = new Set<string>();
  const pushTool = (toolId: string) => {
    if (seenTools.has(toolId) || toolIds.length >= WORKBENCH_SCOPE_MAX_TOOL_IDS) return;
    seenTools.add(toolId);
    toolIds.push(toolId);
  };
  for (const toolId of scope.toolIds) pushTool(toolId);
  if (seenTools.has('write_chapter')) {
    for (const remediationTool of WRITE_CHAPTER_PREWRITE_REMEDIATION_TOOLS) {
      pushTool(remediationTool);
    }
  }

  const extraTargets: WorkbenchTarget[] = [];
  for (const toolId of toolIds) {
    const mappedFields = CANONICAL_FIELD_ALIASES[toolId];
    if (mappedFields) {
      for (const fieldId of mappedFields) {
        extraTargets.push({ domain: 'field', id: fieldId });
      }
    } else if (toolId === 'configure_writing_style_and_rules') {
      extraTargets.push({ domain: 'file', id: 'settings/writing-rules.json' });
    } else if (toolId === 'record_author_opinion') {
      extraTargets.push({ domain: 'derived', id: 'hindsight:author-opinions' });
    }
    if (toolId === 'screenwriting_blueprint_commit') {
      extraTargets.push({ domain: 'file', id: 'settings/writing-rules.json' });
      extraTargets.push({ domain: 'derived', id: 'hindsight:author-opinions' });
    }
  }

  const targets = normalizeWorkbenchTargets([...scope.targets, ...extraTargets]);
  return {
    ...scope,
    toolIds,
    targets,
  };
}

export const workbenchExecutionQuestionId = (id: string): string =>
  `${WORKBENCH_EXECUTION_QUESTION_PREFIX}${id}`;
/** Reuses the existing multi-question channel; authority remains the host's native author entry. */
export const workbenchRequestExecutionTool = defineTool({
  id: 'workbench_request_execution',
  description:
    "Ask the author for explicit execution authorization for the current task and wait for their reply; never answer on the author's behalf. " +
    'scope accepts exactly { taskId, goal, targets, toolIds, termination } where goal is a concise description of the execution objective and toolIds lists the requested tool IDs. ' +
    'Canonical target mappings: outline_update->field:outline, overview_update->field:overview, ' +
    'genre_contract_update->field:creative_brief + field:world_setting, scene_graph_update->field:scene_graph, ' +
    'episode_outlines_update->field:episode_outlines, asset_cards_update->field:asset_cards, ' +
    'promise_ledger_update->field:promise_registry, arc_ledger_update->field:arc_registry, ' +
    'growth_curve_update->field:growth_curve, emotion_curve_update->field:emotion_curve, pacing_curve_update->field:pacing_curve, ' +
    'info_release_map_update->field:info_release_map, story_decisions_update->field:story_decisions, ' +
    'creative_brief_update->field:creative_brief, creative_preferences_update->field:creative_preferences, ' +
    'chapter_write/rewrite_passage->chapter:<chapterId>, setting_md_update->setting:<slug>, ' +
    'atlas_edit/atlas_operation->file:maps/atlas.json, memory_update->file:story-memory.yaml. ' +
    'Optionally pass readContextChoice ({ episodeId, selection: { version: 1, hBoundary: "target-chapter" | "whole-book-author-plan", pov: "author" | "reader" | "character", characterSubjectId?: string, storyTime?: integer } }) to bind reading scope at the same time.',
  parameters: workbenchRequestSchemas.requestExecution.omit({ projectPath: true, sessionId: true }),
  async execute(params, ctx) {
    if (!ctx.questionChannel) throw new Error('workbench-question-channel-unavailable');
    const taskId = ctx.nativeTurnReference?.originalRequestId;
    if (!taskId) throw new Error('workbench-question-native-operation-required');
    if (params.readContextChoice) {
      if (!ctx.skillExecutor?.publishReadContextQuestion || !ctx.nativeTurnReference)
        throw new Error('read-context-native-question-unavailable');
      await ctx.skillExecutor.publishReadContextQuestion(
        ctx.sessionId,
        params,
        [params.readContextChoice],
        workbenchExecutionQuestionId(params.id),
        ctx.nativeTurnReference,
      );
    }
    const normalizedScope = normalizeWorkbenchScopeForRequest(params.scope);
    params = {
      ...params,
      scope: {
        ...normalizedScope,
        taskId,
        termination:
          normalizedScope.termination.kind === 'task'
            ? { kind: 'task', taskId }
            : normalizedScope.termination,
      },
    };
    const pending = new AbortController();
    const cancel = () => pending.abort(ctx.abort.reason);
    if (ctx.abort.aborted) cancel();
    else ctx.abort.addEventListener('abort', cancel, { once: true });
    const answered = ctx.questionChannel.register(
      ctx.sessionId,
      {
        questionId: workbenchExecutionQuestionId(params.id),
        question: params.text,
        projectPath: ctx.projectPath,
        createdAt: Date.now(),
      },
      pending.signal,
    );
    try {
      await executeRemoteTool('workbench_request_execution', params, ctx);
      ctx.questionChannel.refresh?.(ctx.sessionId, workbenchExecutionQuestionId(params.id));
      const answer = await answered;
      if (answer.kind === 'aborted')
        return {
          title: 'workbench_request_execution',
          output: '授权问题已中止，没有收到有效作者授权。',
        };
      // A generic question answer cannot grant authority; read the actual native structured state.
      return executeRemoteTool('workbench_read', {}, ctx);
    } finally {
      pending.abort();
      ctx.abort.removeEventListener('abort', cancel);
    }
  },
});
