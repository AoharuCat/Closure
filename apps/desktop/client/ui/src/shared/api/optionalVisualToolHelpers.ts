import { OPTIONAL_LOCAL_VISUAL_TOOL_REGISTRY_META } from '@closure/shared-contracts/contracts/visual-studio-constants';
import type {
  OptionalLocalVisualToolId,
  OptionalLocalVisualToolStatus,
  VulkanPrecheckReasonCode,
} from '@closure/shared-contracts';
import type { OptionalLocalVisualToolStatusWithMeta } from './visualStudioApi';

const CUSTOM_EXECUTABLE_LOCAL_TOOL_IDS: ReadonlySet<OptionalLocalVisualToolId> = new Set([
  'realesrgan_ncnn_vulkan',
  'waifu2x_caffe',
]);

export function supportsCustomLocalVisualToolExecutable(
  toolId: OptionalLocalVisualToolId,
): boolean {
  return CUSTOM_EXECUTABLE_LOCAL_TOOL_IDS.has(toolId);
}

export function isOptionalVisualToolVulkanBlocked(
  tool: Pick<OptionalLocalVisualToolStatus, 'vulkanPrecheck'>,
): boolean {
  return Boolean(tool.vulkanPrecheck && !tool.vulkanPrecheck.available);
}

export function resolveVulkanPrecheckReasonKey(reasonCode?: VulkanPrecheckReasonCode): string {
  if (reasonCode === 'missing_icd') {
    return 'imageStudio.workbench.publish.vulkanReason_missing_icd';
  }
  if (reasonCode === 'missing_libvulkan') {
    return 'imageStudio.workbench.publish.vulkanReason_missing_libvulkan';
  }
  if (reasonCode === 'missing_both') {
    return 'imageStudio.workbench.publish.vulkanReason_missing_both';
  }
  return 'imageStudio.workbench.publish.vulkanReason_unknown';
}

export function formatRedactedExecutablePath(rawPath: string | null | undefined): string {
  if (typeof rawPath !== 'string') return '';
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  const normalized = trimmed.replace(/\\/g, '/');
  const redacted = normalized
    .replace(/^[a-zA-Z]:\/Users\/[^/]+(?=\/|$)/i, '~')
    .replace(/^\/(?:home|Users)\/[^/]+(?=\/|$)/, '~');
  const parts = redacted.split('/').filter(Boolean);
  if (redacted.startsWith('~/')) {
    return parts.length > 4 ? `~/.../${parts.slice(-2).join('/')}` : redacted;
  }
  if (redacted.startsWith('/')) {
    return parts.length > 4 ? `/${parts[0]}/.../${parts.slice(-2).join('/')}` : redacted;
  }
  if (/^[a-zA-Z]:\//.test(redacted) && parts.length > 4) {
    return `${parts[0]}/.../${parts.slice(-2).join('/')}`;
  }
  return redacted;
}

export function mergeOptionalVisualToolStatus(
  current: OptionalLocalVisualToolStatusWithMeta[],
  nextStatus: OptionalLocalVisualToolStatus,
): OptionalLocalVisualToolStatusWithMeta[] {
  if (current.some((item) => item.toolId === nextStatus.toolId)) {
    return current.map((item) =>
      item.toolId === nextStatus.toolId ? { ...nextStatus, meta: item.meta } : item,
    );
  }
  const fallbackMeta = OPTIONAL_LOCAL_VISUAL_TOOL_REGISTRY_META.find(
    (m) => m.toolId === nextStatus.toolId,
  );
  return fallbackMeta ? [...current, { ...nextStatus, meta: fallbackMeta }] : current;
}
