import {
  antiClicheWordbankOverrideSchema,
  createDefaultChapterDistributionPolicy,
  mergeAntiClicheWordbanks,
  resolveEffectiveRatingTrack,
  type AntiClicheWordbankOverrideInput,
  type ChapterRuleOverrides,
  type WritingRulesConfig,
} from '@closure/shared-contracts';
import {
  compileCameraDiscipline,
  compileChapterTitleDirective,
  extractChapterRuleOverrides,
  loadAntiClicheWordbankOverrideSync,
  loadProjectWritingRulesSync,
} from '../writing-rules';

export { compileCameraDiscipline, compileChapterTitleDirective };

export interface CompiledBriefRuleAugmentation {
  povRule?: string;
  endingRule?: string;
  toneRule?: string;
  pacingRule?: string;
  doNotWriteItems: string[];
}

const BRIEF_POV_LABELS: Record<WritingRulesConfig['cameraDiscipline']['pov']['mode'], string> = {
  first_person_limited: '第一人称限知（「我」）',
  third_person_single: '单章单锚点第三人称限知',
  third_person_flexible_foil: '主锚点第三人称限知（关键爽点/反转允许短切烘托视角）',
  third_person_rotating: '分幕轮换第三人称限知',
  omniscient_observer: '全知调度视点',
  second_person_immersive: '第二人称沉浸（「你」）',
};

const BRIEF_ENDING_LABELS: Record<
  WritingRulesConfig['cameraDiscipline']['pacing']['endingDiscipline'],
  string
> = {
  concrete_image_freeze: '具象画面定格收尾（严禁章末旁白总结升华或下集预告）',
  cliffhanger_cut: '悬念陡断收尾（抉择落槌前半秒切黑，不补解释句）',
  natural_cadence: '余韵自然收束（随场景声光自然落句）',
};

/**
 * Wave 10.1B 统一写前禁用词编译入口：
 * 通过 `@closure/shared-contracts` 的 `mergeAntiClicheWordbanks` 合并用户追加词、项目自定义词库与
 * 镜头纪律套话簇，并严格剔除用户在 `removeCliches` / `removeCrutchWords` / `removeFilterWords` 中
 * 显式豁免的词条，确保写前提示与写后 lint 共享同一事实源。
 */
