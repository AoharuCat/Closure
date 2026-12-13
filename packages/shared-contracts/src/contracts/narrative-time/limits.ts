/** Centralized bounded whole-work capacity profile (CR-1 decision, 2026-10-23).
 *
 * A whole work plans in ordinary shape at 8192 anchors / 8192 plans / 8192 legacy ordinals /
 * 8192 migration choices (one per affected anchor) and 512 retained calendar versions. Every
 * author and engine document/request admission path shares one aggregate envelope: 2 MiB of
 * aggregate string characters and an aggregate node budget that admits all declared maxima
 * simultaneously in ordinary shape (~400k JSON values; calendar-internal residue inflation is
 * bounded by the node budget, not by characters). Receipts retain before + after + choices, so
 * they get tripled budgets on both axes. Oversized inputs are rejected as 'range' before schema
 * traversal — never truncated, never silently stripped.
 *
 * Unrelated envelopes stay protected: calendar-internal rule cardinalities (segments/leapDays/
 * residues/units/eras), per-entry references/sourceRefs, the 16000 single-expression length,
 * the walker's default table for other domains, and every solver/mapping/arithmetic budget.
 */

export const wholeWorkCapacity = {
  calendars: 512,
  anchors: 8192,
  plans: 8192,
  legacy: 8192,
  choices: 8192,
  bindings: 8192,
} as const;

/** Collection caps for the value.ts envelope walker outside the whole-work document profile.
 * Frozen: these tables are the walker's default arguments, so one mutation would silently
 * corrupt admission limits for every subsequent call process-wide. */
export const engineCollectionLimits: Readonly<Record<string, number>> = Object.freeze({
  segments: 32,
  leapDays: 8,
  residues: 400,
  units: 32,
  eras: 32,
  calendars: 32,
  anchors: 256,
  legacy: 256,
  references: 256,
  choices: 256,
  variables: 64,
  constraints: 256,
});

/** Walker collection profile for author carriers, engine time documents, requests and receipts. */
export const documentCollectionLimits: Readonly<Record<string, number>> = Object.freeze({
  ...engineCollectionLimits,
  calendars: wholeWorkCapacity.calendars,
  anchors: wholeWorkCapacity.anchors,
  plans: wholeWorkCapacity.plans,
  legacy: wholeWorkCapacity.legacy,
  choices: wholeWorkCapacity.choices,
  bindings: wholeWorkCapacity.bindings,
});

/** Shared aggregate admission budget for one author/engine document or migration request. */
export const documentEnvelope = { maxNodes: 500000, maxCharacters: 2097152 } as const;

/** Receipt budget (before + after + choices): tripled on both axes, still bounded. */
export const receiptEnvelope = { maxNodes: 1500000, maxCharacters: 6291456 } as const;

/** Change-request wrapper budgets (scenePlanChangeRequestSchema). A wrapper must dominate the
 * payload its own schemas already admit: rollback-calendar wraps a whole receipt; replace wraps
 * one document-scale carrier plus up to `bindings` binding pairs and the source basis (per-binding
 * headroom covers the pair object and its two IDs), and migrate-calendar stays under replace. */
export const changeRequestEnvelope = {
  replace: {
    maxNodes: documentEnvelope.maxNodes + wholeWorkCapacity.bindings * 8 + 64,
    maxCharacters: documentEnvelope.maxCharacters + wholeWorkCapacity.bindings * 512 + 1024,
  },
  rollback: {
    maxNodes: receiptEnvelope.maxNodes + 64,
    maxCharacters: receiptEnvelope.maxCharacters + 1024,
  },
} as const;
