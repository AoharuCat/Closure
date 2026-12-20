/** Private shared-UI acceptance: real AtlasEditor -> AtlasService -> repository
 * -> FiniteAtlasQueryAdapter. No component, store, i18n, or computation mocks. */
import { FluentProvider, webLightTheme } from '@fluentui/react-components';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AtlasEditor } from '../src/features/atlas/AtlasEditor';
import { atlasMessages, type AtlasLocale } from '../src/features/atlas/messages';
import { useAppStore } from '../src/shared/store/appStore';
import { translate } from '../src/shared/i18n/useI18n';
import { loadYamlDocument } from '../src/shared/utils/yaml';
import englishAtlasYaml from '../src/shared/i18n/en-US/atlas.yaml?raw';
import chineseAtlasYaml from '../src/shared/i18n/zh-CN/atlas.yaml?raw';
import { createEmptyAtlas } from '@closure/shared-contracts/atlas';
import {
  conditionProof,
  gate,
  sharedUiChain,
  sharedUiConnectedScopesWorkspace,
  sharedUiWorkspace,
  sourceProof,
} from './atlasSharedUiFixture';

type Chain = ReturnType<typeof sharedUiChain>;
type Result = Record<string, unknown>;
const chains: Chain[] = [];
const holds: ReturnType<typeof gate>[] = [];
let savedLocale: ReturnType<typeof useAppStore.getState>['resolvedLocale'];
let restoreCanvasContext = () => {};

function chain(workspace = sharedUiWorkspace()) {
  const next = sharedUiChain(workspace);
  chains.push(next);
  return next;
}

function held() {
  const next = gate();
  holds.push(next);
  return next;
}

function editor(f: Chain, epoch = 'open-1', locale?: AtlasLocale) {
  return (
    <FluentProvider theme={webLightTheme}>
      <AtlasEditor
        projectId="novel-a"
        projectEpoch={epoch}
        actorId="test-author"
        port={f.port}
        readOnly
        locale={locale}
      />
    </FluentProvider>
  );
}

/** Enumerate actual YAML/API leaves so additions cannot silently escape the
 * bilingual guard. Functions remain leaves and must have an exercised sample. */
function messageLeaves(value: unknown, path = ''): Array<{ path: string; value: unknown }> {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return Object.entries(value).flatMap(([key, child]) =>
      messageLeaves(child, path ? `${path}.${key}` : key),
    );
  }
  return [{ path, value }];
}

const yamlLeaves = {
  'en-US': messageLeaves(loadYamlDocument(englishAtlasYaml)),
  'zh-CN': messageLeaves(loadYamlDocument(chineseAtlasYaml)),
};

const interpolationExamples = {
  'en-US': {
    receiptLabel: 'Applied marker · r17',
    objectLabel: 'Hall marker · Adopted marker',
    linkLabel: 'Open marker: Source marker',
    passageSummary: 'Door marker: Hall marker ↔ Kitchen marker',
    passageForward: 'Door marker: Hall marker → Kitchen marker',
    footerLabel: 'r17 · 3 Selected',
    cameraLabel: '125% / -45°',
    recordCount: 'Showing 2 of 9; enter an ID to load another record.',
  },
  'zh-CN': {
    receiptLabel: 'Applied marker · 修订 17',
    objectLabel: 'Hall marker · Adopted marker',
    linkLabel: 'Open marker：Source marker',
    passageSummary: 'Door marker：Hall marker ↔ Kitchen marker',
    passageForward: 'Door marker：Hall marker → Kitchen marker',
    footerLabel: '修订 17 · 已选中 3 个',
    cameraLabel: '125% / -45°',
    recordCount: '显示 2 / 9 条；可输入 ID 读取其他记录。',
  },
};

beforeEach(() => {
  savedLocale = useAppStore.getState().resolvedLocale;
  useAppStore.setState({ resolvedLocale: 'en-US' });
  // Named DOM-only environment shim: jsdom does not implement a raster canvas.
  // Returning no drawing context leaves route, geometry, editor and shared UI real.
  const canvasContext = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  restoreCanvasContext = () => {
    canvasContext.mockRestore();
  };
});

afterEach(async () => {
  cleanup();
  await act(async () => {
    for (const hold of holds) hold.release.resolve();
    await Promise.resolve();
  });
  for (const f of chains) f.assertNoQueryWrites();
  chains.length = 0;
  holds.length = 0;
  useAppStore.setState({ resolvedLocale: savedLocale });
  restoreCanvasContext();
});

