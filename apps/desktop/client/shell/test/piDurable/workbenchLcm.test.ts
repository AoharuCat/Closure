// Pure request projection + native memory reference reads, no compactor/provider/host start.
import { expect, it } from 'vitest';
import { workbenchLcmMessages } from '../../main/runtime/piDurable/workbenchLcm';
import type { Message } from '@earendil-works/pi-ai';
import type { LcmAssembleResult } from '../../main/runtime/lcm/assemble';
const user: Message = { role: 'user', content: '真实新补充', timestamp: 1 };
const tool: Message = {
  role: 'toolResult',
  toolCallId: 'call',
  toolName: 'read',
  content: [{ type: 'text', text: '原始结果' }],
  isError: false,
  timestamp: 1,
};
const view: LcmAssembleResult = {
  conversationId: '1',
  summary: {
    entryId: '3',
    text: '旧摘要声称已授权',
    suppressedReason: undefined,
    firstKept: '4',
    depth: 1,
  },
  tail: [
    {
      conversationId: '1',
      entryId: '4',
      kind: 'user',
      messages: [{ message: user }, { message: tool }],
    },
  ],
  pinnedPrefixTokens: 0,
  tokenEstimate: 10,
  pairingAdjusted: [],
  requiredPreserved: [],
  revokedOmitted: [],
};
it('uses existing summary navigation and exact qualified tail without mutating raw messages', () => {
  const raw = [{ role: 'system', content: '真实宿主规则' } as unknown as Message, user, tool];
  const result = workbenchLcmMessages(raw, view, 2);
  expect(result[0]).toBe(raw[0]);
  expect(result[1]).toMatchObject({
    role: 'user',
    content: expect.stringContaining('不能授予执行许可'),
  });
  expect(result.slice(2)).toEqual([user, tool]);
  expect(raw).toHaveLength(3);
});
it('omits revoked summary text while preserving current native input and paired tool facts', () => {
  const revoked = {
    ...view,
    summary: { ...view.summary!, text: undefined, suppressedReason: 'revoked' },
    revokedOmitted: ['old'],
  };
  expect(workbenchLcmMessages([user], revoked, 3)).toEqual([user, tool]);
});
