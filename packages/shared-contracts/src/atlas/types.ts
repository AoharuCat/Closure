/** Atlas v1: JSON-only durable data. Source, time and knowledge authorities remain host-owned. */
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };
export interface AuthorityRef {
  authority: string;
  id: string;
  revision?: string;
  payload?: JsonValue;
}
export interface NamespacedExtension {
  namespace: string;
  schemaVersion: number;
  payload: JsonValue;
}
export type DecimalString = string;
export interface Point2 {
  x: number;
  y: number;
}
export interface Bounds2 {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}
export type Geometry2 =
  | { type: 'point'; point: Point2 }
  | { type: 'polyline'; points: Point2[] }
  | { type: 'polygon'; exterior: Point2[]; holes: Point2[][] }
  | {
      type: 'terrain';
      width: number;
      height: number;
      origin: Point2;
      cellSize: number;
      values: number[];
      waterLevel?: number;
    };
export interface Placement3 {
  domainId: string;
  frameId: string;
  components: [DecimalString, DecimalString, DecimalString];
  unit: string;
  precision: string;
  timeRef?: AuthorityRef;
}
export interface CapabilitySet {
  read: boolean;
  write: boolean;
  compute: string[];
  generate: string[];
  render: string[];
}
export interface EntityBase {
  version: number;
  extensions?: NamespacedExtension[];
}
export interface SpatialDomain extends EntityBase {
  domainId: string;
  title: string;
  geometryKind: 'plane' | 'local3d' | 'topology';
  dimension: 2 | 3;
  capabilities: CapabilitySet;
  ruleRefs: AuthorityRef[];
}
export interface ReferenceFrame extends EntityBase {
  frameId: string;
  domainId: string;
  parentFrameId?: string;
  spaceKind: 'schematic' | 'image-pixels' | 'metric';
  unit: string | null;
  precision: string;
  transform?: {
    schemaVersion: 1;
    translation: [DecimalString, DecimalString, DecimalString];
    rotation: [DecimalString, DecimalString, DecimalString];
    scale: [DecimalString, DecimalString, DecimalString];
  };
  trajectoryRef?: AuthorityRef;
  timeRef?: AuthorityRef;
}
export interface Floor extends EntityBase {
  floorId: string;
  title: string;
  domainId: string;
  frameId: string;
  order: number;
  buildingObjectId?: string;
}
export type Adoption = 'adopted' | 'candidate' | 'plan' | 'story_change';
export interface AuthorLock {
  ownerId: string;
  reason: string;
}
export interface SpatialObject extends EntityBase {
  objectId: string;
  kind:
    | 'region'
    | 'terrain'
    | 'water'
    | 'river'
    | 'road'
    | 'settlement'
    | 'building'
    | 'room'
    | 'door'
    | 'stairs'
    | 'landmark'
    | 'annotation';
  title: string;
  locationId?: string;
  domainId: string;
  frameId?: string;
  floorId?: string;
  parentObjectId?: string;
  geometry?: Geometry2;
  placement?: Placement3;
  sourceRefs: AuthorityRef[];
  adoption: Adoption;
  validityRef?: AuthorityRef;
  eventRef?: AuthorityRef;
  locks?: AuthorLock[];
  authored?: boolean;
  properties?: { [key: string]: JsonValue };
}
export type TruthValue = 'true' | 'false' | 'unknown';
export type Condition =
  | { kind: 'constant'; value: TruthValue }
  | { kind: 'predicate'; key: string; expected: JsonValue }
  | { kind: 'all' | 'any'; conditions: Condition[] }
  | { kind: 'not'; condition: Condition }
  | { kind: 'authority'; ref: AuthorityRef }
  | { kind: 'unsupported'; rule: string; ref?: AuthorityRef };
