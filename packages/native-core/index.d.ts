// TypeScript declarations for @closure/native-core (Rust napi-rs v3 native bindings)

// ── R1: charThreeWayMerge ──

export interface CharTextSpan {
  start: number;
  end: number;
  label?: string;
}

export interface CharDiffHunk {
  baseStart: number;
  baseEnd: number;
  replacement: string;
}

export interface MinimalOverlapConflictWindow {
  index: number;
  overlapBaseStart: number;
  overlapBaseEnd: number;
  windowBaseStart: number;
  windowBaseEnd: number;
  prefixContext: string;
  suffixContext: string;
  baseExcerpt: string;
  mainExcerpt: string;
  branchExcerpt: string;
  locked?: boolean;
  lockLabel?: string;
}

export interface CharThreeWayMergeOptions {
  contextWindowChars?: number;
  baseLockedSpans?: CharTextSpan[];
  maxDiffCells?: number;
}

export interface CharThreeWayMergeResult {
  ok: boolean;
  mergedText: string;
  strategy: 'identical' | 'fast_forward' | 'char_auto_merged' | 'conflict';
  autoMergedHunkCount: number;
  conflicts: MinimalOverlapConflictWindow[];
  hasLockedViolation: boolean;
}

export interface ConflictResolutionEntry {
  index: number;
  replacement: string;
}

export interface ApplyResolutionResult {
  ok: boolean;
  mergedText: string;
  remainingConflicts: MinimalOverlapConflictWindow[];
}

export interface PreserveAuthorEditsResult {
  status: 'preserved' | 'conflict_needs_review';
  mergedText: string;
  autoMergedHunkCount?: number;
  conflicts?: MinimalOverlapConflictWindow[];
}

export function computeBoundedCharDiffHunks(
  base: string,
  target: string,
  maxDiffCells?: number | null,
): CharDiffHunk[];

export function mergeTextCharLevelThreeWay(
  base: string,
  main: string,
  branch: string,
  options?: CharThreeWayMergeOptions | null,
): CharThreeWayMergeResult;

export function applyMinimalWindowResolution(
  base: string,
  main: string,
  branch: string,
  resolutions: ConflictResolutionEntry[],
  options?: CharThreeWayMergeOptions | null,
): ApplyResolutionResult;

export function preserveAuthorEditsOnRederive(
  base: string,
  currentWithAuthorEdits: string,
  rederived: string,
  options?: CharThreeWayMergeOptions | null,
): PreserveAuthorEditsResult;

// ── R2a: repetitionRadar + threeLayerMask ──

export interface RadarChapterInput {
  chapterId: string;
  text: string;
}

export interface RepetitionRadarNativeInput {
  currentChapter: RadarChapterInput;
  recentChapters?: RadarChapterInput[];
  maxRecentChapters?: number;
  ignoreTerms?: string[];
  extraStopwords?: string[];
  narrativeOnly?: boolean;
  minSpikeCount?: number;
  minSpikePerKilo?: number;
  minStickyChapters?: number;
  minStickyTotalCount?: number;
  maxItems?: number;
}

export interface RepetitionRadarSpan {
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
}

export interface RadarChapterCount {
  chapterId: string;
  count: number;
}

export interface RepetitionRadarHit {
  term: string;
  kind: 'spike' | 'sticky' | 'both';
  currentCount: number;
  currentPerKilo: number;
  totalCount: number;
  totalPerKilo: number;
  chapterSpread: number;
  chapterCounts: RadarChapterCount[];
  currentChapterSpans: RepetitionRadarSpan[];
}

export interface RepetitionRadarReport {
  chapterId: string;
  windowChapterIds: string[];
  scannedChars: number;
  narrativeVisibleChars: number;
  elapsedMs: number;
  items: RepetitionRadarHit[];
  spikeWords: RepetitionRadarHit[];
  stickyWords: RepetitionRadarHit[];
}

export interface Utf16Range {
  start: number;
  end: number;
}

