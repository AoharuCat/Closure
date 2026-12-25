/**
 * 卡详情 + 编辑视图（E10.2b W5，design §3 视图 2——mockup 定稿）。
 *
 * 轻量表单（字段量小**不上 schema-driven-forms 全引擎**——design §3 拍板；blur/change
 * 落盘 + 回声抑制纪律照 spec/ui/schema-driven-forms，形态 mirror ProvenanceForm）：
 * - **键盘字段 blur 落盘**：title / claim 四件套（condensed 主张 + points/scenarios/
 *   counterexamples 三列表——textarea 每行一条）；**离散字段 change 即存**：词目 select
 *   （**optgroup 按大类分组**——as-built 形态，CR-2b-24 design 同步）/ tags chips 增删
 *   （整组替换——**基面 = 本地最新草稿非 store 远照**，CR-2b-14：两次快速操作第二次
 *   基面含第一次在途改动）/ 分歧 toggle。
 * - **回声抑制保草稿（Pattern 3）**：detail 服务器刷新只在（无未存改动 && 无在途保存）时
 *   重置草稿基线。
 * - **Pattern 3b（单 dirty 旗按字段分歧重算）**：任一字段保存成功后 dirty 按
 *   draftDiffersFrom(最新草稿, result.card) 重算——单字段保存不吞其他字段未 blur 草稿
 *   （CR-4/5）；空 title/condensed blur = 拒绝回显存量 + dirty 按分歧重算（mirror blurName）。
 * - **编辑即降级可见反馈**：已核卡内容编辑成功 → toast「回到待审」+ 状态徽章翻
 *   pending_review（slice 直写 result.card——基线即时刷新）。
 * - **讲法列表**：author / 引文快照 / 锚点坐标 + 跳转（打开材料派生 .md——项目车道应用内
 *   tab + reveal 文本定位；全局车道 clipboard 兜底，mirror 材料页 handleOpenDerived）/
 *   rank 三档控件（认可/正常/不认可——颜色级；rank 改级**不触发卡降级**，与内容编辑和人审
 *   状态动作正交）/ stale 提示。
 * - **状态动作**：标记已核 / 驳回（带理由输入）/ 救回（rejected 卡编辑入口禁用——F-15
 *   必须先救回，本视图 rejected 态全字段只读 + 理由回看）。
 */
import { useCallback, useEffect, useId, useRef, useState } from 'react';
import {
  CRAFT_TEACHING_RANKS,
  type CraftCardPatchInput,
  type CraftCardPatchResult,
  type CraftCardReviewInput,
  type CraftCardStatus,
  type CraftMediaTeaching,
  type CraftTeaching,
  type CraftTerm,
  type CraftTextTeaching,
  type MaterialDetail,
} from '@closure/shared-contracts';
import {
  Button,
  FluentIcon,
  Input,
  Select,
  Textarea,
  Tooltip,
} from '../../shared/components/fluent';
import { PanelError, PanelLoading } from '../../shared/components/panel';
import { registerCloseSaveParticipant } from '../../shared/hooks/closeSaveParticipants';
import { useI18n } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { useCraftStore } from '../../shared/store/craftStore';
import { useConfirmStore } from '../../shared/store/confirmStore';
import { useToastStore } from '../../shared/store/toastStore';
import { normalizePath } from '../../shared/utils/paths';
import { readFile } from '../../shared/api/filesystem';
import { copyMaterialPath, getMaterialDetail, revealInFolder } from '../../shared/api/materials';
import { CraftMediaTeachingView } from './CraftMediaTeachingView';
import { craftConfidenceTier, craftRankLabelKey, craftStatusBadgeKey } from './craftView';

/**
 * 来源三级徽章（E10.4 W3 additive）：讲法 originTier 三色——原作 muted（中性事实非成功态，
 * CR-16：materials-badge--muted 与注释语义一致，不用 --ok 成功系）/ 社区 info 蓝 /
 * 批评 amber 警示。缺席（unspecified 材料/旧行零迁移）不渲染徽章，与 originKind/bookTitle
 * 徽章并列同位（讲法行 materials-cell 排）。
 */
const ORIGIN_TIER_BADGE: Record<
  NonNullable<CraftTeaching['originTier']>,
  { cls: string; labelKey: string }
> = {
  original: { cls: 'materials-badge--muted', labelKey: 'craft.card.tierOriginal' },
  community: { cls: 'materials-badge--info', labelKey: 'craft.card.tierCommunity' },
  criticism: { cls: 'materials-badge--amber', labelKey: 'craft.card.tierCriticism' },
};

/** 键盘字段草稿（points/scenarios/counterexamples 三列表 = textarea 每行一条 join '\n'）。 */
type CardDraft = {
  title: string;
  condensed: string;
  points: string;
  scenarios: string;
  counterexamples: string;
};

function baselineDraft(card: {
  title: string;
  claim: { condensed: string; points: string[]; scenarios: string[]; counterexamples: string[] };
}): CardDraft {
  return {
    title: card.title,
    condensed: card.claim.condensed,
    points: card.claim.points.join('\n'),
    scenarios: card.claim.scenarios.join('\n'),
    counterexamples: card.claim.counterexamples.join('\n'),
  };
}

