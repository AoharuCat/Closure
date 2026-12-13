/** IPC projections must match the exact native reply/request/span, not UI display ids. */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  readWorkbenchRecall,
  queryWorkbenchRecall,
  readWorkbenchRecallEvidence,
  cancelWorkbenchRecall,
} from '../src/shared/api/workbench';
import { basis, handle, readResult, queryResult, evidenceResult } from './workbenchRecallFixtures';
const ports = { read: vi.fn(), query: vi.fn(), evidence: vi.fn(), cancel: vi.fn() };
beforeEach(() => {
  vi.clearAllMocks();
  ports.read.mockResolvedValue(readResult());
  ports.query.mockImplementation(async (input) => queryResult(input));
  ports.evidence.mockImplementation(async (input) => evidenceResult(input));
  ports.cancel.mockResolvedValue({ cancelled: true });
  window.closureDesktop = {
    ...window.closureDesktop,
    agent: {
      ...(window.closureDesktop?.agent ?? {}),
      readWorkbenchRecall: ports.read,
      queryWorkbenchRecall: ports.query,
      readWorkbenchRecallEvidence: ports.evidence,
      cancelWorkbenchRecall: ports.cancel,
    },
  } as never;
});
describe('strict recall UI bridge', () => {
  it('keeps unknown delivery and unchanged exact reply locator', async () => {
    expect(await readWorkbenchRecall(basis)).toMatchObject({
      status: 'ok',
      sentCount: 0,
      delivery: 'unknown',
    });
    expect(ports.read).toHaveBeenCalledWith(basis);
  });
  it.each(['projectPath', 'sessionId', 'entryId', 'operation'] as const)(
    'rejects mismatched %s response identity',
    async (field) => {
      const result = readResult();
      if (field === 'operation') result.identity.operation.sessionId = 'foreign';
      else result.identity[field] = field === 'entryId' ? '999' : 'foreign';
      ports.read.mockResolvedValue(result);
      await expect(readWorkbenchRecall(basis)).rejects.toThrow('owner mismatch');
    },
  );
  it('refuses legacy pi@ display ids before IPC', async () => {
    await expect(readWorkbenchRecall({ ...basis, entryId: 'pi@72' })).rejects.toThrow();
    expect(ports.read).not.toHaveBeenCalled();
  });
  it.each(['requestId', 'question'] as const)(
    'rejects a query result for another %s',
    async (field) => {
      const request = { basis, requestId: 'q1', question: 'The letter?' };
      ports.query.mockResolvedValue({ ...queryResult(request), [field]: 'different' });
      await expect(queryWorkbenchRecall(request)).rejects.toThrow('query mismatch');
    },
  );
  it.each(['mode', 'revision', 'handle'] as const)(
    'rejects changed %s in evidence expansion',
    async (field) => {
      const request = { basis, handle, mode: 'historical' as const };
      const result = evidenceResult(request);
      ports.evidence.mockResolvedValue({
        ...result,
        [field]:
          field === 'handle'
            ? { ...handle, charStart: 11 }
            : field === 'mode'
              ? 'current'
              : 'newer-revision',
      });
      await expect(readWorkbenchRecallEvidence(request)).rejects.toThrow('locator mismatch');
    },
  );
  it('passes typed refusal through and does not invent cancelled success', async () => {
    ports.read.mockResolvedValue({ status: 'refused', reason: 'scope-invalid' });
    expect(await readWorkbenchRecall(basis)).toEqual({
      status: 'refused',
      reason: 'scope-invalid',
    });
    ports.cancel.mockResolvedValue({ cancelled: false });
    expect(await cancelWorkbenchRecall({ basis, requestId: 'q1' })).toEqual({ cancelled: false });
  });
});
