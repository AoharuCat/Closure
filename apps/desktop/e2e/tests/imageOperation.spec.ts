import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page,
} from '@playwright/test';
import type { ClosureDesktopApi } from '../../../../packages/shared-contracts/src/ipc';
import type {
  StudioMediaAsset,
  StudioMediaUse,
  StudioWireResult,
} from '../../../../packages/shared-contracts/src/contracts/image-studio';
import { projectDocumentSchema } from '../../../../packages/shared-contracts/src/contracts/project';
import type { CommandOutput, CommandSession } from '@closure/novelai-core/commands';
import type { WorkVersion } from '@closure/novelai-core/generation';
import { rmBestEffort } from '../../client/shell/test/rmBestEffort';

declare global {
  interface Window {
    closureDesktop: ClosureDesktopApi;
  }
}

const projectName = 'Image operation acceptance';
const model = { keyId: 'image-app-loopback', modelId: 'gpt-image-app-fixture' };
const fixtureKey = 'task12-loopback-fixture';
const prompt =
  'A traveller in a blue coat stands beside a lantern. Cover artwork without lettering.';
// The existing imageOperationIpc.test.ts PNG operand. The real packaged decoder,
// managed import and renderer must accept these bytes; no image decoder is replaced.
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
  'base64',
);
const labels = {
  imagePage: /^(Image Gen|生图)$/,
  target: /^(Image connection and model|图片连接与模型)$/,
  method: /^(Generation method|生成方式)$/,
  prepare: /^(Check source and configuration|检查来源与配置)$/,
  versions: /^(Saved work version|已保存的工作版本)$/,
  readVersions: /^(Read saved versions|读取已保存版本)$/,
  purpose: /^(Image purpose|图片用途)$/,
  samples: /^(Images per request|每次请求张数)$/,
  totalLimit: /^(Total image limit|图片总数上限)$/,
  generate: /^(Generate candidates|生成候选)$/,
  refresh: /^(Refresh saved results|刷新已保存结果)$/,
  select: /^(Use as refinement master|作为精修母版)$/,
  selected: /^(Selected master|已选母版)$/,
  cover: /^(Use as project cover|用作项目封面)$/,
  used: /^(Selected cover|已选为封面)$/,
  received: /^(Images received|已收到图片)$/,
  saved: /^(Saved candidate|已保存候选)$/,
  history: /^(Saved image operations|已保存的图像操作)$/,
  restore: /^(Restore saved operation|恢复已保存的操作)$/,
};

async function openProject(page: Page) {
  await page.waitForLoadState('domcontentloaded');
  await expect
    .poll(() => page.evaluate(() => typeof window.closureDesktop?.ensureProjectDocument))
    .toBe('function');
  // Normal ProjectsPage opening establishes renderer hydration and the actual
  // registered sender/project watch lifetime. No app store or context is injected.
  await page.locator('.projects-card').filter({ hasText: projectName }).click();
  await expect(page.locator('.icon-rail')).toBeVisible();
}
async function imagePanel(page: Page) {
  await page.locator('.icon-rail').getByRole('button', { name: labels.imagePage }).click();
  const panel = page.locator('[data-studio-operation="true"]');
  await expect(panel).toBeVisible();
  // These selectors require the actually adopted native discovery5 + UI6 cut.
  // There is deliberately no fallback for the earlier history-less first cut.
  await expect(panel.getByRole('combobox', { name: labels.history })).toBeVisible();
  return panel;
}
async function studioState(projectDir: string): Promise<{
  versions: WorkVersion[];
  media: StudioMediaAsset[];
  uses: StudioMediaUse[];
}> {
  // Read-only observation of actual production output; never a fixture input.
  return JSON.parse(await readFile(path.join(projectDir, 'assets/studio/workbench.json'), 'utf8'));
}

