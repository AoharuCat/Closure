'use strict';

const { existsSync } = require('node:fs');
const path = require('node:path');

function resolveHostTriple() {
  const { platform, arch } = process;
  if (platform === 'win32') {
    if (arch === 'x64') return 'win32-x64-msvc';
    if (arch === 'arm64') return 'win32-arm64-msvc';
  } else if (platform === 'darwin') {
    if (arch === 'arm64') return 'darwin-arm64';
    if (arch === 'x64') return 'darwin-x64';
  } else if (platform === 'linux') {
    if (arch === 'x64') return 'linux-x64-gnu';
    if (arch === 'arm64') return 'linux-arm64-gnu';
  }
  throw new Error(
    `@closure/native-core: unsupported platform/arch "${platform}-${arch}". No JS fallback is permitted.`,
  );
}

function loadNativeBinding() {
  const triple = resolveHostTriple();
  const pkgName = `@closure/native-core-${triple}`;
  const localBinary = path.join(__dirname, `closure-native-core.${triple}.node`);
  const loadErrors = [];

  // 1. Prebuilt platform optionalDependencies package (packaged Electron app.asar.unpacked / CI)
  try {
    return require(pkgName);
  } catch (err) {
    loadErrors.push(`${pkgName}: ${err instanceof Error ? err.message : String(err)}`);
  }

  // 2. Local monorepo compiled binary (pnpm --filter @closure/native-core build)
  if (existsSync(localBinary)) {
    try {
      return require(localBinary);
    } catch (err) {
      loadErrors.push(`${localBinary}: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else {
    loadErrors.push(`${localBinary}: file does not exist`);
  }

  throw new Error(
    `@closure/native-core: native binding missing for ${process.platform}-${process.arch} (${triple}). ` +
      `Run "pnpm --filter @closure/native-core build". Details:\n  - ${loadErrors.join('\n  - ')}`,
  );
}

const nativeBinding = loadNativeBinding();

// R1: charThreeWayMerge
module.exports.computeBoundedCharDiffHunks = nativeBinding.computeBoundedCharDiffHunks;
module.exports.mergeTextCharLevelThreeWay = nativeBinding.mergeTextCharLevelThreeWay;
module.exports.applyMinimalWindowResolution = nativeBinding.applyMinimalWindowResolution;
module.exports.preserveAuthorEditsOnRederive = nativeBinding.preserveAuthorEditsOnRederive;

// R2a: repetitionRadar + threeLayerMask
module.exports.computeThreeLayerRangesNative = nativeBinding.computeThreeLayerRangesNative;
module.exports.scanCrossChapterRepetitionRadar = nativeBinding.scanCrossChapterRepetitionRadar;

// R2b: deconPlagiarismGuard
module.exports.normalizeForFiveGramScan = nativeBinding.normalizeForFiveGramScan;
module.exports.scanDeconProperNounLeaks = nativeBinding.scanDeconProperNounLeaks;
module.exports.detectVerbatimPassageCopies = nativeBinding.detectVerbatimPassageCopies;
module.exports.evaluateFiveGramSimilarity = nativeBinding.evaluateFiveGramSimilarity;
module.exports.runDeconPlagiarismGuardNative = nativeBinding.runDeconPlagiarismGuardNative;

// R3: stylometrics + aiSlopSixDim + screenwritingProseScales
module.exports.splitNumberedParagraphsNative = nativeBinding.splitNumberedParagraphsNative;
module.exports.hasConcretePhysicalActionNative = nativeBinding.hasConcretePhysicalActionNative;
module.exports.detectPseudoTransitionFormulasNative =
  nativeBinding.detectPseudoTransitionFormulasNative;
module.exports.computeCrossChapterEightGramOverlapNative =
  nativeBinding.computeCrossChapterEightGramOverlapNative;
module.exports.computeScreenwritingProseScalesNative =
  nativeBinding.computeScreenwritingProseScalesNative;
module.exports.computeLiteraryStylometricsNative = nativeBinding.computeLiteraryStylometricsNative;
module.exports.scanProseFullFused = nativeBinding.scanProseFullFused;
module.exports.alignExcerptToCompleteRhythmUnitNative =
  nativeBinding.alignExcerptToCompleteRhythmUnitNative;

// R4: fs_ops (search, scan+hash, sha256, chunking)
module.exports.searchProjectContentAsync = nativeBinding.searchProjectContentAsync;
module.exports.searchProjectContentSync = nativeBinding.searchProjectContentSync;
module.exports.scanAndHashDirectoryAsync = nativeBinding.scanAndHashDirectoryAsync;
module.exports.sha256BufferNative = nativeBinding.sha256BufferNative;
module.exports.sha256FilesBatchAsync = nativeBinding.sha256FilesBatchAsync;
module.exports.chunkChapterNative = nativeBinding.chunkChapterNative;
module.exports.splitDerivedChunksNative = nativeBinding.splitDerivedChunksNative;

// R5: vector_ops (SIMD cosine Top-K, residual, Cauchy-Schwarz dedup, RRF, L2 norm)
module.exports.normalizeVectorL2 = nativeBinding.normalizeVectorL2;
module.exports.batchCosineTopK = nativeBinding.batchCosineTopK;
module.exports.computeResidualQueryVector = nativeBinding.computeResidualQueryVector;
module.exports.cauchySchwarzDedupIndices = nativeBinding.cauchySchwarzDedupIndices;
module.exports.fuseRrfRankings = nativeBinding.fuseRrfRankings;
