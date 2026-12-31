/**
 * 内置故事世界图谱引擎控制器：自动模式开关、干净向量模型展示与全书自动重建请求。
 *
 * 严格遵循 `packages/shared-contracts/src/contracts/sdk-nwm-settings.ts`：
 * - 内置 SQLite 图谱引擎默认开启（`enabled: true`），打开作品与写作保存时后台自动维护全书图谱。
 * - 次级排障重建固定采用全书自动范围（`hBoundary: 'whole-book-author-plan'`、`pov: 'author'`）。
 * - `cancelIndex` 仅确认取消请求已送达；UI 等待 `buildIndex` Promise 落定后才宣布停止。
 */

import type {
  EmbeddingSettingsStatus,
  SdkNwmIndexLocator,
  SdkNwmIndexRequest,
  SdkNwmIndexResult,
  SdkNwmProjectStatus,
  SdkNwmSettingsCommand,
  SdkNwmSettingsDesktopApi,
  SdkNwmSettingsErrorCode,
  SdkNwmSettingsResult,
  SdkNwmSettingsStatus,
} from '@closure/shared-contracts';
import { randomUUID } from '../../shared/util/id';
import { getDesktopNamespace } from '../../shared/api/callDesktop';

export const BUILTIN_LOCAL_EMBEDDING_MODEL_ID = 'onnx-community/embeddinggemma-2-ONNX';
export const BUILTIN_LOCAL_EMBEDDING_DISPLAY_NAME = 'EmbeddingGemma 2';

export function isBuiltInLocalEmbeddingModel(modelId: string | null | undefined): boolean {
  if (!modelId) return false;
  return modelId === BUILTIN_LOCAL_EMBEDDING_MODEL_ID || /embeddinggemma[-_\s/]*2/i.test(modelId);
}

export function formatEmbeddingModelDisplayName(modelId: string): string {
  if (isBuiltInLocalEmbeddingModel(modelId)) {
    return BUILTIN_LOCAL_EMBEDDING_DISPLAY_NAME;
  }
  return modelId;
}

export function isLocalEmbeddingAvailableOrActive(
  embeddingStatus: EmbeddingSettingsStatus | null | undefined,
  configuredModelId: string | null | undefined,
): boolean {
  if (isBuiltInLocalEmbeddingModel(configuredModelId)) return true;
  if (!embeddingStatus) return false;
  if (embeddingStatus.activeBackend === 'local') return true;
  if (
    embeddingStatus.backend === 'local' &&
    (embeddingStatus.runtime.phase === 'ready' ||
      embeddingStatus.artifacts.phase === 'downloaded' ||
      embeddingStatus.vectorAdmission === true)
  ) {
    return true;
  }
  return false;
}

export function resolveStoryVectorModelDisplay(input: {
  t: (key: string, vars?: Record<string, string | number>) => string;
  storedModel: string | null | undefined;
  pending: number | undefined;
  configuredModelId: string | null | undefined;
  embeddingStatus: EmbeddingSettingsStatus | null | undefined;
  runtimeEmbedding?: { modelName: string; dimension: number } | null;
}): { text: string; tone: 'ready' | 'pending' | 'empty'; title?: string } {
  const { t, storedModel, pending, configuredModelId, embeddingStatus, runtimeEmbedding } = input;

  if (storedModel === undefined && !runtimeEmbedding) {
    return { text: t('embeddingSettings.indexUnknown'), tone: 'empty' };
  }

  if (storedModel) {
    return {
      text: formatEmbeddingModelDisplayName(storedModel),
      tone: 'ready',
      title: storedModel,
    };
  }

  if (pending && pending > 0) {
    return { text: t('kbIndex.modelPending', { n: pending }), tone: 'pending' };
  }

  if (runtimeEmbedding?.modelName) {
    return {
      text: formatEmbeddingModelDisplayName(runtimeEmbedding.modelName),
      tone: 'ready',
      title: runtimeEmbedding.modelName,
    };
  }

  if (isLocalEmbeddingAvailableOrActive(embeddingStatus, configuredModelId)) {
    return {
      text: BUILTIN_LOCAL_EMBEDDING_DISPLAY_NAME,
      tone: 'ready',
      title: configuredModelId ?? BUILTIN_LOCAL_EMBEDDING_MODEL_ID,
    };
  }

  if (configuredModelId && configuredModelId.trim().length > 0) {
    const trimmed = configuredModelId.trim();
    return {
      text: formatEmbeddingModelDisplayName(trimmed),
      tone: 'ready',
      title: trimmed,
    };
  }

  return { text: t('storyGraph.embeddingUnconfigured'), tone: 'empty' };
}

export function bindSdkNwmBridge(): SdkNwmSettingsDesktopApi | null {
  const localMl = typeof window !== 'undefined' ? getDesktopNamespace('localMl') : undefined;
  if (
    !localMl ||
    typeof localMl.sdkNwmRead !== 'function' ||
    typeof localMl.sdkNwmCommand !== 'function' ||
    typeof localMl.sdkNwmBuildIndex !== 'function' ||
    typeof localMl.sdkNwmCancelIndex !== 'function' ||
    typeof localMl.sdkNwmOnChanged !== 'function'
  ) {
    return null;
  }
  const { sdkNwmRead, sdkNwmCommand, sdkNwmBuildIndex, sdkNwmCancelIndex, sdkNwmOnChanged } =
    localMl;
  return {
    read: () => sdkNwmRead(),
    command: (input) => sdkNwmCommand(input),
    buildIndex: (input) => sdkNwmBuildIndex(input),
    cancelIndex: (input) => sdkNwmCancelIndex(input),
    onChanged: (listener) => sdkNwmOnChanged(listener),
  };
}

export function buildSdkNwmSetEnabledCommand(input: {
  expectedRevision: string;
  enabled: boolean;
}): SdkNwmSettingsCommand {
  return {
    action: 'set-enabled',
    expectedRevision: input.expectedRevision,
    enabled: input.enabled,
  };
}

export function buildSdkNwmRuntimeCommand(input: {
  action: 'start' | 'stop' | 'retry';
  projectId: string;
}): SdkNwmSettingsCommand {
  return {
    action: input.action,
    projectId: input.projectId,
  };
}

/**
 * 构造全书自动构建请求（固定采用全书作者规划范围，零手动下拉选择）。
 */
export function buildSdkNwmWholeBookIndexRequest(input: {
  projectId: string;
  actionId?: string;
}): SdkNwmIndexRequest | null {
  const trimmedProjectId = input.projectId.trim();
  if (!trimmedProjectId) {
    return null;
  }
  return {
    projectId: trimmedProjectId,
    actionId: input.actionId ?? randomUUID(),
    selection: {
      version: 1,
      hBoundary: 'whole-book-author-plan',
      pov: 'author',
    },
  };
}

export function buildSdkNwmCancelLocator(input: {
  projectId: string;
  actionId: string;
}): SdkNwmIndexLocator {
  return {
    projectId: input.projectId,
    actionId: input.actionId,
  };
}

export type {
  SdkNwmIndexResult,
  SdkNwmProjectStatus,
  SdkNwmSettingsErrorCode,
  SdkNwmSettingsResult,
  SdkNwmSettingsStatus,
};
