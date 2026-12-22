import { lazy } from 'react';

export const MaterialsPage = lazy(async () => {
  const [, m] = await Promise.all([
    import('../../features/materials/materials.css'),
    import('../../features/materials/MaterialsPage'),
  ]);
  return { default: m.MaterialsPage };
});

export const CraftPage = lazy(async () => {
  const [, , m] = await Promise.all([
    import('../../features/materials/materials.css'),
    import('../../features/craft/craft.css'),
    import('../../features/craft/CraftPage'),
  ]);
  return { default: m.CraftPage };
});

export const DeconPage = lazy(async () => {
  const [, , m] = await Promise.all([
    import('../../features/materials/materials.css'),
    import('../../features/decon/decon.css'),
    import('../../features/decon/DeconPage'),
  ]);
  return { default: m.DeconPage };
});
