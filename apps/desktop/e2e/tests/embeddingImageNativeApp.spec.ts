import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, lstat, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication } from '@playwright/test';
import type { BaseWindow, OpenDialogOptions } from 'electron';
import type { ClosureDesktopApi } from '../../../../packages/shared-contracts/src/ipc';
import { WORKSPACE_DIRECTORY_NAME } from '../../../../packages/shared-contracts/src/contracts/workspace-paths';
import { projectDocumentSchema } from '../../../../packages/shared-contracts/src/contracts/project';
import { ARTIFACT_FILES, ARTIFACT_ID } from '../../client/shell/main/model/localEmbedding/catalog';

declare global {
  interface Window {
    closureDesktop: ClosureDesktopApi;
  }
}

const fixture =
  'C:/workspace/closure/.trellis/tasks/10-17-local-embedding-runtime/research/current-image-app-execution-preparation-20261031/followup02/inputs/TEST-image-01.png';
const imageSha = '9e90e776f95b6054bfa37360d434e865986a397517ef4709ec4e11145530e18f';
const rgbSha = '5eb44a34a206286928546e7d1e5c33b0bf481e2011cd79e70b6b82ba203f9b47';
const query = 'A blue square and an orange circle on a white background';
const projectName = 'Embedding image acceptance';
const sha = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

function object(value: unknown): Record<string, unknown> {
  assert(
    value !== null && typeof value === 'object' && !Array.isArray(value),
    'Expected a JSON object',
  );
  return value as Record<string, unknown>;
}

function messageText(value: unknown): string {
  if (typeof value === 'string') return value;
  assert(Array.isArray(value), 'This text-only provider accepts text content only');
  return value
    .map((part) => {
      const text = object(part);
      assert(
        text.type === 'text' && typeof text.text === 'string',
        'No image/audio/provider input in the text fixture',
      );
      return text.text;
    })
    .join('');
}

/** External HTTP fixture only. Tokens are defined by THIS provider's closed contract:
 * input = every UTF-8 byte of the raw request JSON entity (including tools/controls);
 * output = every UTF-8 byte of JSON.stringify(the assistant message below).
 * HTTP headers/SSE framing/usage fields are transport, not tokens. No remote/model
 * tokenizer, commercial limits, model understanding or billing is claimed. */
