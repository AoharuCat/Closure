import type { StateCreator } from 'zustand';
import type { SelectionAnchor } from '../types/attachment';
// 9.3 强制选择（W3）：resolveAgentQuestion（提问回传 IPC）+ AuthorQuestionCandidate（候选
// 形态镜像）；ResolveQuestionAnswer 契约单源在 shared-contracts。
import { resolveAgentQuestion, type AuthorQuestionCandidate } from '../api/agent';
import type {
  ResolveQuestionAnswer,
  WorkbenchDiscussionPlanRef,
  ReadOrdinalDomainOptions,
  ReadContextQuestionRef,
  ReadContextChoice,
} from '@closure/shared-contracts';
import { registerProjectReset } from './resetRegistry';
import { normalizePath } from '../utils/paths';
import { isSameCanonicalProjectPath } from './canonicalProjectPath';
import { recoverSelectionAnchorFromMessages, type PassageAnchorMessage } from './passageAnchor';
import { getSessionProject, type AgentRunState } from './agentEvents';
import { useToastStore } from './toastStore';
import { translate } from '../i18n/useI18n';
import { getDesktopBridge } from '../api/callDesktop';

/** Whole-chapter rewrite (existing behaviour). Applied by replacing chapter content wholesale. */
export type ChapterPendingDiff = {
  kind: 'chapter';
  id: string;
  toolId: string;
  /** Unique per tool call — used to match the DiffCard to its own diff. */
  toolCallId?: string;
  fileName: string;
  content: string;
  chapterId?: string;
  /**
   * suggest-mode reject support: the tool already wrote to disk at execution
   * time, so reject must undo that write. `previousContent` is the on-disk text
   * before the write (null when the file was newly created → reject deletes it);
   * `filePath` is the absolute path actually written (set for write_file, whose
   * target isn't under chapters/).
   */
  previousContent?: string | null;
  existedBefore?: boolean;
  filePath?: string;
};

/**
 * Passage-level rewrite. The replacement is NOT applied until accept time, when
 * `originalText` is relocated in the *latest* manuscript text via `anchor`.
 */
export type PassagePendingDiff = {
  kind: 'passage';
  id: string;
  toolId: string;
  sourceType: 'chapter' | 'file';
  chapterId?: string;
  filePath?: string;
  originalText: string;
  replacement: string;
  anchor?: SelectionAnchor;
};

export type PendingDiff = ChapterPendingDiff | PassagePendingDiff;

export type PendingToolConfirm = { callId: string; name: string; input: unknown };

/**
 * 9.3 强制选择互动（task 09-22-e9-3 W3 / design §4）：待答提问视图——agent 包
 * PendingQuestionState 的 UI 投影（去 sessionId/projectPath 路由字段：会话归属在本 slice
 * 键控，项目归属在 agentEvents 的 sessionProject 映射）。multi-slot：agent 通道 questionId
 * 键、同 turn 多问并存（w1-probe T1④），故每会话持数组而非单值。
 */
export type PendingQuestionView = {
  questionId: string;
  question: string;
  candidates?: AuthorQuestionCandidate[];
  discussionPlan?: WorkbenchDiscussionPlanRef;
  ordinalDomains?: ReadOrdinalDomainOptions;
  readContextChoices?: ReadContextChoice[];
  readContextQuestion?: ReadContextQuestionRef;
  createdAt: number;
  nativeRecovery?: {
    kind: string;
    reference?: Record<string, unknown>;
  };
};

/**
 * Historical write-tool catalog retained for legacy diff-card / message-item
 * compatibility and contract tests.
 *
 * NOTE (Wave 10 / S4-P1-6): Live renderer staging into `pendingDiffsBySession`
 * and `pendingToolConfirmBySession` was retired in favor of Native Author Proposals
 * (`workbenchReviewRetirement.behavior.test.ts`); `handleAgentStreamEvent` no longer
 * calls `pushPendingDiff` or `setPendingToolConfirm`. Those retained slice slots are
 * preserved strictly for historical retained-record inspection (`WorkbenchRetainedRecordsView`)
 * and existing passage-diff resolution flows.
 */
