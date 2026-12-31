import type {
  CustomTableRow,
  CustomWorldTableDef,
  CustomWorldTableDetail,
  CustomWorldTableSummary,
  CustomWorldTablesRadarSummary,
  MutateCustomWorldTableResult,
  WorldChangedEvent,
  WorldCustomTableDetailResponse,
  WorldCustomTableMutateRequest,
  WorldOverview,
  WorldPatchAxis,
  WorldSimAuditLog,
  WorldSimAutonomyMode,
  WorldSimDashboardState,
  WorldSimV2ApplyStarterPackResult,
  WorldSimV2OverrideItemInput,
  WorldSimV2OverrideItemResult,
  WorldSimV2PromoteCharacterInput,
  WorldSimV2PromoteCharacterResult,
  WorldSimV2RollbackLastTickResult,
  WorldSimV2RunManualTickInput,
  WorldSimV2RunManualTickResult,
  WorldSimV2SetAutonomyModeResult,
  WorldSliceDetail,
  WorldSubjectDetail,
} from '@closure/shared-contracts';
import { normalizeProjectPathForCompare } from './projectRunBusy';
import { storage } from './storage';

export type WorldView = 'overview' | 'slice' | 'subject';
export type WorldSegment = 'time' | 'subject';
export type WorldPanelTab = 'undercurrent' | 'epistemic' | 'tables' | 'state';

export const WORLD_AXES: readonly WorldPatchAxis[] = [
  'physical',
  'cognitive',
  'emotional',
  'relational',
  'factional',
];

export type WorldAxisToggles = Record<WorldPatchAxis, boolean>;

export const DEFAULT_AXIS_ON: WorldAxisToggles = {
  physical: true,
  cognitive: true,
  emotional: true,
  relational: true,
  factional: true,
};

export type WorldViewState = {
  view: WorldView;
  viewT: number | null;
  selectedSubjectId: string | null;
  asOfT: number | null;
  pathFilter: string | null;
  axisOn: WorldAxisToggles;
  segment: WorldSegment;
  collapsedSubjectTypes: string[];
};

export const MAX_COLLAPSED_TYPES = 64;
export const WORLD_EVENT_DEBOUNCE_MS = 150;
const VIEW_STATE_KEY_PREFIX = 'world_view_state:';

export function defaultWorldViewState(): WorldViewState {
  return {
    view: 'overview',
    viewT: null,
    selectedSubjectId: null,
    asOfT: null,
    pathFilter: null,
    axisOn: { ...DEFAULT_AXIS_ON },
    segment: 'time',
    collapsedSubjectTypes: [],
  };
}

export function worldViewStateStorageKey(projectPath: string): string {
  return VIEW_STATE_KEY_PREFIX + normalizeProjectPathForCompare(projectPath);
}

export function persistWorldViewState(
  state: WorldViewState,
  projectPath: string | null | undefined,
): void {
  if (!projectPath) return;
  storage.set(worldViewStateStorageKey(projectPath), state);
}

export function coerceSavedWorldViewState(raw: unknown): WorldViewState | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const viewT = typeof r.viewT === 'number' && Number.isInteger(r.viewT) ? r.viewT : null;
  const selectedSubjectId =
    typeof r.selectedSubjectId === 'string' && r.selectedSubjectId.length > 0
      ? r.selectedSubjectId
      : null;
  let view: WorldView = r.view === 'slice' || r.view === 'subject' ? r.view : 'overview';
  if (view === 'slice' && viewT === null) view = 'overview';
  if (view === 'subject' && selectedSubjectId === null) view = 'overview';
  const axisOn = { ...DEFAULT_AXIS_ON };
  if (r.axisOn && typeof r.axisOn === 'object') {
    const saved = r.axisOn as Record<string, unknown>;
    for (const axis of WORLD_AXES) {
      if (typeof saved[axis] === 'boolean') axisOn[axis] = saved[axis] as boolean;
    }
  }
  const segment: WorldSegment =
    r.segment === 'time' || r.segment === 'subject'
      ? r.segment
      : view === 'subject'
        ? 'subject'
        : 'time';
  const collapsedSubjectTypes: string[] = [];
  if (Array.isArray(r.collapsedSubjectTypes)) {
    for (const item of r.collapsedSubjectTypes) {
      if (typeof item !== 'string' || item.length === 0 || collapsedSubjectTypes.includes(item))
        continue;
      collapsedSubjectTypes.push(item);
      if (collapsedSubjectTypes.length >= MAX_COLLAPSED_TYPES) break;
    }
  }
  return {
    view,
    viewT,
    selectedSubjectId,
    asOfT: typeof r.asOfT === 'number' && Number.isInteger(r.asOfT) ? r.asOfT : null,
    pathFilter: typeof r.pathFilter === 'string' && r.pathFilter.length > 0 ? r.pathFilter : null,
    axisOn,
    segment,
    collapsedSubjectTypes,
  };
}

export function worldEventAffectsSlice(event: WorldChangedEvent, viewT: number): boolean {
  if (event.kind === 'backfill' || event.kind === 'reset') return true;
  return event.sliceT === viewT;
}

export function worldEventAffectsSubject(event: WorldChangedEvent, subjectId: string): boolean {
  if (event.kind === 'backfill' || event.kind === 'reset') return true;
  return event.subjectIds?.includes(subjectId) ?? false;
}

