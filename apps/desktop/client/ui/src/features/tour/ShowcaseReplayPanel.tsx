import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { Button, FluentIcon, Input, Tab, TabList } from '../../shared/components/fluent';
import { PanelBody, PanelShell } from '../../shared/components/panel';
import { ContentTransition } from '../../shared/components/motion';
import { isChineseLocale, useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useToastStore } from '../../shared/store/toastStore';
import { getTourCopy } from './tourSteps';
import { useTourStore } from './tourStore';
import './SpotlightTourOverlay.css';
import { getDesktopNamespace } from '../../shared/api/callDesktop';
type ReplayPersona = 'closure_engineer' | 'neko_liuli';
interface ReplayAuditHighlight {
  readonly dimension: string;
  readonly verdict: string;
  readonly citation: string;
  readonly comment: string;
}
interface ReplayWordDiffChange {
  readonly label: string;
  readonly before: string;
  readonly after: string;
  readonly rationale?: string;
}
export interface ReplaySnapshot {
  chapterLabel: string;
  zeroCostNotice: string;
  userPrompt: string;
  closureName: string;
  closureBadge: string;
  closureReply: string;
  liuliName: string;
  liuliBadge: string;
  liuliReply: string;
  outlineCheckTitle: string;
  outlineCheckBadge: string;
  outlineCheckSummary: string;
  outlineDimensions: readonly string[];
  k1Title: string;
  k1Badge: string;
  k1Summary: string;
  k1IncludedFacts: readonly string[];
  k1ShieldedFacts: readonly string[];
  lintTitle: string;
  lintBadge: string;
  lintSummary: string;
  reviewTitle: string;
  reviewBadge: string;
  reviewHighlights: readonly ReplayAuditHighlight[];
  diffTitle: string;
  diffMeta: string;
  diffChanges: readonly ReplayWordDiffChange[];
}