export const WRITE_TOOLS = [
  'chapter_write',
  'write_chapter',
  'write_file',
  'outline_update',
  'overview_update',
  'scene_graph_update',
  'rewrite_passage',
  'genre_contract_update',
  'asset_cards_update',
  'setting_md_update',
  'story_sync_apply',
  // Story 2.6: story_decisions_update emits a generic `field_patch` envelope
  // (field 'story_decisions') in suggest mode. It MUST be listed here — the
  // toolId gate at the top of the results loop drops the whole result otherwise
  // (CR-B01: the envelope never reaches PatchReview, the default-mode leader
  // registration path dies silently). Same three-place sync as above.
  'story_decisions_update',
  // Story 8.2: arc_ledger_update emits a generic `field_patch` envelope
  // (field 'arc_registry') in suggest mode — arc beat registration for human
  // review (leader/手 authoring path; the arc-emergence chain node writes with
  // autoApply=true directly). Same three-place sync as above (B01 checklist):
  // shell toolExecution register + agent toolPolicy.DIFF_TOOLS + this list.
  'arc_ledger_update',
  // Story 8.5: the arc-pipeline write trio emits generic `field_patch` envelopes
  // (fields 'growth_curve' / 'pacing_curve' / 'episode_outlines') in suggest
  // mode — arc design + episode outline edits for human review (leader authoring
  // path; autoApply=true in auto mode persists directly). Same three-place sync
  // as above (B01 checklist). Names MUST match the shell registrations
  // character-for-character (B01 was a name-drift miss).
  'growth_curve_update',
  'pacing_curve_update',
  'episode_outlines_update',
  // Story 5.2 backfill (B01 miss found during 8.5 Step 5): emotion_curve_update
  // shipped with a shell handler but no agent-side registration at all — Director's
  // auto-mode allowedTools filter silently dropped it, so auto-mode emotion-target
  // persistence never fired. Same three-place sync as above.
  'emotion_curve_update',
  // Story 8.6: cold-start guidance write duo emits generic `field_patch` envelopes
  // (fields 'creative_brief' / 'creative_preferences') in suggest mode — inspiration
  // record-keeping + working-style preferences for human review (leader authoring
  // path; autoApply=true in auto mode persists directly). Same three-place sync as
  // above. `author_profile_update` is deliberately NOT here — it emits the
  // dedicated `author_profile_patch` envelope (machine-level file, not a creative
  // field), intercepted in AgentMessageItem before the WRITE_TOOLS render branch
  // mirror setting_md_update (agent toolPolicy.ts Story 8.6 note).
  'creative_brief_update',
  // 09-12 子4 W6（bridge Tier 2 面，design §7）：信息释放地图与承诺台账两写工具的
  // field_patch envelope 此前漏登（handler 注释言明 intended 路径 = UI patch-review——
  // 漏登时 suggest 档 envelope 被 toolId 门整条静默丢弃，PatchReview 卡永不出现；HTTP
  // 车道同款潜在断链，bridge Tier 2 面把它们暴露进对话车道后必须可路由）。Same
  // three-place sync as above (B01 checklist)。
  'info_release_map_update',
  'promise_ledger_update',
  'creative_preferences_update',
  // Wave 7 Batch 4C: card schema, relationship graph, custom world system tables, and semantic Git checkpoints.
  // NOTE: `propose_safe_delete`, `propose_chapter_rollback`, and `propose_git_restore` are strictly read-only
  // author-confirmation proposal emitters (`SAFE_DELETE_PROPOSAL_TOOLS`) and are intentionally NOT in `WRITE_TOOLS`.
  'card_schema_update',
  'relationship_graph_update',
  'world_table_define',
  'world_table_mutate',
  'git_create_checkpoint',
  'safe_entity_rename',
  'draw_variants',
  'promote_research_cache',
  'start_batch',
  'end_batch',
];

/** Wave 7 M8/M9: Read-only author-confirmation proposal tools rendered via `SafeDeleteProposalCard`. */
export const SAFE_DELETE_PROPOSAL_TOOLS = [
  'propose_safe_delete',
  'propose_chapter_rollback',
  'propose_git_restore',
] as const;
export type SafeDeleteProposalToolId = (typeof SAFE_DELETE_PROPOSAL_TOOLS)[number];

/** A possible target location for an unresolved passage rewrite. */
export type PassageCandidate = {
  from: number;
  to: number;
  /** Text surrounding the candidate, for UI highlight/preview. */
  excerpt: string;
};

/**
 * Set when an accepted passage diff could not be applied automatically — either
 * the original text was not found (drifted/edited) or it matched multiple spots.
 * The UI (Phase 2) renders candidate highlights and calls `resolvePassageAt`.
 */
export type PendingPassageResolve = {
  diffId: string;
  sourceType: 'chapter' | 'file';
  chapterId?: string;
  filePath?: string;
  originalText: string;
  replacement: string;
  reason: 'not-found' | 'ambiguous';
  candidates: PassageCandidate[];
};

/** Stable empty array so `?? EMPTY_PENDING_DIFFS` keeps selector references stable. */
export const EMPTY_PENDING_DIFFS: PendingDiff[] = [];

/**
 * dogfood T1 Stage 3（design §5.3 / r8）：五单槽 per-session 键控——本 slice 三槽
 * （pendingToolConfirm / pendingDiffs / pendingPassageResolve）改 `Record<sessionId, ...>`。
 *
 * 动机（r8 坑「后台会话确认卡的前台渲染」）：D3 切会话不 abort 后，后台会话的
 * confirm/diff 事件继续到达——单槽会互相顶（A 会话确认卡漏进 B 会话输入区）。键控后
 * 写入按事件 sessionId 落各自键；前台（AgentInput/AgentConfirmCard 等）只渲染**当前
 * 视图会话**（agentSessionId）的键。后台键留存 = 徽标 awaiting_* 数据源 + 切回再现。
 *
 * 动作全部带 sessionId 参数——确认/接受/拒绝按**卡所属会话**发（agentDiffSlice 旧
 * `get().agentSessionId` 硬编码点废弃，r8 设计要点 3）。
 */