export interface ThreeLayerRangesNative {
  dialogueRanges: Utf16Range[];
  innerMonologueRanges: Utf16Range[];
  protectedRanges: Utf16Range[];
}

export function computeThreeLayerRangesNative(content: string): ThreeLayerRangesNative;
export function scanCrossChapterRepetitionRadar(
  input: RepetitionRadarNativeInput,
): RepetitionRadarReport;

// ── R2b: deconPlagiarismGuard ──

export interface LabeledExcerpt {
  label: string;
  text: string;
}

export interface DeconProperNounLeakHit {
  term: string;
  count: number;
  sampleOffsets: number[];
  paragraphIds: string[];
}

export interface DeconVerbatimCopyHit {
  sourceLabel: string;
  matchedNormalized: string;
  matchedExcerpt: string;
  charCount: number;
  paragraphId: string;
  draftOffset: number;
}

export interface DeconFiveGramOverlapHit {
  sourceLabel: string;
  jaccard: number;
  containment: number;
  sharedShingleCount: number;
  sampleOverlaps: string[];
  flagged: boolean;
}

export interface DeconVerbatimOptions {
  minConsecutiveChars?: number;
  maxHitsPerSource?: number;
}

export interface DeconFiveGramOptions {
  n?: number;
  jaccardWarnThreshold?: number;
  containmentWarnThreshold?: number;
  minSharedShingles?: number;
}

export interface DeconPlagiarismGuardNativeInput {
  draftText: string;
  sourceProperNouns?: string[];
  sourceExcerpts?: LabeledExcerpt[];
  allowedTerms?: string[];
  fiveGramOptions?: DeconFiveGramOptions;
  verbatimOptions?: DeconVerbatimOptions;
}

export interface DeconPlagiarismGuardNativeReport {
  hasWarnings: boolean;
  nonBlocking: boolean;
  properNounLeaks: DeconProperNounLeakHit[];
  verbatimCopies: DeconVerbatimCopyHit[];
  fiveGramOverlaps: DeconFiveGramOverlapHit[];
  advisoryMessages: string[];
}

export function normalizeForFiveGramScan(text: string): string;
export function scanDeconProperNounLeaks(
  draftText: string,
  sourceProperNouns: string[],
  allowedTerms: string[],
): DeconProperNounLeakHit[];
export function detectVerbatimPassageCopies(
  draftText: string,
  sourceExcerpts: LabeledExcerpt[],
  options?: DeconVerbatimOptions | null,
): DeconVerbatimCopyHit[];
export function evaluateFiveGramSimilarity(
  draftText: string,
  sourceExcerpts: LabeledExcerpt[],
  options?: DeconFiveGramOptions | null,
): DeconFiveGramOverlapHit[];
export function runDeconPlagiarismGuardNative(
  input: DeconPlagiarismGuardNativeInput,
): DeconPlagiarismGuardNativeReport;

// ── R3: stylometrics + aiSlopSixDim + screenwritingProseScales ──

export interface AiSlopParagraphSpan {
  paragraphId: string;
  paragraphIndex: number;
  start: number;
  end: number;
  line: number;
  text: string;
}

export interface SentenceBurstinessMetrics {
  sentenceCount: number;
  meanLength: number;
  stdDev: number;
  cv: number;
  meanAdjacentJump: number;
  maxJump: number;
  shortSentenceRatio: number;
  longSentenceRatio: number;
  uniformMediumRunCount: number;
}

export interface LexicalDiversityMetrics {
  mtld: number;
  mtldForward: number;
  mtldBackward: number;
  ttr: number;
  tokenCount: number;
  uniqueTokenCount: number;
  languageProfile: 'zh' | 'en' | 'mixed';
}

export interface ModifierLoadMetrics {
  verbCount: number;
  modifierCount: number;
  modifierToVerbRatio: number;
  purpleModifierStackHits: number;
  purpleModifierSamples: string[];
  purpleProseRiskScore: number;
}

export interface ParagraphTailSummaryMetrics {
  paragraphCount: number;
  summaryTailHits: number;
  summaryTailRatio: number;
  samples: string[];
  paragraphIds: string[];
}

