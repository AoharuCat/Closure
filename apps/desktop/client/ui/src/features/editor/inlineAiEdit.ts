import { resolveSceneChapterIndices } from '@closure/shared-contracts/renderer';
import {
  compileBookScreenwritingConstitution,
  formatConditionalFeedbackPromptBlock,
  formatSceneExecutionContractMarkdown,
  isEnhancedGenerationArmed,
  isSceneInEpisode,
  matchConditionalFeedbackRules,
  resolveEnhancedGenerationForTrack,
  toEnhancedPolicyTrack,
  type CameraDisciplineConfig,
  type ConditionalFeedbackRule,
  type EffectiveRatingTrack,
  type EnhancedModelAssignment,
  type EnhancedPolicyTrack,
  type EpisodeOutline,
  type GenerationMessage,
  type ModelConfig,
  type ModelRef,
  type ProjectStyleExemplarLibrary,
  type ProseScaleCalibration,
  type SceneCraftBlueprint,
  type SceneGraph,
  type SceneNode,
} from '@closure/shared-contracts';
import {
  appendUniqueFeedbackSegments,
  mergeAuthorialBudgetIntoSystemParts,
  resolveLiveAuthorialBlockForInlineAi,
  type InlineAiAuthorialContextInput,
} from './inlineAiAuthorialBudget';
import { translate } from '../../shared/i18n/useI18n';
import { useAppStore } from '../../shared/store/appStore';
import { normalizeProjectPathForCompare } from '../../shared/store/projectRunBusy';
import {
  isTerminalSafetyRefusal,
  resolveChapterAwareEnhancedPolicyTrack,
} from './inlineAiTrackPolicy';
import {
  composeInlineStyleAndCameraContext,
  matchesSectionFile,
  stripOuterMarkdownFence,
} from './inlineStyleContext';
import { getDesktopBridge } from '../../shared/api/callDesktop';

export { resolveChapterAwareEnhancedPolicyTrack, stripOuterMarkdownFence };

export type InlineAiMode = 'rewrite' | 'expand' | 'polish' | 'continue' | 'custom';

export interface InlineAiRequest {
  mode: InlineAiMode;
  targetText: string;
  from: number;
  to: number;
  prefixContext: string;
  suffixContext: string;
  customInstruction?: string;
}

export interface InlineAiPreviewState {
  id: string;
  request: InlineAiRequest;
  status: 'loading' | 'ready' | 'error';
  generatedText?: string;
  errorMessage?: string;
}

export function resolveInlineAiModelRef(modelConfig: ModelConfig | undefined): ModelRef {
  const prioritySlots = [
    'writer-draft',
    'dialogue',
    'writer-selfcheck',
    'revision-guard',
    'dispatch',
    'review-judge',
    'plan-review',
    'multi-review',
    'route-judge',
    'extraction',
  ] as const;
  for (const slot of prioritySlots) {
    const entry = modelConfig?.taskModels?.[slot];
    if (entry?.keyId && entry.modelId) return { keyId: entry.keyId, modelId: entry.modelId };
  }
  for (const key of modelConfig?.keys ?? []) {
    const textModel = (key.models ?? []).find(
      (m) => m.enabled !== false && (m.capability === undefined || m.capability === 'text'),
    );
    if (key.id && textModel?.id) return { keyId: key.id, modelId: textModel.id };
  }
  return { keyId: 'default', modelId: 'default' };
}

interface InlineAiLocalePromptPack {
  system: string;
  rewrite: string;
  expand: string;
  polish: string;
  continueTask: string;
  customPrefix: string;
  customFallback: string;
  prefixHeader: string;
  targetHeader: string;
  suffixHeader: string;
}

