import { useMemo } from 'react';
import { translate, useI18n } from '../../shared/i18n/useI18n';
import { formatShortcut } from '../../shared/platform/macosShortcuts';
import { useAppStore } from '../../shared/store/appStore';
import type {
  AtlasHorizonMember,
  AtlasTimeMember,
  AtlasViewpointMember,
} from '@closure/shared-contracts/contracts/atlas-workspace';
import type { BaseImagePlacementV1, GenerationConstraint } from '@closure/shared-contracts/atlas';

export type AtlasLocale = 'en-US' | 'zh-CN';
type Translator = ReturnType<typeof useI18n>['t'];
type TranslatedKeys<T extends readonly string[]> = { [Key in T[number]]: string };
const storyKeys = [
  'title',
  'help',
  'target',
  'chooseTarget',
  'loadLocations',
  'loadingLocations',
  'location',
  'chooseLocation',
  'incompleteLocations',
  'loadEvents',
  'loading',
  'error',
  'stale',
  'empty',
  'incomplete',
  'event',
  'chooseEvent',
  'more',
  'ordinal',
  'field',
  'chooseField',
  'after',
  'remove',
  'intent',
  'review',
  'save',
  'invalid',
  'abandon',
  'abandonHint',
  'storageError',
] as const;
const archiveKeys = [
  'title',
  'help',
  'review',
  'reload',
  'loading',
  'stale',
  'mode',
  'chooseMode',
  'sameProject',
  'copySpatial',
  'slots',
  'incomplete',
  'choose',
  'source',
  'target',
  'unbound',
  'authority',
  'location',
  'scene',
  'binding',
  'namespace',
  'pointer',
  'collision',
  'empty',
  'moreSlots',
  'options',
  'optionsHelp',
  'loadOptions',
  'moreOptions',
  'incompleteOptions',
  'apply',
  'retryUnavailable',
  'abandonHint',
  'abandon',
  'storageError',
] as const;

const sourceHistoryKeys = [
  'title',
  'sources',
  'savedOnly',
  'choice',
  'choose',
  'open',
  'empty',
  'hostUnavailable',
  'loading',
  'cancel',
  'cancelled',
  'error',
  'opened',
  'operation',
  'latestReceipt',
  'noHistory',
  'detail',
  'before',
  'after',
  'newer',
  'older',
  'previousChanges',
  'nextChanges',
  'valueBounded',
  'storyChanges',
  'archiveMetadata',
  'archiveChanges',
] as const;
const sourceReasonKeys = [
  'invalid-request',
  'map-revision-changed',
  'entity-missing',
  'entity-version-changed',
  'source-missing',
  'unsupported-authority',
  'invalid-source-ref',
  'work-mismatch',
  'unsupported-domain',
  'source-stale',
  'source-unverified',
  'source-unavailable',
  'source-changed',
  'author-read-unavailable',
  'native-authority-unavailable',
  'navigation-unavailable',
] as const;
const sourceRouteReasonKeys = [
  'project-changed',
  'open-manuscript-differs',
  'route-unavailable',
] as const;
const historyActorKeys = ['author', 'ai', 'generator', 'import'] as const;