export interface Quantity {
  value: number;
  unit: string;
}
export interface Connection extends EntityBase {
  connectionId: string;
  from: { objectId: string };
  destination:
    | { kind: 'object'; objectId: string }
    | { kind: 'unknown' }
    | { kind: 'rule'; ref: AuthorityRef };
  direction: 'forward' | 'bidirectional';
  passageKind: 'door' | 'stairs' | 'road' | 'path' | 'teleport' | 'portal';
  condition?: Condition;
  distance?: Quantity;
  duration?: Quantity;
  cost?: Quantity;
  sourceRefs: AuthorityRef[];
  adoption: Adoption;
  validityRef?: AuthorityRef;
  locks?: AuthorLock[];
  authored?: boolean;
}
/** Image corners in the explicit map plane; decoded pixel dimensions remain a byte-reader result. */
export interface BaseImagePlacementV1 {
  schemaVersion: 1;
  frameId: string;
  floorId?: string;
  origin: Point2;
  xAxis: Point2;
  yAxis: Point2;
}
export interface MapDocument extends EntityBase {
  mapId: string;
  title: string;
  domainId: string;
  viewKind: 'region' | 'floor' | 'topology';
  frameId?: string;
  floorId?: string;
  submapLinks: { objectId: string; mapId: string }[];
  baseImageRef?: string;
  baseImagePlacement?: BaseImagePlacementV1;
}
export interface MapLayer extends EntityBase {
  layerId: string;
  mapId: string;
  title: string;
  order: number;
  visible: boolean;
  locked: boolean;
}
export interface MapFeature extends EntityBase {
  featureId: string;
  mapId: string;
  layerId: string;
  objectId?: string;
  floorId?: string;
  presentation: {
    position?: Point2;
    color?: string;
    label?: string;
    hidden?: boolean;
    geometry?: Geometry2;
  };
  annotation?: string;
}
export interface SpatialBinding extends EntityBase {
  bindingId: string;
  objectId: string;
  targetKind: 'location' | 'scene' | 'source' | 'setting' | 'event' | 'relation';
  target: AuthorityRef;
  relationKind: string;
}
export interface AssetRef extends EntityBase {
  assetId: string;
  relativePath: string;
  mediaType: 'image/png' | 'image/jpeg';
  contentDigest: string;
  byteSize: number;
  origin: string;
  license?: string;
}
export interface StarExtensionV1 {
  namespace: 'closure:star';
  schemaVersion: 1;
  payload: {
    trajectoryRef?: AuthorityRef;
    dockingRef?: AuthorityRef;
    communicationRuleRef?: AuthorityRef;
    localFrameId?: string;
  };
}
export interface TerrainDerivedExtensionV1 {
  namespace: 'closure:terrain-derived';
  schemaVersion: 1;
  payload: { terrainObjectId: string; terrainFingerprint: string };
}
export interface BackroomExtensionV1 {
  namespace: 'closure:backroom';
  schemaVersion: 1;
  payload: {
    entryRuleRef?: AuthorityRef;
    stateRuleRef?: AuthorityRef;
    transition?: {
      rotationDegrees?: DecimalString;
      scale?: DecimalString;
      destinationRuleRef?: AuthorityRef;
    };
    reversible: boolean;
  };
}
export type SpatialFogVisibility = 'public' | 'rumored' | 'secret_author_only';
export interface SpatialFogExtensionV1 {
  namespace: 'closure:spatial-fog';
  schemaVersion: 1;
  payload: {
    defaultVisibility: SpatialFogVisibility;
    discoveredByCharacterIds?: string[];
    readerUnlockedAtEpisodeId?: string;
    surfaceFacadeTitle?: string;
    surfaceFacadeNote?: string;
    linkedPromiseId?: string;
    linkedInfoReleaseEntryId?: string;
  };
}
export type TerritoryControlStatus = 'controlled' | 'contested' | 'besieged' | 'fallen' | 'ruins';
export interface NarrativeSpatialExtensionV1 {
  namespace: 'closure:narrative-spatial';
  schemaVersion: 1;
  payload: {
    mapTierRank?: number;
    powerCeilingLabel?: string;
    controllingFactionId?: string;
    controlStatus?: TerritoryControlStatus;
    tacticalTraits?: string[];
    damageSummary?: string;
  };
}
export interface EntityCollections {
  domains: SpatialDomain;
  frames: ReferenceFrame;
  floors: Floor;
  objects: SpatialObject;
  connections: Connection;
  maps: MapDocument;
  layers: MapLayer;
  features: MapFeature;
  bindings: SpatialBinding;
  assets: AssetRef;
}
export type CollectionName = keyof EntityCollections;
export type Entity = EntityCollections[CollectionName];
export type AtlasDelta = {
  [K in CollectionName]:
    | { op: 'put'; collection: K; id: string; value: EntityCollections[K] }
    | { op: 'remove'; collection: K; id: string };
}[CollectionName];
export interface VersionPrecondition {
  collection: CollectionName;
  id: string;
  version: number | null;
}
export type ChangeIntent = 'design_revision' | 'story_change' | 'plan' | 'candidate';
/** Absence of before/after means an absent own field; null is an actual value. */
export interface StoryFieldChange {
  before?: JsonValue;
  after?: JsonValue;
}
/** Local changes to an existing authored target, never replacement entities. */
export interface StoryPatch {
  collection: 'objects' | 'connections';
  id: string;
  version: number;
  fields: Record<string, StoryFieldChange>;
  properties?: Record<string, StoryFieldChange>;
}
/** Host confirms this identity against an existing completed generation job/candidate
 * and its exact deltas; the fields themselves confer no authority. */