test('Task12 new package: manual saved work, real loopback image receipt, explicit master/cover and cold restore without resend', async () => {
  test.setTimeout(180_000);
  const executable = process.env.IMAGE_PACKAGE_EXE;
  const packageSha = process.env.IMAGE_PACKAGE_SHA256;
  const runRoot = process.env.IMAGE_PRIVATE_RUN_ROOT;
  if (
    !executable ||
    !path.isAbsolute(executable) ||
    !/\.exe$/i.test(executable) ||
    !packageSha ||
    !/^[a-f0-9]{64}$/i.test(packageSha) ||
    !runRoot ||
    !path.isAbsolute(runRoot)
  ) {
    throw new Error(
      'Root must supply a NEW admitted IMAGE_PACKAGE_EXE, its IMAGE_PACKAGE_SHA256 and disposable IMAGE_PRIVATE_RUN_ROOT. No archived/dist EXE or default-profile fallback.',
    );
  }
  expect(
    createHash('sha256')
      .update(await readFile(executable))
      .digest('hex'),
  ).toBe(packageSha.toLowerCase());
  await mkdir(runRoot, { recursive: true });
  const run = await mkdtemp(path.join(runRoot, 'image-operation-'));
  const profile = path.join(run, 'profile');
  const systemRoot = process.env.SystemRoot,
    windir = process.env.WINDIR,
    comspec = process.env.COMSPEC;
  if (!systemRoot || !windir || !comspec) throw new Error('Windows launch environment unavailable');
  const privateEnv = {
    HOME: path.join(profile, 'home'),
    USERPROFILE: path.join(profile, 'home'),
    CODEX_HOME: path.join(profile, 'codex-home'),
    APPDATA: path.join(profile, 'appdata'),
    LOCALAPPDATA: path.join(profile, 'localappdata'),
    TEMP: path.join(profile, 'temp'),
    TMP: path.join(profile, 'temp'),
    XDG_CONFIG_HOME: path.join(profile, 'xdg/config'),
    XDG_CACHE_HOME: path.join(profile, 'xdg/cache'),
    XDG_DATA_HOME: path.join(profile, 'xdg/data'),
    XDG_STATE_HOME: path.join(profile, 'xdg/state'),
    npm_config_cache: path.join(profile, 'npm-cache'),
    NPM_CONFIG_CACHE: path.join(profile, 'npm-cache'),
    NODE_COMPILE_CACHE: path.join(profile, 'node-compile'),
    VITE_CACHE_DIR: path.join(profile, 'vite-cache'),
  };
  await Promise.all(
    [...new Set(Object.values(privateEnv)), path.join(profile, 'logs')].map((dir) =>
      mkdir(dir, { recursive: true }),
    ),
  );
  const env = {
    SystemRoot: systemRoot,
    WINDIR: windir,
    COMSPEC: comspec,
    PATH: [path.dirname(process.execPath), path.join(systemRoot, 'System32'), systemRoot].join(';'),
    ...privateEnv,
    CLOSURE_PRIVATE_PROFILE: profile,
    CLOSURE_LOG_DIR: path.join(profile, 'logs'),
    CLOSURE_CDP_PORT: '0',
    CLOSURE_BACKGROUND_WINDOW: '1',
    E2E_MODE: '1',
    PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN: 'false',
    PNPM_CONFIG_OFFLINE: 'true',
    npm_config_offline: 'true',
    COREPACK_ENABLE_NETWORK: '0',
  };

  // Only the external image provider boundary is controlled. The server lives
  // inside Root's owned test process, binds one ephemeral IPv4 loopback port,
  // and never redirects, proxies, fetches, discovers models or contacts accounts.
  const requests: {
    method: string | undefined;
    url: string | undefined;
    body: unknown;
    authorization: string | undefined;
  }[] = [];
  const serverErrors: string[] = [];
  const server = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of request) {
        const buffer = Buffer.from(chunk);
        bytes += buffer.length;
        if (bytes > 64 * 1024) throw new Error('Unexpected loopback request size');
        chunks.push(buffer);
      }
      const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      requests.push({
        method: request.method,
        url: request.url,
        body,
        authorization: request.headers.authorization,
      });
      if (
        request.method !== 'POST' ||
        request.url !== '/v1/images/generations' ||
        requests.length !== 1
      ) {
        throw new Error('Unexpected or duplicate image transport request');
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ data: [{ b64_json: png.toString('base64') }] }));
    } catch (error) {
      serverErrors.push(error instanceof Error ? error.message : String(error));
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: 'controlled-image-fixture-request-refused' }));
    }
  });
  let app: ElectronApplication | undefined;
  let complete = false;
  const rendererErrors: string[] = [];
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address();
    if (!address || typeof address === 'string')
      throw new Error('Owned loopback endpoint unavailable');
    const baseUrl = `http://127.0.0.1:${address.port}/v1`;
    const launch = async () => {
      // Recheck the same admitted new executable before each cold launch.
      expect(
        createHash('sha256')
          .update(await readFile(executable))
          .digest('hex'),
      ).toBe(packageSha.toLowerCase());
      const launched = await electron.launch({ executablePath: executable, args: [], env });
      app = launched;
      const actual = await launched.evaluate(({ app: main }) => ({
        documents: main.getPath('documents'),
        userData: main.getPath('userData'),
        packaged: main.isPackaged,
      }));
      expect(actual.packaged).toBe(true);
      expect(path.resolve(actual.documents).toLowerCase()).toBe(
        path.resolve(profile, 'documents').toLowerCase(),
      );
      expect(path.resolve(actual.userData).toLowerCase()).toBe(
        path.resolve(profile, 'userData').toLowerCase(),
      );
      const page = await launched.firstWindow();
      page.on('pageerror', (error) => rendererErrors.push(error.stack ?? error.message));
      await page.waitForLoadState('domcontentloaded');
      await expect
        .poll(() => page.evaluate(() => typeof window.closureDesktop?.imageStudio?.request))
        .toBe('function');
      return page;
    };
    let page = await launch();
    const project = await page.evaluate(async (name) => {
      const api = window.closureDesktop;
      const projectDir = await api.createProjectDirectory('', name);
      // Root05e ordering: register BEFORE document initialization, same real ID.
      const registered = await api.ensureProjectRegistration({
        name,
        type: 'novel',
        localFingerprint: projectDir,
        path: projectDir,
      });
      const created = await api.ensureProjectDocument(projectDir, {
        name,
        type: 'novel',
        projectId: registered.projectId,
      });
      if (!created.ok) throw new Error('Actual project initialization failed: ' + created.error);
      return { projectDir, projectId: registered.projectId };
    }, projectName);
    expect(path.resolve(project.projectDir).toLowerCase()).toBe(
      path.resolve(profile, 'documents', 'Closure', projectName).toLowerCase(),
    );
    const document = projectDocumentSchema.parse(
      await page.evaluate(
        (dir) => window.closureDesktop.loadProjectDocument(dir),
        project.projectDir,
      ),
    );
    expect(document?.meta).toMatchObject({ project_id: project.projectId });
    await page.reload();
    await openProject(page);

    // Authored setup through the real public config + Studio command IPC only.
    // No native original/action/attempt, receipt, context, handle, accepted source,
    // runtime record, media output or UI store is inserted/replaced by this test.
    const saved = await page.evaluate(
      async (input) => {
        const api = window.closureDesktop;
        await api.saveModelConfig({
          keys: [
            {
              id: input.model.keyId,
              name: 'Controlled loopback images',
              protocol: 'openai-compatible',
              baseUrl: input.baseUrl,
              apiKey: input.fixtureKey,
              timeoutSeconds: 20,
              models: [
                {
                  id: input.model.modelId,
                  alias: 'Image acceptance fixture',
                  capability: 'image',
                  enabled: true,
                },
              ],
            },
          ],
        });
        const opened = await api.imageStudio.request({
          action: 'open',
          projectDir: input.projectDir,
          documentId: crypto.randomUUID(),
        });
        if (!opened.ok) throw new Error(opened.error.message);
        const binding = opened.view.binding;
        const call = async (
          name: string,
          command: unknown,
        ): Promise<Extract<StudioWireResult, { ok: true }>> => {
          const result = await api.imageStudio.request({
            action: 'command',
            projectDir: input.projectDir,
            binding,
            name,
            input: command,
          });
          if (!result.ok) throw new Error(result.error.message);
          return result;
        };
        try {
          const created = await call('workbench.new', { name: 'Manual image acceptance recipe' });
          const base = created.view.workbench as CommandSession;
          const next = structuredClone(base);
          const tab = next.tabs.find((item) => item.id === next.activeTabId);
          if (!tab?.project?.prompt_structure)
            throw new Error('Actual upstream prompt document unavailable');
          tab.project.prompt_structure.base_prompt_raw = input.prompt;
          await call('workbench.commit', { base, next });
          await call('work.save', { tabId: next.activeTabId });
          const listed = (await call('version.list', { tabId: next.activeTabId }))
            .data as CommandOutput<'version.list'>;
          if (listed.versions.length !== 1)
            throw new Error('Expected one actual manually saved WorkVersion');
          const version = listed.versions[0];
          if (version.source !== 'user' || version.project.metadata.prompt_raw !== input.prompt)
            throw new Error('Actual saved manual recipe differs');
          return { versionId: version.id, workId: version.workId, branchId: version.branchId };
        } finally {
          await api.imageStudio.request({ action: 'close', projectDir: input.projectDir, binding });
        }
      },
      { projectDir: project.projectDir, baseUrl, model, prompt, fixtureKey },
    );
    // Normal reload rehydrates the saved config and Studio document through Main.
    // App restores the project; WorkspaceProjectScope awaits its real watch before navigation mounts.
    await page.reload();
    await expect(page.locator('.icon-rail')).toBeVisible();
    let panel = await imagePanel(page);
    await panel.getByRole('combobox', { name: labels.method }).selectOption('saved');
    await panel.getByRole('button', { name: labels.readVersions }).click();
    await panel.getByRole('combobox', { name: labels.versions }).selectOption(saved.versionId);
    await panel.getByRole('combobox', { name: labels.target }).selectOption(JSON.stringify(model));
    await panel.getByRole('button', { name: labels.prepare }).click();
    await panel.getByRole('combobox', { name: labels.purpose }).selectOption('cover');
    await panel.getByRole('combobox', { name: labels.samples }).selectOption('1');
    // Literal Anscombe intent02 control, required in the final matched release.
    // Author one total image through UI; never inject maxImages into native DTOs.
    const totalLimit = panel.getByRole('spinbutton', { name: labels.totalLimit });
    await totalLimit.fill('1');
    await expect(totalLimit).toHaveValue('1');
    const generate = panel.getByRole('button', { name: labels.generate });
    await expect(generate).toBeEnabled();
    expect(requests).toHaveLength(0);
    await generate.click();
    const candidate = panel.locator('figure[data-candidate-id]');
    await expect(candidate).toHaveCount(1);
    await expect(candidate.getByText(labels.saved)).toBeVisible();
    await expect(panel.getByText(labels.received)).toHaveCount(1);
    await expect(
      panel.getByText(/^(Accepted image limit 1 · remaining 0|已接受上限 1 · 剩余 0)$/),
    ).toBeVisible();
    await expect
      .poll(() =>
        candidate.locator('img').evaluate((image: HTMLImageElement) => ({
          complete: image.complete,
          width: image.naturalWidth,
          height: image.naturalHeight,
        })),
      )
      .toEqual({ complete: true, width: 1, height: 1 });
    expect(requests).toEqual([
      {
        method: 'POST',
        url: '/v1/images/generations',
        authorization: `Bearer ${fixtureKey}`,
        body: { model: model.modelId, prompt, n: 1, response_format: 'b64_json' },
      },
    ]);
    expect(serverErrors).toEqual([]);
    const candidateId = await candidate.getAttribute('data-candidate-id');
    if (!candidateId) throw new Error('Actual native candidate identity unavailable');
    await candidate.getByRole('button', { name: labels.select }).click();
    await expect(candidate.getByRole('button', { name: labels.selected })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    const beforeCover = await studioState(project.projectDir);
    expect(beforeCover.uses).toHaveLength(0); // selection did not adopt a usage
    await candidate.getByRole('button', { name: labels.cover }).click();
    await expect(candidate.getByRole('button', { name: labels.used })).toBeVisible();
    // The existing local reconciliation completes notification before the cold baseline.
    await panel.getByRole('button', { name: labels.refresh }).click();
    await expect
      .poll(async () => (await studioState(project.projectDir)).media.map((asset) => asset.stage))
      .toEqual(['notified']);
    const persisted = await studioState(project.projectDir);
    expect(persisted.media).toHaveLength(1);
    const media = persisted.media[0];
    expect(media).toMatchObject({
      width: 1,
      height: 1,
      mimeType: 'image/png',
      sha256: createHash('sha256').update(png).digest('hex'),
      error: null,
    });
    expect(persisted.uses).toEqual([
      expect.objectContaining({
        assetId: media.assetId,
        target: { kind: 'project-cover', subjectId: document!.meta.id, slot: 'cover' },
      }),
    ]);
    expect(await readFile(path.join(project.projectDir, media.relativePath))).toEqual(png);
    expect(
      (
        await page.evaluate(
          (dir) => window.closureDesktop.loadProjectDocument(dir),
          project.projectDir,
        )
      )?.meta,
    ).toMatchObject({ cover_image: media.relativePath });
    const history = panel.getByRole('combobox', { name: labels.history });
    await expect(history.locator('option')).toHaveCount(2);
    const originalHandle = await history.locator('option').nth(1).getAttribute('value');
    if (!originalHandle)
      throw new Error('Actual native history did not supply its original locator');

    await app!.close();
    app = undefined;
    page = await launch();
    await expect(page.locator('.icon-rail')).toBeVisible();
    panel = await imagePanel(page);
    const coldHistory = panel.getByRole('combobox', { name: labels.history });
    await expect(coldHistory.locator('option')).toHaveCount(2);
    await coldHistory.selectOption(originalHandle); // a Main-supplied locator, never invented
    expect(requests).toHaveLength(1); // ordinary cold history read did not dispatch
    await panel.getByRole('button', { name: labels.restore }).click();
    await panel.getByRole('button', { name: labels.refresh }).click();
    const restored = panel.locator('figure[data-candidate-id]');
    await expect(restored).toHaveCount(1);
    await expect(restored).toHaveAttribute('data-candidate-id', candidateId);
    await expect(restored.getByRole('button', { name: labels.selected })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    await expect(restored.getByRole('button', { name: labels.used })).toBeVisible();
    await expect(panel.getByText(labels.received)).toHaveCount(1);
    await expect(
      panel.getByText(/^(Accepted image limit 1 · remaining 0|已接受上限 1 · 剩余 0)$/),
    ).toBeVisible();
    const cold = await studioState(project.projectDir);
    expect(cold.media).toEqual(persisted.media);
    expect(cold.uses).toEqual(persisted.uses);
    expect(cold.versions.find((version) => version.id === saved.versionId)).toMatchObject({
      workId: saved.workId,
      branchId: saved.branchId,
      source: 'user',
      project: { metadata: { prompt_raw: prompt } },
    });
    expect(await readFile(path.join(project.projectDir, media.relativePath))).toEqual(png);
    expect(
      (
        await page.evaluate(
          (dir) => window.closureDesktop.loadProjectDocument(dir),
          project.projectDir,
        )
      )?.meta,
    ).toMatchObject({ project_id: project.projectId, cover_image: media.relativePath });
    expect(requests).toHaveLength(1);
    expect(serverErrors).toEqual([]);
    expect(rendererErrors).toEqual([]);
    test.info().annotations.push({
      type: 'boundary',
      description:
        'Only the external HTTP image endpoint is controlled. Real new packaged Electron UI/preload/config/compiler/native attempt/receipt/import/select/cover CAS/cold history+exact restore are exercised. No paid provider, account entitlement, native CLI, text planning or visual review acceptance is claimed.',
    });
    complete = true;
  } finally {
    try {
      if (app) await app.close();
    } finally {
      if (server.listening)
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
      if (complete) {
        const relative = path.relative(await realpath(runRoot), await realpath(run));
        expect(
          !relative || relative.startsWith('..') || path.isAbsolute(relative),
          'Cleanup stays inside the declared disposable root',
        ).toBe(false);
        rmBestEffort(run);
      }
    }
  }
});
