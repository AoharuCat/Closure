import type { InterruptedWorkItem } from '../../shared/api/agent';
import { CHAIN_NODE_CATALOG, nodeCatalogEntry } from '../writing/nodeCatalog';
import { roleLabel } from './toolMeta';

export type InterruptedWorkTranslator = (
  key: string,
  vars?: Record<string, string | number>,
) => string;

export type FormattableInterruptedWorkItem = InterruptedWorkItem & {
  role?: string;
  taskId?: string;
  childSessionId?: string;
  progressLabel?: string;
  summary?: string;
};

const EXTRA_NODE_ROLE_ALIASES: Record<string, string> = {
  'brief-reviewer': 'brief-reviewer-node',
  'brief-compiler': 'brief-compiler-node',
  'revision-optimizer': 'revision-optimizer-node',
  'draft-writer': 'draft-writer-agent',
  'revision-guard': 'revision-guard-agent',
  lint: 'lint-node',
  'multi-review': 'multi-review-agent',
  'completeness-verify': 'completeness-verify-node',
  route: 'route-agent',
  'world-merge': 'world-merge-node',
  'emotion-verify': 'emotion-verify-node',
  'promise-emergence': 'promise-emergence-node',
  'arc-emergence': 'arc-emergence-node',
  'chapter-summary': 'chapter-summary-node',
  'storytime-drift': 'storytime-drift-node',
  'mention-ledger': 'mention-ledger-node',
  'story-sync': 'story-sync-agent',
  'feedback-ledger': 'feedback-ledger-node',
};

const KNOWN_NODE_ID_SET = new Set<string>(Object.keys(CHAIN_NODE_CATALOG));

/**
 * 将写章链内部节点 ID（如 `brief-reviewer-node`、`draft-writer-agent`、或未知 kebab-case 节点 ID）
 * 映射为 10 语可读步骤名；绝不向作者裸露内部 kebab-case/snake_case 节点 ID。
 */
export function humanizeChainNodeId(nodeId: string, t: InterruptedWorkTranslator): string {
  const trimmed = nodeId.trim();
  if (!trimmed) return t('agent.interruptedBanner.unknownNode');

  const directCatalog = nodeCatalogEntry(trimmed);
  if (directCatalog) {
    const label = t(directCatalog.i18nKey);
    if (label !== directCatalog.i18nKey) return label;
  }

  const aliasedId =
    EXTRA_NODE_ROLE_ALIASES[trimmed] ??
    (trimmed.endsWith('-node') || trimmed.endsWith('-agent')
      ? undefined
      : `${trimmed}-node` in CHAIN_NODE_CATALOG
        ? `${trimmed}-node`
        : `${trimmed}-agent` in CHAIN_NODE_CATALOG
          ? `${trimmed}-agent`
          : undefined);
  if (aliasedId) {
    const aliasedCatalog = nodeCatalogEntry(aliasedId);
    if (aliasedCatalog) {
      const label = t(aliasedCatalog.i18nKey);
      if (label !== aliasedCatalog.i18nKey) return label;
    }
  }

  const mappedRole = roleLabel(trimmed, (key) => t(key));
  if (mappedRole !== trimmed) return mappedRole;

  if (trimmed.endsWith('-node')) {
    const asAgentRole = `${trimmed.slice(0, -'-node'.length)}-agent`;
    const mappedAgentRole = roleLabel(asAgentRole, (key) => t(key));
    if (mappedAgentRole !== asAgentRole) return mappedAgentRole;
  }

  // 对未在目录或角色表中登记的内部节点 ID，优雅兜底到本地化通用步骤名，不裸显 kebab-case ID。
  const fallback = t('agent.interruptedBanner.unknownNode');
  return fallback !== 'agent.interruptedBanner.unknownNode' ? fallback : trimmed;
}

const NODE_DETAIL_CLAUSE_RE =
  /(出错节点|中断节点|当前节点|Failed node|Interrupted node)\s*[:：]\s*([a-z][a-z0-9_-]*)/gi;

const INLINE_INTERNAL_NODE_ID_RE =
  /\b([a-z][a-z0-9]*(?:-[a-z0-9]+)*-(?:node|agent)|world-extractor-(?:physical|cognitive|emotional|relational|factional)|post-write-(?:extract|settle))\b/g;

/**
 * 净化自由文本摘要/详情中残留的内部节点 ID（例如主进程旧格式 `出错节点：brief-reviewer-node`）。
 */
export function sanitizeNodeIdsInDetail(detail: string, t: InterruptedWorkTranslator): string {
  const withClauses = detail.replace(
    NODE_DETAIL_CLAUSE_RE,
    (_full, prefix: string, rawNodeId: string) => {
      const humanized = humanizeChainNodeId(rawNodeId, t);
      const lowerPrefix = prefix.toLowerCase();
      if (prefix === '出错节点' || lowerPrefix === 'failed node') {
        return t('agent.interruptedBanner.chainErrorNode', { node: humanized });
      }
      if (prefix === '中断节点' || lowerPrefix === 'interrupted node') {
        return t('agent.interruptedBanner.chainInterruptedNode', { node: humanized });
      }
      return `${prefix}：${humanized}`;
    },
  );

  return withClauses.replace(INLINE_INTERNAL_NODE_ID_RE, (token) => {
    if (KNOWN_NODE_ID_SET.has(token) || token.endsWith('-node') || token.endsWith('-agent')) {
      return humanizeChainNodeId(token, t);
    }
    return token;
  });
}

function isChapterChainKind(kind: string): boolean {
  return kind === 'chapter-chain' || kind === 'chapter_chain';
}

function hasPartialDraftHint(rawDetail?: string): boolean {
  if (!rawDetail) return false;
  return /已保存部分正文草稿|partial\s+draft/i.test(rawDetail);
}

/**
 * 将 `InterruptedWorkItem` 渲染为本地化且不含内部节点 ID 的可读详情串。
 * 写章链条目优先使用结构化字段（completedNodeCount / totalNodeCount / failedNodeId / status）按当前语言拼装，
 * 同时对所有自由文本 detail/progressLabel/summary 进行节点 ID 净化。
 */
export function formatInterruptedWorkDetail(
  item: FormattableInterruptedWorkItem,
  t: InterruptedWorkTranslator,
): string | undefined {
  const rawDetail = item.detail ?? item.progressLabel ?? item.summary;

  if (isChapterChainKind(item.kind)) {
    const parts: string[] = [];
    if (
      typeof item.completedNodeCount === 'number' &&
      Number.isFinite(item.completedNodeCount) &&
      typeof item.totalNodeCount === 'number' &&
      Number.isFinite(item.totalNodeCount) &&
      item.totalNodeCount > 0
    ) {
      parts.push(
        t('agent.interruptedBanner.chainProgress', {
          completed: item.completedNodeCount,
          total: item.totalNodeCount,
        }),
      );
    }

    if (typeof item.failedNodeId === 'string' && item.failedNodeId.trim().length > 0) {
      const nodeLabel = humanizeChainNodeId(item.failedNodeId, t);
      const key =
        item.status === 'error'
          ? 'agent.interruptedBanner.chainErrorNode'
          : 'agent.interruptedBanner.chainInterruptedNode';
      parts.push(t(key, { node: nodeLabel }));
    }

    if (hasPartialDraftHint(rawDetail)) {
      parts.push(t('agent.interruptedBanner.chainPartialDraftSaved'));
    }

    if (parts.length > 0) {
      return parts.join(' · ');
    }
  }

  if (!rawDetail || !rawDetail.trim()) return undefined;
  return sanitizeNodeIdsInDetail(rawDetail, t);
}
