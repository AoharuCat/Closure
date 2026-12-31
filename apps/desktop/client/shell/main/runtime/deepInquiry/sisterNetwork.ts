import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { compileDialogueAndInquiryRulesSummary } from '@closure/desktop-agent';
import {
  MAX_DEEP_INQUIRY_SISTER_PARALLEL,
  type CardBoardDispatchInput,
  type CardBoardRunView,
  type DeepInquiryConsultInput,
  type DeepInquiryConsultResult,
  type DeepInquiryRoleModels,
  type DeepInquirySteerInput,
  type DeepInquirySteerResult,
  type ExpertProfileRoleKind,
  type InquiryGenrePreset,
  type InquirySisterCardView,
  type InquirySourceCitationView,
  type InquirySteerReceiptView,
  type ModelRetryStatusEvent,
  type NativeReadContext,
  type SisterHelpRequest,
} from '@closure/shared-contracts';
import * as inquiryKv from '@closure/creative-domains/runtime/deepInquiryKvHelpers';
import { getSharedAllyCardRunner } from '@closure/creative-domains/runtime/deepInquiry/allyCardRunner';
import {
  canonicalInquiryRunKey,
  markSisterCardActive,
  unmarkSisterCardActive,
} from '@closure/creative-domains/runtime/deepInquiry/multiOpenConcurrency';
import { emitDeepInquiryEvent } from '@closure/creative-domains/runtime/deepInquiry/eventBus';
import {
  hasBroadWebResearchSignal,
  listExpertProfilesLayer1,
  loadExpertProfileSoul,
} from '@closure/creative-domains/runtime/deepInquiry/genreSisterTemplates';
import { validateSteerTargetActive } from '@closure/creative-domains/runtime/deepInquiry/inquiryStateSync';
export { syncNodeStatusFromCards } from '@closure/creative-domains/runtime/deepInquiry/inquiryStateSync';
import { normalizeInquiryPathKey } from '@closure/creative-domains/runtime/deepInquiry/livingGapTree';
import {
  buildWorkspaceArtifactRelDir,
  sealCardDeliveryOnDisk,
  verifySealedCardOnDisk,
} from '@closure/creative-domains/runtime/deepInquiry/markdownProjector';
import {
  DynamicRequestLeaseTracker,
  estimateTextTokens,
  extractStructuredJson,
  getDeepInquiryModelDriver,
  isInquiryRoleAntigravityAcp,
  settleOutOfBandTokensOnActiveRun,
  type LeaseBudgetCategory,
} from '@closure/creative-domains/runtime/deepInquiry/modelDriver';
import {
  assertDeepInquiryReadonlyToolPolicy,
  DEEP_INQUIRY_UNIFIED_RETRIEVAL_TOOL_IDS,
  queryDeepInquiryUnifiedRetrievalBundle,
  queryNovelTemporalContext,
} from './novelContextTools';
import {
  buildVerifiedCitation,
  docFind,
  docList,
  docPageImage,
  docRead,
  docVerify,
  rankDocumentsForInquiryQuery,
  type DocListItem,
} from './pageIndexTools';
import {
  deepResearchWebAndWikisForInquiry,
  webFetchCleanForInquiry,
  webSearchForInquiry,
} from './searchAcquireTools';
import { extractSearchFocusAnchors } from '@closure/shell-core/runtime/deepInquiry/searchQueryFocus';
import {
  createSisterStreamSanitizer,
  parseSisterToolCalls,
  stripSisterToolCallMarkup,
  type SisterToolCallRequest,
} from '@closure/creative-domains/runtime/deepInquiry/sisterStreamSanitizer';
export { parseSisterToolCalls, type SisterToolCallRequest } from '@closure/creative-domains/runtime/deepInquiry/sisterStreamSanitizer';
import { stripWebBoilerplateTail, truncateUtf8WithNotice } from '@closure/creative-domains/runtime/deepInquiry/sisterPromptUtf8';
import { getDeepInquiryStore, isDeepInquiryStoreOpen } from '@closure/creative-domains/runtime/deepInquiry/sqliteStore';
import { existsSync, realpathSync } from 'node:fs';
import { getDb, isDbOpen } from '@closure/storage-engine/db';
import { getProject, listProjects } from '@closure/storage-engine/db/projectRepository';
import { getLogger } from '@closure/shell-core/logger';
import * as wikiSites from '@closure/media-research/research/wikiSites';
import {
  collectProjectAdultMaterialRelKeys,
  hasAdultRestrictedTextContent,
  hasRestrictedFrontmatterFileSync,
  isRestrictedAdultRelativePath,
  stripRestrictedTextBlocks,
} from '@closure/shell-core/core/restrictedBlockSanitizer';
import {
  clampMarkdownToR52Limit,
  persistSisterCardIfStoreOpen,
  pickScopedTrackInput,
  syncActiveSistersIfStoreOpen,
  type DeepInquiryScopedTrackInput,
} from './dagNodeRecoveryCatchup';
import { resolveScopedDeepInquiryAllowAdult } from '@closure/creative-domains/runtime/deepInquiry/deepInquiryDualTrackGuard';

function createSisterDocRestrictionFilter(
  projectRoot: string,
  allowAdult: boolean,
): (doc: Pick<DocListItem, 'docId' | 'relPath' | 'title'>) => boolean {
  if (allowAdult) return () => true;
  let realRoot = projectRoot;
  if (existsSync(projectRoot)) {
    try {
      realRoot = realpathSync.native(projectRoot);
    } catch {
      realRoot = projectRoot;
    }
  }
  const adultRelKeys = isDbOpen()
    ? collectProjectAdultMaterialRelKeys(projectRoot, realRoot, { getDb, getProject, listProjects })
    : new Set<string>();
  return (doc) => {
    const rel = doc.relPath.replace(/\\/g, '/').replace(/^global:/i, '');
    if (
      isRestrictedAdultRelativePath(rel) ||
      adultRelKeys.has(rel.toLowerCase()) ||
      hasAdultRestrictedTextContent(doc.title)
    ) {
      return false;
    }
    return (
      doc.relPath.startsWith('global:') ||
      !hasRestrictedFrontmatterFileSync(path.resolve(projectRoot, rel))
    );
  };
}

// ── Sister Bounded Multi-Turn Read-Only Tool Loop, 14 Anti-Hallucination Iron Laws, LocalWork & request_help ──

export const SISTER_TOOL_LOOP_MIN_ROUNDS = 4;
export const SISTER_TOOL_LOOP_MAX_ROUNDS = 6;
export const SISTER_LOCAL_WORK_MAX_ROUNDS = 2;
export const MAX_HELP_CARDS_PER_NODE = 2;

export const SISTER_WEB_READONLY_TOOL_IDS = [
  'web_search',
  'wiki_search',
  'wiki_read',
  'web_fetch',
] as const;
const SISTER_WEB_READONLY_TOOL_SET = new Set<string>(SISTER_WEB_READONLY_TOOL_IDS);
const SISTER_WEB_TOOL_MAX_OUTPUT_BYTES = 8_000;
export const SISTER_READONLY_TOOL_ALLOWLIST = new Set<string>([
  ...'doc_list doc_find doc_read doc_verify recall_story read_chapters inspect_world inspect_plot inspect_atlas search_craft query_world_tables card_schema_read request_help'.split(
    ' ',
  ),
  ...SISTER_WEB_READONLY_TOOL_IDS,
]);

/** Misaka-Agent v0.19.30+ 14 Anti-Hallucination Iron Laws (role-calibrated for explorer / reader / verifier). */
export const MISAKA_14_ANTI_HALLUCINATION_LAWS: readonly string[] = [
  '1. 【零编造铁律】严禁凭记忆编造书稿章节号、设定卡字段、人物台词、历史年份或外部词条内容；查不到的事实必须明说「未检出」。',
  '2. 【原文核验优先】凡拟引用原典/材料库段落，必须先经 doc_read / doc_verify 原文核验，未经核验的记忆片段绝不可冒充原典引文。',
  '3. 【核验失败禁近似替代】当 doc_verify 返回 not_found 时，严禁用“意思差不多的近似句”偷梁换柱，必须撤回该引文或显式标注「未通过原文核验」。',
  '4. 【页码诚实对齐】同时区分物理页（physicalPage）与印刷页（printedPage）；doc_verify 检出 elsewhere 时必须按实测页码更正，绝不强行沿用误报页码。',
  '5. 【证据与推断硬隔离】正文必须明确区分「原文/设定铁证」与「创作推演/假设」，严禁把推断包装成既成正史。',
  '6. 【零结果不证伪】检索返回 0 条命中仅代表「当前库中未检索到」，绝不能据此断言某事件“从未发生”或某角色“绝不存在”。',
  '7. 【H/T/POV 认知门禁不可越界】严格服从时间地平线 asOfEpisodeId 与视角角色 povCharacterId，严禁把未写未来章或他方私密内心独白泄露为当前已知事实。',
  '8. 【保留反证与残缺】发现相互矛盾的证据或仅查清一半的线索时，必须如实呈报反证与剩余缺口，严禁为行文顺滑强行抹平矛盾。',
  '9. 【Canon 与 Fanon/原创硬划界】涉及同人、历史或外部 IP 考据时，严格区分原作正史（Canon）、二创共识（Fanon）与本作原创改编空间。',
  '10. 【严禁越权写盘与 Shell】你是 100% 纯只读取证专员，严禁尝试写文件、改 project.yaml、调写工具或执行任何 shell/命令操作。',
  '11. 【不重复空转取证】每轮只读工具调用必须针对具体未解缺口，禁止用完全相同参数反复调用同一工具刷轮次。',
  '12. 【作者约束高于默认套路】收到作者实时 steer 或硬约束时必须 100% 吸收执行，绝不用所谓“标准套路”私自推翻作者明定前提。',
  '13. 【卡内遇阻及时求助】当局部问题超出自身视角或缺少关键证据时，优先调用 request_help 精准请求协助或换视角补查，绝不硬编蒙混过关。',
  '14. 【有界收束诚实交付】达到轮次上限或证据齐备后立即输出清晰、可核查、可直接支撑小说创作的 Markdown 定稿，不留占位符或悬空承诺。',
];

