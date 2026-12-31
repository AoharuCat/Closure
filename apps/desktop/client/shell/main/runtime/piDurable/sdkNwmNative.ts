import type { PiNativeOperationOneShotInput, SdkNwmViewBinding } from '@closure/shared-contracts';
import type { NarrativeReadScope } from '../../db/narrativeReadQualification';
import { publishedVectorIntegrationOwner } from '../../db/vectorIntegration';
import type { SdkNwmProject } from '../../graphRag/application';
import type { createSdkNwmHostCallbacks as CreateSdkNwmHostCallbacksFn } from '../../graphRag/hostCallbacks';
import { getPiDurableHostPorts } from '@closure/shell-core/core/piDurableHostPorts';
import type { SdkNwmOperationAuthority } from '@closure/storage-engine/graphRag/embeddedSqliteRuntime';
import { nativeSourceHash } from '@closure/shell-core/core/storeRuntimeCore';
import {
  withNativeRemoteEmbeddingAdmission,
  type NativeRemoteEmbeddingAdmission,
} from '@closure/pi-runtime-host/model/remoteEmbeddingProvider';

export type SdkNwmNativeEmbedding = SdkNwmProject['embedding'];
export interface SdkNwmNativeQueryInput {
  readonly scope: NarrativeReadScope;
  readonly binding: SdkNwmViewBinding;
  readonly embedding: SdkNwmNativeEmbedding;
  readonly signal?: AbortSignal;
}
export interface SdkNwmNativeAuthority extends SdkNwmOperationAuthority {
  /** Abort callbacks, join provider work and its physical resource drain. */
  close(): Promise<void>;
}

/** Select the real published physical owner. Permission is issued separately. */
export function captureSdkNwmEmbedding(embedding: SdkNwmNativeEmbedding) {
  const owner = publishedVectorIntegrationOwner();
  if (
    !owner ||
    owner.provider !== embedding.provider ||
    owner.selectionRevision !== embedding.selectionRevision ||
    owner.provider.descriptor.recipeId !== embedding.recipeId
  )
    throw new Error('sdk-nwm/native-embedding-owner-mismatch');
  const descriptor = nativeSourceHash(owner.provider.descriptor);
  const assertCurrent = () => {
    owner.assertCurrent();
    if (
      publishedVectorIntegrationOwner() !== owner ||
      owner.provider !== embedding.provider ||
      owner.selectionRevision !== embedding.selectionRevision ||
      nativeSourceHash(owner.provider.descriptor) !== descriptor
    ) {
      throw new Error('sdk-nwm/native-embedding-owner-changed');
    }
  };
  assertCurrent();
  return { owner, descriptor, assertCurrent };
}

/** Used only by the native issuers after their actual store/authority checks.
 * Contains callback lifetime adaptation, not permission issuance. */