async function ownedTextProvider(runId: string) {
  const keyId = `owned-image-text-${runId}`;
  const modelId = `owned-image-text-model-${runId}`;
  const apiKey = `owned-test-token-${runId}`;
  const marker = `OWNED-IMAGE-READ-CONTEXT-${runId}`;
  const finalText = `Owned text fixture completed the ordinary read-context conversation ${runId}. No image similarity or quality judgment is supplied by this reply.`;
  const contract = Object.freeze({
    version: 1,
    runId,
    keyId,
    modelId,
    tokenizer: {
      unit: 'UTF-8 byte',
      input: 'raw HTTP JSON entity',
      output: 'JSON.stringify(assistant message)',
    },
    contextWindow: 1_048_576,
    maxOutputTokens: 4096,
    maxResponseEntityBytes: 16_384,
    maxRequests: 4,
    nativeRequests: 3,
    coverageRequests: 1,
  });
  // The ordinary research-precheck is a separate zero-tool external response,
  // not native authority or an acceptance judgment about craft KB quality.
  const coverageSystem =
    '<instructions>\n你是网文写作助手的真实性预检判断器：只根据给定材料判断哪些真实世界知识或既有作品专有名词值得动笔前查证，严格按要求的 JSON 格式输出，不输出任何其他内容。\n</instructions>';
  // Production researchRecommendationSchema requires 1-3 suggestions; [] retries.
  const coverageReply = {
    suggestions: [
      {
        domain: 'controlled-fixture',
        point: 'Owned coverage fixture response',
        covered: false,
        reason:
          'External deterministic response for transport acceptance only; no craft KB quality judgment.',
      },
    ],
  };
  const provenance = `owned-loopback-provider-contract:${sha(Buffer.from(JSON.stringify(contract)))}`;
  const issued: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }> = [];
  const requests: Array<{
    purpose: 'native-dialogue' | 'coverage-precheck';
    sequence: number;
    inputBytes: number;
    outputTokens: number;
    totalTokens: number;
    requestSha256: string;
    responseSha256: string;
    requestBase64: string;
    responseBase64: string;
    stream: boolean;
  }> = [];
  const rejections: Array<{ reason: string; observedBytes: number; retainedBodyBase64: string }> =
    [];
  const failures: string[] = [];
  let episodeId: string | undefined;
  let originalUser: string | undefined;
  let received = 0;
  let active = 0;
  let finished = 0;
  let accepted = 0;
  let nativeAccepted = 0;
  let coverageAccepted = 0;
  const server = createServer((request, response) => {
    received++;
    active++;
    let responseFinished = false;
    let rejected = false;
    let size = 0;
    const chunks: Buffer[] = [];
    const reject = (status: number, reason: string) => {
      if (rejected || response.writableEnded) return;
      rejected = true;
      failures.push(reason);
      rejections.push({
        reason,
        observedBytes: size,
        retainedBodyBase64: Buffer.concat(chunks).toString('base64'),
      });
      response.writeHead(status, { 'content-type': 'application/json', connection: 'close' });
      response.end(JSON.stringify({ error: { type: 'owned_fixture_contract', message: reason } }));
    };
    response.on('finish', () => {
      responseFinished = true;
      finished++;
    });
    response.on('close', () => {
      active--;
      if (!responseFinished) failures.push('response-closed-before-finish');
    });
    response.on('error', (error) => failures.push(`response-error:${error.message}`));
    request.on('error', (error) => {
      failures.push(`request-error:${error.message}`);
      reject(400, 'request-read-error');
    });
    request.on('aborted', () => failures.push('request-aborted'));
    if (received > contract.maxRequests) reject(409, 'finite-four-request-contract-exhausted');
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions')
      reject(404, 'only-chat-completions-supported');
    if (request.headers.authorization !== `Bearer ${apiKey}`)
      reject(401, 'wrong-owned-provider-key');
    if (
      !/^application\/json(?:;|$)/i.test(request.headers['content-type'] ?? '') ||
      request.headers['content-encoding']
    )
      reject(415, 'unencoded-json-only');
    request.on('data', (chunk: Buffer) => {
      if (rejected) return; // Drain, but never retain an over-limit request.
      size += chunk.length;
      if (size > contract.contextWindow) {
        chunks.length = 0;
        reject(413, 'request-entity-exceeds-provider-context');
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      if (rejected) return;
      try {
        assert(
          episodeId && active === 1 && accepted < contract.maxRequests,
          'A real UI-created episode and one finite serial request are required',
        );
        const input = Buffer.concat(chunks);
        const decoded = new TextDecoder('utf-8', { fatal: true }).decode(input);
        const wire = object(JSON.parse(decoded));
        const fields = new Set([
          'model',
          'messages',
          'stream',
          'stream_options',
          'tools',
          'max_tokens',
          'temperature',
          'tool_choice',
        ]);
        assert(
          Object.keys(wire).every((field) => fields.has(field)),
          'Unsupported request field',
        );
        assert(
          wire.model === modelId && typeof wire.stream === 'boolean',
          'Wrong model/stream contract',
        );
        const cap = wire.max_tokens;
        assert(
          typeof cap === 'number' &&
            Number.isSafeInteger(cap) &&
            cap > 0 &&
            cap <= contract.maxOutputTokens,
          'Output cap outside the actual provider contract',
        );
        assert(
          input.length + cap <= contract.contextWindow,
          'Input plus reserved output exceeds actual context capacity',
        );
        if (wire.temperature !== undefined)
          assert(
            typeof wire.temperature === 'number' && wire.temperature >= 0 && wire.temperature <= 2,
            'Unsupported temperature',
          );
        if (wire.tool_choice !== undefined)
          assert(
            wire.tool_choice === 'auto',
            'Only ordinary automatic tool selection is supported',
          );
        if (wire.stream_options !== undefined)
          assert.deepEqual(wire.stream_options, { include_usage: true });
        assert(Array.isArray(wire.messages), 'Ordinary messages are required');
        const messages = wire.messages.map(object);
        assert(
          messages.every((message) =>
            ['system', 'user', 'assistant', 'tool'].includes(String(message.role)),
          ),
          'Unsupported message role',
        );
        const coverage = wire.tools === undefined;
        if (coverage) {
          assert.deepEqual(Object.keys(wire).sort(), ['max_tokens', 'messages', 'model', 'stream']);
          assert(
            wire.stream === false && coverageAccepted < contract.coverageRequests,
            'Only one actual coverage precheck is admitted; no retry',
          );
          assert.deepEqual(
            messages.map((message) => message.role),
            ['system', 'user'],
          );
          assert.equal(messageText(messages[0].content), coverageSystem);
          const exam = messageText(messages[1].content);
          assert(
            exam.startsWith(
              '判断这些创作材料涉及哪些真实世界知识或既有作品专有名词、哪些点值得动笔前查证。材料如下。\n\n',
            ) &&
              exam.includes('## 大纲标题层（集纲标题，共列 1 条）\n· 新集') &&
              exam.includes('## 已有考据条目（craft KB 考据类命中——判断覆盖态的对照材料）') &&
              exam.includes('"suggestions"'),
            'Only the actual current research-precheck exam is admitted',
          );
        } else {
          assert(Array.isArray(wire.tools), 'Actual advertised native tools are required');
          assert(
            nativeAccepted < contract.nativeRequests,
            'Exactly three native requests; no extra native turn',
          );
          const users = messages.filter((message) => message.role === 'user');
          assert(users.length === 1, 'One genuine author send, no hidden seed or follow-up input');
          const actualUser = messageText(users[0].content);
          assert(
            actualUser.split(marker).length === 2,
            'The actual current public author request is required',
          );
          if (originalUser === undefined) originalUser = actualUser;
          else
            assert.equal(
              actualUser,
              originalUser,
              'Native continuation must retain the original input',
            );
          const toolNames = wire.tools.map((value) => {
            const tool = object(value);
            assert.equal(tool.type, 'function');
            return object(tool.function).name;
          });
          for (const name of ['workbench_read', 'ask_author'])
            assert(toolNames.includes(name), `Actual advertised tool required: ${name}`);
          const results = messages.filter((message) => message.role === 'tool');
          assert.equal(
            results.length,
            issued.length,
            'Every previous model tool call must have its real native result',
          );
          const calls = messages.flatMap((message) =>
            Array.isArray(message.tool_calls) ? message.tool_calls.map(object) : [],
          );
          assert.equal(calls.length, issued.length);
          issued.forEach((call, index) => {
            assert.equal(calls[index].id, call.id);
            assert.deepEqual(calls[index].function, call.function);
            assert.equal(results[index].tool_call_id, call.id);
            assert.equal(typeof results[index].content, 'string');
          });
          if (nativeAccepted >= 1) {
            const actual = object(JSON.parse(messageText(results[0].content)));
            assert.equal(actual.state, 'discussion');
            assert(
              typeof actual.workId === 'string' &&
                actual.workId &&
                typeof actual.sessionId === 'string' &&
                actual.sessionId,
            );
            assert(!Object.hasOwn(actual, 'grant'), 'No execution grant is provided or assumed');
          }
          if (nativeAccepted === 2)
            assert(
              messageText(results[1].content).includes('作者选择了候选 0'),
              'The actual native author question must have been answered through public UI',
            );
        }
        const sequence = coverage ? 1 : nativeAccepted + 1;
        const call =
          !coverage && sequence < contract.nativeRequests
            ? {
                id: `owned-${runId}-${sequence}`,
                type: 'function' as const,
                function: {
                  name: sequence === 1 ? 'workbench_read' : 'ask_author',
                  arguments: JSON.stringify(
                    sequence === 1
                      ? {}
                      : {
                          question: '仅为本次只读查询选择全书作者规划范围，不授权修改。',
                          readContextChoices: [
                            {
                              episodeId,
                              selection: {
                                version: 1,
                                hBoundary: 'whole-book-author-plan',
                                pov: 'author',
                              },
                            },
                          ],
                        },
                  ),
                },
              }
            : undefined;
        const message = coverage
          ? { role: 'assistant', content: JSON.stringify(coverageReply) }
          : call
            ? { role: 'assistant', content: null, tool_calls: [call] }
            : { role: 'assistant', content: finalText };
        const outputTokens = Buffer.byteLength(JSON.stringify(message), 'utf8');
        assert(
          outputTokens <= cap && input.length + outputTokens <= contract.contextWindow,
          'The actual output exceeds admitted provider bounds',
        );
        const usage = {
          prompt_tokens: input.length,
          completion_tokens: outputTokens,
          total_tokens: input.length + outputTokens,
        };
        const common = {
          id: `owned-${coverage ? 'coverage' : 'completion'}-${runId}-${sequence}`,
          created: 0,
          model: modelId,
        };
        const finish = call ? 'tool_calls' : 'stop';
        const chunk = (choices: unknown[], counts?: typeof usage) =>
          `data: ${JSON.stringify({ ...common, object: 'chat.completion.chunk', choices, ...(counts ? { usage: counts } : {}) })}\n\n`;
        const body = wire.stream
          ? chunk([
              {
                index: 0,
                delta: call ? { role: 'assistant', tool_calls: [{ index: 0, ...call }] } : message,
                finish_reason: null,
              },
            ]) +
            chunk([{ index: 0, delta: {}, finish_reason: finish }]) +
            chunk([], usage) +
            'data: [DONE]\n\n'
          : JSON.stringify({
              ...common,
              object: 'chat.completion',
              choices: [{ index: 0, message, finish_reason: finish }],
              usage,
            });
        const output = Buffer.from(body, 'utf8');
        assert(
          output.length <= contract.maxResponseEntityBytes,
          'Response transport entity exceeds its separate byte ceiling',
        );
        if (call) issued.push(call);
        accepted++;
        if (coverage) coverageAccepted++;
        else nativeAccepted++;
        requests.push({
          purpose: coverage ? 'coverage-precheck' : 'native-dialogue',
          sequence,
          inputBytes: input.length,
          outputTokens,
          totalTokens: usage.total_tokens,
          requestSha256: sha(input),
          responseSha256: sha(output),
          requestBase64: input.toString('base64'),
          responseBase64: output.toString('base64'),
          stream: wire.stream,
        });
        response.writeHead(200, {
          'content-type': wire.stream
            ? 'text/event-stream; charset=utf-8'
            : 'application/json; charset=utf-8',
          'content-length': output.length,
          connection: 'close',
        });
        response.end(output);
      } catch (error) {
        reject(422, error instanceof Error ? error.message : String(error));
      }
    });
  });
  server.requestTimeout = 5000;
  server.headersTimeout = 5000;
  server.keepAliveTimeout = 1000;
  server.on('error', (error) => failures.push(`server-error:${error.message}`));
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const address = server.address();
  assert(address !== null && typeof address !== 'string' && address.address === '127.0.0.1');
  return {
    keyId,
    modelId,
    apiKey,
    marker,
    finalText,
    contract,
    provenance,
    endpoint: `http://127.0.0.1:${address.port}/v1`,
    useActualEpisode(id: string) {
      assert(!episodeId && received === 0 && id);
      episodeId = id;
    },
    snapshot: () => ({
      kind: 'external-owned-loopback-provider-fixture',
      contract,
      provenance,
      episodeId,
      accounting:
        'Exact provider-defined byte tokens; not commercial tokenizer/model/billing evidence',
      received,
      accepted,
      nativeAccepted,
      coverageAccepted,
      active,
      finished,
      failures: [...failures],
      coverageFixture: {
        purpose:
          'external-controlled research-precheck; not craft KB quality/native authority acceptance',
        response: coverageReply,
      },
      requests: [...requests],
      rejections: [...rejections],
    }),
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  };
}