const DEFAULT_ZH_REPLAY: ReplaySnapshot = {
  chapterLabel: '第 3 章 · 旧钟楼的停摆指针 · 零计费导演预录样本',
  zeroCostNotice: '当前为只读零计费预录导演回放样本，切换语气或展开卡片不会消耗任何模型额度。',
  userPrompt:
    '请按第 2 章末认知基线审校第 3 章午休旧钟楼坡道交接段落：保持米浴「蓝蔷薇」马甲不被室友星野葵识破，并润色钟盘霜迹与波旁收尾试探的潜台词。',
  closureName: '可露希尔',
  closureBadge: '总工程师 · 精密电路拆招',
  closureReply:
    '博士，第 3 章《旧钟楼的停摆指针》的承重排线我已经全部跑通啦！波旁前辈用“未登记守夜人”试探米浴这一拍，既接住了第 2 章借阅地下管网图的引线，又把今晚 23:50 的四线交汇稳稳架上了发射台。放心，我把陪伴聊天的工程比喻全留在对话框里了，下方的细纲体检、基线抽屉和润色正文 100% 走双层净水隔离，半句口癖都不会漏进稿纸！',
  liuliName: '猫娘搭档 · 琉璃幻梦',
  liuliBadge: '造世界搭档 · 电影级五感运镜',
  liuliReply:
    '哼哼，本喵刚才趴在钟楼拱窗边把第 3 章盯完啦喵~！诗集书脊露出一截蓝蔷薇丝带、波旁前辈视线停顿半秒这组特写镜头太有拉扯感了，比干巴巴写“她心中一惊”高明十倍喵！而且双层净水阀门已经锁得死死的——本喵只在聊天框里晃尾巴讨草莓小鱼干，底下生成的体检卡和小说正文可是连半个“喵”字都不会串进去的！',
  outlineCheckTitle: '11 维细纲体检 · 通过',
  outlineCheckBadge: '11 / 11 维通过 · 0 阻断项',
  outlineCheckSummary:
    '限知视角锁、马甲知情白名单、世界地图空间锚点（第三温室 → 旧钟楼石坡）与双轨记忆脱敏闸全部达标，零吃书风险。',
  outlineDimensions: ['限知视角锁', '马甲知情白名单', '世界地图空间锚点', '双轨记忆脱敏闸'],
  k1Title: '前文防剧透记忆锁定（第 2 章末基线）',
  k1Badge: '物理隔离生效',
  k1Summary: '第 2 章《白昼室友与折耳发带》章末快照 + SP 2.5 单向脱敏摘要',
  k1IncludedFacts: [
    '米浴右手食指贴有透明创可贴（第 1 章夜战擦伤，第 2 章晨间已建立）',
    '星野葵归还的诗集内夹有蓝蔷薇压花书签（源自 SP 2.5 番外脱敏事实摘要）',
    '美浦波旁调阅十九年前封存的旧钟楼回音水道图纸（第 2 章末钩子）',
  ],
  k1ShieldedFacts: [
    '已物理屏蔽：SP 2.5《温室雨夜·未寄出的祈愿笺》铁皮饼干盒八封未寄出信笺原文细节',
    '已物理屏蔽：第 4 章《旧钟楼停摆夜的四线交汇》星屑魔女残响真身与倒悬钟摆核心反转',
    '已物理屏蔽：第 5 章《倒悬钟摆与短剑失声期》祈愿短剑暂时封禁设定（防提前剧透）',
  ],
  lintTitle: '文风去套话体检 · 0 处命中',
  lintBadge: '0 命中 · 6 处台词受保护',
  lintSummary:
    '正文叙述层 0 处网文套话（“眼中闪过一丝不易察觉 / 嘴角勾起弧度 / 空气仿佛凝固”全清零）；三层掩码已自动保护角色台词内的自然口语停顿，不误伤人物声线。',
  reviewTitle: '8 维带引证读者细审 · 优良',
  reviewBadge: '优良 · 可定稿',
  reviewHighlights: [
    {
      dimension: '潜台词与物件调度',
      verdict: '优',
      citation: '“波旁的视线却落在了那截从诗集里露出的蓝蔷薇色丝带上。”',
      comment: '无需一句心理旁白，仅凭压花书签丝带与“未登记守夜人”一词便完成双线认知差碰撞。',
    },
    {
      dimension: '悬念钩子推进',
      verdict: '优',
      citation: '“今晚二十三点五十分，风纪观测课会在钟楼三层重启备用音叉。”',
      comment: '时间、地点、行动契约三要素齐备，自然引出第 4 章旧钟楼四线交汇核心锚点。',
    },
  ],
  diffTitle: '词级润色对比 · 第 3 章定稿微调',
  diffMeta: 'chapters/ch03.md · v2: 前两章定稿与 SP 温室番外挂载 → v3: 第三章旧钟楼修订稿',
  diffChanges: [
    {
      label: '环境冷感具象化',
      before: '分针尖端挂着一点残留的霜迹，在阴沉的天色下显得格外冷清。',
      after: '分针尖端凝着一层极薄的白霜，在阴天里泛着异样的冷光。',
      rationale:
        '以“凝着极薄白霜 + 异样冷光”呼应后文波旁实测的“夜雾结晶”，把景物描写转化为物理线索。',
    },
    {
      label: '角色潜台词升温',
      before: '今晚风纪课会协助封锁外围走廊，不必独自勉强支撑。',
      after: '今晚她不必一个人背负整座钟塔的重量。',
      rationale: '贴合米浴“总把厄运归咎于自己”的核心创伤弧，让波旁的克制善意更具文学余韵。',
    },
  ],
};

