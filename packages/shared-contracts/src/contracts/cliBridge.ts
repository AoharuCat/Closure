import { z } from 'zod';
import type { GenerationMessage, GenerationUsage, ThinkingControl } from './generation';
import type {
  PiNativeToolSpec,
  PiNativeGenerationControls,
  PiNativeJsonCompletionAllowance,
  PiNativeMarkdownOutputAllocation,
} from './piDialoguePorts';

export const cliProtocolSchema = z.enum(['antigravity-cli', 'codex-cli', 'claude-code-cli']);
export type CliProtocol = z.infer<typeof cliProtocolSchema>;
export const cliBridgeConsentValueSchema = z.enum(['granted', 'declined', 'revoked']);
export type CliBridgeConsentValue = z.infer<typeof cliBridgeConsentValueSchema>;
export interface CliBridgeConsentView {
  readonly protocol: CliProtocol;
  readonly state: 'missing-consent' | 'ok' | 'declined' | 'revoked' | 'conflict';
  readonly conflicts: readonly string[];
}
export function formatCliBridgeConsentError(view: CliBridgeConsentView): string {
  return `cli_bridge_consent|protocol=${view.protocol}|state=${view.state}|rules=${view.conflicts.map((rule) => encodeURIComponent(rule)).join(';')}`;
}
export function parseCliBridgeConsentError(message: string): CliBridgeConsentView | undefined {
  const index = message.indexOf('cli_bridge_consent|');
  if (index < 0) return undefined;
  const fields = Object.fromEntries(
    message
      .slice(index)
      .split('|')
      .slice(1)
      .map((field) => {
        const split = field.indexOf('=');
        return [field.slice(0, split), field.slice(split + 1)];
      }),
  );
  const protocol = cliProtocolSchema.safeParse(fields.protocol);
  if (
    !protocol.success ||
    !['missing-consent', 'conflict', 'declined', 'revoked'].includes(fields.state)
  )
    return undefined;
  try {
    return {
      protocol: protocol.data,
      state: fields.state as CliBridgeConsentView['state'],
      conflicts: fields.rules ? fields.rules.split(';').map(decodeURIComponent) : [],
    };
  } catch {
    return undefined;
  }
}
export function isCliProtocol(protocol: string): protocol is CliProtocol {
  return cliProtocolSchema.safeParse(protocol).success;
}

export const cliCapabilitySchema = z.object({
  text: z.boolean(),
  closureTools: z.boolean(),
  streaming: z.boolean(),
  structuredOutput: z.boolean(),
  vision: z.boolean(),
  /** Selected-model original-image transport qualification; not the model's vision flag. */
  nativeImageInput: z.enum(['supported', 'unsupported', 'unverified']).optional(),
  toolIsolation: z.enum(['verified', 'unverified']),
  dynamicTools: z.enum(['live', 'next-turn', 'rebuild', 'unverified']),
  roundLimit: z.enum(['provider', 'host-tool-boundary', 'unverified']),
  usage: z.enum(['response', 'turn', 'unavailable']),
  exactResume: z.boolean(),
  outputTokenLimit: z.boolean().optional(),
  /** Qualified input transport may require a visible control round before an image answer. */
  inputMediaMinimumRounds: z.number().int().positive().max(8).optional(),
  thinkingLevels: z.array(z.enum(['off', 'low', 'medium', 'high', 'max', 'custom'])).optional(),
});
export type CliCapabilities = z.infer<typeof cliCapabilitySchema>;
/** Observational allocation only: none of these values denies or stops generation.
 * Authentication, transport timeouts, source authority and caller cancellation are independent. */