const fileKeys = [
  'title',
  'saveArchive',
  'openArchive',
  'chooseImage',
  'savePng',
  'pending',
  'viewportHint',
  'cancelled',
  'rejected',
  'writeCompleted',
  'unknown',
  'checkedDestination',
  'preview',
  'needsMapping',
  'digest',
  'imageAlt',
  'archiveNotApplied',
  'imageNotApplied',
  'discardPreview',
  'canvasUnavailable',
  'canvasChanged',
  'adoptionTitle',
  'replacement',
  'adoptImage',
  'retryUnavailable',
  'recoveryUnavailable',
  'abandonPending',
  'abandonHint',
] as const;
const baseImageKeys = [
  'title',
  'loading',
  'needsMapping',
  'paintPending',
  'ready',
  'error',
  'retry',
  'noMetric',
  'inactive',
  'pngPending',
  'mode',
  'chooseMode',
  'keep',
  'remap',
  'pixelX',
  'pixelY',
  'planeX',
  'planeY',
  'stale',
  'rebase',
  'invalid',
  'apply',
  'cancel',
] as const;
const generationKeys = [
  'title',
  'help',
  'targetUnavailable',
  'version',
  'template',
  'chooseTemplate',
  'width',
  'height',
  'cellSize',
  'originX',
  'originY',
  'waterLevel',
  'settlementCount',
  'riverCount',
  'regionCount',
  'idPrefix',
  'local',
  'minX',
  'minY',
  'maxX',
  'maxY',
  'constraints',
  'constraintKind',
  'strength',
  'hard',
  'preference',
  'cellX',
  'cellY',
  'min',
  'max',
  'objectId',
  'fromObjectId',
  'toObjectId',
  'chooseSettlement',
  'description',
  'addConstraint',
  'removeConstraint',
  'includeSources',
  'cancel',
  'unknown',
  'replay',
  'completedStages',
  'included',
  'notIncluded',
  'changes',
] as const;
const generationStageKeys = [
  'validate',
  'terrain',
  'water',
  'rivers',
  'settlements',
  'roads',
  'regions',
  'candidate',
] as const;
const generationCoverageKeys = [
  'terrain',
  'water',
  'rivers',
  'settlements',
  'roads',
  'regions',
] as const;
const generationKindKeys = ['height', 'settlement', 'forbidden', 'road', 'unknown'] as const;
const generationStatusKeys = ['ready', 'conflict', 'unknown', 'cancelled', 'unsupported'] as const;
const generationTemplateKeys = ['fantasy', 'modern', 'game'] as const;

const messageKeys = [
  'deliveryWarnings',
  'outcomeUnknown',
  'originalNotFound',
  'reconcileOutcome',
  'retryEdit',
  'rebuild',
  'saveBeforeGenerate',
  'staleDraft',
  'staleGeometry',
  'latestRecord',
  'rebaseDraft',
  'rebaseGeometry',
  'records',
  'recordCollection',
  'recordId',
  'recordJson',
  'existingRecord',
  'chooseRecord',
  'loadRecord',
  'newRecord',
  'saveRecord',
  'removeRecord',
  'recordBounded',
  'adoptionUnavailable',
  'editPassage',
  'updatePassage',
  'newPassage',
  'chooseDestination',
  'unknownDestination',
  'title',
  'initialize',
  'loading',
  'retry',
  'empty',
  'error',
  'saveError',
  'readBackError',
  'invalid',
  'readonly',
  'objects',
  'map',
  'properties',
  'maps',
  'layers',
  'floor',
  'mapScope',
  'selection',
  'multi',
  'name',
  'label',
  'geometry',
  'raw',
  'apply',
  'applyRaw',
  'dx',
  'dy',
  'move',
  'undo',
  'redo',
  'generate',
  'generating',
  'seed',
  'adopt',
  'discard',
  'candidate',
  'candidateStale',
  'finish',
  'clear',
  'x',
  'y',
  'addPoint',
  'points',
  'ring',
  'vertex',
  'applyVertex',
  'brush',
  'radius',
  'brushApply',
  'details',
  'source',
  'submap',
  'connection',
  'connectTo',
  'passage',
  'direction',
  'condition',
  'connect',
  'removeConnection',
  'remove',
  'zoom',
  'rotation',
  'fit',
  'locate',
  'scaleUnknown',
  'scaleKnown',
  'noSelection',
  'pending',
  'applied',
  'no-op',
  'conflict',
  'rejected',
  'failed',
  'cancelled',
  'pending_external',
  'unavailable',
  'noObjects',
  'newLayer',
  'addLayer',
  'newMap',
  'addMap',
  'newFloor',
  'addFloor',
  'visible',
  'locked',
  'sourceEmpty',
  'annotations',
  'history',
  'plan',
  'adopted',
  'story_change',
  'intent',
  'design_revision',
  'boundName',
  'canvas',
  'help',
] as const;

const recordCollectionsKeys = [
  'domains',
  'frames',
  'floors',
  'objects',
  'connections',
  'maps',
  'layers',
  'features',
  'bindings',
  'assets',
] as const;

const directionsKeys = ['bidirectional', 'forward'] as const;

const passageKindsKeys = ['door', 'stairs', 'road', 'path', 'teleport', 'portal'] as const;

const toolKeys = [
  'select',
  'pan',
  'point',
  'polyline',
  'polygon',
  'hole',
  'vertex',
  'terrain',
  'label',
  'stroke',
] as const;