const DEFAULT_EN_REPLAY: ReplaySnapshot = {
  chapterLabel: 'Ch. 3 “The Halted Hands of the Old Belltower” · Zero-Billing Director Replay',
  zeroCostNotice:
    'Read-only zero-billing director replay sample; switching persona tones or inspecting cards consumes zero model quota.',
  userPrompt:
    'Review Chapter 3’s lunch-break slope handoff outside the Old Belltower against the end-of-Chapter-2 baseline: keep Rice Shower’s “Blue Rose” persona hidden from roommate Aoi and refine the minute-hand frost clue and Bourbon’s closing subtext.',
  closureName: 'Closure',
  closureBadge: 'Chief Engineer · Precision Circuit Check',
  closureReply:
    'Doctor, Chapter 3 “The Halted Hands of the Old Belltower” passed every load-bearing check! Bourbon’s subtle probe about the “unregistered nightwatch” hooks cleanly into the Ch.2 drainage blueprints and primes tonight’s 23:50 four-line convergence. All engineering banter stays strictly inside chat—the checkup cards, spoiler-free drawer, and prose diff below pass through the Dual-Purifier with 0-byte persona bleed.',
  liuliName: 'Neko Liuli',
  liuliBadge: 'World-Building Companion · Sensory Framing',
  liuliReply:
    'Nyaa~ Liuli watched the belltower lunch-break scene from the arch window! That beat where Bourbon’s gaze pauses on the blue-rose bookmark ribbon peeking from Aoi’s poetry book hits ten times harder than telling us Rice Shower was startled. And the Dual-Purifier valve is locked tight—zero “nyaa” ever leaks into the checkup cards or manuscript prose!',
  outlineCheckTitle: '11-D Outline Checkup · Passed',
  outlineCheckBadge: '11 / 11 Passed · 0 Blockers',
  outlineCheckSummary:
    'Limited POV lock, masquerade whitelist, World Map spatial anchor (Greenhouse → Old Belltower slope), and dual-track sanitization all passed.',
  outlineDimensions: [
    'Limited POV Lock',
    'Masquerade Whitelist',
    'World Map Spatial Anchor',
    'Dual-Track Sanitization',
  ],
  k1Title: 'Spoiler-Free Prior Memory Lock (End of Ch.2 Baseline)',
  k1Badge: 'Baseline Isolated',
  k1Summary:
    'End of Ch.2 “Daytime Roommate & Folded-Ear Ribbon” snapshot + sanitized SP 2.5 summary',
  k1IncludedFacts: [
    'Transparent bandage on Rice Shower’s right index finger (established after Ch.1 night skirmish)',
    'Poetry book returned to Aoi holds a pressed blue-rose ribbon bookmark (from SP 2.5 sanitized fact summary)',
    'Mihono Bourbon pulled the 19-year-old sealed belltower echo-culvert blueprints at the end of Ch.2',
  ],
  k1ShieldedFacts: [
    'Shielded: SP 2.5 private tin-box letters and unspoken monologue details',
    'Shielded: Ch.4 Stardust Witch Remnant identity and inverted pendulum twist',
    'Shielded: Ch.5 Wish Dagger temporary silencing arc (prevents premature spoilers)',
  ],
  lintTitle: 'Prose Cliché Check · 0 Hits',
  lintBadge: '0 Hits · 6 Dialogue Spans Protected',
  lintSummary:
    'Zero AI cliché phrases in narrative prose; 3-layer quote masks automatically shield natural speech pauses across 6 dialogue spans.',
  reviewTitle: '8-D Cited Reader Audit · Ready',
  reviewBadge: 'Ready · Grounded',
  reviewHighlights: [
    {
      dimension: 'Subtext & Prop Staging',
      verdict: 'Strong',
      citation:
        '“Bourbon’s gaze settled on the length of blue-rose ribbon peeking from the poetry book.”',
      comment:
        'Delivers the dual-track knowledge gap purely through the bookmark ribbon and “unregistered nightwatch” phrasing.',
    },
    {
      dimension: 'Suspense Hook Momentum',
      verdict: 'Strong',
      citation:
        '“Tonight at 23:50, the Disciplinary Observation Bureau will restart the backup tuning fork on the third floor.”',
      comment:
        'Locks time, location, and commitment to launch Ch.4’s four-line convergence at the Old Belltower.',
    },
  ],
  diffTitle: 'Word-Level Polish Diff · Ch.3 Final Refinement',
  diffMeta: 'chapters/ch03.md · v2 → v3 Belltower revision',
  diffChanges: [
    {
      label: 'Tactile Frost Clue',
      before:
        'A trace of lingering frost clung to the tip of the minute hand, looking bleak under the overcast sky.',
      after:
        'A razor-thin sheen of white frost clung to the tip of the minute hand, catching an eerie cold glint beneath the overcast sky.',
      rationale:
        'Connects the visual detail to Bourbon’s night-mist crystal reading as an observable physical clue.',
    },
    {
      label: 'Subtext Warmth',
      before:
        'Tonight the disciplinary bureau will seal the outer corridor, so there is no need to push alone.',
      after: 'Tonight she would not have to shoulder the weight of the entire belltower alone.',
      rationale: 'Echoes Rice Shower’s core guilt arc with restrained empathy from Bourbon.',
    },
  ],
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function nonEmptyStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map(nonEmptyString).filter((item): item is string => item !== null);
}