export type AgentDiffSlice = {
  pendingDiffsBySession: Record<string, PendingDiff[] | undefined>;
  acceptDiff: (sessionId: string, id: string) => void;
  rejectDiff: (sessionId: string, id: string) => void;

  pendingPassageResolveBySession: Record<string, PendingPassageResolve | undefined>;
  resolvePassageAt: (sessionId: string, diffId: string, chosenIndex: number) => void;
  cancelPassageResolve: (sessionId: string) => void;

  pendingToolConfirmBySession: Record<string, PendingToolConfirm | undefined>;

  /**
   * 9.3 强制选择（W3）：per-session 待答提问（数组 = multi-slot，questionId 键去重 upsert）。
   * 键控纪律 mirror pendingToolConfirmBySession（后台会话的提问落自己的键，切回再现；前台
   * 卡只读当前视图会话的键）。挂起键语义：按 owner 归属跨项目存活（registerProjectReset
   * dropUnattributed 同款），随 clearSessionPending（cancelAgent / deleteAgentSession）清。
   */
  pendingQuestionsBySession: Record<string, PendingQuestionView[] | undefined>;
  /** 提交在途标记（questionId 键——双击防抖 + 提交-解挂竞态窗防重入；提交成功/失败都清）。 */
  submittingQuestionIds: Record<string, true | undefined>;
  /** 事件路由层写入面（agentEvents dispatcher `question_pending` 消费）：questionId 幂等 upsert。 */
  upsertPendingQuestion: (sessionId: string, view: PendingQuestionView) => void;
  /** 事件路由层写入面（`question_resolved` 消费）：answered/aborted 两态均移卡（如实收起）。 */
  removePendingQuestion: (sessionId: string, questionId: string) => void;
  /**
   * 提交作者答案（候选 index / 自写文本；契约 ResolveQuestionAnswer）：条件乐观翻转
   * （CR-1 批 B / D15——仅当该会话已有活路 run 态才翻 running，mirror confirmPendingTool）
   * → resolveAgentQuestion IPC → 成功本地移卡（resolved 事件幂等兜底）；无活 run 或 fallback
   * 响应（重启兜底：答案落会话历史）→ 不翻 + 引导 toast。失败回滚 + 保卡可重试 + toast
   * （mirror CR-T1-028 回滚纪律）。
   */
  submitQuestionAnswer: (
    sessionId: string,
    questionId: string,
    answer: ResolveQuestionAnswer,
  ) => void;

  /** 事件路由层写入面（agentEvents dispatcher 消费）：append diff / set confirm。 */
  pushPendingDiff: (sessionId: string, diff: PendingDiff) => void;
  setPendingToolConfirm: (sessionId: string, value: PendingToolConfirm | null) => void;
  /** 清某会话全部三槽（deleteAgentSession / cancelAgent 用）。 */
  clearSessionPending: (sessionId: string) => void;
};

type Deps = AgentDiffSlice & {
  agentSessionId: string | null;
  activeSessionRunning: boolean;
  /** per-session run 态（agentSessionSlice）——submitQuestionAnswer 的活路 run 判据读它。 */
  agentRunStates: Record<string, AgentRunState>;
  /** agentSessionSlice 的 run 态写入面——确认/拒绝后 run 续跑（原 agentLoading:true 键控版）。 */
  setAgentRunState: (
    sessionId: string,
    patch: { phase?: 'running' | 'idle' | 'error'; projectPath?: string; activity?: string },
  ) => void;
  openFiles: { path: string; content: string }[];
  updateFileContent: (path: string, content: string) => void;
  saveFile: (path: string) => Promise<boolean>;
  openFile: (
    path: string,
    name: string,
    content: string,
    options?: { kind?: 'text' | 'image' | 'docx' },
  ) => void;
  closeFilesUnder?: (pathOrDir: string) => void;
  currentProject: { path?: string } | null;
  novelChapters: { id: string; sections: { contentFile: string }[] }[];
  refreshWordCount?: () => Promise<void>;
  agentMessages: PassageAnchorMessage[];
};

/**
 * Resolve the on-disk manuscript file for a chapter. The canonical layout is
 * `chapters/<chapterId>.md` (see chapterWriteHandler); when the project document
 * records an explicit `contentFile` for the chapter we honour that instead.
 * Returns an absolute, normalized path, or null if it can't be resolved.
 */
function resolveChapterFilePath(
  state: Deps,
  chapterId: string | undefined,
  fileName: string | undefined,
): string | null {
  const projectPath = state.currentProject?.path;
  if (!projectPath) return null;

  if (chapterId) {
    const meta = state.novelChapters.find((c) => c.id === chapterId);
    const contentFile = meta?.sections?.[0]?.contentFile;
    if (contentFile) return normalizePath(`${projectPath}/${contentFile}`);
    return normalizePath(`${projectPath}/chapters/${chapterId}.md`);
  }
  if (fileName) {
    // fileName is a bare manuscript name like "chapter-01.md".
    return normalizePath(`${projectPath}/chapters/${fileName}`);
  }
  return null;
}

/**
 * Resolve a passage/file path to an absolute normalized form for tab lookup.
 * Models and tool metadata often pass project-relative paths (`chapters/x.md`)
 * or Windows backslashes; open tabs always store absolute forward-slash paths.
 */
function resolveFileTabPath(state: Deps, filePath: string | undefined): string | null {
  if (!filePath) return null;
  const normalized = normalizePath(filePath);
  if (/^[a-zA-Z]:\//.test(normalized) || normalized.startsWith('/')) {
    return normalized;
  }
  const projectPath = state.currentProject?.path;
  if (!projectPath) return normalized;
  return normalizePath(`${projectPath}/${normalized.replace(/^\.\//, '')}`);
}

function findOpenFileByPath(
  state: Deps,
  filePath: string | undefined,
): { path: string; content: string } | undefined {
  const abs = resolveFileTabPath(state, filePath);
  if (!abs) return undefined;
  const exact = state.openFiles.find((f) => normalizePath(f.path) === abs);
  if (exact) return exact;
  return state.openFiles.find((f) => isSameCanonicalProjectPath(f.path, abs));
}

/**
 * Read a chapter's latest content from its open tab, if any. Passage relocation
 * needs the current in-editor text; when the chapter file isn't open there is no
 * in-memory copy to relocate against (returns undefined → caller drops the diff).
 */
function readChapterContent(state: Deps, chapterId: string | undefined): string | undefined {
  const filePath = resolveChapterFilePath(state, chapterId, undefined);
  if (!filePath) return undefined;
  return findOpenFileByPath(state, filePath)?.content;
}

/**
 * Persist whole-chapter content to its `.md` file (the manuscript source of
 * truth). If the file is already open as a tab, route through the tab so the
 * editor view stays in sync; otherwise write straight to disk.
 */