/** Observe real readonly SQLite publication/source rows, not raw bundled Lance tables/vector bytes.
 * Never call a writer/backend, reconstruct a grant, invoke inference/search, or recompute similarity. */
async function readImageProjection(app: ElectronApplication, projectId: string, assetId: string) {
  return app.evaluate(
    async ({ app: main }, input) => {
      const p = process.getBuiltinModule('node:path');
      const req = process
        .getBuiltinModule('node:module')
        .createRequire(p.join(main.getAppPath(), 'package.json'));
      const Database = req('better-sqlite3');
      const registry = p.join(
        process.getBuiltinModule('node:os').homedir(),
        input.workspace,
        'data',
      );
      const db = new Database(p.join(registry, 'projects.db'), {
        readonly: true,
        fileMustExist: true,
      });
      try {
        const rows = db
          .prepare(`SELECT * FROM closure_entry WHERE project_id=? AND source_kind='asset_card'
        AND json_extract(source_proof_json,'$.original.kind')='image-asset'
        AND json_extract(source_proof_json,'$.original.id')=?`)
          .all(input.projectId, input.assetId);
        if (rows.length !== 1)
          throw new Error('Actual imported image has no unique native closure entry');
        const entry = rows[0];
        const projections = db
          .prepare(`SELECT * FROM closure_vector_payload WHERE lane='entry' AND owner_kind='entry'
        AND entry_id=? AND retired=0 AND owner_hash=?`)
          .all(entry.entry_id, entry.content_hash);
        if (!entry.content_hash || projections.length !== 1)
          throw new Error(
            'Image import is FTS-only/pending or lacks a unique published image payload',
          );
        const projection = projections[0];
        const binding = JSON.parse(projection.binding_json);
        const payload = JSON.parse(projection.payload_json);
        // Query the real FTS arm with the union of every ASCII word, a stronger exclusion
        // than the submitted whole phrase. Zero is required for this image, not all sources.
        const terms = [...new Set(input.query.toLowerCase().split(/\s+/))]
          .map((term) => '"' + term + '"')
          .join(' OR ');
        const lexical = db
          .prepare(`SELECT COUNT(*) AS n FROM entry_fts JOIN closure_entry c ON c.rowid=entry_fts.rowid
        WHERE entry_fts MATCH ? AND c.project_id=? AND c.entry_id=?`)
          .get(terms, input.projectId, entry.entry_id);
        return { entry, projection, binding, payload, lexicalMatches: lexical.n };
      } finally {
        db.close();
      }
    },
    { projectId, assetId, workspace: WORKSPACE_DIRECTORY_NAME, query },
  );
}

