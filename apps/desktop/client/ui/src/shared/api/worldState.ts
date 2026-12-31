import type {
  GetDriftLedgerInput,
  GetDriftLedgerResult,
  GetEpistemicSummaryInput,
  ListDepictionExposureInput,
  ListDepictionExposureResult,
  ResetDepictionExposureInput,
  ResetDepictionExposureResult,
  ResetDriftLedgerInput,
  ResetDriftLedgerResult,
  WorldCustomTableDeleteResponse,
  WorldCustomTableDetailResponse,
  WorldCustomTablesListResponse,
  WorldEpistemicSummaryResult,
  WorldOverview,
  WorldSliceDetail,
  WorldSubjectDetail,
} from '@closure/shared-contracts';
import { bindDesktop } from './callDesktop';

const UNAVAILABLE = 'desktop bridge unavailable';
const worldOverview = bindDesktop('world', 'worldOverview', UNAVAILABLE);
const worldSliceDetail = bindDesktop('world', 'worldSliceDetail', UNAVAILABLE);
const worldSubjectDetail = bindDesktop('world', 'worldSubjectDetail', UNAVAILABLE);
const worldCustomTablesList = bindDesktop('world', 'worldCustomTablesList', UNAVAILABLE);
const worldCustomTableDetail = bindDesktop('world', 'worldCustomTableDetail', UNAVAILABLE);
const worldCustomTableDelete = bindDesktop('world', 'worldCustomTableDelete', UNAVAILABLE);

export const fetchWorldOverview = (projectId: string): Promise<WorldOverview> =>
  worldOverview({ projectId });
export const fetchWorldSliceDetail = (projectId: string, t: number): Promise<WorldSliceDetail> =>
  worldSliceDetail({ projectId, t });
export const fetchWorldSubjectDetail = (
  projectId: string,
  subjectId: string,
): Promise<WorldSubjectDetail> => worldSubjectDetail({ projectId, subjectId });
export const fetchWorldCustomTablesList = (
  projectId: string,
): Promise<WorldCustomTablesListResponse> => worldCustomTablesList({ projectId });
export const fetchWorldCustomTableDetail = (
  projectId: string,
  tableId: string,
  atStoryTime?: number,
): Promise<WorldCustomTableDetailResponse> =>
  worldCustomTableDetail({
    projectId,
    tableId,
    ...(atStoryTime !== undefined ? { atStoryTime } : {}),
  });
export const upsertWorldCustomTable = bindDesktop('world', 'worldCustomTableUpsert', UNAVAILABLE);
export const mutateWorldCustomTable = bindDesktop('world', 'worldCustomTableMutate', UNAVAILABLE);
export const deleteWorldCustomTable = (
  projectId: string,
  tableId: string,
): Promise<WorldCustomTableDeleteResponse> => worldCustomTableDelete({ projectId, tableId });

const listDepictionExposureRaw = bindDesktop('world', 'listDepictionExposure', UNAVAILABLE);
const resetDepictionExposureRaw = bindDesktop('world', 'resetDepictionExposure', UNAVAILABLE);
const getDriftLedgerRaw = bindDesktop('world', 'getDriftLedger', UNAVAILABLE);
const resetDriftLedgerRaw = bindDesktop('world', 'resetDriftLedger', UNAVAILABLE);
const getEpistemicSummaryRaw = bindDesktop('world', 'getEpistemicSummary', UNAVAILABLE);

export const listDepictionExposure = (
  input: ListDepictionExposureInput,
): Promise<ListDepictionExposureResult> => listDepictionExposureRaw(input);
export const resetDepictionExposure = (
  input: ResetDepictionExposureInput,
): Promise<ResetDepictionExposureResult> => resetDepictionExposureRaw(input);
export const getDriftLedger = (input: GetDriftLedgerInput): Promise<GetDriftLedgerResult> =>
  getDriftLedgerRaw(input);
export const resetDriftLedger = (input: ResetDriftLedgerInput): Promise<ResetDriftLedgerResult> =>
  resetDriftLedgerRaw(input);
export const getEpistemicSummary = (
  input: GetEpistemicSummaryInput,
): Promise<WorldEpistemicSummaryResult> => getEpistemicSummaryRaw(input);