function persistChapterContent(state: Deps, filePath: string, content: string): void {
  const openTab = findOpenFileByPath(state, filePath);
  const tabPath = openTab ? normalizePath(openTab.path) : filePath;
  if (openTab) {
    state.updateFileContent(tabPath, content);
    void state.saveFile(tabPath);
    return;
  }
  const fileName = filePath.slice(filePath.lastIndexOf('/') + 1);
  // Open the tab with the new content and save it — this both persists to disk
  // and surfaces the change to the user (matching how an open file would behave).
  state.openFile(filePath, fileName, content, { kind: 'text' });
  void state.saveFile(filePath);
  void state.refreshWordCount?.();
}

// ── passage relocation helpers ──

type TextRange = { from: number; to: number };

function findExactOccurrenceRanges(haystack: string, needle: string): TextRange[] {
  const out: TextRange[] = [];
  if (!needle) return out;
  let from = 0;
  for (;;) {
    const idx = haystack.indexOf(needle, from);
    if (idx === -1) break;
    out.push({ from: idx, to: idx + needle.length });
    from = idx + 1;
  }
  return out;
}

function normalizeLineEndingsWithMap(text: string): {
  text: string;
  starts: number[];
  ends: number[];
} {
  const chars: string[] = [];
  const starts: number[] = [];
  const ends: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\r') {
      chars.push('\n');
      starts.push(i);
      if (text[i + 1] === '\n') {
        ends.push(i + 2);
        i++;
      } else {
        ends.push(i + 1);
      }
      continue;
    }
    chars.push(ch);
    starts.push(i);
    ends.push(i + 1);
  }
  return { text: chars.join(''), starts, ends };
}

function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n?/g, '\n');
}

/**
 * Collapse paragraph separators so TipTap `textBetween(..., '\n')` (single \n
 * between blocks) can match markdown source which uses blank lines (`\n\n`).
 * Maps each character in the collapsed string back to the original index range.
 */
function normalizeParagraphBreaksWithMap(text: string): {
  text: string;
  starts: number[];
  ends: number[];
} {
  const chars: string[] = [];
  const starts: number[] = [];
  const ends: number[] = [];
  let i = 0;
  while (i < text.length) {
    if (text[i] === '\n') {
      // Collapse runs of blank lines (optionally with spaces) into a single \n.
      let j = i;
      while (j < text.length && (text[j] === '\n' || text[j] === ' ' || text[j] === '\t')) {
        if (text[j] === '\n') j++;
        else {
          // trailing spaces on a blank line
          let k = j;
          while (k < text.length && (text[k] === ' ' || text[k] === '\t')) k++;
          if (text[k] === '\n') j = k + 1;
          else break;
        }
      }
      if (j > i + 1) {
        chars.push('\n');
        starts.push(i);
        ends.push(j);
        i = j;
        continue;
      }
    }
    chars.push(text[i]);
    starts.push(i);
    ends.push(i + 1);
    i++;
  }
  return { text: chars.join(''), starts, ends };
}

function comparableText(text: string): string {
  return normalizeLineEndings(text).replace(/\s+/g, '').trim();
}

function findMappedRanges(
  haystack: string,
  needle: string,
  normalize: (text: string) => { text: string; starts: number[]; ends: number[] },
): TextRange[] {
  const normalizedNeedle = normalize(needle).text;
  if (!normalizedNeedle) return [];
  // Skip when already identical and exact search would find it (caller handles exact first).
  if (normalizedNeedle === needle && haystack.indexOf(needle) !== -1) return [];

  const normalizedHaystack = normalize(haystack);
  if (normalizedHaystack.text === haystack && normalizedNeedle === needle) return [];

  const out: TextRange[] = [];
  let from = 0;
  for (;;) {
    const idx = normalizedHaystack.text.indexOf(normalizedNeedle, from);
    if (idx === -1) break;
    const endIdx = idx + normalizedNeedle.length - 1;
    const originalFrom = normalizedHaystack.starts[idx];
    const originalTo = normalizedHaystack.ends[endIdx];
    if (originalFrom != null && originalTo != null) {
      out.push({ from: originalFrom, to: originalTo });
    }
    from = idx + 1;
  }
  return out;
}

function findLineEndingNormalizedRanges(haystack: string, needle: string): TextRange[] {
  return findMappedRanges(haystack, needle, normalizeLineEndingsWithMap);
}

/** Match when quote uses single newlines between blocks but source has blank lines. */
function findParagraphBreakNormalizedRanges(haystack: string, needle: string): TextRange[] {
  const lineNormalizedHaystack = normalizeLineEndings(haystack);
  const lineNormalizedNeedle = normalizeLineEndings(needle);
  // First try on already line-ending-normalized text with paragraph collapse.
  const ranges = findMappedRanges(
    lineNormalizedHaystack,
    lineNormalizedNeedle,
    normalizeParagraphBreaksWithMap,
  );
  if (ranges.length === 0 || lineNormalizedHaystack === haystack) return ranges;

  // Remap ranges from \n-normalized haystack back to original (may contain \r\n).
  const map = normalizeLineEndingsWithMap(haystack);
  return ranges.map((r) => {
    const from = map.starts[r.from] ?? r.from;
    const to = map.ends[r.to - 1] ?? r.to;
    return { from, to };
  });
}

function findAllOccurrenceRanges(haystack: string, needle: string): TextRange[] {
  const exact = findExactOccurrenceRanges(haystack, needle);
  if (exact.length > 0) return exact;
  const lineEnding = findLineEndingNormalizedRanges(haystack, needle);
  if (lineEnding.length > 0) return lineEnding;
  return findParagraphBreakNormalizedRanges(haystack, needle);
}

