import {
  auditRescueResultSchema,
  type AuditRescueResult,
  type WritingRulesConfig,
} from '@closure/shared-contracts';

export interface RedlineRuleEntry {
  term: string;
  imagerySub: string;
  displacementSub: string;
  strictOnly?: boolean;
}

export const REDLINE_SUBSTITUTION_TABLE: readonly RedlineRuleEntry[] = [
  { term: '衣衫尽褪', imagerySub: '烛影摇曳', displacementSub: '衣领微敞' },
  { term: '赤裸相对', imagerySub: '呼吸相闻', displacementSub: '指尖相抵' },
  { term: '赤裸', imagerySub: '单薄', displacementSub: '腕骨' },
  { term: '撕扯', imagerySub: '拂乱', displacementSub: '攥紧' },
  { term: '滚烫紧贴', imagerySub: '暖意漫染', displacementSub: '指节轻抵' },
  { term: '滚烫', imagerySub: '微灼', displacementSub: '温热' },
  { term: '交缠', imagerySub: '交叠', displacementSub: '相扣' },
  { term: '纠缠一整夜', imagerySub: '灯火摇曳至晓', displacementSub: '十指紧扣未松' },
  { term: '喘息', imagerySub: '轻颤', displacementSub: '屏息' },
  { term: '呻吟', imagerySub: '低喃', displacementSub: '轻叹' },
  { term: '下腹', imagerySub: '心口', displacementSub: '腕间' },
  { term: '双腿', imagerySub: '身影', displacementSub: '衣摆' },
  { term: '跨坐', imagerySub: '俯近', displacementSub: '侧身' },
  { term: '侵占', imagerySub: '笼罩', displacementSub: '迫近' },
  { term: '占有', imagerySub: '定格', displacementSub: '扣住' },
  { term: '津液', imagerySub: '微凉', displacementSub: '气息' },
  { term: '情欲', imagerySub: '暗涌', displacementSub: '悸动' },
  { term: '欲望', imagerySub: '暗潮', displacementSub: '心绪' },
  { term: '胸口起伏', imagerySub: '烛火明灭', displacementSub: '肩线微绷', strictOnly: true },
  { term: '贴合', imagerySub: '相映', displacementSub: '轻触', strictOnly: true },
  { term: '锁骨以下', imagerySub: '光影深处', displacementSub: '袖口边缘', strictOnly: true },
];

export const SENSUAL_BREATH_CUE_RE =
  /(床|被褥|锦被|衣衫|衣襟|衣领|锁骨|颈侧|脖颈|耳畔|耳垂|耳廓|嘴唇|唇瓣|唇齿|亲吻|热吻|吻住|拥入|怀里|怀中|腰间|腰肢|腰窝|小腹|下腹|腿间|大腿|肌肤|酥软|酥麻|滚烫|潮红|绯红|缠绵|娇喘|轻喘|低喘|呻吟|情欲|暧昧|贴紧|紧贴|抚摸|摩挲|吮|舔|揉捏|褪下|剥去|赤裸|春光|帷幔|帐钩)/u;

export const ATHLETIC_ACTION_BREATH_CUE_RE =
  /(跑|奔|冲刺|起跑|跑道|赛场|比赛|训练|单膝|撑地|屈膝|体力|汗|气喘|微微喘息|喘息着抬起头|喘息着站|喘息未定|喘息片刻|喘息了一声|倒吸|激战|战斗|搏斗|交手|逃亡|攀爬|追逐|跃起|落地|跌坐|力竭|疲惫|精疲力尽|草坪|草地|球场|擂台|战场|招式|魔力|觉醒)/u;

/**
 * Known static offline fallback prose templates (including prefix slices) from
 * deterministic placeholders. Never allow unrelated boilerplate prose to overwrite
 * a chapter manuscript.
 */
export const STATIC_OFFLINE_TEMPLATE_SIGNATURES: readonly string[] = [
  '窗外骤雨急促敲打',
  '室内烛芯啪地爆开一朵滚烫灯花',
  '交错的影子在暗色帷幔上剧烈摇曳',
  '指尖抵住微凉的桌',
  '杯中琥珀色茶汤随轻颤荡开层层密纹',
  '半掩的窗隙漏入一',
  '垂落的衣袖在昏黄光影里交叠',
  '滚烫的指腹顺着微',
  '他的掌心稳稳覆上',
  '指节克制地摩挲过微湿的发尾',
  '温热的指尖轻轻扣',
  '额头相抵的瞬刻视线交错失焦',
  '摇晃的灯影终于彻',
  '未尽的低语被翻涌',
  '冷冽锋芒在电光石',
  '凌厉劲风正面交锋',
  '静默在昏暗光影里',
  '夜色沉沉压住窗棂',
  '空气仿佛在这一刻',
  '烛影顺着窗棂悄然',
  '指节隔着微凉衣袖',
  '窗外风声与光影悄然漫过眼底',
  '指尖顺着微凉袖口轻轻收紧',
  '光影流转呼吸微澜',
  '指尖轻扣袖口微拢',
];