export interface DirectEmotionLabelMetrics {
  hits: number;
  perKilo: number;
  samples: string[];
  paragraphIds: string[];
}

export interface LightSourceProjectionProfile {
  distribution: 'uniform' | 'clustered' | 'dialogue_heavy' | 'action_heavy';
  intensity: 'restrained' | 'moderate' | 'surging';
  paragraphEndingTendency: 'interior' | 'external_action' | 'dialogue' | 'mixed';
  primaryOrientation: 'information' | 'emotion' | 'dramatic_performance' | 'mixed';
  projectedImpression: string;
}

export interface TriadBalanceShares {
  dialogue: number;
  description: number;
  interiority: number;
}

export interface DialogueDescClusterProfile {
  score: number;
  alternationRate: number;
  clusterCount: number;
  singleLineEmphasisCount: number;
  pattern: 'clustered' | 'ping_pong' | 'mixed' | 'single_dominant';
}

export interface DialogueLengthAsymmetryShiftMetrics {
  detected: boolean;
  maxLengthRatio: number;
  shiftParagraphIds: string[];
  summary: string;
}

export interface ClauseNodeWaveProfile {
  clauseNodeAvg: number;
  anaerobicCloseupCount: number;
  denseShortBurstCount: number;
  hasWaveContrast: boolean;
  anaerobicParagraphIds: string[];
  denseBurstParagraphIds: string[];
}

export interface EmotionalPunctuationCounts {
  dunhao: number;
  ellipsis: number;
  exclamation: number;
  question: number;
  emDash: number;
}

export interface EmotionalPunctuationDensityMetrics {
  perKilo: number;
  totalHits: number;
  counts: EmotionalPunctuationCounts;
  restrainedStyleExempt: boolean;
  alert: boolean;
  note?: string;
}

export interface ScreenwritingProseScalesReport {
  povPronounPullbackRate: number;
  povPullbackHits: number;
  subjectiveParagraphCount: number;
  povPullbackParagraphIds: string[];
  povPullbackSamples: string[];
  dialogueDescriptionTugCount: number;
  dialogueDescriptionTugParagraphIds: string[];
  staticExpositionStallRatio: number;
  staticExpositionChars: number;
  longestStaticRunChars: number;
  staticStallParagraphIds: string[];
  triadUniformityScore: number;
  uniformCadenceWarning: boolean;
  triadShares: TriadBalanceShares;
  lightSourceProfile: LightSourceProjectionProfile;
  dialogueDescClusterScore: number;
  dialogueDescClusterProfile: DialogueDescClusterProfile;
  dialogueLengthAsymmetryShift: DialogueLengthAsymmetryShiftMetrics;
  clauseNodeWaveProfile: ClauseNodeWaveProfile;
  emotionalPunctuationDensity: EmotionalPunctuationDensityMetrics;
}

export interface LiteraryStylometricsReport {
  visibleChars: number;
  burstiness: SentenceBurstinessMetrics;
  lexicalDiversity: LexicalDiversityMetrics;
  modifierLoad: ModifierLoadMetrics;
  paragraphTailSummary: ParagraphTailSummaryMetrics;
  directEmotionLabels: DirectEmotionLabelMetrics;
  clicheDensityPerKilo: number;
  aiSlopCompositePenalty: number;
  purpleProsePenalty: number;
  archetypeHint:
    | 'precise_literary'
    | 'vivid_commercial'
    | 'plain_neutral'
    | 'ai_fluent_flat'
    | 'purple_prose_trap';
  signals: string[];
  screenwritingScales: ScreenwritingProseScalesReport;
}

export interface AiSlopDimensionScore {
  dimension:
    | 'clicheDensity'
    | 'parallelismOverload'
    | 'abstractAdjectives'
    | 'sentenceEntropy'
    | 'preachyEnding'
    | 'dialogueTagMonotony';
  label: string;
  score: number;
  level: 'ok' | 'low' | 'medium' | 'high';
  hits: number;
  perKilo: number;
  samples: string[];
  paragraphIds: string[];
}