function locateExactText(
  content: string,
  text: string,
  anchor?: SelectionAnchor,
): LocateResult | null {
  const occurrences = findAllOccurrenceRanges(content, text);

  if (occurrences.length === 1) {
    return { status: 'unique', from: occurrences[0].from, to: occurrences[0].to };
  }

  if (occurrences.length > 1) {
    const scored = occurrences
      .map((range) => ({
        range,
        score: scoreOccurrence(content, range.from, range.to - range.from, anchor),
      }))
      .sort((a, b) => b.score - a.score);
    const [best, second] = scored;
    // Clear winner only if an anchor produced a meaningfully higher score.
    if (anchor && best.score - second.score >= 1) {
      return { status: 'unique', from: best.range.from, to: best.range.to };
    }
    return {
      status: 'ambiguous',
      candidates: occurrences.map((range) => ({
        from: range.from,
        to: range.to,
        excerpt: makeExcerpt(content, range.from, range.to),
      })),
    };
  }

  return null;
}

function locateWholeDocumentRewrite(content: string, originalText: string): LocateResult | null {
  const comparableContent = comparableText(content);
  const comparableOriginal = comparableText(originalText);
  if (comparableContent.length < 120 || comparableOriginal.length < 120) return null;

  const shorter = Math.min(comparableContent.length, comparableOriginal.length);
  const longer = Math.max(comparableContent.length, comparableOriginal.length);
  const coverage = shorter / longer;
  if (coverage < 0.85) return null;

  const similarity = diceSimilarity(comparableContent, comparableOriginal);
  if (similarity < 0.72) return null;

  return { status: 'unique', from: 0, to: content.length };
}

function makeExcerpt(content: string, from: number, to: number, pad = 24): string {
  const start = Math.max(0, from - pad);
  const end = Math.min(content.length, to + pad);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < content.length ? '…' : '';
  return `${prefix}${content.slice(start, end)}${suffix}`;
}

/** Dice coefficient on character bigrams — cheap fuzzy similarity for fallback candidates. */
function bigrams(s: string): Map<string, number> {
  const m = new Map<string, number>();
  for (let i = 0; i < s.length - 1; i++) {
    const g = s.slice(i, i + 2);
    m.set(g, (m.get(g) ?? 0) + 1);
  }
  return m;
}

function diceSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  const ba = bigrams(a);
  const bb = bigrams(b);
  let overlap = 0;
  for (const [g, count] of ba) {
    const other = bb.get(g);
    if (other) overlap += Math.min(count, other);
  }
  const total = a.length - 1 + (b.length - 1);
  return total > 0 ? (2 * overlap) / total : 0;
}

type LocateResult =
  | { status: 'unique'; from: number; to: number }
  | { status: 'ambiguous'; candidates: PassageCandidate[] }
  | { status: 'not-found'; candidates: PassageCandidate[] };

/** Score an occurrence by anchor context (prefix/suffix) and proximity to rangeHint. */
function scoreOccurrence(
  content: string,
  idx: number,
  len: number,
  anchor?: SelectionAnchor,
): number {
  if (!anchor) return 0;
  let score = 0;
  if (anchor.prefix) {
    const before = content.slice(Math.max(0, idx - anchor.prefix.length), idx);
    if (before.endsWith(anchor.prefix)) score += 2;
    else score += diceSimilarity(before, anchor.prefix);
  }
  if (anchor.suffix) {
    const after = content.slice(idx + len, idx + len + anchor.suffix.length);
    if (after.startsWith(anchor.suffix)) score += 2;
    else score += diceSimilarity(after, anchor.suffix);
  }
  // Closer to the captured offset is better (small tie-breaker in [0,1)).
  const drift = Math.abs(idx - anchor.rangeHint.from);
  score += 1 / (1 + drift / 100);
  return score;
}

/**
 * Relocate a passage in the latest content.
 * - exactly one exact match → unique
 * - several exact matches → disambiguate via anchor; a clear winner returns unique,
 *   otherwise ambiguous with all occurrences as candidates
 * - no exact match → not-found with best-effort fuzzy paragraph candidates
 */
function locatePassage(
  content: string,
  originalText: string,
  anchor?: SelectionAnchor,
): LocateResult {
  const originalMatch = locateExactText(content, originalText, anchor);
  if (originalMatch) return originalMatch;

  // The model may echo a lightly edited/truncated originalText. The UI-captured
  // selection anchor is the more trustworthy source when it still exists in the
  // latest manuscript, so use it before falling back to fuzzy suggestions.
  const anchorQuote = anchor?.quote;
  if (anchorQuote && anchorQuote !== originalText) {
    const anchorMatch = locateExactText(content, anchorQuote, anchor);
    if (anchorMatch) return anchorMatch;
  }

  const wholeDocumentMatch = locateWholeDocumentRewrite(content, originalText);
  if (wholeDocumentMatch) return wholeDocumentMatch;

  // No exact match — offer fuzzy paragraph candidates so the UI can highlight.
  const paragraphs: PassageCandidate[] = [];
  const re = /\n{2,}|\n/g;
  let cursor = 0;
  let m: RegExpExecArray | null;
  const pushPara = (from: number, to: number) => {
    const text = content.slice(from, to);
    if (text.trim().length > 0) paragraphs.push({ from, to, excerpt: text });
  };
  while ((m = re.exec(content)) !== null) {
    pushPara(cursor, m.index);
    cursor = m.index + m[0].length;
  }
  pushPara(cursor, content.length);

  const ranked = paragraphs
    .map((c) => ({ c, score: diceSimilarity(c.excerpt, originalText) }))
    .sort((a, b) => b.score - a.score)
    .filter((x) => x.score > 0.2)
    .slice(0, 3)
    .map((x) => ({ ...x.c, excerpt: makeExcerpt(content, x.c.from, x.c.to, 0) }));

  return { status: 'not-found', candidates: ranked };
}

