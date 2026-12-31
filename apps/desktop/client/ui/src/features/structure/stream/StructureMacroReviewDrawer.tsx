import { MacroReviewDrawer } from '../../macro-review/MacroReviewCenter';

export type StructureMacroReviewDrawerProps = {
  open: boolean;
  readOnly: boolean;
  onClose: () => void;
  onNavigateChapter?: (chapterId: string) => void;
};

/**
 * Host wrapper for MacroReviewDrawer inside StructurePage.
 * Ensures closed state always carries `inert` and `visibility: hidden` so it never
 * introduces horizontal scroll overflow or Tab focus traps.
 */
export function StructureMacroReviewDrawer({
  open,
  readOnly,
  onClose,
  onNavigateChapter,
}: StructureMacroReviewDrawerProps) {
  return (
    <div
      className="structure-v3-macro-drawer-host"
      data-open={open ? 'true' : 'false'}
      aria-hidden={!open || undefined}
      inert={!open || undefined}
    >
      <MacroReviewDrawer
        open={open}
        readOnly={readOnly}
        onClose={onClose}
        onNavigateChapter={onNavigateChapter}
      />
    </div>
  );
}
