import './agent-chain-review.css';
import { useMemo, useState } from 'react';
import { useAppStore } from '../../shared/store/appStore';
import { useI18n } from '../../shared/i18n/useI18n';
import { Collapsible } from '../../shared/components/Collapsible';
import { toolPresentation, toolLabel } from './toolMeta';
import { renderMarkdown } from './markdown';
// F4（fluent2 §5）：Material 字形 → Fluent SVG 的域内翻译层（图标单源）。
import { AgentFluentIcon } from './fluentAgentIcons';
import { Button } from '../../shared/components/fluent';

type ToolResultLike = { toolId?: string; toolName?: string; output?: string; metadata?: unknown };

/**
 * dogfood R2 #12（findings #12，2026-08-25）：拦截的三个派发工具 → 产出类型徽标 i18n key。
 * 规划师跑完自称「草案已经给出」但草案两个落点都不可见（组完成自动收起 + 工具卡默认折叠
 * 裸 pre 无 MD）——本卡让整段草案作为**交付物**直接可见。
 */
const DRAFT_BADGE_KEYS: Record<string, string> = {
  dispatch_story_planner: 'agent.draftBadgeOutline',
  dispatch_episode_planner: 'agent.draftBadgeEpisode',
  dispatch_researcher: 'agent.draftBadgeResearch',
};

/**
 * 派发产出拦截判定（mirror findings/settingMd 拦截先例，AgentMessageItem tool 分支最先判）：
 * toolName ∈ 三派发工具 **且** metadata.ok === true（unknown seam 守卫，禁裸 as 信任）。
 * ok:false（错误/空草案/降级提示）不拦截——照走 AgentToolCard，不能被误当草案。
 */
export function dispatchDraftBadgeKey(result: ToolResultLike): string | null {
  const badgeKey = DRAFT_BADGE_KEYS[result.toolName ?? result.toolId ?? ''];
  if (!badgeKey) return null;
  if (!result.metadata || typeof result.metadata !== 'object') return null;
  return (result.metadata as { ok?: unknown }).ok === true ? badgeKey : null;
}

const DRAFT_AUTO_COLLAPSE_CHARS = 4_000;
const DRAFT_RAW_STRUCTURED_BLOCK_CHARS = 1_200;
const DRAFT_PREVIEW_CHARS = 4_000;
const STRUCTURED_FENCE_OPEN_RE = /```(?:ya?ml|json)\b[^\r\n]*/gi;

function hasLargeRawStructuredBlock(text: string): boolean {
  STRUCTURED_FENCE_OPEN_RE.lastIndex = 0;
  let match = STRUCTURED_FENCE_OPEN_RE.exec(text);
  while (match !== null) {
    const bodyStart = match.index + match[0].length;
    const closeIdx = text.indexOf('```', bodyStart);
    const bodyEnd = closeIdx >= 0 ? closeIdx : text.length;
    if (bodyEnd - bodyStart >= DRAFT_RAW_STRUCTURED_BLOCK_CHARS) return true;
    if (closeIdx < 0) break;
    STRUCTURED_FENCE_OPEN_RE.lastIndex = closeIdx + 3;
    match = STRUCTURED_FENCE_OPEN_RE.exec(text);
  }
  return false;
}

function isOversizedOrRawStructuredDraft(text: string): boolean {
  return text.length > DRAFT_AUTO_COLLAPSE_CHARS || hasLargeRawStructuredBlock(text);
}

function buildDraftPreview(text: string, maxChars: number): string {
  const sliced = text.slice(0, maxChars);
  let fenceCount = 0;
  let searchFrom = 0;
  while (true) {
    const idx = sliced.indexOf('```', searchFrom);
    if (idx < 0) break;
    fenceCount += 1;
    searchFrom = idx + 3;
  }
  return fenceCount % 2 === 1 ? `${sliced}\n\`\`\`` : sliced;
}

function formatDraftSizeLabel(charCount: number): string {
  if (charCount < 1_000) return `${charCount}`;
  const kb = charCount / 1_024;
  return `${kb >= 10 ? Math.round(kb) : kb.toFixed(1)} KB`;
}