export function compilePreWriteBannedTerms(options: {
  projectCustomLexicon?: readonly string[];
  cameraForbiddenTerms?: readonly string[];
  wordbankOverride?: AntiClicheWordbankOverrideInput | null;
}): string[] {
  const parsedOverride = options.wordbankOverride
    ? antiClicheWordbankOverrideSchema.parse(options.wordbankOverride)
    : undefined;
  const merged = mergeAntiClicheWordbanks(parsedOverride, options.projectCustomLexicon);
  const exemptedSet = new Set(
    [
      ...(parsedOverride?.removeCliches ?? []),
      ...(parsedOverride?.removeCrutchWords ?? []),
      ...(parsedOverride?.removeFilterWords ?? []),
    ]
      .map((t) => t.trim())
      .filter((t) => t.length > 0),
  );

  // 用户在规则/预设中显式追加的词条排在最前，确保不会被 slice 截断；随后衔接镜头套话与默认反套话词库
  const orderedCandidates = [
    ...(parsedOverride?.addCliches ?? []),
    ...(parsedOverride?.addCrutchWords ?? []),
    ...(options.projectCustomLexicon ?? []),
    ...(options.cameraForbiddenTerms ?? []),
    ...merged.allPreWriteBannedTerms,
  ];

  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of orderedCandidates) {
    const trimmed = raw.trim();
    if (!trimmed || exemptedSet.has(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function createDefaultChapterDistributionPolicyForBrief(params: {
  projectPath?: string;
  artifacts: Readonly<Record<string, unknown>>;
  episodeId?: string;
  phaseId?: string;
  phaseTitle?: string;
  antiClicheWordbankOverride?: AntiClicheWordbankOverrideInput | null;
}): CompiledBriefRuleAugmentation | null {
  const config = loadProjectWritingRulesSync(params.projectPath, params.artifacts);
  const overrides: ChapterRuleOverrides | undefined = extractChapterRuleOverrides(
    params.artifacts,
    {
      projectPath: params.projectPath,
      episodeId: params.episodeId,
    },
  );
  const wordbankOverride =
    params.antiClicheWordbankOverride ??
    loadAntiClicheWordbankOverrideSync(params.projectPath, params.artifacts);

  if (!config && !overrides && !wordbankOverride) {
    return null;
  }

  const profile = config?.bookDistributionProfile ?? 'public_serialized';
  const effectiveOverrides: ChapterRuleOverrides | undefined =
    profile === 'public_serialized' && overrides?.distributionPolicy
      ? {
          ...overrides,
          distributionPolicy: {
            ...overrides.distributionPolicy,
            distributionMode: 'public_platform',
          },
        }
      : overrides;
  const baseDist = createDefaultChapterDistributionPolicy(
    effectiveOverrides?.distributionPolicy?.chapterKind ?? 'mainline',
    profile,
  );
  const distMode =
    effectiveOverrides?.distributionPolicy?.distributionMode ?? baseDist.distributionMode;
  const allowAdult = resolveEffectiveRatingTrack({
    bookDistributionProfile: profile,
    chapterDistributionMode: distMode,
  }).allowAdult;

  let povRule: string | undefined;
  let endingRule: string | undefined;
  let pacingRule: string | undefined;
  const toneBits: string[] = [];
  const doNotWriteItems: string[] = [];

  if (config) {
    const camera = compileCameraDiscipline(config.cameraDiscipline, {
      bookDistributionProfile: profile,
      distributionMode: distMode,
      chapterOverrides: effectiveOverrides,
    });
    const eff = camera.effectiveConfig;
    povRule = `${BRIEF_POV_LABELS[eff.pov.mode] ?? eff.pov.mode}（视距=${eff.pov.cameraDistance}）`;
    endingRule = BRIEF_ENDING_LABELS[eff.pacing.endingDiscipline] ?? eff.pacing.endingDiscipline;
    pacingRule = `推进=${eff.pacing.eventSpeed}，展开=${eff.pacing.expansion}，对白比重=${eff.dialogue.dialogueRatioTier}`;

    const prioritizedForbidden = compilePreWriteBannedTerms({
      projectCustomLexicon: eff.rhetoric.projectCustomLexicon,
      cameraForbiddenTerms: camera.activeForbiddenTerms,
      wordbankOverride,
    });
    if (prioritizedForbidden.length > 0) {
      doNotWriteItems.push(
        `禁用套话与自定义禁用词：${prioritizedForbidden.slice(0, 24).join('、')}`,
      );
    }

    const titleDirective = compileChapterTitleDirective(config.chapterTitlePolicy, {
      phaseId: params.phaseId,
      phaseTitle: params.phaseTitle,
      allowAdult,
      chapterOverrides: effectiveOverrides,
      includeCandidatesInstruction: config.chapterTitlePolicy.candidateCount >= 2,
    });
    if (titleDirective) {
      toneBits.push(titleDirective.replace(/\s+/g, ' ').trim());
    }

    if (allowAdult) {
      const effectiveTone =
        effectiveOverrides?.adultIntimacyOverride?.intimacyTone ??
        config.adultIntimacy.intimacyTone;
      const effectiveGate =
        effectiveOverrides?.adultIntimacyOverride?.arousalGatePolicy ??
        config.adultIntimacy.arousalGatePolicy;
      toneBits.push(
        `本章尺度档位：解限深度创作（${profile === 'adult_native_r18' ? '原生 R18' : '双轨 internal_unlocked'}，门禁=${effectiveGate}，基调=${effectiveTone}）`,
      );
    } else {
      const sexCap =
        effectiveOverrides?.ratingCeilingOverride?.sex ?? config.publicPlatformCeiling.sex;
      const vioCap =
        effectiveOverrides?.ratingCeilingOverride?.violence ??
        config.publicPlatformCeiling.violence;
      toneBits.push(`本章尺度档位：公开平台合规（上限 ${sexCap}/${vioCap}）`);
    }
  } else {
    if (effectiveOverrides) {
      if (effectiveOverrides.povMode) {
        povRule = BRIEF_POV_LABELS[effectiveOverrides.povMode] ?? effectiveOverrides.povMode;
      }
      if (effectiveOverrides.endingDiscipline) {
        endingRule =
          BRIEF_ENDING_LABELS[effectiveOverrides.endingDiscipline] ??
          effectiveOverrides.endingDiscipline;
      }
      if (
        allowAdult &&
        effectiveOverrides.distributionPolicy?.distributionMode === 'internal_unlocked'
      ) {
        toneBits.push('本章尺度档位：单章胶囊解限（internal_unlocked）');
      } else if (effectiveOverrides.ratingCeilingOverride) {
        toneBits.push(
          `本章尺度上限覆写：${effectiveOverrides.ratingCeilingOverride.sex}/${effectiveOverrides.ratingCeilingOverride.violence}`,
        );
      }
    }
    if (wordbankOverride) {
      const prioritizedForbidden = compilePreWriteBannedTerms({
        wordbankOverride,
      });
      if (prioritizedForbidden.length > 0) {
        doNotWriteItems.push(
          `禁用套话与自定义禁用词：${prioritizedForbidden.slice(0, 24).join('、')}`,
        );
      }
    }
  }

  if (overrides?.customChapterNotes?.trim()) {
    toneBits.push(`【本章作者特别叮嘱】${overrides.customChapterNotes.trim()}`);
  }

  return {
    ...(povRule ? { povRule } : {}),
    ...(endingRule ? { endingRule } : {}),
    ...(pacingRule ? { pacingRule } : {}),
    ...(toneBits.length > 0 ? { toneRule: toneBits.join('；') } : {}),
    doNotWriteItems,
  };
}