export const createAgentDiffSlice: StateCreator<Deps, [], [], AgentDiffSlice> = (set, get) => {
  // dogfood T1 Stage 3（r8 设计要点 5 / [[state-management]]）：键控后项目重置不能盲清
  // 全部键（会误杀其他项目的后台会话挂起卡）——按会话归属（agentEvents 的
  // sessionId→projectPath 映射，事件/发送时记录）过滤，只清**不属于当前（新）项目**
  // 的键。归属未知的键一并清（无法证明属于新项目；新项目的会话一经交互即有映射）。
  // 注意运行中后台 run 的事件还会继续到达并重建其键（预期行为——运行中的挂起态不丢）。
  registerProjectReset(() => {
    // dogfood T1 CR-T1-025：「等待用户」挂起键（confirm/diffs/passageResolve）按定义不再产
    // 事件——批3 的 owner==当前项目过滤会把离开项目的挂起卡整体销毁，切回后确认卡/diff 卡
    // 永久丢（主进程 run 死等确认只能 abort 救；徽标 awaiting 降级 running）。改「按 owner
    // 归属保留」：有归属的键跨项目存活（mirror agentRunStates 策略），渲染面按 sessionId 键控
    // 隔离（AgentConfirmCard/DiffCard 只读视图会话的键）不靠删除；仅清无归属残键（会话从未
    // 登记 project——无法路由的孤儿）。归属登记单源 = agentEvents.getSessionProject。
    const dropUnattributed = (record: Record<string, unknown>): Record<string, unknown> => {
      const next: Record<string, unknown> = {};
      for (const sid of Object.keys(record)) {
        if (getSessionProject(sid) !== undefined) next[sid] = record[sid];
      }
      return next;
    };
    set({
      pendingDiffsBySession: dropUnattributed(get().pendingDiffsBySession) as Record<
        string,
        PendingDiff[] | undefined
      >,
      pendingPassageResolveBySession: dropUnattributed(
        get().pendingPassageResolveBySession,
      ) as Record<string, PendingPassageResolve | undefined>,
      pendingToolConfirmBySession: dropUnattributed(get().pendingToolConfirmBySession) as Record<
        string,
        PendingToolConfirm | undefined
      >,
      // 9.3 强制选择（W3）：提问是第六个「等待用户」挂起键——同款按 owner 归属保留
      //（主进程 runLoop 阻塞在 ask_author 上死等答案，销毁键 = 卡没了 run 还挂着）。
      pendingQuestionsBySession: dropUnattributed(get().pendingQuestionsBySession) as Record<
        string,
        PendingQuestionView[] | undefined
      >,
    });
  });

  return {
    pendingDiffsBySession: {},
    pendingToolConfirmBySession: {},
    pendingPassageResolveBySession: {},
    pendingQuestionsBySession: {},
    submittingQuestionIds: {},

    pushPendingDiff(sessionId, diff) {
      set((s) => ({
        pendingDiffsBySession: {
          ...s.pendingDiffsBySession,
          [sessionId]: [...(s.pendingDiffsBySession[sessionId] ?? EMPTY_PENDING_DIFFS), diff],
        },
      }));
    },

    setPendingToolConfirm(sessionId, value) {
      set((s) => {
        if (!value) {
          if (!(sessionId in s.pendingToolConfirmBySession)) return s;
          const next = { ...s.pendingToolConfirmBySession };
          delete next[sessionId];
          return { pendingToolConfirmBySession: next };
        }
        return {
          pendingToolConfirmBySession: { ...s.pendingToolConfirmBySession, [sessionId]: value },
        };
      });
    },

    clearSessionPending(sessionId) {
      set((s) => {
        const diffs = { ...s.pendingDiffsBySession };
        const resolves = { ...s.pendingPassageResolveBySession };
        const confirms = { ...s.pendingToolConfirmBySession };
        const questions = { ...s.pendingQuestionsBySession };
        delete diffs[sessionId];
        delete resolves[sessionId];
        delete confirms[sessionId];
        delete questions[sessionId];
        return {
          pendingDiffsBySession: diffs,
          pendingPassageResolveBySession: resolves,
          pendingToolConfirmBySession: confirms,
          pendingQuestionsBySession: questions,
        };
      });
    },

    // ── 9.3 强制选择（W3 / design §4）：提问通道 UI 侧 ──

    upsertPendingQuestion(sessionId, view) {
      set((s) => {
        const current = s.pendingQuestionsBySession[sessionId] ?? [];
        // questionId 幂等（断点恢复重发同 id 不重复；覆盖 = 载荷刷新）。
        const next = current.some((q) => q.questionId === view.questionId)
          ? current.map((q) => (q.questionId === view.questionId ? view : q))
          : [...current, view];
        return { pendingQuestionsBySession: { ...s.pendingQuestionsBySession, [sessionId]: next } };
      });
    },

    removePendingQuestion(sessionId, questionId) {
      set((s) => {
        const current = s.pendingQuestionsBySession[sessionId];
        if (!current?.some((q) => q.questionId === questionId)) return s;
        const next = current.filter((q) => q.questionId !== questionId);
        const record = { ...s.pendingQuestionsBySession };
        if (next.length === 0) delete record[sessionId];
        else record[sessionId] = next;
        return { pendingQuestionsBySession: record };
      });
    },

    /**
     * 提交答案（W3 / D5 两态）：候选（只传 index，headline 由 shell 单源查回）或自写（选后
     * 改写按自写计也走此）。乐观翻转 mirror confirmPendingTool（CR-T1-028）但**条件化**（CR-1
     * 批 B / D15）：仅当该会话已有活路 run 态（runLoop 阻塞在 ask_author 上）才翻 running——
     * 断点恢复路径（重启后 run 已亡、问题卡自 meta 快照重显）无 run 可续，翻转 = spinner
     * 永挂；此路径答案由 runtime 落会话历史（resolve 响应带 fallback 标记），续跑 = 用户发送
     * 下一条消息（toast 引导）。IPC 失败回滚 + 保卡可重试 + toast；成功本地移卡（resolved
     * 事件幂等兜底——事件可丢是设计内行为，读侧不留孤儿卡）。
     */
    submitQuestionAnswer(sessionId, questionId, answer) {
      if (get().submittingQuestionIds[questionId]) return;
      set((s) => ({ submittingQuestionIds: { ...s.submittingQuestionIds, [questionId]: true } }));
      // CR-1（批 B）：乐观翻 running 仅当该会话已有活路 run 态。
      const hasLiveRun = get().agentRunStates[sessionId]?.phase === 'running';
      if (hasLiveRun) {
        get().setAgentRunState(sessionId, { phase: 'running' });
        if (get().agentSessionId === sessionId) set({ activeSessionRunning: true });
      }
      // projectPath 取事件面归属映射（agentEvents 单源，send/switch/事件均登记）——重启兜底
      // 路径 shell 候选查回 + runtime loadSession 定位用；内存通道有真相时 no-op。
      void resolveAgentQuestion(sessionId, questionId, answer, getSessionProject(sessionId))
        .then((result) => {
          set((s) => {
            const { [questionId]: _cleared, ...rest } = s.submittingQuestionIds;
            return { submittingQuestionIds: rest };
          });
          get().removePendingQuestion(sessionId, questionId);
          const fallback = (result as { fallback?: unknown } | null | undefined)?.fallback === true;
          if (!hasLiveRun || fallback) {
            // D15：答案已记录但无活 run 续跑——不留在 running 相位，引导用户发下一条消息
            // 继续（prompt 模式对话驱动，历史可见即续跑）。
            if (fallback && get().agentSessionId === sessionId)
              set({ activeSessionRunning: false });
            const locale =
              (get() as unknown as { resolvedLocale?: string }).resolvedLocale ?? 'zh-CN';
            useToastStore
              .getState()
              .showToast(translate(locale, 'agent.questionAnswerRecorded'), 'info', 5000);
          }
        })
        .catch(() => {
          set((s) => {
            const { [questionId]: _cleared, ...rest } = s.submittingQuestionIds;
            return { submittingQuestionIds: rest };
          });
          if (hasLiveRun) {
            // 回滚到提交前相位：活路 run 仍阻塞在提问上等待作者（不是 idle）——viewed 会话
            // spinner 停回「等待作者选择」。
            get().setAgentRunState(sessionId, { phase: 'running' });
            if (get().agentSessionId === sessionId) set({ activeSessionRunning: false });
          }
          const locale =
            (get() as unknown as { resolvedLocale?: string }).resolvedLocale ?? 'zh-CN';
          useToastStore
            .getState()
            .showToast(translate(locale, 'agent.questionResolveFailed'), 'error', 5000);
        });
    },

    acceptDiff(sessionId, id) {
      const state = get();
      const diff = (state.pendingDiffsBySession[sessionId] ?? EMPTY_PENDING_DIFFS).find(
        (d) => d.id === id,
      );
      if (!diff) return;

      if (diff.kind === 'chapter') {
        // Persist to the manuscript .md file (the source of truth). If the file is
        // open as a tab the write routes through it so the editor view stays in
        // sync; otherwise it goes straight to disk.
        const filePath = resolveChapterFilePath(state, diff.chapterId, diff.fileName);
        if (filePath) {
          persistChapterContent(state, filePath, diff.content);
        }
        set((s) => ({
          pendingDiffsBySession: {
            ...s.pendingDiffsBySession,
            [sessionId]: (s.pendingDiffsBySession[sessionId] ?? EMPTY_PENDING_DIFFS).filter(
              (d) => d.id !== id,
            ),
          },
        }));
        return;
      }

      // passage: relocate in the latest content at accept time
      const current =
        diff.sourceType === 'chapter'
          ? readChapterContent(state, diff.chapterId)
          : findOpenFileByPath(state, diff.filePath)?.content;

      if (current == null) {
        // Source no longer open/available — drop the stale diff.
        set((s) => ({
          pendingDiffsBySession: {
            ...s.pendingDiffsBySession,
            [sessionId]: (s.pendingDiffsBySession[sessionId] ?? EMPTY_PENDING_DIFFS).filter(
              (d) => d.id !== id,
            ),
          },
        }));
        return;
      }

      // 锚回补只在视图会话可靠（agentMessages 是视图消息；后台会话的消息不在 store，
      // 切回后 fetch 对账也不重建锚）。非视图会话落到纯文本精确匹配定位。
      const anchor =
        state.agentSessionId === sessionId
          ? (diff.anchor ??
            recoverSelectionAnchorFromMessages(
              state.agentMessages,
              diff.originalText,
              diff.chapterId,
              diff.filePath,
            ))
          : diff.anchor;
      const located = locatePassage(current, diff.originalText, anchor);
      if (located.status === 'unique') {
        applyPassage(
          state,
          diff.sourceType,
          diff.chapterId,
          diff.filePath,
          current,
          located.from,
          located.to,
          diff.replacement,
        );
        set((s) => ({
          pendingDiffsBySession: {
            ...s.pendingDiffsBySession,
            [sessionId]: (s.pendingDiffsBySession[sessionId] ?? EMPTY_PENDING_DIFFS).filter(
              (d) => d.id !== id,
            ),
          },
        }));
        return;
      }

      // 0 or ambiguous matches → hand off to UI candidate-confirm flow; keep the diff.
      set({
        pendingPassageResolveBySession: {
          ...state.pendingPassageResolveBySession,
          [sessionId]: {
            diffId: diff.id,
            sourceType: diff.sourceType,
            chapterId: diff.chapterId,
            filePath: diff.filePath,
            originalText: diff.originalText,
            replacement: diff.replacement,
            reason: located.status === 'ambiguous' ? 'ambiguous' : 'not-found',
            candidates: located.candidates,
          },
        },
      });
    },

    resolvePassageAt(sessionId, diffId, chosenIndex) {
      const state = get();
      const resolve = state.pendingPassageResolveBySession[sessionId];
      if (!resolve || resolve.diffId !== diffId) return;
      const candidate = resolve.candidates[chosenIndex];
      if (!candidate) return;

      const current =
        resolve.sourceType === 'chapter'
          ? readChapterContent(state, resolve.chapterId)
          : findOpenFileByPath(state, resolve.filePath)?.content;
      if (current == null) {
        set((s) => ({
          pendingPassageResolveBySession: omitKey(s.pendingPassageResolveBySession, sessionId),
          pendingDiffsBySession: {
            ...s.pendingDiffsBySession,
            [sessionId]: (s.pendingDiffsBySession[sessionId] ?? EMPTY_PENDING_DIFFS).filter(
              (d) => d.id !== diffId,
            ),
          },
        }));
        return;
      }

      applyPassage(
        state,
        resolve.sourceType,
        resolve.chapterId,
        resolve.filePath,
        current,
        candidate.from,
        candidate.to,
        resolve.replacement,
      );
      set((s) => ({
        pendingPassageResolveBySession: omitKey(s.pendingPassageResolveBySession, sessionId),
        pendingDiffsBySession: {
          ...s.pendingDiffsBySession,
          [sessionId]: (s.pendingDiffsBySession[sessionId] ?? EMPTY_PENDING_DIFFS).filter(
            (d) => d.id !== diffId,
          ),
        },
      }));
    },

    cancelPassageResolve(sessionId) {
      // Keep the pending diff so the user can retry or reject it explicitly.
      set((s) => ({
        pendingPassageResolveBySession: omitKey(s.pendingPassageResolveBySession, sessionId),
      }));
    },

    rejectDiff(sessionId, id) {
      const state = get();
      const diff = (state.pendingDiffsBySession[sessionId] ?? EMPTY_PENDING_DIFFS).find(
        (d) => d.id === id,
      );
      // A chapter/file write already hit disk at tool-execution time (suggest
      // mode reviews after the fact). Rejecting must undo that write, otherwise
      // "reject" silently keeps the agent's change.
      if (diff && diff.kind === 'chapter') {
        void restoreRejectedWrite(state, diff);
      }
      set((s) => ({
        pendingDiffsBySession: {
          ...s.pendingDiffsBySession,
          [sessionId]: (s.pendingDiffsBySession[sessionId] ?? EMPTY_PENDING_DIFFS).filter(
            (d) => d.id !== id,
          ),
        },
        pendingPassageResolveBySession:
          s.pendingPassageResolveBySession[sessionId]?.diffId === id
            ? omitKey(s.pendingPassageResolveBySession, sessionId)
            : s.pendingPassageResolveBySession,
      }));
    },
  };
};

