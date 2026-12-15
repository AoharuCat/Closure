import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DOC_PARSER_V2_SETTINGS,
  MINERU_LOCAL_VERSION,
  MINERU_ONNX_WEIGHTS_REPO,
  MINERU_ONNX_WEIGHTS_REVISION,
  MINERU_SUPPORTED_LOCAL_VERSIONS,
  RESEARCH_MINERU_RESOURCES_CHANNELS,
  desktopIpcSchema,
  docParserV2SaveSchema,
  docParserV2ViewSchema,
  documentParseActionSchema,
  mineruOnlineSettingsSchema,
  mineruResourceActionRequestSchema,
  mineruResourceProgressEventSchema,
  mineruResourceSourceSchema,
  mineruResourceStateSchema,
  mineruResourceStatusSchema,
} from '../src/index';
import {
  IPC_CHANNEL_POLICY_MAP,
  PRELOAD_MAX_TOP_LEVEL_KEYS,
  PRELOAD_NAMESPACE_MEMBERS,
  PRELOAD_TOP_LEVEL_KEYS,
} from '../src/ipc/channelRegistry';

describe('MinerU 4.4.6 resource management & R18 cloud-upload contracts', () => {
  it('locks MinerU local version constants and supported local manifest versions', () => {
    expect(MINERU_LOCAL_VERSION).toBe('4.4.6');
    expect(MINERU_SUPPORTED_LOCAL_VERSIONS).toEqual(['4.1.3', '4.2.3', '4.4.6']);
    expect(MINERU_ONNX_WEIGHTS_REPO).toBe('opendatalab/MinerU-4_models_onnx');
    expect(MINERU_ONNX_WEIGHTS_REVISION).toBe('de70e917d417d8bdee7b985f9431d52b35efcd23');
  });

  it('defaults allowAdultCloudUpload to false (fail-closed) while remaining backwards-compatible with legacy doc-parser.yaml payloads', () => {
    expect(DEFAULT_DOC_PARSER_V2_SETTINGS.online.allowAdultCloudUpload).toBe(false);

    const legacyOnline = mineruOnlineSettingsSchema.parse({
      modelVersion: 'vlm',
      isOcr: false,
      enableFormula: true,
      enableTable: true,
      language: 'ch',
    });
    expect(legacyOnline.allowAdultCloudUpload).toBe(false);

    const optedIn = mineruOnlineSettingsSchema.parse({
      modelVersion: 'pipeline',
      isOcr: true,
      enableFormula: false,
      enableTable: true,
      language: 'en',
      allowAdultCloudUpload: true,
    });
    expect(optedIn.allowAdultCloudUpload).toBe(true);

    const saved = docParserV2SaveSchema.parse({
      version: 2,
      expectedRevision: 'absent',
      mode: 'online',
      local: { tier: 'basic', ocrMode: 'auto' },
      online: {
        modelVersion: 'vlm',
        isOcr: false,
        enableFormula: true,
        enableTable: true,
        language: 'ch',
      },
    });
    expect(saved.online.allowAdultCloudUpload).toBe(false);

    const viewed = docParserV2ViewSchema.parse({
      version: 2,
      revision: 'absent',
      mode: 'online',
      local: { tier: 'basic', ocrMode: 'auto' },
      online: {
        modelVersion: 'vlm',
        isOcr: false,
        enableFormula: true,
        enableTable: true,
        language: 'ch',
        allowAdultCloudUpload: true,
      },
      onlineApiKey: '',
      onlineApiKeySet: true,
      keyProtection: 'available',
      readiness: 'ready',
    });
    expect(viewed.online.allowAdultCloudUpload).toBe(true);
  });

  it('supports optional confirmAdultCloudUpload on documentParseActionSchema without breaking existing callers', () => {
    const baseStart = {
      target: { scope: 'global' as const, materialId: 'mat-1' },
      action: 'start' as const,
      expectedConfigRevision: 'absent',
    };
    expect(documentParseActionSchema.parse(baseStart).confirmAdultCloudUpload).toBeUndefined();
    expect(
      documentParseActionSchema.parse({ ...baseStart, confirmAdultCloudUpload: true })
        .confirmAdultCloudUpload,
    ).toBe(true);
    expect(
      documentParseActionSchema.parse({
        target: { scope: 'project', projectPath: 'C:/books/demo', materialId: 'mat-2' },
        action: 'retry',
        jobId: '00000000-0000-4000-8000-000000000001',
        confirmAdultCloudUpload: false,
      }).confirmAdultCloudUpload,
    ).toBe(false);
    expect(
      documentParseActionSchema.safeParse({ ...baseStart, confirmAdultCloudUpload: 'yes' }).success,
    ).toBe(false);
  });

  it('validates mineruResourceStatusSchema, action requests (rejecting raw renderer paths), and progress events', () => {
    for (const state of [
      'not_installed',
      'downloading',
      'verifying',
      'extracting',
      'ready',
      'uncalibrated',
      'unsupported',
      'error',
    ]) {
      expect(mineruResourceStateSchema.parse(state)).toBe(state);
    }
    for (const source of ['none', 'bundled', 'user_installed']) {
      expect(mineruResourceSourceSchema.parse(source)).toBe(source);
    }

    const status = mineruResourceStatusSchema.parse({
      platform: 'win32',
      arch: 'x64',
      targetVersion: '4.4.6',
      installedVersion: null,
      state: 'not_installed',
      source: 'none',
      calibratedTiers: [],
      runtimeCalibrated: false,
      weightsReady: false,
      runtimeReady: false,
      canDownload: true,
      canImportArchive: true,
      activeOperationId: null,
      errorCode: null,
      errorMessage: null,
      totalBytesExpected: 1_050_000_000,
      installedPathSummary: null,
    });
    expect(status.targetVersion).toBe('4.4.6');

    expect(mineruResourceActionRequestSchema.parse({ action: 'download' })).toEqual({
      action: 'download',
    });
    expect(
      mineruResourceActionRequestSchema.parse({ action: 'cancel', operationId: 'op-1' }),
    ).toEqual({ action: 'cancel', operationId: 'op-1' });
    expect(mineruResourceActionRequestSchema.parse({ action: 'remove' })).toEqual({
      action: 'remove',
    });
    expect(mineruResourceActionRequestSchema.parse({ action: 'pick_and_import_archive' })).toEqual({
      action: 'pick_and_import_archive',
    });

    // Security invariant: renderer must never pass arbitrary local paths to archive import.
    expect(
      mineruResourceActionRequestSchema.safeParse({
        action: 'pick_and_import_archive',
        archivePath: 'C:/Windows/System32/cmd.exe',
      }).success,
    ).toBe(false);
    expect(
      mineruResourceActionRequestSchema.safeParse({
        action: 'import_archive',
        archivePath: '/tmp/mineru.tar.gz',
      }).success,
    ).toBe(false);

    const progress = mineruResourceProgressEventSchema.parse({
      operationId: 'op-42',
      phase: 'weights',
      fileIndex: 3,
      totalFiles: 15,
      fileName: 'models/layout/model.onnx',
      receivedBytes: 12_345,
      totalBytes: 50_000,
      overallReceivedBytes: 100_000,
      overallTotalBytes: 900_000_000,
      speedBytesPerSec: 12_500_000,
      message: null,
    });
    expect(progress.phase).toBe('weights');
  });

  it('registers exactly 3 compact research:mineru-resources-* channels while locking preload namespaces to 25', () => {
    expect(PRELOAD_MAX_TOP_LEVEL_KEYS).toBe(25);
    expect(PRELOAD_TOP_LEVEL_KEYS).toHaveLength(25);
    expect(PRELOAD_NAMESPACE_MEMBERS.research).toContain('getMineruResourcesStatus');
    expect(PRELOAD_NAMESPACE_MEMBERS.research).toContain('runMineruResourcesAction');
    expect(PRELOAD_NAMESPACE_MEMBERS.research).toContain('onMineruResourcesProgress');

    const statusPolicy = IPC_CHANNEL_POLICY_MAP.get(RESEARCH_MINERU_RESOURCES_CHANNELS.GET_STATUS);
    const actionPolicy = IPC_CHANNEL_POLICY_MAP.get(RESEARCH_MINERU_RESOURCES_CHANNELS.ACTION);
    const progressPolicy = IPC_CHANNEL_POLICY_MAP.get(
      RESEARCH_MINERU_RESOURCES_CHANNELS.PROGRESS_EVENT,
    );

    expect(statusPolicy).toMatchObject({
      channel: 'research:mineru-resources-status',
      domain: 'research',
      risk: 'read',
      transport: 'invoke',
      mainFrameOnly: true,
      sandboxPolicy: 'allow-global-in-sandbox',
    });
    expect(actionPolicy).toMatchObject({
      channel: 'research:mineru-resources-action',
      domain: 'research',
      risk: 'privileged',
      transport: 'invoke',
      mainFrameOnly: true,
      sandboxPolicy: 'allow-global-in-sandbox',
    });
    expect(progressPolicy).toMatchObject({
      channel: 'research:mineru-resources-progress',
      domain: 'research',
      risk: 'read',
      transport: 'event',
      mainFrameOnly: true,
      sandboxPolicy: 'allow-global-in-sandbox',
    });

    expect(desktopIpcSchema.shape.channel.parse('research:mineru-resources-status')).toBe(
      'research:mineru-resources-status',
    );
    expect(desktopIpcSchema.shape.channel.parse('research:mineru-resources-action')).toBe(
      'research:mineru-resources-action',
    );
  });
});
