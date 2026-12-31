import { lazy } from 'react';
import { ensureI18nDomains } from '../../shared/i18n/useI18n';

export const MaterialsPage = lazy(async () => {
  const [, , m] = await Promise.all([
    ensureI18nDomains(['craft']),
    import('../../features/materials/materials.css'),
    import('../../features/materials/MaterialsPage'),
  ]);
  return { default: m.MaterialsPage };
});

export const CraftPage = lazy(async () => {
  const [, , , m] = await Promise.all([
    ensureI18nDomains(['craft']),
    import('../../features/materials/materials.css'),
    import('../../features/craft/craft.css'),
    import('../../features/craft/CraftPage'),
  ]);
  return { default: m.CraftPage };
});

export const DeconPage = lazy(async () => {
  const [, , , m] = await Promise.all([
    ensureI18nDomains(['decon']),
    import('../../features/materials/materials.css'),
    import('../../features/decon/decon.css'),
    import('../../features/decon/DeconPage'),
  ]);
  return { default: m.DeconPage };
});
