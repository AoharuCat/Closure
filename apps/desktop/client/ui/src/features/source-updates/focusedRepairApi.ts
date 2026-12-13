import type {
  FocusedRepairCommitInput,
  FocusedRepairCommitResult,
  FocusedRepairPreviewInput,
  FocusedRepairPreviewResult,
  FocusedRepairUndoInput,
  FocusedRepairUndoResult,
} from '@closure/shared-contracts';
import { bindDesktop, hasDesktopMethod } from '../../shared/api/callDesktop';

const previewFocusedRepairBridge = bindDesktop(
  'chapter',
  'previewFocusedRepair',
  'desktop chapter.previewFocusedRepair bridge unavailable',
);
const commitFocusedRepairBridge = bindDesktop(
  'chapter',
  'commitFocusedRepair',
  'desktop chapter.commitFocusedRepair bridge unavailable',
);
const undoFocusedRepairBridge = bindDesktop(
  'chapter',
  'undoFocusedRepair',
  'desktop chapter.undoFocusedRepair bridge unavailable',
);

export function isFocusedRepairBridgeAvailable(): boolean {
  return (
    hasDesktopMethod('chapter', 'previewFocusedRepair') &&
    hasDesktopMethod('chapter', 'commitFocusedRepair') &&
    hasDesktopMethod('chapter', 'undoFocusedRepair')
  );
}

export function previewFocusedRepair(
  input: FocusedRepairPreviewInput,
): Promise<FocusedRepairPreviewResult> {
  return previewFocusedRepairBridge(input);
}

export function commitFocusedRepair(
  input: FocusedRepairCommitInput,
): Promise<FocusedRepairCommitResult> {
  return commitFocusedRepairBridge(input);
}

export function undoFocusedRepair(input: FocusedRepairUndoInput): Promise<FocusedRepairUndoResult> {
  return undoFocusedRepairBridge(input);
}