export interface GenerationAdoption {
  candidateId: string;
  generatorVersion: string;
  seed: string;
}
/** Closed annotation; only the actual Main original authorizer grants adoption. */
export interface ArchiveAdoption {
  schemaVersion: 1;
  operationId: string;
  zipSha256: string;
  sourceProjectId: string;
  sourceRevision: number;
  deltaDigest: string;
  metadataDigest: string;
}
export interface WorkspaceExtensionChange {
  namespace: string;
  schemaVersion: number;
  before: NamespacedExtension | null;
  after: NamespacedExtension | null;
}
export interface WorkspaceExtensionTouch {
  namespace: string;
  schemaVersion: number;
}
export interface ArchiveUnboundDataLocator {
  authority: 'closure:atlas-archive-unbound';
  id: string;
  payload: {
    schemaVersion: 1;
    targetWorkId: string;
    operationId: string;
    zipSha256: string;
    sourceProjectId: string;
    slot: string;
    original: JsonValue;
  };
}
export interface AtlasCommand {
  operationId: string;
  projectId: string;
  baseRevision: number;
  actor: { id: string; kind: 'author' | 'ai' | 'generator' | 'import' };
  intent: ChangeIntent;
  preconditions: VersionPrecondition[];
  deltas: AtlasDelta[];
  sourceScope?: AuthorityRef[];
  qualificationRef?: AuthorityRef;
  eventRef?: AuthorityRef;
  undoOf?: string;
  redoOf?: string;
  generationAdoption?: GenerationAdoption;
  storyPatches?: StoryPatch[];
  archiveAdoption?: ArchiveAdoption;
  extensionChanges?: WorkspaceExtensionChange[];
}
export interface Diagnostic {
  code: string;
  message: string;
  path?: string;
  ids?: string[];
}
export interface AppliedChange {
  collection: CollectionName;
  id: string;
  beforeVersion: number | null;
  afterVersion: number | null;
}
export interface CommandReceipt {
  operationId: string;
  projectId: string;
  status:
    | 'applied'
    | 'no-op'
    | 'conflict'
    | 'rejected'
    | 'cancelled'
    | 'failed'
    | 'pending_external';
  baseRevision: number;
  revision: number;
  changes: AppliedChange[];
  diagnostics: Diagnostic[];
  historyId?: string;
  extensionChanges?: WorkspaceExtensionTouch[];
}
export interface HistoryDelta {
  collection: CollectionName;
  id: string;
  before: Entity | null;
  after: Entity | null;
}
export interface HistoryEntry {
  historyId: string;
  operationId: string;
  revision: number;
  actor: AtlasCommand['actor'];
  intent: ChangeIntent;
  deltas: HistoryDelta[];
  undoOf?: string;
  redoOf?: string;
  sourceScope?: AuthorityRef[];
  eventRef?: AuthorityRef;
  qualificationRef?: AuthorityRef;
  generationAdoption?: GenerationAdoption;
  storyPatches?: StoryPatch[];
  archiveAdoption?: ArchiveAdoption;
  extensionChanges?: WorkspaceExtensionChange[];
}
export interface StoredReceipt {
  fingerprint: string;
  receipt: CommandReceipt;
}
export type AtlasWorkspace = {
  schemaVersion: 1;
  projectId: string;
  revision: number;
  history: HistoryEntry[];
  receipts: Record<string, StoredReceipt>;
  extensions?: NamespacedExtension[];
} & { [K in CollectionName]: Record<string, EntityCollections[K]> };
export interface ReadScope {
  projectId: string;
  mapId?: string;
  domainId?: string;
  floorId?: string;
  objectIds?: string[];
  includeCandidates?: boolean;
  includePlans?: boolean;
  sourceScope?: AuthorityRef[];
  storyCut?: AuthorityRef;
  chapterCut?: AuthorityRef;
  viewpoint?: AuthorityRef;
}
export type EvaluationStatus =
  | 'satisfied'
  | 'conflict'
  | 'unknown'
  | 'stale'
  | 'unsupported'
  | 'incomplete';
export interface ReadPage<T> {
  revision: number;
  evaluatedScope: ReadScope;
  items: T[];
  nextCursor?: string;
  completeness: 'complete' | 'incomplete';
  diagnostics: Diagnostic[];
  sourceVersions: AuthorityRef[];
}
export interface Camera2 {
  x: number;
  y: number;
  zoom: number;
  rotation: number;
}

/** Independently proven property belief; never permission to disclose its whole map object. */
export interface AtlasBeliefField {
  target: { collection: 'objects'; id: string; locationId: string };
  field: { kind: 'property'; key: string };
  value: JsonValue;
  domain: 'character-belief';
  sourceVersions: AuthorityRef[];
}
