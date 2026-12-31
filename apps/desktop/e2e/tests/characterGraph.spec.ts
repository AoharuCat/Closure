import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { _electron as electron, expect, test, type Page } from '@playwright/test';
import {
  assetCardsSchema,
  episodeOutlinesSchema,
  type ClosureDesktopApi,
} from '@closure/shared-contracts';
import type {
  GraphControllerRecovery,
  GraphProjectionExport,
} from '@closure/shared-contracts/contracts/character-graph';
import type {
  StudioMediaAsset,
  StudioMediaUse,
} from '@closure/shared-contracts/contracts/image-studio';
import { rmBestEffort } from '../../client/shell/test/rmBestEffort';

declare global {
  interface Window {
    closureDesktop: ClosureDesktopApi;
  }
}

// Authoring fixtures only. Node mappings, read contexts, evidence, grants and receipts
// must come from the actual installed native owner; none are seeded by this test.
const cards = assetCardsSchema.parse([
  { id: 'graph-app-card-ada', type: 'character', name: 'Graph acceptance Ada' },
  { id: 'graph-app-card-bo', type: 'character', name: 'Graph acceptance Bo' },
]);
const episodes = episodeOutlinesSchema.parse([
  { id: 'graph-app-episode', index: 0, title: 'Graph acceptance author plan' },
]);
const relationLabel = 'Graph acceptance planned alliance';
// The existing imageOperation.spec.ts PNG operand must pass the production GUI
// nativeImage decoder and managed import; neither decoder nor media state is replaced.
const avatarPng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
  'base64',
);
const avatarName = 'graph-ada-avatar.png';
const labels = {
  graph: /^(Character relationships|人物关系)$/,
  retry: /^(Retry|重试)$/,
  focus: /^(Focus|聚焦)$/,
  add: /^(Add relationship|添加关系)$/,
  target: /^(Target character|目标人物)$/,
  description: /^(Relationship description|关系说明)$/,
  type: /^(Relationship type|关系类型)$/,
  direction: /^(Direction|方向)$/,
  actuality: /^(Relationship state|关系状态)$/,
  save: /^(Save changes|保存修改)$/,
  close: /^(Close details|关闭详情)$/,
  edit: /^(Edit|编辑)$/,
  remove: /^(Delete this authored relationship|删除此作者关系)$/,
  confirmRemove: /^(Confirm relationship deletion|确认删除关系)$/,
  cancel: /^(Cancel|取消)$/,
  undo: /^(Undo latest change|撤销最近修改)$/,
  source: /^(Relationship source|关系来源)$/,
  refresh: /^(Refresh|刷新)$/,
  saveLayout: /^(Save view|保存视图)$/,
  export: /^(Export current scope|导出当前范围)$/,
  exported: /^(The current local scope was exported\.|当前局部范围已导出。)$/,
  dirtyLayout: /^(View changes have not been saved\.|视图已调整，尚未保存。)$/,
  noEpisode:
    /^(Add an outline episode before editing author relationships\.|请先添加大纲情节，再编辑作者关系。)$/,
  nativeSelectionRequired:
    /^(Choose a reading horizon, then a qualified record-order bound and viewpoint\. Open the selected view to load relationships\.|先选择阅读上限，再选择合格的记录顺序上限和视角；打开所选视图后加载关系。)$/,
  horizon: /^(Reading horizon H|阅读上限 H)$/,
  openSelection: /^(Open selected view|打开所选视图)$/,
  openCard: /Open character card|打开人物卡/,
  fromCard: /^(View in relationship graph|在关系图中查看)$/,
  moreActions: /^(More actions|更多操作)$/,
  tableTab: /^(Table|表格)$/,
  exportJson: /^(Export relationships \(JSON\)|导出关系数据 \(JSON\))$/,
  hideNode: /Hide from canvas|从画布隐藏/,
  showNode: /Show on canvas|在画布显示/,
  imagePage: /^(Image Gen|生图)$/,
  sourceContext: /^(Source context|来源上下文)$/,
  openSource: /^(Open source context|打开来源上下文)$/,
  manualStudio: /^(Manual Studio|手动精修)$/,
  importImage: /^(Import image|导入图片)$/,
  usageTarget: /^(Other image use|其他图片用途)$/,
  useTarget: /^(Use for selected target|用于所选用途)$/,
  targetUsed: /^(Used for selected target|已用于所选用途)$/,
};

