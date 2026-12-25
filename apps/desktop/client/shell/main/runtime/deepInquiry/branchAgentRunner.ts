import { randomUUID } from 'node:crypto';
import type { AssistantMessage, Message, Tool } from '@earendil-works/pi-ai';
import {
  TOOL_DISCOVERY_ALIASES,
  createAgentPathologyGuards,
  projectToolSpecForNative,
  registerBuiltinTools,
  registry,
} from '@closure/desktop-agent';
import {
  isCliProtocol,
  isLegacyScatteredReadTool,
  isToolAllowedInShadowBranch,
  type DeepInquiryRoleModels,
  type EffectiveRatingTrack,
  type GenerationMessage,
  type PiNativeHistoryMessage,
  type TextGenerationResponse,
  type ToolFunction,
} from '@closure/shared-contracts';
import type { handleGenerateText } from '../../ipc/modelGatewayIpc';
import type {
  ShadowToolExecutionInput,
  ShadowToolExecutionResult,
} from '../../ipc/shadowToolExecution';
import { getLogger } from '@closure/shell-core/logger';
import { foldBranchMessagesSteppedInPlace } from '@closure/creative-domains/runtime/deepInquiryKvHelpers';
import type { ChatgptPlanBindingRef } from '@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting';
import { renderGenerationMessageText } from '@closure/pi-runtime-host/runtime/piDurable/slotOneShotSupport';
import {
  commitShadowTreeToProjectBranch,
  computeGitBlobOid,
  readCommitFileMap,
  readWorkingTreeTrackedFileMap,
} from '@closure/creative-domains/runtime/deepInquiry/branchGitPlumbing';
import {
  handleBranchSkillTool,
  resolveBranchKnowledgeParity,
  type BranchKnowledgeParitySnapshot,
} from '@closure/creative-domains/runtime/deepInquiry/branchKnowledgeParity';
import { readBranchJournal, updateShadowWorkspaceHeadCommit } from '@closure/creative-domains/runtime/deepInquiry/branchShadowWorkspace';
import {
  budgetBranchSystemPrompt,
  guardAcpPromptPayload,
  trimMarkdownCardBySections,
} from '@closure/creative-domains/runtime/deepInquiry/deepInquiryPromptGuard';
import {
  DynamicRequestLeaseTracker,
  estimateTextTokens,
  resolveInquiryRoleAssignment,
} from '@closure/creative-domains/runtime/deepInquiry/modelDriver';
import { buildBranchWriterUserPrompt } from './readingMarkdownHelpers';
import type { DeepInquirySqliteStore } from '@closure/creative-domains/runtime/deepInquiry/sqliteStore';

// DeepInquiry Shadow Branch Agent multi-turn writer with isolated workspace and incremental Git commits.
export const DEFAULT_BRANCH_WRITER_MAX_TURNS = 24;
const COMMIT_MILESTONE_EVERY_N_MUTATIONS = 3;
const MAX_TOOL_OUTPUT_CHARS = 16_000;

const SHADOW_BRANCH_LEVEL1_SET = new Set<string>(
  'recall_story read_chapters inspect_world inspect_plot inspect_atlas search_craft discover_tools skill skill_resource_list skill_resource_read parse_document analyze_image query_world_tables card_schema_read web_search wiki_search wiki_read web_fetch render_page workbench_read_draft workbench_discover_drafts'.split(
    ' ',
  ),
);

const BRANCH_READONLY_TOOLS = new Set<string>([
  ...SHADOW_BRANCH_LEVEL1_SET,
  ...'workbench_read workbench_read_discussion query_app_help list_stale_fields delete_impact_preview'.split(
    ' ',
  ),
]);

