import {
  OPENROUTER_DECISIONS_DEFAULT_ENDPOINT,
  type DecisionRequest,
} from '@closure/shared-contracts';
import {
  LLAMA_DECISION_SOURCE_REVISION,
  type DecisionPrepareOptions,
} from '@closure/model-protocols';
import {
  H2O_CATALOG_PRESET,
  H2O_DEFAULT_MODEL_REVISION,
  H2O_LLAMA_COMPATIBILITY,
} from '@closure/shell-core/model/localLlama/h2oCatalogPreset';
import type {
  LocalLlamaDecisionRuntime,
  LocalLlamaRegistration,
} from '../../model/localLlama/owner';
import type { FrozenDecisionSelection } from './nativeEnhancedCapture';
import type { NativeDecisionQualification } from './nativeDecisionExecutor';

function unsupported(reason: string): never {
  throw new Error(`enhanced-generation/decision-qualification:${reason}`);
}

function isLoopbackHttpEndpoint(url: URL): boolean {
  return (
    url.protocol === 'http:' &&
    (url.hostname === '127.0.0.1' ||
      url.hostname === 'localhost' ||
      url.hostname === '[::1]' ||
      url.hostname === '::1')
  );
}

/** Documented hosted and managed local choice adapters, reviewed 2026-11-14:
 * https://aistudio.google.com/docs/decisions-api
 * https://openrouter.ai/docs/api-reference/decisions
 * https://docs.liquid.ai/lfm/models/d1
 * https://docs.typesafe.ai/models
 *
 * This registers the wire interpretation, not model accuracy or calibration.
 * prepareDecisionRequest still validates the complete wire input before budget
 * admission; parseDecisionResponse preserves the provider's selected choice.
 * Credential, source, task authority and live selection checks remain native.
 */