export function buildSisterAntiHallucinationPrompt(roleKind: ExpertProfileRoleKind): string {
  const roleHeader =
    roleKind === 'verifier'
      ? '【角色专精：Verifier（核验与审计型）】以原文逐字核对、时间线/代价硬边界验证、反证排查为第一职责；对任何未经 doc_verify / 只读检索证实的断言一律标红存疑。'
      : roleKind === 'reader'
        ? '【角色专精：Reader（精读与潜台词解码型）】紧扣原文双页标、章节上下文与角色表里认知差做细读，严格区分台面文本与潜台词推断。'
        : '【角色专精：Explorer（多维探索与结构架构型）】先查现有设定与材料底数再做发散推演，所有新设想必须明确标注「新增创作提案」并与既有正史对齐。';

  return [
    roleHeader,
    '## 反幻觉十四条铁律（Misaka 14 Iron Laws — 必须严格遵守）',
    ...MISAKA_14_ANTI_HALLUCINATION_LAWS,
  ].join('\n');
}

export function isLocalWorkFastPathEligible(input: {
  readonly card: InquirySisterCardView;
  readonly supportsLocalWorkFastPath?: boolean;
  readonly preFetchedEvidenceCount: number;
  readonly hasSteers: boolean;
  readonly forceFullLoop?: boolean;
}): boolean {
  if (input.forceFullLoop || input.hasSteers || input.preFetchedEvidenceCount < 1) return false;
  const q = input.card.question.trim();
  if (input.supportsLocalWorkFastPath && q.length <= 140) return true;
  return (
    q.length <= 90 &&
    /(核对|核验|查一下|确认|查询|列举|页码|原话|时间点|具体名称|是否一致|verify|check|lookup)/i.test(
      q,
    )
  );
}

export interface ExecuteSisterReadonlyToolInput extends DeepInquiryScopedTrackInput {
  readonly projectRoot: string;
  readonly runId: string;
  readonly card: InquirySisterCardView;
  readonly call: SisterToolCallRequest;
  readonly bundleTools: readonly string[];
  readonly genrePreset?: InquiryGenrePreset;
  readonly allowWebResearch?: boolean;
  readonly asOfEpisodeId?: string;
  readonly povCharacterId?: string;
  readonly readContext?: NativeReadContext;
  readonly validateReadContext?: () => Promise<void>;
  readonly signal?: AbortSignal;
  readonly onRequestHelp?: (
    req: Omit<SisterHelpRequest, 'helpId' | 'createdAtMs'>,
  ) => SisterHelpRequest | null;
}

const strArg = (args: Record<string, unknown>, key: string): string =>
  typeof args[key] === 'string' ? args[key].trim() : '';

function resolveSisterWikiSite(siteParam: string, titleHint: string): wikiSites.WikiSite | null {
  const sites = wikiSites.loadWikiSites();
  const clean = siteParam.trim();
  if (!clean) {
    const pref = /[\u4e00-\u9fff]/.test(titleHint) ? 'zhwiki' : 'enwiki';
    return sites.find((s) => s.id === pref) ?? sites[0] ?? null;
  }
  const bwikiSlug = wikiSites.parseBwikiExplicitSiteId(clean);
  const bwikiParent = bwikiSlug ? sites.find((s) => s.id === 'bwiki') : undefined;
  if (bwikiSlug && bwikiParent) return wikiSites.makeBwikiSubSite(bwikiParent, bwikiSlug);
  const lo = clean.toLowerCase();
  return (
    sites.find(
      (s) => s.id.toLowerCase() === lo || s.apiBaseUrl.toLowerCase().includes(`://${lo}`),
    ) ?? null
  );
}