/** textarea 行归一（split + trim + 去空行——落盘与比较共用单源）。 */
function linesOf(text: string): string[] {
  return text
    .split('\n')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

/**
 * 草稿 ↔ 服务器基线字段级分歧（Pattern 3b——保草稿优先）。title/condensed 原样对照
 * （mirror draftDiffersFrom 先例）；三列表按**归一后行集**对照（trailing 空行等纯排版
 * 噪声不算分歧——否则永久武装回声抑制吞刷新）。
 */
function draftDiffersFrom(d: CardDraft, card: Parameters<typeof baselineDraft>[0]): boolean {
  return (
    d.title !== card.title ||
    d.condensed !== card.claim.condensed ||
    linesOf(d.points).join('\n') !== card.claim.points.join('\n') ||
    linesOf(d.scenarios).join('\n') !== card.claim.scenarios.join('\n') ||
    linesOf(d.counterexamples).join('\n') !== card.claim.counterexamples.join('\n')
  );
}

export function CraftCardDetail({ cardId }: { cardId: string }) {
  const targetCardId = cardId;
  const participantId = useId();
  const resolvedLocale = useAppStore((s) => s.resolvedLocale);
  const { t } = useI18n(resolvedLocale);
  const currentProject = useAppStore((s) => s.currentProject);
  const rawCard = useCraftStore((s) => s.craftCardDetail);
  const card = rawCard !== null && rawCard.cardId === targetCardId ? rawCard : null;
  const detailLoading = useCraftStore((s) => s.craftCardDetailLoading);
  const detailError = useCraftStore((s) => s.craftCardDetailError);
  const loadCraftCard = useCraftStore((s) => s.loadCraftCard);
  const clearCraftCard = useCraftStore((s) => s.clearCraftCard);
  const patchCraftCard = useCraftStore((s) => s.patchCraftCard);
  const deleteCraftCard = useCraftStore((s) => s.deleteCraftCard);
  const reviewCraftCard = useCraftStore((s) => s.reviewCraftCard);
  const terms = useCraftStore((s) => s.craftTerms);
  const openFile = useAppStore((s) => s.openFile);
  const showToast = useToastStore((s) => s.showToast);

  const mountedRef = useRef(true);
  const cardRef = useRef(card);
  cardRef.current = card;

  const [draft, setDraft] = useState<CardDraft | null>(null);
  const [dirty, setDirty] = useState(false);
  /** 在途保存计数（连发 blur 期间抑制回声重置）。 */
  const savingRef = useRef(0);
  const inFlightPromisesRef = useRef<Set<Promise<boolean>>>(new Set());
  /** 草稿镜像 ref（Pattern 3b：异步 save 回调读最新草稿，非闭包陈旧值）。 */
  const draftRef = useRef<CardDraft | null>(null);
  const lastSubmittedDraftRef = useRef<CardDraft | null>(null);
  const updateDraft = useCallback((next: CardDraft | null) => {
    draftRef.current = next;
    setDraft(next);
  }, []);
  /** 驳回理由输入态（展开式——非模态）。 */
  const [rejectOpen, setRejectOpen] = useState(false);
  const [rejectReason, setRejectReason] = useState('');
  const [tagInput, setTagInput] = useState('');
  const tagInputRef = useRef('');
  tagInputRef.current = tagInput;
  const tagComposingRef = useRef(false);

  useEffect(() => {
    void loadCraftCard(targetCardId, false);
  }, [targetCardId, loadCraftCard]);

  // 回声抑制基线重置：detail 刷新只在（无未存改动 && 无在途保存）时重置草稿。
  useEffect(() => {
    if (card === null || dirty || savingRef.current > 0) return;
    const base = baselineDraft(card);
    lastSubmittedDraftRef.current = base;
    updateDraft(base);
  }, [card, dirty, updateDraft]);

  const restoreSwitchedSelectionIfNeeded = (switched: {
    switched: boolean;
    nextId: string | null;
  }) => {
    if (!switched.switched) return;
    const currentId = useCraftStore.getState().craftCardDetailId;
    if (currentId !== targetCardId) return;
    if (switched.nextId === null) {
      useCraftStore.getState().clearCraftCard();
    } else {
      void useCraftStore.getState().loadCraftCard(switched.nextId, true);
    }
  };

  const savePatch = async (
    patch: CraftCardPatchInput['patch'],
    baselineOverride?: NonNullable<typeof card>,
  ): Promise<CraftCardPatchResult | null> => {
    const activeCard = baselineOverride ?? cardRef.current;
    if (activeCard === null || activeCard.cardId !== targetCardId) return null;
    const prevStatus: CraftCardStatus = activeCard.status;
    savingRef.current += 1;
    let switchedDuringSave: { switched: boolean; nextId: string | null } = {
      switched: !mountedRef.current && useCraftStore.getState().craftCardDetailId !== targetCardId,
      nextId: useCraftStore.getState().craftCardDetailId,
    };
    const unsub = useCraftStore.subscribe((s) => {
      if (s.craftCardDetailId !== targetCardId) {
        switchedDuringSave = { switched: true, nextId: s.craftCardDetailId };
      }
    });
    const runPromise = (async (): Promise<CraftCardPatchResult | null> => {
      try {
        const result = await patchCraftCard(targetCardId, patch);
        restoreSwitchedSelectionIfNeeded(switchedDuringSave);
        if (result.ok) {
          // 编辑即降级可见反馈：已核卡内容编辑 → 状态回待审（R5 uniform）。
          const downgraded = prevStatus === 'verified' && result.card.status === 'pending_review';
          showToast(
            downgraded ? t('craft.toast.savedDowngraded') : t('craft.toast.saved'),
            'success',
          );
          // Pattern 3b：dirty 按字段实际分歧重算（单字段保存不吞其他字段未 blur 草稿）。
          if (mountedRef.current) {
            const d = draftRef.current;
            setDirty(d !== null && draftDiffersFrom(d, result.card));
          }
        } else {
          if (cardRef.current) {
            lastSubmittedDraftRef.current = baselineDraft(cardRef.current);
          }
          showToast(
            t('craft.toast.saveFailed', { message: result.message ?? result.error }),
            'error',
          );
        }
        return result;
      } catch (err) {
        restoreSwitchedSelectionIfNeeded(switchedDuringSave);
        if (cardRef.current) {
          lastSubmittedDraftRef.current = baselineDraft(cardRef.current);
        }
        showToast(
          t('craft.toast.saveFailed', {
            message: err instanceof Error ? err.message : String(err),
          }),
          'error',
        );
        return null;
      } finally {
        unsub();
        savingRef.current -= 1;
      }
    })();
    const settledOk = runPromise.then((res) => res !== null && res.ok);
    inFlightPromisesRef.current.add(settledOk);
    void settledOk.finally(() => {
      inFlightPromisesRef.current.delete(settledOk);
    });
    return runPromise;
  };

  /** 非空键盘字段 blur（title/condensed——min(1) 契约）：空值拒绝回显 + dirty 重算。 */
  const blurRequiredField = (field: 'title' | 'condensed') => () => {
    const currentCard = cardRef.current;
    const currentDraft = draftRef.current;
    if (currentCard === null || currentDraft === null || currentCard.cardId !== targetCardId)
      return;
    const serverValue = field === 'title' ? currentCard.title : currentCard.claim.condensed;
    const submittedValue =
      lastSubmittedDraftRef.current !== null
        ? lastSubmittedDraftRef.current[field].trim()
        : serverValue;
    const next = currentDraft[field].trim();
    if (next === '') {
      if (serverValue === currentDraft[field]) return;
      const reverted = { ...currentDraft, [field]: serverValue };
      updateDraft(reverted);
      setDirty(draftDiffersFrom(reverted, currentCard));
      return;
    }
    if (next === submittedValue) return;
    lastSubmittedDraftRef.current = {
      ...(lastSubmittedDraftRef.current ?? baselineDraft(currentCard)),
      [field]: next,
    };
    void savePatch(
      field === 'title' ? { title: next } : { claim: { condensed: next } },
      currentCard,
    );
  };

  /** 三列表字段 blur（允许空表）：归一后与基线同 → 零 IPC。 */
  const blurListField = (field: 'points' | 'scenarios' | 'counterexamples') => () => {
    const currentCard = cardRef.current;
    const currentDraft = draftRef.current;
    if (currentCard === null || currentDraft === null || currentCard.cardId !== targetCardId)
      return;
    const serverValue = currentCard.claim[field].join('\n');
    const submittedValue =
      lastSubmittedDraftRef.current !== null
        ? linesOf(lastSubmittedDraftRef.current[field]).join('\n')
        : serverValue;
    const nextLines = linesOf(currentDraft[field]);
    const nextJoined = nextLines.join('\n');
    if (nextJoined === submittedValue) return;
    lastSubmittedDraftRef.current = {
      ...(lastSubmittedDraftRef.current ?? baselineDraft(currentCard)),
      [field]: nextJoined,
    };
    void savePatch({ claim: { [field]: nextLines } }, currentCard);
  };

  /** 离散动作（词目/分歧/tags/rank/状态机）落盘——不设草稿，change 即存。 */
  const runReview = async (input: CraftCardReviewInput, successKey: string) => {
    const scopedInput: CraftCardReviewInput = { ...input, cardId: targetCardId };
    let switchedDuringReview: { switched: boolean; nextId: string | null } = {
      switched: !mountedRef.current && useCraftStore.getState().craftCardDetailId !== targetCardId,
      nextId: useCraftStore.getState().craftCardDetailId,
    };
    const unsub = useCraftStore.subscribe((s) => {
      if (s.craftCardDetailId !== targetCardId) {
        switchedDuringReview = { switched: true, nextId: s.craftCardDetailId };
      }
    });
    try {
      const result = await reviewCraftCard(scopedInput);
      restoreSwitchedSelectionIfNeeded(switchedDuringReview);
      if (result.ok) {
        showToast(t(successKey), 'success');
        if (mountedRef.current) {
          setRejectOpen(false);
          setRejectReason('');
        }
      } else {
        showToast(
          t('craft.toast.reviewFailed', { message: result.message ?? result.error }),
          'error',
        );
      }
    } catch (err) {
      restoreSwitchedSelectionIfNeeded(switchedDuringReview);
      showToast(
        t('craft.toast.reviewFailed', {
          message: err instanceof Error ? err.message : String(err),
        }),
        'error',
      );
    } finally {
      unsub();
    }
  };

  const handleDeleteCard = async () => {
    const activeCard = cardRef.current;
    if (!activeCard || activeCard.cardId !== targetCardId) return;
    const confirmed = await useConfirmStore.getState().requestConfirm({
      title: t('craft.card.deleteTitle'),
      message: t('craft.card.deleteConfirm', { title: activeCard.title }),
      confirmLabel: t('common.delete'),
      cancelLabel: t('common.cancel'),
      variant: 'danger',
    });
    if (!confirmed) return;
    try {
      const result = await deleteCraftCard(targetCardId);
      if (result.ok) {
        showToast(t('craft.toast.deleted'), 'success');
      } else {
        showToast(
          t('craft.toast.deleteFailed', { message: result.message ?? result.error }),
          'error',
        );
      }
    } catch (err) {
      showToast(
        t('craft.toast.deleteFailed', {
          message: err instanceof Error ? err.message : String(err),
        }),
        'error',
      );
    }
  };

  /** 锚点回看：打开材料派生 .md（项目车道应用内 tab + reveal 文本定位；全局车道 clipboard 兜底）。 */
  const handleJumpAnchor = async (teaching: CraftTextTeaching) => {
    let detail: MaterialDetail | null = null;
    try {
      detail = await getMaterialDetail(teaching.materialId);
    } catch {
      detail = null;
    }
    const abs = detail?.derivedAbsPath ?? null;
    if (abs === null) {
      showToast(t('craft.card.anchorMissing'), 'warning');
      return;
    }
    if (detail !== null && detail.material.scope === 'project' && currentProject !== null) {
      try {
        const content = await readFile(abs);
        if (content === null) {
          showToast(t('craft.card.anchorMissing'), 'warning');
          return;
        }
        const normalized = normalizePath(abs);
        // reveal：text 精确定位优先（quote 引文快照），行号兜底（fileTabsSlice 契约）。
        openFile(normalized, normalized.split('/').pop() ?? 'material.md', content, {
          reveal: { line: 1, text: teaching.quote },
        });
        showToast(
          t('craft.card.anchorOpened', {
            para: `${teaching.anchor.paraStart}–${teaching.anchor.paraEnd}`,
          }),
          'success',
        );
      } catch {
        showToast(t('craft.card.anchorOpenFailed'), 'error');
      }
      return;
    }
    const copied = await copyMaterialPath(abs);
    showToast(
      copied ? t('craft.card.anchorPathCopied', { path: abs }) : t('craft.card.anchorOpenFailed'),
      copied ? 'info' : 'error',
    );
  };

  /** 媒体讲法溯源：定位原件所在目录（项目车道 revealInFolder；全局车道复制路径）。 */
  const handleJumpMediaSource = async (teaching: CraftMediaTeaching) => {
    let detail: MaterialDetail | null = null;
    try {
      detail = await getMaterialDetail(teaching.materialId);
    } catch {
      detail = null;
    }
    const abs = detail?.sourceAbsPath ?? null;
    if (abs === null) {
      showToast(t('craft.card.mediaSourceMissing'), 'warning');
      return;
    }
    if (detail !== null && detail.material.scope === 'project' && currentProject !== null) {
      try {
        // The reveal bridge is fire-and-forget: it cannot confirm that the
        // original still exists or that Explorer opened it. Do not claim success.
        revealInFolder(abs);
      } catch {
        showToast(t('craft.card.anchorOpenFailed'), 'error');
      }
      return;
    }
    const copied = await copyMaterialPath(abs);
    showToast(
      copied ? t('craft.card.anchorPathCopied', { path: abs }) : t('craft.card.anchorOpenFailed'),
      copied ? 'info' : 'error',
    );
  };

  /** tags 本地基面（CR-2b-14——Pattern 3b 家族）：增删 patch 的基面是本地最新草稿
   * （含在途未回读的改动），勿用 store 远照 card.tags——两次快速操作第二次覆写第一次。 */
  const tagsRef = useRef<string[] | null>(null);
  /** 在途 tags 写计数（回声同步守卫——mirror savingRef 纪律：在途期 card 刷新不重置基面）。 */
  const tagsSavingRef = useRef(0);

  // 基线同步：无在途 tags 写时 card 刷新即重置本地基面（patch 成功回读 result.card 即新基线）。
  useEffect(() => {
    if (card === null || tagsSavingRef.current > 0) return;
    tagsRef.current = card.tags;
  }, [card]);

  /**
   * tags 整组替换保存：失败回退本地基面到操作前值（服务器未变——savePatch 已 toast）；
   * 成功则 result.card 回读 + 计数归零 → 基线同步 effect 采纳服务器回显为新基面。
   */
  const saveTags = async (
    tags: string[],
    prev: string[],
    baselineOverride?: NonNullable<typeof card>,
  ) => {
    tagsSavingRef.current += 1;
    const result = await savePatch({ tags }, baselineOverride);
    if (result === null || !result.ok) tagsRef.current = prev;
    tagsSavingRef.current -= 1;
    return result !== null && result.ok;
  };

  const addTag = () => {
    const currentCard = cardRef.current;
    if (
      currentCard === null ||
      currentCard.cardId !== targetCardId ||
      currentCard.status === 'rejected'
    )
      return;
    const next = tagInputRef.current.trim();
    tagInputRef.current = '';
    if (mountedRef.current) setTagInput('');
    const base = tagsRef.current ?? currentCard.tags;
    if (next.length === 0 || base.includes(next)) return;
    const tags = [...base, next];
    tagsRef.current = tags;
    void saveTags(tags, base, currentCard);
  };

  const removeTag = (tag: string) => {
    const currentCard = cardRef.current;
    if (
      currentCard === null ||
      currentCard.cardId !== targetCardId ||
      currentCard.status === 'rejected'
    )
      return;
    const base = tagsRef.current ?? currentCard.tags;
    if (!base.includes(tag)) return;
    const tags = base.filter((x) => x !== tag);
    tagsRef.current = tags;
    void saveTags(tags, base, currentCard);
  };

  const flushDirtyFields = async (): Promise<boolean> => {
    let allOk = true;
    const currentCard = cardRef.current;
    const currentDraft = draftRef.current;
    if (
      currentCard !== null &&
      currentCard.cardId === targetCardId &&
      currentCard.status !== 'rejected' &&
      !tagComposingRef.current &&
      tagInputRef.current.trim().length > 0
    ) {
      const nextTag = tagInputRef.current.trim();
      tagInputRef.current = '';
      if (mountedRef.current) setTagInput('');
      const base = tagsRef.current ?? currentCard.tags;
      if (!base.includes(nextTag)) {
        const nextTags = [...base, nextTag];
        tagsRef.current = nextTags;
        const ok = await saveTags(nextTags, base, currentCard);
        if (!ok) allOk = false;
      }
    }
    if (
      currentCard !== null &&
      currentDraft !== null &&
      currentCard.cardId === targetCardId &&
      currentCard.status !== 'rejected'
    ) {
      const submitted = lastSubmittedDraftRef.current ?? baselineDraft(currentCard);
      let titlePatch: string | undefined;
      const claimPatch: NonNullable<CraftCardPatchInput['patch']['claim']> = {};
      let hasClaimPatch = false;

      const nextTitle = currentDraft.title.trim();
      if (nextTitle !== '' && nextTitle !== submitted.title.trim()) {
        titlePatch = nextTitle;
      }
      const nextCondensed = currentDraft.condensed.trim();
      if (nextCondensed !== '' && nextCondensed !== submitted.condensed.trim()) {
        claimPatch.condensed = nextCondensed;
        hasClaimPatch = true;
      }
      for (const field of ['points', 'scenarios', 'counterexamples'] as const) {
        const nextLines = linesOf(currentDraft[field]);
        if (nextLines.join('\n') !== linesOf(submitted[field]).join('\n')) {
          claimPatch[field] = nextLines;
          hasClaimPatch = true;
        }
      }
      if (titlePatch !== undefined || hasClaimPatch) {
        lastSubmittedDraftRef.current = {
          title: titlePatch ?? submitted.title,
          condensed: claimPatch.condensed ?? submitted.condensed,
          points: claimPatch.points !== undefined ? claimPatch.points.join('\n') : submitted.points,
          scenarios:
            claimPatch.scenarios !== undefined
              ? claimPatch.scenarios.join('\n')
              : submitted.scenarios,
          counterexamples:
            claimPatch.counterexamples !== undefined
              ? claimPatch.counterexamples.join('\n')
              : submitted.counterexamples,
        };
        const res = await savePatch(
          {
            ...(titlePatch !== undefined ? { title: titlePatch } : {}),
            ...(hasClaimPatch ? { claim: claimPatch } : {}),
          },
          currentCard,
        );
        if (res === null || !res.ok) allOk = false;
      }
    }
    if (inFlightPromisesRef.current.size > 0) {
      const results = await Promise.all([...inFlightPromisesRef.current]);
      if (results.some((r) => !r)) allOk = false;
    }
    return allOk;
  };

  const flushRef = useRef(flushDirtyFields);
  flushRef.current = flushDirtyFields;

  useEffect(() => {
    mountedRef.current = true;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 's') {
        void flushRef.current();
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    const unregister = registerCloseSaveParticipant(`craft-card:${participantId}`, {
      labelKey: 'craft.detail.label',
      prepare: async () => {
        const ok = await flushRef.current();
        if (!ok) throw new Error('craft-card-save-failed');
      },
      discard: () => {},
    });
    return () => {
      mountedRef.current = false;
      window.removeEventListener('keydown', onKeyDown, true);
      unregister();
      void flushRef.current();
    };
  }, [participantId]);

  const rejected = card?.status === 'rejected';
  const tier = card !== null ? craftConfidenceTier(card.confidence) : null;
  // 词目 select 选项：active 词目 + 当前词目（pending 也呈现——归类必填，pending 也是行），
  // **optgroup 按大类分组**（as-built 形态，CR-2b-24——大类进组头，非逐项后缀）。
  const termGroups = (() => {
    if (card === null) return [] as Array<{ category: string; terms: CraftTerm[] }>;
    const active = terms.filter((x) => x.status === 'active');
    const current = terms.find((x) => x.termId === card.termId);
    const list =
      current !== undefined && current.status !== 'active' ? [...active, current] : active;
    const groups: Array<{ category: string; terms: CraftTerm[] }> = [];
    for (const term of list) {
      const last = groups[groups.length - 1];
      if (last !== undefined && last.category === term.category) last.terms.push(term);
      else groups.push({ category: term.category, terms: [term] });
    }
    return groups;
  })();

  return (
    <div className="craft-detail-content" data-craft-detail={cardId}>
      <div className="materials-toolbar">
        <Tooltip label={t('craft.card.back')} placement="top">
          <Button
            type="button"
            size="small"
            appearance="subtle"
            icon={<FluentIcon name="back" />}
            className="materials-iconbtn"
            aria-label={t('craft.card.back')}
            onClick={clearCraftCard}
          />
        </Tooltip>
        {card !== null && (
          <span
            className={`materials-badge ${
              card.status === 'pending_review'
                ? 'materials-badge--amber'
                : card.status === 'rejected'
                  ? 'materials-badge--danger'
                  : 'materials-badge--ok'
            }`}
            data-craft-status={card.status}
          >
            {t(craftStatusBadgeKey(card.status))}
          </span>
        )}
        {tier !== null && (
          <Tooltip
            label={t('craft.confidence.tooltip', { value: (card?.confidence ?? 0).toFixed(2) })}
            placement="top"
          >
            <span className="materials-chip" data-craft-confidence={tier}>
              {t(`craft.confidence.${tier}`)}
            </span>
          </Tooltip>
        )}
        {card?.dispute && (
          <span className="materials-badge materials-badge--warn" data-craft-dispute="true">
            {t('craft.badge.dispute')}
          </span>
        )}
        <span className="materials-toolbar-spacer" />
        {/* 状态动作：verify（pending 时）/ reject（pending+verified）/ recover（rejected）。 */}
        {card?.status === 'pending_review' && (
          <Button
            type="button"
            size="small"
            appearance="primary"
            className="materials-browsebtn"
            data-craft-action="verify"
            onClick={() => {
              void runReview({ cardId, action: 'verify' }, 'craft.toast.verified');
            }}
          >
            {t('craft.card.verify')}
          </Button>
        )}
        {(card?.status === 'pending_review' || card?.status === 'verified') && (
          <Button
            type="button"
            size="small"
            appearance="secondary"
            className="materials-browsebtn"
            data-craft-action="reject"
            onClick={() => setRejectOpen((v) => !v)}
          >
            {t('craft.card.reject')}
          </Button>
        )}
        {rejected && (
          <Button
            type="button"
            size="small"
            appearance="primary"
            className="materials-browsebtn"
            data-craft-action="recover"
            onClick={() => {
              void runReview({ cardId, action: 'recover' }, 'craft.toast.recovered');
            }}
          >
            {t('craft.card.recover')}
          </Button>
        )}
        {card !== null && (
          <Button
            type="button"
            size="small"
            appearance="subtle"
            icon={<FluentIcon name="delete" />}
            className="materials-browsebtn"
            data-craft-action="delete"
            aria-label={t('craft.card.delete')}
            onClick={() => {
              void handleDeleteCard();
            }}
          >
            {t('craft.card.delete')}
          </Button>
        )}
      </div>

      {/* 驳回理由输入（展开式）+ rejected 理由回看。 */}
      {rejectOpen && card !== null && (
        <div className="materials-form materials-form--card" data-craft-reject-form="true">
          <div className="materials-form-row">
            <label className="materials-form-field craft-flex-field">
              <span className="materials-form-label">{t('craft.card.rejectReasonLabel')}</span>
              <Input
                size="small"
                type="text"
                className="materials-form-input-root"
                input={
                  {
                    className: 'materials-form-input',
                    'data-craft-field': 'rejectReason',
                  } as Record<string, unknown>
                }
                value={rejectReason}
                onChange={(e) => setRejectReason(e.target.value)}
              />
            </label>
            <Button
              type="button"
              size="small"
              appearance="primary"
              className="materials-browsebtn"
              data-craft-action="reject-confirm"
              onClick={() => {
                void runReview(
                  {
                    cardId,
                    action: 'reject',
                    ...(rejectReason.trim().length > 0
                      ? { rejectReason: rejectReason.trim() }
                      : {}),
                  },
                  'craft.toast.rejected',
                );
              }}
            >
              {t('craft.card.rejectConfirm')}
            </Button>
          </div>
        </div>
      )}
      {card !== null && card.status === 'rejected' && card.rejectReason !== null && (
        <div className="materials-form-error" data-craft-reject-reason={card.rejectReason}>
          {t('craft.card.rejectReasonShown', { reason: card.rejectReason })}
        </div>
      )}

      {/* W7b：加载 / 错误 → 共享 PanelLoading / PanelError。 */}
      {detailLoading && card === null && (
        <PanelLoading
          className="materials-state"
          rows={5}
          twoLine
          label={t('craft.list.loading')}
        />
      )}
      {detailError !== null && (
        <PanelError
          className="materials-state"
          title={t('craft.list.error', { message: detailError })}
        />
      )}
      {card !== null && draft !== null && (
        <div className="craft-detail-body">
          <div className="materials-form materials-form--card">
            <div className="materials-form-row">
              <label className="materials-form-field craft-title-field">
                <span className="materials-form-label">{t('craft.card.title')}</span>
                <Input
                  size="small"
                  type="text"
                  className="materials-form-input-root"
                  input={
                    { className: 'materials-form-input', 'data-craft-field': 'title' } as Record<
                      string,
                      unknown
                    >
                  }
                  value={draft.title}
                  disabled={rejected}
                  onChange={(e) => {
                    setDirty(true);
                    updateDraft({ ...draft, title: e.target.value });
                  }}
                  onBlur={blurRequiredField('title')}
                />
              </label>
              {/* 词目（大类恒跟随 term——F-15 无独立大类编辑；select change 即存）。 */}
              <label className="materials-form-field">
                <span className="materials-form-label">{t('craft.card.term')}</span>
                <Select
                  className="materials-form-select"
                  value={card.termId}
                  disabled={rejected}
                  onChange={(e) => {
                    if (e.target.value !== card.termId) void savePatch({ termId: e.target.value });
                  }}
                  data-craft-field="term"
                >
                  {termGroups.map((group) => (
                    <optgroup key={group.category} label={t(`craft.category.${group.category}`)}>
                      {group.terms.map((term) => (
                        <option key={term.termId} value={term.termId}>
                          {term.name}
                          {term.status === 'pending' ? t('craft.terms.pendingSuffix') : ''}
                        </option>
                      ))}
                    </optgroup>
                  ))}
                </Select>
              </label>
              {/* 分歧标记人审确认/取消（R4——LLM 判 + 人审确认；dispute patch）。 */}
              <label className="materials-form-field">
                <span className="materials-form-label">{t('craft.card.disputeToggle')}</span>
                <Button
                  type="button"
                  size="small"
                  appearance="subtle"
                  className={`materials-chip materials-crafttag${card.dispute ? ' is-active' : ''}`}
                  disabled={rejected}
                  onClick={() => {
                    void savePatch({ dispute: !card.dispute });
                  }}
                  data-craft-action="dispute-toggle"
                >
                  {card.dispute ? t('craft.card.disputeOn') : t('craft.card.disputeOff')}
                </Button>
              </label>
            </div>
            {/* tags 自由 chips 增删（R10——整组替换 change 即存；与受控词表正交）。 */}
            <div className="materials-form-row">
              <div className="materials-form-field craft-flex-field">
                <span className="materials-form-label">{t('craft.card.tags')}</span>
                <div className="materials-cell">
                  {card.tags.map((tag) => (
                    <span key={tag} className="materials-chip">
                      #{tag}
                      {!rejected && (
                        <Button
                          type="button"
                          size="small"
                          appearance="subtle"
                          icon={<FluentIcon name="close" className="craft-tag-remove-icon" />}
                          className="materials-iconbtn craft-tag-remove-btn"
                          aria-label={t('craft.card.tagRemove', { tag })}
                          disabled={rejected}
                          onClick={() => removeTag(tag)}
                          data-craft-action="tag-remove"
                        />
                      )}
                    </span>
                  ))}
                  {!rejected && (
                    <>
                      <Input
                        size="small"
                        type="text"
                        className="craft-tag-input-root"
                        input={
                          {
                            className: 'materials-form-input',
                            'data-craft-field': 'tag-input',
                          } as Record<string, unknown>
                        }
                        value={tagInput}
                        placeholder={t('craft.card.tagPlaceholder')}
                        onCompositionStart={() => {
                          tagComposingRef.current = true;
                        }}
                        onCompositionEnd={() => {
                          tagComposingRef.current = false;
                        }}
                        onChange={(e) => {
                          tagInputRef.current = e.target.value;
                          setTagInput(e.target.value);
                        }}
                        onBlur={() => {
                          if (tagComposingRef.current) return;
                          if (tagInputRef.current.trim()) addTag();
                        }}
                        onKeyDown={(e) => {
                          if (
                            e.nativeEvent.isComposing ||
                            tagComposingRef.current ||
                            e.keyCode === 229
                          )
                            return;
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            addTag();
                          }
                        }}
                      />
                      <Button
                        type="button"
                        size="small"
                        appearance="secondary"
                        className="materials-browsebtn"
                        onClick={addTag}
                        data-craft-action="tag-add"
                      >
                        {t('craft.card.tagAdd')}
                      </Button>
                    </>
                  )}
                </div>
              </div>
            </div>
            {/* claim 四件套（condensed 非空硬底；三列表每行一条）。 */}
            <div className="materials-form-row">
              <label className="materials-form-field craft-wide-field">
                <span className="materials-form-label">{t('craft.card.condensed')}</span>
                <Textarea
                  size="small"
                  className="materials-form-input-root"
                  textarea={
                    {
                      className: 'materials-form-input',
                      'data-craft-field': 'condensed',
                    } as Record<string, unknown>
                  }
                  rows={3}
                  value={draft.condensed}
                  disabled={rejected}
                  onChange={(e) => {
                    setDirty(true);
                    updateDraft({ ...draft, condensed: e.target.value });
                  }}
                  onBlur={blurRequiredField('condensed')}
                />
              </label>
            </div>
            {(['points', 'scenarios', 'counterexamples'] as const).map((field) => (
              <div className="materials-form-row" key={field}>
                <label className="materials-form-field craft-wide-field">
                  <span className="materials-form-label">{t(`craft.card.${field}`)}</span>
                  <Textarea
                    size="small"
                    className="materials-form-input-root"
                    textarea={
                      { className: 'materials-form-input', 'data-craft-field': field } as Record<
                        string,
                        unknown
                      >
                    }
                    rows={Math.max(2, linesOf(draft[field]).length)}
                    value={draft[field]}
                    disabled={rejected}
                    placeholder={t('craft.card.listFieldPlaceholder')}
                    onChange={(e) => {
                      setDirty(true);
                      updateDraft({ ...draft, [field]: e.target.value });
                    }}
                    onBlur={blurListField(field)}
                  />
                </label>
              </div>
            ))}
          </div>

          {/* 讲法列表（Wikidata statement 形态——author/引文快照/锚点/rank/stale）。 */}
          <div className="craft-grouphead">
            <FluentIcon name="quote" className="craft-grouphead-icon" />
            <span className="craft-grouphead-name">
              {t('craft.card.teachings', { count: card.teachings.length })}
            </span>
          </div>
          {card.teachings.map((teaching) =>
            teaching.evidenceKind === 'media' ? (
              <CraftMediaTeachingView
                key={teaching.teachingId}
                teaching={teaching}
                rejected={rejected}
                onJumpMediaSource={(item) => {
                  void handleJumpMediaSource(item);
                }}
                onChangeRank={(rank) => {
                  void runReview(
                    { cardId, teachingRank: { teachingId: teaching.teachingId, rank } },
                    'craft.toast.rankSaved',
                  );
                }}
                t={t}
              />
            ) : (
              <div
                key={teaching.teachingId}
                className="craft-teaching"
                data-craft-teaching={teaching.teachingId}
                data-craft-evidence-kind="text"
              >
                <div className="materials-cell">
                  <span className="materials-chip materials-chip--tier">
                    {teaching.author ?? t('craft.card.unknownAuthor')}
                  </span>
                  {/* 来源徽章（E10.3b W6 additive）：拆书实例讲法带书名 chip——教程主张
                    （默认/absent/doc_claim）不显示，与 10.2 既有讲法视觉零 churn。 */}
                  {teaching.originKind === 'decon_instance' && (
                    <span
                      className="materials-badge materials-badge--ok"
                      data-craft-origin="decon_instance"
                      data-craft-origin-book={teaching.bookTitle ?? undefined}
                    >
                      {teaching.bookTitle != null && teaching.bookTitle.trim().length > 0
                        ? t('craft.card.originDecon', { book: teaching.bookTitle })
                        : t('craft.card.originDeconNoTitle')}
                    </span>
                  )}
                  {/* 来源三级徽章（E10.4 W3 additive）：材料 provenance.tier 透传讲法——三色 +
                    缺席不显示（unspecified/旧行零迁移），与 originKind/bookTitle 徽章并列同位。 */}
                  {teaching.originTier !== undefined && (
                    <span
                      className={`materials-badge ${ORIGIN_TIER_BADGE[teaching.originTier].cls}`}
                      data-craft-origin-tier={teaching.originTier}
                    >
                      {t(ORIGIN_TIER_BADGE[teaching.originTier].labelKey)}
                    </span>
                  )}
                  {teaching.stale && (
                    <Tooltip label={t('craft.card.staleHint')} placement="top">
                      <span
                        className="materials-badge materials-badge--amber"
                        data-craft-stale="true"
                      >
                        {t('craft.badge.stale')}
                      </span>
                    </Tooltip>
                  )}
                  <span className="craft-teaching-spacer" />
                  {/* 锚点回看（材料已删时 getMaterialDetail 落空 → 诚实 warn）。 */}
                  <Tooltip
                    label={t('craft.card.anchorHint', {
                      para: `${teaching.anchor.paraStart}–${teaching.anchor.paraEnd}`,
                      chars: `${teaching.anchor.charStart}–${teaching.anchor.charEnd}`,
                    })}
                    placement="top"
                  >
                    <Button
                      type="button"
                      size="small"
                      appearance="subtle"
                      icon={<FluentIcon name="eye" />}
                      className="materials-iconbtn"
                      aria-label={t('craft.card.anchorJump')}
                      onClick={() => {
                        void handleJumpAnchor(teaching);
                      }}
                      data-craft-action="anchor-jump"
                    />
                  </Tooltip>
                </div>
                <blockquote className="craft-compare-quote">{teaching.quote}</blockquote>
                {teaching.note !== null && (
                  <div className="materials-form-loading">{teaching.note}</div>
                )}
                {/* rank 三档控件（approved=人审显式认可；改级不动卡状态——与编辑降级正交）。 */}
                <div className="materials-cell">
                  {CRAFT_TEACHING_RANKS.map((rank) => (
                    <Button
                      key={rank}
                      type="button"
                      size="small"
                      appearance="subtle"
                      className={`craft-rankbtn craft-rankbtn--${rank}${teaching.rank === rank ? ' is-active' : ''}`}
                      disabled={rejected}
                      onClick={() => {
                        if (teaching.rank !== rank) {
                          void runReview(
                            { cardId, teachingRank: { teachingId: teaching.teachingId, rank } },
                            'craft.toast.rankSaved',
                          );
                        }
                      }}
                      data-craft-rank={`${teaching.teachingId}:${rank}`}
                    >
                      {t(craftRankLabelKey(rank))}
                    </Button>
                  ))}
                </div>
              </div>
            ),
          )}
        </div>
      )}
    </div>
  );
}