function omitKey<T>(
  record: Record<string, T | undefined>,
  key: string,
): Record<string, T | undefined> {
  if (!(key in record)) return record;
  const next = { ...record };
  delete next[key];
  return next;
}

/** Splice replacement into [from,to) of the latest content and persist to the right source. */
function applyPassage(
  state: Deps,
  sourceType: 'chapter' | 'file',
  chapterId: string | undefined,
  filePath: string | undefined,
  current: string,
  from: number,
  to: number,
  replacement: string,
): void {
  const next = current.slice(0, from) + replacement + current.slice(to);
  if (sourceType === 'chapter' && chapterId) {
    // Persist the spliced chapter to its manuscript file (the source of truth).
    const chapterFile = resolveChapterFilePath(state, chapterId, undefined);
    if (chapterFile) persistChapterContent(state, chapterFile, next);
  } else if (sourceType === 'file' && filePath) {
    const tab = findOpenFileByPath(state, filePath);
    const tabPath = tab ? normalizePath(tab.path) : resolveFileTabPath(state, filePath);
    if (!tabPath) return;
    state.updateFileContent(tabPath, next);
    void state.saveFile(tabPath);
  }
}

/**
 * Undo an already-written chapter/file diff when the user rejects it in suggest
 * mode (the tool wrote to disk at execution time). Restores the pre-write text,
 * or deletes the file if the write created it. Keeps any open editor tab in sync.
 */