const queryKeys = [
  'title',
  'readOnly',
  'kind',
  'from',
  'to',
  'scope',
  'designRevision',
  'scopeInput',
  'scopeHelp',
  'destination',
  'chooseDestination',
  'metric',
  'hops',
  'distance',
  'duration',
  'cost',
  'unit',
  'geometryProposal',
  'geometryHelp',
  'runRoute',
  'runCheck',
  'cancel',
  'retry',
  'loading',
  'idleTitle',
  'idleBody',
  'unavailableTitle',
  'unavailableBody',
  'errorTitle',
  'errorBody',
  'invalidInput',
  'cancelled',
  'result',
  'status',
  'completeness',
  'complete',
  'incomplete',
  'partial',
  'reachable',
  'reachableTrue',
  'reachableFalse',
  'reachableUnknown',
  'optimal',
  'optimalTrue',
  'optimalUnknown',
  'total',
  'durationUnresolved',
  'partialWarning',
  'revision',
  'sourceVersions',
  'structural',
  'semanticImpact',
  'diagnostics',
  'details',
  'routeRange',
  'rangeFloor',
  'rangeMap',
  'rangeProject',
  'geometryDraftStale',
  'resetGeometryProposal',
  'structuralFindings',
  'routePath',
  'routeConnections',
  'routeConnection',
  'checkPartialWarning',
  'foundPathTotal',
] as const;

const queryKindKeys = ['route', 'check'] as const;

const entryKeys = [
  'loading',
  'ready',
  'ambiguous',
  'unmapped',
  'missing',
  'error',
  'stale',
  'choose',
] as const;
const bindingKeys = [
  'title',
  'search',
  'searchAction',
  'loading',
  'error',
  'target',
  'choose',
  'empty',
  'incomplete',
  'more',
  'relation',
  'add',
  'remove',
  'location',
  'scene',
  'unlinkLocation',
  'unbindFirst',
] as const;
const readingKeys = [
  'title',
  'mode',
  'help',
  'unavailable',
  'loadingOptions',
  'error',
  'horizon',
  'chooseHorizon',
  'time',
  'chooseTime',
  'viewpoint',
  'chooseViewpoint',
  'includePlans',
  'includeCandidates',
  'read',
  'refreshOptions',
  'loading',
  'result',
  'readonly',
  'partial',
  'limit',
  'map',
  'chooseMap',
  'canvas',
  'visibleObjects',
  'chooseObject',
  'scene',
  'sceneResult',
  'knowledge',
  'nextScene',
  'beliefs',
  'beliefHelp',
  'belief',
  'beliefDomain',
] as const;

const queryStatusKeys = [
  'satisfied',
  'conflict',
  'unknown',
  'stale',
  'unsupported',
  'incomplete',
] as const;

