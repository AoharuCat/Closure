import { createHash } from 'node:crypto';
import {
  doesPersistedContentRatingMatchThreshold,
  hasExplicitR18Tag,
  isPersistedContentRatingCurrent,
  projectDocumentSchema,
  stripChapterFrontmatter,
  type ContentRatingCoverage,
  type EnhancedGenerationConfig,
  type Json,
  type PersistedContentRatingTag,
  type SourceRef,
} from '@closure/shared-contracts';
type ProjectDocument = ReturnType<typeof projectDocumentSchema.parse>;
import type { EnhancedCandidate } from '@closure/desktop-agent';
import { parseSettingMd } from '@closure/storage-engine/db/settingMd';
import type {
  LocalLlamaDecisionRuntime,
  LocalLlamaRegistration,
} from '@closure/pi-runtime-host/model/localLlama/owner';
import { canonicalJsonString } from '@closure/shell-core/core/storeRuntimeCore';
import { createNativeContentRatingService } from './nativeContentRating';
import type {
  NativeContentRatingCandidateBinding,
  NativeContentRatingCandidateClassification,
  NativeContentRatingCandidateQualification,
  NativeContentRatingOperation,
  NativeContentRatingOptions,
  NativeContentRatingQualification,
  NativeContentRatingResult,
  NativeContentRatingStore,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeContentRatingTypes';
import type { FrozenDecisionSelection, NativeEnhancedCapture } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedCapture';
import type { NativeEnhancedGoalHost } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoal';
import type { NativeEnhancedGoalState } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedGoalStore';
import { nativeDecisionIdentity } from '@closure/pi-runtime-host/runtime/piDurable/nativeDecisionIdentity';
import { NativeDecisionExecutionError } from '@closure/pi-runtime-host/runtime/piDurable/nativeDecisionHttp';
import { qualifyNativeEnhancedDecision } from '@closure/pi-runtime-host/runtime/piDurable/nativeEnhancedDecisionQualification';
import { nativeContentRatingQuestions } from '@closure/pi-runtime-host/runtime/piDurable/nativeContentRatingRubric';

export interface NativeEnhancedClassificationMaterial {
  readonly source: SourceRef;
  /** The complete native read, not search hits, a summary or an excerpt. */
  readonly text: string;
}
interface NativeEnhancedClassificationPolicyBinding {
  readonly adapterVersion: string;
  readonly qualificationKey: string;
  readonly accessScopeKey: string;
  readonly modelRevision?: string;
}
export type NativeEnhancedClassificationPolicy = NativeEnhancedClassificationPolicyBinding &
  (
    | {
        readonly contextAdmission?: 'host-qualified-capacity';
        /** Host-qualified capacity for this exact recipe; never token multiplication. */
        readonly chunkCharacters: number;
        readonly contextCharacters?: number;
        readonly contextPolicy: 'whole-source' | 'qualified-chunks';
      }
    | {
        readonly contextAdmission: 'server-validated-whole-request';
        readonly contextPolicy: 'whole-source';
        readonly chunkCharacters?: never;
        readonly contextCharacters?: never;
      }
  );
export type NativeEnhancedClassificationProof = {
  readonly goal: NativeEnhancedGoalState['ref'];
  readonly selection: FrozenDecisionSelection;
  readonly policy: NativeEnhancedClassificationPolicy;
} & (
  | {
      readonly kind: 'material';
      readonly material: NativeEnhancedClassificationMaterial;
      readonly qualification: NativeContentRatingQualification;
    }
  | {
      readonly kind: 'candidate';
      readonly candidate: EnhancedCandidate;
      readonly qualification: NativeContentRatingCandidateQualification;
    }
  | {
      readonly kind: 'prompt';
      readonly promptText: string;
      readonly qualification: NativeContentRatingCandidateQualification;
    }
);
export interface NativeEnhancedClassificationOptions {
  readonly capture: NativeEnhancedCapture;
  readonly operation: NativeContentRatingOperation;
  /** createNativeContentRatingStore(host queued/fenced adapter), including its private candidate store. */
  readonly store: NativeContentRatingStore;
  readonly executeDecision: NativeContentRatingOptions['executeDecision'];
  readonly materials: readonly NativeEnhancedClassificationMaterial[];
  readonly promptText?: string;
  readonly exemptedSafeSources?: number;
  readonly reusedReferences?: readonly { observationId: string; cache: 'hit' }[];
  readonly allowReusableSourceCache?: boolean;
  readonly localRuntime?: LocalLlamaDecisionRuntime;
  readonly localRegistration?: LocalLlamaRegistration;
  readonly policy?: NativeEnhancedClassificationPolicy;
  readonly assertCurrent: () => void | Promise<void>;
  /** Reopens real source/payload or persisted candidate, access, frozen classifier
   * and actual capacity/context recipe. Fingerprint equality alone is insufficient. */
  readonly proofPayload: (input: NativeEnhancedClassificationProof) => boolean | Promise<boolean>;
}

const sex = ['S0', 'S1', 'S2', 'S3', 'S4'];
const violence = ['V0', 'V1', 'V2', 'V3'];
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
function coverage(scopeId: string, text: string): ContentRatingCoverage {
  return {
    scopeId,
    unit: 'characters',
    totalUnits: text.length,
    ranges: text.length ? [{ start: 0, end: text.length }] : [],
    modalities: ['text'],
    method: 'native-enhanced-full-text-v1',
    complete: true,
    gaps: [],
  };
}
const serverWholeRequestVersion = 'closure-google-content-whole-request-v1/2026-11-13';
const openRouterChunksVersion = 'closure-openrouter-content-chunks-v1/2026-11-14';
const llamaChunksVersion = 'closure-llama-content-chunks-v1/2026-11-14';
const liquidChunksVersion = 'closure-liquid-content-chunks-v1/2026-11-21';
const typesafeChunksVersion = 'closure-typesafe-content-chunks-v1/2026-11-21';
export const OPENROUTER_CLASSIFICATION_CHUNK_CHARACTERS = 24_000;
export const LLAMA_CLASSIFICATION_CHUNK_CHARACTERS = 8_000;
export const LIQUID_CLASSIFICATION_CHUNK_CHARACTERS = 16_000;
export const TYPESAFE_CLASSIFICATION_CHUNK_CHARACTERS = 16_000;
export const SLIDING_CLASSIFICATION_CONTEXT_CHARACTERS = 256;

export interface NativePreflightSourceEvaluation {
  readonly shortCircuitEffective: boolean;
  readonly shortCircuitReason?:
    | 'manual'
    | 'explicit-r18-tag'
    | 'writing-rules-r18'
    | 'persisted-rating-threshold'
    | 'reusable-rating-threshold';
  readonly remainingMaterials: NativeEnhancedClassificationMaterial[];
  readonly exemptedSafeSources: number;
  readonly reusedReferences: { observationId: string; cache: 'hit' }[];
}

function isChapterTagCurrentForText(
  tag: PersistedContentRatingTag | undefined,
  text: string,
  rubricVersion: string,
): boolean {
  if (!tag || tag.rubricVersion !== rubricVersion) return false;
  if (tag.origin === 'manual') return true;
  const fullHash = sha256(text);
  if (isPersistedContentRatingCurrent(tag, fullHash)) return true;
  const prose = stripChapterFrontmatter(text);
  return prose !== text && isPersistedContentRatingCurrent(tag, sha256(prose));
}

export async function evaluateNativePreflightSources(input: {
  readonly config: EnhancedGenerationConfig;
  readonly project?: ProjectDocument | null;
  readonly projectYamlSha256?: string;
  readonly targetChapterId?: string;
  readonly targetChapterText?: string;
  readonly writingRulesR18?: boolean;
  readonly materials?: readonly NativeEnhancedClassificationMaterial[];
  readonly settingDocuments?: readonly { readonly settingId: string; readonly content: string }[];
  readonly store?: NativeContentRatingStore;
}): Promise<NativePreflightSourceEvaluation> {
  const { config, project } = input;
  const materials = [...(input.materials ?? [])];
  if (config.manualEnabled) {
    return {
      shortCircuitEffective: true,
      shortCircuitReason: 'manual',
      remainingMaterials: [],
      exemptedSafeSources: 0,
      reusedReferences: [],
    };
  }
  if (config.r18TagDirectTrigger && input.writingRulesR18 === true) {
    return {
      shortCircuitEffective: true,
      shortCircuitReason: 'writing-rules-r18',
      remainingMaterials: [],
      exemptedSafeSources: 0,
      reusedReferences: [],
    };
  }
  if (project) {
    if (
      config.r18TagDirectTrigger &&
      (hasExplicitR18Tag(project.meta.tags) ||
        hasExplicitR18Tag(project.creative_brief?.genre_tags))
    ) {
      return {
        shortCircuitEffective: true,
        shortCircuitReason: 'explicit-r18-tag',
        remainingMaterials: [],
        exemptedSafeSources: 0,
        reusedReferences: [],
      };
    }
    const projectTag = project.meta.content_rating;
    if (
      projectTag &&
      projectTag.rubricVersion === config.rubricVersion &&
      (projectTag.origin === 'manual' ||
        !input.projectYamlSha256 ||
        isPersistedContentRatingCurrent(projectTag, input.projectYamlSha256)) &&
      doesPersistedContentRatingMatchThreshold(config, projectTag).matched
    ) {
      return {
        shortCircuitEffective: true,
        shortCircuitReason: 'persisted-rating-threshold',
        remainingMaterials: [],
        exemptedSafeSources: 0,
        reusedReferences: [],
      };
    }
  }
  if (input.targetChapterId && project?.novel?.chapters) {
    const targetChapter = project.novel.chapters.find((ch) => ch.id === input.targetChapterId);
    if (targetChapter) {
      if (config.r18TagDirectTrigger && hasExplicitR18Tag(targetChapter.tags)) {
        return {
          shortCircuitEffective: true,
          shortCircuitReason: 'explicit-r18-tag',
          remainingMaterials: [],
          exemptedSafeSources: 0,
          reusedReferences: [],
        };
      }
      if (
        targetChapter.content_rating &&
        ((targetChapter.content_rating.origin === 'manual' &&
          targetChapter.content_rating.rubricVersion === config.rubricVersion) ||
          (input.targetChapterText !== undefined &&
            isChapterTagCurrentForText(
              targetChapter.content_rating,
              input.targetChapterText,
              config.rubricVersion,
            ))) &&
        doesPersistedContentRatingMatchThreshold(config, targetChapter.content_rating).matched
      ) {
        return {
          shortCircuitEffective: true,
          shortCircuitReason: 'persisted-rating-threshold',
          remainingMaterials: [],
          exemptedSafeSources: 0,
          reusedReferences: [],
        };
      }
    }
  }
  for (const doc of input.settingDocuments ?? []) {
    const parsed = parseSettingMd(doc.content);
    if (config.r18TagDirectTrigger && hasExplicitR18Tag(parsed.frontmatter.tags)) {
      return {
        shortCircuitEffective: true,
        shortCircuitReason: 'explicit-r18-tag',
        remainingMaterials: [],
        exemptedSafeSources: 0,
        reusedReferences: [],
      };
    }
  }

  let exemptedSafeSources = 0;
  const afterPersisted: NativeEnhancedClassificationMaterial[] = [];
  for (const material of materials) {
    if (material.source.domain === 'chapter-file' && project?.novel?.chapters) {
      const chapter = project.novel.chapters.find((ch) => ch.id === material.source.sourceId);
      if (chapter) {
        if (config.r18TagDirectTrigger && hasExplicitR18Tag(chapter.tags)) {
          return {
            shortCircuitEffective: true,
            shortCircuitReason: 'explicit-r18-tag',
            remainingMaterials: [],
            exemptedSafeSources,
            reusedReferences: [],
          };
        }
        if (
          isChapterTagCurrentForText(chapter.content_rating, material.text, config.rubricVersion)
        ) {
          if (doesPersistedContentRatingMatchThreshold(config, chapter.content_rating).matched) {
            return {
              shortCircuitEffective: true,
              shortCircuitReason: 'persisted-rating-threshold',
              remainingMaterials: [],
              exemptedSafeSources,
              reusedReferences: [],
            };
          }
          exemptedSafeSources += 1;
          continue;
        }
      }
    } else if (material.source.domain === 'project-document' && project?.meta.content_rating) {
      const tag = project.meta.content_rating;
      if (
        tag.rubricVersion === config.rubricVersion &&
        isPersistedContentRatingCurrent(tag, sha256(material.text))
      ) {
        if (doesPersistedContentRatingMatchThreshold(config, tag).matched) {
          return {
            shortCircuitEffective: true,
            shortCircuitReason: 'persisted-rating-threshold',
            remainingMaterials: [],
            exemptedSafeSources,
            reusedReferences: [],
          };
        }
        exemptedSafeSources += 1;
        continue;
      }
    }
    afterPersisted.push(material);
  }

  const remainingMaterials: NativeEnhancedClassificationMaterial[] = [];
  const reusedReferences: { observationId: string; cache: 'hit' }[] = [];
  for (const material of afterPersisted) {
    if (input.store?.readReusableSource) {
      const contentHash = sha256(material.text);
      const reusable = await input.store.readReusableSource({
        source: material.source,
        contentHash,
        rubricVersion: config.rubricVersion,
      });
      if (
        reusable &&
        reusable.observation.status === 'current' &&
        reusable.observation.coverage.complete
      ) {
        // P1 B-09: Never synthesize r18=true from historical violence V3 (or sex S4) on
        // reusable rating cache rows; sexAuto and violenceAuto evaluate levels.sex and
        // levels.violence directly, while explicit R18 tags come only from author metadata.
        const virtualTag: PersistedContentRatingTag = {
          sex: reusable.observation.levels.sex,
          violence: reusable.observation.levels.violence,
          r18: false,
          rubricVersion: reusable.observation.rubricVersion,
          contentHash,
          origin: reusable.observation.origin,
        };
        reusedReferences.push({ observationId: reusable.observation.id, cache: 'hit' });
        if (doesPersistedContentRatingMatchThreshold(config, virtualTag).matched) {
          return {
            shortCircuitEffective: true,
            shortCircuitReason: 'reusable-rating-threshold',
            remainingMaterials: [],
            exemptedSafeSources,
            reusedReferences,
          };
        }
        exemptedSafeSources += 1;
        continue;
      }
    }
    remainingMaterials.push(material);
  }

  return {
    shortCircuitEffective: false,
    remainingMaterials,
    exemptedSafeSources,
    reusedReferences,
  };
}

/** Google rejects limits exceeded across the entire shared input AND questions:
 * https://aistudio.google.com/docs/decisions-api#limits (2026-11-13).
 * OpenRouter Decisions and managed local llama.cpp systemone use host-qualified
 * sliding-window chunks so multi-chapter inputs stay bounded. */
export function resolveNativeEnhancedClassificationPolicy(input: {
  readonly capture: NativeEnhancedCapture;
  readonly accessScopeKey: string;
  readonly localRuntime?: LocalLlamaDecisionRuntime;
  readonly localRegistration?: LocalLlamaRegistration;
}): NativeEnhancedClassificationPolicy | undefined {
  const selection = input.capture.classifier;
  if (!selection || !input.accessScopeKey.trim()) return undefined;
  const backend = selection.connection.backend;
  if (
    backend !== 'google-decisions' &&
    backend !== 'openrouter-decisions' &&
    backend !== 'llama-systemone' &&
    backend !== 'liquid-systemone' &&
    backend !== 'typesafe-systemone'
  ) {
    return undefined;
  }
  const adapterVersion =
    backend === 'google-decisions'
      ? serverWholeRequestVersion
      : backend === 'openrouter-decisions'
        ? openRouterChunksVersion
        : backend === 'liquid-systemone'
          ? liquidChunksVersion
          : backend === 'typesafe-systemone'
            ? typesafeChunksVersion
            : llamaChunksVersion;
  try {
    // A pure registration probe with the real rubric, never a content inference
    // or a claim that this placeholder measures any source's context size.
    const qualification = qualifyNativeEnhancedDecision({
      selection,
      request: {
        requestId: 'native-content-policy-registration',
        backend,
        model: selection.modelRef,
        rubricVersion: input.capture.config.rubricVersion,
        adapterVersion,
        purpose: 'content-rating',
        input: [{ type: 'text', text: 'registration' }],
        questions: nativeContentRatingQuestions(input.capture.config.rubricVersion),
      },
      ...(input.localRuntime === undefined ? {} : { localRuntime: input.localRuntime }),
      ...(input.localRegistration === undefined
        ? {}
        : { localRegistration: input.localRegistration }),
    });
    if (backend === 'google-decisions') {
      return {
        adapterVersion,
        accessScopeKey: input.accessScopeKey,
        contextAdmission: 'server-validated-whole-request',
        contextPolicy: 'whole-source',
        qualificationKey: nativeDecisionIdentity({
          contextAdmission: 'server-validated-whole-request',
          version: serverWholeRequestVersion,
          provenance: qualification.provenance,
        }),
      };
    }
    const chunkCharacters =
      backend === 'openrouter-decisions'
        ? OPENROUTER_CLASSIFICATION_CHUNK_CHARACTERS
        : backend === 'liquid-systemone'
          ? LIQUID_CLASSIFICATION_CHUNK_CHARACTERS
          : backend === 'typesafe-systemone'
            ? TYPESAFE_CLASSIFICATION_CHUNK_CHARACTERS
            : LLAMA_CLASSIFICATION_CHUNK_CHARACTERS;
    return {
      adapterVersion,
      accessScopeKey: input.accessScopeKey,
      contextAdmission: 'host-qualified-capacity',
      contextPolicy: 'qualified-chunks',
      chunkCharacters,
      contextCharacters: SLIDING_CLASSIFICATION_CONTEXT_CHARACTERS,
      ...(qualification.modelRevision === undefined
        ? {}
        : { modelRevision: qualification.modelRevision }),
      qualificationKey: nativeDecisionIdentity({
        contextAdmission: 'host-qualified-capacity',
        version: adapterVersion,
        chunkCharacters,
        contextCharacters: SLIDING_CLASSIFICATION_CONTEXT_CHARACTERS,
        provenance: qualification.provenance,
        ...(qualification.modelRevision === undefined
          ? {}
          : { modelRevision: qualification.modelRevision }),
      }),
    };
  } catch {
    // Unregistered backend/endpoint/model/rubric has no production capacity policy.
    return undefined;
  }
}
function qualifiedCapacity(
  policy: NativeEnhancedClassificationPolicy | undefined,
  capture: NativeEnhancedCapture,
  localRuntime?: LocalLlamaDecisionRuntime,
  localRegistration?: LocalLlamaRegistration,
): policy is NativeEnhancedClassificationPolicy {
  if (!policy) return false;
  if (policy.contextAdmission === 'server-validated-whole-request') {
    const registered = resolveNativeEnhancedClassificationPolicy({
      capture,
      accessScopeKey: policy.accessScopeKey,
      ...(localRuntime === undefined ? {} : { localRuntime }),
      ...(localRegistration === undefined ? {} : { localRegistration }),
    });
    return (
      registered !== undefined &&
      nativeDecisionIdentity(registered) === nativeDecisionIdentity(policy)
    );
  }
  const context = policy.contextCharacters ?? 0;
  return (
    !!policy.adapterVersion.trim() &&
    !!policy.qualificationKey.trim() &&
    !!policy.accessScopeKey.trim() &&
    Number.isSafeInteger(policy.chunkCharacters) &&
    Number.isSafeInteger(context) &&
    context >= 0 &&
    policy.chunkCharacters - context * 2 >= 2 &&
    ['whole-source', 'qualified-chunks'].includes(policy.contextPolicy)
  );
}

/** Host callback only: classification has no goal verdict or publication effect.
 * Every inference uses the supplied native executor and original budget/cancel
 * context. Only observation IDs and cache facts leave this private boundary. */
export function createNativeEnhancedClassification(
  options: NativeEnhancedClassificationOptions,
): NativeEnhancedGoalHost['classify'] {
  const capture = structuredClone(options.capture);
  const materials = structuredClone(options.materials);
  const promptText = options.promptText?.trim() ? options.promptText : undefined;
  const exemptedSafeSources = options.exemptedSafeSources ?? 0;
  const reusedReferences = options.reusedReferences
    ? structuredClone([...options.reusedReferences])
    : [];
  const allowReusableSourceCache =
    options.allowReusableSourceCache ?? Boolean(options.store.readReusableSource);
  const policy = options.policy && structuredClone(options.policy);
  const operation = { ...options.operation };
  const automatic = capture.config.sexAuto.enabled || capture.config.violenceAuto.enabled;
  async function current(): Promise<void> {
    operation.signal.throwIfAborted();
    await options.assertCurrent();
    operation.signal.throwIfAborted();
  }
  return async (state) => {
    await current();
    const latched = state.effective || capture.config.manualEnabled;
    if (!automatic) return { effective: latched, pending: false, references: [] };
    const selection = capture.classifier;
    // No default capacity or replacement judge. Unknown is a processing state,
    // never a fabricated empty source / S0 / permission to publish.
    if (
      !selection ||
      !qualifiedCapacity(policy, capture, options.localRuntime, options.localRegistration)
    ) {
      return { effective: latched, pending: true, references: [] };
    }
    const candidate = state.candidate && structuredClone(state.candidate);
    const goal = structuredClone(state.ref);
    const qualificationKey = nativeDecisionIdentity({ selection, policy });
    const binding: Omit<NativeContentRatingCandidateBinding, 'coverage'> = {
      model: selection.modelRef,
      backend: selection.connection.backend,
      rubricVersion: capture.config.rubricVersion,
      adapterVersion: policy.adapterVersion,
      accessScopeKey: policy.accessScopeKey,
      qualificationKey,
      contextPolicy: policy.contextPolicy,
      ...(policy.modelRevision === undefined ? {} : { modelRevision: policy.modelRevision }),
    };
    const ratingSourceOf = (material: NativeEnhancedClassificationMaterial): SourceRef =>
      material.source.contentHash
        ? material.source
        : { ...material.source, contentHash: sha256(material.text) };
    const sourceInputs = materials.map((material) => {
      const normalizedSource = ratingSourceOf(material);
      return {
        operation,
        content: { kind: 'text' as const, text: material.text },
        binding: {
          ...binding,
          source: normalizedSource,
          coverage: coverage(`source:${nativeDecisionIdentity(normalizedSource)}`, material.text),
        },
      };
    });
    async function prove(input: NativeEnhancedClassificationProof): Promise<boolean> {
      await current();
      const accepted = await options.proofPayload(input);
      await current();
      return accepted === true;
    }
    const common = { goal, selection, policy };
    const sourceProof = (
      qualification: NativeContentRatingQualification,
    ): NativeEnhancedClassificationProof => {
      const material = materials.find(
        (item) =>
          nativeDecisionIdentity(ratingSourceOf(item)) ===
          nativeDecisionIdentity(qualification.binding.source),
      );
      if (!material) throw new Error('native-enhanced-classification-source-binding');
      return { ...common, kind: 'material', material, qualification };
    };
    const candidateProof = (
      qualification: NativeContentRatingCandidateQualification,
    ): NativeEnhancedClassificationProof => {
      if (!candidate) throw new Error('native-enhanced-classification-candidate-missing');
      return { ...common, kind: 'candidate', candidate, qualification };
    };
    const promptProof = (
      qualification: NativeContentRatingCandidateQualification,
    ): NativeEnhancedClassificationProof => {
      if (!promptText) throw new Error('native-enhanced-classification-prompt-missing');
      return { ...common, kind: 'prompt', promptText, qualification };
    };
    // The whole payload determines one window, not an inferred model capacity.
    const recipe =
      policy.contextAdmission === 'server-validated-whole-request'
        ? (text: string) => ({ chunkCharacters: Math.max(2, text.length), contextCharacters: 0 })
        : (_text: string) => ({
            chunkCharacters: policy.chunkCharacters,
            contextCharacters: policy.contextCharacters ?? 0,
          });
    function service(
      window: ReturnType<typeof recipe>,
      mode: 'candidate' | 'prompt' = 'candidate',
    ) {
      return createNativeContentRatingService({
        store: options.store,
        executeDecision: options.executeDecision,
        allowReusableSourceCache,
        ...window,
        qualify: (input) => prove(sourceProof(input)),
        qualifyCandidate: (input) =>
          prove(mode === 'prompt' ? promptProof(input) : candidateProof(input)),
      });
    }
    const observations: {
      result: NativeContentRatingResult | NativeContentRatingCandidateClassification;
      proof: NativeEnhancedClassificationProof;
    }[] = [];
    let requestRejected = false;
    let unobservedWholeRequest = false;
    function collect(
      result: NativeContentRatingResult | NativeContentRatingCandidateClassification,
      proof: NativeEnhancedClassificationProof,
    ): void {
      // Read before any JSON projection. Preserve budget/cancel/error identity and
      // stop before a subsequent paid classification can be dispatched.
      if (result.privateFailure) {
        const { phase, cause } = result.privateFailure;
        if (
          policy?.contextAdmission === 'server-validated-whole-request' &&
          phase === 'decision' &&
          cause instanceof NativeDecisionExecutionError &&
          cause.code === 'http-status-400'
        ) {
          // Context overflow and safety refusal both remain unknown/error with
          // incomplete coverage and no levels. Do not retry, split or try another source.
          requestRejected = true;
        } else throw cause;
      }
      observations.push({ result, proof });
    }
    for (const input of sourceInputs) {
      if (
        policy.contextAdmission === 'server-validated-whole-request' &&
        !input.content.text.length
      ) {
        // The decision wire requires nonempty text. This mode does not promote
        // an unsubmitted payload to a server-validated current observation.
        unobservedWholeRequest = true;
        continue;
      }
      const window = recipe(input.content.text);
      const result = await service(window).rate(input);
      collect(
        result,
        sourceProof({
          operation,
          binding: input.binding,
          payloadSha256: sha256(input.content.text),
          ...window,
        }),
      );
      if (requestRejected) break;
    }
    if (candidate && !requestRejected) {
      const text = canonicalJsonString(candidate.data as Json);
      const payloadSha256 = sha256(text);
      if (
        !candidate.id ||
        !Number.isSafeInteger(candidate.revision) ||
        candidate.revision < 1 ||
        payloadSha256 !== candidate.hash
      ) {
        throw new Error('native-enhanced-classification-candidate-binding');
      }
      const input = {
        operation,
        candidate: { id: candidate.id, revision: String(candidate.revision), payloadSha256 },
        binding: {
          ...binding,
          coverage: coverage(`candidate:${candidate.id}:${candidate.revision}`, text),
        },
        content: { kind: 'text' as const, text },
      };
      const window = recipe(text);
      const result = await service(window, 'candidate').rateCandidate(input);
      collect(
        result.classification,
        candidateProof({
          operation,
          binding: input.binding,
          candidate: input.candidate,
          payloadSha256,
          ...window,
        }),
      );
    } else if (!candidate && promptText && !requestRejected) {
      const payloadSha256 = sha256(promptText);
      const input = {
        operation,
        candidate: { id: 'preflight-prompt', revision: '1', payloadSha256 },
        binding: { ...binding, coverage: coverage('prompt:preflight', promptText) },
        content: { kind: 'text' as const, text: promptText },
      };
      const window = recipe(promptText);
      const result = await service(window, 'prompt').rateCandidate(input);
      collect(
        result.classification,
        promptProof({
          operation,
          binding: input.binding,
          candidate: input.candidate,
          payloadSha256,
          ...window,
        }),
      );
    }
    let effective = latched;
    const hasExemptedSafeSources = exemptedSafeSources > 0 || reusedReferences.length > 0;
    // A refused normal attempt with zero sources/prompt has no observation to classify;
    // when all involved sources were already verified safe via current persisted tags, pending is false.
    let pending =
      unobservedWholeRequest || (observations.length === 0 && !latched && !hasExemptedSafeSources);
    // A later material/candidate may have waited on the model. Reopen every early
    // binding too, including completed cache hits, before using any observation.
    for (const { result, proof } of observations) {
      if (!(await prove(proof))) {
        pending = true;
        continue;
      }
      const observed = result.observation;
      if (
        observed.status !== 'current' ||
        observed.rubricVersion !== capture.config.rubricVersion
      ) {
        pending = true;
        continue;
      }
      if (!result.complete || !observed.coverage.complete) pending = true;
      effective ||=
        (capture.config.sexAuto.enabled &&
          sex.indexOf(observed.levels.sex) >= sex.indexOf(capture.config.sexAuto.threshold)) ||
        (capture.config.violenceAuto.enabled &&
          violence.indexOf(observed.levels.violence) >=
            violence.indexOf(capture.config.violenceAuto.threshold));
    }
    await current();
    return {
      effective,
      pending,
      references: [
        ...reusedReferences,
        ...observations.map(({ result }) => ({
          observationId: result.observation.id,
          cache: result.cache,
        })),
      ],
    };
  };
}