const INLINE_AI_PROMPTS: Readonly<Record<string, InlineAiLocalePromptPack>> = {
  'zh-CN': {
    system:
      '你是小说正文行内修订与续写助手。\n严格只输出修改后或续写的正文内容本身，不要解释、不要引号包裹、不要 Markdown 代码围栏、不要前缀标题。\n必须忠实延续上下文人称、视角、时代背景与叙事语气。',
    rewrite: '请改写「目标选段」，优化叙事节奏与句式表现，保留原本的核心事件与人物动机。',
    expand: '请扩写「目标选段」，补充细节动作、感官描写或潜台词张力，自然衔接前后文。',
    polish: '请润色「目标选段」，保留原意与篇幅大致相当，消除僵硬表达与重复用词。',
    continueTask:
      '请紧接下方「前文上下文」自然续写下一段（约 120–260 字），与已有内容无缝衔接，不重复前文最后一句话。',
    customPrefix: '请按以下作者指令修改「目标选段」：',
    customFallback: '优化表达',
    prefixHeader: '【前文上下文】',
    targetHeader: '【目标选段】',
    suffixHeader: '【后文上下文】',
  },
  'zh-TW': {
    system:
      '你是小說正文行內修訂與續寫助手。\n嚴格只輸出修改後或續寫的正文內容本身，不要解釋、不要引號包裹、不要 Markdown 程式碼圍欄、不要前綴標題。\n必須忠實延續上下文人稱、視角、時代背景與敘事語氣，使用繁體中文輸出。',
    rewrite: '請改寫「目標選段」，優化敘事節奏與句式表現，保留原本的核心事件與人物動機。',
    expand: '請擴寫「目標選段」，補充細節動作、感官描寫或潛台詞張力，自然銜接前後文。',
    polish: '請潤飾「目標選段」，保留原意與篇幅大致相當，消除僵硬表達與重複用詞。',
    continueTask:
      '請緊接下方「前文上下文」自然續寫下一段（約 120–260 字），與已有內容無縫銜接，不重複前文最後一句話。',
    customPrefix: '請按以下作者指令修改「目標選段」：',
    customFallback: '優化表達',
    prefixHeader: '【前文上下文】',
    targetHeader: '【目標選段】',
    suffixHeader: '【後文上下文】',
  },
  'en-US': {
    system:
      'You are an inline fiction prose assistant.\nOutput ONLY the revised or continued prose itself — no explanations, no surrounding quotes, no markdown fences, and no headings.\nMatch the surrounding POV, voice, tense, and narrative tone faithfully.',
    rewrite:
      'Rewrite the target passage to sharpen pacing and phrasing while preserving the core events and character intent.',
    expand:
      'Expand the target passage with sensory details, micro-actions, and subtext while flowing smoothly with the surrounding text.',
    polish:
      'Polish the target passage, keeping meaning and approximate length while improving flow and word choice.',
    continueTask:
      'Continue writing seamlessly from the preceding context (around 120–250 words), without repeating the final sentence.',
    customPrefix: 'Revise the target passage according to the author instruction: ',
    customFallback: 'Improve phrasing',
    prefixHeader: '[Preceding context]',
    targetHeader: '[Target passage]',
    suffixHeader: '[Following context]',
  },
  'ja-JP': {
    system:
      'あなたは小説本文のインライン推敲・続き執筆アシスタントです。\n修正後または続きの本文のみを厳密に出力してください。解説、引用符の囲み、Markdownコードフェンス、見出しは一切不要です。\n前後の人称・視点・時制・文体・時代設定を忠実に維持し、自然な日本語の小説文体で出力してください。',
    rewrite:
      '「対象箇所」を書き直してください。元の出来事と人物の動機を保ちつつ、リズムと表現力を高めてください。',
    expand:
      '「対象箇所」を加筆してください。細かな仕草・五感描写・行間の緊張感を補い、前後と自然につなげてください。',
    polish:
      '「対象箇所」を推敲してください。意味と分量をほぼ維持しながら、硬い言い回しや語句の重複を整えてください。',
    continueTask:
      '下の「前の文脈」に続けて次の段落（約150〜300字）を自然に書き継いでください。直前の文は繰り返さないでください。',
    customPrefix: '次の作者指示に従って「対象箇所」を修正してください：',
    customFallback: '表現を整える',
    prefixHeader: '【前の文脈】',
    targetHeader: '【対象箇所】',
    suffixHeader: '【後の文脈】',
  },
  'ko-KR': {
    system:
      '당신은 소설 본문 인라인 퇴고 및 이어쓰기 도우미입니다.\n수정되거나 이어 쓴 본문 내용만 출력하세요. 설명, 따옴표 감싸기, Markdown 코드 블록, 제목은 절대 넣지 마세요.\n앞뒤 문맥의 시점, 인칭, 시제, 문체와 서사 분위기를 충실히 유지하며 자연스러운 한국어 소설 문체로 작성하세요.',
    rewrite:
      '「대상 구절」을 다시 써 주세요. 원래 사건과 인물 동기는 유지하면서 서사 리듬과 문장 표현을 다듬어 주세요.',
    expand:
      '「대상 구절」을 확장해 주세요. 세밀한 동작, 감각 묘사, 행간의 긴장감을 보태고 앞뒤 문맥과 자연스럽게 이어 주세요.',
    polish:
      '「대상 구절」을 윤문해 주세요. 원래 의미와 분량을 대체로 유지하면서 어색한 표현과 반복 어휘를 매끄럽게 고쳐 주세요.',
    continueTask:
      '아래 「앞선 문맥」에 이어 다음 문단(약 150~280자)을 자연스럽게 이어 써 주세요. 마지막 문장을 반복하지 마세요.',
    customPrefix: '다음 작가 지시에 따라 「대상 구절」을 수정해 주세요: ',
    customFallback: '표현 다듬기',
    prefixHeader: '[앞선 문맥]',
    targetHeader: '[대상 구절]',
    suffixHeader: '[이어지는 문맥]',
  },
  'es-ES': {
    system:
      'Eres un asistente de edición y continuación en línea para narrativa de ficción.\nDevuelve ÚNICAMENTE la prosa revisada o continuada: sin explicaciones, sin comillas envolventes, sin bloques de código Markdown ni encabezados.\nMantén fielmente la persona narrativa, el punto de vista, el tiempo verbal y el tono del contexto, escribiendo en español natural.',
    rewrite:
      'Reescribe el pasaje objetivo para mejorar el ritmo narrativo y el estilo, preservando los hechos clave y las motivaciones de los personajes.',
    expand:
      'Amplía el pasaje objetivo con detalles sensoriales, microacciones y subtexto, enlazando con fluidez con el texto circundante.',
    polish:
      'Pule el pasaje objetivo manteniendo el significado y una extensión similar, eliminando giros rígidos y repeticiones.',
    continueTask:
      'Continúa la narración de forma fluida a partir del contexto anterior (aprox. 120–250 palabras), sin repetir la última oración.',
    customPrefix: 'Modifica el pasaje objetivo según esta instrucción del autor: ',
    customFallback: 'Mejorar la redacción',
    prefixHeader: '[Contexto anterior]',
    targetHeader: '[Pasaje objetivo]',
    suffixHeader: '[Contexto posterior]',
  },
  'fr-FR': {
    system:
      'Vous êtes un assistant de réécriture et de continuation en ligne pour la prose littéraire.\nProduisez UNIQUEMENT le texte révisé ou poursuivi — sans explication, sans guillemets englobants, sans blocs Markdown et sans titre.\nRespectez fidèlement le point de vue, le temps narratif, le registre et le style du contexte en français naturel.',
    rewrite:
      'Réécrivez le passage cible afin d’affiner le rythme et la formulation tout en préservant les événements clés et les intentions des personnages.',
    expand:
      'Développez le passage cible avec des détails sensoriels, des gestes subtils et du sous-texte, en assurant une transition fluide avec le contexte.',
    polish:
      'Peaufinez le passage cible en conservant le sens et une longueur comparable, tout en corrigeant les lourdeurs et répétitions.',
    continueTask:
      'Poursuivez naturellement le récit à partir du contexte précédent (environ 120 à 250 mots), sans répéter la dernière phrase.',
    customPrefix: 'Modifiez le passage cible selon la consigne de l’auteur : ',
    customFallback: 'Améliorer le style',
    prefixHeader: '[Contexte précédent]',
    targetHeader: '[Passage cible]',
    suffixHeader: '[Contexte suivant]',
  },
  'de-DE': {
    system:
      'Du bist ein Inline-Assistent für literarische Überarbeitung und Fortsetzung.\nGib AUSSCHLIESSLICH den überarbeiteten oder fortgesetzten Prosatext aus — ohne Erklärungen, ohne umschließende Anführungszeichen, ohne Markdown-Codeblöcke und ohne Überschriften.\nWahre konsequent Erzählperspektive, Tempus, Stil und Atmosphäre des umliegenden Textes auf natürlichem Deutsch.',
    rewrite:
      'Formuliere die Zielpassage neu, um Erzähltempo und Ausdruck zu schärfen, während Kerngeschehen und Figurenmotive erhalten bleiben.',
    expand:
      'Erweitere die Zielpassage um sinnliche Details, kleine Gesten und Subtext, sodass sie sich nahtlos in den Kontext einfügt.',
    polish:
      'Glätte die Zielpassage bei weitgehend gleicher Bedeutung und Länge und beseitige hölzerne Formulierungen sowie Wortwiederholungen.',
    continueTask:
      'Setze den Text nahtlos nach dem vorherigen Kontext fort (etwa 120–250 Wörter), ohne den letzten Satz zu wiederholen.',
    customPrefix: 'Überarbeite die Zielpassage gemäß folgender Autorenanweisung: ',
    customFallback: 'Ausdruck verbessern',
    prefixHeader: '[Vorheriger Kontext]',
    targetHeader: '[Zielpassage]',
    suffixHeader: '[Nachfolgender Kontext]',
  },
  'pt-BR': {
    system:
      'Você é um assistente inline de revisão e continuação de prosa ficcional.\nRetorne APENAS o texto revisado ou continuado — sem explicações, sem aspas externas, sem cercas de código Markdown e sem títulos.\nMantenha fielmente a pessoa narrativa, o ponto de vista, o tempo verbal e o tom do contexto em português brasileiro natural.',
    rewrite:
      'Reescreva o trecho alvo para aprimorar o ritmo narrativo e o estilo, preservando os acontecimentos centrais e as intenções dos personagens.',
    expand:
      'Expanda o trecho alvo com detalhes sensoriais, microações e subtexto, fluindo naturalmente com o texto ao redor.',
    polish:
      'Lapide o trecho alvo preservando o sentido e o tamanho aproximado, eliminando frases travadas e repetições.',
    continueTask:
      'Continue a narrativa de forma contínua a partir do contexto anterior (cerca de 120–250 palavras), sem repetir a última frase.',
    customPrefix: 'Revise o trecho alvo conforme a instrução do autor: ',
    customFallback: 'Melhorar a redação',
    prefixHeader: '[Contexto anterior]',
    targetHeader: '[Trecho alvo]',
    suffixHeader: '[Contexto seguinte]',
  },
  'ru-RU': {
    system:
      'Вы — встроенный ассистент для редактирования и продолжения художественной прозы.\nВыводите ТОЛЬКО сам исправленный или продолженный текст — без пояснений, без обрамляющих кавычек, без блоков Markdown и без заголовков.\nТочно сохраняйте лицо, точку зрения, время повествования и стиль окружающего текста на естественном русском языке.',
    rewrite:
      'Перепишите целевой фрагмент, улучшив ритм и выразительность фраз, сохраняя ключевые события и мотивацию персонажей.',
    expand:
      'Расширьте целевой фрагмент чувственными деталями, мелкими действиями и подтекстом, органично связывая его с контекстом.',
    polish:
      'Отшлифуйте целевой фрагмент, сохраняя смысл и примерный объём, устраняя тяжеловесные обороты и повторы.',
    continueTask:
      'Органично продолжите текст сразу после предыдущего контекста (около 120–250 слов), не повторяя последнее предложение.',
    customPrefix: 'Измените целевой фрагмент согласно указанию автора: ',
    customFallback: 'Улучшить слог',
    prefixHeader: '[Предыдущий контекст]',
    targetHeader: '[Целевой фрагмент]',
    suffixHeader: '[Последующий контекст]',
  },
};

