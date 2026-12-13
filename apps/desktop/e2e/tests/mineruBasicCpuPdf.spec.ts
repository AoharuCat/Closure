import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { _electron as electron, expect, test } from '@playwright/test';
import type {
  DocumentParseState,
  DocumentParseTarget,
  ClosureDesktopApi,
} from '@closure/shared-contracts';

declare global {
  interface Window {
    closureDesktop: ClosureDesktopApi;
  }
}

// Existing owned scanned.pdf, from the provisioner's frozen EXPECTED.json.
// Root supplies its path; no research directory is embedded in this test.
const scanned = {
  bytes: 20_787,
  sha256: '5fa98bd621ad1b9998b64915d7f8f624eefe4f5cc693f8671fac1a8e334e7fd2',
  text: 'SCANNED BASIC CPU 7531',
};
const projectName = 'MinerU Basic CPU PDF acceptance';

test('new production package: first UI Start on a local Basic PDF and saved result', async () => {
  // Root-authorized cold-launch budget, for its future finite360s owning Job.
  // Capability admission, UI work, parsing and shutdown share this clock.
  // The independent production worker startup default remains60s.
  test.setTimeout(660_000);
  const executable = process.env.MINERU_PACKAGE_EXE;
  const packageSha = process.env.MINERU_PACKAGE_SHA256;
  const profile = process.env.MINERU_PRIVATE_PROFILE;
  const fixture = process.env.MINERU_SCANNED_PDF;
  if (
    !executable ||
    !path.isAbsolute(executable) ||
    !/\.exe$/i.test(executable) ||
    !packageSha ||
    !/^[a-f0-9]{64}$/i.test(packageSha) ||
    !profile ||
    !path.isAbsolute(profile) ||
    !fixture ||
    !path.isAbsolute(fixture) ||
    !/\.pdf$/i.test(fixture)
  ) {
    throw new Error(
      'Root must supply a NEW MINERU_PACKAGE_EXE and exact MINERU_PACKAGE_SHA256, an empty disposable production MINERU_PRIVATE_PROFILE, and the pinned owned MINERU_SCANNED_PDF. No old build, default profile, skip or fallback.',
    );
  }
  expect(
    createHash('sha256')
      .update(await readFile(executable))
      .digest('hex'),
  ).toBe(packageSha.toLowerCase());
  const profileStat = await lstat(profile),
    fixtureStat = await lstat(fixture);
  expect(profileStat.isDirectory() && !profileStat.isSymbolicLink()).toBe(true);
  expect(await readdir(profile), 'Root must supply an unused disposable profile').toEqual([]);
  expect(fixtureStat.isFile() && !fixtureStat.isSymbolicLink()).toBe(true);
  expect(fixtureStat.size).toBe(scanned.bytes);
  expect(
    createHash('sha256')
      .update(await readFile(fixture))
      .digest('hex'),
  ).toBe(scanned.sha256);
  expect(path.resolve(await realpath(fixture)).toLowerCase()).toBe(
    path.resolve(fixture).toLowerCase(),
  );

  const systemRoot = process.env.SystemRoot,
    windir = process.env.WINDIR,
    comspec = process.env.COMSPEC;
  if (!systemRoot || !windir || !comspec) throw new Error('Windows launch environment unavailable');
  // Reuse the production privateProfile bootstrap and packaged-test launch shape.
  // No E2E_MODE, test bridge, injected preload or parser/provider replacement.
  const privateEnv = {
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
  const app = await electron.launch({
    executablePath: executable,
    args: [],
    env: {
      SystemRoot: systemRoot,
      WINDIR: windir,
      COMSPEC: comspec,
      PATH: [path.dirname(process.execPath), path.join(systemRoot, 'System32'), systemRoot].join(
        ';',
      ),
      ...privateEnv,
      CLOSURE_PRIVATE_PROFILE: profile,
      CLOSURE_LOG_DIR: path.join(profile, 'logs'),
      CLOSURE_CDP_PORT: '0',
      CLOSURE_BACKGROUND_WINDOW: '1',
      PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN: 'false',
      PNPM_CONFIG_OFFLINE: 'true',
      npm_config_offline: 'true',
      COREPACK_ENABLE_NETWORK: '0',
    },
  });
  let lastParseState: DocumentParseState | undefined;
  let lastUiError: string | null = null;
  try {
    const actual = await app.evaluate(({ app: main }) => ({
      packaged: main.isPackaged,
      documents: main.getPath('documents'),
      userData: main.getPath('userData'),
    }));
    expect(actual.packaged).toBe(true);
    expect(path.resolve(actual.documents).toLowerCase()).toBe(
      path.resolve(profile, 'documents').toLowerCase(),
    );
    expect(path.resolve(actual.userData).toLowerCase()).toBe(
      path.resolve(profile, 'userData').toLowerCase(),
    );
    const page = await app.firstWindow();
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
      const created = await api.ensureProjectDocument(projectDir, {
        name,
        type: 'novel',
        projectId: registered.projectId,
      });
      if (!created.ok) throw new Error('Public project creation refused: ' + created.error);
      const current = (await api.listRegisteredProjects()).find(
        (row) => row.projectId === registered.projectId && row.path === projectDir,
      );
      if (!current)
        throw new Error('The created document lacks its actual matching project registration');
      return { projectDir, projectId: registered.projectId };
    }, projectName);
    expect(path.resolve(project.projectDir).toLowerCase()).toBe(
      path.resolve(profile, 'documents', 'Closure', projectName).toLowerCase(),
    );
    await page.reload();
    await page.locator('.projects-card').filter({ hasText: projectName }).click();
    // Full index completion requires an explicitly active embedding backend.
    // Use the existing packaged-model UI flow; no writer or proof is injected.
    await page
      .getByRole('button', { name: /^(设置|Settings)$/ })
      .first()
      .click();
    await page.getByRole('button', { name: /^(模型|Models)$/ }).click();
    const embedding = page.locator('.embedding-settings');
    await embedding.getByRole('button', { name: /^(校验文件|Verify files)$/ }).click();
    await expect
      .poll(
        async () =>
          (await page.evaluate(() => window.closureDesktop.embeddingSettings.read())).artifacts
            .phase,
        { timeout: 30_000 },
      )
      .toBe('downloaded');
    const embeddingFiles = await page.evaluate(() =>
      window.closureDesktop.embeddingSettings.read(),
    );
    expect(embeddingFiles.catalog.supported).toBe(true);
    await embedding.getByRole('radio', { name: /^(本地|Local)$/ }).click();
    await page.getByRole('button', { name: /^(切换检索后端|Switch retrieval backend)$/ }).click();
    await expect(embedding.getByRole('radio', { name: /^(本地|Local)$/ })).toBeChecked();
    await embedding.getByRole('button', { name: /^(加载本地模型|Load local model)$/ }).click();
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

    await page
      .locator('.icon-rail')
      .getByRole('button', { name: /^(Materials|材料)$/ })
      .click();
    await page.evaluate((dir) => window.closureDesktop.watchProject(dir), project.projectDir);
    const materials = page.locator('.materials-page');
    await materials.getByRole('tab', { name: /^(This project|本项目)$/ }).click();
    await expect(materials).toHaveAttribute('data-materials-scope', 'project');

    await materials.getByRole('button', { name: /^(Parsing settings|解析设置)$/ }).click();
    const settings = page.locator('.research-settings-page');
    await settings.getByRole('radio', { name: /^(Local MinerU|本地 MinerU)$/ }).check();
    await settings.getByRole('combobox', { name: /^(Local tier|本地档位)$/ }).selectOption('basic');
    await settings
      .getByRole('combobox', { name: /^(Local text recognition|本地文字识别)$/ })
      .selectOption('ocr');
    await settings.getByRole('button', { name: /^(Save|保存)$/ }).click();
    await expect
      .poll(
        async () => {
          const saved = (await page.evaluate(() => window.closureDesktop.loadResearchConfig()))
            .docParserV2;
          return (
            saved && {
              mode: saved.mode,
              tier: saved.local.tier,
              ocrMode: saved.local.ocrMode,
              readiness: saved.readiness,
              onlineApiKeySet: saved.onlineApiKeySet,
            }
          );
        },
        { timeout: 300_000 },
      )
      .toEqual({
        mode: 'local',
        tier: 'basic',
        ocrMode: 'ocr',
        readiness: 'local-runtime-not-ready',
        onlineApiKeySet: false,
      });
    await page.locator('.settings-dialog-close').click();

    const choosing = page.waitForEvent('filechooser');
    await materials.locator('.materials-browsebtn').click();
    await (await choosing).setFiles(fixture);
    const item = materials.locator('.materials-list > [role="listitem"]');
    await expect(item).toHaveCount(1);
    const row = item.locator('.materials-row[data-material-id]');
    const materialId = await row.getAttribute('data-material-id');
    if (!materialId) throw new Error('The normal import did not produce a real material row');
    const target: DocumentParseTarget = {
      scope: 'project',
      projectPath: project.projectDir,
      materialId,
    };
    await row.getByRole('button', { name: /^(Provenance|出处信息)$/ }).click();
    const panel = item.locator('.materials-parser');
    await expect(panel).toBeVisible();

    // Settings readback is only persisted configuration. This separate, inert
    // public read projects the actual installed/calibrated local capability.
    // It neither opens a native owner nor starts/prewarms a worker, and all its
    // waiting counts against the same cold-launch300s outer clock.
    await expect
      .poll(
        async () => {
          const observed = await page.evaluate(
            (selected) => window.closureDesktop.getDocumentParseState(selected),
            target,
          );
          lastParseState = observed;
          return observed.configuration?.readiness;
        },
        {
          timeout: 300_000,
          message:
            'Actual local capability admission within the cold-launch budget; this is not worker readiness',
        },
      )
      .toBe('ready');

    // Project the actual capability into the mounted panel through its inert
    // Refresh control. Only the following normal Start click admits the action.
    await panel.getByRole('button', { name: /^(Check parsing progress|查询解析进度)$/ }).click();
    const start = panel.getByRole('button', { name: /^(Start local parsing|开始本地解析)$/ });
    await expect(start).toBeEnabled();
    const before = await page.evaluate(
      (selected) => window.closureDesktop.getDocumentParseState(selected),
      target,
    );
    lastParseState = before;
    expect(before.jobs).toHaveLength(0);
    expect(before.unavailableReason).toBe('mineru-native-owner-unavailable');
    expect(before.configuration).toMatchObject({ mode: 'local', readiness: 'ready' });
    const registrationBefore = await page.evaluate(async (id) => {
      const detail = await window.closureDesktop.getMaterial({ materialId: id });
      if (!detail) throw new Error('Public material snapshot unavailable before Start');
      return detail.material;
    }, materialId);
    await test.step('Click normal Start once (real native admission, no API fallback or retry)', async () => {
      await start.click();
    });
    const terminalStatuses = new Set<DocumentParseState['jobs'][number]['status']>([
      'completed',
      'failed',
      'partial',
      'unknown',
      'stopped',
      'stale',
    ]);
    await expect
      .poll(
        async () => {
          const [observed, visibleErrors] = await Promise.all([
            page.evaluate(
              (selected) => window.closureDesktop.getDocumentParseState(selected),
              target,
            ),
            panel.locator('.closure-panel-error:visible').allTextContents(),
          ]);
          lastParseState = observed;
          lastUiError = visibleErrors.length > 0 ? visibleErrors.join('\n') : null;
          const status = observed.jobs[0]?.status;
          return lastUiError !== null || (status !== undefined && terminalStatuses.has(status));
        },
        { timeout: 300_000, message: 'Actual UI Start must reach a visible error or terminal job' },
      )
      .toBe(true);
    const registrationTerminal = await page.evaluate(async (id) => {
      const detail = await window.closureDesktop.getMaterial({ materialId: id });
      if (!detail) throw new Error('Public material snapshot unavailable after parsing');
      return detail.material;
    }, materialId);
    const beforeFields = new Map(Object.entries(registrationBefore));
    const terminalFields = new Map(Object.entries(registrationTerminal));
    const changedFields = [...new Set([...beforeFields.keys(), ...terminalFields.keys()])]
      .filter(
        (key) => JSON.stringify(beforeFields.get(key)) !== JSON.stringify(terminalFields.get(key)),
      )
      .map((key) => {
        const previous = JSON.stringify(beforeFields.get(key));
        const current = JSON.stringify(terminalFields.get(key));
        return {
          key,
          beforeHash:
            previous === undefined ? null : createHash('sha256').update(previous).digest('hex'),
          terminalHash:
            current === undefined ? null : createHash('sha256').update(current).digest('hex'),
        };
      });
    test.info().annotations.push({
      type: 'mineru-registration-boundary',
      description: JSON.stringify({
        materialId,
        jobId: lastParseState?.jobs[0]?.jobId,
        status: lastParseState?.jobs[0]?.status,
        configRevision: lastParseState?.jobs[0]?.configRevision,
        beforeHash: createHash('sha256').update(JSON.stringify(registrationBefore)).digest('hex'),
        terminalHash: createHash('sha256')
          .update(JSON.stringify(registrationTerminal))
          .digest('hex'),
        beforeKeys: Object.keys(registrationBefore),
        terminalKeys: Object.keys(registrationTerminal),
        changedFields,
      }),
    });
    expect(lastUiError, JSON.stringify({ lastParseState, lastUiError })).toBeNull();
    expect(lastParseState?.jobs[0], JSON.stringify(lastParseState)).toMatchObject({
      status: 'completed',
    });
    const result = await page.evaluate(
      (selected) => window.closureDesktop.getDocumentParseState(selected),
      target,
    );
    lastParseState = result;
    expect(result.unavailableReason).toBeUndefined();
    expect(result.jobs).toHaveLength(1);
    const job = result.jobs[0]!;
    expect(job, job.reason).toMatchObject({
      materialId,
      mode: 'local',
      status: 'completed',
      coverage: 'complete',
      sourceByteHash: 'sha256:' + scanned.sha256,
      parserVersion: '4.1.3',
      detailsTruncated: false,
    });
    expect(job.stages).toEqual({
      execution: 'done',
      fetch: 'done',
      persist: 'done',
      import: 'done',
      index: 'done',
      notify: 'done',
    });
    expect(job.pages).toHaveLength(1);
    expect(job.pages[0]!.pageIndex).toBe(0);
    await panel.getByRole('button', { name: /^(Check parsing progress|查询解析进度)$/ }).click();
    await expect(panel.getByRole('status')).toContainText(
      /Parsing and import completed|解析与导入已完成/,
    );
    await expect(panel.getByRole('status')).toContainText(/Local MinerU|本地 MinerU/);
    await expect
      .poll(async () =>
        (await panel.locator('.materials-parser-text').allTextContents())
          .join(' ')
          .replace(/\s+/g, ' '),
      )
      .toContain(scanned.text);
    for (const stage of ['execution', 'fetch', 'persist', 'import', 'index', 'notify']) {
      await expect(panel.locator(`[data-parser-stage="${stage}"]`)).toHaveAttribute(
        'data-stage-state',
        'done',
      );
    }

    const saved = await page.evaluate(async (id) => {
      const api = window.closureDesktop,
        detail = await api.getMaterial({ materialId: id });
      if (!detail?.derivedAbsPath) throw new Error('No actual saved derived file');
      const body = await api.readFile(detail.derivedAbsPath);
      if (typeof body !== 'string')
        throw new Error('The production read path refused the saved derived file');
      return { detail, body };
    }, materialId);
    expect(saved.detail.material).toMatchObject({
      materialId,
      scope: 'project',
      projectId: project.projectId,
      format: 'pdf',
      sourceByteHash: 'sha256:' + scanned.sha256,
    });
    expect(saved.body.replace(/\s+/g, ' ')).toContain(scanned.text);
    const derived = path.relative(project.projectDir, saved.detail.derivedAbsPath!);
    expect(!derived || derived.startsWith('..') || path.isAbsolute(derived)).toBe(false);

    // Renderer reload is a retained read, with the same real public project watch.
    await page.reload();
    await page
      .locator('.icon-rail')
      .getByRole('button', { name: /^(Materials|材料)$/ })
      .click();
    await page.evaluate((dir) => window.closureDesktop.watchProject(dir), project.projectDir);
    const cold = await page.evaluate(
      (selected) => window.closureDesktop.getDocumentParseState(selected),
      target,
    );
    lastParseState = cold;
    expect(cold.unavailableReason).toBeUndefined();
    expect(cold.jobs).toHaveLength(1);
    expect(cold.jobs[0]).toMatchObject({
      jobId: job.jobId,
      status: 'completed',
      coverage: 'complete',
      recipeHash: job.recipeHash,
      configRevision: job.configRevision,
    });
    const reread = await page.evaluate(async (id) => {
      const api = window.closureDesktop,
        detail = await api.getMaterial({ materialId: id });
      if (!detail?.derivedAbsPath)
        throw new Error('Saved output disappeared after renderer reload');
      return api.readFile(detail.derivedAbsPath);
    }, materialId);
    expect(reread).toBe(saved.body);
  } catch (error) {
    await test.info().attach('mineru-failure-state', {
      contentType: 'application/json',
      body: Buffer.from(
        JSON.stringify(
          {
            lastParseState,
            uiError: lastUiError,
            bodyError:
              error instanceof Error
                ? { name: error.name, message: error.message, stack: error.stack }
                : String(error),
          },
          null,
          2,
        ),
      ),
    });
    throw error;
  } finally {
    // Use the product's real shutdown/native-drain/physical-close path.
    // Retain this disposable profile and its saved result for Root inspection.
    await app.close();
  }
});