export const cliObservedBudgetSchema = z.object({
  mode: z.literal('cli-observed'),
  deadlineMs: z.number().int().positive(),
  maxVisibleRounds: z.number().int().positive(),
  softTokenLimit: z.number().int().positive().optional(),
  reservationTokens: z.number().int().positive(),
});
export type CliObservedBudget = z.infer<typeof cliObservedBudgetSchema>;
export const cliDiscoveryInputSchema = z.object({
  protocol: cliProtocolSchema,
  executable: z.string().trim().min(1).optional(),
  configRef: z.string().trim().min(1).optional(),
});
export type CliDiscoveryInput = z.infer<typeof cliDiscoveryInputSchema>;
/** Main-qualified launch facts. Hashes cover reported files, not the full dependency tree. */
export const cliExecutionSourceSchema = z
  .object({
    version: z.literal(1),
    protocol: cliProtocolSchema,
    selection: z.enum(['auto', 'explicit']),
    configuredExecutable: z.string().min(1).optional(),
    executable: z.string().min(1),
    configRef: z.string().min(1).optional(),
    executableVersion: z.string().min(1).optional(),
    artifacts: z
      .array(
        z.object({ path: z.string().min(1), sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
      )
      .max(8),
  })
  .strict()
  .refine(
    (source) =>
      source.selection === 'explicit'
        ? source.configuredExecutable !== undefined
        : source.configuredExecutable === undefined,
    'CLI execution source must retain the configured selection',
  );
export type CliExecutionSource = z.infer<typeof cliExecutionSourceSchema>;
export type CliTurnQualification = CliCapabilities & {
  /** Returned only after fresh qualification of this executable. Not generation evidence. */
  readonly executableVersion?: string;
  /** Main-owned known launch files, including a shim's actual command and prefix files. */
  readonly executableArtifacts?: readonly string[];
};
export const cliDiscoveryResultSchema = z.object({
  protocol: cliProtocolSchema,
  executable: z.string().optional(),
  version: z.string().optional(),
  status: z.enum([
    'ready',
    'catalog',
    'not-installed',
    'not-authenticated',
    'unsupported-version',
    'unavailable',
  ]),
  checkedAt: z.number().int().nonnegative(),
  detail: z.string().optional(),
  configurationSource: z.enum(['cli-login', 'api-config']).optional(),
  authenticationMethod: z.enum(['cli-session', 'api-key', 'auth-token']).optional(),
  configurationEndpoint: z
    .string()
    .url()
    .refine((value) => {
      const url = new URL(value);
      return ['http:', 'https:'].includes(url.protocol) && value === url.origin;
    }, 'CLI configuration endpoint must be a credential-free URL origin')
    .optional(),
  models: z.array(
    z.object({
      id: z.string().min(1),
      name: z.string().min(1),
      availability: z.enum(['available', 'catalog', 'unavailable']),
      capabilities: cliCapabilitySchema.optional(),
    }),
  ),
});
export type CliDiscoveryResult = z.infer<typeof cliDiscoveryResultSchema>;

/** Provider IDs correlate execution; native original/entry/task IDs remain host facts. */
export interface CliProviderReference {
  readonly protocol: CliProtocol;
  readonly threadId?: string;
  readonly turnId?: string;
  readonly itemId?: string;
}
export interface CliAssistantBatch {
  /** Stable within this invocation; duplicate delivery must never repeat a tool. */
  readonly id: string;
  readonly text: string;
  readonly reasoning?: string;
  readonly toolCalls: readonly {
    readonly id: string;
    readonly name: string;
    readonly arguments: Record<string, unknown>;
  }[];
  readonly usage?: GenerationUsage;
  readonly reference?: CliProviderReference;
  /** A tool boundary is not proof of a physical model round. */
  readonly boundary: 'assistant-round' | 'tool-boundary' | 'completed';
}
export interface CliToolReply {
  readonly id: string;
  readonly output: string;
  readonly isError: boolean;
  readonly metadata?: Record<string, unknown>;
  /** Qualified committed tool content. Images contain original bytes, never local paths. */
  readonly parts?: CliGenerationMessage['parts'];
}
export type CliGenerationMessage = GenerationMessage & {
  /** Exact committed tool result facts, in message order; HTTP wire mapping omits these. */
  readonly isError?: boolean;
  readonly stopReason?: string;
  readonly metadata?: unknown;
  readonly parts?: readonly (
    | { readonly type: 'text'; readonly text: string }
    | { readonly type: 'image'; readonly data: string; readonly mimeType: string }
  )[];
};
export interface CliTurnInput {
  readonly budget: CliObservedBudget;
  readonly nativeReference: {
    readonly conversationId: string;
    readonly originalRequestId: string;
    readonly taskId: string;
    readonly attemptId: string;
    readonly entryId?: string;
  };
  readonly protocol: CliProtocol;
  readonly executable: string;
  /** Frozen by main; never accepted as authority from renderer/model inputs. */
  readonly executionSource?: CliExecutionSource;
  readonly configRef?: string;
  readonly keyId: string;
  readonly modelId: string;
  readonly projectPath: string;
  readonly sessionId: string;
  readonly requestId: string;
  readonly mode: 'text-only' | 'closure-tools';
  /** Native system directives, including named sections; separate from dialogue messages. */
  readonly system: string;
  /** Ordered non-system committed history; directives are in system, never private CLI sessions. */
  readonly messages: readonly CliGenerationMessage[];
  readonly tools: readonly PiNativeToolSpec[];
  readonly thinking?: ThinkingControl;
  readonly generation?: PiNativeGenerationControls;
  /** Main-qualified JSON caller purpose; does not grant tools or increase the observed budget. */
  readonly jsonCompletionAllowance?: Readonly<PiNativeJsonCompletionAllowance>;
  /** Main-qualified Markdown allocation; never a JSON format or response allowance. */
  readonly markdownOutputAllocation?: PiNativeMarkdownOutputAllocation;
  readonly maxOutputTokens?: number;
  readonly maxRounds: number;
  readonly signal: AbortSignal;
}
export const cliModelIdentitySchema = z.object({
  requestedModelId: z.string().min(1).max(256),
  reportedModelId: z.string().trim().min(1).max(256),
});
export type CliModelIdentity = z.infer<typeof cliModelIdentitySchema>;
export interface CliModelAttribution {
  readonly requestedModelId: string;
  readonly reportedModelIds: readonly string[];
}
export interface CliTurnCallbacks {
  /** Provider-reported identity is attribution, never a model/authority grant or weights verification. */
  readonly onModelIdentity?: (identity: CliModelIdentity, eventId: string) => void;
  /** Stable observed assistant/request boundary ID; does not certify a physical attempt. */
  readonly onVisibleRound: (eventId: string) => void;
  /** Adapter-normalized invocation cumulative snapshot; event IDs de-duplicate delivery. */
  readonly onUsage: (usage: GenerationUsage, eventId: string) => void;
  readonly onDelta: (field: 'text' | 'reasoning', text: string) => void;
  /** Resolves only after native commits the complete batch and admits its successor. */
  /** Requalifies input-only media delivery. It grants no Closure tool or project effect. */
  readonly onInputMediaAccess?: () => Promise<void>;
  /** Real-time transient retry notification (0-chunk/0-tool backoff wait). */
  readonly onRetry?: (event: import('./modelRetry').ModelRetryStatusEvent) => void;
  readonly onAssistant: (batch: CliAssistantBatch) => Promise<readonly CliToolReply[]>;
}
export interface CliTurnCompletion {
  readonly text: string;
  readonly reasoning?: string;
  readonly reportedModelIds?: readonly string[];
  readonly usage?: GenerationUsage;
  /** True only when the adapter can account for the complete invocation; otherwise retain unknown remainder. */
  readonly usageComplete?: boolean;
  readonly reference?: CliProviderReference;
}
/** Main-process only, invocation-owned configuration. Never serialize this object. */
export interface CliPreparedTurn {
  readonly qualification: CliTurnQualification;
  /** Check the original effective source and owned profile without granting native authority. */
  assertCurrent(signal: AbortSignal): Promise<void>;
  /** Single consumption; uses the same prepared configuration as qualification. */
  run(input: CliTurnInput, callbacks: CliTurnCallbacks): Promise<CliTurnCompletion>;
  /** Idempotent, owned-resource cleanup; preserve any prior invocation failure. */
  close(): Promise<void>;
}
export interface CliProviderAdapter {
  readonly protocol: CliProtocol;
  readonly capabilities: CliCapabilities;
  discover(input: CliDiscoveryInput, signal?: AbortSignal): Promise<CliDiscoveryResult>;
  /** Resolve the configured pin or automatic installation without auth/model calls. */
  resolveExecutable?(input: CliDiscoveryInput, signal?: AbortSignal): Promise<string>;
  /** Fresh main qualification. modelVision is the selected main resolver fact, never discovery/renderer input. */
  qualifyTurn?(
    input: CliDiscoveryInput & { readonly modelId: string; readonly modelVision?: boolean },
    signal?: AbortSignal,
  ): Promise<CliTurnQualification>;
  /** Execution-only preparation; production adapters must not rebuild configuration after this step. */
  prepareTurn?(
    input: CliDiscoveryInput & { readonly modelId: string; readonly modelVision?: boolean },
    signal?: AbortSignal,
  ): Promise<CliPreparedTurn>;
  runTurn(input: CliTurnInput, callbacks: CliTurnCallbacks): Promise<CliTurnCompletion>;
  /** Refresh affects visibility; the native executor still rechecks current authority. */
  refreshTools?(sessionId: string, tools: readonly PiNativeToolSpec[]): void | Promise<void>;
  cancel?(sessionId: string, reason: string): void | Promise<void>;
}