function resolveInlineAiPromptPack(locale: string): InlineAiLocalePromptPack {
  const t = locale?.trim() || 'en-US';
  if (INLINE_AI_PROMPTS[t]) return INLINE_AI_PROMPTS[t]!;
  const lo = t.toLowerCase();
  if (/^zh-(tw|hk|hant)/.test(lo)) return INLINE_AI_PROMPTS['zh-TW']!;
  const hit = Object.keys(INLINE_AI_PROMPTS).find(
    (k) => k.toLowerCase() === lo || k.toLowerCase().split('-')[0] === lo.split('-')[0],
  );
  return hit ? INLINE_AI_PROMPTS[hit]! : INLINE_AI_PROMPTS['en-US']!;
}

export interface InlineCraftContextSceneBlueprint {
  sceneId?: string;
  title?: string;
  craftBlueprint: SceneCraftBlueprint;
}

export interface InlineCraftContextInput extends InlineAiAuthorialContextInput {
  authorOpinionsMarkdown?: string;
  proseScaleCalibration?: ProseScaleCalibration;
  sceneBlueprints?: ReadonlyArray<InlineCraftContextSceneBlueprint>;
  conditionalFeedbackBlock?: string;
  cameraDiscipline?: CameraDisciplineConfig;
  styleExemplarLibrary?: ProjectStyleExemplarLibrary | null;
}

