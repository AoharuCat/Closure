import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { GenerateTextFn, GenerateTextRequest } from '@closure/desktop-agent';
import { ProtocolNotImplementedError } from '@closure/model-protocols';
import { generateTextPayloadSchema, type TextGenerationRequest } from '@closure/shared-contracts';
import { readModelConfigFromDisk } from '@closure/shell-core/config/modelConfigReaders';
import {
  assertNotShowcaseSandboxBilling,
  isShowcaseSandboxTarget,
} from '@closure/shell-core/core/showcaseExecutionPolicy';
import { getProject } from '@closure/storage-engine/db/projectRepository';
import { runWithoutRunPhaseObserver } from '@closure/shell-core/model/runPhaseContext';
import * as localPolicy from '@closure/pi-runtime-host/runtime/modelGateway/localOnlyPolicy';
import {
  extractOneShotPayload,
  mapThinkingControlToNative,
  oneShotResultToTextResponse,
  runRoutedNativeOneShot,
} from '@closure/pi-runtime-host/runtime/piDurable/nativeOneShotRouting';
import { getAgentRuntime } from './runLeaseRegistry';

function placeholderImageParts(message: unknown): unknown {
  if (
    !message ||
    typeof message !== 'object' ||
    !Array.isArray((message as { content?: unknown }).content)
  ) {
    return message;
  }
  return {
    ...message,
    content: (message as { content: unknown[] }).content.map((part) =>
      part !== null && typeof part === 'object' && (part as { type?: unknown }).type === 'image'
        ? {
            type: 'image',
            image: { b64Json: '__placeholder__', mimeType: 'application/octet-stream' },
          }
        : part,
    ),
  };
}

function assertAgentGenerateBodyValid(body: GenerateTextRequest): void {
  const strict = generateTextPayloadSchema.safeParse(body);
  if (strict.success) return;
  const request = body.request;
  const probe = {
    ...body,
    ...(request === undefined
      ? {}
      : {
          request: {
            ...request,
            ...(Array.isArray(request.messages)
              ? { messages: request.messages.map(placeholderImageParts) }
              : {}),
          },
        }),
  };
  const retried = generateTextPayloadSchema.safeParse(probe);
  if (retried.success) return;
  throw new Error(
    `agent generate body failed schema validation: ${retried.error.issues
      .slice(0, 3)
      .map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`)
      .join('; ')}`,
  );
}

export function createBackgroundRerankIdentity(input: {
  projectPath: string | undefined;
  requestId: string;
  logicalQueryId: string;
  signal: AbortSignal;
}): import('@closure/shell-core/model/localReranker/types').RerankRequestIdentity | undefined {
  if (!input.projectPath || !input.projectPath.trim()) return undefined;
  if (isShowcaseSandboxTarget({ projectPath: input.projectPath, projectDir: input.projectPath })) {
    return undefined;
  }
  try {
    const project = getProject(path.resolve(input.projectPath));
    if (
      project?.projectId &&
      !isShowcaseSandboxTarget({ projectId: project.projectId, projectPath: input.projectPath })
    ) {
      return {
        projectId: project.projectId,
        requestId: input.requestId,
        logicalQueryId: input.logicalQueryId,
        priority: 'background',
        signal: input.signal,
      };
    }
  } catch {
    // Unregistered/mocked DB keeps rerankIdentity optional.
  }
  return undefined;
}

export function createGenerateTextImpl(): GenerateTextFn {
  return async (body, abort, callbacks) => {
    assertAgentGenerateBodyValid(body);
    const request = body.request;
    const sessionId = request.sessionId;
    if (typeof sessionId !== 'string' || sessionId.length === 0) {
      throw new ProtocolNotImplementedError('pi one-shot: session-project-unassociated');
    }
    const session = getAgentRuntime().getSession(sessionId);
    const projectPath = session?.projectPath;
    assertNotShowcaseSandboxBilling({ projectPath });
    if (typeof projectPath !== 'string' || projectPath.length === 0) {
      throw new ProtocolNotImplementedError('pi one-shot: session-project-unassociated');
    }
    const modelConfig = localPolicy.isProjectLocalOnly(projectPath)
      ? readModelConfigFromDisk()
      : undefined;
    if (modelConfig)
      localPolicy.assertRefLocalForProject(projectPath, modelConfig, body.ref, 'generate');
    const fallbacks = modelConfig
      ? localPolicy.filterLocalFallbacks(projectPath, modelConfig, body.fallbacks)
      : body.fallbacks;
    const payload = extractOneShotPayload(request as unknown as TextGenerationRequest);
    if (payload === undefined || (request.tools?.length ?? 0) > 0) {
      throw new ProtocolNotImplementedError('pi one-shot: request-shape-unsupported');
    }
    const thinkingLevel = mapThinkingControlToNative(request.thinking);
    const rawInvocationKey = request.invocation?.invocationKey?.trim() ?? '';
    const invocation =
      request.invocation !== undefined && rawInvocationKey.length > 0
        ? { invocationKey: rawInvocationKey, attempt: request.invocation.attempt ?? 1 }
        : { invocationKey: `adhoc:${sessionId}:${randomUUID()}`, attempt: 1 };
    const oneShotLane = request.lane ?? 'dialogue';
    const apiDefaultsGeneration = {
      ...(callbacks?.onDelta === undefined ? { responseMode: 'json' as const } : {}),
      ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
      ...(request.cacheControl !== undefined ? { cacheControl: request.cacheControl } : {}),
    };
    const apiDefaults = {
      ...(request.maxTokens !== undefined ? { maxOutputTokens: request.maxTokens } : {}),
      ...(Object.keys(apiDefaultsGeneration).length > 0
        ? { generation: apiDefaultsGeneration }
        : {}),
    };
    const generation = {
      ...(callbacks?.onDelta !== undefined ? { responseMode: 'stream' as const } : {}),
      ...(request.thinking !== undefined ? { thinking: request.thinking } : {}),
    };
    const invokeOneShot = () =>
      runRoutedNativeOneShot({
        projectPath,
        source: 'agent-generate',
        invocationKey: invocation.invocationKey,
        attempt: invocation.attempt,
        modelRef: body.ref,
        system: payload.system,
        history: payload.history,
        user: payload.user,
        thinkingLevel,
        fallbacks,
        ...(Object.keys(apiDefaults).length > 0 ? { apiDefaults } : {}),
        ...(Object.keys(generation).length > 0 ? { generation } : {}),
        onDelta: undefined,
        ...(callbacks?.onDelta !== undefined ? { onGenerationDelta: callbacks.onDelta } : {}),
        ...(callbacks?.onFallback !== undefined ? { onFallback: callbacks.onFallback } : {}),
        origin: { sessionId, lane: oneShotLane },
        priorityHint: oneShotLane === 'dialogue' ? 'P1' : 'P2',
        abortSignal: abort,
      });
    const routed = await (oneShotLane === 'dialogue'
      ? invokeOneShot()
      : runWithoutRunPhaseObserver(invokeOneShot));
    return oneShotResultToTextResponse(routed);
  };
}