/**
 * 子代理产出卡：常规草案默认展开；超长内容（>4,000 字符）或大段原始 YAML/JSON 结构块
 * 默认折叠且不在折叠态同步执行 Markdown 解析，展开后也先渲染安全预览并提供“展开全文”。
 */
export function DispatchDraftCard({
  result,
  defaultOpen = true,
}: {
  result: ToolResultLike;
  defaultOpen?: boolean;
}) {
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);
  // dogfood R2 批次 D1：大纲草案卡 footer「到大纲面板查看 →」次级钮（详设第三节断层①）。
  const setActivePage = useAppStore((s) => s.setActivePage);
  const toolId = result.toolName ?? result.toolId ?? '';
  const { icon } = toolPresentation(toolId);
  const label = toolLabel(toolId, t);
  const badgeKey = dispatchDraftBadgeKey(result) ?? 'agent.draftBadgeOutline';
  const rawOutput = result.output ?? '';
  const isLargeDraft = useMemo(() => isOversizedOrRawStructuredDraft(rawOutput), [rawOutput]);
  const [open, setOpen] = useState(defaultOpen && !isLargeDraft);
  const [showFull, setShowFull] = useState(false);
  const isTruncatable = rawOutput.length > DRAFT_PREVIEW_CHARS;
  const renderedSource = useMemo(
    () =>
      isTruncatable && !showFull ? buildDraftPreview(rawOutput, DRAFT_PREVIEW_CHARS) : rawOutput,
    [isTruncatable, rawOutput, showFull],
  );
  // Only run synchronous Markdown + DOMPurify when the card is actually expanded.
  const html = useMemo(() => (open ? renderMarkdown(renderedSource) : ''), [open, renderedSource]);

  return (
    <Collapsible
      open={open}
      onToggle={setOpen}
      motion={!isLargeDraft}
      className="agent-card agent-dispatch-draft"
      headerClassName="agent-dispatch-draft-header"
      bodyClassName="agent-dispatch-draft-body"
      chevron="end"
      chevronIcons={{ open: 'expand_less', closed: 'expand_more' }}
      chevronClassName="agent-dispatch-draft-chevron"
      header={
        <>
          <span className="agent-trace-dot" aria-hidden="true" />
          <AgentFluentIcon name={icon} className="agent-dispatch-draft-icon" />
          <span className="agent-dispatch-draft-name">{label}</span>
          <span className="agent-dispatch-draft-badge">{t(badgeKey)}</span>
          {isLargeDraft && (
            <span
              className="agent-dispatch-draft-badge"
              style={{ opacity: 0.72, fontVariantNumeric: 'tabular-nums' }}
            >
              {formatDraftSizeLabel(rawOutput.length)}
            </span>
          )}
        </>
      }
    >
      <div
        className="agent-dispatch-draft-md agent-msg-md"
        dangerouslySetInnerHTML={{ __html: html }}
      />
      {(isTruncatable || toolId === 'dispatch_story_planner') && (
        <div className="agent-dispatch-draft-footer">
          {isTruncatable && (
            <Button
              appearance="transparent"
              size="small"
              type="button"
              className="agent-dispatch-draft-expand"
              onClick={() => setShowFull((prev) => !prev)}
            >
              {t(showFull ? 'agent.batchReportCollapse' : 'agent.batchReportExpandFull')}
            </Button>
          )}
          {/* ── D1（批次 D）：dispatch_story_planner 类草案卡 footer 跳转。**不带
              outlineFocusTarget 焦点**——草案期结构可能还没落（落盘位在 patch 审查，
              草案只是可读文档），带焦点会跳到一个不存在的新增卷锚点。── */}
          {toolId === 'dispatch_story_planner' && (
            <Button
              appearance="transparent"
              size="small"
              type="button"
              className="agent-dispatch-draft-jump"
              onClick={() => setActivePage('outline')}
            >
              {t('agent.patchGoToOutline')}
            </Button>
          )}
        </div>
      )}
    </Collapsible>
  );
}
