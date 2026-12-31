import {
  manuscriptExportSnapshotSchema,
  manuscriptExportErrorCodeSchema,
  type ManuscriptExportRequest,
  type ManuscriptExportSnapshot,
} from '@closure/shared-contracts';
import { sameProjectPath } from '../store/projectRunBusy';
import { getDesktopNamespace } from './callDesktop';

export async function captureManuscriptExport(
  input: ManuscriptExportRequest,
): Promise<ManuscriptExportSnapshot> {
  const capture = getDesktopNamespace('fs')?.captureManuscriptExportSnapshot;
  if (!capture) throw new Error('manuscript-export:capability-unavailable');
  const snapshot = manuscriptExportSnapshotSchema.parse(await capture(input));
  if (
    !sameProjectPath(snapshot.projectPath, input.projectPath) ||
    snapshot.work.registryId !== input.registryId ||
    (input.workId !== undefined && snapshot.work.workId !== input.workId)
  )
    throw new Error('manuscript-export:identity-mismatch');
  return snapshot;
}
export async function assertManuscriptExportCurrent(
  snapshot: ManuscriptExportSnapshot,
): Promise<void> {
  const verify = getDesktopNamespace('fs')?.assertManuscriptExportSnapshotCurrent;
  if (!verify) throw new Error('manuscript-export:capability-unavailable');
  await verify(snapshot);
}
/** Electron preserves an exception's message, not arbitrary class fields. Closed mechanical error codes only. */
export function manuscriptExportErrorCode(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  return (
    [
      ...manuscriptExportErrorCodeSchema.options,
      'capability-unavailable',
      'project-changed',
      'edits-pending',
      'save-failed',
      'print-blocked',
    ].find((code) => message.includes(`manuscript-export:${code}`)) ?? 'unknown'
  );
}
