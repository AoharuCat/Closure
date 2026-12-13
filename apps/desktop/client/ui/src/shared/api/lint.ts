import type {
  LintApplyFixResult,
  LintClassifyResult,
  LintFixPatch,
  LintModelProbeResult,
  LintScanFullResult,
} from '@closure/shared-contracts';
import { callDesktopOptional } from './callDesktop';

export const lintScanFull = async (projectPath: string): Promise<LintScanFullResult | null> =>
  (await callDesktopOptional('lint', 'lintScanFull', { projectPath })) ?? null;
export const lintClassify = async (projectPath: string): Promise<LintClassifyResult | null> =>
  (await callDesktopOptional('lint', 'lintClassify', { projectPath })) ?? null;
export const lintApplyFix = async (
  projectPath: string,
  patches: LintFixPatch[],
): Promise<LintApplyFixResult | null> =>
  (await callDesktopOptional('lint', 'lintApplyFix', { projectPath, patches })) ?? null;
export const lintModelProbe = async (): Promise<LintModelProbeResult | null> =>
  (await callDesktopOptional('lint', 'lintModelProbe')) ?? null;