async function bootstrap(page: Page, projectId: string, mode: 'authored' | 'history' = 'authored') {
  return page.evaluate(
    (input) =>
      window.closureDesktop.bootstrapCharacterGraph({
        ...input,
        requestId: crypto.randomUUID(),
      }),
    { projectId, mode },
  );
}
async function authorView(page: Page, projectId: string, cardId: string) {
  return page.evaluate(
    async (input) => {
      const api = window.closureDesktop;
      const selected = await api.bootstrapCharacterGraph({
        projectId: input.projectId,
        mode: 'authored',
        requestId: crypto.randomUUID(),
      });
      if (selected.status !== 'available')
        throw new Error('Actual authored graph unavailable: ' + selected.reason);
      const choices = await api.readCharacterGraphCharacters({
        context: selected.context,
        requestId: crypto.randomUUID(),
      });
      const focus = choices.characters.find((item) => item.card.id === input.cardId);
      if (!focus) throw new Error('Actual native card-to-node mapping unavailable');
      const result = await api.queryCharacterGraph({
        context: selected.context,
        requestId: crypto.randomUUID(),
        focusNodeIds: [focus.nodeId],
        direction: 'both',
        budget: { maxNodes: 60, maxEdges: 160, maxDepth: 2, maxWork: 1200 },
      });
      return { selected, choices, result };
    },
    { projectId, cardId },
  );
}
async function recovery(page: Page, projectId: string): Promise<GraphControllerRecovery> {
  return page.evaluate(
    (id) =>
      window.closureDesktop.readCharacterGraphRecovery({
        projectId: id,
        requestId: crypto.randomUUID(),
      }),
    projectId,
  );
}
async function layout(page: Page, projectId: string) {
  return page.evaluate(
    (id) =>
      window.closureDesktop.readCharacterGraphLayout({
        projectId: id,
        requestId: crypto.randomUUID(),
      }),
    projectId,
  );
}
async function studioState(
  projectDir: string,
): Promise<{ media: StudioMediaAsset[]; uses: StudioMediaUse[] }> {
  // Read-only observation of production output, never authoring native/managed state.
  return JSON.parse(await readFile(path.join(projectDir, 'assets/studio/workbench.json'), 'utf8'));
}

