import { bindDesktop, hasDesktopMethod } from './callDesktop';

const UNAVAILABLE = 'desktop bridge unavailable';

const getCardSchemaRaw = bindDesktop('setting', 'getCardSchema', UNAVAILABLE);
const saveCardSchemaRaw = bindDesktop('setting', 'saveCardSchema', UNAVAILABLE);
const applyCardPresetRaw = bindDesktop('setting', 'applyCardPreset', UNAVAILABLE);

export const hasCardSchemaBridge = (): boolean => hasDesktopMethod('setting', 'getCardSchema');
export const getCardSchema: typeof getCardSchemaRaw = async (...args) => getCardSchemaRaw(...args);
export const saveCardSchema: typeof saveCardSchemaRaw = async (...args) =>
  saveCardSchemaRaw(...args);
export const applyCardPreset: typeof applyCardPresetRaw = async (...args) =>
  applyCardPresetRaw(...args);

export const cardSchemaApi = {
  hasCardSchemaBridge,
  getCardSchema,
  saveCardSchema,
  applyCardPreset,
};