export interface InlineChapterCraftStateSnapshot {
  projectPath?: string | null;
  activePage?: string | null;
  mainView?: string | null;
  activeFilePath?: string | null;
  writingChapterId?: string | null;
  activeChapterId?: string | null;
  allowAdult?: boolean;
  philosophyLenses?: ReadonlyArray<string>;
  novelChapters?: ReadonlyArray<{
    id: string;
    sortOrder: number;
    chapterKind?: string;
    chapter_kind?: string;
    tags?: ReadonlyArray<string>;
    episodeRefs?: ReadonlyArray<string>;
    sections?: ReadonlyArray<{ contentFile?: string }>;
  }>;
  writingRulesByPath?: Readonly<
    Record<
      string,
      | {
          proseScaleCalibration?: ProseScaleCalibration;
          conditionalFeedbackRules?: ReadonlyArray<ConditionalFeedbackRule>;
        }
      | undefined
    >
  >;
  sceneGraph?: SceneGraph | null;
  episodeOutlines?: ReadonlyArray<EpisodeOutline> | null;
}

export interface ResolvedInlineChapterCraftContext {
  chapterId?: string;
  proseScaleCalibration?: ProseScaleCalibration;
  sceneBlueprints: InlineCraftContextSceneBlueprint[];
  conditionalFeedbackBlock?: string;
}