export function createSdkNwmNativeAuthority(input: {
  kind: 'index' | 'query';
  binding: SdkNwmViewBinding;
  scope: NarrativeReadScope;
  embedding: SdkNwmNativeEmbedding;
  signal: AbortSignal;
  assertCurrent(): void;
  revalidate(): Promise<void>;
  model?: Omit<PiNativeOperationOneShotInput, 'userContent' | 'history' | 'systemPrompt' | 'abort'>;
  remote?: NativeRemoteEmbeddingAdmission;
}): SdkNwmNativeAuthority {
  const physical = captureSdkNwmEmbedding(input.embedding);
  if (physical.owner.provider.descriptor.mode === 'remote' && !input.remote)
    throw new Error('sdk-nwm/native-remote-embedding-budget-unavailable');
  const embed = <T>(work: () => Promise<T>) =>
    input.remote ? withNativeRemoteEmbeddingAdmission(input.remote, work) : work();
  const binding = structuredClone(input.binding),
    bindingHash = nativeSourceHash(binding);
  const contextHash = nativeSourceHash(input.scope.context);
  const stopping = new AbortController(),
    signal = AbortSignal.any([input.signal, stopping.signal]);
  const flights = new Set<Promise<unknown>>();
  let closing: Promise<void> | undefined;
  const assertScopeBinding = () => {
    if (
      nativeSourceHash(input.scope.context) !== contextHash ||
      binding.projectId !== input.scope.projectId ||
      binding.embeddingRecipeId !== input.embedding.recipeId
    )
      throw new Error('sdk-nwm/native-scope-binding-changed');
  };
  const assertAuthorityLive = () => {
    signal.throwIfAborted();
    physical.assertCurrent();
    input.assertCurrent();
    assertScopeBinding();
  };
  const assertCurrent = () => {
    assertAuthorityLive();
    input.scope.assertSourcesCurrent();
  };
  const revalidate = async () => {
    assertAuthorityLive();
    // Query callers perform extra read-context narrowing in input.revalidate();
    // index callers delegate solely to admitted.assertAction(), which scope.revalidate() already runs.
    if (input.kind === 'query') await input.revalidate();
    await input.scope.revalidate();
    assertAuthorityLive();
  };
  const model = input.model;
  const authority: SdkNwmNativeAuthority = {
    signal,
    revalidatedScope: input.scope,
    assertCurrent,
    revalidate,
    callback(request, call) {
      assertCurrent();
      if (
        nativeSourceHash(call.command.binding) !== bindingHash ||
        (input.kind === 'index'
          ? call.command.method !== 'build' ||
            request.kind !== 'embed' ||
            request.role !== 'document'
          : call.command.method !== 'retrieve' ||
            (request.kind === 'embed' && request.role !== 'query'))
      ) {
        throw new Error('sdk-nwm/native-callback-purpose-mismatch');
      }
      const running = Promise.resolve().then(async () => {
        await revalidate();
        const callbackSignal = AbortSignal.any([signal, call.signal]);
        callbackSignal.throwIfAborted();
        if (model) {
          const createCallbacks = getPiDurableHostPorts().sdkNwmHostCallbacks
            ?.createSdkNwmHostCallbacks as typeof CreateSdkNwmHostCallbacksFn | undefined;
          if (typeof createCallbacks !== 'function')
            throw new Error(
              'core-port-unregistered:piDurableHostPorts.sdkNwmHostCallbacks.createSdkNwmHostCallbacks',
            );
          const callbacks = createCallbacks({
            model,
            embedding: {
              provider: physical.owner.provider,
              context: {
                projectId: binding.projectId,
                requestId: `${model.invocationKey}:sdk:${call.operationId}:${call.callbackId}`,
                logicalQueryId: model.invocationKey,
                indexGeneration: binding.generationId,
                selectionRevision: input.embedding.selectionRevision,
                priority: 'foreground',
                signal,
                assertCurrent,
              },
              async execute(_call, work) {
                await revalidate();
                return embed(work);
              },
            },
          });
          const result = await callbacks(request, { ...call, signal: callbackSignal });
          assertCurrent();
          return result;
        }
        if (request.kind !== 'embed') throw new Error('sdk-nwm/native-index-llm-forbidden');
        const assertCallbackCurrent = () => {
          callbackSignal.throwIfAborted();
          physical.assertCurrent();
          input.assertCurrent();
          assertScopeBinding();
        };
        const result = await embed(() =>
          physical.owner.provider.embed(
            {
              projectId: binding.projectId,
              requestId: `${call.operationId}:${call.callbackId}`,
              logicalQueryId: call.operationId,
              indexGeneration: binding.generationId,
              selectionRevision: input.embedding.selectionRevision,
              priority: 'background',
              signal: callbackSignal,
              assertCurrent: assertCallbackCurrent,
            },
            request.texts.map((text) => ({ kind: 'document' as const, title: '', text })),
          ),
        );
        callbackSignal.throwIfAborted();
        assertCurrent();
        if (
          result.projectId !== binding.projectId ||
          result.requestId !== `${call.operationId}:${call.callbackId}` ||
          result.indexGeneration !== binding.generationId ||
          result.selectionRevision !== input.embedding.selectionRevision ||
          result.recipe.id !== binding.embeddingRecipeId ||
          result.vectors.length !== request.texts.length
        ) {
          throw new Error('sdk-nwm/native-embedding-result-mismatch');
        }
        return { kind: 'embed' as const, recipeId: result.recipe.id, vectors: result.vectors };
      });
      flights.add(running);
      void running.then(
        () => flights.delete(running),
        () => flights.delete(running),
      );
      return running;
    },
    close() {
      closing ??= (async () => {
        stopping.abort(new Error('sdk-nwm/native-callbacks-closed'));
        await Promise.allSettled([...flights]);
        // Provider cancellation may settle its JS promise before inference exits.
        await physical.owner.resources.drain();
      })();
      return closing;
    },
  };
  assertCurrent();
  return authority;
}