function splitInlineDiff(
  before: string,
  after: string,
): {
  prefix: string;
  deleted: string;
  inserted: string;
  suffix: string;
} {
  const a = Array.from(before);
  const b = Array.from(after);
  let prefixLen = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefixLen < minLen && a[prefixLen] === b[prefixLen]) {
    prefixLen += 1;
  }
  let suffixLen = 0;
  while (
    suffixLen < minLen - prefixLen &&
    a[a.length - 1 - suffixLen] === b[b.length - 1 - suffixLen]
  ) {
    suffixLen += 1;
  }
  return {
    prefix: a.slice(0, prefixLen).join(''),
    deleted: a.slice(prefixLen, a.length - suffixLen).join(''),
    inserted: b.slice(prefixLen, b.length - suffixLen).join(''),
    suffix: suffixLen > 0 ? a.slice(a.length - suffixLen).join('') : '',
  };
}

function resolvePersonaEntry(
  personas: Record<string, unknown> | null,
  key: ReplayPersona,
  topLevelFallback: unknown,
  defaults: { name: string; badge: string; reply: string },
): { name: string; badge: string; reply: string } {
  const rawEntry = personas?.[key];
  if (typeof rawEntry === 'string' && rawEntry.trim()) {
    return { ...defaults, reply: rawEntry.trim() };
  }
  const objEntry = asRecord(rawEntry);
  if (objEntry) {
    return {
      name: nonEmptyString(objEntry.name) ?? defaults.name,
      badge: nonEmptyString(objEntry.badge) ?? defaults.badge,
      reply:
        nonEmptyString(objEntry.greeting) ??
        nonEmptyString(objEntry.reply) ??
        nonEmptyString(topLevelFallback) ??
        defaults.reply,
    };
  }
  return {
    ...defaults,
    reply: nonEmptyString(topLevelFallback) ?? defaults.reply,
  };
}