export type AtlasMessages = TranslatedKeys<typeof messageKeys> & {
  archive: TranslatedKeys<typeof archiveKeys>;
  archiveSourceLabel(project: string, revision: number): string;
  archiveBasisLabel(revision: number, zip: string, mapping: string): string;
  archiveSlotLabel(kind: string, id: string): string;
  archiveNamespaceLabel(namespace: string, version: number): string;
  story: TranslatedKeys<typeof storyKeys>;
  storyTargetLabel(title: string, collection: string, id: string): string;
  storyLocationLabel(title: string, objectId: string, referenceId: string): string;
  storyEventLabel(episodeId: string, annotationId: string, patchId: string, point: string): string;
  storyOrdinalLabel(domain: string, point: string): string;
  sourceHistory: TranslatedKeys<typeof sourceHistoryKeys> & {
    reasons: TranslatedKeys<typeof sourceReasonKeys>;
    routeReasons: TranslatedKeys<typeof sourceRouteReasonKeys>;
    actors: TranslatedKeys<typeof historyActorKeys>;
  };
  sourceChoiceLabel(collection: string, id: string, slot: number, source: string): string;
  historyFieldLabel(label: string, value: string): string;
  historyEntryLabel(kind: string, actor: string, intent: string, revision: number): string;
  historyCountLabel(shown: number, total: number): string;
  baseImage: TranslatedKeys<typeof baseImageKeys>;
  baseImageScopeLabel(asset: string, frame: string, floor: string): string;
  baseImageSizeLabel(width: number, height: number): string;
  baseImagePlacementLabel(placement: BaseImagePlacementV1): string;
  baseImagePointLabel(index: number): string;
  generation: TranslatedKeys<typeof generationKeys> & {
    stages: TranslatedKeys<typeof generationStageKeys>;
    coverage: TranslatedKeys<typeof generationCoverageKeys>;
    kinds: TranslatedKeys<typeof generationKindKeys>;
    status: TranslatedKeys<typeof generationStatusKeys>;
    templates: TranslatedKeys<typeof generationTemplateKeys>;
  };
  generationSummary(changes: number, version: string, seed: string): string;
  generationLabel(label: string, value: string): string;
  generationChangeLabel(operation: string, collection: string, id: string): string;
  generationSavedObjectLabel(title: string, id: string): string;
  generationConstraintLabel(constraint: GenerationConstraint): string;
  files: TranslatedKeys<typeof fileKeys>;
  fileSavedLabel(revision: number, bytes: number): string;
  archivePreviewLabel(project: string, revision: number, maps: number, assets: number): string;
  imagePreviewLabel(width: number, height: number, bytes: number): string;
  reading: TranslatedKeys<typeof readingKeys>;
  horizonLabel(member: AtlasHorizonMember): string;
  timeLabel(member: AtlasTimeMember): string;
  viewpointLabel(member: AtlasViewpointMember): string;
  sourceVersionLabel(authority: string, id: string, revision?: string): string;
  loadReadingPage(collection: string): string;
  readingCount(count: number): string;
  beliefFieldLabel(location: string, field: string): string;
  entryMatchLabel(map: string, object: string, floor?: string): string;
  bindingChoiceLabel(kind: string, title: string, id: string): string;
  bindingSummaryLabel(title: string, relation: string): string;
  entry: TranslatedKeys<typeof entryKeys>;
  binding: TranslatedKeys<typeof bindingKeys>;
  receiptLabel(status: string, revision: number): string;
  objectLabel(title: string, state: string): string;
  linkLabel(action: string, target: string): string;
  passageSummary(
    kind: string,
    from: string,
    to: string,
    direction: 'forward' | 'bidirectional',
  ): string;
  footerLabel(revision: number, count: number): string;
  cameraLabel(zoom: number, rotation: number): string;
  recordCount(shown: number, total: number): string;
  recordCollections: TranslatedKeys<typeof recordCollectionsKeys>;
  directions: TranslatedKeys<typeof directionsKeys>;
  passageKinds: TranslatedKeys<typeof passageKindsKeys>;
  tool: TranslatedKeys<typeof toolKeys>;
  query: TranslatedKeys<typeof queryKeys> & {
    kinds: TranslatedKeys<typeof queryKindKeys>;
    statuses: TranslatedKeys<typeof queryStatusKeys>;
  };
};

function translatedKeys<const T extends readonly string[]>(
  t: Translator,
  prefix: string,
  keys: T,
): TranslatedKeys<T> {
  // Every returned property comes from this closed key list and the real locale loader.
  return Object.fromEntries(keys.map((key) => [key, t(`${prefix}.${key}`)])) as TranslatedKeys<T>;
}

