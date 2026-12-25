/**
 * Strictly typed renderer IPC facade for `tavern-compat` (RFC v1.4, 8 channels).
 * Uses `import type` exclusively so server-side Zod schemas never enter the renderer bundle.
 */
import type {
  EnhancedPolicyTrack,
  TavernActiveScriptButtons,
  TavernCompatPushEvent,
  TavernCompileMatrixRequest,
  TavernCompileMatrixResult,
  TavernDiagnosticEntry,
  TavernDisclaimerReceipt,
  TavernDomainAllowlistEntry,
  TavernDryRunPresetResult,
  TavernMutateAssetRequest,
  TavernMutateAssetResult,
  TavernPresetAsset,
  TavernProjectBinding,
  TavernQueryRequest,
  TavernQueryResult,
  TavernRegexSetAsset,
  TavernResolveAllowlistRequest,
  TavernResolveAllowlistResult,
  TavernRoleRoutingMatrix,
  TavernSandboxPanelRequest,
  TavernSandboxPanelResult,
  TavernSaveBindingRequest,
  TavernSaveBindingResult,
  TavernScriptAsset,
  TavernSmartRecommendationItem,
  TavernTriggerButtonRequest,
  TavernTriggerButtonResult,
} from '@closure/shared-contracts';
import {
  callDesktopFallback,
  hasDesktopMethod,
  subscribeDesktopEvent,
  toDesktopErrorMessage,
} from './callDesktop';

export type TavernOverviewResult = Extract<TavernQueryResult, { kind: 'overview' }>;
export type TavernPreviewNovelizePromptParams = Omit<
  Extract<TavernMutateAssetRequest, { action: 'preview_novelize_prompt' }>,
  'action'
>;

export function isTavernCompatBridgeAvailable(): boolean {
  return hasDesktopMethod('settings', 'tavernQuery');
}

export async function tavernQuery(req: TavernQueryRequest): Promise<TavernQueryResult | null> {
  return callDesktopFallback('settings', 'tavernQuery', null, req);
}

export async function tavernQueryOverview(
  projectPath?: string,
  scope?: 'global' | 'project',
): Promise<TavernOverviewResult | null> {
  const res = await tavernQuery({
    kind: 'overview',
    ...(projectPath ? { projectPath } : {}),
    ...(scope ? { scope } : {}),
  });
  return res?.kind === 'overview' ? res : null;
}

export async function tavernQueryGlobalBinding(): Promise<TavernProjectBinding | null> {
  const res = await tavernQuery({ kind: 'global_binding' });
  return res?.kind === 'global_binding' ? res.binding : null;
}

export async function tavernQueryPresetDetail(presetId: string): Promise<TavernPresetAsset | null> {
  const res = await tavernQuery({ kind: 'preset_detail', presetId });
  return res?.kind === 'preset_detail' ? res.preset : null;
}

export async function tavernQueryScriptDetail(scriptId: string): Promise<TavernScriptAsset | null> {
  const res = await tavernQuery({ kind: 'script_detail', scriptId });
  return res?.kind === 'script_detail' ? res.script : null;
}

export async function tavernQueryRegexDetail(
  regexSetId: string,
): Promise<TavernRegexSetAsset | null> {
  const res = await tavernQuery({ kind: 'regex_detail', regexSetId });
  return res?.kind === 'regex_detail' ? res.regexSet : null;
}

export async function tavernQueryProjectBinding(
  projectPath: string,
): Promise<TavernProjectBinding | null> {
  const res = await tavernQuery({ kind: 'project_binding', projectPath });
  return res?.kind === 'project_binding' ? res.binding : null;
}

export async function tavernQueryRoutingMatrix(
  projectPath: string | null | undefined,
  presetId: string,
): Promise<TavernRoleRoutingMatrix | null> {
  const res = await tavernQuery({
    kind: 'routing_matrix',
    ...(projectPath ? { projectPath } : {}),
    presetId,
  });
  return res?.kind === 'routing_matrix' ? res.matrix : null;
}

export async function tavernQueryDiagnostics(
  projectPath?: string,
  limit = 100,
): Promise<TavernDiagnosticEntry[]> {
  const res = await tavernQuery({
    kind: 'diagnostics',
    ...(projectPath ? { projectPath } : {}),
    limit,
  });
  return res?.kind === 'diagnostics' ? res.entries : [];
}

export async function tavernQueryAllowlist(
  projectPath?: string,
): Promise<TavernDomainAllowlistEntry[]> {
  const res = await tavernQuery({
    kind: 'allowlist',
    ...(projectPath ? { projectPath } : {}),
  });
  return res?.kind === 'allowlist' ? res.entries : [];
}

export async function tavernQueryDisclaimers(): Promise<TavernDisclaimerReceipt[]> {
  const res = await tavernQuery({ kind: 'disclaimers' });
  return res?.kind === 'disclaimers' ? res.receipts : [];
}