export function mergeDiskReplay(base: ReplaySnapshot, raw: unknown, en: boolean): ReplaySnapshot {
  if (en || !raw || typeof raw !== 'object') return base;
  const obj = asRecord(raw);
  if (!obj) return base;

  const chapterTitle = nonEmptyString(obj.chapterTitle);
  const chapterLabel = chapterTitle
    ? chapterTitle.includes('预录') || chapterTitle.includes('零计费')
      ? chapterTitle
      : `${chapterTitle} · 零计费导演预录样本`
    : base.chapterLabel;
  const zeroCostNotice = nonEmptyString(obj.zeroCostNotice) ?? base.zeroCostNotice;
  const userPrompt = nonEmptyString(obj.userPrompt) ?? base.userPrompt;

  const personas = asRecord(obj.personas) ?? asRecord(obj.greetings);
  const closure = resolvePersonaEntry(personas, 'closure_engineer', obj.closureReply, {
    name: base.closureName,
    badge: base.closureBadge,
    reply: base.closureReply,
  });
  const liuli = resolvePersonaEntry(personas, 'neko_liuli', obj.liuliReply, {
    name: base.liuliName,
    badge: base.liuliBadge,
    reply: base.liuliReply,
  });

  // outlineCheck
  const outlineObj = asRecord(obj.outlineCheck);
  let outlineCheckTitle = base.outlineCheckTitle;
  let outlineCheckBadge = base.outlineCheckBadge;
  let outlineCheckSummary = base.outlineCheckSummary;
  let outlineDimensions = base.outlineDimensions;
  if (outlineObj) {
    outlineCheckTitle = nonEmptyString(outlineObj.title) ?? outlineCheckTitle;
    outlineCheckBadge = nonEmptyString(outlineObj.scoreSummary) ?? outlineCheckBadge;
    const explicitSummary = nonEmptyString(outlineObj.summary);
    if (Array.isArray(outlineObj.dimensions) && outlineObj.dimensions.length > 0) {
      const chips: string[] = [];
      const notes: string[] = [];
      for (const entry of outlineObj.dimensions) {
        if (typeof entry === 'string' && entry.trim()) {
          chips.push(entry.trim());
          continue;
        }
        const rec = asRecord(entry);
        const label = nonEmptyString(rec?.label);
        if (label) {
          chips.push(label);
          const note = nonEmptyString(rec?.note);
          if (note) notes.push(`${label}：${note}`);
        }
      }
      if (chips.length > 0) outlineDimensions = chips;
      if (explicitSummary) {
        outlineCheckSummary = explicitSummary;
      } else if (notes.length > 0) {
        outlineCheckSummary = notes.join(' ');
      }
    } else if (explicitSummary) {
      outlineCheckSummary = explicitSummary;
    }
  }

  // kMinusOneDrawer
  const k1Obj = asRecord(obj.kMinusOneDrawer);
  const k1Title = nonEmptyString(k1Obj?.title) ?? base.k1Title;
  const k1Summary = nonEmptyString(k1Obj?.lockedBaselineLabel) ?? base.k1Summary;
  const parsedIncluded = nonEmptyStringList(k1Obj?.includedFacts);
  const k1IncludedFacts = parsedIncluded.length > 0 ? parsedIncluded : base.k1IncludedFacts;
  const parsedShielded = nonEmptyStringList(k1Obj?.shieldedFutureAndPrivateFacts);
  const k1ShieldedFacts = parsedShielded.length > 0 ? parsedShielded : base.k1ShieldedFacts;

  // llmlintScan
  const lintObj = asRecord(obj.llmlintScan);
  const lintTitle = nonEmptyString(lintObj?.title) ?? base.lintTitle;
  const lintSummary = nonEmptyString(lintObj?.summary) ?? base.lintSummary;
  let lintBadge = base.lintBadge;
  if (lintObj) {
    const slopCount = typeof lintObj.slopCount === 'number' ? lintObj.slopCount : null;
    const spans =
      typeof lintObj.protectedDialogueSpans === 'number' ? lintObj.protectedDialogueSpans : null;
    if (slopCount !== null && spans !== null) {
      lintBadge = `${slopCount} 命中 · ${spans} 处台词受保护`;
    } else if (slopCount !== null) {
      lintBadge = `${slopCount} 命中 · 台词受保护`;
    }
  }

  // readerAudit
  const auditObj = asRecord(obj.readerAudit);
  const reviewTitle = nonEmptyString(auditObj?.title) ?? base.reviewTitle;
  let reviewBadge = base.reviewBadge;
  const rawVerdict = nonEmptyString(auditObj?.overallVerdict);
  if (rawVerdict) {
    reviewBadge =
      rawVerdict === 'ready' ? '优良 · 可定稿' : rawVerdict === 'passed' ? '8 维合格' : rawVerdict;
  }
  let reviewHighlights = base.reviewHighlights;
  if (Array.isArray(auditObj?.highlights) && auditObj.highlights.length > 0) {
    const parsedHighlights: ReplayAuditHighlight[] = [];
    for (const item of auditObj.highlights) {
      const rec = asRecord(item);
      const dimension = nonEmptyString(rec?.dimension);
      const citation = nonEmptyString(rec?.citation);
      const comment = nonEmptyString(rec?.comment);
      if (dimension && (citation || comment)) {
        parsedHighlights.push({
          dimension,
          verdict: nonEmptyString(rec?.verdict) ?? '优',
          citation: citation ?? '',
          comment: comment ?? '',
        });
      }
    }
    if (parsedHighlights.length > 0) reviewHighlights = parsedHighlights;
  }

  // wordDiff
  const diffObj = asRecord(obj.wordDiff);
  const diffTitle = nonEmptyString(diffObj?.title) ?? base.diffTitle;
  let diffMeta = base.diffMeta;
  if (diffObj) {
    const filePath = nonEmptyString(diffObj.filePath);
    const commitFrom = nonEmptyString(diffObj.commitFrom);
    const commitTo = nonEmptyString(diffObj.commitTo);
    const metaParts: string[] = [];
    if (filePath) metaParts.push(filePath);
    if (commitFrom && commitTo) metaParts.push(`${commitFrom} → ${commitTo}`);
    else if (commitTo) metaParts.push(commitTo);
    if (metaParts.length > 0) diffMeta = metaParts.join(' · ');
  }
  let diffChanges = base.diffChanges;
  if (Array.isArray(diffObj?.changes) && diffObj.changes.length > 0) {
    const parsedChanges: ReplayWordDiffChange[] = [];
    for (const item of diffObj.changes) {
      const rec = asRecord(item);
      const before = nonEmptyString(rec?.before);
      const after = nonEmptyString(rec?.after);
      if (before && after) {
        parsedChanges.push({
          label: nonEmptyString(rec?.label) ?? '润色对比',
          before,
          after,
          ...(nonEmptyString(rec?.rationale) ? { rationale: nonEmptyString(rec?.rationale)! } : {}),
        });
      }
    }
    if (parsedChanges.length > 0) diffChanges = parsedChanges;
  }

  return {
    chapterLabel,
    zeroCostNotice,
    userPrompt,
    closureName: closure.name,
    closureBadge: closure.badge,
    closureReply: closure.reply,
    liuliName: liuli.name,
    liuliBadge: liuli.badge,
    liuliReply: liuli.reply,
    outlineCheckTitle,
    outlineCheckBadge,
    outlineCheckSummary,
    outlineDimensions,
    k1Title,
    k1Badge: base.k1Badge,
    k1Summary,
    k1IncludedFacts,
    k1ShieldedFacts,
    lintTitle,
    lintBadge,
    lintSummary,
    reviewTitle,
    reviewBadge,
    reviewHighlights,
    diffTitle,
    diffMeta,
    diffChanges,
  };
}

