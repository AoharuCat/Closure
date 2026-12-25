import path from 'node:path';
import { z } from 'zod';
import { isCliProtocol, type ClosureDesktopApi, type ModelConfig } from '@closure/shared-contracts';
import type {
  ModelCapabilityProbeProfile,
  ModelCapabilityProbeStore,
} from '@closure/shared-contracts/server';
import { resolveClosureConfigDir } from '@closure/shell-core/bootstrap/closureUserDirs';
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import {
  isShowcaseSandboxReadonlyError,
  resolveSenderActiveProjectScope,
  type SenderActiveProjectScope,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import {
  LocalOnlyModelBlockedError,
  ModelResolutionError,
} from '@closure/pi-runtime-host/runtime/modelGateway/localOnlyPolicy';
import {
  ModelCapabilityProbeDeniedError,
  loadModelCapabilityProbeStore,
  runExplicitModelCapabilityProbe,
  type RunModelCapabilityProbeInput,
} from '@closure/pi-runtime-host/runtime/modelGateway/modelCapabilityProbeService';
import {
  createDomainActionRegistrar,
  type DomainActionContext,
  type DomainActionRegistrar,
  type DomainActionRegistrarDefaults,
} from '../security/domainAction';

const LIST_CAPABILITY_PROBES_CHANNEL = 'models:list-capability-probes' as const;
const PROBE_CAPABILITIES_CHANNEL = 'models:probe-capabilities' as const;
const PROBE_STORE_FILENAME = 'model-capability-probes.json' as const;

type ListProbesResult = Awaited<ReturnType<ClosureDesktopApi['models']['listCapabilityProbes']>>;
type ProbeCapabilitiesInput = Parameters<ClosureDesktopApi['models']['probeCapabilities']>[0];
type ProbeCapabilitiesResult = Awaited<
  ReturnType<ClosureDesktopApi['models']['probeCapabilities']>
>;

const probeCapabilitiesInputSchema = z
  .object({
    explicitTrigger: z.boolean(),
    keyId: z.string().trim().min(1).max(160),
    modelId: z.string().trim().min(1).max(200),
    maxTotalTokens: z.number().int().optional(),
    probeThinkingOffWhenStaticIllegal: z.boolean().optional(),
  })
  .strict();

export interface ModelCapabilityProbeIpcDeps {
  readonly storePath?: string;
  readonly readModelConfig?: () => ModelConfig;
  readonly loadStore?: (storePath: string) => ModelCapabilityProbeStore;
  readonly runProbe?: (input: RunModelCapabilityProbeInput) => Promise<ModelCapabilityProbeProfile>;
  readonly resolveBoundProjectScope?: (
    event: DomainActionContext['event'],
  ) => SenderActiveProjectScope | undefined;
}

export interface RegisterModelCapabilityProbeIpcOptions {
  readonly registrarDefaults?: DomainActionRegistrarDefaults;
  readonly deps?: ModelCapabilityProbeIpcDeps;
}

export function resolveModelCapabilityProbeStorePath(override?: string): string {
  if (override?.trim()) return path.resolve(override.trim());
  return path.join(resolveClosureConfigDir(), PROBE_STORE_FILENAME);
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{8,}\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{8,}\b/gi,
  /\b(?:api[_-]?key|token|secret)\s*[:=]\s*['"]?[A-Za-z0-9._-]{8,}['"]?/gi,
];

export function sanitizeProbeErrorMessage(err: unknown, config?: ModelConfig): string {
  let text = err instanceof Error ? err.message : String(err);
  if (config) {
    for (const key of config.keys) {
      const secret = key.apiKey?.trim();
      if (secret && secret.length >= 6) {
        text = text.split(secret).join('[redacted]');
      }
    }
  }
  for (const pattern of SECRET_PATTERNS) {
    text = text.replace(pattern, '[redacted]');
  }
  return text
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .slice(0, 400);
}

function classifyProbeError(err: unknown): Exclude<ProbeCapabilitiesResult, { ok: true }>['code'] {
  if (err instanceof ModelCapabilityProbeDeniedError) return err.code;
  if (isShowcaseSandboxReadonlyError(err)) return 'sandbox-denied';
  if (err instanceof LocalOnlyModelBlockedError) return 'local-only-denied';
  if (err instanceof ModelResolutionError) return 'not-found';
  return 'probe-failed';
}

export function listModelCapabilityProbes(
  deps: ModelCapabilityProbeIpcDeps = {},
): ListProbesResult {
  const storePath = resolveModelCapabilityProbeStorePath(deps.storePath);
  const store = (deps.loadStore ?? loadModelCapabilityProbeStore)(storePath);
  return {
    schemaVersion: store.schemaVersion,
    updatedAt: store.updatedAt,
    profiles: store.profiles,
  };
}

export async function runModelCapabilityProbeForSender(
  rawInput: {
    readonly explicitTrigger: boolean;
    readonly keyId: string;
    readonly modelId: string;
    readonly maxTotalTokens?: number;
    readonly probeThinkingOffWhenStaticIllegal?: boolean;
  },
  ctx: Pick<DomainActionContext, 'event'>,
  deps: ModelCapabilityProbeIpcDeps = {},
): Promise<ProbeCapabilitiesResult> {
  const input = probeCapabilitiesInputSchema.parse(rawInput);
  if (input.explicitTrigger !== true) {
    return {
      ok: false,
      code: 'explicit-trigger-required',
      message: 'Model capability micro-probe requires explicitTrigger === true.',
    };
  }

  const storePath = resolveModelCapabilityProbeStorePath(deps.storePath);
  const boundScope = (deps.resolveBoundProjectScope ?? resolveSenderActiveProjectScope)(ctx.event);
  let config: ModelConfig | undefined;
  try {
    config = (deps.readModelConfig ?? readModelConfigFromDisk)();
    const keyEntry = config.keys.find((k) => k.id === input.keyId);
    if (keyEntry && isCliProtocol(keyEntry.protocol)) {
      if (boundScope?.isShowcase) {
        return {
          ok: false,
          code: 'sandbox-denied',
          message: 'Showcase sandbox mode forbids live model capability probing.',
        };
      }
      return {
        ok: false,
        code: 'unsupported-protocol',
        message: `Protocol "${keyEntry.protocol}" does not support HTTP capability micro-probing.`,
      };
    }

    const profile = await (deps.runProbe ?? runExplicitModelCapabilityProbe)({
      explicitTrigger: true,
      ref: { keyId: input.keyId, modelId: input.modelId },
      projectPath: boundScope?.watchedDir,
      projectId: boundScope?.projectId ?? undefined,
      storePath,
      config,
      ...(input.maxTotalTokens !== undefined ? { maxTotalTokens: input.maxTotalTokens } : {}),
      ...(input.probeThinkingOffWhenStaticIllegal !== undefined
        ? { probeThinkingOffWhenStaticIllegal: input.probeThinkingOffWhenStaticIllegal }
        : {}),
      event: ctx.event,
      senderId: ctx.event?.sender?.id ?? null,
    });
    return { ok: true, profile };
  } catch (err) {
    return {
      ok: false,
      code: classifyProbeError(err),
      message: sanitizeProbeErrorMessage(err, config),
    };
  }
}

export function registerModelCapabilityProbeIpc(
  options: RegisterModelCapabilityProbeIpcOptions = {},
): DomainActionRegistrar {
  const registrar = createDomainActionRegistrar({
    frame: 'main',
    auth: 'frame-only',
    redactDto: true,
    ...options.registrarDefaults,
  });

  registrar.action<[], ListProbesResult>({
    channel: LIST_CAPABILITY_PROBES_CHANNEL,
    sandboxWrite: 'allow',
    pathScope: 'none',
    projectLock: false,
    handler: () => listModelCapabilityProbes(options.deps),
  });

  registrar.action<[ProbeCapabilitiesInput], ProbeCapabilitiesResult>({
    channel: PROBE_CAPABILITIES_CHANNEL,
    schema: probeCapabilitiesInputSchema,
    sandboxWrite: 'billing',
    pathScope: 'none',
    projectLock: false,
    handler: (ctx, input) => runModelCapabilityProbeForSender(input, ctx, options.deps),
  });

  return registrar;
}