function createAtlasMessages(t: Translator): AtlasMessages {
  return {
    ...translatedKeys(t, 'atlas', messageKeys),
    get help() {
      return t('atlas.help', { shortcut: formatShortcut({ mod: true, key: 'Z' }) });
    },
    archive: translatedKeys(t, 'atlas.archive', archiveKeys),
    archiveSourceLabel: (project, revision) =>
      t('atlas.archive.sourceLabel', { project, revision }),
    archiveBasisLabel: (revision, zip, mapping) =>
      t('atlas.archive.basisLabel', { revision, zip, mapping }),
    archiveSlotLabel: (kind, id) => t('atlas.archive.slotLabel', { kind, id }),
    archiveNamespaceLabel: (namespace, version) =>
      t('atlas.archive.namespaceLabel', { namespace, version }),
    story: translatedKeys(t, 'atlas.story', storyKeys),
    storyTargetLabel: (title, collection, id) =>
      t('atlas.story.targetLabel', { title, collection, id }),
    storyLocationLabel: (title, objectId, referenceId) =>
      t('atlas.story.locationLabel', { title, objectId, referenceId }),
    storyEventLabel: (episodeId, annotationId, patchId, point) =>
      t('atlas.story.eventLabel', { episodeId, annotationId, patchId, point }),
    storyOrdinalLabel: (domain, point) =>
      t('atlas.story.ordinalLabel', { label: t('atlas.story.ordinal'), domain, point }),
    sourceHistory: {
      ...translatedKeys(t, 'atlas.sourceHistory', sourceHistoryKeys),
      reasons: translatedKeys(t, 'atlas.sourceHistory.reasons', sourceReasonKeys),
      routeReasons: translatedKeys(t, 'atlas.sourceHistory.routeReasons', sourceRouteReasonKeys),
      actors: translatedKeys(t, 'atlas.sourceHistory.actors', historyActorKeys),
    },
    sourceChoiceLabel: (collection, id, slot, source) =>
      t('atlas.sourceHistory.choiceLabel', { collection, id, slot, source }),
    historyFieldLabel: (label, value) => t('atlas.sourceHistory.fieldLabel', { label, value }),
    historyEntryLabel: (kind, actor, intent, revision) =>
      t('atlas.sourceHistory.entryLabel', { kind, actor, intent, revision }),
    historyCountLabel: (shown, total) => t('atlas.sourceHistory.countLabel', { shown, total }),
    baseImage: translatedKeys(t, 'atlas.baseImage', baseImageKeys),
    baseImageScopeLabel: (asset, frame, floor) =>
      t('atlas.baseImage.scopeLabel', { asset, frame, floor }),
    baseImageSizeLabel: (width, height) => t('atlas.baseImage.sizeLabel', { width, height }),
    baseImagePlacementLabel: (placement) =>
      t('atlas.baseImage.placementLabel', {
        originX: placement.origin.x,
        originY: placement.origin.y,
        xAxisX: placement.xAxis.x,
        xAxisY: placement.xAxis.y,
        yAxisX: placement.yAxis.x,
        yAxisY: placement.yAxis.y,
      }),
    baseImagePointLabel: (index) => t('atlas.baseImage.pointLabel', { index }),
    generation: {
      ...translatedKeys(t, 'atlas.generation', generationKeys),
      stages: translatedKeys(t, 'atlas.generation.stages', generationStageKeys),
      coverage: translatedKeys(t, 'atlas.generation.coverage', generationCoverageKeys),
      kinds: translatedKeys(t, 'atlas.generation.kinds', generationKindKeys),
      status: translatedKeys(t, 'atlas.generation.status', generationStatusKeys),
      templates: translatedKeys(t, 'atlas.generation.templates', generationTemplateKeys),
    },
    generationSummary: (changes, version, seed) =>
      t('atlas.generation.summary', { changes, version, seed }),
    generationLabel: (label, value) => t('atlas.generation.labelValue', { label, value }),
    generationChangeLabel: (operation, collection, id) =>
      t('atlas.generation.changeLabel', { operation, collection, id }),
    generationSavedObjectLabel: (title, id) =>
      t('atlas.generation.savedObjectLabel', { title, id }),
    generationConstraintLabel: (constraint) => {
      const detail =
        constraint.kind === 'unknown'
          ? constraint.description
          : constraint.kind === 'settlement'
            ? t('atlas.generation.constraintDetails.settlement', {
                title: constraint.title,
                x: constraint.at.x,
                y: constraint.at.y,
              })
            : constraint.kind === 'road'
              ? t('atlas.generation.constraintDetails.road', {
                  from: constraint.fromObjectId,
                  to: constraint.toObjectId,
                })
              : constraint.kind === 'height'
                ? t('atlas.generation.constraintDetails.height', {
                    cellX: constraint.cellX,
                    cellY: constraint.cellY,
                    min: constraint.min,
                    max: constraint.max,
                  })
                : t('atlas.generation.constraintDetails.forbidden', {
                    minX: constraint.bounds.minX,
                    minY: constraint.bounds.minY,
                    maxX: constraint.bounds.maxX,
                    maxY: constraint.bounds.maxY,
                  });
      return t('atlas.generation.constraintLabel', {
        kind: t(`atlas.generation.kinds.${constraint.kind}`),
        strength: t(
          constraint.strength === 'hard' ? 'atlas.generation.hard' : 'atlas.generation.preference',
        ),
        detail,
      });
    },
    files: translatedKeys(t, 'atlas.files', fileKeys),
    fileSavedLabel: (revision, bytes) => t('atlas.files.savedLabel', { revision, bytes }),
    archivePreviewLabel: (project, revision, maps, assets) =>
      t('atlas.files.archivePreviewLabel', { project, revision, maps, assets }),
    imagePreviewLabel: (width, height, bytes) =>
      t('atlas.files.imagePreviewLabel', { width, height, bytes }),
    reading: translatedKeys(t, 'atlas.reading', readingKeys),
    horizonLabel: (member) =>
      member.kind === 'whole-book-author-plan'
        ? t('atlas.reading.wholeBook')
        : t('atlas.reading.horizonLabel', {
            kind: t(
              member.kind === 'before-episode' ? 'atlas.reading.before' : 'atlas.reading.through',
            ),
            title: member.title ?? member.episodeId,
            episode: member.episodeId,
            chapter: member.chapterId,
            ordinal: member.ordinal,
          }),
    timeLabel: (member) =>
      member.kind === 'unknown'
        ? t('atlas.reading.unknownTime', { reason: member.reason })
        : t('atlas.reading.actualTime', {
            domain: member.ordinalDomainRef.domainId,
            point: member.point,
          }),
    viewpointLabel: (member) =>
      member.kind === 'character'
        ? t('atlas.reading.character', {
            title: member.title ?? member.cardId,
            card: member.cardId,
            subject: member.subjectId,
          })
        : t(member.kind === 'author' ? 'atlas.reading.author' : 'atlas.reading.reader'),
    sourceVersionLabel: (authority, id, revision) =>
      t('atlas.reading.sourceVersion', {
        authority,
        id,
        revision: revision ?? t('atlas.query.statuses.unknown'),
      }),
    loadReadingPage: (collection) => t('atlas.reading.loadPage', { collection }),
    readingCount: (count) => t('atlas.reading.returnedCount', { count }),
    beliefFieldLabel: (location, field) => t('atlas.reading.beliefField', { location, field }),
    entryMatchLabel: (map, object, floor) =>
      t(floor ? 'atlas.entryMatchFloorLabel' : 'atlas.entryMatchLabel', {
        map,
        object,
        floor: floor ?? '',
      }),
    bindingChoiceLabel: (kind, title, id) => t('atlas.bindingChoiceLabel', { kind, title, id }),
    bindingSummaryLabel: (title, relation) => t('atlas.bindingSummaryLabel', { title, relation }),
    entry: translatedKeys(t, 'atlas.entry', entryKeys),
    binding: translatedKeys(t, 'atlas.binding', bindingKeys),
    receiptLabel: (status, revision) => t('atlas.receiptLabel', { status, revision }),
    objectLabel: (title, state) => t('atlas.objectLabel', { title, state }),
    linkLabel: (action, target) => t('atlas.linkLabel', { action, target }),
    passageSummary: (kind, from, to, direction) =>
      t('atlas.passageSummary', {
        kind,
        from,
        to,
        arrow: direction === 'bidirectional' ? '↔' : '→',
      }),
    footerLabel: (revision, count) => t('atlas.footerLabel', { revision, count }),
    cameraLabel: (zoom, rotation) => t('atlas.cameraLabel', { zoom, rotation }),
    recordCount: (shown, total) => t('atlas.recordCount', { shown, total }),
    recordCollections: translatedKeys(t, 'atlas.recordCollections', recordCollectionsKeys),
    directions: translatedKeys(t, 'atlas.directions', directionsKeys),
    passageKinds: translatedKeys(t, 'atlas.passageKinds', passageKindsKeys),
    tool: translatedKeys(t, 'atlas.tool', toolKeys),
    query: {
      ...translatedKeys(t, 'atlas.query', queryKeys),
      kinds: translatedKeys(t, 'atlas.query.kinds', queryKindKeys),
      statuses: translatedKeys(t, 'atlas.query.statuses', queryStatusKeys),
    },
  };
}

/** Atlas follows the application locale unless its host explicitly selects one. */
export function useAtlasMessages(locale?: AtlasLocale): AtlasMessages {
  const resolvedLocale = useAppStore((state) => state.resolvedLocale);
  const { t } = useI18n(locale ?? resolvedLocale);
  return useMemo(() => createAtlasMessages(t), [t]);
}

/** Non-hook compatibility uses the same YAML translator as the application. */
export const atlasMessages: Record<AtlasLocale, AtlasMessages> = {
  'en-US': createAtlasMessages((key, vars) => translate('en-US', key, vars)),
  'zh-CN': createAtlasMessages((key, vars) => translate('zh-CN', key, vars)),
};
