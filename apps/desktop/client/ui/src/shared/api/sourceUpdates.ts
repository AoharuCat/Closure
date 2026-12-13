import {
  parseSourceUpdateView,
  parseSourceUpdateFindResult,
  parseSourceUpdateCatalog,
  sourceUpdateCatalogInputSchema,
  workbenchSourceUpdatePrepareInputSchema,
  workbenchSourceUpdateReadInputSchema,
  workbenchSourceUpdateFindInputSchema,
  workbenchSourceUpdateActionInputSchema,
  workbenchSourceUpdateStartInputSchema,
  type SourceUpdateDesktopApi,
} from '@closure/shared-contracts';
import { bindDesktop } from './callDesktop';

const UNAVAILABLE = 'source-update:bridge-unavailable';
const inspectRaw = bindDesktop('system', 'inspectSourceUpdates', UNAVAILABLE);
const prepareRaw = bindDesktop('system', 'prepareNativeSourceUpdate', UNAVAILABLE);
const readRaw = bindDesktop('system', 'readNativeSourceUpdate', UNAVAILABLE);
const findRaw = bindDesktop('system', 'findNativeSourceUpdates', UNAVAILABLE);
const startRaw = bindDesktop('system', 'startNativeSourceUpdate', UNAVAILABLE);
const cancelRaw = bindDesktop('system', 'cancelNativeSourceUpdate', UNAVAILABLE);
const reconcileRaw = bindDesktop('system', 'reconcileNativeSourceUpdate', UNAVAILABLE);

export async function inspectSourceUpdates(
  input: Parameters<SourceUpdateDesktopApi['inspectSourceUpdates']>[0],
) {
  const req = sourceUpdateCatalogInputSchema.parse(input);
  return parseSourceUpdateCatalog(req, await inspectRaw(req));
}
export async function prepareSourceUpdate(
  input: Parameters<SourceUpdateDesktopApi['prepareNativeSourceUpdate']>[0],
) {
  const req = workbenchSourceUpdatePrepareInputSchema.parse(input);
  return parseSourceUpdateView(req, await prepareRaw(req));
}
export async function readSourceUpdate(
  input: Parameters<SourceUpdateDesktopApi['readNativeSourceUpdate']>[0],
) {
  const req = workbenchSourceUpdateReadInputSchema.parse(input);
  return parseSourceUpdateView(req, await readRaw(req));
}
export async function findSourceUpdates(
  input: Parameters<SourceUpdateDesktopApi['findNativeSourceUpdates']>[0],
) {
  const req = workbenchSourceUpdateFindInputSchema.parse(input);
  return parseSourceUpdateFindResult(req, await findRaw(req));
}
export async function startSourceUpdate(
  input: Parameters<SourceUpdateDesktopApi['startNativeSourceUpdate']>[0],
) {
  const req = workbenchSourceUpdateStartInputSchema.parse(input);
  return parseSourceUpdateView(req, await startRaw(req));
}
export async function cancelSourceUpdate(
  input: Parameters<SourceUpdateDesktopApi['cancelNativeSourceUpdate']>[0],
) {
  const req = workbenchSourceUpdateActionInputSchema.parse(input);
  return parseSourceUpdateView(req, await cancelRaw(req));
}
export async function reconcileSourceUpdate(
  input: Parameters<SourceUpdateDesktopApi['reconcileNativeSourceUpdate']>[0],
) {
  const req = workbenchSourceUpdateActionInputSchema.parse(input);
  return parseSourceUpdateView(req, await reconcileRaw(req));
}