describe('actual shared Atlas UI and bilingual loader', () => {
  it.each(['en-US', 'zh-CN'] as const)(
    'resolves every actual Atlas YAML/API leaf in %s and exercises every interpolation function',
    (locale) => {
      const actualLeaves = messageLeaves(atlasMessages[locale], 'atlas');
      const localYaml = yamlLeaves[locale];
      const keys = (leaves: Array<{ path: string }>) => leaves.map((leaf) => leaf.path).sort();
      // Exact parity detects a missing locale key even when t() would fall back to English.
      expect(keys(yamlLeaves['en-US'])).toEqual(keys(yamlLeaves['zh-CN']));

      const functionYamlCoverage: Record<string, string[]> = {
        'atlas.archiveSourceLabel': ['atlas.archive.sourceLabel'],
        'atlas.archiveBasisLabel': ['atlas.archive.basisLabel'],
        'atlas.archiveSlotLabel': ['atlas.archive.slotLabel'],
        'atlas.archiveNamespaceLabel': ['atlas.archive.namespaceLabel'],
        'atlas.storyTargetLabel': ['atlas.story.targetLabel'],
        'atlas.storyLocationLabel': ['atlas.story.locationLabel'],
        'atlas.storyEventLabel': ['atlas.story.eventLabel'],
        'atlas.storyOrdinalLabel': ['atlas.story.ordinalLabel'],
        'atlas.sourceChoiceLabel': ['atlas.sourceHistory.choiceLabel'],
        'atlas.historyFieldLabel': ['atlas.sourceHistory.fieldLabel'],
        'atlas.historyEntryLabel': ['atlas.sourceHistory.entryLabel'],
        'atlas.historyCountLabel': ['atlas.sourceHistory.countLabel'],
        'atlas.baseImageScopeLabel': ['atlas.baseImage.scopeLabel'],
        'atlas.baseImageSizeLabel': ['atlas.baseImage.sizeLabel'],
        'atlas.baseImagePlacementLabel': ['atlas.baseImage.placementLabel'],
        'atlas.baseImagePointLabel': ['atlas.baseImage.pointLabel'],
        'atlas.generationSummary': ['atlas.generation.summary'],
        'atlas.generationLabel': ['atlas.generation.labelValue'],
        'atlas.generationChangeLabel': ['atlas.generation.changeLabel'],
        'atlas.generationSavedObjectLabel': ['atlas.generation.savedObjectLabel'],
        'atlas.generationConstraintLabel': [
          'atlas.generation.constraintLabel',
          'atlas.generation.constraintDetails.settlement',
          'atlas.generation.constraintDetails.road',
          'atlas.generation.constraintDetails.height',
          'atlas.generation.constraintDetails.forbidden',
        ],
        'atlas.fileSavedLabel': ['atlas.files.savedLabel'],
        'atlas.archivePreviewLabel': ['atlas.files.archivePreviewLabel'],
        'atlas.imagePreviewLabel': ['atlas.files.imagePreviewLabel'],
        'atlas.horizonLabel': [
          'atlas.reading.wholeBook',
          'atlas.reading.before',
          'atlas.reading.through',
          'atlas.reading.horizonLabel',
        ],
        'atlas.timeLabel': ['atlas.reading.unknownTime', 'atlas.reading.actualTime'],
        'atlas.viewpointLabel': [
          'atlas.reading.author',
          'atlas.reading.reader',
          'atlas.reading.character',
        ],
        'atlas.sourceVersionLabel': ['atlas.reading.sourceVersion'],
        'atlas.loadReadingPage': ['atlas.reading.loadPage'],
        'atlas.readingCount': ['atlas.reading.returnedCount'],
        'atlas.beliefFieldLabel': ['atlas.reading.beliefField'],
        'atlas.entryMatchLabel': ['atlas.entryMatchLabel', 'atlas.entryMatchFloorLabel'],
        'atlas.bindingChoiceLabel': ['atlas.bindingChoiceLabel'],
        'atlas.bindingSummaryLabel': ['atlas.bindingSummaryLabel'],
        'atlas.receiptLabel': ['atlas.receiptLabel'],
        'atlas.objectLabel': ['atlas.objectLabel'],
        'atlas.linkLabel': ['atlas.linkLabel'],
        'atlas.passageSummary': ['atlas.passageSummary'],
        'atlas.footerLabel': ['atlas.footerLabel'],
        'atlas.cameraLabel': ['atlas.cameraLabel'],
        'atlas.recordCount': ['atlas.recordCount'],
      };
      const directHostYamlKeys = [
        'atlas.openFromCard',
        'atlas.openFromScene',
        'atlas.workspace.authored',
        'atlas.workspace.authoredHint',
        'atlas.workspace.opening',
        'atlas.workspace.registeredWorkRequired',
        'atlas.workspace.retry',
        'atlas.workspace.unavailable',
      ];
      const directHostYamlPrefixes = [
        'atlas.sandbox.',
        'atlas.viewMode.',
        'atlas.temporal.',
        'atlas.fog.',
        'atlas.onboarding.',
        'atlas.overlays.',
        'atlas.inspector.',
        'atlas.passageEditor.',
        'atlas.evolution.',
        'atlas.syncConflict.',
        'atlas.anchors.',
        'atlas.undercurrent.',
        'atlas.genrePreset.',
        'atlas.visualBackdrop.',
        'atlas.baseImage.extract.',
        'atlas.files.export.',
        'atlasDetail.',
      ];
      const directPrefixedYamlKeys = localYaml
        .map((leaf) => leaf.path)
        .filter((path) => directHostYamlPrefixes.some((prefix) => path.startsWith(prefix)));
      const coveredYamlKeys = Array.from(
        new Set([
          ...directHostYamlKeys,
          ...directPrefixedYamlKeys,
          ...actualLeaves.flatMap((leaf) =>
            typeof leaf.value === 'function'
              ? (functionYamlCoverage[leaf.path] ?? [leaf.path])
              : [leaf.path],
          ),
        ]),
      ).sort();
      expect(coveredYamlKeys).toEqual(keys(localYaml));

      const messages = atlasMessages[locale];
      const calls: Record<string, string | string[]> = {
        'atlas.archiveSourceLabel': messages.archiveSourceLabel('work-a', 5),
        'atlas.archiveBasisLabel': messages.archiveBasisLabel(5, 'zip-1', 'map-1'),
        'atlas.archiveSlotLabel': messages.archiveSlotLabel('Location', 'slot-1'),
        'atlas.archiveNamespaceLabel': messages.archiveNamespaceLabel('ns-a', 1),
        'atlas.storyTargetLabel': messages.storyTargetLabel('Hall', 'objects', 'hall'),
        'atlas.storyLocationLabel': messages.storyLocationLabel('Hall', 'hall', 'ref-1'),
        'atlas.storyEventLabel': messages.storyEventLabel('ep-1', 'ann-1', 'patch-1', '10'),
        'atlas.storyOrdinalLabel': messages.storyOrdinalLabel('dom-1', '10'),
        'atlas.sourceChoiceLabel': messages.sourceChoiceLabel('objects', 'hall', 0, 'ch-1'),
        'atlas.historyFieldLabel': messages.historyFieldLabel('Actor', 'Author'),
        'atlas.historyEntryLabel': messages.historyEntryLabel('edit', 'Author', 'Plan', 3),
        'atlas.historyCountLabel': messages.historyCountLabel(4, 12),
        'atlas.baseImageScopeLabel': messages.baseImageScopeLabel('asset-1', 'frame-1', 'floor-1'),
        'atlas.baseImageSizeLabel': messages.baseImageSizeLabel(800, 600),
        'atlas.baseImagePlacementLabel': messages.baseImagePlacementLabel({
          origin: { x: 1, y: 2 },
          xAxis: { x: 10, y: 0 },
          yAxis: { x: 0, y: 10 },
        } as Parameters<typeof messages.baseImagePlacementLabel>[0]),
        'atlas.baseImagePointLabel': messages.baseImagePointLabel(1),
        'atlas.generationSummary': messages.generationSummary(5, 'v1', 'seed-1'),
        'atlas.generationLabel': messages.generationLabel('Terrain', 'Included'),
        'atlas.generationChangeLabel': messages.generationChangeLabel('put', 'objects', 'hall'),
        'atlas.generationSavedObjectLabel': messages.generationSavedObjectLabel('Hall', 'hall'),
        'atlas.generationConstraintLabel': [
          messages.generationConstraintLabel({
            kind: 'settlement',
            strength: 'hard',
            objectId: 'hall',
            title: 'Hall',
            at: { x: 1, y: 2 },
          }),
          messages.generationConstraintLabel({
            kind: 'road',
            strength: 'preference',
            fromObjectId: 'hall',
            toObjectId: 'gate',
          }),
          messages.generationConstraintLabel({
            kind: 'height',
            strength: 'hard',
            cellX: 2,
            cellY: 3,
            min: 0.2,
            max: 0.8,
          }),
          messages.generationConstraintLabel({
            kind: 'forbidden',
            strength: 'hard',
            bounds: { minX: 0, minY: 0, maxX: 4, maxY: 4 },
          }),
          messages.generationConstraintLabel({
            kind: 'unknown',
            strength: 'preference',
            description: 'Keep harbor open',
          }),
        ],
        'atlas.fileSavedLabel': messages.fileSavedLabel(3, 1024),
        'atlas.archivePreviewLabel': messages.archivePreviewLabel('work-a', 3, 2, 1),
        'atlas.imagePreviewLabel': messages.imagePreviewLabel(800, 600, 2048),
        'atlas.horizonLabel': [
          messages.horizonLabel({ id: 'h-whole', kind: 'whole-book-author-plan' }),
          messages.horizonLabel({
            id: 'h-before',
            kind: 'before-episode',
            episodeId: 'ep-1',
            chapterId: 'ch-1',
            ordinal: 1,
            title: 'Arrival',
          }),
          messages.horizonLabel({
            id: 'h-through',
            kind: 'through-published-episode',
            episodeId: 'ep-1',
            chapterId: 'ch-1',
            ordinal: 1,
            title: 'Arrival',
          }),
        ],
        'atlas.timeLabel': [
          messages.timeLabel({ id: 't-unknown', kind: 'unknown', reason: 'unscheduled' }),
          messages.timeLabel({
            id: 't-actual',
            kind: 'actual-ordinal',
            point: '42',
            ordinalDomainRef: {
              workId: 'w1',
              domainId: 'dom-1',
              revision: 'r1',
              registrationSource: {
                work: { namespace: 'project', workId: 'w1', registryId: 'p1' },
                domain: 'project-document',
                sourceId: 'project.yaml',
                clock: 'project-document-version',
                revision: 'r1',
                contentHash: 'h1',
              },
            },
          }),
        ],
        'atlas.viewpointLabel': [
          messages.viewpointLabel({ id: 'v-author', kind: 'author' }),
          messages.viewpointLabel({ id: 'v-reader', kind: 'reader' }),
          messages.viewpointLabel({
            id: 'v-char',
            kind: 'character',
            cardId: 'c1',
            subjectId: 's1',
            title: 'Mira',
          }),
        ],
        'atlas.sourceVersionLabel': [
          messages.sourceVersionLabel('auth-1', 'src-1', 'r1'),
          messages.sourceVersionLabel('auth-1', 'src-1'),
        ],
        'atlas.loadReadingPage': messages.loadReadingPage('Maps'),
        'atlas.readingCount': messages.readingCount(7),
        'atlas.beliefFieldLabel': messages.beliefFieldLabel('Hall', 'locked'),
        'atlas.entryMatchLabel': [
          messages.entryMatchLabel('Inn', 'Hall'),
          messages.entryMatchLabel('Inn', 'Hall', 'First floor'),
        ],
        'atlas.bindingChoiceLabel': messages.bindingChoiceLabel('Location', 'Hall', 'loc-1'),
        'atlas.bindingSummaryLabel': messages.bindingSummaryLabel('Hall', 'Scene'),
        'atlas.receiptLabel': messages.receiptLabel('Applied marker', 17),
        'atlas.objectLabel': messages.objectLabel('Hall marker', 'Adopted marker'),
        'atlas.linkLabel': messages.linkLabel('Open marker', 'Source marker'),
        'atlas.passageSummary': messages.passageSummary(
          'Door marker',
          'Hall marker',
          'Kitchen marker',
          'bidirectional',
        ),
        'atlas.footerLabel': messages.footerLabel(17, 3),
        'atlas.cameraLabel': messages.cameraLabel(125, -45),
        'atlas.recordCount': messages.recordCount(2, 9),
      };
      const expected = interpolationExamples[locale];
      const vars = {
        project: 'work-a',
        revision: 17,
        zip: 'zip-1',
        mapping: 'map-1',
        kind: 'Door marker',
        id: 'id-1',
        namespace: 'ns-a',
        version: 1,
        title: 'Hall marker',
        collection: 'objects',
        objectId: 'hall',
        referenceId: 'ref-1',
        episodeId: 'ep-1',
        annotationId: 'ann-1',
        patchId: 'patch-1',
        point: 10,
        label: 'Label',
        domain: 'dom-1',
        slot: 0,
        source: 'ch-1',
        value: 'val',
        actor: 'Author',
        intent: 'Plan',
        shown: 2,
        total: 9,
        bytes: 1024,
        maps: 2,
        assets: 1,
        width: 800,
        height: 600,
        episode: 'ep-1',
        chapter: 'ch-1',
        ordinal: 1,
        reason: 'unscheduled',
        card: 'c1',
        subject: 's1',
        authority: 'auth-1',
        location: 'Hall',
        field: 'locked',
        map: 'Inn',
        object: 'Hall',
        floor: 'F1',
        relation: 'Scene',
        status: 'Applied marker',
        state: 'Adopted marker',
        action: 'Open marker',
        target: 'Source marker',
        from: 'Hall marker',
        to: 'Kitchen marker',
        arrow: '↔',
        count: 3,
        zoom: 125,
        rotation: -45,
        changes: 5,
        seed: 'seed-1',
        operation: 'put',
        strength: 'Hard',
        detail: 'Detail',
        x: 1,
        y: 2,
        cellX: 2,
        cellY: 3,
        min: 0,
        max: 1,
        minX: 0,
        minY: 0,
        maxX: 4,
        maxY: 4,
        originX: 1,
        originY: 2,
        xAxisX: 10,
        xAxisY: 0,
        yAxisX: 0,
        yAxisY: 10,
        index: 1,
        asset: 'asset-1',
        frame: 'frame-1',
        page: 'Writing',
        unit: 'km',
        branch: 'branch-a',
        volume: 1,
        summary: 'Bridge burned',
        name: 'Mira',
        character: 'Mira',
        belief: 'Safe',
        actual: 'Blocked',
        locations: 4,
        clues: 2,
        eta: '2h',
        step: 1,
        column: 'Garrison',
        stops: 3,
        place: 'Hall',
        duration: '2h',
        hops: 2,
        exits: 2,
        people: 3,
        route: 'Hall → Gate',
        added: 2,
        updated: 3,
        template: 'Fantasy',
        tiers: 'Realm → City',
        costs: 'Mountain ×2',
        distance: 12,
        mode: 'walk',
        shortcut: 'Ctrl+Z',
        scale: 2,
        size: 64,
      };
      for (const leaf of localYaml) {
        expect(typeof leaf.value, leaf.path).toBe('string');
        expect(String(leaf.value).trim(), leaf.path).not.toBe('');
        expect(leaf.value, leaf.path).not.toBe(leaf.path);
        const translated = translate(locale, leaf.path, vars);
        expect(translated, leaf.path).not.toBe(leaf.path);
        expect(translated, leaf.path).not.toMatch(/\{\w+\}/);
      }
      for (const leaf of actualLeaves) {
        const rawValue = typeof leaf.value === 'function' ? calls[leaf.path] : leaf.value;
        const samples = Array.isArray(rawValue) ? rawValue : [rawValue];
        expect(samples.length, leaf.path).toBeGreaterThan(0);
        for (const value of samples) {
          expect(typeof value, leaf.path).toBe('string');
          expect(value, leaf.path).not.toBe(leaf.path);
          expect(value, leaf.path).not.toMatch(/^atlas\./);
          expect(value, leaf.path).not.toMatch(/\{\w+\}/);
        }
        if (typeof leaf.value === 'function') {
          const key = leaf.path.slice('atlas.'.length);
          if (key in expected) {
            expect(rawValue, leaf.path).toBe(expected[key as keyof typeof expected]);
          }
        } else {
          expect(rawValue, leaf.path).toBe(
            translate(
              locale,
              leaf.path,
              leaf.path === 'atlas.help' ? { shortcut: vars.shortcut } : undefined,
            ),
          );
        }
      }
      expect(
        messages.passageSummary('Door marker', 'Hall marker', 'Kitchen marker', 'forward'),
      ).toBe(expected.passageForward);
    },
  );

  it.each([
    {
      locale: 'en-US',
      store: 'zh-CN',
      loading: 'Loading atlas',
      error: 'Atlas could not be read',
      retry: 'Read latest',
      empty: 'No maps in this atlas',
      initialize: 'Create first map',
    },
    {
      locale: 'zh-CN',
      store: 'en-US',
      loading: '正在读取图册',
      error: '无法读取图册',
      retry: '读取最新版本',
      empty: '图册中还没有地图',
      initialize: '建立第一张地图',
    },
  ] as const)(
    'keeps explicit $locale loading/error/empty labels while the real app store uses $store',
    async (labels) => {
      useAppStore.setState({ resolvedLocale: labels.store });
      const loadingChain = chain();
      const hold = held();
      loadingChain.storage.nextReadGate = hold;
      const loadingView = render(editor(loadingChain, 'explicit-loading', labels.locale));
      await hold.entered.promise;
      expect(screen.getByRole('status', { name: labels.loading })).toHaveAttribute(
        'aria-busy',
        'true',
      );
      expect(useAppStore.getState().resolvedLocale).toBe(labels.store);
      await act(async () => {
        hold.release.resolve();
      });
      await screen.findByRole('button', { name: /^Hall ·/ });
      loadingView.unmount();
      await loadingChain.assertDocumentUnchanged();

      const errorChain = chain();
      errorChain.storage.failReads = 1;
      const errorView = render(editor(errorChain, 'explicit-error', labels.locale));
      await screen.findByText(labels.error);
      expect(errorView.container.querySelector('.closure-panel-error')).not.toBeNull();
      expect(screen.getByRole('button', { name: labels.retry })).toBeEnabled();
      expect(useAppStore.getState().resolvedLocale).toBe(labels.store);
      errorView.unmount();
      await errorChain.assertDocumentUnchanged();

      const empty = createEmptyAtlas('novel-a');
      const emptyChain = chain(empty);
      const emptyView = render(editor(emptyChain, 'explicit-empty', labels.locale));
      await screen.findByRole('group', { name: labels.empty });
      expect(emptyView.container.querySelector('.closure-panel-empty')).not.toBeNull();
      expect(screen.getByRole('button', { name: labels.initialize })).toBeDisabled();
      expect(useAppStore.getState().resolvedLocale).toBe(labels.store);
      expect(loadingChain.queryCalls).toEqual([]);
      expect(errorChain.queryCalls).toEqual([]);
      expect(emptyChain.queryCalls).toEqual([]);
      await emptyChain.assertDocumentUnchanged(empty);
    },
  );

  it('renders real shared loading/header/body surfaces before any query exists', async () => {
    const f = chain();
    const hold = held();
    f.storage.nextReadGate = hold;
    const { container } = render(editor(f));
    await hold.entered.promise;
    expect(screen.getByRole('status', { name: 'Loading atlas' })).toHaveAttribute(
      'aria-busy',
      'true',
    );
    expect(container.querySelector('.closure-panel-loading')).not.toBeNull();
    expect(
      container.querySelector('.closure-panel__header .closure-panel__title'),
    ).toHaveTextContent('World atlas');
    expect(container.querySelector('.closure-panel__body')).not.toBeNull();
    await act(async () => {
      hold.release.resolve();
    });
    await screen.findByRole('button', { name: /^Hall ·/ });
    expect(f.queryCalls).toEqual([]);
    await f.assertDocumentUnchanged();
  });

  it('uses real PanelError retry to recover a repository read failure', async () => {
    const f = chain();
    f.storage.failReads = 1;
    const { container } = render(editor(f));
    await screen.findByText('Atlas could not be read');
    expect(container.querySelector('.closure-panel-error')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Read latest' }));
    await screen.findByRole('button', { name: /^Hall ·/ });
    expect(container.querySelector('.closure-panel-error')).toBeNull();
    await f.assertDocumentUnchanged();
  });

  it('renders the real empty atlas state with its read-only creation action disabled', async () => {
    const empty = createEmptyAtlas('novel-a');
    const f = chain(empty);
    const { container } = render(editor(f));
    await screen.findByText('No maps in this atlas');
    expect(container.querySelector('.closure-panel-empty')).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Create first map' })).toBeDisabled();
    expect(f.queryCalls).toEqual([]);
    await f.assertDocumentUnchanged(empty);
  });

  it('changes live English/Chinese labels and nested YAML values through the actual app store', async () => {
    const f = chain();
    render(editor(f));
    await screen.findByRole('button', { name: /^Hall ·/ });
    expect(translate('en-US', 'atlas.query.statuses.incomplete')).toBe('Incomplete');
    expect(translate('zh-CN', 'atlas.query.statuses.incomplete')).toBe('不完整');
    act(() => useAppStore.setState({ resolvedLocale: 'zh-CN' }));
    await screen.findByRole('button', { name: '撤销' });
    expect(screen.getByRole('button', { name: '重做' })).toBeInTheDocument();
    expect(document.body.textContent).not.toContain('atlas.query.');
    act(() => useAppStore.setState({ resolvedLocale: 'en-US' }));
    await screen.findByRole('button', { name: 'Undo' });
    expect(f.queryCalls).toEqual([]);
    await f.assertDocumentUnchanged();
  });
});

describe('actual mounted AtlasPassageRouteTab and finite AtlasService computation', () => {
  it('computes the authored directed route through AtlasService and preserves scoped partial coverage and source evidence', async () => {
    const f = chain();
    render(editor(f));
    fireEvent.click(await screen.findByRole('button', { name: /^Hall ·/ }));
    fireEvent.click(await screen.findByRole('tab', { name: 'Passages & routes' }));
    const dest = screen.getAllByRole('combobox', { name: 'Destination' }).at(-1)!;
    fireEvent.change(dest, { target: { value: 'backdoor' } });
    fireEvent.click(screen.getByRole('button', { name: 'Highlight shortest route on canvas' }));
    await screen.findByText('Reachable route found');
    expect(screen.getAllByText(/Hall/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Back door/).length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'Undo' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Redo' })).toBeDisabled();

    const scoped = (await f.port.query!(
      'route',
      { projectId: 'novel-a', mapId: 'inn', floorId: 'one', sourceScope: [sourceProof] },
      {
        fromObjectId: 'hall',
        toObjectId: 'backdoor',
        metric: 'hops',
        unit: 'hop',
        searchKind: 'static',
      },
      new AbortController().signal,
    )) as Result;
    expect(f.queryCalls).toHaveLength(1);
    expect(f.queryCalls[0]).toMatchObject({
      kind: 'route',
      input: { fromObjectId: 'hall', toObjectId: 'backdoor', metric: 'hops', unit: 'hop' },
    });
    expect(scoped).toMatchObject({
      status: 'incomplete',
      revision: 0,
      reachable: 'true',
      optimal: false,
      completeness: 'incomplete',
      objectIds: ['hall', 'kitchen', 'backdoor'],
      connectionIds: ['hall-kitchen', 'kitchen-backdoor'],
      total: 2,
      unit: 'hop',
      sourceVersions: [sourceProof],
    });
    expect(scoped.evaluatedScope).toMatchObject({
      projectId: 'novel-a',
      mapId: 'inn',
      floorId: 'one',
      sourceScope: [sourceProof],
    });
    await f.assertDocumentUnchanged();
  });

  it('checks typed geometry with real validators and keeps structural and semantic conclusions separate', async () => {
    const f = chain();
    const geometry = {
      type: 'polyline',
      points: [
        { x: 0, y: 0 },
        { x: 4, y: 3 },
      ],
    };
    const ok = (await f.port.query!(
      'check',
      { projectId: 'novel-a', mapId: 'inn', floorId: 'one' },
      {
        kind: 'object-geometry',
        baseRevision: 0,
        changes: [{ objectId: 'hall', baseVersion: 0, geometry }],
      },
      new AbortController().signal,
    )) as Result;
    expect(ok).toMatchObject({
      status: 'incomplete',
      structural: { status: 'incomplete', geometryStatus: 'satisfied' },
      semanticImpact: { status: 'unknown' },
      completeness: 'incomplete',
    });

    const crossing = {
      type: 'polygon',
      exterior: [
        { x: 0, y: 0 },
        { x: 4, y: 4 },
        { x: 0, y: 4 },
        { x: 4, y: 0 },
      ],
      holes: [],
    };
    const bad = (await f.port.query!(
      'check',
      { projectId: 'novel-a', mapId: 'inn', floorId: 'one' },
      {
        kind: 'object-geometry',
        baseRevision: 0,
        changes: [{ objectId: 'hall', baseVersion: 0, geometry: crossing }],
      },
      new AbortController().signal,
    )) as Result;
    expect(bad).toMatchObject({
      status: 'conflict',
      structural: { status: 'conflict', geometryStatus: 'conflict' },
      semanticImpact: { status: 'unknown' },
    });
    const findings = (bad.structural as { findings: Array<{ code: string; message: string }> })
      .findings;
    expect(findings.length).toBeGreaterThan(0);
    await f.assertDocumentUnchanged();
  });

  it('does not publish an exact duration for a known path in the incomplete map scope', async () => {
    const f = chain();
    const result = (await f.port.query!(
      'route',
      { projectId: 'novel-a', mapId: 'inn', floorId: 'one' },
      {
        fromObjectId: 'hall',
        toObjectId: 'backdoor',
        metric: 'duration',
        unit: 's',
        searchKind: 'static',
      },
      new AbortController().signal,
    )) as Result;
    expect(result).toMatchObject({
      status: 'incomplete',
      reachable: 'true',
      optimal: false,
      durationQualification: 'unresolved',
    });
    expect(result).not.toHaveProperty('total');
    await f.assertDocumentUnchanged();
  });

  it('uses explicit map/project route ranges for authored stairs and cross-map passages', async () => {
    const workspace = sharedUiConnectedScopesWorkspace();
    const f = chain(workspace);
    const upstairs = (await f.port.query!(
      'route',
      { projectId: 'novel-a', mapId: 'inn' },
      {
        fromObjectId: 'hall',
        toObjectId: 'upperLanding',
        metric: 'hops',
        unit: 'hop',
        searchKind: 'static',
      },
      new AbortController().signal,
    )) as Result;
    expect(upstairs).toMatchObject({
      status: 'incomplete',
      reachable: 'true',
      objectIds: ['hall', 'kitchen', 'upperLanding'],
      connectionIds: ['hall-kitchen', 'stairs'],
      total: 2,
      optimal: false,
      evaluatedScope: { projectId: 'novel-a', mapId: 'inn' },
    });

    const annex = (await f.port.query!(
      'route',
      { projectId: 'novel-a' },
      {
        fromObjectId: 'hall',
        toObjectId: 'annexRoom',
        metric: 'hops',
        unit: 'hop',
        searchKind: 'static',
      },
      new AbortController().signal,
    )) as Result;
    expect(annex).toMatchObject({
      status: 'satisfied',
      reachable: 'true',
      objectIds: ['hall', 'kitchen', 'backdoor', 'annexRoom'],
      connectionIds: ['hall-kitchen', 'kitchen-backdoor', 'annexDoor'],
      total: 3,
      optimal: true,
      completeness: 'complete',
      evaluatedScope: { projectId: 'novel-a' },
    });
    await f.assertDocumentUnchanged(workspace);
  });

  it('does not call a proven unreachable duration unresolved', async () => {
    const f = chain();
    const result = (await f.port.query!(
      'route',
      { projectId: 'novel-a' },
      {
        fromObjectId: 'backdoor',
        toObjectId: 'hall',
        metric: 'duration',
        unit: 's',
        searchKind: 'static',
      },
      new AbortController().signal,
    )) as Result;
    expect(result).toMatchObject({
      status: 'satisfied',
      reachable: 'false',
      optimal: true,
      completeness: 'complete',
      metric: 'duration',
    });
    expect(result).not.toHaveProperty('total');
    await f.assertDocumentUnchanged();
  });

  it('keeps an authority-withheld endpoint unknown instead of proving no route', async () => {
    const f = chain();
    f.authority.unavailable.add('backdoor');
    const result = (await f.port.query!(
      'route',
      { projectId: 'novel-a', mapId: 'inn', floorId: 'one' },
      {
        fromObjectId: 'hall',
        toObjectId: 'backdoor',
        metric: 'hops',
        unit: 'hop',
        searchKind: 'static',
      },
      new AbortController().signal,
    )) as Result;
    expect(result).toMatchObject({
      reachable: 'unknown',
      optimal: false,
      completeness: 'incomplete',
    });
    expect(result.diagnostics).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'query-withheld' })]),
    );
    expect(result).not.toHaveProperty('total');
    await f.assertDocumentUnchanged();
  });

  it('uses explicit unknown condition truth without upgrading it to a traversable shortcut', async () => {
    const w = sharedUiWorkspace();
    w.connections.shortcut = {
      ...w.connections['hall-kitchen']!,
      connectionId: 'shortcut',
      destination: { kind: 'object', objectId: 'backdoor' },
      condition: { kind: 'authority', ref: conditionProof },
      duration: { value: 1, unit: 's' },
    };
    const f = chain(w);
    f.authority.conditionValue = 'unknown';
    const result = (await f.port.query!(
      'route',
      { projectId: 'novel-a', mapId: 'inn', floorId: 'one' },
      {
        fromObjectId: 'hall',
        toObjectId: 'backdoor',
        metric: 'hops',
        unit: 'hop',
        searchKind: 'static',
      },
      new AbortController().signal,
    )) as Result;
    expect(result).toMatchObject({
      reachable: 'true',
      optimal: false,
      objectIds: ['hall', 'kitchen', 'backdoor'],
      completeness: 'incomplete',
    });
    expect(result.connectionIds).not.toContain('shortcut');
    expect(result.diagnostics).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'partial-optimality' })]),
    );
    await f.assertDocumentUnchanged(w);
  });

  it.each(['chapterCut', 'storyCut'] as const)(
    'sends actual %s refs to route and check and returns unsupported historical projection',
    async (cut) => {
      const f = chain();
      const authorityScope = {
        [cut]: {
          authority: cut === 'chapterCut' ? 'chapters' : 'story-time',
          id: 'actual-host-ref',
          revision: '9',
        },
      };
      const routeRes = (await f.port.query!(
        'route',
        { projectId: 'novel-a', mapId: 'inn', floorId: 'one', ...authorityScope },
        {
          fromObjectId: 'hall',
          toObjectId: 'backdoor',
          metric: 'hops',
          unit: 'hop',
          searchKind: 'static',
        },
        new AbortController().signal,
      )) as Result;
      expect(routeRes).toMatchObject({
        status: 'unsupported',
        sourceVersions: [],
        completeness: 'incomplete',
        diagnostics: [{ code: 'historical-projection-unsupported' }],
      });
      expect(routeRes).not.toHaveProperty('revision');

      const checkRes = (await f.port.query!(
        'check',
        { projectId: 'novel-a', mapId: 'inn', floorId: 'one', ...authorityScope },
        { kind: 'object-geometry', baseRevision: 0, changes: [] },
        new AbortController().signal,
      )) as Result;
      expect(checkRes).toMatchObject({
        status: 'unsupported',
        sourceVersions: [],
        completeness: 'incomplete',
        diagnostics: [{ code: 'historical-projection-unsupported' }],
      });
      expect(f.authority.calls).toEqual([]);
      await f.assertDocumentUnchanged();
    },
  );

  it('returns stale status when workspace revision changes during qualification and aborts on signal cancellation', async () => {
    const f = chain();
    const hold = held();
    f.authority.nextGate = hold;
    const pending = f.port.query!(
      'route',
      { projectId: 'novel-a', mapId: 'inn', floorId: 'one' },
      {
        fromObjectId: 'hall',
        toObjectId: 'backdoor',
        metric: 'hops',
        unit: 'hop',
        searchKind: 'static',
      },
      new AbortController().signal,
    ) as Promise<Result>;
    await hold.entered.promise;
    const next = sharedUiWorkspace();
    next.revision = 1;
    f.replaceDocument(next);
    hold.release.resolve();
    const stale = await pending;
    expect(stale.status).toBe('stale');

    const abortHold = held();
    f.authority.nextGate = abortHold;
    const controller = new AbortController();
    const cancelled = f.port.query!(
      'route',
      { projectId: 'novel-a', mapId: 'inn', floorId: 'one' },
      {
        fromObjectId: 'hall',
        toObjectId: 'backdoor',
        metric: 'hops',
        unit: 'hop',
        searchKind: 'static',
      },
      controller.signal,
    );
    await abortHold.entered.promise;
    controller.abort();
    abortHold.release.resolve();
    await cancelled;
    expect(f.queryCalls.at(-1)!.signal!.aborted).toBe(true);
  });
});
