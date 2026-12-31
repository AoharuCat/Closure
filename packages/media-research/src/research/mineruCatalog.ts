import { createHash } from 'node:crypto';
import {
  MINERU_LOCAL_VERSION,
  MINERU_ONNX_WEIGHTS_REPO,
  MINERU_ONNX_WEIGHTS_REVISION,
  type MineruResourceTier,
} from '@closure/shared-contracts';
import type { ArtifactManifestFile } from '@closure/pi-runtime-host/model/localEmbedding/artifactStore';

/** Default loopback port for user-installed MinerU 4.4.6 local worker. */
export const MINERU_DEFAULT_LOCAL_PORT = 18_765;

/**
 * Exact SHA-256 digests and byte sizes for all 15 runtime files in
 * `opendatalab/MinerU-4_models_onnx@de70e917d417d8bdee7b985f9431d52b35efcd23`,
 * sourced directly from upstream `manifest.json` and Hugging Face LFS metadata.
 */
export const MINERU_ONNX_WEIGHTS_FILES: readonly ArtifactManifestFile[] = Object.freeze([
  {
    path: 'Layout/PP-DocLayoutV2/inference.onnx',
    size: 213_963_712,
    sha256: 'cd540dc296ff3115fe78efa65b68501e6a8dc74b198acc9834a725ffaa095aac',
  },
  {
    path: 'Layout/PP-DocLayoutV2/inference.yml',
    size: 1_482,
    sha256: '93100e0fb2cd76b9d246a853deea85e191d8333b2cfca7be76e82e4c4ebfa819',
  },
  {
    path: 'MFR/pp_formulanet_plus_m/PP-FormulaNet_plus-M.onnx',
    size: 591_263_297,
    sha256: '20a32595c2b30282dcd069e6295e9fad96115697beb66acb9b681b814006d193',
  },
  {
    path: 'MFR/pp_formulanet_plus_m/PP-FormulaNet_plus-M_inference.yml',
    size: 2_244_564,
    sha256: '87b5f3d7f2b2fe553627d77b37f496608ca150ebd0ef62d362591edca47b5538',
  },
  {
    path: 'OCR/paddleocr/ch_PP-OCRv6_small_rec_infer.onnx',
    size: 21_159_378,
    sha256: '5435fd747c9e0efe15a96d0b378d5bd157e9492ed8fd80edf08f30d02fa24634',
  },
  {
    path: 'OCR/paddleocr/ch_PP-OCRv6_small_rec_inference.yml',
    size: 150_752,
    sha256: 'c0541b06832948d7d3052e9ac6b572c6063d79ecd800493f4ec14d1b901c16d7',
  },
  {
    path: 'OCR/paddleocr/ch_PP-OCRv6_tiny_det_infer.onnx',
    size: 1_780_590,
    sha256: '193bab7a04fca699a6c82e6abb5b81bdb28177f0abd4062552b04908dafb19f8',
  },
  {
    path: 'OCR/paddleocr/ch_PP-OCRv6_tiny_det_inference.yml',
    size: 1_068,
    sha256: 'a1fa68ab31e29252936328e728633180908f997023d9eacb81f175e326676554',
  },
  {
    path: 'OCR/paddleocr/seal_PP-OCRv4_det_infer.onnx',
    size: 4_769_171,
    sha256: '3e190df84542c2756975febe8f73603b587a23c7f7badfdd3fc8a986540d5bc0',
  },
  {
    path: 'OCR/paddleocr/seal_PP-OCRv4_det_inference.yml',
    size: 711,
    sha256: 'e5b8dd5a727602bdd526d9db152cc767bc761198c453460df7c8f7ae59d2ea3c',
  },
  {
    path: 'Table/PP-LCNet_x1_0_table_cls.onnx',
    size: 6_776_877,
    sha256: 'c84bf1d79c1c74d534b5b12adb14dd12151c42f7ae3e4be4f1042b830f80b949',
  },
  {
    path: 'Table/slanet-plus.onnx',
    size: 7_758_650,
    sha256: 'f74953de6868a1da7117407ef3a51ff877a97bad72e9368a857c8c274e1f5d69',
  },
  {
    path: 'Table/unet.onnx',
    size: 8_335_007,
    sha256: '0ea48d3a17e35ef5c2e498a5e799566073234d39b1079ca21d9f4fafe73c6d20',
  },
  {
    path: 'manifest.json',
    size: 12_920,
    sha256: '0332f4ed677c58e784d8dd111ada0245a73066a8362e468bb043a331b3ed1b78',
  },
  {
    path: 'README.md',
    size: 3_154,
    sha256: 'b9927e37e7407323466981cc21511dbd01fac877812486763f1ab8fd069f6a50',
  },
]);

