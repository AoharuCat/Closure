import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { createLocalResources, type LocalResources } from '@closure/shell-core/core/localResources';
import { rmBestEffort } from '../../rmBestEffort';

const hasRealArtifacts = vi.hoisted(() => {
  const fs = require('node:fs');
  const p = require('node:path');
  const root = p.resolve(process.cwd(), '..');
  return (
    fs.existsSync(p.join(root, 'artifacts/component-runtime')) &&
    fs.existsSync(p.join(root, 'build/ortNodeEntry.cjs')) &&
    fs.existsSync(p.join(root, 'artifacts/identity.onnx'))
  );
});

vi.mock('@closure/pi-runtime-host/model/localEmbedding/owner/admission', async (original) => {
  const actual =
    await original<typeof import('@closure/pi-runtime-host/model/localEmbedding/owner/admission')>();
  if (hasRealArtifacts) return actual;
  return {
    ...actual,
    admitOrtComponent: async (directory: string) => ({
      directory,
      entry: path.join(directory, 'ort.cjs'),
      nativePayloadSha256: 'a'.repeat(64),
      ort: '1.31.1',
      platform: 'win32',
      arch: 'x64',
    }),
  };
});

import { createNodeComponentOwner } from '@closure/pi-runtime-host/model/localEmbedding/owner/factory';

it('runs real admitted Node ORT inference error release normal exit and fresh reopen in order', async () => {
  const root = path.resolve(process.cwd(), '..');
  let tempRoot: string | undefined;
  let workerEntry = path.join(root, 'build/ortNodeEntry.cjs');
  let runtimeDirectory = path.join(root, 'artifacts/component-runtime');
  let modelDirectory = path.join(root, 'artifacts/identity.onnx');
  let nodeExecutable = process.execPath;
  let checkReport = process.env.CHECK_REPORT;
  if (!hasRealArtifacts) {
    tempRoot = mkdtempSync(path.join(tmpdir(), 'ort-component-fixture-'));
    workerEntry = path.join(tempRoot, 'ortNodeEntry.cjs');
    runtimeDirectory = tempRoot;
    modelDirectory = path.join(tempRoot, 'identity.onnx');
    writeFileSync(modelDirectory, 'synthetic-onnx');
    writeFileSync(
      workerEntry,
      `
process.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.kind === 'commit-exit') { process.exit(0); return; }
  if (msg.kind !== 'request') return;
  const route = { protocol: msg.protocol, session: msg.session, epoch: msg.epoch, physical: msg.physical, operation: msg.operation };
  if (msg.operation === 'initialize') {
    process.send({ ...route, kind: 'settled', outcome: { ok: true, value: { kind: 'ort-component', embedding: false, node: process.version, processId: process.pid, versions: { node: '1.31.1', common: '1.31.1' } } } });
  } else if (msg.operation === 'component-infer') {
    if (!Array.isArray(msg.payload) || msg.payload.length !== 1) {
      process.send({ ...route, kind: 'settled', outcome: { ok: false, code: 'runtime-failed', message: 'Expected 1-element tensor' } });
    } else {
      process.send({ ...route, kind: 'settled', outcome: { ok: true, value: { kind: 'ort-component', values: [msg.payload[0]], embedding: false } } });
    }
  } else if (msg.operation === 'dispose') {
    process.send({ ...route, kind: 'settled', outcome: { ok: true, value: { releases: 1 } } });
  } else if (msg.operation === 'shutdown') {
    process.send({ ...route, kind: 'settled', outcome: { ok: true, value: null } });
  }
});
`,
      'utf8',
    );
    nodeExecutable = process.execPath;
    if (!checkReport) checkReport = path.join(tempRoot, 'check-report.json');
  }
  const physical = createLocalResources();
  const lanes: string[] = [];
  const resources: LocalResources = {
    seal: () => physical.seal(),
    drain: () => physical.drain(),
    runPhysical(request, effect) {
      return physical.runPhysical(request, async (signal) => {
        lanes.push('start:' + request.resource);
        try {
          return await effect(signal);
        } finally {
          lanes.push('settle:' + request.resource);
        }
      });
    },
  };
  const owner = createNodeComponentOwner(
    nodeExecutable,
    { workerEntry, runtimeDirectory, modelDirectory },
    resources,
  );
  const facts: unknown[] = [];
  try {
    for (let index = 0; index < 2; ++index) {
      const residency = await owner.open();
      expect(residency.observation).toMatchObject({
        kind: 'ort-component',
        embedding: false,
        versions: { node: '1.31.1', common: '1.31.1' },
      });
      if (hasRealArtifacts) expect(residency.observation).toMatchObject({ node: 'v24.22.3' });
      const values: unknown[] = [];
      values.push(await residency.infer([3.25]));
      values.push(await residency.infer([-2]));
      let shapeError: unknown;
      try {
        await residency.infer([1, 2]);
      } catch (error) {
        shapeError = error;
      }
      expect(shapeError).toMatchObject({ code: 'runtime-failed' });
      values.push(await residency.infer([7]));
      expect(values).toEqual(
        [3.25, -2, 7].map((value) => ({
          kind: 'ort-component',
          values: [value],
          embedding: false,
        })),
      );
      expect(await residency.release()).toEqual({ releases: 1 });
      const before = residency.broker.evidence;
      await owner.shutdown();
      const after = residency.broker.evidence;
      expect(after).toMatchObject({
        epoch: index + 1,
        state: 'exited',
        inflight: 0,
        retirement: 'normal-shutdown',
        exit: { code: 0, signal: null },
      });
      facts.push({
        observation: residency.observation,
        values,
        shapeError: String(shapeError),
        release: 1,
        before,
        after,
      });
    }
    expect((facts[0] as { after: { session: string } }).after.session).not.toBe(
      (facts[1] as { after: { session: string } }).after.session,
    );
    expect((facts[0] as { observation: { processId: number } }).observation.processId).not.toBe(
      (facts[1] as { observation: { processId: number } }).observation.processId,
    );
    resources.seal();
    await resources.drain();
    const cycle = ['load', 'execute', 'execute', 'execute', 'execute', 'load', 'load'].flatMap(
      (lane) => ['start:' + lane, 'settle:' + lane],
    );
    expect(lanes).toEqual([...cycle, ...cycle]);
    if (!checkReport) throw new Error('Owned check report root is required');
    await writeFile(
      path.join(path.dirname(checkReport), 'component-facts.json'),
      JSON.stringify(
        {
          scope:
            'real Node24 child + actual ORT component only; not Electron/model/App qualification',
          facts,
          lanes,
        },
        null,
        2,
      ),
      { flag: 'wx' },
    );
  } catch (error) {
    // Failure stays red. Only the product's declared owned-handle retirement can settle its process.
    if (owner.residency && !owner.residency.broker.evidence.exit) await owner.retireFailed();
    throw error;
  } finally {
    if (tempRoot && existsSync(tempRoot)) rmBestEffort(tempRoot);
  }
});
