import type { BasicOperation, SafeDiagnosticEvent } from '@closure/shared-contracts';
import {
  classifyObservationFailureKind,
  emitRuntimeIncident,
} from '@closure/shell-core/observability/incidentSink';

type Observer = {
  operation(
    operation: BasicOperation,
    outcome: 'started' | 'succeeded' | 'failed' | 'cancelled' | 'unknown',
    elapsedMs?: number,
  ): void;
  capture(event: Omit<SafeDiagnosticEvent, 'at' | 'count'>): void;
};
let observer: Observer | undefined;
export function installObservationEvents(next: Observer): () => void {
  observer = next;
  return () => {
    if (observer === next) observer = undefined;
  };
}
export function observeOperation(
  operation: BasicOperation,
  outcome: 'started' | 'succeeded' | 'failed' | 'cancelled' | 'unknown',
  elapsedMs?: number,
): void {
  observer?.operation(operation, outcome, elapsedMs);
}
export function observeStorageFailure(context?: { projectPath?: string; detail?: string }): void {
  observer?.capture({
    code: 'storage_failed',
    source: 'storage',
    severity: 'error',
    outcome: 'failed',
    failureKind: 'storage',
  });
  emitRuntimeIncident({
    subsystem: 'storage',
    category: 'storage',
    tier: 'B',
    severity: 'error',
    title: '本地存储读写失败',
    summary: context?.detail?.trim() || '项目或工作区磁盘写入/读取失败，请检查文件占用或权限。',
    errorCode: 'storage_failed',
    ...(context?.projectPath ? { projectPath: context.projectPath } : {}),
  });
}
/** Only finite classification enums, flags, and numerical duration cross the observer seam; errorMessage is classified locally and never persisted. */
export function observeProviderCall(record: {
  success: boolean;
  errorKind?: string;
  errorMessage?: string;
  latencyMs: number;
  internalCompactionHandoff?: boolean;
  handledInline?: boolean;
}): void {
  if (!observer) return;
  const cancelled = record.errorKind === 'abort' || record.internalCompactionHandoff === true;
  observer.operation('generate', 'started');
  observer.operation(
    'generate',
    record.success
      ? 'succeeded'
      : cancelled
        ? 'cancelled'
        : record.errorKind === 'interrupted'
          ? 'unknown'
          : 'failed',
    record.latencyMs,
  );
  if (record.success || cancelled || record.handledInline === true) return;
  const kind = classifyObservationFailureKind({
    errorKind: record.errorKind,
    errorMessage: record.errorMessage,
  });
  observer.capture({
    code: kind === 'network' ? 'network_failed' : 'provider_failed',
    source: 'provider',
    severity: kind === 'auth' || kind === 'quota' ? 'warning' : 'error',
    outcome: record.errorKind === 'interrupted' ? 'unknown' : 'failed',
    failureKind: kind,
  });
}