test('new package: choice/provider/config fixtures with real image import/preview, native read context and dense retrieval', async () => {
  const testInfo = test.info();
  test.setTimeout(300_000);
  const executable = process.env.EMBEDDING_PACKAGE_EXE;
  const executableSha = process.env.EMBEDDING_PACKAGE_SHA256;
  const asarSha = process.env.EMBEDDING_ASAR_SHA256;
  const runRoot = process.env.EMBEDDING_PRIVATE_RUN_ROOT;
  if (
    !executable ||
    !path.isAbsolute(executable) ||
    !/\.exe$/i.test(executable) ||
    !executableSha ||
    !/^[a-f0-9]{64}$/i.test(executableSha) ||
    !asarSha ||
    !/^[a-f0-9]{64}$/i.test(asarSha) ||
    !runRoot ||
    !path.isAbsolute(runRoot)
  )
    throw new Error(
      'Root admission must pin the NEW package EXE + SHA, ASAR SHA and disposable run root. No dist/archived/default-profile fallback.',
    );
  if (/[\\/]package-root0[345][\\/]/i.test(executable))
    throw new Error(
      'Frozen diagnostic packages03/04/05 are not this new-package acceptance target',
    );
  expect(sha(await readFile(executable))).toBe(executableSha.toLowerCase());
  const resources = path.join(path.dirname(executable), 'resources');
  expect(sha(await readFile(path.join(resources, 'app.asar')))).toBe(asarSha.toLowerCase());
  // Root must ship the existing admitted runtime/model/notices as ordinary trees.
  // Never seed userData with weights or install/download to make a missing package pass.
  for (const name of ['runtime', 'model', 'notices']) {
    const info = await lstat(path.join(resources, 'local-embedding', name));
    expect(
      info.isDirectory() && !info.isSymbolicLink(),
      `Ordinary packaged ${name} prerequisite`,
    ).toBe(true);
  }
  for (const file of ARTIFACT_FILES) {
    const info = await lstat(path.join(resources, 'local-embedding/model', file.path));
    expect(info.isFile() && !info.isSymbolicLink() && info.size === file.size, file.path).toBe(
      true,
    );
  }
  expect(sha(await readFile(fixture))).toBe(imageSha);
  await mkdir(runRoot, { recursive: true });
  const run = await mkdtemp(path.join(runRoot, 'image-'));
  const profile = path.join(run, 'profile');
  const chooser = path.join(run, 'chooser', 'TEST-image-01.png');
  await mkdir(path.dirname(chooser));
  await copyFile(fixture, chooser); // Only the tiny, already approved chooser operand is copied.
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot) throw new Error('Windows SystemRoot prerequisite unavailable');
  const env = {
    SystemRoot: systemRoot,
    WINDIR: systemRoot,
    COMSPEC: path.join(systemRoot, 'System32/cmd.exe'),
    PATH: [
      path.dirname(process.execPath),
      path.join(systemRoot, 'System32'),
      path.join(systemRoot, 'System32/WindowsPowerShell/v1.0'),
    ].join(';'),
    HOME: path.join(profile, 'home'),
    USERPROFILE: path.join(profile, 'home'),
    APPDATA: path.join(profile, 'appdata'),
    LOCALAPPDATA: path.join(profile, 'localappdata'),
    TEMP: path.join(profile, 'temp'),
    TMP: path.join(profile, 'temp'),
    XDG_CONFIG_HOME: path.join(profile, 'xdg/config'),
    XDG_CACHE_HOME: path.join(profile, 'xdg/cache'),
    XDG_DATA_HOME: path.join(profile, 'xdg/data'),
    XDG_STATE_HOME: path.join(profile, 'xdg/state'),
    NODE_COMPILE_CACHE: path.join(profile, 'node-cache'),
    npm_config_cache: path.join(profile, 'npm-cache'),
    CLOSURE_PRIVATE_PROFILE: profile,
    CLOSURE_LOG_DIR: path.join(profile, 'logs'),
    CLOSURE_CDP_PORT: '0',
    CLOSURE_BACKGROUND_WINDOW: '1',
    E2E_MODE: '1',
    NODE_ENV: 'production',
    NO_UPDATE_NOTIFIER: '1',
    PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN: 'false',
    PNPM_CONFIG_OFFLINE: 'true',
    npm_config_offline: 'true',
    COREPACK_ENABLE_NETWORK: '0',
  };
  for (const directory of [
    env.HOME,
    env.APPDATA,
    env.LOCALAPPDATA,
    env.TEMP,
    env.XDG_CONFIG_HOME,
    env.XDG_CACHE_HOME,
    env.XDG_DATA_HOME,
    env.XDG_STATE_HOME,
    env.NODE_COMPILE_CACHE,
    env.npm_config_cache,
    env.CLOSURE_LOG_DIR,
  ])
    await mkdir(directory, { recursive: true });
  const peer = await ownedTextProvider(randomUUID());
  let application: ElectronApplication | undefined;
  let bodyFailed = false;
  const rendererErrors: string[] = [];
  try {
    const app = await electron.launch({ executablePath: executable, args: [], env });
    application = app;
    const actual = await app.evaluate(({ app: main }) => ({
      packaged: main.isPackaged,
      executable: process.execPath,
      appPath: main.getAppPath(),
      resources: process.resourcesPath,
      paths: {
        home: main.getPath('home'),
        documents: main.getPath('documents'),
        userData: main.getPath('userData'),
      },
    }));
    expect(actual.packaged).toBe(true);
    expect(path.resolve(actual.executable).toLowerCase()).toBe(
      path.resolve(executable).toLowerCase(),
    );
    expect(path.resolve(actual.appPath).toLowerCase()).toBe(
      path.resolve(resources, 'app.asar').toLowerCase(),
    );
    expect(path.resolve(actual.paths.userData).toLowerCase()).toBe(
      path.resolve(profile, 'userData').toLowerCase(),
    );
    expect(path.resolve(actual.paths.documents).toLowerCase()).toBe(
      path.resolve(profile, 'documents').toLowerCase(),
    );
    expect(path.resolve(actual.paths.home).toLowerCase()).toBe(
      path.resolve(env.HOME).toLowerCase(),
    );
    const page = await app.firstWindow();
    page.on('pageerror', (error) => rendererErrors.push(error.stack ?? error.message));
    await page.waitForLoadState('domcontentloaded');
    const project = await page.evaluate(async (name) => {
      const api = window.closureDesktop;
      const projectDir = await api.createProjectDirectory('', name);
      const registered = await api.ensureProjectRegistration({
        name,
        type: 'novel',
        localFingerprint: projectDir,
        path: projectDir,
      });
      const document = await api.ensureProjectDocument(projectDir, {
        name,
        type: 'novel',
        projectId: registered.projectId,
      });
      if (!document.ok) throw new Error('Actual project initialization failed: ' + document.error);
      return { projectDir, projectId: registered.projectId };
    }, projectName);
    const initialDocument = projectDocumentSchema.parse(
      await page.evaluate(
        (dir) => window.closureDesktop.loadProjectDocument(dir),
        project.projectDir,
      ),
    );
    expect(initialDocument.meta.project_id).toBe(project.projectId);
    const relativeProject = path.relative(actual.paths.documents, project.projectDir);
    expect(
      relativeProject &&
        !path.isAbsolute(relativeProject) &&
        relativeProject !== '..' &&
        !relativeProject.startsWith(`..${path.sep}`),
      'Only this newly registered project beneath the disposable production documents root is writable by the configuration fixture',
    ).toBeTruthy();
    // ADDITIONAL TRUSTED OPERATOR/PROVIDER-CONTRACT CONFIGURATION FIXTURE.
    // Only this generated provider/model in this fresh project, before normal open/watch
    // can create its first host. This is not a renderer settings-registration UX claim.
    const contractDirectory = path.join(project.projectDir, WORKSPACE_DIRECTORY_NAME);
    const contractFile = path.join(contractDirectory, 'model-hard-limits.json');
    const contractBytes = Buffer.from(
      JSON.stringify(
        {
          schemaVersion: 1,
          models: {
            [peer.keyId]: {
              models: {
                [peer.modelId]: {
                  contextWindow: peer.contract.contextWindow,
                  maxOutputTokens: peer.contract.maxOutputTokens,
                  provenance: peer.provenance,
                  version: 1,
                },
              },
            },
          },
        },
        null,
        2,
      ) + '\n',
    );
    await mkdir(contractDirectory, { recursive: true });
    await writeFile(contractFile, contractBytes, { flag: 'wx' });
    expect(await readFile(contractFile)).toEqual(contractBytes);
    await page.evaluate(
      async (provider) => {
        const api = window.closureDesktop;
        const config = await api.loadModelConfig();
        if (config.keys.length !== 0)
          throw new Error('This case requires a genuinely fresh disposable model configuration');
        // Ordinary public model settings only; these defaults do not grant hard limits.
        await api.saveModelConfig({
          ...config,
          keys: [
            {
              id: provider.keyId,
              name: 'Owned loopback text fixture',
              protocol: 'openai-compatible',
              baseUrl: provider.endpoint,
              apiKey: provider.apiKey,
              models: [
                {
                  id: provider.modelId,
                  alias: 'Owned byte-contract text fixture',
                  capability: 'text',
                  enabled: true,
                  defaults: {
                    contextWindow: provider.contextWindow,
                    maxOutputTokens: provider.maxOutputTokens,
                  },
                },
              ],
            },
          ],
          taskModels: {
            ...config.taskModels,
            dialogue: { keyId: provider.keyId, modelId: provider.modelId, thinking: 'off' },
          },
        });
        const saved = await api.loadModelConfig();
        if (
          saved.keys.length !== 1 ||
          saved.keys[0].id !== provider.keyId ||
          saved.keys[0].baseUrl !== provider.endpoint ||
          saved.keys[0].models.length !== 1 ||
          saved.keys[0].models[0].id !== provider.modelId ||
          saved.taskModels?.dialogue?.keyId !== provider.keyId ||
          saved.taskModels.dialogue.modelId !== provider.modelId
        ) {
          throw new Error('Public text-provider configuration did not round-trip');
        }
      },
      {
        keyId: peer.keyId,
        modelId: peer.modelId,
        apiKey: peer.apiKey,
        endpoint: peer.endpoint,
        contextWindow: peer.contract.contextWindow,
        maxOutputTokens: peer.contract.maxOutputTokens,
      },
    );
    await page.reload();
    await page.locator('.projects-card').filter({ hasText: projectName }).click();
    await expect(page.locator('.icon-rail')).toBeVisible(); // Real Projects open/watch, not a store assignment.
    await page
      .getByRole('button', { name: /^(设置|Settings)$/ })
      .first()
      .click();
    await page.getByRole('button', { name: /^(模型|Models)$/ }).click();
    const section = page.locator('.embedding-settings');
    await section.getByRole('button', { name: /^(校验文件|Verify files)$/ }).click();
    await expect
      .poll(
        async () =>
          (await page.evaluate(() => window.closureDesktop.embeddingSettings.read())).artifacts
            .phase,
        { timeout: 30_000 },
      )
      .toBe('downloaded');
    const status = await page.evaluate(() => window.closureDesktop.embeddingSettings.read());
    expect(status.catalog.id).toBe(ARTIFACT_ID);
    expect(status.catalog.supported).toBe(true);
    await section.getByRole('radio', { name: /^(本地|Local)$/ }).click();
    await page.getByRole('button', { name: /^(切换检索后端|Switch retrieval backend)$/ }).click();
    await expect(section.getByRole('radio', { name: /^(本地|Local)$/ })).toBeChecked();
    await section.getByRole('button', { name: /^(加载本地模型|Load local model)$/ }).click();
    await expect
      .poll(
        async () => {
          const value = await page.evaluate(() => window.closureDesktop.embeddingSettings.read());
          return {
            backend: value.activeBackend,
            phase: value.activation.phase,
            admitted: value.vectorAdmission,
          };
        },
        { timeout: 180_000 },
      )
      .toEqual({ backend: 'local', phase: 'active', admitted: true });
    await page.getByRole('button', { name: /^(关闭设置|Close settings)$/ }).click();
    // Actual authored source plan through the mounted product UI. Read identities
    // back from the saved document; never syncField/seed YAML/invent an episode.
    await page
      .locator('.icon-rail')
      .getByRole('button', { name: /^(大纲|Outline)$/ })
      .click();
    await page.locator('#outline-anchor-phases .outline-add-block').click();
    const phasePane = page.locator('[data-phase-detail="pane"]');
    await expect(phasePane).toBeVisible();
    const phaseId = await phasePane.getAttribute('data-phase-pane-id');
    expect(phaseId).toBeTruthy();
    await phasePane.locator('input.outline-phase-title-input').fill('Owned acceptance plan');
    await phasePane.getByRole('tab', { name: /^(集纲|Episodes)$/ }).click();
    await phasePane.locator('.outline-ep-add').click();
    const episodeRow = phasePane.locator('.outline-ep-row');
    await expect(episodeRow).toHaveCount(1);
    const episodeId = await episodeRow.getAttribute('data-episode-id');
    if (!episodeId || !phaseId) throw new Error('Actual authored phase/episode identity missing');
    await expect
      .poll(async () => {
        const document = projectDocumentSchema.parse(
          await page.evaluate(
            (dir) => window.closureDesktop.loadProjectDocument(dir),
            project.projectDir,
          ),
        );
        return {
          phaseId: document?.outline_v2?.phases[0]?.id,
          phaseTitle: document?.outline_v2?.phases[0]?.title,
          episodes: document?.episode_outlines?.map((episode) => ({
            id: episode.id,
            phaseId: episode.phase_ref,
          })),
        };
      })
      .toEqual({
        phaseId,
        phaseTitle: 'Owned acceptance plan',
        episodes: [{ id: episodeId, phaseId }],
      });
    peer.useActualEpisode(episodeId);
    await page
      .locator('.icon-rail')
      .getByRole('button', { name: /^(资产库|Assets)$/ })
      .click();
    expect(
      await page.evaluate((id) => window.closureDesktop.listAssets(id), project.projectId),
    ).toEqual([]);
    // EXTERNAL DIALOG CHOICE FIXTURE, not Windows picker UI automation. Only the
    // one real Assets import call's chosen path is controlled. The production
    // import IPC/filesystem/decoder/index/preview chain receives the actual file.
    const choiceFixture = await app.evaluateHandle(({ dialog }, file) => {
      const original = dialog.showOpenDialog;
      const state = { calls: 0, selected: [] as string[], restored: false };
      dialog.showOpenDialog = (...args: [OpenDialogOptions] | [BaseWindow, OpenDialogOptions]) => {
        dialog.showOpenDialog = original;
        state.restored = true;
        state.calls++;
        const options = args.length === 1 ? args[0] : args[1];
        if (
          JSON.stringify([...(options.properties ?? [])].sort()) !==
            JSON.stringify(['multiSelections', 'openFile']) ||
          options.filters?.length !== 1 ||
          options.filters[0].name !== 'Images' ||
          !options.filters[0].extensions.includes('png')
        ) {
          throw new Error('One-shot fixture received an unexpected dialog; no OS chooser fallback');
        }
        state.selected = [file];
        return Promise.resolve({ canceled: false, filePaths: [file] });
      };
      return {
        state,
        restore() {
          dialog.showOpenDialog = original;
          state.restored = true;
        },
      };
    }, chooser);
    let dialogChoice: { calls: number; selected: string[]; restored: boolean } | undefined;
    try {
      await page
        .locator('.asset-panel-header-actions')
        .getByRole('button', { name: /^(导入|Import)$/ })
        .click();
      await expect
        .poll(
          async () =>
            (await page.evaluate((id) => window.closureDesktop.listAssets(id), project.projectId))
              .length,
          { timeout: 30_000 },
        )
        .toBe(1);
      dialogChoice = await choiceFixture.evaluate((value) => value.state);
      expect(dialogChoice).toEqual({ calls: 1, selected: [chooser], restored: true });
    } finally {
      await choiceFixture.evaluate((value) => value.restore());
      await choiceFixture.dispose();
    }
    const [asset] = await page.evaluate(
      (id) => window.closureDesktop.listAssets(id),
      project.projectId,
    );
    expect(asset.assetName).toBe('TEST-image-01');
    expect(asset.summary ?? '').toBe('');
    expect(sha(await readFile(path.join(project.projectDir, asset.relativePath)))).toBe(imageSha);
    await page.locator('.asset-panel-card').click();
    const detail = page.locator('[data-asset-detail="true"]');
    await expect(detail).toBeVisible();
    await expect
      .poll(() =>
        detail.locator('img.asset-detail-img').evaluate((image: HTMLImageElement) => ({
          complete: image.complete,
          width: image.naturalWidth,
          height: image.naturalHeight,
        })),
      )
      .toEqual({ complete: true, width: 128, height: 96 });
    await expect(detail.locator('[data-asset-field="summary"]')).toHaveValue('');
    await expect(detail.locator('.asset-detail-path')).toHaveText(asset.relativePath);
    await detail.locator('.asset-detail-actions button').first().click();
    // Asset metadata/preview precede async publication; require the derived entry and current vectors.
    await expect
      .poll(
        async () => {
          const { story } = await page.evaluate(
            (id) => window.closureDesktop.getIndexStatus({ projectId: id }),
            project.projectId,
          );
          return {
            projectId: story.projectId,
            projectAssets: story.projectAssets,
            pending: story.pending,
          };
        },
        { timeout: 60_000 },
      )
      .toEqual({ projectId: project.projectId, projectAssets: 1, pending: 0 });
    const before = await readImageProjection(app, project.projectId, asset.assetId);
    expect(before.payload.provenance).toMatchObject({
      modality: 'image',
      imageOriginalSha256: imageSha,
      imageRgbSha256: rgbSha,
      imageWidth: 128,
      imageHeight: 96,
      imageRelativePath: asset.relativePath,
    });
    expect(before.binding.work).toMatchObject({
      namespace: 'project',
      registryId: project.projectId,
    });
    expect(before.lexicalMatches).toBe(0);

    // The deterministic HTTP response is an external model fixture. All native
    // originals/budget holds/tool occurrences/question+answer/bookends remain real.
    if (await page.locator('.workspace-workbench-rail-button').isVisible())
      await page.locator('.workspace-workbench-rail-button').click();
    await page.getByRole('button', { name: /^(新建对话|New conversation)$/ }).click();
    await page
      .locator('.agent-input-textarea')
      .fill(
        `${peer.marker}\n请只读当前作品；先读取工作台状态，再就本次查询向我询问全书作者规划阅读范围。使用刚在大纲界面创建的集纲，收到我的候选答案后给出简短回复。不要修改内容，不调用检索或其他服务。`,
      );
    await page.locator('.agent-input-btn--send').click();
    const authorQuestion = page
      .locator('.agent-question-card')
      .filter({ hasText: '本次查询和写作按哪个阅读范围准备依据？' });
    await expect(authorQuestion).toBeVisible({ timeout: 30_000 });
    await expect(authorQuestion.getByRole('radio')).toHaveCount(1);
    await expect(authorQuestion.locator('.agent-question-candidate-headline')).toHaveText(
      '1. 全书作者规划',
    );
    await authorQuestion.getByRole('radio').check();
    await authorQuestion.locator('.agent-question-card-submit').click();
    await expect
      .poll(
        () => ({
          accepted: peer.snapshot().accepted,
          nativeAccepted: peer.snapshot().nativeAccepted,
          coverageAccepted: peer.snapshot().coverageAccepted,
          finished: peer.snapshot().finished,
          failures: peer.snapshot().failures,
        }),
        { timeout: 30_000 },
      )
      .toEqual({ accepted: 4, nativeAccepted: 3, coverageAccepted: 1, finished: 4, failures: [] });
    await page.getByRole('button', { name: /^(查关联|Search related)$/ }).click();
    const recall = page.locator('.workbench-recall');
    const contexts = recall.getByRole('combobox', {
      name: /^(本次查询的上下文|Context for this query)$/,
    });
    const reply = contexts
      .locator('option[value]:not([value=""])')
      .filter({ hasText: peer.finalText.slice(0, 70) });
    await expect(reply).toHaveCount(1, { timeout: 30_000 }); // Native completion, not merely HTTP finish.
    const entry = await reply.getAttribute('value');
    if (!entry) throw new Error('No actual native reply option');
    await contexts.selectOption(entry);
    await recall
      .getByRole('textbox', { name: /^(想查清什么？|What would you like to find\?)$/ })
      .fill(query);
    await recall.getByRole('button', { name: /^(查询|Search)$/ }).click();
    await expect(recall.getByText(/^(合格查询结果|Qualified query results)$/)).toBeVisible({
      timeout: 30_000,
    });
    await expect(
      recall.locator('.workbench-recall-row-title').filter({ hasText: asset.assetName }),
    ).toBeVisible();
    const after = await readImageProjection(app, project.projectId, asset.assetId);
    expect(after).toEqual(before);
    const { story: afterStory } = await page.evaluate(
      (id) => window.closureDesktop.getIndexStatus({ projectId: id }),
      project.projectId,
    );
    expect(afterStory).toMatchObject({
      projectId: project.projectId,
      projectAssets: 1,
      pending: 0,
    });
    expect(await readFile(contractFile)).toEqual(contractBytes);
    expect(peer.snapshot()).toMatchObject({
      received: 4,
      accepted: 4,
      nativeAccepted: 3,
      coverageAccepted: 1,
      finished: 4,
      failures: [],
      episodeId,
    });
    // Actual UI hit + zero possible image-name/body FTS matches + current native
    // image publication supports normal dense retrieval, not quality or raw vector-byte readback.
    expect(rendererErrors).toEqual([]);
    await testInfo.attach('actual-image-native-workflow', {
      contentType: 'application/json',
      body: Buffer.from(
        JSON.stringify(
          {
            scope:
              'Single actual packaged image import/preview/native dense workflow with readonly SQLite publication and public current-status observations, not quality/GA/six platforms',
            executable,
            executableSha,
            asarSha,
            actual,
            project,
            asset,
            query,
            selectedNativeReplyEntry: entry,
            externalFixtures: {
              dialogChoice,
              providerContract: {
                path: contractFile,
                sha256: sha(contractBytes),
                provenance: peer.provenance,
              },
              textProvider: peer.snapshot(),
              authoredPlan: { phaseId, episodeId },
              limitation:
                'Choice fixture, external deterministic text responses and trusted operator/provider-contract setup; coverage is one external controlled precheck response, not craft KB quality acceptance; no Windows picker automation or public hard-limit settings UX/commercial-provider availability claim',
            },
            unverified:
              'Raw Lance table/schema/vector bytes and float32 digest are not directly observed in this App case; prior module/native physical evidence is retained separately.',
            before,
            after,
            afterIndexStatus: afterStory,
            preview: { width: 128, height: 96 },
            rendererErrors,
          },
          null,
          2,
        ),
      ),
    });
  } catch (error) {
    bodyFailed = true;
    await testInfo.attach('primary-body-error', {
      contentType: 'application/json',
      body: Buffer.from(
        JSON.stringify(
          error instanceof Error
            ? { name: error.name, message: error.message, stack: error.stack }
            : { thrown: String(error) },
          null,
          2,
        ),
      ),
    });
    throw error;
  } finally {
    // Retain the disposable run and original failures. Root's existing owned Job
    // must independently require natural exit0, empty members and no forced cleanup.
    try {
      if (application) await application.close();
    } finally {
      await peer.close();
      await testInfo.attach('owned-text-provider-boundary', {
        contentType: 'application/json',
        body: Buffer.from(JSON.stringify(peer.snapshot(), null, 2)),
      });
      // Soft only after an already-failed body: record cleanup failures without replacing its primary error.
      const finalExpect = bodyFailed ? expect.soft : expect;
      finalExpect(peer.snapshot().active).toBe(0);
      finalExpect(peer.snapshot().failures).toEqual([]);
      finalExpect(sha(await readFile(fixture))).toBe(imageSha);
    }
  }
});