export interface AiSlopSixDimensions {
  clicheDensity: AiSlopDimensionScore;
  parallelismOverload: AiSlopDimensionScore;
  abstractAdjectives: AiSlopDimensionScore;
  sentenceEntropy: AiSlopDimensionScore;
  preachyEnding: AiSlopDimensionScore;
  dialogueTagMonotony: AiSlopDimensionScore;
}

export interface AiSlopFirstLines {
  clicheDensity: number;
  parallelismOverload: number;
  abstractAdjectives: number;
  sentenceEntropy: number;
  preachyEnding: number;
  dialogueTagMonotony: number;
}

export interface PseudoTransitionHit {
  paragraphId: string;
  line: number;
  matchedPhrase: string;
  rewriteHint: string;
}

export interface PseudoTransitionFormulaReport {
  detected: boolean;
  hits: PseudoTransitionHit[];
  paragraphIds: string[];
  samples: string[];
}

export interface CrossChapterEightGramReport {
  checked: boolean;
  overlapRatio: number;
  matchedGrams: number;
  totalCurrentGrams: number;
  samplePhrases: string[];
}

export interface ScreenwritingProseScalesOptions {
  knownCharacterNames?: string[];
  language?: 'zh' | 'en';
  expressionLight?:
    | 'popular_clarity'
    | 'dramatic_immersion'
    | 'literary_resonance'
    | 'steady_cool'
    | 'custom';
  cadenceProjection?: 'steady_cool' | 'dynamic_surge';
}

export interface LiteraryStylometricsOptions {
  ignoreTerms?: string[];
  respectDialogueMask?: boolean;
  knownCharacterNames?: string[];
  expressionLight?: ScreenwritingProseScalesOptions['expressionLight'];
  cadenceProjection?: ScreenwritingProseScalesOptions['cadenceProjection'];
}

export interface PseudoTransitionOptions {
  ignoreTerms?: string[];
  respectDialogueMask?: boolean;
}

export interface FusedProseScanOptions {
  ignoreTerms?: string[];
  respectDialogueMask?: boolean;
  previousChapterText?: string;
  knownCharacterNames?: string[];
  expressionLight?: ScreenwritingProseScalesOptions['expressionLight'];
  cadenceProjection?: ScreenwritingProseScalesOptions['cadenceProjection'];
}

export interface FusedProseScanResult {
  visibleChars: number;
  paragraphCount: number;
  overallScore: number;
  severity: 'clean' | 'watch' | 'elevated' | 'high';
  dimensions: AiSlopSixDimensions;
  firstLines: AiSlopFirstLines;
  flaggedParagraphIds: string[];
  literaryStylometrics: LiteraryStylometricsReport;
  pseudoTransitionFormula: PseudoTransitionFormulaReport;
  crossChapterEightGram?: CrossChapterEightGramReport;
}

export interface AlignedRhythmUnitExcerpt {
  excerpt: string;
  startOffset: number;
  endOffset: number;
  expandedToUnitBoundary: boolean;
}

export function splitNumberedParagraphsNative(text: string): AiSlopParagraphSpan[];
export function hasConcretePhysicalActionNative(text: string): boolean;
export function detectPseudoTransitionFormulasNative(
  text: string,
  options?: PseudoTransitionOptions | null,
): PseudoTransitionFormulaReport;
export function computeCrossChapterEightGramOverlapNative(
  currentText: string,
  prevText: string,
): CrossChapterEightGramReport;
export function computeScreenwritingProseScalesNative(
  text: string,
  options?: ScreenwritingProseScalesOptions | null,
): ScreenwritingProseScalesReport;
export function computeLiteraryStylometricsNative(
  text: string,
  options?: LiteraryStylometricsOptions | null,
): LiteraryStylometricsReport;
export function scanProseFullFused(
  text: string,
  options?: FusedProseScanOptions | null,
): FusedProseScanResult;
export function alignExcerptToCompleteRhythmUnitNative(
  fullText: string,
  startOffset: number,
  endOffset: number,
  maxChars?: number | null,
): AlignedRhythmUnitExcerpt;