/** Extract trimmed, deduplicated custom forbidden words from `writing-rules.json`. */
export function extractProjectCustomBannedWords(
  writingRules: Pick<WritingRulesConfig, 'cameraDiscipline'> | null | undefined,
): string[] {
  const raw = writingRules?.cameraDiscipline?.rhetoric?.projectCustomLexicon;
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out = new Set<string>();
  for (const term of raw) {
    if (typeof term === 'string' && term.trim().length > 0) out.add(term.trim());
  }
  return Array.from(out);
}

export function parseKeywordsFromReason(reason: string | undefined, extraInput: string): string[] {
  const out = new Set<string>();
  for (const part of extraInput.split(/[,，、;；\n]+/)) {
    const trimmed = part.trim();
    if (trimmed.length >= 2) out.add(trimmed);
  }
  if (reason) {
    const quotedMatches = reason.matchAll(/[「『“"【]([^」』”"】]{2,24})[」』”"】]/g);
    for (const m of quotedMatches) {
      if (m[1]?.trim()) out.add(m[1].trim());
    }
  }
  return Array.from(out);
}

/** Merge platform rejection reason keywords, manual keywords, and project custom forbidden words. */
export function mergeAuditRescueKeywords(
  reason: string | undefined,
  extraInput: string,
  projectBannedWords?: readonly string[],
): string[] {
  const out = new Set<string>(parseKeywordsFromReason(reason, extraInput));
  for (const word of projectBannedWords ?? []) {
    const trimmed = word.trim();
    if (trimmed.length > 0) out.add(trimmed);
  }
  return Array.from(out);
}

export interface ParsedAuditRescueIpcOutcome {
  result: AuditRescueResult | null;
  manualIntervention: { required: boolean; notice?: string } | null;
  explicitError: string | null;
}

export function parseAuditRescueIpcResponse(input: {
  rawRes: unknown;
  textToScan: string;
  extraKeywords: readonly string[];
  allowAdultTrack: boolean;
  sanitize: (
    result: AuditRescueResult,
    options: { explicitKeywords?: readonly string[]; allowAdultTrack?: boolean },
  ) => AuditRescueResult;
  t: (key: string) => string;
}): ParsedAuditRescueIpcOutcome {
  const { rawRes, textToScan, extraKeywords, allowAdultTrack, sanitize, t } = input;
  const rawRecord =
    rawRes && typeof rawRes === 'object' && !Array.isArray(rawRes)
      ? (rawRes as Record<string, unknown>)
      : null;
  const rawManualRequired = rawRecord?.manualInterventionRequired === true;
  const rawManualNotice =
    typeof rawRecord?.manualInterventionNotice === 'string' &&
    rawRecord.manualInterventionNotice.trim()
      ? rawRecord.manualInterventionNotice.trim()
      : undefined;
  if (rawRecord?.ok === false) {
    const errCode = typeof rawRecord.code === 'string' ? rawRecord.code.trim() : '';
    const errMsg = typeof rawRecord.error === 'string' ? rawRecord.error.trim() : '';
    return {
      result: null,
      manualIntervention: null,
      explicitError:
        errCode === 'DUAL_TRACK_ISOLATED'
          ? t('auditRescue.dualTrackIsolatedError')
          : errMsg || t('auditRescue.scanFailedBanner'),
    };
  }
  const parsed = auditRescueResultSchema.safeParse(rawRes);
  if (!parsed.success) {
    return { result: null, manualIntervention: null, explicitError: null };
  }
  const offsetsMatchBuffer = parsed.data.anchors.every(
    (a) =>
      a.startOffset >= 0 &&
      a.endOffset <= textToScan.length &&
      textToScan.slice(a.startOffset, a.endOffset) === a.originalText,
  );
  if (!offsetsMatchBuffer) {
    return { result: null, manualIntervention: null, explicitError: null };
  }
  return {
    result: sanitize(parsed.data, {
      explicitKeywords: extraKeywords,
      allowAdultTrack,
    }),
    manualIntervention: rawManualRequired ? { required: true, notice: rawManualNotice } : null,
    explicitError: null,
  };
}
