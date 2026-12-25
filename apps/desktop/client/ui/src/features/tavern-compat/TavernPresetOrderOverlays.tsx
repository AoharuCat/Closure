import { useMemo } from 'react';
import type {
  TavernPresetAsset,
  TavernPresetPromptEntry,
  TavernPromptContentOverride,
  TavernStyleSovereignty,
} from '@closure/shared-contracts';
import { TavernPromptEditDrawer } from './TavernPromptEditDrawer';
import { TavernOverlapWarningDialog } from './TavernOverlapWarningDialog';
import { TavernDisclaimerDialog } from './TavernDisclaimerDialog';
import { TavernDryRunPreviewDrawer } from './TavernDryRunPreviewDrawer';
import { TavernNovelizePromptDrawer } from './TavernNovelizePromptDrawer';
import type { PendingPresetImport } from './useTavernPresetOrderActions';
import type { useTavernPresetSmartState } from './useTavernPresetSmartState';

export interface TavernPresetOrderOverlaysProps {
  preset: TavernPresetAsset | null;
  projectPath: string | null;
  activePresetId: string | null;
  isSandboxShowcase: boolean;
  decisionModelAvailable: boolean | null;
  styleSovereignty: TavernStyleSovereignty;
  promptContentOverrides: Record<string, TavernPromptContentOverride> | undefined;
  smart: Pick<
    ReturnType<typeof useTavernPresetSmartState>,
    | 'dryRun'
    | 'dryRunLoading'
    | 'refreshDryRun'
    | 'handleApplyPromptOverride'
    | 'handleRevertPromptOverride'
  >;
  dryRunOpen: boolean;
  onCloseDryRun: () => void;
  drawerOpen: boolean;
  drawerIsNew: boolean;
  editingEntry: TavernPresetPromptEntry | null;
  onSaveEntry: (entry: TavernPresetPromptEntry, isNew: boolean) => Promise<void> | void;
  onCloseDrawer: () => void;
  onDrawerDirtyChange: (dirty: boolean) => void;
  novelizerPromptId: string | null;
  onCloseNovelizer: () => void;
  onJumpToLocalModel?: () => void;
  pendingImport: PendingPresetImport | null;
  onAbandonImport: () => void;
  onProceedImport: () => void;
  onAcceptDisclaimer: (item: PendingPresetImport) => void;
}

export function TavernPresetOrderOverlays(p: TavernPresetOrderOverlaysProps) {
  const novelizerPrompt = useMemo(
    () =>
      p.novelizerPromptId
        ? (p.preset?.prompts.find((item) => item.identifier === p.novelizerPromptId) ?? null)
        : null,
    [p.novelizerPromptId, p.preset?.prompts],
  );
  const existingIdentifiers = useMemo(
    () => p.preset?.prompts.map((item) => item.identifier) ?? [],
    [p.preset],
  );
  const existingOverride = p.novelizerPromptId
    ? (p.promptContentOverrides?.[p.novelizerPromptId] ?? null)
    : null;

  return (
    <>
      <TavernDryRunPreviewDrawer
        open={p.dryRunOpen}
        dryRun={p.smart.dryRun}
        loading={p.smart.dryRunLoading}
        onRefresh={p.smart.refreshDryRun}
        onClose={p.onCloseDryRun}
      />
      <TavernPromptEditDrawer
        open={p.drawerOpen}
        entry={p.editingEntry}
        isNew={p.drawerIsNew}
        existingIdentifiers={existingIdentifiers}
        disabled={p.isSandboxShowcase}
        onSave={p.onSaveEntry}
        onClose={p.onCloseDrawer}
        onDirtyChange={p.onDrawerDirtyChange}
      />
      <TavernNovelizePromptDrawer
        open={Boolean(novelizerPrompt)}
        projectPath={p.projectPath}
        presetId={p.activePresetId}
        prompt={novelizerPrompt}
        existingOverride={existingOverride}
        currentStyleSovereignty={p.styleSovereignty}
        decisionModelAvailable={p.decisionModelAvailable}
        isSandboxShowcase={p.isSandboxShowcase}
        onJumpToLocalModel={p.onJumpToLocalModel ?? (() => undefined)}
        onApplyOverride={p.smart.handleApplyPromptOverride}
        onRevertOverride={p.smart.handleRevertPromptOverride}
        onClose={p.onCloseNovelizer}
      />
      <TavernOverlapWarningDialog
        open={p.pendingImport?.step === 'overlap'}
        scriptName={p.pendingImport?.originalFilename ?? ''}
        assessment={p.pendingImport?.assessment ?? null}
        onAbandon={p.onAbandonImport}
        onProceedAnyway={p.onProceedImport}
      />
      <TavernDisclaimerDialog
        open={p.pendingImport?.step === 'disclaimer'}
        scope="script_import"
        filename={p.pendingImport?.originalFilename}
        overlapAssessment={p.pendingImport?.assessment}
        persistReceipt={false}
        onCancel={p.onAbandonImport}
        onAccepted={() => {
          const item = p.pendingImport;
          p.onAbandonImport();
          if (item) p.onAcceptDisclaimer(item);
        }}
      />
    </>
  );
}