export function worldErrorReason(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function ownedByCurrentWorldProject(
  cachedProjectId: string | null,
  projectId: string,
): boolean {
  return cachedProjectId === null || cachedProjectId === projectId;
}

export type WorldStateStoreState = {
  worldView: WorldViewState;
  worldViewHydratedPath: string | null;
  worldOverview: WorldOverview | null;
  worldOverviewProjectId: string | null;
  worldOverviewLoading: boolean;
  worldOverviewError: string | null;
  worldSliceDetail: WorldSliceDetail | null;
  worldSliceDetailT: number | null;
  worldSliceDetailProjectId: string | null;
  worldSliceDetailLoading: boolean;
  worldSliceDetailError: string | null;
  worldSubjectDetail: WorldSubjectDetail | null;
  worldSubjectDetailSubjectId: string | null;
  worldSubjectDetailProjectId: string | null;
  worldSubjectDetailLoading: boolean;
  worldSubjectDetailError: string | null;
  worldActiveTab: WorldPanelTab;
  worldCustomTables: CustomWorldTableSummary[];
  worldCustomTablesRadar: CustomWorldTablesRadarSummary | null;
  worldCustomTablesProjectId: string | null;
  worldCustomTablesLoading: boolean;
  worldCustomTablesError: string | null;
  selectedCustomTableId: string | null;
  worldCustomTableDetail: WorldCustomTableDetailResponse;
  worldCustomTableDetailTableId: string | null;
  worldCustomTableAsOfT: number | null;
  worldCustomTableDetailAsOfT: number | null;
  worldCustomTableDetailProjectId: string | null;
  worldCustomTableDetailLoading: boolean;
  worldCustomTableDetailError: string | null;
  worldCustomTableMutating: boolean;
  worldCustomTableDryRunResult: MutateCustomWorldTableResult | null;
  worldSimDashboard: WorldSimDashboardState | null;
  worldSimDashboardProjectPath: string | null;
  worldSimDashboardLoading: boolean;
  worldSimDashboardError: string | null;
  worldSimTickRunning: boolean;
  worldSimMutating: boolean;
  worldSimLastBlockedLogs: WorldSimAuditLog[];
  worldSimHasUnreadUpdates: boolean;
  worldEventsSubscribed: boolean;
  worldPanelVisible: boolean;
  worldDataRevision: number;

  goWorldOverview: () => void;
  goWorldSlice: (t: number) => void;
  goWorldSubject: (subjectId: string) => void;
  setWorldAsOf: (t: number | null) => void;
  setWorldPathFilter: (path: string | null) => void;
  toggleWorldAxis: (axis: WorldPatchAxis) => void;
  setWorldSegment: (segment: WorldSegment) => void;
  toggleWorldSubjectGroup: (type: string) => void;
  setWorldActiveTab: (tab: WorldPanelTab) => void;
  selectCustomWorldTable: (tableId: string | null) => void;
  setCustomWorldTableAsOf: (atStoryTime: number | null) => void;
  clearCustomWorldTableDryRun: () => void;
  loadWorldSimDashboard: (force?: boolean) => Promise<WorldSimDashboardState | null>;
  applyWorldSimDashboard: (dashboard: WorldSimDashboardState, projectPath?: string) => void;
  setAutonomyMode: (mode: WorldSimAutonomyMode) => Promise<WorldSimV2SetAutonomyModeResult>;
  applyStarterPack: (
    packId: string,
    autonomyMode?: WorldSimAutonomyMode,
  ) => Promise<WorldSimV2ApplyStarterPackResult>;
  runManualTick: (
    options?: Omit<WorldSimV2RunManualTickInput, 'projectPath'>,
  ) => Promise<WorldSimV2RunManualTickResult>;
  rollbackLastTick: (simTickId?: string) => Promise<WorldSimV2RollbackLastTickResult>;
  overrideUndercurrentItem: (
    input: Omit<WorldSimV2OverrideItemInput, 'projectPath'>,
  ) => Promise<WorldSimV2OverrideItemResult>;
  promoteActorToActive: (
    input: Omit<WorldSimV2PromoteCharacterInput, 'projectPath'>,
  ) => Promise<WorldSimV2PromoteCharacterResult>;
  clearWorldSimUnreadUpdates: () => void;
  loadWorldDataForView: () => void;
  loadWorldOverview: (force?: boolean) => Promise<void>;
  loadWorldSliceDetail: (t: number, force?: boolean) => Promise<void>;
  loadWorldSubjectDetail: (subjectId: string, force?: boolean) => Promise<void>;
  loadWorldCustomTables: (force?: boolean) => Promise<void>;
  loadWorldCustomTableDetail: (
    tableId: string,
    atStoryTime?: number | null,
    force?: boolean,
  ) => Promise<void>;
  upsertWorldCustomTable: (
    schema: CustomWorldTableDef,
    rows?: CustomTableRow[],
  ) => Promise<CustomWorldTableDetail>;
  mutateWorldCustomTable: (
    input: Omit<WorldCustomTableMutateRequest, 'projectId'>,
  ) => Promise<MutateCustomWorldTableResult>;
  deleteWorldCustomTable: (tableId: string) => Promise<boolean>;
  hydrateWorldViewState: () => void;
  subscribeWorldEvents: () => void;
  handleWorldChanged: (event: WorldChangedEvent) => void;
  onWorldPanelVisibility: (visible: boolean) => void;
};
