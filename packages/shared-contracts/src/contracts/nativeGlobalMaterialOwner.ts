import { z } from 'zod';

/** Continuity evidence only. This DTO carries no upload, model or write permission. */
export const nativeGlobalMaterialScopeSchema = z.strictObject({
  kind: z.literal('global-materials'),
  storeId: z.string().min(1),
  libraryId: z.string().min(1),
  libraryGeneration: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  rootBindingRevision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});
export const nativePhysicalDirectoryWitnessSchema = z.strictObject({
  device: z.string().regex(/^\d+$/),
  inode: z.string().regex(/^[1-9]\d*$/),
  birthtimeNs: z.string().regex(/^[1-9]\d*$/),
});
export const nativeGlobalMaterialBindingSchema = z.strictObject({
  version: z.literal(1),
  scope: nativeGlobalMaterialScopeSchema,
  canonicalRegistryStateRoot: z.string().min(1),
  canonicalMaterialsRoot: z.string().min(1),
  registryRootWitness: nativePhysicalDirectoryWitnessSchema,
  rootWitness: nativePhysicalDirectoryWitnessSchema,
  journalWitness: nativePhysicalDirectoryWitnessSchema,
});
export type PiNativeGlobalMaterialBinding = z.infer<typeof nativeGlobalMaterialBindingSchema>;
export type PiNativeGlobalMaterialScope = z.infer<typeof nativeGlobalMaterialScopeSchema>;