const DOMAIN_RULES = [
  [
    'cocreation',
    /^(draw_variants|safe_entity_rename|card_board_|deep_inquiry_|workbench_plan_discussion|dispatch_council_member|consult_plot_council)/,
  ],
  ['atlas', /^atlas_/],
  ['visual_media', /(visual|image|media_|video_fetch|studio_prompt_edit)/],
  [
    'research',
    /^(web_|wiki_|browser_|render_page|parse_document|dispatch_researcher|request_deep_research|research_|promote_research_cache)/,
  ],
  [
    'writing',
    /^(chapter_|rewrite_passage|sync_chapter_state|review_existing_chapter|run_audit_rescue|configure_writing_style|request_style_input|dispatch_style_analyzer|start_batch|batch_status|end_batch|set_participation_gear|materialize_chapter_summary|record_episode_mentions|degrade_episode_mentions|save_craft_doc|record_author_opinion)/,
  ],
  [
    'plot_structure',
    /^(outline_|overview_|episode_outlines_|scene_graph_|promise_ledger_|arc_ledger_|record_arc_audit|growth_curve_|pacing_curve_|emotion_curve_|story_decisions_|genre_contract_|creative_brief_|creative_preferences_|review_episode_batch|dispatch_story_planner|dispatch_episode_planner|feedback_ledger_|screenwriting_blueprint_commit)/,
  ],
  [
    'world_settings',
    /^(asset_cards_|setting_md_|card_schema_|relationship_graph_|world_table_|write_world_events|amend_world_state|request_world_amendment|info_release_map_|story_sync_apply|memory_update|list_stale_fields|dismiss_stale_fields|author_profile_update|query_world_tables|card_schema_read)/,
  ],
  [
    'workflow_git',
    /^(git_|propose_|delete_impact_preview|write_file|skill|end_methodology|spawn_agent|bg_task|workbench_|query_app_help)/,
  ],
] as const;
type ShadowDisclosureDomain = (typeof DOMAIN_RULES)[number][0];

export interface BranchWriterToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: string | Record<string, unknown>;
}

export interface BranchWriterModelTurnInput {
  readonly messages: readonly GenerationMessage[];
  readonly tools: readonly ToolFunction[];
  readonly maxTokens?: number;
  readonly temperature?: number;
  readonly signal?: AbortSignal;
  readonly turnIndex: number;
}

export interface BranchWriterModelTurnOutput {
  readonly text: string;
  readonly toolCalls?: readonly BranchWriterToolCall[];
  readonly reasoning?: string;
  readonly reasoningSignature?: string;
  readonly finishReason?: string;
  readonly usage?: TextGenerationResponse['usage'];
}
export type BranchWriterModelTurnDriver = (
  i: BranchWriterModelTurnInput,
) => Promise<BranchWriterModelTurnOutput>;
export type ShadowBranchToolExecutor = (
  i: ShadowToolExecutionInput,
) => Promise<ShadowToolExecutionResult>;
export interface RunDeepInquiryBranchWriterInput {
  readonly runId: string;
  readonly mainProjectPath: string;
  readonly shadowWorkspacePath: string;
  readonly branchName: string;
  readonly baseCommitOid: string;
  readonly parentCommitOid?: string;
  readonly effectiveRatingTrack: EffectiveRatingTrack;
  readonly targetChapterId?: string;
  readonly goal: string;
  readonly synthesizedFindingsMarkdown: string;
  readonly canonicalRulingsMarkdown?: string;
  readonly userInstructions?: readonly string[];
  readonly roleModels?: DeepInquiryRoleModels;
  readonly asOfEpisodeId?: string;
  readonly maxTurns?: number;
  readonly softContextTokenThreshold?: number;
  readonly initialExpandedToolIds?: readonly string[];
  readonly signal?: AbortSignal;
  readonly leaseTracker?: DynamicRequestLeaseTracker;
  readonly store?: DeepInquirySqliteStore;
  readonly modelTurnDriver?: BranchWriterModelTurnDriver;
  readonly toolExecutor?: ShadowBranchToolExecutor;
  readonly knowledgeOverride?: BranchKnowledgeParitySnapshot;
  readonly bundledSkillsDirs?: readonly string[];
  readonly globalHindsightDbPath?: string;
}

export interface BranchWriterRunResult {
  readonly status: 'completed' | 'empty' | 'aborted' | 'failed';
  readonly commitCount: number;
  readonly headCommitOid: string;
  readonly changedPaths: readonly string[];
  readonly journalOpCount: number;
  readonly turnsUsed: number;
  readonly summary: string;
  readonly error?: string;
}

const ensureBuiltinToolsRegistered = (): void => {
  if (registry.all().length === 0) registerBuiltinTools();
};

const classifyShadowToolDomain = (toolId: string): ShadowDisclosureDomain =>
  DOMAIN_RULES.find(([, re]) => re.test(toolId))?.[0] ?? 'workflow_git';

