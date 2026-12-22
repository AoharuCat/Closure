/**
 * SillyTavern / TavernHelper Compatibility Kernel Contracts barrel (RFC v1.4).
 * Split into acyclic `tavernCompatCore.ts` + `tavernCompatIpcDtos.ts` (`<= 450L` each)
 * while preserving 100% backward-compatible imports from `./contracts/tavernCompat`.
 */
export * from './tavernCompatCore';
export * from './tavernTrackBindingHelpers';
export * from './tavernBindingResolver';
export * from './tavernCompatIpcDtos';