export function ShowcaseReplayPanel() {
  const projectPath = useAppStore((s) => s.currentProject?.path);
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const globalPersonaPresetId = useAppStore((s) => s.globalLeaderPersona?.presetId);
  const sandboxReplayData = useTourStore((s) => s.sandboxReplayData);
  const setSandboxReplayData = useTourStore((s) => s.setSandboxReplayData);
  const exitShowcaseAndCreateProject = useTourStore((s) => s.exitShowcaseAndCreateProject);
  const showToast = useToastStore((s) => s.showToast);

  const [persona, setPersona] = useState<ReplayPersona>(() =>
    globalPersonaPresetId === 'neko_liuli' ? 'neko_liuli' : 'closure_engineer',
  );
  const [draftInput, setDraftInput] = useState('');
  const [interceptVisible, setInterceptVisible] = useState(false);

  const { t } = useI18n(resolvedLocale);
  const en = !isChineseLocale(resolvedLocale); // i18n-guard-allow: 00000 demo book bilingual replay content per spec §1.2
  const copy = getTourCopy(resolvedLocale);

  // Best-effort read of bundled `.closure/showcase-replay.json` if not yet cached
  useEffect(() => {
    if (sandboxReplayData || !projectPath) return undefined;
    const readFile = getDesktopNamespace('fs')?.readFile;
    if (typeof readFile !== 'function') return undefined;
    let cancelled = false;
    const sep = projectPath.includes('\\') ? '\\' : '/';
    const replayPath = `${projectPath.replace(/[\\/]+$/, '')}${sep}.closure${sep}showcase-replay.json`;
    void (async () => {
      try {
        const rawText = await readFile(replayPath);
        if (cancelled || typeof rawText !== 'string' || !rawText.trim()) return;
        const parsed = JSON.parse(rawText) as unknown;
        if (!cancelled) setSandboxReplayData(parsed);
      } catch {
        // Built-in fallback snapshot already covers full replay content.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [projectPath, sandboxReplayData, setSandboxReplayData]);

  const replay = useMemo(
    () => mergeDiskReplay(en ? DEFAULT_EN_REPLAY : DEFAULT_ZH_REPLAY, sandboxReplayData, en), // i18n-guard-allow: 00000 demo book bilingual replay content per spec §1.2
    [en, sandboxReplayData],
  );

  const triggerSandboxIntercept = (e?: FormEvent) => {
    e?.preventDefault();
    setInterceptVisible(true);
    showToast(copy.sandboxReadonlyIntercept, 'info', 3600);
  };

  return (
    <PanelShell
      as="aside"
      surface="chrome"
      aria-label={t('guide.tour.replay.panelTitle')}
      className="showcase-replay-panel"
      data-testid="showcase-replay-panel"
      data-tour-target="tour-agent-replay"
      onDragOver={(e) => {
        if ((e.dataTransfer?.files?.length ?? 0) > 0) {
          e.preventDefault();
          e.stopPropagation();
        }
      }}
      onDrop={(e) => {
        if ((e.dataTransfer?.files?.length ?? 0) > 0) {
          e.preventDefault();
          e.stopPropagation();
          triggerSandboxIntercept();
        }
      }}
    >
      <header className="showcase-replay-panel__header">
        <div className="showcase-replay-panel__title-row">
          <span className="showcase-replay-panel__tag">{t('guide.tour.replay.panelTitle')}</span>
          <span className="showcase-replay-panel__chapter" data-testid="replay-chapter-label">
            {replay.chapterLabel}
          </span>
        </div>
        {replay.zeroCostNotice && (
          <p className="showcase-replay-card__desc" data-testid="replay-zero-cost-notice">
            {replay.zeroCostNotice}
          </p>
        )}

        <div className="showcase-replay-panel__persona-bar">
          <TabList
            size="small"
            appearance="subtle"
            className="showcase-replay-panel__persona-tabs"
            aria-label={t('guide.tour.replay.personaTabsAria')}
            selectedValue={persona}
            onTabSelect={(_, data) => {
              if (data.value === 'closure_engineer' || data.value === 'neko_liuli') {
                setPersona(data.value);
              }
            }}
          >
            <Tab
              value="closure_engineer"
              data-testid="replay-persona-closure"
              className={`showcase-replay-panel__persona-btn${persona === 'closure_engineer' ? ' is-active' : ''}`}
            >
              {replay.closureName}
            </Tab>
            <Tab
              value="neko_liuli"
              data-testid="replay-persona-liuli"
              className={`showcase-replay-panel__persona-btn${persona === 'neko_liuli' ? ' is-active' : ''}`}
            >
              {replay.liuliName}
            </Tab>
          </TabList>
          <span className="showcase-replay-panel__purifier-pill">
            <FluentIcon name="shield" width={13} height={13} />
            <span>{t('guide.tour.replay.purifierPill')}</span>
          </span>
        </div>
      </header>

      <PanelBody flush className="showcase-replay-panel__scroll">
        <div className="showcase-replay-panel__inner">
          {/* Author instruction */}
          <div className="showcase-replay-bubble showcase-replay-bubble--user">
            {replay.userPrompt}
          </div>

          {/* Companion bubble: switches tone dynamically while downstream artifacts stay 100% pure */}
          <ContentTransition transitionKey={persona}>
            <div
              className="showcase-replay-bubble showcase-replay-bubble--assistant"
              data-testid="replay-companion-bubble"
              data-persona={persona}
            >
              <div className="showcase-replay-bubble__speaker">
                <span>
                  {persona === 'closure_engineer'
                    ? `${replay.closureName} · ${replay.closureBadge}`
                    : `${replay.liuliName} · ${replay.liuliBadge}`}
                </span>
                <span>{t('guide.tour.replay.chatToneOnly')}</span>
              </div>
              <div>{persona === 'closure_engineer' ? replay.closureReply : replay.liuliReply}</div>
            </div>
          </ContentTransition>

          {/* 1. 11-D Outline Checkup */}
          <section className="showcase-replay-card" data-testid="replay-card-11d">
            <div className="showcase-replay-card__head">
              <span className="showcase-replay-card__title">{replay.outlineCheckTitle}</span>
              <span className="showcase-replay-card__pass">{replay.outlineCheckBadge}</span>
            </div>
            <p className="showcase-replay-card__desc">{replay.outlineCheckSummary}</p>
            <div className="showcase-replay-chips">
              {replay.outlineDimensions.map((dim) => (
                <span key={dim} className="showcase-replay-chip">
                  <FluentIcon name="check" width={12} height={12} /> {dim}
                </span>
              ))}
            </div>
          </section>

          {/* 2. k-1 Spoiler-Free Chapter Drawer */}
          <section className="showcase-replay-card" data-testid="replay-card-k1">
            <div className="showcase-replay-card__head">
              <span className="showcase-replay-card__title">{replay.k1Title}</span>
              <span className="showcase-replay-card__pass">{replay.k1Badge}</span>
            </div>
            <p className="showcase-replay-card__desc">{replay.k1Summary}</p>
            {replay.k1IncludedFacts.length > 0 && (
              <div className="showcase-replay-chips">
                {replay.k1IncludedFacts.map((fact) => (
                  <span key={fact} className="showcase-replay-chip">
                    {fact}
                  </span>
                ))}
              </div>
            )}
            {replay.k1ShieldedFacts.map((fact) => (
              <p key={fact} className="showcase-replay-card__desc">
                {fact}
              </p>
            ))}
          </section>

          {/* 3. llmlint 3-Layer Quote Mask + 8-D Cited Review */}
          <section className="showcase-replay-card" data-testid="replay-card-lint">
            <div className="showcase-replay-card__head">
              <span className="showcase-replay-card__title">{replay.lintTitle}</span>
              <span className="showcase-replay-card__pass">{replay.lintBadge}</span>
            </div>
            <p className="showcase-replay-card__desc">{replay.lintSummary}</p>
            <div className="showcase-replay-card__head showcase-replay-card__subhead">
              <span className="showcase-replay-card__title">{replay.reviewTitle}</span>
              <span className="showcase-replay-card__pass">{replay.reviewBadge}</span>
            </div>
            {replay.reviewHighlights.map((item) => (
              <div
                key={`${item.dimension}-${item.citation}`}
                className="showcase-replay-card__desc"
              >
                <strong>{`${item.dimension}（${item.verdict}）`}</strong>
                {item.citation ? ` · ${item.citation}` : ''}
                {item.comment ? ` — ${item.comment}` : ''}
              </div>
            ))}
          </section>

          {/* 4. Word-Level Polish LCS Diff Card */}
          <section className="showcase-replay-card" data-testid="replay-card-diff">
            <div className="showcase-replay-card__head">
              <span className="showcase-replay-card__title">{replay.diffTitle}</span>
              <span className="showcase-replay-card__pass">
                {t('guide.tour.replay.zeroPersonaBleed')}
              </span>
            </div>
            {replay.diffMeta && <p className="showcase-replay-card__desc">{replay.diffMeta}</p>}
            <div className="showcase-replay-diff" data-testid="replay-pure-diff-text">
              {replay.diffChanges.map((change, idx) => {
                const seg = splitInlineDiff(change.before, change.after);
                return (
                  <div
                    key={`${change.label}-${idx}`}
                    style={idx > 0 ? { marginTop: '8px' } : undefined}
                  >
                    <div className="showcase-replay-card__title">{change.label}</div>
                    <div>
                      {seg.prefix && <span>{seg.prefix}</span>}
                      {seg.deleted && <del>{seg.deleted}</del>}
                      {seg.inserted && <ins>{seg.inserted}</ins>}
                      {seg.suffix && <span>{seg.suffix}</span>}
                    </div>
                    {change.rationale && (
                      <p className="showcase-replay-card__desc">{change.rationale}</p>
                    )}
                  </div>
                );
              })}
            </div>
          </section>
        </div>
      </PanelBody>

      {/* Zero-billing Composer Guardrail */}
      <footer className="showcase-replay-panel__composer">
        {interceptVisible && (
          <div
            className="showcase-replay-panel__notice"
            role="status"
            data-testid="sandbox-readonly-notice"
          >
            <span>{copy.sandboxReadonlyIntercept}</span>
            <Button
              size="small"
              appearance="primary"
              className="showcase-sandbox-banner__btn showcase-sandbox-banner__btn--primary"
              onClick={() => {
                void exitShowcaseAndCreateProject();
              }}
            >
              {t('guide.tour.replay.createMyWorkBtn')}
            </Button>
          </div>
        )}
        <form className="showcase-replay-panel__form" onSubmit={triggerSandboxIntercept}>
          <Input
            size="small"
            className="showcase-replay-panel__input"
            value={draftInput}
            onChange={(_, data) => setDraftInput(data.value)}
            placeholder={t('guide.tour.replay.composerPlaceholder')}
            aria-label={t('guide.tour.replay.composerAria')}
            data-testid="sandbox-composer-input"
          />
          <Button
            type="submit"
            size="small"
            appearance="primary"
            className="spotlight-tour-btn spotlight-tour-btn--primary"
            data-testid="sandbox-composer-send"
          >
            {t('guide.tour.replay.sendBtn')}
          </Button>
        </form>
      </footer>
    </PanelShell>
  );
}
