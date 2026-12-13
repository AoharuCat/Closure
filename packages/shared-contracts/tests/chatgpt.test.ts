import { describe, expect, it } from 'vitest';
import {
  buildChatGPTPlanModelTarget,
  chatGPTActionResultSchema,
  chatGPTAuthRefSchema,
  chatGPTLoginInputSchema,
  chatGPTPlanModelTargetSchema,
  type ChatGPTSnapshot,
} from '../src/contracts/chatgpt';
describe('ChatGPT IPC boundary', () => {
  it('accepts finite action results and rejects secret fields/raw errors', () => {
    const snapshot = {
      connections: [],
      planNoticeRequired: false,
      catalog: { status: 'idle', models: [] },
    };
    expect(chatGPTActionResultSchema.parse({ ok: true, snapshot })).toEqual({ ok: true, snapshot });
    expect(
      chatGPTActionResultSchema.safeParse({ ok: false, error: 'raw-token-body' }).success,
    ).toBe(false);
    expect(
      chatGPTActionResultSchema.safeParse({ ok: false, error: 'network', cause: 'secret' }).success,
    ).toBe(false);
    expect(
      chatGPTActionResultSchema.safeParse({
        ok: true,
        snapshot: { ...snapshot, accessToken: 'secret' },
      }).success,
    ).toBe(false);
  });
  it('requires opaque UUID references and finite login input', () => {
    expect(chatGPTAuthRefSchema.safeParse('chatgpt-plan:v1:../../auth').success).toBe(false);
    expect(
      chatGPTLoginInputSchema.safeParse({ enablePlan: true, baseUrl: 'https://evil.invalid' })
        .success,
    ).toBe(false);
  });
  it('builds a plan target only for the selected authorized catalog and excludes API-key settings', () => {
    const connectionId = '66f4ca70-1ab7-4a37-b138-dfa3ba4c7bf9';
    const snapshot: ChatGPTSnapshot = {
      selectedConnectionId: connectionId,
      planNoticeRequired: true,
      connections: [
        {
          connectionId,
          authRef: `chatgpt-plan:v1:${connectionId}`,
          label: 'ChatGPT',
          identity: 'verified',
          plan: 'authorized',
          status: 'connected',
          remoteRevocation: 'not-requested',
        },
      ],
      catalog: {
        status: 'ready',
        connectionId,
        models: [{ slug: 'chosen', displayName: 'Chosen' }],
      },
    };
    const target = buildChatGPTPlanModelTarget(snapshot, 'logical-provider-key', 'chosen');
    expect(target).toEqual({
      protocol: 'openai-chatgpt',
      modality: 'text',
      keyId: 'logical-provider-key',
      modelId: 'chosen',
      auth: { kind: 'chatgpt-plan', ref: `chatgpt-plan:v1:${connectionId}` },
    });
    expect(chatGPTPlanModelTargetSchema.safeParse({ ...target, apiKey: 'secret' }).success).toBe(
      false,
    );
    expect(
      chatGPTPlanModelTargetSchema.safeParse({ ...target, baseUrl: 'https://evil.invalid' })
        .success,
    ).toBe(false);
    expect(buildChatGPTPlanModelTarget(snapshot, 'key', 'not-listed')).toBeUndefined();
    expect(
      buildChatGPTPlanModelTarget(
        { ...snapshot, catalog: { ...snapshot.catalog, connectionId: undefined } },
        'key',
        'chosen',
      ),
    ).toBeUndefined();
    expect(
      buildChatGPTPlanModelTarget(
        { ...snapshot, connections: [{ ...snapshot.connections[0], plan: 'not-authorized' }] },
        'key',
        'chosen',
      ),
    ).toBeUndefined();
  });
});
