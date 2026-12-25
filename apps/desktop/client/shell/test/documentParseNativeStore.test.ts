import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import { createModels } from '@earendil-works/pi-ai';
import { openClosurePiDurableRuntime } from '@closure/pi-runtime-host/runtime/piDurable/factory';
import { createDocumentParseNativeStore } from '@closure/media-research/research/documentParseNativeStore';
import {
  newDocumentParseJob,
  documentParseRecipe,
  type DocumentParseJob,
  type DocumentParseJobOriginal,
  type DocumentParseNativeInboxOriginal,
} from '@closure/media-research/research/documentParseJob';
import { readDocumentParseSource } from '@closure/media-research/research/documentParseSource';
import { rmBestEffort } from './rmBestEffort';
import { boot, mainFrame } from './piDurable/globalMaterialOwnerFixture';
import { captureDocumentParsePublication } from '@closure/media-research/research/documentParsePublication';
import { ingestMaterial, derivedRelPathFor } from '../main/ipc/toolHandlers/materialIngest';
import { readNativeConsumedFile } from '@closure/storage-engine/fs/nativeConsumedFiles';
vi.mock('../main/ipc/nativeMainFrame', () => ({ requireCurrentMainFrame: vi.fn() }));
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
}));

describe('Parser documents on the actual fenced native storage', () => {
  it('allows a linked partial retry only for a fresh native occurrence and retains unresolved work across actors', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'task10-native-partial-'));
    const runtime = await openClosurePiDurableRuntime({
      dbPath: path.join(root, 'native.sqlite'),
      ownerId: 'synthetic-partial-owner',
      actor: 'synthetic-partial-owner',
      models: createModels(),
      openMode: 'create',
    });
    try {
      const file = path.join(root, 'source.pdf');
      writeFileSync(file, Buffer.from('%PDF binary partial source'));
      const read = readDocumentParseSource(file, root),
        config = {
          version: 2 as const,
          revision: 'fixture',
          mode: 'online' as const,
          local: { tier: 'advanced' as const, ocrMode: 'auto' as const },
          online: {
            modelVersion: 'vlm' as const,
            isOcr: true,
            enableFormula: true,
            enableTable: true,
            language: 'ch',
            allowAdultCloudUpload: false,
          },
        };
      const original: DocumentParseNativeInboxOriginal = {
        sourceKind: 'native-inbox',
        namespace: { kind: 'project', projectPath: root, workId: 'work', registryId: 'registry' },
        work: { namespace: 'project', workId: 'work', registryId: 'registry' },
        nativeOriginal: {
          projectPath: root,
          sessionId: 'session',
          originalRequestId: 'request',
          conversationId: 'conversation',
          actor: 'actor-a',
          submissionId: 1,
          inputEntryId: 2,
          taskId: 3,
          toolTaskId: 4,
        },
        sourcePath: 'source.pdf',
        sourceByteHash: 'sha256:' + read.source.sha256,
        sourceInput: read.source,
        config,
        recipe: documentParseRecipe(config),
        capturedAt: 1,
      };
      const store = createDocumentParseNativeStore<DocumentParseJobOriginal>(
          runtime,
          'synthetic-native-partial-scope',
          () => {},
        ),
        parent = newDocumentParseJob('partial-source', original);
      parent.status = 'partial';
      parent.coverage = 'partial';
      parent.upstreamPartial = true;
      parent.stages.execution = 'done';
      parent.remote = {
        mode: 'online',
        batchId: 'known-partial',
        dataId: parent.jobId,
        fileName: 'source.pdf',
      };
      await store.write(parent, undefined, () => {});
      const reentry = newDocumentParseJob(parent.sourceId, original);
      reentry.retryOfJobId = parent.jobId;
      await expect(store.write(reentry, undefined, () => {})).rejects.toThrow(
        'mineru-terminal-retry-unqualified',
      );
      const next = newDocumentParseJob(parent.sourceId, {
        ...original,
        nativeOriginal: { ...original.nativeOriginal, toolTaskId: 5, actor: 'actor-b' },
      });
      next.retryOfJobId = parent.jobId;
      await store.write(next, undefined, () => {});
      expect((await store.read(parent.jobId))?.original).toEqual(original);
      const prior = next.version;
      next.version++;
      next.status = 'unknown';
      next.effect = 'create-unknown';
      next.stages.execution = 'unknown';
      await store.write(next, prior, () => {});
      const duplicate = newDocumentParseJob(parent.sourceId, {
        ...original,
        nativeOriginal: { ...original.nativeOriginal, toolTaskId: 6 },
      });
      await expect(store.write(duplicate, undefined, () => {})).rejects.toThrow(
        'mineru-existing-upstream-reconciliation-required',
      );
    } finally {
      await runtime.close();
      rmBestEffort(root);
    }
  });
  it('constructs publication evidence accepted by the actual global owner, with distinct raw/normalized/derived proofs', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'task10-global-parser-'));
    const roots = {
      registryStateRoot: path.join(root, 'registry'),
      materialsRoot: path.join(root, 'materials'),
    };
    mkdirSync(roots.registryStateRoot, { recursive: true });
    mkdirSync(roots.materialsRoot, { recursive: true });
    const owner = await boot(roots);
    try {
      const raw = Buffer.from('%PDF synthetic publication fixture');
      writeFileSync(path.join(roots.materialsRoot, 'a.pdf'), raw);
      const sourceByteHash = 'sha256:' + createHash('sha256').update(raw).digest('hex');
      const result = await ingestMaterial(
        { scope: 'global', projectId: null, materialsRoot: roots.materialsRoot },
        'a.pdf',
        {
          parse: async () => ({
            ok: true,
            kind: 'pdf',
            via: 'endpoint-mineru',
            content: '第一章\n\n合成提取文字。',
            sourceByteHash,
            notes: [],
          }),
        },
      );
      if (!result.ok) throw new Error('synthetic ingest failed');
      const file = path.join(roots.materialsRoot, derivedRelPathFor('a.pdf')),
        read = readNativeConsumedFile(file, roots.materialsRoot);
      const derivedText = readFileSync(file, 'utf8') + '\r\n人工标注。';
      const input = {
        sourcePath: 'a.pdf',
        sourceByteHash,
        material: result.material,
        before: {
          registryRowJson: null,
          derived: { text: read.bytes!.toString('utf8'), source: read.source },
        },
        derivedText,
      };
      const capture = owner.captureAuthorizationForMainFrame(mainFrame().event);
      await owner.runParserIntake(capture, async () => {
        const original = captureDocumentParsePublication(owner, input);
        expect(original.locator.scope).toEqual(owner.binding.scope);
        expect(original.budget).toBeNull();
        expect(original.derivedContentProof).not.toBe(original.rawSourceWitness);
        expect(original.derivedContentProof).not.toBe(original.registeredMaterialRevision);
        expect(() =>
          owner.captureParserOriginal({ ...original, derivedContentProof: undefined }),
        ).toThrow('publication');
      });
    } finally {
      await owner.closeForMaintenance();
      rmBestEffort(root);
    }
  });
  it('retains immutable original, source index and unknown effect through a cold reopen; commit qualification rolls back', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'task10-native-parser-'));
    let now = 1000000;
    const options = {
      dbPath: path.join(root, 'native.sqlite'),
      ownerId: 'synthetic-parser-storage-test',
      actor: 'synthetic-parser-storage-test',
      models: createModels(),
      now: () => now,
      leaseDurationMs: 1000,
    };
    let runtime = await openClosurePiDurableRuntime({ ...options, openMode: 'create' });
    const job = {
      version: 1,
      jobId: 'c1f47762-bb14-4124-a630-cc6063a3faed',
      sourceId: 'synthetic-source',
      original: {
        synthetic: true,
        namespace: {
          kind: 'global-materials',
          storeId: 'fixture',
          libraryId: 'fixture',
          libraryGeneration: 1,
          rootBindingRevision: 1,
        },
      },
      status: 'unknown',
      stages: {
        execution: 'unknown',
        fetch: 'pending',
        persist: 'pending',
        import: 'pending',
        index: 'pending',
        notify: 'pending',
      },
      effect: 'create-unknown',
      recipeHash: 'a'.repeat(64),
      coverage: 'unknown',
      createdAt: 1,
      updatedAt: 1,
    } as unknown as DocumentParseJob;
    try {
      let store = createDocumentParseNativeStore(runtime, 'synthetic-storage-scope', () => {});
      // Serialization validation only; the service case separately proves the
      // actual owner-captured producer ID. A string here grants no authority.
      job.publicationIntent = {
        derivedSha256: 'b'.repeat(64),
        contentHash: 'sha256:' + 'c'.repeat(64),
        globalPublicationRequestId: 'controlled-native-request',
      };
      for (const invalid of ['', 42, null])
        await expect(
          store.write(
            {
              ...job,
              publicationIntent: {
                ...job.publicationIntent,
                globalPublicationRequestId: invalid as unknown as string,
              },
            },
            undefined,
            () => {},
          ),
        ).rejects.toThrow('mineru-native-publication-request-invalid');
      const project = {
        ...job,
        original: {
          ...job.original,
          namespace: { kind: 'project', projectPath: root, workId: 'work', registryId: 'registry' },
        },
      } as DocumentParseJob;
      await expect(store.write(project, undefined, () => {})).rejects.toThrow(
        'mineru-native-publication-request-invalid',
      );
      await store.write(job, undefined, () => {});
      expect(await store.list(job.sourceId)).toEqual([job]);
      await expect(
        store.write(
          {
            ...job,
            version: 2,
            original: {
              ...job.original,
              synthetic: false,
            } as unknown as DocumentParseJob['original'],
          },
          1,
          () => {},
        ),
      ).rejects.toThrow('original-immutable');
      await runtime.close();
      runtime = await openClosurePiDurableRuntime({ ...options, openMode: 'existing-only' });
      store = createDocumentParseNativeStore(runtime, 'synthetic-storage-scope', () => {});
      expect(await store.read(job.jobId)).toEqual(job);
      expect(await store.list(job.sourceId)).toEqual([job]);
      const peer = createDocumentParseNativeStore(runtime, 'synthetic-peer-scope', () => {}),
        peerJob = {
          ...job,
          jobId: '7557c1cc-8ed1-4393-a259-1977897474c2',
          publicationIntent: {
            derivedSha256: 'b'.repeat(64),
            contentHash: 'sha256:' + 'c'.repeat(64),
          },
        };
      await peer.write(peerJob, undefined, () => {});
      expect((await peer.read(peerJob.jobId))?.publicationIntent).not.toHaveProperty(
        'globalPublicationRequestId',
      );
      const decode = vi.spyOn(runtime.harness, 'snapshot');
      decode.mockResolvedValueOnce({
        ...job,
        publicationIntent: { ...job.publicationIntent, globalPublicationRequestId: 42 },
      } as never);
      await expect(store.read(job.jobId)).rejects.toThrow(
        'mineru-native-publication-request-invalid',
      );
      decode.mockRestore();
      expect(await store.listAll()).toEqual([job]);
      expect(await peer.listAll()).toEqual([peerJob]);
      const another = { ...job, jobId: '3de8ac97-e725-4cef-b611-e81288ba8acf' };
      await expect(store.write(another, undefined, () => {})).rejects.toThrow(
        'reconciliation-required',
      );
      expect(await store.list(job.sourceId)).toEqual([job]);
      const prior = job.version;
      job.version++;
      job.status = 'failed';
      delete job.effect;
      job.remote = {
        mode: 'online',
        batchId: 'retained-batch',
        dataId: job.jobId,
        fileName: 'synthetic.pdf',
      };
      job.stages.execution = 'done';
      job.stages.fetch = 'failed';
      await store.write(job, prior, () => {});
      await expect(store.write(another, undefined, () => {})).rejects.toThrow(
        'reconciliation-required',
      );
      const failedVersion = job.version;
      job.version++;
      job.upstreamTerminal = 'failed';
      job.stages.execution = 'failed';
      await store.write(job, failedVersion, () => {});
      const child = {
        ...job,
        version: 1,
        jobId: '3de8ac97-e725-4cef-b611-e81288ba8acf',
        status: 'pending' as const,
        retryOfJobId: job.jobId,
        stages: { ...job.stages, execution: 'pending' as const, fetch: 'pending' as const },
      };
      delete child.upstreamTerminal;
      delete child.remote;
      await store.write(child, undefined, () => {});
      expect(await store.listAll()).toEqual([job, child]);
      const snapshots = vi.spyOn(runtime.harness, 'snapshot');
      expect(await store.list(job.sourceId, { limit: 1, newestFirst: true })).toEqual([child]);
      expect(snapshots).toHaveBeenCalledTimes(2);
      snapshots.mockRestore();
      let checks = 0;
      await expect(
        store.write({ ...job, version: job.version + 1, status: 'running' }, job.version, () => {
          if (++checks === 3) throw new Error('synthetic-source-drift');
        }),
      ).rejects.toThrow('synthetic-source-drift');
      expect(checks).toBe(3);
      // A failed commit seals the real Harness and retains its lease. Reopen
      // only after a synthetic clock expiry, never by deleting lease records.
      await expect(runtime.close()).rejects.toThrow('native-runtime-close-failed');
      now += 1001;
      runtime = await openClosurePiDurableRuntime({ ...options, openMode: 'existing-only' });
      store = createDocumentParseNativeStore(runtime, 'synthetic-storage-scope', () => {});
      expect(await store.read(job.jobId)).toEqual(job);
    } finally {
      await runtime.close();
      rmBestEffort(root);
    }
  });
});