export async function tavernQueryScriptButtons(
  projectPath: string,
): Promise<TavernActiveScriptButtons[]> {
  const res = await tavernQuery({ kind: 'script_buttons', projectPath });
  return res?.kind === 'script_buttons' ? res.groups : [];
}

export async function tavernQueryDryRunPreset(params: {
  presetId: string;
  projectPath?: string | null;
  track?: EnhancedPolicyTrack;
  characterId?: number;
}): Promise<TavernDryRunPresetResult | null> {
  const res = await tavernQuery({
    kind: 'dry_run_preset',
    presetId: params.presetId,
    ...(params.projectPath ? { projectPath: params.projectPath } : {}),
    ...(params.track ? { track: params.track } : {}),
    ...(params.characterId !== undefined ? { characterId: params.characterId } : {}),
  });
  return res?.kind === 'dry_run_preset' ? res.dryRun : null;
}

export async function tavernApplySmartRecommendations(params: {
  projectPath: string;
  presetId?: string;
  track?: EnhancedPolicyTrack;
  recommendations: readonly TavernSmartRecommendationItem[];
}): Promise<TavernMutateAssetResult> {
  return tavernMutateAsset({
    action: 'apply_smart_recommendations',
    projectPath: params.projectPath,
    ...(params.presetId ? { presetId: params.presetId } : {}),
    ...(params.track ? { track: params.track } : {}),
    recommendations: [...params.recommendations],
  });
}

export async function tavernCancelSmartCompile(params?: {
  presetId?: string;
  presetSha256?: string;
}): Promise<TavernMutateAssetResult> {
  return tavernMutateAsset({
    action: 'cancel_smart_compile',
    ...(params?.presetId ? { presetId: params.presetId } : {}),
    ...(params?.presetSha256 ? { presetSha256: params.presetSha256 } : {}),
  });
}

export async function tavernMutateAsset(
  req: TavernMutateAssetRequest,
): Promise<TavernMutateAssetResult> {
  return callDesktopFallback(
    'settings',
    'tavernMutateAsset',
    (err, unavailable): TavernMutateAssetResult => ({
      ok: false,
      code: 'IO_ERROR',
      error: unavailable ? 'tavern-compat bridge unavailable' : toDesktopErrorMessage(err),
    }),
    req,
  );
}

export async function tavernPreviewNovelizePrompt(
  params: TavernPreviewNovelizePromptParams,
): Promise<TavernMutateAssetResult> {
  return tavernMutateAsset({
    action: 'preview_novelize_prompt',
    ...params,
  });
}

export async function tavernSaveProjectBinding(
  req: TavernSaveBindingRequest,
): Promise<TavernSaveBindingResult> {
  return callDesktopFallback(
    'settings',
    'tavernSaveProjectBinding',
    (err, unavailable): TavernSaveBindingResult => ({
      ok: false,
      code: 'IO_ERROR',
      error: unavailable ? 'tavern-compat bridge unavailable' : toDesktopErrorMessage(err),
    }),
    req,
  );
}

export async function tavernCompileMatrix(
  req: TavernCompileMatrixRequest,
): Promise<TavernCompileMatrixResult> {
  return callDesktopFallback(
    'settings',
    'tavernCompileMatrix',
    (err, unavailable): TavernCompileMatrixResult => ({
      ok: false,
      code: 'COMPILE_FAILED',
      error: unavailable ? 'tavern-compat bridge unavailable' : toDesktopErrorMessage(err),
    }),
    req,
  );
}

export async function tavernSandboxPanel(
  req: TavernSandboxPanelRequest,
): Promise<TavernSandboxPanelResult> {
  return callDesktopFallback(
    'settings',
    'tavernSandboxPanel',
    (err, unavailable): TavernSandboxPanelResult => ({
      ok: false,
      code: 'SANDBOX_UNAVAILABLE',
      error: unavailable ? 'tavern-compat bridge unavailable' : toDesktopErrorMessage(err),
    }),
    req,
  );
}

export async function tavernTriggerButton(
  req: TavernTriggerButtonRequest,
): Promise<TavernTriggerButtonResult> {
  return callDesktopFallback(
    'settings',
    'tavernTriggerButton',
    (err, unavailable): TavernTriggerButtonResult => ({
      ok: false,
      code: 'EXECUTION_FAILED',
      error: unavailable ? 'tavern-compat bridge unavailable' : toDesktopErrorMessage(err),
    }),
    req,
  );
}

export async function tavernResolveAllowlist(
  req: TavernResolveAllowlistRequest,
): Promise<TavernResolveAllowlistResult> {
  return callDesktopFallback(
    'settings',
    'tavernResolveAllowlist',
    (err, unavailable): TavernResolveAllowlistResult => ({
      ok: false,
      code: 'NOT_FOUND',
      error: unavailable ? 'tavern-compat bridge unavailable' : toDesktopErrorMessage(err),
    }),
    req,
  );
}

export function subscribeTavernEvent(callback: (event: TavernCompatPushEvent) => void): () => void {
  return subscribeDesktopEvent('settings', 'onTavernEvent', callback);
}