export const MINERU_ONNX_WEIGHTS_TOTAL_BYTES = MINERU_ONNX_WEIGHTS_FILES.reduce(
  (sum, file) => sum + file.size,
  0,
);

export const MINERU_WEIGHTS_CATALOG_ID = createHash('sha256')
  .update(
    JSON.stringify({
      repo: MINERU_ONNX_WEIGHTS_REPO,
      revision: MINERU_ONNX_WEIGHTS_REVISION,
      files: MINERU_ONNX_WEIGHTS_FILES,
    }),
  )
  .digest('hex');

export interface MineruRuntimeMatrixEntry {
  readonly targetId: string;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly backend: 'cpu';
  readonly supported: boolean;
  readonly parserVersion: typeof MINERU_LOCAL_VERSION;
  readonly url: string | null;
  readonly expectedBytes: number | null;
  readonly expectedSha256: string | null;
  readonly calibratedTiers: readonly MineruResourceTier[];
  readonly calibrationId: string | null;
  readonly checksumCalibrated: boolean;
}

// BEGIN:MINERU_RUNTIME_CALIBRATION
export const MINERU_RUNTIME_MATRIX: readonly MineruRuntimeMatrixEntry[] = Object.freeze([
  {
    targetId: 'win32-x64-cpu',
    platform: 'win32',
    arch: 'x64',
    backend: 'cpu',
    supported: true,
    parserVersion: MINERU_LOCAL_VERSION,
    url: 'https://github.com/AoharuCat/Closure/releases/download/runtime-mineru-4.4.6/mineru-4.4.6-runtime-win32-x64-cpu.tar.gz',
    // @mineru-calibration:win32-x64-cpu:start
    expectedBytes: 248120922,
    expectedSha256: '61b4170f44b914752ff47f44b35eb21ee9219297ed5a8359afa68ac18c4a620d',
    calibratedTiers: ['flash', 'basic'],
    calibrationId: 'sha256:8c87b2ad00b7ea4b2358ca58189425968855429ee615bccad7af07fa8dbe6bc6',
    checksumCalibrated: true,
    // @mineru-calibration:win32-x64-cpu:end
  },
  {
    targetId: 'darwin-arm64-cpu',
    platform: 'darwin',
    arch: 'arm64',
    backend: 'cpu',
    supported: false,
    parserVersion: MINERU_LOCAL_VERSION,
    url: null,
    // @mineru-calibration:darwin-arm64-cpu:start
    expectedBytes: null,
    expectedSha256: null,
    calibratedTiers: [],
    calibrationId: null,
    checksumCalibrated: false,
    // @mineru-calibration:darwin-arm64-cpu:end
  },
  {
    targetId: 'darwin-x64-cpu',
    platform: 'darwin',
    arch: 'x64',
    backend: 'cpu',
    supported: false,
    parserVersion: MINERU_LOCAL_VERSION,
    url: null,
    // @mineru-calibration:darwin-x64-cpu:start
    expectedBytes: null,
    expectedSha256: null,
    calibratedTiers: [],
    calibrationId: null,
    checksumCalibrated: false,
    // @mineru-calibration:darwin-x64-cpu:end
  },
  {
    targetId: 'linux-x64-cpu',
    platform: 'linux',
    arch: 'x64',
    backend: 'cpu',
    supported: false,
    parserVersion: MINERU_LOCAL_VERSION,
    url: null,
    // @mineru-calibration:linux-x64-cpu:start
    expectedBytes: null,
    expectedSha256: null,
    calibratedTiers: [],
    calibrationId: null,
    checksumCalibrated: false,
    // @mineru-calibration:linux-x64-cpu:end
  },
  {
    targetId: 'linux-arm64-cpu',
    platform: 'linux',
    arch: 'arm64',
    backend: 'cpu',
    supported: false,
    parserVersion: MINERU_LOCAL_VERSION,
    url: null,
    // @mineru-calibration:linux-arm64-cpu:start
    expectedBytes: null,
    expectedSha256: null,
    calibratedTiers: [],
    calibrationId: null,
    checksumCalibrated: false,
    // @mineru-calibration:linux-arm64-cpu:end
  },
]);
// END:MINERU_RUNTIME_CALIBRATION

export function resolveMineruRuntimeTarget(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  matrix: readonly MineruRuntimeMatrixEntry[] = MINERU_RUNTIME_MATRIX,
): MineruRuntimeMatrixEntry | null {
  return matrix.find((entry) => entry.platform === platform && entry.arch === arch) ?? null;
}