test('packaged character graph: native admission, author controls, undo, retained layout and confirmed JSON export', async () => {
  test.setTimeout(180_000);
  const executable = process.env.GRAPH_PACKAGE_EXE;
  const packageSha = process.env.GRAPH_PACKAGE_SHA256;
  const runRoot = process.env.GRAPH_PRIVATE_RUN_ROOT;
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
      'Root must supply a NEW admitted GRAPH_PACKAGE_EXE, its GRAPH_PACKAGE_SHA256 and disposable GRAPH_PRIVATE_RUN_ROOT; no dist/archived EXE/default-profile fallback.',
    );
  }
  expect(
    createHash('sha256')
      .update(await readFile(executable))
      .digest('hex'),
  ).toBe(packageSha.toLowerCase());
  await mkdir(runRoot, { recursive: true });
  const run = await mkdtemp(path.join(runRoot, 'character-graph-'));
  const profile = path.join(run, 'profile');
  const systemRoot = process.env.SystemRoot,
    windir = process.env.WINDIR,
    comspec = process.env.COMSPEC;
  if (!systemRoot || !windir || !comspec) throw new Error('Windows launch environment unavailable');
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
      E2E_MODE: '1',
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
      console.error('[character-graph renderer]', error.stack ?? error.message),
    );
    await page.waitForLoadState('domcontentloaded');
    await expect
      .poll(() => page.evaluate(() => typeof window.closureDesktop?.ensureProjectDocument))
      .toBe('function');
    const project = await page.evaluate(async () => {
      const api = window.closureDesktop;
      const projectDir = await api.createProjectDirectory('', 'Character graph acceptance');
      // Root05e correction: native registry and document share the returned real ID.
      const registered = await api.ensureProjectRegistration({
        name: 'Character graph acceptance',
        type: 'novel',
        localFingerprint: projectDir,
        path: projectDir,
      });
      const created = await api.ensureProjectDocument(projectDir, {
        name: 'Character graph acceptance',
        type: 'novel',
        projectId: registered.projectId,
      });
      if (!created.ok) throw new Error('Actual project initialization failed: ' + created.error);
      return { projectDir, projectId: registered.projectId };
    });
    expect(path.resolve(project.projectDir).toLowerCase()).toBe(
      path.resolve(profile, 'documents', 'Closure', 'Character graph acceptance').toLowerCase(),
    );
    const document = await page.evaluate(
      (dir) => window.closureDesktop.loadProjectDocument(dir),
      project.projectDir,
    );
    expect(document?.meta).toMatchObject({ project_id: project.projectId });
    // The only reload is fixture discovery before opening: ProjectsPage reads the real registry.
    await page.reload();
    await page.locator('.projects-card').filter({ hasText: 'Character graph acceptance' }).click();
    await page.evaluate((dir) => window.closureDesktop.watchProject(dir), project.projectDir);
    // Normal ProjectsPage open plus the real public watch port; no store/props injection.
    await page.locator('.icon-rail').getByRole('button', { name: labels.graph }).click();
    await expect(page.getByText(labels.noEpisode)).toBeVisible();
    expect(await bootstrap(page, project.projectId)).toMatchObject({
      status: 'unavailable',
      projectId: project.projectId,
      reason: 'author-plan-episode-unavailable',
    });

    await page.evaluate(
      async (input) => {
        await window.closureDesktop.syncField(input.projectDir, 'episode_outlines', input.episodes);
        await window.closureDesktop.syncField(input.projectDir, 'asset_cards', input.cards);
      },
      { projectDir: project.projectDir, episodes, cards },
    );
    await page.getByRole('button', { name: labels.retry }).click();
    for (const card of cards) await page.getByRole('checkbox', { name: card.name }).check();
    const available = await bootstrap(page, project.projectId);
    if (available.status !== 'available')
      throw new Error('Actual outline/card bootstrap unavailable: ' + available.reason);
    const beforeAdmission = await page.evaluate(
      (context) =>
        window.closureDesktop.readCharacterGraphCharacters({
          context,
          requestId: crypto.randomUUID(),
        }),
      available.context,
    );
    expect(beforeAdmission.characters).toEqual([]);
    expect(beforeAdmission.unmappedCharacters.map((card) => card.id).sort()).toEqual(
      cards.map((card) => card.id).sort(),
    );
    await page
      .getByRole('button', { name: /^(Connect selected character cards|关联所选人物卡)$/ })
      .click();
    const focus = page.getByRole('combobox', { name: labels.focus });
    await expect(focus.locator('option')).toHaveCount(3);
    const selected = await bootstrap(page, project.projectId);
    if (selected.status !== 'available')
      throw new Error('Actual post-admission bootstrap unavailable: ' + selected.reason);
    const choices = await page.evaluate(
      (context) =>
        window.closureDesktop.readCharacterGraphCharacters({
          context,
          requestId: crypto.randomUUID(),
        }),
      selected.context,
    );
    expect(choices.unmappedCharacters).toEqual([]);
    const ada = choices.characters.find((item) => item.card.id === cards[0].id);
    const bo = choices.characters.find((item) => item.card.id === cards[1].id);
    if (!ada || !bo)
      throw new Error('Native admission did not return both real character mappings');
    expect(ada.nodeId).not.toBe(ada.card.id);
    expect(bo.nodeId).not.toBe(bo.card.id);
    await focus.selectOption(ada.card.id);
    const graph = page.locator('.closure-character-graph');
    await expect(graph.getByRole('button', { name: labels.add })).toBeEnabled();
    await expect(graph.locator('.closure-character-graph__canvas canvas').first()).toBeVisible();
    const initial = await authorView(page, project.projectId, ada.card.id);
    expect(initial.result.qualification.kind).toBe('producer-qualified');
    expect(initial.result.context).toEqual(initial.selected.context);
    expect(initial.result.scope.kind).toBe('local');
    expect(initial.result.nodes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: ada.nodeId, assetCardId: ada.card.id }),
      ]),
    );
    await expect(
      graph.getByRole('combobox', { name: /^(Reading horizon H|阅读上限 H)$/ }),
    ).toHaveValue(initial.selected.context.horizonRef);
    await expect(graph.getByRole('combobox', { name: /^(Story time T|故事时间 T)$/ })).toHaveValue(
      initial.selected.context.storyTimeRef,
    );
    await expect(
      graph.getByRole('combobox', { name: /^(Viewpoint POV|人物视角 POV)$/ }),
    ).toHaveValue(initial.selected.context.povRef);
    expect(initial.result.nodes.every((node) => node.avatar === undefined)).toBe(true);
    await expect(graph.locator('img.closure-character-graph__avatar')).toHaveCount(0);

    // Requires the matching released/adopted native fixes + visible UI7 manual-use
    // gallery. No generated candidate, direct bind IPC or old-UI fallback is used.
    const imageChoices = await page.evaluate(
      async (input) => {
        const api = window.closureDesktop;
        const opened = await api.imageStudio.request({
          action: 'open',
          projectDir: input.projectDir,
          documentId: crypto.randomUUID(),
        });
        if (!opened.ok) throw new Error(opened.error.message);
        const source = opened.view.sourceEntries?.find(
          (entry) =>
            entry.kind === 'asset-card' &&
            entry.context.returnTarget.kind === 'asset-card' &&
            entry.context.returnTarget.cardId === input.cardId,
        );
        const use = opened.view.usageTargets?.find(
          (entry) =>
            entry.target.kind === 'character-avatar' &&
            entry.target.subjectId === input.cardId &&
            entry.target.slot === 'avatar',
        );
        await api.imageStudio.request({
          action: 'close',
          projectDir: input.projectDir,
          binding: opened.view.binding,
        });
        if (!source || !use)
          throw new Error('Actual Main character source/avatar usage target unavailable');
        return { source, use };
      },
      { projectDir: project.projectDir, cardId: ada.card.id },
    );
    expect(imageChoices.use.target).toEqual({
      kind: 'character-avatar',
      subjectId: ada.card.id,
      slot: 'avatar',
    });
    await page.locator('.icon-rail').getByRole('button', { name: labels.imagePage }).click();
    const imageHost = page.locator('.image-studio-host');
    const imageOperations = imageHost.locator('[data-studio-operation="true"]');
    await imageOperations
      .getByRole('combobox', { name: labels.sourceContext })
      .selectOption(imageChoices.source.context.sourceId);
    await imageOperations.getByRole('button', { name: labels.openSource }).click();
    await expect(imageHost.locator('.image-studio-context')).toContainText(ada.card.id);
    await imageHost.getByRole('tab', { name: labels.manualStudio }).click();
    const fileChoice = page.waitForEvent('filechooser');
    await imageHost.getByRole('button', { name: labels.importImage }).click();
    await (await fileChoice).setFiles({
      name: avatarName,
      mimeType: 'image/png',
      buffer: avatarPng,
    });
    const gallery = imageHost.locator(
      '.image-studio-media[aria-label="Managed images"], .image-studio-media[aria-label="受管图片"]',
    );
    const importedRow = gallery
      .locator('figure[data-studio-media-id]')
      .filter({ has: page.getByAltText(avatarName, { exact: true }) });
    await expect(importedRow).toHaveCount(1);
    const importedImage = importedRow.getByAltText(avatarName, { exact: true });
    await expect
      .poll(() =>
        importedImage.evaluate((image: HTMLImageElement) => ({
          complete: image.complete,
          width: image.naturalWidth,
          height: image.naturalHeight,
        })),
      )
      .toEqual({ complete: true, width: 1, height: 1 });
    const beforeUse = await studioState(project.projectDir);
    expect(beforeUse.media).toHaveLength(1);
    expect(beforeUse.uses).toEqual([]);
    const media = beforeUse.media[0];
    expect(media).toMatchObject({
      version: 1,
      width: 1,
      height: 1,
      mimeType: 'image/png',
      error: null,
      sha256: createHash('sha256').update(avatarPng).digest('hex'),
      provenance: { kind: 'import', sourceName: avatarName },
    });
    expect(await importedRow.getAttribute('data-studio-media-id')).toBe(media.assetId);
    expect(await readFile(path.join(project.projectDir, media.relativePath))).toEqual(avatarPng);
    const imageSrc = await importedImage.getAttribute('src');
    if (!imageSrc) throw new Error('Actual managed image URL unavailable');
    expect(imageSrc).toMatch(/^closure-file:\/\//);
    const useChoice = importedRow.getByRole('combobox', { name: labels.usageTarget });
    await expect(
      useChoice,
      'Matching UI7 manual-gallery use control must be installed',
    ).toBeVisible();
    await useChoice.selectOption(JSON.stringify(imageChoices.use.target));
    const useButton = importedRow.getByRole('button', { name: labels.useTarget });
    await expect(useButton).toBeEnabled();
    await useButton.click();
    await expect(importedRow.getByRole('button', { name: labels.targetUsed })).toBeDisabled();
    const used = await studioState(project.projectDir);
    expect(used.uses).toEqual([
      expect.objectContaining({
        target: imageChoices.use.target,
        assetId: media.assetId,
        revision: 1,
      }),
    ]);
    const avatarUse = used.uses[0];
    await test.step('Return to Graph after binding the avatar', () =>
      page.locator('.icon-rail').getByRole('button', { name: labels.graph }).click());
    await test.step('Select admitted Ada focus after Studio', () =>
      focus.selectOption(ada.card.id));
    const withAvatar =
      await test.step('Main authored read after avatar bind: bootstrap, characters, query', () =>
        authorView(page, project.projectId, ada.card.id));
    await test.step('Verify qualified avatar DTO and real Graph DOM decoding', async () => {
      expect(withAvatar.result.nodes.find((node) => node.id === ada.nodeId)?.avatar).toEqual({
        assetId: media.assetId,
        version: media.version,
        useRevision: avatarUse.revision,
        relativePath: media.relativePath,
        sha256: media.sha256,
      });
      expect(withAvatar.result.nodes.find((node) => node.id === bo.nodeId)?.avatar).toBeUndefined();
      const graphAvatar = graph
        .locator('.closure-character-graph__person')
        .filter({ hasText: ada.card.name })
        .locator('img.closure-character-graph__avatar');
      await expect(graphAvatar).toBeVisible();
      const graphImageSrc = await graphAvatar.getAttribute('src');
      if (!graphImageSrc) throw new Error('Actual graph avatar URL unavailable');
      for (const src of [imageSrc, graphImageSrc]) {
        const url = new URL(src);
        expect(url.protocol).toBe('closure-file:');
        expect(url.host).toBe('');
        expect(
          path.win32.relative(
            path.join(project.projectDir, media.relativePath),
            decodeURIComponent(url.pathname.slice(1)),
          ),
        ).toBe('');
      }
      await expect
        .poll(() =>
          graphAvatar.evaluate((image: HTMLImageElement) => ({
            complete: image.complete,
            width: image.naturalWidth,
            height: image.naturalHeight,
          })),
        )
        .toEqual({ complete: true, width: 1, height: 1 });
      await expect(
        graph
          .locator('.closure-character-graph__person')
          .filter({ hasText: bo.card.name })
          .locator('img'),
      ).toHaveCount(0);
      await expect(graph.locator('.closure-character-graph__canvas canvas').first()).toBeVisible();
    });
    test.info().annotations.push({
      type: 'boundary',
      description:
        'Manual file choice supplies only PNG bytes. Real UI import, production nativeImage GUI decoding, Main-issued source/use target and bind CAS, managed disk bytes, qualified Graph avatar and rendered image decoding are required. No provider/generation, decoder/media/proof/store/props replacement or direct bind IPC is used. This source-only preparation does not execute or prove those boundaries.',
    });

    await test.step('Open the first authored relationship form', () =>
      graph.getByRole('button', { name: labels.add }).click());
    await test.step('Choose the real Bo target character', async () => {
      await page.getByRole('combobox', { name: labels.target }).click();
      await page.getByRole('combobox', { name: labels.target }).fill(bo.card.name);
      await page.getByRole('listbox').getByRole('option', { name: bo.card.name }).click();
    });
    await test.step('Fill authored relationship type, description, direction and state', async () => {
      await page.getByRole('combobox', { name: labels.type }).selectOption('alliance');
      await page.getByRole('textbox', { name: labels.description }).fill(relationLabel);
      await page.getByRole('combobox', { name: labels.direction }).selectOption('incoming');
      await page.getByRole('combobox', { name: labels.actuality }).selectOption('planned');
    });
    await test.step('Submit the first authored relationship through the UI', () =>
      page.getByRole('button', { name: labels.save }).click());
    await graph.getByRole('tab', { name: labels.tableTab }).click();
    const relation = graph
      .locator('.closure-character-graph__relations')
      .getByRole('button', { name: new RegExp(relationLabel) });
    await test.step('Wait for the UI-authored relationship to appear', async () => {
      await expect(relation).toBeVisible();
    });
    const authored =
      await test.step('Main authored read after add: bootstrap, characters, query', () =>
        authorView(page, project.projectId, ada.card.id));
    const edge = authored.result.edges.find((item) => item.label === relationLabel);
    if (!edge) throw new Error('Actual native query did not contain the UI-authored edge');
    expect(edge).toMatchObject({
      from: bo.nodeId,
      to: ada.nodeId,
      domain: 'authored',
      actuality: 'planned',
    });
    expect(edge.strength).toBeUndefined();
    expect(edge.polarity).toBeUndefined();
    const afterAdd = await test.step('Read the real Main add-operation recovery receipt', () =>
      recovery(page, project.projectId));
    const add = afterAdd.operations.find(
      (item) =>
        'delta' in item.request &&
        item.request.delta.op === 'add-edge' &&
        item.request.delta.edge.id === edge.id,
    );
    expect(add?.outcome).toMatchObject({
      status: 'applied',
      projectId: project.projectId,
      operationId: add?.request.operationId,
      undoToken: expect.any(String),
    });
    expect(authored.choices.characters.map((item) => item.card.id).sort()).toEqual(
      cards.map((card) => card.id).sort(),
    );

    await relation.click();
    expect(edge.evidence).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          reason: 'author-setting-source-not-chapter-evidence',
          status: 'current',
        }),
      ]),
    );
    expect(
      edge.evidence.every(
        (item) =>
          item.navigationRef === undefined && JSON.parse(item.sourceRef).domain !== 'chapter-file',
      ),
    ).toBe(true);
    await expect(
      page.locator('.closure-detail-pane').getByText('author-setting-source-not-chapter-evidence'),
    ).toBeVisible();
    test.info().annotations.push({
      type: 'scope',
      description:
        'The actual native author-setting source is present with its explicit reason and no locatable chapter/navigation handle. Positive chapter evidence/history navigation is not claimed.',
    });
    await page.getByRole('button', { name: labels.close }).click();
    await graph
      .locator('.closure-character-graph__person')
      .filter({ hasText: ada.card.name })
      .getByRole('button', { name: labels.openCard })
      .click();
    await expect(
      page.locator('.card-form[data-card-type="character"] .card-form-head input').first(),
    ).toHaveValue(ada.card.name);
    await page.getByRole('button', { name: labels.fromCard }).click();
    await graph.getByRole('tab', { name: labels.tableTab }).click();
    await expect(relation).toBeVisible();

    await relation.click();
    const detail = page.locator('.closure-detail-pane');
    await detail.getByRole('tab', { name: labels.edit }).click();
    await detail.getByRole('button', { name: labels.remove }).first().click();
    await detail.getByRole('button', { name: labels.remove }).last().click();
    const confirmation = detail.getByRole('group', { name: labels.confirmRemove });
    await confirmation.getByRole('button', { name: labels.cancel }).click();
    await expect(confirmation).toHaveCount(0);
    expect((await recovery(page, project.projectId)).operations).toHaveLength(
      afterAdd.operations.length,
    );
    await detail.getByRole('button', { name: labels.remove }).last().click();
    await confirmation.getByRole('button', { name: labels.confirmRemove }).click();
    await expect(relation).toHaveCount(0);
    await expect(detail).toHaveCount(0);
    const removed = await authorView(page, project.projectId, ada.card.id);
    expect(removed.result.edges.some((item) => item.id === edge.id)).toBe(false);
    expect(removed.choices.characters.map((item) => item.card.id).sort()).toEqual(
      cards.map((card) => card.id).sort(),
    );
    const afterRemove = await recovery(page, project.projectId);
    const deletion = afterRemove.operations.find(
      (item) =>
        'delta' in item.request &&
        item.request.delta.op === 'remove-edge' &&
        item.request.delta.edgeId === edge.id,
    );
    if (!deletion || deletion.outcome.status !== 'applied' || !deletion.outcome.undoToken)
      throw new Error('Actual native deletion has no applied reversible receipt');
    await graph.getByRole('button', { name: labels.moreActions }).first().click();
    await expect(page.getByRole('menuitem', { name: labels.undo })).toBeEnabled();
    await page.getByRole('menuitem', { name: labels.undo }).click();
    await expect(relation).toBeVisible();
    expect(
      (await authorView(page, project.projectId, ada.card.id)).result.edges.find(
        (item) => item.id === edge.id,
      ),
    ).toMatchObject({
      from: bo.nodeId,
      to: ada.nodeId,
      actuality: 'planned',
      label: relationLabel,
    });
    const inverse = (await recovery(page, project.projectId)).operations.find(
      (item) =>
        'originalOperationId' in item.request &&
        item.request.originalOperationId === deletion.request.operationId,
    );
    expect(inverse?.request).toMatchObject({
      originalOperationId: deletion.request.operationId,
      undoToken: deletion.outcome.undoToken,
    });
    expect(inverse?.outcome.status).toBe('applied');

    const originalLayout = await layout(page, project.projectId);
    const adaRow = graph
      .locator('.closure-character-graph__person')
      .filter({ hasText: ada.card.name });
    await adaRow.hover();
    await adaRow.getByRole('button', { name: /More actions|更多操作/ }).click();
    await page.getByRole('menuitem', { name: labels.hideNode }).click();
    await expect(graph.getByText(labels.dirtyLayout)).toBeVisible();
    expect((await layout(page, project.projectId)).hiddenNodeIds).not.toContain(ada.nodeId);
    const history = await bootstrap(page, project.projectId, 'history');
    expect(history).toMatchObject({
      status: 'unavailable',
      reason: 'historical-selection-required',
    });
    if (history.status === 'unavailable') {
      await graph.getByRole('combobox', { name: labels.source }).selectOption('history');
      await expect(page.getByText(labels.nativeSelectionRequired)).toBeVisible();
      await expect(page.getByRole('combobox', { name: labels.horizon })).toHaveValue('');
      await expect(page.getByRole('button', { name: labels.openSelection })).toBeDisabled();
      await expect(graph).toHaveCount(0);
      await expect(page.getByRole('button', { name: labels.add })).toHaveCount(0);
      await page.getByRole('combobox', { name: labels.source }).selectOption('authored');
      await expect(graph.getByText(labels.dirtyLayout)).toBeVisible();
      await adaRow.hover();
      await adaRow.getByRole('button', { name: /More actions|更多操作/ }).click();
      await expect(page.getByRole('menuitem', { name: labels.showNode })).toBeVisible();
      await page.keyboard.press('Escape');
      test.info().annotations.push({
        type: 'scope',
        description:
          'Actual historical-native-owner-unavailable asserted as an unavailable state, not positive historical coverage.',
      });
    } else {
      test.info().annotations.push({
        type: 'scope',
        description:
          'A native historical context exists; this authoring-only scenario does not manufacture or validate historical facts.',
      });
    }
    await graph.getByRole('button', { name: labels.moreActions }).first().click();
    await page.getByRole('menuitem', { name: labels.saveLayout }).click();
    await expect
      .poll(async () => (await layout(page, project.projectId)).hiddenNodeIds.includes(ada.nodeId))
      .toBe(true);
    const savedLayout = await layout(page, project.projectId);
    expect(savedLayout.revision).toBeGreaterThan(originalLayout.revision);
    const saved = (await recovery(page, project.projectId)).layouts.find((item) =>
      item.request.delta.hiddenNodeIds?.add.includes(ada.nodeId),
    );
    expect(saved?.outcome.status).toBe('saved');
    await graph.getByRole('button', { name: labels.moreActions }).first().click();
    await page.getByRole('menuitem', { name: labels.refresh }).click();
    await graph.getByRole('tab', { name: labels.tableTab }).click();
    await expect(relation).toBeVisible();
    await adaRow.hover();
    await adaRow.getByRole('button', { name: /More actions|更多操作/ }).click();
    await expect(page.getByRole('menuitem', { name: labels.showNode })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(graph.getByText(labels.dirtyLayout)).toHaveCount(0);

    // Do not delete/replace a browser picker to force a passing Main-path claim.
    // This package must select the production Main export seam before dialog-choice mocking.
    expect(
      await page.evaluate(
        () => typeof window.closureDesktop.saveCharacterGraphExport === 'function',
      ),
      'Main atomic-write acceptance requires the actual production Electron export path, not a browser picker override',
    ).toBe(true);
    const output = path.join(run, 'qualified-character-graph.json');
    const dialogChoice = await app.evaluateHandle(({ dialog }, destination) => {
      const original = dialog.showSaveDialog;
      const state = { calls: 0 };
      dialog.showSaveDialog = async () => {
        state.calls++;
        return state.calls === 1
          ? { canceled: true, filePath: '' }
          : { canceled: false, filePath: destination };
      };
      return {
        state,
        restore() {
          dialog.showSaveDialog = original;
        },
      };
    }, output);
    test.info().annotations.push({
      type: 'boundary',
      description:
        'Only Electron.dialog.showSaveDialog choice is substituted: first cancel, then the owned temporary JSON destination. The UI, registered Main handler and atomic file write are real. Physical OS dialog automation is not claimed.',
    });
    try {
      await graph.getByRole('button', { name: labels.export }).click();
      await page.getByRole('menuitem', { name: labels.exportJson }).click();
      await expect.poll(() => dialogChoice.evaluate((value) => value.state.calls)).toBe(1);
      expect(existsSync(output)).toBe(false);
      await expect(graph.getByText(labels.exported)).toHaveCount(0);
      await graph.getByRole('button', { name: labels.export }).click();
      await page.getByRole('menuitem', { name: labels.exportJson }).click();
      await expect.poll(() => existsSync(output)).toBe(true);
      await expect(graph.getByText(labels.exported)).toBeVisible();
      expect(await dialogChoice.evaluate((value) => value.state.calls)).toBe(2);
      const exported: GraphProjectionExport = JSON.parse(await readFile(output, 'utf8'));
      expect(Object.keys(exported).sort()).toEqual(['format', 'layout', 'result', 'version']);
      expect(exported.format).toBe('closure-character-graph-projection');
      expect(exported.result.qualification.kind).toBe('producer-qualified');
      expect(exported.result.scope.kind).toBe('local');
      expect(exported.result.context).toEqual(
        (await authorView(page, project.projectId, ada.card.id)).selected.context,
      );
      expect(exported.result.edges).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: edge.id, label: relationLabel, actuality: 'planned' }),
        ]),
      );
      expect(exported.layout).toEqual(savedLayout);
      expect(JSON.stringify(exported)).not.toContain('undoToken');
    } finally {
      await dialogChoice.evaluate((value) => value.restore());
      await dialogChoice.dispose();
    }
    completed = true;
  } catch (error) {
    await test.info().attach('graph-primary-body-error', {
      body: error instanceof Error ? (error.stack ?? error.message) : String(error),
      contentType: 'text/plain',
    });
    throw error;
  } finally {
    // Normal quit precedes exact owned-tree cleanup; failures retain the private run for Root.
    await test.step('Close the packaged Graph App normally', () => app.close());
    if (completed) {
      const relative = path.relative(await realpath(runRoot), await realpath(run));
      expect(
        !relative || relative.startsWith('..') || path.isAbsolute(relative),
        'Cleanup stays beneath the declared disposable root',
      ).toBe(false);
      rmBestEffort(run);
    }
  }
});