export function qualifyNativeEnhancedDecision(input: {
  selection: FrozenDecisionSelection;
  request: DecisionRequest;
  localRuntime?: LocalLlamaDecisionRuntime;
  localRegistration?: LocalLlamaRegistration;
}): NativeDecisionQualification {
  const { selection, request } = input;
  const { backend } = request;
  if (
    selection.connection.backend !== backend ||
    selection.modelRef.keyId !== request.model.keyId ||
    selection.modelRef.modelId !== request.model.modelId
  )
    unsupported('selection-binding');

  if (backend === 'semif') unsupported('local-runtime-registration-required');
  // Noul needs an independently calibrated host policy. Score needs a separate
  // ordinal policy; neither is supplied by this selected-choice registration.
  if (!request.questions.length || request.questions.some((question) => question.type !== 'choice'))
    unsupported('choice-only');
  if (
    request.questions.some(
      (question) =>
        question.type === 'choice' &&
        (question.choices.length < 2 || question.choices.length > 255),
    )
  )
    unsupported('choice-count');

  if (backend === 'llama-systemone') {
    // Neither a bare loopback URL nor a model path proves a loaded, owned runtime.
    if (!input.localRuntime) unsupported('local-runtime-registration-required');
    if (selection.connection.backend !== 'llama-systemone') return unsupported('selection-binding');
    let endpoint: URL;
    try {
      endpoint = new URL(selection.connection.endpoint);
    } catch {
      return unsupported('endpoint-unregistered');
    }
    if (
      !isLoopbackHttpEndpoint(endpoint) ||
      endpoint.pathname.replace(/\/$/, '') !== '/v1/systemone' ||
      endpoint.username ||
      endpoint.password ||
      endpoint.search ||
      endpoint.hash
    ) {
      unsupported('endpoint-unregistered');
    }
    if (!request.model.modelId.trim()) unsupported('model-unregistered');

    const runtimeRegistration =
      input.localRegistration ??
      (
        input.localRuntime as {
          getRegistration?: () => LocalLlamaRegistration | undefined;
          lifecycle?: { residency?: { registration?: LocalLlamaRegistration } };
        }
      ).getRegistration?.() ??
      (
        input.localRuntime as {
          lifecycle?: { residency?: { registration?: LocalLlamaRegistration } };
        }
      ).lifecycle?.residency?.registration;
    let modelRevision: string;
    let llama: NonNullable<DecisionPrepareOptions['llama']>;
    if (runtimeRegistration) {
      let registeredUrl: URL;
      try {
        registeredUrl = new URL(runtimeRegistration.endpoint);
      } catch {
        return unsupported('local-runtime-registration-required');
      }
      if (
        registeredUrl.origin !== endpoint.origin ||
        registeredUrl.pathname.replace(/\/$/, '') !== endpoint.pathname.replace(/\/$/, '') ||
        runtimeRegistration.llama.modelId !== request.model.modelId
      ) {
        unsupported('local-runtime-registration-required');
      }
      modelRevision = runtimeRegistration.modelRevision;
      llama = {
        modelId: runtimeRegistration.llama.modelId,
        serverRevision: runtimeRegistration.llama.serverRevision,
        questionTypes: [...runtimeRegistration.llama.questionTypes],
        maxChoices: runtimeRegistration.llama.maxChoices,
        ...(runtimeRegistration.llama.imageMimeTypes === undefined
          ? {}
          : { imageMimeTypes: [...runtimeRegistration.llama.imageMimeTypes] }),
      };
    } else if (request.model.modelId === H2O_CATALOG_PRESET.modelId) {
      modelRevision = request.modelRevision ?? H2O_DEFAULT_MODEL_REVISION;
      llama = {
        modelId: H2O_CATALOG_PRESET.modelId,
        serverRevision: H2O_LLAMA_COMPATIBILITY.serverRevision,
        questionTypes: [...H2O_LLAMA_COMPATIBILITY.questionTypes],
        maxChoices: H2O_LLAMA_COMPATIBILITY.maxChoices,
      };
    } else if (request.modelRevision) {
      modelRevision = request.modelRevision;
      llama = {
        modelId: request.model.modelId,
        serverRevision: LLAMA_DECISION_SOURCE_REVISION,
        questionTypes: ['choice'],
        maxChoices: 255,
      };
    } else {
      return unsupported('model-unregistered');
    }

    if (request.modelRevision !== undefined && request.modelRevision !== modelRevision) {
      unsupported('selection-binding');
    }
    if (!llama.questionTypes.includes('choice')) unsupported('choice-only');
    if (
      request.questions.some(
        (question) => question.type === 'choice' && question.choices.length > llama.maxChoices,
      )
    ) {
      unsupported('choice-count');
    }
    try {
      input.localRuntime.assertSelection({
        endpoint: selection.connection.endpoint,
        modelRevision,
        llama,
      });
    } catch {
      unsupported('local-runtime-registration-required');
    }

    return {
      provenance: `closure-local-selected-choice-v1/2026-11-14/llama-systemone/${request.model.modelId}`,
      rubricVersion: request.rubricVersion,
      adapterVersion: request.adapterVersion,
      modelRevision,
      prepareOptions: { llama: structuredClone(llama) },
      registeredFacts: {
        provenance: 'llama-systemone-selected-choice-zero-output/2026-11-14',
        zeroOutputTokens: true as const,
      },
      usageUpperBound: {
        scope: 'request',
        usage: {
          measurement: 'estimated',
          inputTokens: H2O_LLAMA_COMPATIBILITY.contextSize,
          outputTokens: 0,
        },
      },
    };
  }

  // Hosted adapters cannot attest a caller-supplied weights revision.
  if (request.modelRevision !== undefined) unsupported('remote-model-revision-unverified');

  const openRouterDefaultUrl = new URL(OPENROUTER_DECISIONS_DEFAULT_ENDPOINT);
  let origin: string;
  let path: string;
  let modelRegistered: boolean;
  switch (backend) {
    case 'google-decisions':
      origin = 'https://generativelanguage.googleapis.com';
      path = '/v1beta/decisions';
      modelRegistered = request.model.modelId === 'gemini-decision-1';
      if (request.questions.length > 1000) unsupported('google-question-count');
      break;
    case 'openrouter-decisions':
      origin = openRouterDefaultUrl.origin;
      path = openRouterDefaultUrl.pathname.replace(/\/$/, '');
      modelRegistered = request.model.modelId.trim().length > 0;
      break;
    case 'liquid-systemone':
      origin = 'https://api.liquid.ai';
      path = '/decisions/v1/systemone';
      modelRegistered = ['d1.1', 'd1-ultra'].includes(request.model.modelId);
      break;
    case 'typesafe-systemone':
      origin = 'https://api.typesafe.ai';
      path = '/v1/systemone';
      // Moving aliases are not a version registration. Both versioned releases
      // explicitly document text/PNG/JPEG and provider-selected choice support.
      modelRegistered = ['jev-1.13.0', 'jev-1.14.0'].includes(request.model.modelId);
      break;
    default:
      return unsupported('backend-unregistered');
  }
  if (!modelRegistered) unsupported('model-unregistered');
  if (selection.connection.backend === 'semif') return unsupported('selection-binding');
  let endpoint: URL;
  try {
    endpoint = new URL(selection.connection.endpoint);
  } catch {
    return unsupported('endpoint-unregistered');
  }
  // A custom proxy needs its own registration; the provider name is not proof.
  if (
    endpoint.origin !== origin ||
    endpoint.pathname.replace(/\/$/, '') !== path ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  )
    unsupported('endpoint-unregistered');

  return {
    provenance: `closure-hosted-selected-choice-v1/${backend === 'openrouter-decisions' ? '2026-11-14' : '2026-11-13'}/${backend}/${request.model.modelId}`,
    // Exact request binding only; these strings do not qualify semantic truth.
    rubricVersion: request.rubricVersion,
    adapterVersion: request.adapterVersion,
    ...(backend === 'typesafe-systemone'
      ? { prepareOptions: { typesafeImageModelQualified: true } }
      : {}),
    // Documented service maxima, never observed counters or a tokenizer guess.
    ...(backend === 'google-decisions'
      ? {
          registeredFacts: {
            provenance: 'google-decisions-selected-choice-zero-output/2026-11-13',
            zeroOutputTokens: true as const,
          },
          usageUpperBound: {
            scope: 'request',
            usage: { measurement: 'estimated', inputTokens: 262144, outputTokens: 0 },
          },
        }
      : backend === 'liquid-systemone'
        ? {
            usageUpperBound: {
              scope: 'request',
              usage: { measurement: 'estimated', outputTokens: 0 },
            },
          }
        : {}),
  };
}