// ── R4: fs_ops ──

export interface NativeProjectSearchOptions {
  rootDir: string;
  query: string;
  isRegex?: boolean;
  caseSensitive?: boolean;
  maxResults?: number;
  maxFileBytes?: number;
  globPattern?: string;
  excludedDirNames?: string[];
  skipBinaryExtensions?: string[];
  deniedRelPaths?: string[];
  stripAdultOnly?: boolean;
  stripAuthorOnly?: boolean;
}

export interface ProjectSearchResult {
  path: string;
  line: number;
  text: string;
}

export interface ProjectSearchOutput {
  results: ProjectSearchResult[];
  skipped: number;
}

export interface ScanAndHashOptions {
  rootDir: string;
  includeDirs?: string[];
  extensions?: string[];
  excludeTopDirs?: string[];
  extraIncludeSubdirs?: string[];
  computeSha256?: boolean;
  stripProjectYamlId?: boolean;
}

export interface ScannedFileEntry {
  relPath: string;
  size: number;
  mtimeMs: number;
  sha256?: string;
}

export interface Sha256FileResult {
  path: string;
  sha256: string;
  size: number;
  error?: string;
}

export interface ChapterChunkNativeOptions {
  targetChars?: number;
  maxChars?: number;
  floorChars?: number;
}

export interface ChapterChunkNative {
  index: number;
  paraStart: number;
  paraEnd: number;
  charStart: number;
  charEnd: number;
  text: string;
  degenerate?: boolean;
}

export interface DerivedChunkNative {
  chunkIndex: number;
  charStart: number;
  charEnd: number;
  text: string;
}

export function searchProjectContentAsync(
  options: NativeProjectSearchOptions,
  signal?: AbortSignal | null,
): Promise<ProjectSearchOutput>;
export function searchProjectContentSync(options: NativeProjectSearchOptions): ProjectSearchOutput;
export function scanAndHashDirectoryAsync(
  options: ScanAndHashOptions,
  signal?: AbortSignal | null,
): Promise<ScannedFileEntry[]>;
export function sha256BufferNative(data: Buffer): string;
export function sha256FilesBatchAsync(
  paths: string[],
  signal?: AbortSignal | null,
): Promise<Sha256FileResult[]>;
export function chunkChapterNative(
  text: string,
  options?: ChapterChunkNativeOptions | null,
): ChapterChunkNative[];
export function splitDerivedChunksNative(content: string): DerivedChunkNative[];

// ── R5: vector_ops ──

export interface CosineTopKHit {
  index: number;
  cosine: number;
}

export interface CauchyDedupResult {
  keptIndices: number[];
  prunedCount: number;
  earlyExits: number;
  unvectorizedRetainedCount: number;
}

export interface RrfArmInput {
  weight: number;
  keys: string[];
}

export interface RrfKeyMultiplier {
  key: string;
  multiplier: number;
}

export interface RrfFusedEntry {
  key: string;
  score: number;
}

export function normalizeVectorL2(vec: Float32Array): Float32Array | null;
export function batchCosineTopK(
  query: Float32Array,
  candidateBlobs: Buffer[],
  dim: number,
  topK: number,
  minCosine: number,
  preNormalized?: boolean | null,
): CosineTopKHit[];
export function computeResidualQueryVector(
  queryUnit: Float32Array,
  primaryBlobs: Buffer[],
  alpha?: number | null,
  minResidualNorm?: number | null,
): Float32Array | null;
export function cauchySchwarzDedupIndices(
  vectors: Array<Buffer | null | undefined>,
  dim: number,
  cosineThreshold: number,
  blockSize?: number | null,
  limit?: number | null,
): CauchyDedupResult;
export function fuseRrfRankings(
  arms: RrfArmInput[],
  k: number,
  multipliers?: RrfKeyMultiplier[] | null,
  limit?: number | null,
): RrfFusedEntry[];
