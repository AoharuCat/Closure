import { createHash } from 'node:crypto';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { LLAMA_DECISION_SOURCE_REVISION } from '@closure/model-protocols';
import { createLocalResources } from '@closure/shell-core/core/localResources';
import type { LocalLlamaCatalog } from '@closure/shell-core/model/localLlama/catalog';
import { LocalLlamaOwner } from '../src/model/localLlama/owner';
import {
  admitLocalLlamaResources,
  type LocalLlamaResourceRoots,
} from '../src/model/localLlama/resources';

const roots: string[] = [];
const owners: LocalLlamaOwner[] = [];

afterEach(async () => {
  while (owners.length > 0) await owners.pop()!.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
  return port;
}

async function createTimeoutFixture(
  healthMode: 'always_ok' | 'transient_503' | 'crash_after_open',
) {
  const root = mkdtempSync(path.join(tmpdir(), 'local-llama-timeout-resilience-'));
  roots.push(root);
  const runtimeRoot = path.join(root, 'runtime');
  const modelRoot = path.join(root, 'models');
  mkdirSync(runtimeRoot);
  mkdirSync(modelRoot);
  writeFileSync(path.join(runtimeRoot, 'server.fixture'), 'controlled fixture');
  writeFileSync(path.join(runtimeRoot, 'LICENSE'), 'license');
  writeFileSync(path.join(modelRoot, 'fixture.gguf'), 'GGUF-fixture');
  writeFileSync(path.join(modelRoot, 'LICENSE'), 'license');

  const row = (directory: string, name: string) => {
    const bytes = readFileSync(path.join(directory, name));
    return {
      path: name,
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
  };

  const catalog: LocalLlamaCatalog = {
    version: 1,
    serverRevision: LLAMA_DECISION_SOURCE_REVISION,
    buildId: 'timeout-resilience-fixture',
    target: { platform: process.platform as 'win32', arch: process.arch as 'x64', backend: 'cpu' },
    executable: 'server.fixture',
    runtimeLicense: 'LICENSE',
    runtimeFiles: [row(runtimeRoot, 'server.fixture'), row(runtimeRoot, 'LICENSE')],
    model: {
      id: 'fixture-decision',
      revision: 'fixture-revision',
      gguf: 'fixture.gguf',
      license: 'LICENSE',
      files: [row(modelRoot, 'fixture.gguf'), row(modelRoot, 'LICENSE')],
      questionTypes: ['choice', 'noul'],
      maxChoices: 255,
      noBatching: true,
    },
    port: await freePort(),
    contextSize: 4096,
    threads: 1,
    gpuLayers: 0,
  };
  const manifestPath = path.join(root, 'catalog.json');
  writeFileSync(manifestPath, JSON.stringify(catalog));

  const script = path.join(root, 'timeout-fixture.cjs');
  writeFileSync(
    script,
    `
const http = require('node:http');
const healthMode = ${JSON.stringify(healthMode)};
const args = process.argv.slice(2), value = (name) => args[args.indexOf(name) + 1];
const key = process.env.LLAMA_API_KEY;
let bootDone = false;
let postBootHealthCalls = 0;
const server = http.createServer((req, res) => {
  const reply = (status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  if (req.url === '/health') {
    if (bootDone && healthMode === 'transient_503') {
      postBootHealthCalls += 1;
      if (postBootHealthCalls <= 2) return reply(503, { error: { message: 'busy' } });
    }
    return reply(200, { status: 'ok' });
  }
  if (req.headers.authorization !== 'Bearer ' + key) return reply(401, { error: { code: 401 } });
  if (req.url === '/v1/models') {
    bootDone = true;
    return reply(200, {
      data: [{
        id: value('--alias'),
        architecture: { input_modalities: ['text'], output_modalities: ['decisions'] },
      }],
    });
  }
  if (req.url === '/trigger-crash') {
    res.end('{}');
    server.close(() => process.exit(1));
    return;
  }
  reply(404, {});
});
server.listen(Number(value('--port')), value('--host'));
`,
  );

  const exits: number[] = [];
  const resources = createLocalResources();
  const resourceRoots: LocalLlamaResourceRoots = { manifestPath, runtimeRoot, modelRoot };
  const release = await admitLocalLlamaResources(resourceRoots);
  const owner = new LocalLlamaOwner({
    resources,
    release,
    startupTimeoutMs: 5000,
    launch: (_executable, args, options) => {
      const child = spawn(process.execPath, [script, ...args], {
        ...options,
        env: { ...options.env, ELECTRON_RUN_AS_NODE: '1' },
        stdio: ['pipe', 'pipe', 'pipe'],
      }) as ChildProcessWithoutNullStreams;
      child.once('close', (code) => exits.push(code ?? -1));
      return child;
    },
  });
  owners.push(owner);
  const registration = await owner.open();
  return { owner, registration, exits };
}

describe('LocalLlamaOwner timeout resilience (AbortError does not kill healthy server)', () => {
  it('keeps resident llama-server alive when single-request timeout throws AbortError and /health is 200 ok', async () => {
    const { owner, registration, exits } = await createTimeoutFixture('always_ok');
    const timeoutErr = Object.assign(new Error('local-decision-timeout'), { name: 'AbortError' });

    await expect(
      owner.runDecision(registration, new AbortController().signal, async () => {
        throw timeoutErr;
      }),
    ).rejects.toThrow('local-decision-timeout');

    expect(owner.isAlive()).toBe(true);
    expect(exits).toEqual([]);
    const followUp = await owner.runDecision(
      registration,
      new AbortController().signal,
      async () => 'still-healthy',
    );
    expect(followUp).toBe('still-healthy');
  });

  it('retries bounded /health probe on transient 503 after timeout AbortError and keeps server alive', async () => {
    const { owner, registration, exits } = await createTimeoutFixture('transient_503');
    const timeoutErr = Object.assign(new Error('local-decision-timeout'), { name: 'AbortError' });

    await expect(
      owner.runDecision(registration, new AbortController().signal, async () => {
        throw timeoutErr;
      }),
    ).rejects.toThrow('local-decision-timeout');

    expect(owner.isAlive()).toBe(true);
    expect(exits).toEqual([]);
  });

  it('retires immediately without retry delay when server genuinely died before /health probe', async () => {
    const { owner, registration, exits } = await createTimeoutFixture('crash_after_open');
    const timeoutErr = Object.assign(new Error('local-decision-timeout'), { name: 'AbortError' });

    const t0 = Date.now();
    await expect(
      owner.runDecision(
        registration,
        new AbortController().signal,
        async (_sig, headers, liveEndpoint) => {
          await fetch(new URL('/trigger-crash', liveEndpoint).toString(), { headers }).catch(
            () => {},
          );
          await new Promise((r) => setTimeout(r, 80));
          throw timeoutErr;
        },
      ),
    ).rejects.toThrow('local-decision-timeout');

    expect(Date.now() - t0).toBeLessThan(900);
    expect(owner.isAlive()).toBe(false);
    expect(exits.length).toBeGreaterThanOrEqual(1);
  });
});
