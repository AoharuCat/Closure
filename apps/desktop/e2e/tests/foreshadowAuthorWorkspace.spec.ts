import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { _electron as electron, expect, test, type Page } from '@playwright/test';
import type { ClosureDesktopApi } from '../../../../packages/shared-contracts/src/ipc';
import { rmBestEffort } from '../../client/shell/test/rmBestEffort';

declare global {
  interface Window {
    closureDesktop: ClosureDesktopApi;
  }
}

const projectName = 'Promise author acceptance';
const subjectTitle = 'Promise acceptance subject';
const chapterTitle = 'Promise acceptance chapter';
const initialNote = 'Initial chapter-only author arrangement';
const editedNote = 'Edited chapter-only author arrangement';
async function readAuthor(page: Page, projectDir: string) {
  const result = await page.evaluate(async (dir) => {
    const api = window.closureDesktop.promiseWorkspace;
    if (!api) throw new Error('The installed package has no Promise workspace API');
    return api.read({ projectDir: dir });
  }, projectDir);
  if (!result.ok) throw new Error(`Actual Promise read refused: ${result.code}: ${result.message}`);
  return result;
}

test('Task6 new packaged app: normal author promise creation, plan editing and controls', async () => {
  test.setTimeout(180_000);
  const executable = process.env.TT8_PACKAGE_EXE;
  const packageSha = process.env.TT8_PACKAGE_SHA256;
  const runRoot = process.env.TT8_PRIVATE_RUN_ROOT;
  if (
    !executable ||
    !path.isAbsolute(executable) ||
    !/\.exe$/i.test(executable) ||
    !packageSha ||
    !/^[a-f0-9]{64}$/.test(packageSha) ||
    !runRoot ||
    !path.isAbsolute(runRoot)
  ) {
    throw new Error(
      'Root must supply the new verified TT8_PACKAGE_EXE, TT8_PACKAGE_SHA256 and disposable TT8_PRIVATE_RUN_ROOT. No old package or default-profile fallback.',
    );
  }
  expect(
    createHash('sha256')
      .update(await readFile(executable))
      .digest('hex'),
  ).toBe(packageSha);
  await mkdir(runRoot, { recursive: true });
  const run = await mkdtemp(path.join(runRoot, 'promise-author-'));
  const profile = path.join(run, 'profile');
  const systemRoot = process.env.SystemRoot,
    windir = process.env.WINDIR,
    comspec = process.env.COMSPEC;
  if (!systemRoot || !windir || !comspec) throw new Error('Windows launch environment unavailable');
  const app = await electron.launch({
    executablePath: executable,
    args: [],
    env: {
      SystemRoot: systemRoot,
      WINDIR: windir,
      COMSPEC: comspec,
      PATH: `${path.dirname(process.execPath)};${path.join(systemRoot, 'System32')};${systemRoot}`,
      CLOSURE_PRIVATE_PROFILE: profile,
      CLOSURE_LOG_DIR: path.join(profile, 'logs'),
      CLOSURE_CDP_PORT: '0',
      CLOSURE_BACKGROUND_WINDOW: '1',
      E2E_MODE: '1',
      HOME: path.join(profile, 'home'),
      USERPROFILE: path.join(profile, 'home'),
      APPDATA: path.join(profile, 'appdata'),
      LOCALAPPDATA: path.join(profile, 'localappdata'),
      TEMP: path.join(profile, 'temp'),
      TMP: path.join(profile, 'temp'),
      PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN: 'false',
      PNPM_CONFIG_OFFLINE: 'true',
      npm_config_offline: 'true',
      COREPACK_ENABLE_NETWORK: '0',
    },
  });
  let completed = false;
  try {
    const actualPaths = await app.evaluate(({ app: main }) => ({
      documents: main.getPath('documents'),
      userData: main.getPath('userData'),
    }));
    expect(path.resolve(actualPaths.documents).toLowerCase()).toBe(
      path.resolve(profile, 'documents').toLowerCase(),
    );
    expect(path.resolve(actualPaths.userData).toLowerCase()).toBe(
      path.resolve(profile, 'userData').toLowerCase(),
    );
    const page = await app.firstWindow();
    page.on('pageerror', (error) =>
      console.error('[Promise author renderer]', error.stack ?? error.message),
    );
    await page.waitForLoadState('domcontentloaded');
    await expect
      .poll(() => page.evaluate(() => typeof window.closureDesktop?.ensureProjectDocument))
      .toBe('function');
    // root05e setup: native registration first; document and registry share the returned project ID.
    const projectDir = await page.evaluate(async (name) => {
      const api = window.closureDesktop;
      const dir = await api.createProjectDirectory('', name);
      const registered = await api.ensureProjectRegistration({
        name,
        type: 'novel',
        localFingerprint: dir,
        path: dir,
      });
      const created = await api.ensureProjectDocument(dir, {
        name,
        type: 'novel',
        projectId: registered.projectId,
      });
      if (!created.ok) throw new Error(`Actual project initialization failed: ${created.error}`);
      return dir;
    }, projectName);
    expect(path.resolve(projectDir).toLowerCase()).toBe(
      path.resolve(profile, 'documents', 'Closure', projectName).toLowerCase(),
    );
    await page.reload();
    // The real ProjectsPage card establishes current-project hydration and the native watch lifetime.
    await page.locator('.projects-card').filter({ hasText: projectName }).click();
    await expect(page.locator('.icon-rail')).toBeVisible();

    // Author the chapter through existing controls, with no source/registry/store fixture injection.
    await page
      .locator('.icon-rail')
      .getByRole('button', { name: /^(大纲|Outline)$/ })
      .click();
    await page.locator('.outline-add-block').first().click();
    const phase = page.locator('.outline-phase-pane');
    await expect(phase).toBeVisible();
    await phase.locator('.outline-phase-title-input').fill('Promise acceptance phase');
    await phase.locator('.outline-phase-title-input').blur();
    await phase.getByRole('tab', { name: /^(集纲|Episodes)$/ }).click();
    await phase.locator('.outline-ep-add').click();
    const episode = phase.locator('[data-episode-id]').first();
    await episode.locator('.outline-ep-edit').click();
    await episode.getByRole('textbox', { name: /^(标题|Title)$/ }).fill(chapterTitle);
    await episode.locator('.outline-ep-edit').click();
    await expect
      .poll(async () =>
        (await readAuthor(page, projectDir)).episodeOutlines?.some(
          (row) => row.title === chapterTitle,
        ),
      )
      .toBe(true);
    const authoredChapter = (await readAuthor(page, projectDir)).episodeOutlines!.find(
      (row) => row.title === chapterTitle,
    )!;

    await page
      .locator('.icon-rail')
      .getByRole('button', { name: /^(结构|Structure)$/ })
      .click();
    await page.getByRole('tab', { name: /^(伏笔清单|Foreshadowing)$/ }).click();
    await page.getByRole('button', { name: /^(新建本地伏笔|New local promise)$/ }).click();
    const creation = page.locator('.closure-foreshadow__create');
    await creation.getByRole('textbox', { name: /^(名称|Name)$/ }).fill(subjectTitle);
    await creation.getByRole('button', { name: /^(创建本地预览|Create local preview)$/ }).click();
    const save = page
      .locator('.closure-foreshadow__session-footer')
      .getByRole('button', { name: /^(提交到作品|Commit to project)$/ });
    await expect(save).toBeEnabled();
    await save.click();
    await expect
      .poll(async () =>
        (await readAuthor(page, projectDir)).promiseRegistry?.promises.some(
          (row) => row.title === subjectTitle,
        ),
      )
      .toBe(true);
    const subjectId = (await readAuthor(page, projectDir)).promiseRegistry!.promises.find(
      (row) => row.title === subjectTitle,
    )!.id;
    const detail = page.locator('.closure-foreshadow-detail');
    await expect(detail).toBeVisible();
    const menu = async (name: RegExp) => {
      await detail.getByRole('button', { name: /^(更多操作|More actions)$/ }).click();
      await page.getByRole('menuitem', { name }).click();
    };
    await menu(/^(编辑主体说明|Edit subject)$/);
    await detail
      .getByRole('textbox', { name: /^(读者期待|Reader expectation)$/ })
      .fill('The author expects the old key to matter');
    await detail.getByRole('button', { name: /^(应用本地预览|Apply local preview)$/ }).click();
    await save.click();
    await expect
      .poll(
        async () =>
          (await readAuthor(page, projectDir)).promiseRegistry?.promises.find(
            (row) => row.id === subjectId,
          )?.summary,
      )
      .toBe('The author expects the old key to matter');

    await detail.getByRole('tab', { name: /^(计划|Plans)$/ }).click();
    await detail.getByRole('button', { name: /^(新增本地安排|Add local arrangement)$/ }).click();
    const planForm = detail.getByRole('form', { name: /^(编辑本地安排|Edit local arrangement)$/ });
    await planForm
      .getByRole('combobox', { name: /^(章节|Chapter)$/ })
      .selectOption(authoredChapter.id);
    await planForm
      .getByRole('combobox', { name: /^(安排种类|Arrangement kind)$/ })
      .selectOption('payoff');
    await planForm
      .getByRole('textbox', { name: /^(本次指示|Local instruction)$/ })
      .fill(initialNote);
    await planForm.getByRole('button', { name: /^(应用本地预览|Apply local preview)$/ }).click();
    await save.click();
    await expect
      .poll(
        async () =>
          (await readAuthor(page, projectDir)).promiseRegistry?.arrangements?.find(
            (row) => row.promiseId === subjectId,
          )?.note,
      )
      .toBe(initialNote);
    const initialPlan = (await readAuthor(page, projectDir)).promiseRegistry!.arrangements!.find(
      (row) => row.promiseId === subjectId,
    )!;
    expect(initialPlan.episodeId).toBe(authoredChapter.id);
    expect(initialPlan.sceneRef).toBeUndefined();
    const planRecord = detail.locator('[data-arrangement-id]').filter({ hasText: initialNote });
    await planRecord
      .getByRole('button', { name: /^(编辑本地安排|Edit local arrangement)$/ })
      .click();
    await planForm
      .getByRole('textbox', { name: /^(本次指示|Local instruction)$/ })
      .fill(editedNote);
    await planForm.getByRole('button', { name: /^(应用本地预览|Apply local preview)$/ }).click();
    await save.click();
    await expect
      .poll(
        async () =>
          (await readAuthor(page, projectDir)).promiseRegistry?.arrangements?.find(
            (row) => row.id === initialPlan.id,
          )?.note,
      )
      .toBe(editedNote);
    expect(
      (await readAuthor(page, projectDir)).promiseRegistry!.arrangements!.filter(
        (row) => row.promiseId === subjectId,
      ),
    ).toHaveLength(1);

    await menu(/^(预览搁置|Preview pause)$/);
    await save.click();
    await expect
      .poll(
        async () =>
          (await readAuthor(page, projectDir)).promiseRegistry?.promises.find(
            (row) => row.id === subjectId,
          )?.paused,
      )
      .toBe(true);
    await menu(/^(预览作者收束|Preview author closure)$/);
    await save.click();
    await expect
      .poll(
        async () =>
          (await readAuthor(page, projectDir)).promiseRegistry?.promises.find(
            (row) => row.id === subjectId,
          )?.status,
      )
      .toBe('fulfilled');
    const persisted = await readAuthor(page, projectDir);
    expect(persisted.promiseRegistry!.promises.find((row) => row.id === subjectId)).toMatchObject({
      status: 'fulfilled',
      statusOrigin: 'author',
      paused: false,
    });
    expect(
      persisted.promiseRegistry!.arrangements!.find((row) => row.id === initialPlan.id),
    ).toMatchObject({
      promiseId: subjectId,
      episodeId: authoredChapter.id,
      note: editedNote,
      kind: 'payoff',
    });
    // This scenario never creates accepted textual evidence or calls a paid model.
    // Genuine accepted progress/source navigation remain covered by the real module fixture.
    expect(
      persisted.progress.entries.find((row) => row.subject.id === subjectId)?.occurrences,
    ).toHaveLength(0);
    expect(
      persisted.progress.entries.find((row) => row.subject.id === subjectId)?.progress.stage,
    ).toBe('unknown');
    completed = true;
  } finally {
    await app.close();
    const relative = path.relative(await realpath(runRoot), await realpath(run));
    expect(
      relative.startsWith('..') || path.isAbsolute(relative) || !relative,
      'Disposable cleanup target must stay within its declared run root',
    ).toBe(false);
    if (completed) rmBestEffort(run);
  }
});