function resolveSisterSiteHost(siteParam: string): string {
  const clean = siteParam.trim();
  if (!clean) return '';
  const matched = resolveSisterWikiSite(clean, '');
  if (matched) return new URL(matched.apiBaseUrl).hostname.toLowerCase();
  const host = clean
    .replace(/^https?:\/\//i, '')
    .replace(/\/.*$/, '')
    .toLowerCase();
  return /^[a-z0-9.-]+\.[a-z]{2,}$/.test(host) ? host : '';
}

async function executeSisterWebReadonlyTool(
  tool: (typeof SISTER_WEB_READONLY_TOOL_IDS)[number],
  input: ExecuteSisterReadonlyToolInput,
): Promise<{ readonly ok: boolean; readonly trace: string; readonly output: string }> {
  const fail = (trace: string, output: string) => ({ ok: false as const, trace, output });
  if (input.allowWebResearch === false || !input.bundleTools.includes(tool)) {
    return fail(
      `sister:${tool}:web-disabled`,
      `[联网门禁拒绝] 当前卡片未授权联网补查（离线或已禁用联网），工具 "${tool}" 不可用。请仅基于本地材料与项目只读检索作答。`,
    );
  }
  const { args } = input.call;
  const site = strArg(args, 'site');

  if (tool === 'web_search' || tool === 'wiki_search') {
    const rawQuery = strArg(args, 'query');
    if (!rawQuery) {
      return fail(
        `sister:${tool}(missing-query)`,
        `${tool} 需要简短精准的 query 参数（2–6 个核心实体关键词，禁止整段长问）。`,
      );
    }
    const limit =
      typeof args.limit === 'number' && Number.isFinite(args.limit)
        ? Math.min(10, Math.max(1, Math.trunc(args.limit)))
        : 6;
    const siteHost = resolveSisterSiteHost(site);
    const query =
      siteHost && !/\bsite:/i.test(rawQuery) ? `${rawQuery} site:${siteHost}` : rawQuery;
    try {
      const res = await webSearchForInquiry({
        query,
        genrePreset:
          tool === 'wiki_search'
            ? (input.genrePreset ?? 'niche-lore-archivist')
            : input.genrePreset,
        limit,
        signal: input.signal,
        projectPath: input.projectRoot,
      });
      const rank = (h: (typeof res.hits)[number]) =>
        (siteHost && h.url.toLowerCase().includes(siteHost)) ||
        (site && h.siteId?.toLowerCase() === site.toLowerCase())
          ? 2
          : tool === 'wiki_search' && (h.sourceKind === 'wiki' || Boolean(h.siteId))
            ? 1
            : 0;
      const hits = [...res.hits].sort((a, b) => rank(b) - rank(a));
      const trace = `sister:${tool}(${rawQuery.slice(0, 40)}${site ? ` @${site.slice(0, 20)}` : ''}):${hits.length}`;
      if (hits.length === 0) {
        return {
          ok: true,
          trace,
          output: `${tool} 检索 "${rawQuery}" 返回 0 条结果（可换 2–4 个核心专名重试）。`,
        };
      }
      const lines = hits
        .slice(0, limit)
        .map(
          (h) =>
            `- [${h.title}](${h.url})${h.siteId ? ` [${h.siteId}]` : ''}：${h.snippet.slice(0, 260)}`,
        )
        .join('\n');
      return {
        ok: true,
        trace,
        output: truncateUtf8WithNotice(lines, SISTER_WEB_TOOL_MAX_OUTPUT_BYTES),
      };
    } catch (err) {
      return fail(
        `sister:${tool}:error`,
        `${tool} 联网检索失败：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const rawUrl = strArg(args, 'url');
  const title = strArg(args, 'title');
  const focus = strArg(args, 'focus');
  let targetUrl = rawUrl;
  let resolvedSiteId: string | undefined;
  let resolvedTitle: string | undefined = title || undefined;
  if (targetUrl) {
    if (!/^https?:\/\//i.test(targetUrl)) {
      return fail(`sister:${tool}(invalid-url)`, `${tool} 仅允许抓取公开 http(s) 网页链接。`);
    }
    const parsed = wikiSites.parseMediaWikiUrlToSite(targetUrl);
    if (parsed) [resolvedSiteId, resolvedTitle] = [parsed.site.id, resolvedTitle ?? parsed.title];
  } else if (title) {
    const matched = resolveSisterWikiSite(site, title);
    const host = matched ? '' : resolveSisterSiteHost(site);
    if (matched)
      [targetUrl, resolvedSiteId] = [wikiSites.buildWikiArticleUrl(matched, title), matched.id];
    else if (host)
      [targetUrl, resolvedSiteId] = [`https://${host}/wiki/${encodeURIComponent(title)}`, host];
  }
  if (!targetUrl) {
    return fail(
      `sister:${tool}(missing-target)`,
      `${tool} 需要有效的 url 参数，或提供 title（及可选 site）参数。`,
    );
  }
  try {
    const relevanceAnchors = extractSearchFocusAnchors(
      [focus, resolvedTitle, input.card.question].filter(Boolean).join(' '),
    );
    const fetched = await webFetchCleanForInquiry({
      url: targetUrl,
      projectPath: input.projectRoot,
      siteId: resolvedSiteId,
      wikiTitle: resolvedTitle,
      focus: focus || input.card.question.slice(0, 120),
      relevanceAnchors,
      maxChars: 24_000,
      signal: input.signal,
    });
    const label = (fetched.title || resolvedTitle || targetUrl).slice(0, 40);
    if (!fetched.ok || !fetched.markdown.trim()) {
      return fail(
        `sister:${tool}(${label}):failed`,
        `${tool} 读取失败（${targetUrl}）：${fetched.captchaRequired ? '目标站点触发验证码' : (fetched.error ?? '未提取到有效正文')}。`,
      );
    }
    const header = `[来源：${fetched.title || resolvedTitle || targetUrl} | URL：${fetched.finalUrl || targetUrl}${fetched.fromCache ? ' | 缓存复用' : ''}]`;
    return {
      ok: true,
      trace: `sister:${tool}(${label})`,
      output: truncateUtf8WithNotice(
        `${header}\n${stripWebBoilerplateTail(fetched.markdown)}`,
        SISTER_WEB_TOOL_MAX_OUTPUT_BYTES,
      ),
    };
  } catch (err) {
    return fail(
      `sister:${tool}:error`,
      `${tool} 抓取异常：${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Strictly read-only tool executor for the Sister 4-6 round evidence loop.
 * ZERO disk writes, ZERO shell/filesystem escapes — rejects any tool outside `SISTER_READONLY_TOOL_ALLOWLIST`.
 */
export async function executeSisterReadonlyToolCall(
  input: ExecuteSisterReadonlyToolInput,
): Promise<{ readonly ok: boolean; readonly trace: string; readonly output: string }> {
  const tool = input.call.tool.trim();
  const args = input.call.args;
  if (!SISTER_READONLY_TOOL_ALLOWLIST.has(tool)) {
    return {
      ok: false,
      trace: `${tool}:blocked-forbidden`,
      output: `[只读安全门禁拒绝] 工具 "${tool}" 不在 Sister 只读白名单内（禁止写盘、修改项目或执行 shell）。仅允许：${[...SISTER_READONLY_TOOL_ALLOWLIST].join(', ')}。`,
    };
  }

  const effectiveAllowAdult = resolveScopedDeepInquiryAllowAdult(input.projectRoot, input);
  const isDocAllowed = createSisterDocRestrictionFilter(input.projectRoot, effectiveAllowAdult);
  const getAllowedDocIds = () =>
    new Set(
      docList(input.projectRoot, { ...input, allowAdult: effectiveAllowAdult })
        .filter(isDocAllowed)
        .map((d) => d.docId),
    );
  const sanitizeDocText = (text: string): string =>
    effectiveAllowAdult
      ? text
      : stripRestrictedTextBlocks(text, { stripAuthorOnly: false, stripAdultOnly: true });

  switch (tool) {
    case 'doc_list': {
      const docs = docList(input.projectRoot).filter(isDocAllowed);
      const summary = docs
        .slice(0, 20)
        .map((d) => `- [${d.docId}] 《${d.title}》(${d.pageCount}页, ${d.relPath})`)
        .join('\n');
      return {
        ok: true,
        trace: `sister:doc_list(${docs.length})`,
        output: summary || '（当前项目无已索引参考材料）',
      };
    }
    case 'doc_find': {
      const docId = strArg(args, 'docId');
      const query = strArg(args, 'query') || input.card.question;
      const allowedDocIds = getAllowedDocIds();
      if (docId) {
        if (!effectiveAllowAdult && !allowedDocIds.has(docId)) {
          return {
            ok: true,
            trace: `sister:doc_find(${docId}):0`,
            output: `文档 ${docId} 未检索到 "${query}" 相关命中（零结果不代表不存在）。`,
          };
        }
        const hits = docFind(input.projectRoot, docId, query, 6);
        return {
          ok: true,
          trace: `sister:doc_find(${docId}):${hits.length}`,
          output:
            hits.length > 0
              ? hits
                  .map(
                    (h) =>
                      `- [物理 p.${h.physicalPage} / 印刷 p.${h.printedPage}] ${sanitizeDocText(h.snippet)}`,
                  )
                  .join('\n')
              : `文档 ${docId} 未检索到 "${query}" 相关命中（零结果不代表不存在）。`,
        };
      }
      const ranked = rankDocumentsForInquiryQuery(input.projectRoot, query, {
        hitsPerDoc: 3,
        ...(!effectiveAllowAdult ? { explicitDocIds: [...allowedDocIds] } : {}),
      })
        .filter((r) => allowedDocIds.has(r.doc.docId))
        .slice(0, 5);
      const lines = ranked.flatMap((r) =>
        r.topHits.map(
          (h) => `- [${r.doc.docId} · 物理 p.${h.physicalPage}] ${sanitizeDocText(h.snippet)}`,
        ),
      );
      return {
        ok: true,
        trace: `sister:doc_find(*):${lines.length}`,
        output: lines.length > 0 ? lines.join('\n') : `全库材料未检索到 "${query}" 相关命中。`,
      };
    }
    case 'doc_read': {
      const docId = strArg(args, 'docId');
      const pageSpec =
        strArg(args, 'pageSpec') || (typeof args.page === 'number' ? String(args.page) : '1');
      if (!docId)
        return {
          ok: false,
          trace: 'sister:doc_read(missing-docId)',
          output: 'doc_read 需要有效的 docId 参数。',
        };
      if (!effectiveAllowAdult && !getAllowedDocIds().has(docId)) {
        return {
          ok: false,
          trace: `sister:doc_read(${docId}):not-found`,
          output: `读取文档失败：未找到文档 ${docId}`,
        };
      }
      const res = docRead(input.projectRoot, docId, pageSpec);
      return {
        ok: res.ok,
        trace: `sister:doc_read(${docId}, ${pageSpec})`,
        output: res.ok
          ? `[docId=${res.docId} | 标题=${res.docTitle ?? docId}]\n${sanitizeDocText(res.formattedText).slice(0, 3600)}`
          : `读取文档失败：${res.error ?? 'not-found'}`,
      };
    }
    case 'doc_verify': {
      const docId = strArg(args, 'docId');
      const quote = strArg(args, 'quote');
      const claimedPage = typeof args.claimedPage === 'number' ? args.claimedPage : undefined;
      if (!docId || !quote)
        return {
          ok: false,
          trace: 'sister:doc_verify(invalid)',
          output: 'doc_verify 需要 docId 与 quote 参数。',
        };
      if (!effectiveAllowAdult && !getAllowedDocIds().has(docId)) {
        return {
          ok: true,
          trace: `sister:doc_verify(${docId}):no_document`,
          output: `verifyStatus=no_document | docTitle=${docId} | verifiedPhysicalPage=N/A | verifiedPrintedPage=N/A | similarity=0.00\n【铁律提醒】未在当前轨道可用材料中定位到该文档。`,
        };
      }
      const verified = docVerify(input.projectRoot, docId, quote, claimedPage);
      const safeExcerpt = verified.matchedExcerpt
        ? sanitizeDocText(verified.matchedExcerpt).slice(0, 320)
        : '';
      return {
        ok: true,
        trace: `sister:doc_verify(${docId}):${verified.status}`,
        output: `verifyStatus=${verified.status} | docTitle=${verified.docTitle ?? docId} | verifiedPhysicalPage=${verified.verifiedPhysicalPage ?? 'N/A'} | verifiedPrintedPage=${verified.verifiedPrintedPage ?? 'N/A'} | similarity=${verified.similarity.toFixed(2)}${safeExcerpt ? `\n核验摘录：${safeExcerpt}` : '\n【铁律提醒】未在原文定位到该引文，严禁用近似句冒充原典引文！'}`,
      };
    }
    case 'web_search':
    case 'wiki_search':
    case 'wiki_read':
    case 'web_fetch':
      return executeSisterWebReadonlyTool(tool, input);
    case 'request_help': {
      const reason = strArg(args, 'reason') || '需要另一视角协助核查或补全证据';
      const suggestedQuestion =
        strArg(args, 'suggestedQuestion') || `${input.card.question}（协助补查：${reason}）`;
      const helpKind: SisterHelpRequest['helpKind'] =
        args.helpKind === 'second_perspective' ||
        args.helpKind === 'missing_evidence' ||
        args.helpKind === 'author_clarification'
          ? args.helpKind
          : 'missing_evidence';
      const suggestedExpertId = strArg(args, 'suggestedExpertId') || undefined;
      const created = input.onRequestHelp?.({
        sourceCardId: input.card.cardId,
        nodeId: input.card.nodeId,
        helpKind,
        reason,
        suggestedQuestion,
        ...(suggestedExpertId ? { suggestedExpertId } : {}),
      });
      return {
        ok: true,
        trace: `sister:request_help(${helpKind}${created?.spawnedCardId ? `->${created.spawnedCardId}` : ''})`,
        output: created?.spawnedCardId
          ? `已受理协助请求（helpId=${created.helpId}），已在本节点派发协作补查卡 ${created.spawnedCardId}。请继续基于你已掌握的实证收束本卡，并在定稿中明标交由协作卡核查的缺口。`
          : `已记录协助请求（helpKind=${helpKind}，原因：${reason}）。请基于当前已有证据诚实收束本卡，保留缺口说明，严禁编造。`,
      };
    }
    default: {
      const query = strArg(args, 'query') || input.card.question;
      if (!input.bundleTools.includes(tool)) {
        return {
          ok: false,
          trace: `sister:${tool}:not-admitted`,
          output: `当前批次未授予只读检索工具 "${tool}" 的访问权限。`,
        };
      }
      const bundle = await queryDeepInquiryUnifiedRetrievalBundle({
        projectPath: input.projectRoot,
        query,
        asOfEpisodeId: input.asOfEpisodeId,
        povCharacterId: input.povCharacterId,
        readContext: input.readContext,
        validateReadContext: input.validateReadContext,
        allowAdult: effectiveAllowAdult,
        ...pickScopedTrackInput(input),
        signal: input.signal,
        toolIds: [tool],
        limitPerTool: 8,
      });
      const hitCount = bundle.results.reduce((acc, r) => acc + r.itemsCount, 0);
      return {
        ok: true,
        trace: `sister:${tool}(hits=${hitCount})`,
        output: bundle.formattedMarkdown
          ? bundle.formattedMarkdown.slice(0, 3600)
          : `${tool} 检索 "${query}" 返回 0 条记录（零结果不代表不存在）。`,
      };
    }
  }
}

interface LiveCardSteerHandle {
  readonly runId: string;
  readonly cardId: string;
  readonly injectedSteers: InquirySteerReceiptView[];
}

const liveRunningCards = new Map<string, LiveCardSteerHandle>();
const liveKey = canonicalInquiryRunKey;
export const CARD_BUDGET_INTERRUPTED_PREFIX = '[budget_exhausted]';
export function isBudgetInterruptedCard(
  card: Pick<InquirySisterCardView, 'status' | 'errorReason'>,
): boolean {
  return (
    card.status === 'interrupted' &&
    typeof card.errorReason === 'string' &&
    card.errorReason.startsWith(CARD_BUDGET_INTERRUPTED_PREFIX)
  );
}

export interface RunSisterCardsBatchInput extends DeepInquiryScopedTrackInput {
  readonly projectPath: string;
  readonly runId: string;
  readonly artifactDirRelPath: string;
  readonly rootQuestion: string;
  readonly genrePreset: InquiryGenrePreset;
  readonly cards: readonly InquirySisterCardView[];
  readonly sisterParallel: number;
  readonly leaseCategory?: LeaseBudgetCategory;
  readonly materialDocIds?: readonly string[];
  readonly asOfEpisodeId?: string;
  readonly povCharacterId?: string;
  readonly readContext?: NativeReadContext;
  readonly validateReadContext?: () => Promise<void>;
  readonly allowedRetrievalTools?: readonly string[];
  readonly enableWebResearch?: boolean;
  readonly roleModels?: DeepInquiryRoleModels;
  readonly leaseTracker: DynamicRequestLeaseTracker;
  readonly signal?: AbortSignal;
  readonly shouldPause?: () => boolean;
  readonly isLiveRun?: boolean;
  /** Optional bounded multi-turn read-only tool loop ceiling (clamped to 4..6; LocalWork fast path uses 2). */
  readonly maxToolRounds?: number;
  /** Disable LocalWork fast path when full multi-round exploration is explicitly requested. */
  readonly forceFullLoop?: boolean;
}

export interface RunSisterCardsBatchResult {
  readonly cards: InquirySisterCardView[];
  readonly citations: InquirySourceCitationView[];
  readonly helpRequests: SisterHelpRequest[];
  readonly skippedCachedCount: number;
  readonly pausedMidFlight: boolean;
  readonly budgetExhausted: boolean;
}

interface ParsedCardJsonTail {
  citations?: Array<{
    docId?: string;
    quote?: string;
    claimedPage?: number;
  }>;
  summary?: string;
  requestHelp?: {
    helpKind?: 'second_perspective' | 'missing_evidence' | 'author_clarification';
    reason?: string;
    suggestedQuestion?: string;
    suggestedExpertId?: string;
  };
}

function emitSteerReceipt(projectPath: string, runId: string, deltaText: string, cardId?: string) {
  emitDeepInquiryEvent({
    projectPath,
    runId,
    ...(cardId ? { cardId } : {}),
    kind: 'steer-receipt',
    deltaText,
  });
}

function collectPendingSteersForCard(
  projectPath: string,
  runId: string,
  cardId: string,
  nodeId: string,
): InquirySteerReceiptView[] {
  const store = getDeepInquiryStore(projectPath);
  const matching = store
    .listSteers(runId)
    .filter(
      (s) =>
        s.status !== 'acknowledged' &&
        (s.targetCardId === cardId ||
          (!s.targetCardId && (!s.targetNodeId || s.targetNodeId === nodeId))),
    );
  const injected: InquirySteerReceiptView[] = [];
  for (const s of matching) {
    if (s.status === 'queued') {
      const updated = store.updateSteerStatus(s.steerId, 'injected');
      if (updated) {
        emitSteerReceipt(projectPath, runId, `injected:${updated.steerId}`, cardId);
        injected.push(updated);
      }
    } else injected.push(s);
  }
  return injected;
}

function acknowledgeSteers(
  projectPath: string,
  runId: string,
  cardId: string,
  steers: readonly InquirySteerReceiptView[],
): void {
  const store = getDeepInquiryStore(projectPath);
  for (const steer of steers) {
    const ack = store.updateSteerStatus(steer.steerId, 'acknowledged');
    if (ack) emitSteerReceipt(projectPath, runId, `acknowledged:${ack.steerId}`, cardId);
  }
}

export async function sendSteerMessageToSister(
  input: DeepInquirySteerInput,
): Promise<DeepInquirySteerResult> {
  const projectRoot = path.resolve(input.projectPath);
  const store = getDeepInquiryStore(projectRoot);
  const rejected = validateSteerTargetActive(store, input);
  if (rejected) return rejected;

  const nowMs = Date.now();
  let receipt = store.insertSteer({
    steerId: `steer-${randomUUID().slice(0, 10)}`,
    runId: input.runId,
    ...(input.targetCardId ? { targetCardId: input.targetCardId } : {}),
    ...(input.targetNodeId ? { targetNodeId: input.targetNodeId } : {}),
    intent: input.intent,
    message: input.message.trim(),
    status: 'queued',
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
  });
  emitSteerReceipt(projectRoot, input.runId, `queued:${receipt.steerId}`, input.targetCardId);

  const targetHandle = input.targetCardId
    ? liveRunningCards.get(liveKey(projectRoot, input.targetCardId))
    : [...liveRunningCards.values()].find((h) => h.runId === input.runId);
  const targetCardId = targetHandle?.cardId ?? input.targetCardId;
  const allyEnqueue = getSharedAllyCardRunner().enqueueSteerForRun(
    projectRoot,
    input.runId,
    {
      steerId: receipt.steerId,
      intent: input.intent,
      message: receipt.message,
      createdAtMs: nowMs,
    },
    targetCardId,
  );
  if (targetHandle || allyEnqueue.queued) {
    const promoted = store.updateSteerStatus(receipt.steerId, 'injected');
    if (promoted) {
      receipt = promoted;
      targetHandle?.injectedSteers.push(promoted);
      emitSteerReceipt(projectRoot, input.runId, `injected:${promoted.steerId}`, targetCardId);
    }
  }
  return { ok: true, receipt };
}

export function shouldEnableWebResearchForSister(input: {
  readonly enableWebResearch?: boolean;
  readonly genrePreset: InquiryGenrePreset;
  readonly rootQuestion: string;
  readonly cardQuestion: string;
  readonly sisterId: string;
  readonly localEvidenceCount: number;
}): boolean {
  if (input.enableWebResearch !== undefined) return input.enableWebResearch;
  return (
    input.genrePreset === 'niche-lore-archivist' ||
    input.sisterId === 'lore-wiki-synthesizer' ||
    input.sisterId === 'lore-canon-verifier' ||
    hasBroadWebResearchSignal(input.rootQuestion) ||
    hasBroadWebResearchSignal(input.cardQuestion) ||
    input.localEvidenceCount < 2
  );
}

export async function runSisterCardsBatch(
  input: RunSisterCardsBatchInput,
): Promise<RunSisterCardsBatchResult> {
  const bundleTools = assertDeepInquiryReadonlyToolPolicy(
    input.allowedRetrievalTools ?? [
      ...DEEP_INQUIRY_UNIFIED_RETRIEVAL_TOOL_IDS,
      'query_world_tables',
      'card_schema_read',
    ],
  );
  const projectRoot = path.resolve(input.projectPath);
  const store = getDeepInquiryStore(projectRoot);
  const parallelism = Math.min(
    MAX_DEEP_INQUIRY_SISTER_PARALLEL,
    Math.max(1, Math.trunc(input.sisterParallel || 3)),
  );
  const effectiveCategory: LeaseBudgetCategory = input.leaseCategory ?? 'sister';
  const citations: InquirySourceCitationView[] = [];
  const helpRequests: SisterHelpRequest[] = [];
  const helpSpawnCountByNode = new Map<string, number>();
  const cardQueue: InquirySisterCardView[] = [...input.cards];
  let skippedCachedCount = 0;
  let pausedMidFlight = false;
  let budgetExhausted = false;

  const expertLayer1Catalog = listExpertProfilesLayer1({ projectPath: projectRoot });
  const expertLayer1ById = new Map(expertLayer1Catalog.map((p) => [p.id, p]));
  const batchAllowAdult = resolveScopedDeepInquiryAllowAdult(projectRoot, input);
  const batchTrackScope = { allowAdult: batchAllowAdult, ...pickScopedTrackInput(input) };
  const isBatchDocAllowed = createSisterDocRestrictionFilter(projectRoot, batchAllowAdult);
  const availableDocs = docList(projectRoot, { ...input, allowAdult: batchAllowAdult }).filter(
    isBatchDocAllowed,
  );
  const allowedBatchDocIdSet = new Set(availableDocs.map((d) => d.docId));
  const explicitMaterialDocIds =
    input.materialDocIds && input.materialDocIds.length > 0
      ? batchAllowAdult
        ? input.materialDocIds
        : input.materialDocIds.filter(
            (id) => allowedBatchDocIdSet.has(id) || availableDocs.some((d) => d.relPath === id),
          )
      : batchAllowAdult
        ? undefined
        : availableDocs.map((d) => d.docId);

  let nextIdx = 0;

  const handleSisterHelpRequest = (
    req: Omit<SisterHelpRequest, 'helpId' | 'createdAtMs'>,
  ): SisterHelpRequest | null => {
    const helpId = `help-${randomUUID().slice(0, 8)}`;
    const nowHelpMs = Date.now();
    const existingHelpCount = helpSpawnCountByNode.get(req.nodeId) ?? 0;
    const isHelpSpawnedCard = req.sourceCardId.startsWith('card-help-');
    let spawnedCardId: string | undefined;

    if (
      !isHelpSpawnedCard &&
      existingHelpCount < MAX_HELP_CARDS_PER_NODE &&
      req.helpKind !== 'author_clarification' &&
      !input.signal?.aborted &&
      !budgetExhausted
    ) {
      const targetExpert = req.suggestedExpertId
        ? expertLayer1ById.get(req.suggestedExpertId)
        : undefined;
      const newCardId = `card-help-${req.nodeId.slice(-5)}-${existingHelpCount + 1}-${randomUUID().slice(0, 4)}`;
      const spawned = store.upsertCard(
        {
          cardId: newCardId,
          runId: input.runId,
          nodeId: req.nodeId,
          sisterId: targetExpert?.id ?? req.suggestedExpertId ?? `helper-${existingHelpCount + 1}`,
          sisterPersona: targetExpert?.name ?? `协助核查专员（${req.helpKind}）`,
          question: req.suggestedQuestion,
          status: 'pending',
          updatedAtMs: nowHelpMs,
        },
        store.listCards(input.runId).length,
      );
      helpSpawnCountByNode.set(req.nodeId, existingHelpCount + 1);
      cardQueue.push(spawned);
      spawnedCardId = spawned.cardId;
      emitDeepInquiryEvent({
        projectPath: projectRoot,
        runId: input.runId,
        nodeId: req.nodeId,
        cardId: spawned.cardId,
        kind: 'plan-changed',
        deltaText: `request_help:${spawned.cardId}`,
      });
    }

    store.upsertInquiryPath({
      runId: input.runId,
      pathKey: normalizeInquiryPathKey(`help-${req.nodeId}-${req.reason.slice(0, 32)}`),
      topic: req.reason.slice(0, 80),
      kind: 'gap',
      status: spawnedCardId ? 'active' : 'proposed',
      reason: `request_help(${req.helpKind}) from ${req.sourceCardId}`,
      nodeId: req.nodeId,
      updatedAtMs: nowHelpMs,
    });

    const record: SisterHelpRequest = {
      helpId,
      ...req,
      ...(spawnedCardId ? { spawnedCardId } : {}),
      createdAtMs: nowHelpMs,
    };
    helpRequests.push(record);
    return record;
  };

  const syncActiveSisters = (count: number) =>
    syncActiveSistersIfStoreOpen(store, projectRoot, input.runId, count);

  const executeSingleCard = async (card: InquirySisterCardView): Promise<void> => {
    if (input.signal?.aborted) return;
    if (input.shouldPause?.()) {
      pausedMidFlight = true;
      return;
    }
    if (verifySealedCardOnDisk(projectRoot, card).verified) {
      skippedCachedCount += 1;
      return;
    }

    syncActiveSisters(markSisterCardActive(projectRoot, input.runId, card.cardId));

    const handle: LiveCardSteerHandle = {
      runId: input.runId,
      cardId: card.cardId,
      injectedSteers: [],
    };
    liveRunningCards.set(liveKey(projectRoot, card.cardId), handle);

    const toolTraces: string[] = [];
    let leaseId = '';
    const emitCardEvent = (
      extra: Pick<
        Parameters<typeof emitDeepInquiryEvent>[0],
        'kind' | 'deltaText' | 'resetStream' | 'retryState'
      >,
    ) =>
      emitDeepInquiryEvent({
        projectPath: projectRoot,
        runId: input.runId,
        cardId: card.cardId,
        nodeId: card.nodeId,
        ...extra,
      });
    const emitRunUpdated = () =>
      emitDeepInquiryEvent({ projectPath: projectRoot, runId: input.runId, kind: 'run-updated' });
    const persistCard = (patch: Partial<InquirySisterCardView>, syncNode = true) =>
      persistSisterCardIfStoreOpen(
        store,
        projectRoot,
        input.runId,
        card,
        toolTraces,
        patch,
        syncNode,
        input.isLiveRun,
      );

    try {
      persistCard({
        status: 'running',
        streamingText: '',
        errorReason: undefined,
        retryState: undefined,
      });
      emitRunUpdated();

      // 1. Full-library local/global PageIndex evidence + MinerU `docPageImage` visual reading
      const pageEvidenceSnippets: string[] = [];
      const candidateRawCitations: Array<{
        docId: string;
        quoteExcerpt: string;
        claimedPage: number;
      }> = [];
      const rankedDocs =
        explicitMaterialDocIds && explicitMaterialDocIds.length === 0
          ? []
          : rankDocumentsForInquiryQuery(projectRoot, `${input.rootQuestion} ${card.question}`, {
              explicitDocIds: explicitMaterialDocIds,
              hitsPerDoc: 4,
            }).filter((r) => batchAllowAdult || allowedBatchDocIdSet.has(r.doc.docId));
      const selectedDocs =
        rankedDocs.length > 0
          ? rankedDocs.slice(0, 12)
          : availableDocs
              .filter(
                (d) =>
                  !explicitMaterialDocIds ||
                  explicitMaterialDocIds.includes(d.docId) ||
                  explicitMaterialDocIds.includes(d.relPath),
              )
              .slice(0, 6)
              .map((d) => ({ doc: { docId: d.docId, title: d.title }, score: 0, topHits: [] }));

      let visualReadsCount = 0;
      const appendVisualSnippets = async (
        readDocId: string,
        readDocTitle: string | undefined,
        pages: readonly {
          physicalPage: number;
          printedPage: string;
          assetTokens: readonly string[];
        }[],
        maxPerPage: number,
        withPrompt: boolean,
      ) => {
        for (const p of pages) {
          for (const assetToken of p.assetTokens.slice(0, maxPerPage)) {
            if (visualReadsCount >= 4) return;
            try {
              const imgRes = await docPageImage(projectRoot, readDocId, assetToken, {
                callerSupportsVision: false,
                ...(withPrompt
                  ? {
                      prompt: `请精确转述《${readDocTitle ?? readDocId}》物理 p.${p.physicalPage}（印刷 p.${p.printedPage}）图表/插图中的文字标注与结构细节，供深度考据问题「${card.question}」参考。`,
                    }
                  : {}),
              });
              if (imgRes.ok && imgRes.oralDescription) {
                visualReadsCount += 1;
                toolTraces.push(`doc_page_image(${readDocId}, p.${p.physicalPage}, ${assetToken})`);
                pageEvidenceSnippets.push(
                  `[docId=${readDocId} | 图表视觉转述 物理 p.${p.physicalPage} / 资产=${assetToken}]\n${imgRes.oralDescription}`,
                );
              }
            } catch {
              // Best-effort visual analysis; never block text inquiry.
            }
          }
        }
      };

      for (const entry of selectedDocs) {
        const docId = entry.doc.docId;
        const hits = entry.topHits;
        if (hits.length > 0) {
          toolTraces.push(`doc_find(${docId}): ${hits.length} hits`);
          for (const h of hits) {
            const read = docRead(projectRoot, docId, String(h.physicalPage));
            if (read.ok && read.formattedText) {
              pageEvidenceSnippets.push(
                `[docId=${read.docId} | 标题=${read.docTitle ?? docId}]\n${read.formattedText.slice(0, 4000)}`,
              );
              candidateRawCitations.push({
                docId: read.docId,
                quoteExcerpt: h.snippet,
                claimedPage: h.physicalPage,
              });
              await appendVisualSnippets(read.docId, read.docTitle, read.pages, 2, true);
            }
          }
        } else if (explicitMaterialDocIds && explicitMaterialDocIds.length > 0) {
          const fallbackRead = docRead(projectRoot, docId, '1-2');
          if (fallbackRead.ok && fallbackRead.formattedText) {
            toolTraces.push(`doc_read(${docId}, p.1-2)`);
            pageEvidenceSnippets.push(
              `[docId=${fallbackRead.docId} | 标题=${fallbackRead.docTitle ?? docId}]\n${fallbackRead.formattedText.slice(0, 3200)}`,
            );
            const firstPage = fallbackRead.pages[0];
            if (firstPage?.text.trim()) {
              candidateRawCitations.push({
                docId: fallbackRead.docId,
                quoteExcerpt: firstPage.text.trim().slice(0, 120),
                claimedPage: firstPage.physicalPage,
              });
            }
            await appendVisualSnippets(
              fallbackRead.docId,
              fallbackRead.docTitle,
              fallbackRead.pages,
              1,
              false,
            );
          }
        }
      }

      // 2. Novel temporal H-gate, NWM cognitive context & full read-only UNIFIED_RETRIEVAL bundle
      const novelCtx = await queryNovelTemporalContext({
        projectPath: projectRoot,
        query: card.question,
        asOfEpisodeId: input.asOfEpisodeId,
        povCharacterId: input.povCharacterId,
        readContext: input.readContext,
        validateReadContext: input.validateReadContext,
        ...batchTrackScope,
        signal: input.signal,
        limit: 16,
      });
      if (novelCtx.items.length > 0 || novelCtx.filteredFutureSpoilerCount > 0) {
        toolTraces.push(
          `novel_context: ${novelCtx.items.length} items (H-gate filtered ${novelCtx.filteredFutureSpoilerCount})`,
        );
      }
      const unifiedBundle =
        bundleTools.length > 0
          ? await queryDeepInquiryUnifiedRetrievalBundle({
              projectPath: projectRoot,
              query: card.question,
              asOfEpisodeId: input.asOfEpisodeId,
              povCharacterId: input.povCharacterId,
              readContext: input.readContext,
              ...batchTrackScope,
              signal: input.signal,
              toolIds: bundleTools,
              limitPerTool: 12,
            })
          : undefined;
      if (unifiedBundle) {
        for (const toolRes of unifiedBundle.results) {
          if (
            toolRes.itemsCount > 0 ||
            toolRes.filteredFutureSpoilerCount > 0 ||
            toolRes.filteredAdultCount > 0
          ) {
            toolTraces.push(
              `${toolRes.toolId}: (${toolRes.mode}) ${toolRes.itemsCount} items (H-gate=${toolRes.filteredFutureSpoilerCount}, adult=${toolRes.filteredAdultCount})`,
            );
          }
        }
      }

      // 3. Multi-Wiki + Web deep research & automatic Scheme C cache pool persistence
      const webResearchAllowed = shouldEnableWebResearchForSister({
        enableWebResearch: input.enableWebResearch,
        genrePreset: input.genrePreset,
        rootQuestion: input.rootQuestion,
        cardQuestion: card.question,
        sisterId: card.sisterId,
        localEvidenceCount: pageEvidenceSnippets.length,
      });
      let webEvidenceText = '';
      if (webResearchAllowed) {
        try {
          const webResearch = await deepResearchWebAndWikisForInquiry({
            projectPath: projectRoot,
            query: card.question,
            genrePreset: input.genrePreset,
            searchLimit: 16,
            maxDeepReadPages: 10,
            signal: input.signal,
          });
          if (
            webResearch.hits.length > 0 ||
            webResearch.cachePoolEntries.length > 0 ||
            webResearch.fetchedPages.length > 0
          ) {
            toolTraces.push(
              `web_wiki_deep_research: hits=${webResearch.hits.length}, deep_read=${webResearch.fetchedPages.length}, cache_reused=${webResearch.cachePoolEntries.length}, cache_persisted=${webResearch.persistedCacheKeys.length}`,
            );
            webEvidenceText = webResearch.formattedMarkdown;
          }
        } catch {
          // Offline / zero-network environments gracefully continue with local context.
        }
      }
      const localStoryTools = bundleTools.filter((t) => !SISTER_WEB_READONLY_TOOL_SET.has(t));
      const cardBundleTools = webResearchAllowed
        ? [...localStoryTools, ...SISTER_WEB_READONLY_TOOL_IDS]
        : localStoryTools;

      // 4. Collect any author `tell` steers (`queued -> injected`)
      const initialSteers = collectPendingSteersForCard(
        projectRoot,
        input.runId,
        card.cardId,
        card.nodeId,
      );
      const allPreCallSteers = [
        ...initialSteers,
        ...handle.injectedSteers.filter((h) => !initialSteers.some((i) => i.steerId === h.steerId)),
      ];

      const steerSection =
        allPreCallSteers.length > 0
          ? `\n\n## 作者实时补充指令（最高优先级，必须吸收回应）\n${allPreCallSteers
              .map((s) => `- [${s.intent}] ${s.message}`)
              .join('\n')}`
          : '';

      // 4.5. Lazy Layer-2 `ExpertProfile` Soul loading + Misaka 14 Anti-Hallucination Iron Laws + LocalWork Fast Path
      const layer1Meta = expertLayer1ById.get(card.sisterId);
      const lazySoul = loadExpertProfileSoul(card.sisterId, { projectPath: projectRoot });
      const roleKind: ExpertProfileRoleKind =
        lazySoul?.antiHallucinationRole ?? layer1Meta?.roleKind ?? 'explorer';
      const localWorkFastPath = isLocalWorkFastPathEligible({
        card,
        supportsLocalWorkFastPath: layer1Meta?.supportsLocalWorkFastPath,
        preFetchedEvidenceCount:
          pageEvidenceSnippets.length +
          novelCtx.items.length +
          (unifiedBundle ? unifiedBundle.results.reduce((acc, r) => acc + r.itemsCount, 0) : 0),
        hasSteers: allPreCallSteers.length > 0,
        forceFullLoop: input.forceFullLoop,
      });
      const requestedMaxRounds =
        typeof input.maxToolRounds === 'number' && Number.isFinite(input.maxToolRounds)
          ? Math.min(
              SISTER_TOOL_LOOP_MAX_ROUNDS,
              Math.max(SISTER_TOOL_LOOP_MIN_ROUNDS, Math.trunc(input.maxToolRounds)),
            )
          : SISTER_TOOL_LOOP_MAX_ROUNDS;
      const maxEvidenceRounds = localWorkFastPath
        ? SISTER_LOCAL_WORK_MAX_ROUNDS
        : requestedMaxRounds;
      const thinkingAllowanceTokens = localWorkFastPath ? 128 : 512;
      if (localWorkFastPath || lazySoul) {
        try {
          getLogger().debug(
            {
              runId: input.runId,
              cardId: card.cardId,
              sisterId: card.sisterId,
              localWorkFastPath,
              maxEvidenceRounds,
              ...(lazySoul ? { expertSoulId: lazySoul.id, roleKind } : {}),
            },
            'deep-inquiry: sister execution profile resolved',
          );
        } catch {
          // Ignore logger unavailability in isolated tests.
        }
      }

      const antiHallucinationBlock = buildSisterAntiHallucinationPrompt(roleKind);
      const readonlyToolProtocolBlock = [
        `## 有界多轮只读取证协议（最多 ${maxEvidenceRounds} 轮，仅只读工具，严禁写盘或 shell）`,
        `- 如已有充分证据，请直接输出最终 Markdown 定稿（无需强行调工具）。`,
        `- 若仍需补充查证、原文核验或请求同节点协助，请仅输出一个或多个 \`<sister_tool_call>{"tool":"<工具名>","args":{...}}</sister_tool_call>\` 块（停止输出最终定稿，待系统返回实证后再继续）：`,
        '  - 文档核验：`doc_list` / `doc_find` (`{docId?, query}`) / `doc_read` (`{docId, pageSpec}`) / `doc_verify` (`{docId, quote, claimedPage?}`)',
        ...(localStoryTools.length > 0
          ? [`  - 故事只读检索：${localStoryTools.join(' / ')} (\`{query}\`)`]
          : []),
        ...(webResearchAllowed
          ? [
              '  - 联网/Wiki 补查（仅只读要点，单次返回 <= 8 KB）：`web_search` (`{query, site?}`) / `wiki_search` (`{query, site?}`) / `wiki_read` (`{url? | title, site?, focus?}`) / `web_fetch` (`{url, focus?}`)；检索词**必须仅传 2–6 个简短精准实体关键词**（严禁整段长文或元指令），每次抓取聚焦要点。',
            ]
          : []),
        '  - 卡级协作求助：`request_help` (`{helpKind:"second_perspective"|"missing_evidence"|"author_clarification", reason, suggestedQuestion, suggestedExpertId?}`)',
        '- 严禁编造或近似替代未核验引文；达到末轮时必须基于已得实证诚实收束输出 Markdown 定稿。',
      ].join('\n');

      const systemPrompt = [
        `你是深度创作调查组的平行专家「${card.sisterPersona}」（ID: ${card.sisterId}）。`,
        ...(lazySoul?.systemDirective
          ? [`## 专家领域灵魂（Layer 2 Soul）\n${lazySoul.systemDirective}`]
          : []),
        antiHallucinationBlock,
        readonlyToolProtocolBlock,
        '请针对分配给你的子问题输出结构清晰、论据扎实、可直接支撑小说创作的调查卡片定稿（Markdown）。',
        '若引用了本地材料页码，请在文末附带一个 ```json 代码块给出 {"summary":"一句话核心结论","citations":[{"docId":"...","quote":"原文摘录","claimedPage":1}]}，正文保持优美可读的中文推演。',
      ].join('\n\n');

      const rulesSummary = compileDialogueAndInquiryRulesSummary(projectRoot, {
        episodeId: input.asOfEpisodeId,
      });

      const isAcpCard = isInquiryRoleAntigravityAcp(
        'research',
        input.roleModels,
        Boolean(input.roleModels?.allyCliProtocol),
        projectRoot,
      );
      const buildSisterRoundSnapshot = (
        round: number,
        isFinalRound: boolean,
        transcriptParts: readonly string[],
      ) =>
        inquiryKv.buildSisterColumnarTurnPrompt({
          rootQuestion: input.rootQuestion,
          cardId: card.cardId,
          sisterId: card.sisterId,
          sisterPersona: card.sisterPersona,
          question: card.question,
          rulesSummary,
          novelContextMarkdown: novelCtx.formattedContextMarkdown,
          unifiedBundleLabel: unifiedBundle?.toolIds.join(', '),
          unifiedBundleMarkdown: unifiedBundle?.formattedMarkdown,
          pageEvidenceSnippets,
          webEvidenceText,
          round,
          maxEvidenceRounds,
          isFinalRound,
          toolTraceCount: toolTraces.length,
          steerSection,
          roundTranscriptParts: transcriptParts,
          maxUserPromptBytes: isAcpCard ? inquiryKv.SISTER_USER_PROMPT_MAX_BYTES : 360_000,
        });
      const baseUserPrompt = buildSisterRoundSnapshot(1, maxEvidenceRounds === 1, []).stablePrefix;

      // 5. Bounded 4-6 Round (or 1-2 Round LocalWork) Multi-Turn Read-Only Evidence Loop
      let streamingBuffer = '';
      const streamSanitizer = createSisterStreamSanitizer();
      let isCardRetrying = false;
      const resetLiveStream = () => {
        streamingBuffer = '';
        streamSanitizer.reset();
        emitCardEvent({ kind: 'sister-delta', deltaText: '', resetStream: true });
      };
      const onCardRetry = (retryEvent: ModelRetryStatusEvent) => {
        isCardRetrying = true;
        const enriched: ModelRetryStatusEvent = {
          ...retryEvent,
          scope: 'deep-inquiry',
          targetId: card.cardId,
        };
        persistCard({
          status: 'retrying',
          streamingText: stripSisterToolCallMarkup(streamingBuffer) || undefined,
          errorReason: undefined,
          retryState: enriched,
        });
        resetLiveStream();
        emitCardEvent({ kind: 'card-retrying', retryState: enriched });
        emitRunUpdated();
      };

      const driver = getDeepInquiryModelDriver();
      const baseDriverOpts = {
        projectPath: projectRoot,
        role: 'research' as const,
        roleModels: input.roleModels,
        systemPrompt,
        maxOutputTokens: 4096,
        useAllyCliIfConsented: Boolean(input.roleModels?.allyCliProtocol),
        signal: input.signal,
        retryTargetId: card.cardId,
        onRetry: onCardRetry,
      };
      const settleCardLease = (totalTokens: number, category: LeaseBudgetCategory) => {
        const snap = input.leaseTracker.settle(leaseId, totalTokens, category);
        leaseId = '';
        store.updateRun(input.runId, {
          tokensSettled: snap.settledTokens,
          leaseHealth: snap.leaseHealth,
        });
      };
      const roundTranscriptParts: string[] = [];
      const seenToolSignatures = new Set<string>();
      const allyAppliedSteerIds = new Set<string>();
      let finalBody = '';
      let lastAllyProvider: string | undefined;

      for (let round = 1; round <= maxEvidenceRounds; round += 1) {
        const isFinalRound = round === maxEvidenceRounds;
        const roundCategory: LeaseBudgetCategory = round === 1 ? effectiveCategory : 'followup';
        const roundUserPrompt = buildSisterRoundSnapshot(
          round,
          isFinalRound,
          roundTranscriptParts,
        ).fullText;
        const leaseReservation = input.leaseTracker.reserve({
          category: roundCategory,
          estimatedInputTokens: estimateTextTokens(`${systemPrompt}\n${roundUserPrompt}`),
          requestedMaxOutputTokens: 2048,
          thinkingAllowanceTokens,
        });
        if (!leaseReservation.ok) {
          if (round === 1) {
            persistCard(
              {
                status: 'interrupted',
                errorReason: `${CARD_BUDGET_INTERRUPTED_PREFIX} 动态租约已达当前软上限（${leaseReservation.usedTokens}/${leaseReservation.softCeilingTokens}），等待作者上调预算或直接收束本轮`,
              },
              false,
            );
            budgetExhausted = true;
            return;
          }
          budgetExhausted = true;
          break;
        }
        leaseId = leaseReservation.leaseId;
        streamingBuffer = '';
        streamSanitizer.reset();

        const modelRes = await driver.complete({
          ...baseDriverOpts,
          userPrompt: roundUserPrompt,
          thinkingAllowanceTokens,
          leaseCategory: roundCategory,
          traceContext: {
            runId: input.runId,
            nodeId: card.nodeId,
            cardId: card.cardId,
            idempotencyKey: `${input.runId}:${card.cardId}:r${round}`,
          },
          onDelta: (delta) => {
            if (isCardRetrying && delta) {
              isCardRetrying = false;
              persistCard({ status: 'running', retryState: undefined });
              resetLiveStream();
              emitRunUpdated();
            }
            streamingBuffer += delta;
            const visibleDelta = streamSanitizer.push(delta);
            if (visibleDelta) emitCardEvent({ kind: 'sister-delta', deltaText: visibleDelta });
          },
        });

        settleCardLease(modelRes.totalTokens, roundCategory);
        if (modelRes.allyProvider) lastAllyProvider = modelRes.allyProvider;
        for (const steerId of modelRes.appliedSteerIds ?? []) allyAppliedSteerIds.add(steerId);

        const roundText = (modelRes.text || streamingBuffer).trim();
        const requestedCalls = isFinalRound ? [] : parseSisterToolCalls(roundText);
        if (requestedCalls.length === 0) {
          const flushedDelta = streamSanitizer.flush();
          if (flushedDelta) emitCardEvent({ kind: 'sister-delta', deltaText: flushedDelta });
          finalBody = roundText;
          break;
        }

        const roundObservations: string[] = [];
        let executedNovelCall = false;
        for (const call of requestedCalls) {
          const sig = `${call.tool}:${JSON.stringify(call.args)}`;
          if (seenToolSignatures.has(sig)) {
            roundObservations.push(
              `- [${call.tool}] 重复调用已跳过（相同参数已在前序轮次取证，请勿重复空转）。`,
            );
            continue;
          }
          seenToolSignatures.add(sig);
          executedNovelCall = true;
          const toolExecRes = await executeSisterReadonlyToolCall({
            projectRoot,
            runId: input.runId,
            card,
            call,
            bundleTools: cardBundleTools,
            genrePreset: input.genrePreset,
            allowWebResearch: webResearchAllowed,
            asOfEpisodeId: input.asOfEpisodeId,
            povCharacterId: input.povCharacterId,
            readContext: input.readContext,
            validateReadContext: input.validateReadContext,
            ...batchTrackScope,
            signal: input.signal,
            onRequestHelp: handleSisterHelpRequest,
          });
          toolTraces.push(toolExecRes.trace);
          roundObservations.push(`### [第 ${round} 轮 · ${call.tool}]\n${toolExecRes.output}`);
        }

        roundTranscriptParts.push(roundObservations.join('\n\n'));
        if (!executedNovelCall) {
          finalBody = stripSisterToolCallMarkup(roundText);
          break;
        }
        resetLiveStream();
      }

      if (!finalBody && roundTranscriptParts.length > 0) {
        finalBody = ['## 实证汇总（有界轮次收束）', ...roundTranscriptParts].join('\n\n');
      }
      const lateSteers = handle.injectedSteers.filter(
        (h) => !allPreCallSteers.some((p) => p.steerId === h.steerId),
      );
      const unappliedLateSteers = lateSteers.filter((h) => !allyAppliedSteerIds.has(h.steerId));
      if (unappliedLateSteers.length > 0) {
        const followUserPrompt = inquiryKv.buildBudgetedSisterLateSteerPrompt({
          baseUserPrompt,
          finalBody,
          steerLines: unappliedLateSteers.map((s) => `- [${s.intent}] ${s.message}`),
          systemBytes: inquiryKv.utf8ByteLength(systemPrompt),
          maxBytes: isAcpCard ? 140_000 : 480_000,
        });
        const followReservation = input.leaseTracker.reserve({
          category: 'followup',
          estimatedInputTokens: estimateTextTokens(`${systemPrompt}\n${followUserPrompt}`),
          requestedMaxOutputTokens: 2048,
        });
        if (!followReservation.ok) {
          budgetExhausted = true;
        } else {
          leaseId = followReservation.leaseId;
          const followRes = await driver.complete({
            ...baseDriverOpts,
            userPrompt: followUserPrompt,
            leaseCategory: 'followup',
            traceContext: {
              runId: input.runId,
              nodeId: card.nodeId,
              cardId: card.cardId,
              idempotencyKey: `${input.runId}:${card.cardId}:late-steer`,
            },
          });
          finalBody = followRes.text || finalBody;
          if (followRes.allyProvider) lastAllyProvider = followRes.allyProvider;
          settleCardLease(followRes.totalTokens, 'followup');
        }
      }
      acknowledgeSteers(projectRoot, input.runId, card.cardId, [
        ...allPreCallSteers,
        ...lateSteers,
      ]);
      // Extract optional JSON tail for verified citations, requestHelp, & concise summary
      const parsedTail = extractStructuredJson<ParsedCardJsonTail>(finalBody);
      if (parsedTail?.requestHelp?.reason && parsedTail.requestHelp.suggestedQuestion) {
        handleSisterHelpRequest({
          sourceCardId: card.cardId,
          nodeId: card.nodeId,
          helpKind: parsedTail.requestHelp.helpKind ?? 'missing_evidence',
          reason: parsedTail.requestHelp.reason.trim(),
          suggestedQuestion: parsedTail.requestHelp.suggestedQuestion.trim(),
          ...(parsedTail.requestHelp.suggestedExpertId?.trim()
            ? { suggestedExpertId: parsedTail.requestHelp.suggestedExpertId.trim() }
            : {}),
        });
      }
      const rawCitList = parsedTail?.citations ?? [];
      const unverifiedCitationWarnings: string[] = [];
      const recordVerifiedCitation = (
        docId: string,
        quoteExcerpt: string,
        claimedPage?: number,
      ) => {
        const verified = buildVerifiedCitation(projectRoot, {
          citationId: `cit-${randomUUID().slice(0, 8)}`,
          docId,
          quoteExcerpt,
          claimedPage,
        });
        store.upsertSource(input.runId, verified, card.cardId);
        citations.push(verified);
        return verified;
      };
      for (const c of rawCitList) {
        if (!c.docId || !c.quote) continue;
        const verified = recordVerifiedCitation(c.docId, c.quote, c.claimedPage);
        if (verified.verifyStatus === 'not_found') {
          unverifiedCitationWarnings.push(
            `- [未通过原文核验 · docId=${c.docId}] 引文「${c.quote.slice(0, 60)}」在原典中未检出，依据反幻觉铁律不予采信为原文铁证。`,
          );
        }
      }
      if (rawCitList.length === 0) {
        for (const c of candidateRawCitations.slice(0, 10)) {
          recordVerifiedCitation(c.docId, c.quoteExcerpt, c.claimedPage);
        }
      }

      const cleanDisplayBody = stripSisterToolCallMarkup(finalBody)
        .replace(/```(?:json|JSON)\s*\{[\s\S]*?"citations"[\s\S]*?\}\s*```/g, '')
        .trim();
      const safeSealedBody =
        cleanDisplayBody ||
        (roundTranscriptParts.length > 0
          ? ['## 实证汇总（有界轮次收束）', ...roundTranscriptParts].join('\n\n')
          : '（本轮未产出可展示正文，已按协议过滤内部工具调用标记。）');

      const cardDocument = clampMarkdownToR52Limit(
        [
          `# ${card.sisterPersona}（\`${card.cardId}\`）`,
          '',
          `> **追问**：${card.question}`,
          ...(lastAllyProvider ? [`> **协作者通道**：\`${lastAllyProvider}\``] : []),
          '',
          safeSealedBody,
          ...(unverifiedCitationWarnings.length > 0
            ? ['', '## 原文核验警示（反幻觉铁律自动标记）', ...unverifiedCitationWarnings]
            : []),
          '',
        ].join('\n'),
      );

      // R52 Atomic Card Sealing + SHA-256 disk verification!
      const sealed = sealCardDeliveryOnDisk({
        projectPath: projectRoot,
        artifactDirRelPath: input.artifactDirRelPath,
        cardId: card.cardId,
        markdown: cardDocument,
      });

      const summaryExcerpt =
        parsedTail?.summary?.trim() ||
        safeSealedBody
          .replace(/^#+\s+/gm, '')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 180);

      persistCard({
        status: 'completed',
        ...(lastAllyProvider ? { allyProvider: lastAllyProvider } : {}),
        streamingText: undefined,
        deliveryRelPath: sealed.deliveryRelPath,
        deliverySha256: sealed.deliverySha256,
        deliveryBytes: sealed.deliveryBytes,
        summaryExcerpt,
        errorReason: undefined,
        retryState: undefined,
      });
      emitCardEvent({ kind: 'card-completed', deltaText: summaryExcerpt });
      emitRunUpdated();
    } catch (err) {
      if (leaseId) input.leaseTracker.releaseWithoutCharge(leaseId);
      persistCard({
        status: input.signal?.aborted ? 'interrupted' : 'error',
        errorReason: err instanceof Error ? err.message : String(err),
        retryState: undefined,
      });
      emitCardEvent({ kind: 'run-updated' });
    } finally {
      liveRunningCards.delete(liveKey(projectRoot, card.cardId));
      syncActiveSisters(unmarkSisterCardActive(projectRoot, input.runId, card.cardId));
    }
  };

  const workers = Array.from(
    { length: Math.min(parallelism, Math.max(1, cardQueue.length)) },
    async () => {
      while (nextIdx < cardQueue.length) {
        if (input.signal?.aborted || input.shouldPause?.() || budgetExhausted) {
          if (input.shouldPause?.()) pausedMidFlight = true;
          break;
        }
        await executeSingleCard(cardQueue[nextIdx++]!);
      }
    },
  );
  await Promise.all(workers);
  return {
    cards:
      store.isOpen() && isDeepInquiryStoreOpen(projectRoot) ? store.listCards(input.runId) : [],
    citations,
    helpRequests,
    skippedCachedCount,
    pausedMidFlight,
    budgetExhausted,
  };
}

export type DeepInquiryConsultRequest = DeepInquiryConsultInput & {
  readonly asOfEpisodeId?: string;
  readonly povCharacterId?: string;
  readonly readContext?: NativeReadContext;
  readonly validateReadContext?: () => Promise<void>;
  readonly allowedRetrievalTools?: readonly string[];
  readonly allowAdult?: boolean;
};

/**
 * R40 Sidecar Consultation: answers follow-up questions against a completed card's
 * sealed Markdown context WITHOUT mutating `cards/<cardId>.md` or its SHA-256!
 */
export async function consultCompletedSisterCard(
  input: DeepInquiryConsultRequest,
): Promise<DeepInquiryConsultResult> {
  const admittedTools = assertDeepInquiryReadonlyToolPolicy(
    input.allowedRetrievalTools ?? DEEP_INQUIRY_UNIFIED_RETRIEVAL_TOOL_IDS,
  );
  const projectRoot = path.resolve(input.projectPath);
  const store = getDeepInquiryStore(projectRoot);
  const summary = store.getRunSummary(input.runId);
  if (!summary) return { ok: false, error: `未找到推演运行：${input.runId}` };
  const card = store.getCard(input.cardId);
  if (!card || card.runId !== input.runId)
    return { ok: false, error: `未找到调查卡片：${input.cardId}` };
  if (card.status !== 'completed') {
    return {
      ok: false,
      error: `仅支持对已定稿（completed）的卡片发起 R40 只读追问（当前状态：${card.status}）`,
    };
  }
  const verified = verifySealedCardOnDisk(projectRoot, card);
  const cardContext = verified.markdown ?? card.summaryExcerpt ?? '';
  const priorConsults = store
    .listConsultations(input.runId)
    .filter((c) => c.cardId === input.cardId)
    .slice(-4);
  const config = store.getRunConfig(input.runId);
  const effectiveAsOf = input.asOfEpisodeId ?? config?.asOfEpisodeId;
  const effectivePov = input.povCharacterId ?? config?.povCharacterId;
  const consultRulesSummary = compileDialogueAndInquiryRulesSummary(projectRoot, {
    episodeId: effectiveAsOf,
  });
  const retrievalBundle = await queryDeepInquiryUnifiedRetrievalBundle({
    projectPath: projectRoot,
    query: input.question,
    asOfEpisodeId: effectiveAsOf,
    povCharacterId: effectivePov,
    readContext: input.readContext,
    validateReadContext: input.validateReadContext,
    allowAdult: input.allowAdult,
    toolIds: admittedTools,
    limitPerTool: 12,
  });
  const consultSystemPrompt = [
    `你是卡片「${card.sisterPersona}」（ID: ${card.cardId}）的只读分叉顾问（R40 Sidecar Consultation）。`,
    '请严格基于该卡片已封存的考据结论及项目文风/尺度约束回答作者的追问；本追问是无副作用分叉，不会篡改原卡片定稿，严禁越权调用写作或章节链修改工具。若追问揭示了值得升格进主报告的新分支，请给出清晰可执行的推演建议。',
  ].join('\n');
  const isAcpConsult = isInquiryRoleAntigravityAcp(
    'research',
    config?.roleModels,
    false,
    projectRoot,
  );
  const res = await getDeepInquiryModelDriver().complete({
    projectPath: projectRoot,
    role: 'research',
    roleModels: config?.roleModels,
    systemPrompt: consultSystemPrompt,
    userPrompt: inquiryKv.buildBudgetedR40ConsultPrompt({
      rootQuestion: summary.rootQuestion,
      rulesSummary: consultRulesSummary,
      retrievalLabel: retrievalBundle.toolIds.join(', '),
      retrievalMarkdown: retrievalBundle.formattedMarkdown,
      cardShaPrefix: (card.deliverySha256 ?? '').slice(0, 12),
      cardContext,
      priorConsults,
      question: input.question,
      systemBytes: inquiryKv.utf8ByteLength(consultSystemPrompt),
      maxBytes: isAcpConsult ? 140_000 : 480_000,
    }),
    maxOutputTokens: 4096,
  });
  const activeSnap = settleOutOfBandTokensOnActiveRun(projectRoot, input.runId, res.totalTokens);
  if (activeSnap) {
    store.updateRun(input.runId, {
      tokensSettled: activeSnap.settledTokens,
      leaseHealth: activeSnap.leaseHealth,
    });
  } else store.addSettledTokens(input.runId, res.totalTokens);
  const consultation = store.insertConsultation({
    consultationId: `cons-${randomUUID().slice(0, 10)}`,
    cardId: card.cardId,
    runId: input.runId,
    question: input.question.trim(),
    answerMarkdown: res.text.trim(),
    createdAtMs: Date.now(),
  });
  return { ok: true, consultation };
}

/**
 * Daily Chat `CardOwner` Parallel Board (`mode: 'card_board'`):
 * Runs >=2 independent investigation/brainstorm cards in parallel from daily chat
 * and returns sealed, R40-consultable cards.
 */
export async function dispatchParallelCardBoard(
  input: CardBoardDispatchInput,
): Promise<CardBoardRunView> {
  const projectRoot = path.resolve(input.projectPath);
  const store = getDeepInquiryStore(projectRoot);
  const nowMs = Date.now();
  const runId = `board-${randomUUID().slice(0, 12)}`;
  const { slug, artifactDirRelPath } = buildWorkspaceArtifactRelDir(
    'research',
    input.boardTitle,
    runId,
    nowMs,
  );

  store.insertRun({
    summary: {
      runId,
      projectPath: projectRoot,
      slug,
      mode: 'card_board',
      title: input.boardTitle,
      rootQuestion: input.boardTitle,
      genrePreset: 'auto',
      scalePreset: 'light',
      status: 'running',
      currentPhase: 'cards',
      dualLoopRound: 0,
      activeSistersCount: input.tasks.length,
      unreadResults: 0,
      pendingAuthorDecisionCount: 0,
      tokensSettled: 0,
      unlimitedCeiling: true,
      leaseHealth: 'healthy',
      artifactDirRelPath,
      createdAtMs: nowMs,
      updatedAtMs: nowMs,
    },
    config: {
      depth: 1,
      sisterParallel: Math.min(6, Math.max(2, input.tasks.length)),
      materialDocIds: [],
      budget: { unlimitedCeiling: true },
      roleModels: {},
      ...(input.sessionId ? { sourceSessionId: input.sessionId } : {}),
    },
  });

  const boardNodeBase = {
    nodeId: `node-board-${runId.slice(0, 8)}`,
    runId,
    kind: 'card_pack' as const,
    depth: 1,
    title: input.boardTitle,
    question: input.boardTitle,
  };
  store.upsertNode({
    ...boardNodeBase,
    status: 'running',
    coveredByCardIds: [],
    updatedAtMs: nowMs,
  });
  const initialCards: InquirySisterCardView[] = input.tasks.map((task, idx) =>
    store.upsertCard(
      {
        cardId: `card-${runId.slice(6, 12)}-${idx + 1}`,
        runId,
        nodeId: boardNodeBase.nodeId,
        sisterId: `board-sister-${idx + 1}`,
        sisterPersona: task.persona?.trim() || task.title,
        question: task.question,
        status: 'pending',
        updatedAtMs: nowMs,
      },
      idx,
    ),
  );
  const batchResult = await runSisterCardsBatch({
    projectPath: projectRoot,
    runId,
    artifactDirRelPath,
    rootQuestion: input.boardTitle,
    genrePreset: 'auto',
    cards: initialCards,
    sisterParallel: Math.min(6, input.tasks.length),
    leaseTracker: new DynamicRequestLeaseTracker({ unlimitedCeiling: true }),
  });
  const completedIds = batchResult.cards
    .filter((c) => c.status === 'completed')
    .map((c) => c.cardId);
  const allOk = completedIds.length === batchResult.cards.length;
  store.upsertNode({
    ...boardNodeBase,
    status: allOk ? 'completed' : 'error',
    coveredByCardIds: completedIds,
    coverageStatus: allOk ? 'verified' : 'gap',
    updatedAtMs: Date.now(),
  });
  store.updateRun(runId, {
    status: allOk ? 'completed' : 'error',
    currentPhase: 'report',
    activeSistersCount: 0,
    unreadResults: completedIds.length > 0 ? 1 : 0,
  });
  emitDeepInquiryEvent({ projectPath: projectRoot, runId, kind: 'run-updated' });
  return {
    ok: completedIds.length > 0,
    runId,
    boardTitle: input.boardTitle,
    status: allOk ? 'completed' : 'partial_error',
    cards: batchResult.cards,
    ...(completedIds.length === 0 ? { error: '所有平行卡片执行失败' } : {}),
  };
}
