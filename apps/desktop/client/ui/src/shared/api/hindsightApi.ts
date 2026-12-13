import type {
  ClosureDesktopApi,
  CompiledAuthorOpinionsBlock,
  HindsightDirective,
  HindsightDomain,
  HindsightMemoryStatus,
  HindsightMemoryUnit,
  HindsightMentalModel,
  HindsightMentalModelKey,
  HindsightPromoteScopeResult,
  HindsightRatingScope,
  HindsightReflectResult,
  HindsightRetainResult,
  HindsightRetractResult,
  HindsightScope,
} from '@closure/shared-contracts';
import {
  callDesktopFallback,
  getDesktopNamespace,
  hasDesktopMethod,
  toDesktopErrorMessage,
} from './callDesktop';

type CraftBridge = ClosureDesktopApi['craft'];

export type HindsightListInput = Parameters<CraftBridge['hindsightList']>[0];
export type HindsightListResult = Awaited<ReturnType<CraftBridge['hindsightList']>>;
export type HindsightRetainInputDto = Parameters<CraftBridge['hindsightRetain']>[0];
export type HindsightRetainResponse = Awaited<ReturnType<CraftBridge['hindsightRetain']>>;
export type HindsightRetractInputDto = Parameters<CraftBridge['hindsightRetract']>[0];
export type HindsightRetractResponse = Awaited<ReturnType<CraftBridge['hindsightRetract']>>;
export type HindsightPromoteScopeInputDto = Parameters<CraftBridge['hindsightPromoteScope']>[0];
export type HindsightPromoteScopeResponse = Awaited<
  ReturnType<CraftBridge['hindsightPromoteScope']>
>;
export type HindsightToggleLockInputDto = Parameters<CraftBridge['hindsightToggleLock']>[0];
export type HindsightToggleLockResponse = Awaited<ReturnType<CraftBridge['hindsightToggleLock']>>;
export type HindsightRestoreSupersededInputDto = Parameters<
  CraftBridge['hindsightRestoreSuperseded']
>[0];
export type HindsightRestoreSupersededResponse = Awaited<
  ReturnType<CraftBridge['hindsightRestoreSuperseded']>
>;
export type HindsightReflectNowInputDto = Parameters<CraftBridge['hindsightReflectNow']>[0];
export type HindsightReflectNowResponse = Awaited<ReturnType<CraftBridge['hindsightReflectNow']>>;
export type HindsightEffectiveBlockInputDto = Parameters<CraftBridge['hindsightEffectiveBlock']>[0];

export type {
  CompiledAuthorOpinionsBlock,
  HindsightDirective,
  HindsightDomain,
  HindsightMemoryStatus,
  HindsightMemoryUnit,
  HindsightMentalModel,
  HindsightMentalModelKey,
  HindsightPromoteScopeResult,
  HindsightRatingScope,
  HindsightReflectResult,
  HindsightRetainResult,
  HindsightRetractResult,
  HindsightScope,
};

export type HindsightFailureResult = { ok: false; unavailable?: boolean; error: string };

export const EMPTY_HINDSIGHT_LIST: HindsightListResult = {
  sandboxShortCircuited: false,
  effectiveAllowAdult: false,
  directives: [],
  activeUnits: [],
  supersededUnits: [],
  mentalModels: [],
  selfEvolutionLedger: [],
  timeline: [],
};

export const EMPTY_COMPILED_AUTHOR_OPINIONS: CompiledAuthorOpinionsBlock = {
  markdown: '',
  charCount: 0,
  tokenEstimate: 0,
  truncated: false,
  effectiveAllowAdult: false,
  activeDirectiveIds: [],
  includedMentalModelKeys: [],
  recalledUnitIds: [],
  fromGlobalCount: 0,
  fromProjectCount: 0,
  sandboxShortCircuited: false,
};

export const hasHindsightBridge = (): boolean =>
  hasDesktopMethod('craft', 'hindsightList') &&
  hasDesktopMethod('craft', 'hindsightEffectiveBlock');

const callHindsightMutation = <
  M extends
    | 'hindsightRetain'
    | 'hindsightRetract'
    | 'hindsightPromoteScope'
    | 'hindsightToggleLock'
    | 'hindsightRestoreSuperseded'
    | 'hindsightReflectNow',
>(
  method: M,
  input: Parameters<CraftBridge[M]>[0],
): Promise<Awaited<ReturnType<CraftBridge[M]>> | HindsightFailureResult> =>
  callDesktopFallback(
    'craft',
    method,
    (err, unavailable): HindsightFailureResult =>
      unavailable
        ? { ok: false, unavailable: true, error: 'hindsight-bridge-unavailable' }
        : { ok: false, error: toDesktopErrorMessage(err) },
    ...([input] as never),
  ) as Promise<Awaited<ReturnType<CraftBridge[M]>> | HindsightFailureResult>;

export const hindsightApi = {
  isAvailable: hasHindsightBridge,
  async list(input: HindsightListInput): Promise<HindsightListResult> {
    const fn = getDesktopNamespace('craft')?.hindsightList;
    return typeof fn === 'function' ? fn(input) : { ...EMPTY_HINDSIGHT_LIST };
  },
  retain: (input: HindsightRetainInputDto) => callHindsightMutation('hindsightRetain', input),
  retract: (input: HindsightRetractInputDto) => callHindsightMutation('hindsightRetract', input),
  promoteScope: (input: HindsightPromoteScopeInputDto) =>
    callHindsightMutation('hindsightPromoteScope', input),
  toggleLock: (input: HindsightToggleLockInputDto) =>
    callHindsightMutation('hindsightToggleLock', input),
  restoreSuperseded: (input: HindsightRestoreSupersededInputDto) =>
    callHindsightMutation('hindsightRestoreSuperseded', input),
  reflectNow: (input: HindsightReflectNowInputDto) =>
    callHindsightMutation('hindsightReflectNow', input),
  async getEffectiveBlock(
    input: HindsightEffectiveBlockInputDto,
    options?: { timeoutMs?: number },
  ): Promise<CompiledAuthorOpinionsBlock> {
    const fn = getDesktopNamespace('craft')?.hindsightEffectiveBlock;
    if (typeof fn !== 'function') return { ...EMPTY_COMPILED_AUTHOR_OPINIONS };
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeoutPromise = new Promise<CompiledAuthorOpinionsBlock>((resolve) => {
        timer = setTimeout(
          () => resolve({ ...EMPTY_COMPILED_AUTHOR_OPINIONS }),
          options?.timeoutMs ?? 1500,
        );
      });
      return (
        (await Promise.race([fn(input), timeoutPromise])) ?? { ...EMPTY_COMPILED_AUTHOR_OPINIONS }
      );
    } catch {
      return { ...EMPTY_COMPILED_AUTHOR_OPINIONS };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  },
};