function hasCraftBlueprintContent(bp: SceneCraftBlueprint | undefined): bp is SceneCraftBlueprint {
  const hasText = (v: unknown) => typeof v === 'string' && v.trim().length > 0;
  if (!bp) return false;
  if (
    bp.weight ||
    hasText(bp.goal) ||
    hasText(bp.obstacle) ||
    hasText(bp.tacticShift) ||
    bp.polarity
  )
    return true;
  if (bp.novelTranslationCues?.some(hasText)) return true;
  return [bp.scenario3x3, bp.staging, bp.cadenceAndAnchors, bp.infoGapHook].some(
    (obj) => obj && Object.values(obj).some(hasText),
  );
}

export function resolveInlineChapterCraftContext(
  state: InlineChapterCraftStateSnapshot,
): ResolvedInlineChapterCraftContext {
  let proseScaleCalibration: ProseScaleCalibration | undefined;
  let conditionalRules: ReadonlyArray<ConditionalFeedbackRule> | undefined;
  if (state.projectPath && state.writingRulesByPath) {
    const normalizedKey = normalizeProjectPathForCompare(state.projectPath);
    const rules =
      state.writingRulesByPath[normalizedKey] ?? state.writingRulesByPath[state.projectPath];
    proseScaleCalibration = rules?.proseScaleCalibration;
    conditionalRules = rules?.conditionalFeedbackRules;
  }

  const chapters = state.novelChapters ?? [];
  const byId = (id: string | null | undefined) =>
    id ? chapters.find((c) => c.id === id) : undefined;
  const byFile = () =>
    state.activeFilePath
      ? chapters.find((c) =>
          (c.sections ?? []).some((s) => matchesSectionFile(s.contentFile, state.activeFilePath!)),
        )
      : undefined;
  const matchedChapter =
    state.activePage === 'writing' && state.mainView !== 'file' && state.writingChapterId
      ? (byId(state.writingChapterId) ?? byFile() ?? byId(state.activeChapterId))
      : (byFile() ?? byId(state.writingChapterId) ?? byId(state.activeChapterId));

  const chapterId =
    matchedChapter?.id ?? state.writingChapterId ?? state.activeChapterId ?? undefined;
  const chapterOrder = matchedChapter ? matchedChapter.sortOrder + 1 : undefined;
  const nodes = state.sceneGraph?.nodes ?? [];
  const episodes = state.episodeOutlines ?? [];
  const sceneBlueprints: InlineCraftContextSceneBlueprint[] = [];
  const characterIds = new Set<string>();
  const sceneTags = new Set<string>(matchedChapter?.tags ?? []);

  if (nodes.length > 0 && (chapterId || chapterOrder !== undefined)) {
    const targetEpisodes: EpisodeOutline[] = [];
    const seenEpIds = new Set<string>();
    const addEpisode = (ep: EpisodeOutline | undefined) => {
      if (ep && !seenEpIds.has(ep.id)) {
        seenEpIds.add(ep.id);
        targetEpisodes.push(ep);
      }
    };
    for (const refId of matchedChapter?.episodeRefs ?? [])
      addEpisode(episodes.find((ep) => ep.id === refId));
    if (targetEpisodes.length === 0) {
      if (chapterId) addEpisode(episodes.find((ep) => ep.id === chapterId));
      if (chapterOrder !== undefined) addEpisode(episodes.find((ep) => ep.index === chapterOrder));
    }
    const nodeById = new Map<string, SceneNode>(nodes.map((n) => [n.id, n] as const));
    const seenSceneIds = new Set<string>();
    const visitNode = (node: SceneNode | undefined) => {
      if (!node || seenSceneIds.has(node.id)) return;
      seenSceneIds.add(node.id);
      for (const ref of node.assetRefs ?? []) characterIds.add(ref);
      for (const tag of node.lineTags ?? []) sceneTags.add(tag);
      if (node.pacingRole) sceneTags.add(node.pacingRole);
      if (node.outcomeType) sceneTags.add(node.outcomeType);
      if (sceneBlueprints.length < 4 && hasCraftBlueprintContent(node.craftBlueprint))
        sceneBlueprints.push({
          sceneId: node.id,
          title: node.title,
          craftBlueprint: node.craftBlueprint,
        });
    };
    const epCtx =
      episodes.length > 0
        ? { episodes: episodes.map((e) => ({ id: e.id, index: e.index })) }
        : undefined;
    for (const ep of targetEpisodes) {
      for (const refId of ep.sceneRefs ?? []) visitNode(nodeById.get(refId));
      for (const node of nodes) if (isSceneInEpisode(node, ep.id, epCtx)) visitNode(node);
    }
    if (chapterOrder !== undefined)
      for (const node of nodes)
        if (resolveSceneChapterIndices(node, epCtx?.episodes).includes(chapterOrder))
          visitNode(node);
  }

  const matchedConditional = matchConditionalFeedbackRules(conditionalRules, {
    applyTo: 'inline_edit',
    allowAdult: state.allowAdult === true,
    chapterId,
    characterIds: [...characterIds],
    philosophyLenses: state.philosophyLenses,
    sceneTags: [...sceneTags],
    chapterKind: matchedChapter?.chapterKind ?? matchedChapter?.chapter_kind ?? 'normal',
  });
  const conditionalFeedbackBlock = formatConditionalFeedbackPromptBlock({
    matchedRules: matchedConditional,
    chapterId,
    includeEphemeralNote: false,
  });

  return {
    ...(chapterId ? { chapterId } : {}),
    ...(proseScaleCalibration ? { proseScaleCalibration } : {}),
    sceneBlueprints,
    ...(conditionalFeedbackBlock ? { conditionalFeedbackBlock } : {}),
  };
}

