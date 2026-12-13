import { z } from 'zod';
import { SDK_NWM_SDK_VERSION } from './sdk-nwm-runtime';
import { readContextSelectionSchema } from './read-context';

export const SDK_NWM_SETTINGS_CHANNELS = Object.freeze({
  read: 'sdk-nwm:read',
  command: 'sdk-nwm:command',
  changed: 'sdk-nwm:changed',
  buildIndex: 'sdk-nwm:build-index',
  cancelIndex: 'sdk-nwm:cancel-index',
} as const);

export const sdkNwmSettingsCommandSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('set-enabled'),
    expectedRevision: z.string().min(1),
    enabled: z.boolean(),
  }),
  z.strictObject({
    action: z.enum(['start', 'stop', 'retry']),
    projectId: z.string().min(1).max(256),
  }),
]);
export type SdkNwmSettingsCommand = z.infer<typeof sdkNwmSettingsCommandSchema>;

export type SdkNwmSettingsErrorCode =
  | 'invalid-input'
  | 'configuration-invalid'
  | 'configuration-io'
  | 'configuration-changed'
  | 'disabled'
  | 'project-not-found'
  | 'embedding-unavailable'
  | 'embedding-changed'
  | 'runtime-not-started'
  | 'runtime-start-failed'
  | 'runtime-failed'
  | 'shutdown-failed'
  | 'closing'
  | 'operation-failed';

export interface SdkNwmActiveGenerationSummary {
  generationId: string;
  scopeKey: string;
  viewKey: string;
  counts: { chunks: number; entities: number; relations: number };
  nodeCount: number;
  edgeCount: number;
}

export interface SdkNwmProjectStatus {
  projectId: string;
  phase: 'starting' | 'ready' | 'stopping' | 'stopped' | 'failed';
  errorCode: SdkNwmSettingsErrorCode | null;
  sdkVersion?: typeof SDK_NWM_SDK_VERSION;
  connection: 'ready' | 'operation-succeeded' | 'not-checked';
  index: 'scope-required' | 'indexed';
  embedding: { modelName: string; recipeId: string; dimension: number; selectionRevision: string };
  activeGeneration?: SdkNwmActiveGenerationSummary | null;
}

export interface SdkNwmSettingsStatus {
  schemaVersion: 2;
  revision: string;
  enabled: boolean;
  closing: boolean;
  projects: SdkNwmProjectStatus[];
}

export type SdkNwmSettingsResult =
  | { ok: true; status: SdkNwmSettingsStatus }
  | { ok: false; errorCode: SdkNwmSettingsErrorCode };

export const sdkNwmIndexLocatorSchema = z.strictObject({
  projectId: z.string().min(1).max(256),
  actionId: z.string().min(1).max(256),
});
export const sdkNwmIndexRequestSchema = sdkNwmIndexLocatorSchema
  .extend({
    selection: readContextSelectionSchema,
    targetEpisodeId: z.string().min(1).max(256).optional(),
  })
  .superRefine((value, context) => {
    if (
      (value.selection.hBoundary === 'target-chapter') !==
      (value.targetEpisodeId !== undefined)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['targetEpisodeId'],
        message: 'Target chapter selection requires exactly one target episode',
      });
    }
  });
export type SdkNwmIndexLocator = z.infer<typeof sdkNwmIndexLocatorSchema>;
export type SdkNwmIndexRequest = z.infer<typeof sdkNwmIndexRequestSchema>;
export type SdkNwmIndexResult =
  | {
      ok: true;
      generationId: string;
      scopeKey: string;
      viewKey: string;
      counts: { chunks: number; entities: number; relations: number };
    }
  | {
      ok: false;
      errorCode:
        | 'invalid-input'
        | 'index-in-progress'
        | 'cancelled'
        | 'index-operation-unconfirmed';
    };

export interface SdkNwmSettingsDesktopApi {
  read(): Promise<SdkNwmSettingsStatus>;
  command(input: SdkNwmSettingsCommand): Promise<SdkNwmSettingsResult>;
  buildIndex(input: SdkNwmIndexRequest): Promise<SdkNwmIndexResult>;
  /** Requests cancellation; the build promise settles only after native work joins. */
  cancelIndex(input: SdkNwmIndexLocator): Promise<{ cancelled: boolean }>;
  onChanged(listener: (status: SdkNwmSettingsStatus) => void): () => void;
}
