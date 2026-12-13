import { bindDesktop, hasDesktopMethod } from './callDesktop';

const UNAVAILABLE = 'desktop bridge unavailable';

export const hasCardSchemaBridge = (): boolean => hasDesktopMethod('setting', 'getCardSchema');
export const getCardSchema = bindDesktop('setting', 'getCardSchema', UNAVAILABLE);
export const saveCardSchema = bindDesktop('setting', 'saveCardSchema', UNAVAILABLE);
export const applyCardPreset = bindDesktop('setting', 'applyCardPreset', UNAVAILABLE);

export const cardSchemaApi = {
  hasCardSchemaBridge,
  getCardSchema,
  saveCardSchema,
  applyCardPreset,
};