export function formatInlineCraftContextBlock(input: InlineCraftContextInput): string {
  const maxChars = input.maxChars ?? 4800;
  const parts: string[] = [];
  const constitution = compileBookScreenwritingConstitution({
    writingRules: input.proseScaleCalibration
      ? { proseScaleCalibration: input.proseScaleCalibration }
      : undefined,
    effectiveAuthorOpinionsBlock: input.authorOpinionsMarkdown,
    maxChars: Math.min(maxChars, 1400),
  });
  if (constitution.markdown.trim()) parts.push(constitution.markdown.trim());
  const { cameraBlock, exemplarBlock } = composeInlineStyleAndCameraContext({
    rules: input.cameraDiscipline,
    styleExemplarLibrary: input.styleExemplarLibrary,
    allowAdult: input.allowAdult,
  });
  if (cameraBlock) parts.push(cameraBlock);
  if (exemplarBlock) parts.push(exemplarBlock);
  const validScenes = (input.sceneBlueprints ?? []).filter((e) =>
    hasCraftBlueprintContent(e.craftBlueprint),
  );
  if (validScenes.length > 0) {
    const used = parts.reduce((acc, p) => acc + p.length + 2, 0);
    const scenes = validScenes.slice(0, 4).map((e, i) => ({
      sceneId: e.sceneId || `scene-${i + 1}`,
      title: e.title,
      role: 'normal' as const,
      assetRefs: [],
      location_refs: [],
      craftBlueprint: e.craftBlueprint,
      infoReleaseEntries: [],
    }));
    const sceneMarkdown = formatSceneExecutionContractMarkdown(
      { scenes, onStageCharacters: [] },
      { maxChars: Math.max(400, Math.min(1200, maxChars - used)) },
    );
    if (sceneMarkdown.trim()) parts.push(sceneMarkdown.trim());
  }
  if (input.conditionalFeedbackBlock?.trim()) parts.push(input.conditionalFeedbackBlock.trim());
  mergeAuthorialBudgetIntoSystemParts(parts, input, maxChars);
  if (parts.length === 0) return '';
  const combined = parts.join('\n\n');
  return combined.length <= maxChars
    ? combined
    : `${combined.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

export function buildInlineAiMessages(
  request: InlineAiRequest,
  locale: string,
  options?: { craftContextBlock?: string; conditionalFeedbackBlock?: string },
): GenerationMessage[] {
  const pack = resolveInlineAiPromptPack(locale);
  const craftBlock = options?.craftContextBlock?.trim();
  const feedbackBlock = options?.conditionalFeedbackBlock?.trim();
  const systemParts = [pack.system];
  if (craftBlock) systemParts.push(craftBlock);
  appendUniqueFeedbackSegments(systemParts, craftBlock, feedbackBlock);
  const prefix = request.prefixContext ? request.prefixContext.slice(-600) : '';
  const suffix = request.suffixContext ? request.suffixContext.slice(0, 400) : '';
  const customHint = request.customInstruction?.trim();
  const taskLine =
    request.mode === 'custom'
      ? `${pack.customPrefix}${customHint || pack.customFallback}`
      : request.mode === 'continue'
        ? `${pack.continueTask}${customHint ? `\n${customHint}` : ''}`
        : pack[request.mode];

  const userParts: string[] = [taskLine];
  if (prefix) userParts.push(`${pack.prefixHeader}\n${prefix}`);
  if (request.mode !== 'continue' && request.targetText) {
    userParts.push(`${pack.targetHeader}\n${request.targetText}`);
  }
  if (suffix) userParts.push(`${pack.suffixHeader}\n${suffix}`);
  return [
    { role: 'system', content: systemParts.join('\n\n') },
    { role: 'user', content: userParts.join('\n\n') },
  ];
}

function resolveInlineAiPrimaryRef(
  modelConfig: ModelConfig | undefined,
  track: EnhancedPolicyTrack | EffectiveRatingTrack = 'all_ages',
): { readonly primaryRef: ModelRef; readonly hasSafetyFallback: boolean } {
  const baseRef = resolveInlineAiModelRef(modelConfig);
  const rawEnhanced = modelConfig?.enhancedGeneration;
  if (!rawEnhanced) return { primaryRef: baseRef, hasSafetyFallback: false };
  const policyTrack = toEnhancedPolicyTrack(track);
  const enhanced = resolveEnhancedGenerationForTrack(rawEnhanced, policyTrack);
  const armed =
    enhanced.sexAuto && enhanced.violenceAuto
      ? isEnhancedGenerationArmed(enhanced)
      : Boolean(
          enhanced.manualEnabled || enhanced.sexAuto?.enabled || enhanced.violenceAuto?.enabled,
        );
  const useDirect =
    (armed || (policyTrack === 'r18' && enhanced.r18TagDirectTrigger)) &&
    (enhanced.executionMode ?? 'tvd') === 'tagged-direct';
  if (useDirect) {
    const tvd = rawEnhanced.tvdModel;
    const candidates: EnhancedModelAssignment[] = [
      ...(rawEnhanced.directModel ? [rawEnhanced.directModel] : []),
      ...(rawEnhanced.taggedRetry?.enabled ? rawEnhanced.taggedRetry.models : []),
      ...(tvd?.mode === 'specific' ? [tvd.model] : tvd?.mode === 'tagged' ? tvd.models : []),
    ];
    const keys = modelConfig.keys ?? [];
    for (const c of candidates) {
      if (!c?.keyId || !c?.modelId) continue;
      const key = keys.length > 0 ? keys.find((item) => item.id === c.keyId) : undefined;
      if (
        keys.length > 0 &&
        (!key ||
          key.decision ||
          !(key.models ?? []).some(
            (m) =>
              m.id === c.modelId &&
              m.enabled !== false &&
              (m.capability === undefined || m.capability === 'text'),
          ))
      )
        continue;
      return {
        primaryRef: { keyId: c.keyId, modelId: c.modelId },
        hasSafetyFallback: Boolean(enhanced.safetyRefusalFallback),
      };
    }
  }
  return { primaryRef: baseRef, hasSafetyFallback: Boolean(enhanced.safetyRefusalFallback) };
}

function resolveLiveInlineConditionalFeedbackBlock(
  track?: EnhancedPolicyTrack | EffectiveRatingTrack,
): string | undefined {
  const s = useAppStore.getState();
  const projectPath = s.currentProject?.path;
  const allowAdult = track ? toEnhancedPolicyTrack(track) === 'r18' : false;
  const authorialBlock = resolveLiveAuthorialBlockForInlineAi(
    s.creativeFields as Record<string, unknown> | undefined,
    s.writingChapterId ?? s.activeChapterId ?? undefined,
    allowAdult,
  );
  if (!projectPath || !s.projectWritingRulesByPath) return authorialBlock || undefined;
  const sceneGraph =
    s.sceneGraphDraft?.graph ??
    s.sceneGraphCommitted?.graph ??
    (s.creativeFields?.scene_graph as SceneGraph | undefined) ??
    null;
  const episodeOutlines =
    s.sceneGraphChapterDraft?.episodeOutlines ??
    s.sceneGraphCommitted?.episodeOutlines ??
    (s.creativeFields?.episode_outlines as EpisodeOutline[] | undefined) ??
    null;
  const philosophy = (s.creativeFields as Record<string, unknown> | undefined)
    ?.creative_philosophy as { archetypes?: string[] } | undefined;
  const fbBlock = resolveInlineChapterCraftContext({
    projectPath,
    activePage: s.activePage,
    mainView: s.mainView,
    activeFilePath: s.activeFilePath,
    writingChapterId: s.writingChapterId,
    activeChapterId: s.activeChapterId,
    allowAdult,
    philosophyLenses: philosophy?.archetypes,
    novelChapters: s.novelChapters,
    writingRulesByPath: s.projectWritingRulesByPath,
    sceneGraph,
    episodeOutlines,
  }).conditionalFeedbackBlock;
  return [fbBlock, authorialBlock].filter(Boolean).join('\n\n') || undefined;
}

export async function requestInlineAiGeneration(
  request: InlineAiRequest,
  options: {
    locale: string;
    modelConfig?: ModelConfig;
    track?: EnhancedPolicyTrack | EffectiveRatingTrack;
    targetChapterId?: string;
    craftContextBlock?: string;
    conditionalFeedbackBlock?: string;
  },
): Promise<string> {
  const bridge = typeof window !== 'undefined' ? getDesktopBridge() : undefined;
  if (!bridge || typeof bridge.models?.generateText !== 'function') {
    throw new Error('inline-ai-bridge-unavailable');
  }
  const { primaryRef, hasSafetyFallback } = resolveInlineAiPrimaryRef(
    options.modelConfig,
    options.track,
  );
  const conditionalFeedbackBlock =
    options.conditionalFeedbackBlock ?? resolveLiveInlineConditionalFeedbackBlock(options.track);
  const messages = buildInlineAiMessages(request, options.locale, {
    craftContextBlock: options.craftContextBlock,
    conditionalFeedbackBlock,
  });
  const temperature = request.mode === 'polish' ? 0.45 : 0.7;
  const safetyRefusalError = (fallbackAttempted: boolean): Error =>
    new Error(
      translate(
        options.locale,
        fallbackAttempted
          ? 'enhancedRuntime.inlineAi.safetyRefusalFallbackFailed'
          : 'enhancedRuntime.inlineAi.safetyRefusalNoFallback',
      ),
    );

  // Main-process `model:generate-text` owns the single safety-refusal fallback retry;
  // renderer invokes the IPC bridge strictly once to avoid stacked retries.
  try {
    const response = await bridge.models.generateText({
      ref: primaryRef,
      request: { model: primaryRef.modelId, messages, temperature },
      ...(options.targetChapterId ? { targetChapterId: options.targetChapterId } : {}),
    });
    if (isTerminalSafetyRefusal(response)) {
      throw safetyRefusalError(Boolean(response?.safetyFallbackUsed || hasSafetyFallback));
    }
    return stripOuterMarkdownFence(response?.text ?? '');
  } catch (err) {
    if (isTerminalSafetyRefusal(err)) throw safetyRefusalError(hasSafetyFallback);
    throw err;
  }
}