function toToolFunction(tool: ReturnType<typeof registry.all>[number]): ToolFunction {
  const s = projectToolSpecForNative(tool);
  return {
    type: 'function',
    function: { name: s.id, description: s.description, parameters: s.parametersJson },
  };
}

function isShadowBranchToolPermitted(toolId: string): boolean {
  const c = typeof toolId === 'string' ? toolId.trim() : '';
  return Boolean(
    c && !/^browser_/i.test(c) && !isLegacyScatteredReadTool(c) && isToolAllowedInShadowBranch(c),
  );
}

/** Returns ALL public Closure tools allowed inside a shadow branch (strictly excludes all forbidden, browser_*, & retired tools). */
export function listAllowedShadowBranchTools(): ToolFunction[] {
  ensureBuiltinToolsRegistered();
  return registry
    .all()
    .filter((t) => isShadowBranchToolPermitted(t.id))
    .map(toToolFunction);
}

/** Builds active L1 + expanded L2 tool schemas; strictly guarantees zero forbidden tools are ever advertised. */
export function buildShadowBranchToolSchemas(
  expandedToolIds?: ReadonlySet<string>,
): ToolFunction[] {
  ensureBuiltinToolsRegistered();
  return registry
    .all()
    .filter(
      (t) =>
        isShadowBranchToolPermitted(t.id) &&
        (SHADOW_BRANCH_LEVEL1_SET.has(t.id) || expandedToolIds?.has(t.id)),
    )
    .map(toToolFunction);
}

function handleShadowDiscoverTools(
  args: Record<string, unknown>,
  expandedToolIds: Set<string>,
): { ok: boolean; output: string; expandedCount: number } {
  ensureBuiltinToolsRegistered();
  const allowedTools = registry.all().filter((t) => isShadowBranchToolPermitted(t.id));
  const allowedById = new Map(allowedTools.map((t) => [t.id, t]));
  const req = Array.isArray(args.toolIds)
    ? args.toolIds
        .filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        .map((x) => x.trim())
    : [];
  const forbiddenIds = req.filter((id) => !isShadowBranchToolPermitted(id));
  const validIds = req.filter((id) => allowedById.has(id));
  const unknownIds = req.filter((id) => isShadowBranchToolPermitted(id) && !allowedById.has(id));

  let expandedCount = 0;
  const loadedBlocks = validIds.map((id) => {
    if (!expandedToolIds.has(id)) {
      expandedToolIds.add(id);
      expandedCount += 1;
    }
    const s = projectToolSpecForNative(allowedById.get(id)!);
    return `### ${s.id} (${classifyShadowToolDomain(s.id)})\n${s.description}\n\`\`\`json\n${JSON.stringify(s.parametersJson)}\n\`\`\``;
  });

  const rawDomain = typeof args.domain === 'string' ? args.domain.trim() : 'all';
  const query = typeof args.query === 'string' ? args.query.trim().toLowerCase() : '';
  const lines: string[] = [];
  if (validIds.length === 0 || Boolean(query) || (rawDomain !== '' && rawDomain !== 'all')) {
    const matched = allowedTools.filter((t) => {
      if (rawDomain && rawDomain !== 'all' && classifyShadowToolDomain(t.id) !== rawDomain)
        return false;
      if (!query) return true;
      return `${t.id}\n${t.description}\n${TOOL_DISCOVERY_ALIASES[t.id] ?? ''}`
        .toLowerCase()
        .includes(query);
    });
    if (matched.length > 0) {
      lines.push(
        `## Shadow-Allowed Tools (${matched.length})`,
        ...matched
          .sort((a, b) => a.id.localeCompare(b.id))
          .map(
            (t) =>
              `- \`${t.id}\` [${classifyShadowToolDomain(t.id)}]: ${t.description.replace(/\s+/g, ' ').trim().slice(0, 100)}`,
          ),
      );
    }
  }
  if (loadedBlocks.length > 0)
    lines.push('', `## Loaded Tools (${loadedBlocks.length})`, ...loadedBlocks);
  if (forbiddenIds.length > 0)
    lines.push(
      '',
      `> Forbidden in shadow branch workspace (never exposed): ${forbiddenIds.join(', ')}`,
    );
  if (unknownIds.length > 0) lines.push('', `> Unknown tool IDs: ${unknownIds.join(', ')}`);
  if (lines.length === 0) lines.push('No matching shadow-allowed tools found.');
  return { ok: true, output: lines.join('\n').trim(), expandedCount };
}

