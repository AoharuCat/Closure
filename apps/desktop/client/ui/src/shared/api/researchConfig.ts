import {
  docParserV2ViewSchema,
  researchConfigSaveSchema,
  researchProxyTestInputSchema,
} from '@closure/shared-contracts';
import type {
  DocParserProbeResult,
  ModelRef,
  ResearchConfigSave,
  ResearchConfigView,
  ResearchProxyTestInput,
  ResearchProxyTestResult,
  VisionCanaryResult,
} from '@closure/shared-contracts';
import { callDesktopFallback, getDesktopNamespace, toDesktopErrorMessage } from './callDesktop';

export async function fetchResearchConfig(): Promise<ResearchConfigView | null> {
  const view = await callDesktopFallback('settings', 'loadResearchConfig', null);
  if (!view) return null;
  try {
    return view.docParserV2 === undefined
      ? view
      : { ...view, docParserV2: docParserV2ViewSchema.parse(view.docParserV2) };
  } catch {
    return null;
  }
}

export class ResearchConfigNotDispatchedError extends Error {
  constructor(public readonly reason: 'invalid' | 'unavailable') {
    super(
      reason === 'invalid'
        ? 'Research settings validation failed before dispatch'
        : 'Research settings bridge unavailable',
    );
    this.name = 'ResearchConfigNotDispatchedError';
  }
}

export async function saveResearchConfig(config: ResearchConfigSave): Promise<void> {
  const saveFn = getDesktopNamespace('settings')?.saveResearchConfig;
  if (typeof saveFn !== 'function') throw new ResearchConfigNotDispatchedError('unavailable');
  const checked = researchConfigSaveSchema.safeParse(config);
  if (!checked.success) throw new ResearchConfigNotDispatchedError('invalid');
  try {
    await saveFn(checked.data);
  } catch (error) {
    if (error instanceof ResearchConfigNotDispatchedError) {
      throw new Error('Research settings write result is unconfirmed', { cause: error });
    }
    throw error;
  }
}

export async function probeDocParserEndpoint(): Promise<DocParserProbeResult | null> {
  try {
    const research = getDesktopNamespace('research') as
      | (ReturnType<typeof getDesktopNamespace<'research'>> & {
          probeDocParser?: () => Promise<DocParserProbeResult>;
        })
      | undefined;
    if (typeof research?.probeResearchDocParser === 'function')
      return (await research.probeResearchDocParser()) ?? null;
    if (typeof research?.probeDocParser === 'function')
      return (await research.probeDocParser()) ?? null;
    return null;
  } catch {
    return null;
  }
}

export const canaryProbeVisionModel = (ref: ModelRef): Promise<VisionCanaryResult | null> =>
  callDesktopFallback('models', 'canaryProbeVision', null, ref);

export async function testResearchProxy(
  input: ResearchProxyTestInput,
): Promise<ResearchProxyTestResult | null> {
  const fn = getDesktopNamespace('research')?.testResearchProxy;
  if (typeof fn !== 'function') return null;
  const checked = researchProxyTestInputSchema.safeParse(input);
  if (!checked.success) {
    return {
      ok: false,
      latencyMs: 0,
      errorCode: 'invalid_config',
      errorMessage: checked.error.issues[0]?.message,
    };
  }
  try {
    return (await fn(checked.data)) ?? null;
  } catch (error) {
    return { ok: false, latencyMs: 0, errorMessage: toDesktopErrorMessage(error) };
  }
}

export {
  getMineruResourcesStatus,
  hasMineruResourcesBridge,
  onMineruResourcesProgress,
  runMineruResourcesAction,
} from './mineruResources';