async function restoreRejectedWrite(state: Deps, diff: ChapterPendingDiff): Promise<void> {
  const api = getDesktopBridge();
  if (!api) return;
  // write_file targets an arbitrary path (diff.filePath); chapter writes resolve
  // to chapters/<id>.md.
  const projectPath = state.currentProject?.path;
  const absPath =
    diff.filePath && projectPath
      ? normalizePath(`${projectPath}/${diff.filePath}`)
      : resolveChapterFilePath(state, diff.chapterId, diff.fileName);
  if (!absPath) return;

  // No snapshot info → can't safely restore; leave disk as-is.
  if (diff.existedBefore === undefined) return;

  if (!diff.existedBefore) {
    // The write created the file — delete it and close any ghost tab.
    try {
      await api.fs.deleteEntry?.(absPath);
    } catch {
      /* best effort */
    }
    state.closeFilesUnder?.(absPath);
    return;
  }

  // The file existed — restore its previous content (in the open tab if any).
  const previous = diff.previousContent ?? '';
  const openTab = findOpenFileByPath(state, absPath);
  const tabPath = openTab ? normalizePath(openTab.path) : absPath;
  if (openTab) {
    state.updateFileContent(tabPath, previous);
    void state.saveFile(tabPath);
  } else {
    try {
      await api.fs.writeFile?.(absPath, previous);
    } catch {
      /* best effort */
    }
  }
}