function parseToolArgs(raw: string | Record<string, unknown>): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const p = JSON.parse(raw);
    return p && typeof p === 'object' && !Array.isArray(p) ? (p as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const serializeToolArgs = (raw: string | Record<string, unknown>): string =>
  typeof raw === 'string' ? raw : JSON.stringify(raw ?? {});
const clampToolOutput = (text: string): string =>
  text.length <= MAX_TOOL_OUTPUT_CHARS
    ? text
    : `${text.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n\n[...truncated ${text.length - MAX_TOOL_OUTPUT_CHARS} chars...]`;
const isAbortError = (err: unknown): boolean =>
  (err instanceof DOMException && err.name === 'AbortError') ||
  (err instanceof Error && (err.name === 'AbortError' || /abort|cancel/i.test(err.message)));

async function hasShadowTreeChangesSinceCommit(params: {
  mainProjectPath: string;
  shadowWorkspacePath: string;
  parentCommitOid: string;
}): Promise<boolean> {
  const [parentFiles, shadowFiles] = await Promise.all([
    readCommitFileMap({
      mainProjectPath: params.mainProjectPath,
      commitOid: params.parentCommitOid,
    }),
    readWorkingTreeTrackedFileMap(params.shadowWorkspacePath, {
      excludeTopLevelDirs: ['materials'],
      allowBranchJournal: true,
    }),
  ]);
  const prev = new Map(
    [...parentFiles].filter(([k]) => (k.split('/')[0]?.toLowerCase() ?? '') !== 'materials'),
  );
  if (prev.size !== shadowFiles.size) return true;
  for (const [rel, cur] of shadowFiles) {
    const p = prev.get(rel);
    if (!p || p.byteLength !== cur.byteLength || computeGitBlobOid(p) !== computeGitBlobOid(cur))
      return true;
  }
  return false;
}

function collapseBranchMessagesForOneShot(msgs: readonly GenerationMessage[], guardForAcp = false) {
  let system: string | undefined;
  const turns: PiNativeHistoryMessage[] = [];
  for (const m of msgs) {
    if (m.role === 'system' && typeof m.content === 'string')
      system = system ? `${system}\n\n${m.content}` : m.content;
    else if (m.role === 'assistant') turns.push({ role: 'assistant', content: m.content });
    else if (m.role === 'tool')
      turns.push({ role: 'user', content: `[tool:${m.toolCallId}]\n${m.content}` });
    else if (m.role === 'user')
      turns.push({ role: 'user', content: renderGenerationMessageText(m.content) });
  }
  const last = turns.at(-1);
  const raw =
    last?.role === 'user' && typeof last.content === 'string'
      ? { system, history: turns.slice(0, -1), user: last.content }
      : { system, history: turns, user: 'Continue and produce the final summary.' };
  if (!guardForAcp) return raw;
  const g = guardAcpPromptPayload({
    systemPrompt: raw.system ?? '',
    userPrompt: raw.user,
    history: raw.history,
  });
  return { system: g.systemPrompt || undefined, history: g.history ?? [], user: g.userPrompt };
}

type ChatgptBranchHistory = {
  readonly key: string;
  readonly assistants: Map<number, { msg: AssistantMessage; content: string }>;
};
const bindingKeyOf = (b: ChatgptPlanBindingRef): string =>
  `${b.keyId}:${b.connectionId}:${b.registrationId}:${b.modelId}`;

function buildChatgptBranchTurnContext(
  binding: ChatgptPlanBindingRef,
  msgs: readonly GenerationMessage[],
  tools: readonly ToolFunction[],
  state?: ChatgptBranchHistory,
) {
  const sys = msgs.find((m) => m.role === 'system' && typeof m.content === 'string')?.content;
  const piTools: Tool[] = tools.map(({ function: f }) => ({
    name: f.name,
    description: f.description ?? '',
    parameters: f.parameters as unknown as Tool['parameters'],
  }));
  const mkCtx = (messages: Message[]) => ({
    ...(typeof sys === 'string' ? { systemPrompt: sys } : {}),
    messages,
    tools: piTools,
  });
  const replay = (): Message[] | null => {
    if (state?.key !== bindingKeyOf(binding)) return null;
    const out: Message[] = [];
    const pending = new Map<string, string>();
    let hasAsst = false;
    for (const [idx, m] of msgs.entries()) {
      if (m.role === 'system') continue;
      if (m.role === 'assistant') {
        const hit = state.assistants.get(idx);
        if (!hit || hit.content !== m.content || pending.size > 0) return null;
        hasAsst = true;
        for (const b of hit.msg.content) if (b.type === 'toolCall') pending.set(b.id, b.name);
        out.push(hit.msg);
      } else if (m.role === 'tool') {
        const toolName = pending.get(m.toolCallId);
        if (!toolName) return null;
        pending.delete(m.toolCallId);
        out.push({
          role: 'toolResult',
          toolCallId: m.toolCallId,
          toolName,
          content: [{ type: 'text', text: m.content }],
          isError: false,
          timestamp: idx,
        });
      } else {
        if (pending.size > 0) return null;
        out.push({ role: 'user', content: renderGenerationMessageText(m.content), timestamp: idx });
      }
    }
    return hasAsst && pending.size === 0 ? out : null;
  };
  const replayed = replay();
  if (replayed) return { context: mkCtx(replayed), historyBinding: binding };
  const recap = msgs
    .filter((m) => m.role !== 'system')
    .map((m) => `[${m.role}]\n${renderGenerationMessageText(m.content)}`)
    .join('\n\n');
  return { context: mkCtx([{ role: 'user', content: recap || 'Begin.', timestamp: 0 }]) };
}

export function createProductionBranchModelTurnDriver(params: {
  mainProjectPath: string;
  runId: string;
  effectiveRatingTrack?: EffectiveRatingTrack;
  targetChapterId?: string;
  roleModels?: DeepInquiryRoleModels;
  leaseTracker?: DynamicRequestLeaseTracker;
}): BranchWriterModelTurnDriver {
  let chatgptState: ChatgptBranchHistory | undefined;
  return async (turnInput) => {
    const a = resolveInquiryRoleAssignment(
      'synthesis',
      params.roleModels,
      false,
      undefined,
      params.mainProjectPath,
    );
    let leaseId: string | undefined;
    if (params.leaseTracker) {
      const r = params.leaseTracker.reserve({
        category: 'leader',
        estimatedInputTokens: estimateTextTokens(
          JSON.stringify(turnInput.messages).slice(0, 120_000),
        ),
        requestedMaxOutputTokens: turnInput.maxTokens ?? 4096,
      });
      if (!r.ok)
        throw new Error(`Soft token ceiling reached (${r.usedTokens}/${r.softCeilingTokens})`);
      leaseId = r.leaseId;
    }
    try {
      const sessionKey = `di-branch:${params.runId}`;
      const maxTokens = turnInput.maxTokens ?? 8192;
      const meta = {
        lane: 'background' as const,
        taskType: 'deep-inquiry-branch-writer',
        sessionKey,
        cacheControl: true,
      };
      const targetChapterOpt = params.targetChapterId
        ? { targetChapterId: params.targetChapterId }
        : {};
      let res: Awaited<ReturnType<typeof handleGenerateText>>;
      if (isCliProtocol(a.resolved.protocol) || turnInput.tools.length === 0) {
        const { runUnifiedSlotOneShot } = await import('@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting');
        res = await runUnifiedSlotOneShot({
          projectPath: params.mainProjectPath,
          source: 'deep-inquiry-branch',
          invocationKey: `${sessionKey}:t${turnInput.turnIndex}`,
          explicitRef: a.ref,
          fallbacks: a.fallbacks,
          ...collapseBranchMessagesForOneShot(
            turnInput.messages,
            a.resolved.protocol === 'antigravity-cli',
          ),
          maxOutputTokens: maxTokens,
          temperature: turnInput.temperature,
          ...meta,
          ...(params.effectiveRatingTrack
            ? { effectiveRatingTrack: params.effectiveRatingTrack }
            : {}),
          ...targetChapterOpt,
          safetyRefusalFallback: true,
          abortSignal: turnInput.signal,
        });
      } else if (a.resolved.protocol === 'openai-chatgpt') {
        const { dispatchDirectChatgptPlanAttempt } = await import(
          '@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting'
        );
        const idx = turnInput.messages.length;
        res = await dispatchDirectChatgptPlanAttempt({
          ref: a.ref,
          abortSignal: turnInput.signal,
          buildContext: (b) =>
            buildChatgptBranchTurnContext(b, turnInput.messages, turnInput.tools, chatgptState),
          onAssistantMessage: (b, msg) => {
            const key = bindingKeyOf(b);
            if (chatgptState?.key !== key) chatgptState = { key, assistants: new Map() };
            const content = msg.content
              .flatMap((x) => (x.type === 'text' ? [x.text] : []))
              .join('');
            chatgptState.assistants.set(idx, { msg, content });
          },
        });
      } else {
        const lastMsg = turnInput.messages.at(-1);
        const userInput =
          lastMsg && 'content' in lastMsg
            ? renderGenerationMessageText(lastMsg.content).slice(0, 2000)
            : '';
        const { handleGenerateText: gwGenerateText } = await import('../../ipc/modelGatewayIpc');
        res = await gwGenerateText(
          {
            ref: a.ref,
            ...(a.fallbacks ? { fallbacks: a.fallbacks } : {}),
            request: {
              model: a.resolved.modelId,
              messages: [...turnInput.messages],
              tools: [...turnInput.tools],
              maxTokens,
              ...(turnInput.temperature !== undefined
                ? { temperature: turnInput.temperature }
                : {}),
              ...meta,
            },
          },
          turnInput.signal,
          undefined,
          undefined,
          {
            projectPath: params.mainProjectPath,
            scene: 'deep_inquiry',
            roleId: 'deep_researcher',
            ...targetChapterOpt,
            sceneContext: { userInput },
          },
        );
      }
      if (leaseId && params.leaseTracker)
        params.leaseTracker.settle(
          leaseId,
          res.usage?.totalTokens ?? estimateTextTokens(res.text),
          'leader',
        );
      return res;
    } catch (err) {
      if (leaseId && params.leaseTracker) params.leaseTracker.releaseWithoutCharge(leaseId);
      throw err;
    }
  };
}

export async function runDeepInquiryBranchWriter(
  input: RunDeepInquiryBranchWriterInput,
): Promise<BranchWriterRunResult> {
  const maxTurns = Math.max(
    1,
    Math.min(64, Math.trunc(input.maxTurns ?? DEFAULT_BRANCH_WRITER_MAX_TURNS)),
  );
  const executeTool: ShadowBranchToolExecutor =
    input.toolExecutor ??
    (await import('../../ipc/shadowToolExecution')).executeShadowBranchToolCall;
  const modelDriver: BranchWriterModelTurnDriver =
    input.modelTurnDriver ?? createProductionBranchModelTurnDriver(input);
  let currentHeadOid = input.parentCommitOid ?? input.baseCommitOid;
  let commitCount = 0;
  let journalOpCount = 0;
  let turnsUsed = 0;
  const allChangedPaths = new Set<string>();
  let lastAssistantText = '';

  const makeResult = (
    status: BranchWriterRunResult['status'],
    summary: string,
    error?: string,
  ): BranchWriterRunResult => ({
    status,
    commitCount,
    headCommitOid: currentHeadOid,
    changedPaths: [...allChangedPaths].sort(),
    journalOpCount,
    turnsUsed,
    summary,
    ...(error !== undefined ? { error } : {}),
  });
  const makeAborted = (fallback: string) => makeResult('aborted', lastAssistantText || fallback);
  const persistBranchProgress = async (): Promise<void> => {
    const j = await readBranchJournal(input.shadowWorkspacePath).catch(() => undefined);
    journalOpCount = j?.ops.length ?? journalOpCount;
    if (!input.store?.isOpen()) return;
    try {
      const meta = { headCommitOid: currentHeadOid, commitCount, journalOpCount };
      input.store.updateRunBranchMetadata(input.runId, meta);
    } catch {}
  };
  const commitIfDirty = async (message: string): Promise<boolean> => {
    const base = { ...input, parentCommitOid: currentHeadOid };
    if (!(await hasShadowTreeChangesSinceCommit(base))) return false;
    const committed = await commitShadowTreeToProjectBranch({ ...base, message });
    currentHeadOid = committed.commitOid;
    commitCount += 1;
    for (const p of committed.changedPaths) allChangedPaths.add(p);
    updateShadowWorkspaceHeadCommit(input.shadowWorkspacePath, currentHeadOid);
    await persistBranchProgress();
    return true;
  };

  if (input.signal?.aborted) return makeAborted('Shadow branch writer aborted before start.');

  let knowledge: BranchKnowledgeParitySnapshot;
  try {
    knowledge = input.knowledgeOverride ?? (await resolveBranchKnowledgeParity(input));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return makeResult('failed', 'Failed to assemble shadow branch knowledge parity context.', msg);
  }
  const expandedToolIds = new Set<string>(
    (input.initialExpandedToolIds ?? []).filter((id) => isShadowBranchToolPermitted(id)),
  );
  const guards = createAgentPathologyGuards({
    repeatedToolCall: { warnThreshold: 3, haltThreshold: 5 },
    textRepetition: { similarityThreshold: 0.85, consecutiveThreshold: 2 },
    finalizationReserve: { softRatio: 0.8, hardRatio: 0.92 },
    noProgress: { maxStallRounds: 3 },
  });

  const buildSystem = () =>
    budgetBranchSystemPrompt(
      `你是 Closure DeepInquiry 影子分支落地主笔（Shadow Branch Agent Writer）。\n你当前工作在隔离的 Git 影子分支 \`${input.branchName}\`（尺度轨：\`${input.effectiveRatingTrack}\`），全部编辑只写入影子工作区并提交至分支，绝不触碰主线工作树。\n\n## 执行纪律\n1. 你拥有与 Leader 100% 齐平的技能库、\`craft-kb\`、只读 \`materials/\`、Hindsight 偏好、写作规则与作品基线。\n2. 先按需调用 \`discover_tools\` 展开写入工具（如 \`outline_update\`、\`asset_cards_update\`、\`scene_graph_update\`、\`screenwriting_blueprint_commit\`、\`setting_md_update\`、\`atlas_edit\`、\`world_table_define\`、\`world_table_mutate\`、\`record_author_opinion\`、\`write_file\`），再用真实工具落地改动。\n3. 严禁修改 \`chapters/\` 正文或只读 \`materials/\`；不得调用被禁用的写章/抽卡/提问/递归工具。\n4. 全部改动完成后停止调用工具，输出精简 Markdown 落地摘要。`,
      knowledge.assembledSystemContextMarkdown,
    );
  const messages: GenerationMessage[] = [
    { role: 'system', content: buildSystem() },
    { role: 'user', content: buildBranchWriterUserPrompt(input, trimMarkdownCardBySections) },
  ];
  let pendingMutations = 0;

  try {
    for (let turn = 1; turn <= maxTurns; turn += 1) {
      if (input.signal?.aborted) return makeAborted('Shadow branch writer aborted.');
      const reserve = guards.finalizationReserve.observe({
        usedSteps: turn - 1,
        maxSteps: maxTurns,
      });
      if (reserve.newlyEntered && reserve.instruction)
        messages.push({ role: 'user', content: reserve.instruction });
      turnsUsed = turn;
      foldBranchMessagesSteppedInPlace(
        messages,
        input.softContextTokenThreshold
          ? { softTokenThreshold: input.softContextTokenThreshold }
          : undefined,
      );
      const turnOutput = await modelDriver({
        messages,
        tools: buildShadowBranchToolSchemas(expandedToolIds),
        maxTokens: 8192,
        signal: input.signal,
        turnIndex: turn,
      });
      if (turnOutput.text.trim()) lastAssistantText = turnOutput.text.trim();
      const wireToolCalls = (turnOutput.toolCalls ?? []).map((tc, idx) => ({
        id: tc.id || `call-${turn}-${idx + 1}-${randomUUID().slice(0, 6)}`,
        name: tc.name,
        arguments: serializeToolArgs(tc.arguments),
      }));
      messages.push({
        role: 'assistant',
        content: turnOutput.text ?? '',
        ...(wireToolCalls.length ? { toolCalls: wireToolCalls } : {}),
        ...(turnOutput.reasoning ? { reasoning_content: turnOutput.reasoning } : {}),
        ...(turnOutput.reasoningSignature
          ? { reasoningSignature: turnOutput.reasoningSignature }
          : {}),
      });
      const repVerdict = guards.textRepetition.check(turnOutput.text ?? '');
      if (wireToolCalls.length === 0) break;

      let hasArtifacts = false;
      let hasOutcome = false;
      let hasTransition = false;
      const pushTool = (toolCallId: string, content: string) =>
        messages.push({ role: 'tool', toolCallId, content });

      for (const tc of wireToolCalls) {
        if (input.signal?.aborted)
          return makeAborted('Shadow branch writer aborted during tool execution.');
        const parsedArgs = parseToolArgs(tc.arguments);
        if (!isShadowBranchToolPermitted(tc.name)) {
          pushTool(
            tc.id,
            `[shadow-tool-forbidden] Tool "${tc.name}" is forbidden in shadow branch workspaces.`,
          );
          continue;
        }
        const repeat = guards.repeatedToolCall.record(tc.name, parsedArgs);
        if (repeat.status === 'halt_tool') {
          pushTool(tc.id, repeat.message ?? `Halted repeated call to "${tc.name}".`);
          continue;
        }
        let outputText: string;
        let ok = false;
        let mutating = false;
        if (tc.name === 'discover_tools') {
          const d = handleShadowDiscoverTools(parsedArgs, expandedToolIds);
          ok = d.ok;
          outputText = d.output;
          hasOutcome = true;
          if (d.expandedCount > 0) hasTransition = true;
        } else if (
          tc.name === 'skill' ||
          tc.name === 'skill_resource_list' ||
          tc.name === 'skill_resource_read'
        ) {
          const sr = await handleBranchSkillTool(knowledge.skillCatalog, tc.name, parsedArgs);
          ok = sr.ok;
          outputText = sr.output;
          if (sr.ok) {
            hasOutcome = true;
            hasTransition = true;
          }
        } else {
          if (!SHADOW_BRANCH_LEVEL1_SET.has(tc.name)) expandedToolIds.add(tc.name);
          const r = await executeTool({
            shadowWorkspacePath: input.shadowWorkspacePath,
            toolName: tc.name,
            args: parsedArgs,
            signal: input.signal,
          });
          ok = r.ok;
          outputText = r.output || (r.ok ? 'OK' : `Blocked: ${r.blockedReason ?? 'error'}`);
          if (r.ok) {
            hasOutcome = true;
            if (!BRANCH_READONLY_TOOLS.has(tc.name) || Boolean(r.journaledOpId)) {
              mutating = true;
              hasArtifacts = true;
              pendingMutations += 1;
            }
          }
        }
        if (repeat.status === 'warn' && repeat.message)
          outputText = `${outputText}\n\n${repeat.message}`;
        pushTool(tc.id, clampToolOutput(outputText));
        if (mutating && ok && pendingMutations >= COMMIT_MILESTONE_EVERY_N_MUTATIONS) {
          await commitIfDirty(`[DeepInquiry] Branch milestone commit (${tc.name}, turn ${turn})`);
          pendingMutations = 0;
        }
      }

      if (repVerdict.status === 'repetition_detected' && repVerdict.message)
        messages.push({ role: 'user', content: repVerdict.message });
      const progress = guards.noProgress.recordRound({
        hasNewArtifacts: hasArtifacts,
        hasNewToolOutcome: hasOutcome,
        hasStateTransition: hasTransition,
      });
      if (progress.status === 'stalled') {
        getLogger().warn(
          { runId: input.runId, turn, stallRounds: progress.stallRounds },
          'deep-inquiry: branch writer halted by NoProgressGuard',
        );
        break;
      }
      if (reserve.shouldForceFinalize) break;
    }
    if (input.signal?.aborted)
      return makeAborted('Shadow branch writer aborted before final commit.');
    await commitIfDirty(`[DeepInquiry] Finalize shadow branch changes (${input.runId})`);
    await persistBranchProgress();
    const isEmpty = commitCount === 0 && journalOpCount === 0;
    const defMsg = isEmpty
      ? '影子分支未产生文件或状态变更。'
      : `已在分支 ${input.branchName} 提交 ${commitCount} 次（涉及 ${allChangedPaths.size} 个文件，${journalOpCount} 条状态日志）。`;
    return makeResult(isEmpty ? 'empty' : 'completed', lastAssistantText || defMsg);
  } catch (err) {
    if (input.signal?.aborted || isAbortError(err))
      return makeAborted('Shadow branch writer aborted.');
    const errMsg = err instanceof Error ? err.message : String(err);
    getLogger().error(
      { runId: input.runId, branchName: input.branchName, err: errMsg },
      'deep-inquiry: shadow branch writer failed',
    );
    return makeResult(
      'failed',
      lastAssistantText || `Shadow branch writer failed: ${errMsg}`,
      errMsg,
    );
  }
}
