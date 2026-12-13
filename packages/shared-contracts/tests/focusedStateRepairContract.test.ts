import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as browserBarrel from '../src/browser-index';
import { FOCUSED_REPAIR_CHANNELS } from '../src/contracts/channels';
import {
  FOCUSED_REPAIR_INSTRUCTION_MAX_CHARS,
  FOCUSED_REPAIR_MAX_CANDIDATE_OPS,
  FOCUSED_REPAIR_MAX_RETRIES,
  focusedRepairCommitInputSchema,
  focusedRepairDiffEntrySchema,
  focusedRepairErrorCodeSchema,
  focusedRepairPreviewInputSchema,
  focusedRepairUndoInputSchema,
} from '../src/contracts/focused-state-repair';
import {
  getIpcChannelPolicy,
  PRELOAD_MAX_TOP_LEVEL_KEYS,
  PRELOAD_NAMESPACE_MEMBERS,
  PRELOAD_TOP_LEVEL_KEYS,
} from '../src/ipc/channelRegistry';

const VALID_SHA256 = 'a'.repeat(64);
const HERE = dirname(fileURLToPath(import.meta.url));

describe('focused-state-repair zero-trust Zod schemas', () => {
  it('validates preview input and trims instruction while enforcing bounds and .strict()', () => {
    const ok = focusedRepairPreviewInputSchema.safeParse({
      projectPath: 'C:/projects/demo',
      chapterId: 'ch-001',
      instruction: '  修正主角此时尚未拿到青铜钥匙  ',
      targetAxes: ['physical', 'cognitive'],
    });
    expect(ok.success).toBe(true);
    if (ok.success) {
      expect(ok.data.instruction).toBe('修正主角此时尚未拿到青铜钥匙');
    }

    expect(
      focusedRepairPreviewInputSchema.safeParse({
        projectPath: 'C:/projects/demo',
        chapterId: 'ch-001',
        instruction: '   ',
      }).success,
    ).toBe(false);

    expect(
      focusedRepairPreviewInputSchema.safeParse({
        projectPath: 'C:/projects/demo',
        chapterId: 'ch-001',
        instruction: '字'.repeat(FOCUSED_REPAIR_INSTRUCTION_MAX_CHARS + 1),
      }).success,
    ).toBe(false);

    expect(
      focusedRepairPreviewInputSchema.safeParse({
        projectPath: 'C:/projects/demo',
        chapterId: 'ch-001',
        instruction: 'ok',
        allowAdult: true,
      }).success,
    ).toBe(false);
  });

  it('validates diff entry schema strictly', () => {
    const ok = focusedRepairDiffEntrySchema.safeParse({
      id: 'diff-1',
      subjectId: 'character:shen-yan',
      subjectName: '沈砚',
      axis: 'physical',
      sliceId: 'slice-12',
      storyTime: 12,
      path: '/inventory/bronze_key',
      op: 'remove',
      beforeValue: true,
      afterValue: undefined,
      rationale: '本章尚未获得青铜钥匙。',
    });
    expect(ok.success).toBe(true);

    expect(
      focusedRepairDiffEntrySchema.safeParse({
        id: 'diff-1',
        subjectId: 'character:shen-yan',
        axis: 'invalid-axis',
        sliceId: 'slice-12',
        storyTime: 12,
        path: '/inventory/bronze_key',
        op: 'remove',
        rationale: 'x',
      }).success,
    ).toBe(false);
  });

  it('enforces zero-trust commit input (only proposalId + CAS sha256 + optional selectedDiffIds)', () => {
    const ok = focusedRepairCommitInputSchema.safeParse({
      projectPath: 'C:/projects/demo',
      proposalId: 'prop-123',
      expectedBaseWorldSha256: VALID_SHA256,
      selectedDiffIds: ['diff-1', 'diff-2'],
    });
    expect(ok.success).toBe(true);

    expect(
      focusedRepairCommitInputSchema.safeParse({
        projectPath: 'C:/projects/demo',
        proposalId: 'prop-123',
        expectedBaseWorldSha256: 'A'.repeat(64),
      }).success,
    ).toBe(false);

    expect(
      focusedRepairCommitInputSchema.safeParse({
        projectPath: 'C:/projects/demo',
        proposalId: 'prop-123',
        expectedBaseWorldSha256: VALID_SHA256,
        selectedDiffIds: [],
      }).success,
    ).toBe(false);

    expect(
      focusedRepairCommitInputSchema.safeParse({
        projectPath: 'C:/projects/demo',
        proposalId: 'prop-123',
        expectedBaseWorldSha256: VALID_SHA256,
        selectedDiffIds: Array.from(
          { length: FOCUSED_REPAIR_MAX_CANDIDATE_OPS + 1 },
          (_, i) => `diff-${i}`,
        ),
      }).success,
    ).toBe(false);

    // Reject renderer-supplied raw patch payloads
    expect(
      focusedRepairCommitInputSchema.safeParse({
        projectPath: 'C:/projects/demo',
        proposalId: 'prop-123',
        expectedBaseWorldSha256: VALID_SHA256,
        patches: [{ subjectId: 'x', path: '/hp', op: 'replace', value: 999 }],
      }).success,
    ).toBe(false);
  });

  it('enforces zero-trust undo input (only undoToken + CAS sha256)', () => {
    const ok = focusedRepairUndoInputSchema.safeParse({
      projectPath: 'C:/projects/demo',
      undoToken: 'undo-456',
      expectedAfterWorldSha256: VALID_SHA256,
    });
    expect(ok.success).toBe(true);

    expect(
      focusedRepairUndoInputSchema.safeParse({
        projectPath: 'C:/projects/demo',
        undoToken: 'undo-456',
        expectedAfterWorldSha256: 'not-a-sha256',
      }).success,
    ).toBe(false);

    // Reject forged restoration payloads
    expect(
      focusedRepairUndoInputSchema.safeParse({
        projectPath: 'C:/projects/demo',
        undoToken: 'undo-456',
        expectedAfterWorldSha256: VALID_SHA256,
        previousAmendments: [],
      }).success,
    ).toBe(false);
  });

  it('covers all 14 stable error codes', () => {
    expect(focusedRepairErrorCodeSchema.options).toHaveLength(14);
  });
});

describe('focused-state-repair IPC registry & browser barrel isolation', () => {
  it('registers all 3 chapter.*FocusedRepair channels under chapter namespace without increasing top-level keys', () => {
    expect(PRELOAD_TOP_LEVEL_KEYS).toHaveLength(PRELOAD_MAX_TOP_LEVEL_KEYS);
    expect(PRELOAD_NAMESPACE_MEMBERS.chapter).toEqual(
      expect.arrayContaining(['previewFocusedRepair', 'commitFocusedRepair', 'undoFocusedRepair']),
    );

    expect(getIpcChannelPolicy(FOCUSED_REPAIR_CHANNELS.preview)).toMatchObject({
      channel: 'closure:focused-repair-preview',
      domain: 'chapter-chain',
      risk: 'billing',
      mainFrameOnly: true,
      sandboxPolicy: 'deny-showcase-billing',
      transport: 'invoke',
    });
    expect(getIpcChannelPolicy(FOCUSED_REPAIR_CHANNELS.commit)).toMatchObject({
      channel: 'closure:focused-repair-commit',
      domain: 'chapter-chain',
      risk: 'write',
      mainFrameOnly: true,
      sandboxPolicy: 'deny-showcase-write',
      transport: 'invoke',
    });
    expect(getIpcChannelPolicy(FOCUSED_REPAIR_CHANNELS.undo)).toMatchObject({
      channel: 'closure:focused-repair-undo',
      domain: 'chapter-chain',
      risk: 'write',
      mainFrameOnly: true,
      sandboxPolicy: 'deny-showcase-write',
      transport: 'invoke',
    });
  });

  it('keeps browser-index.ts Zod-free while preserving constant parity and zero-dep section-lock leaf', () => {
    expect(browserBarrel.FOCUSED_REPAIR_CHANNELS).toEqual(FOCUSED_REPAIR_CHANNELS);
    expect(browserBarrel.FOCUSED_REPAIR_INSTRUCTION_MAX_CHARS).toBe(
      FOCUSED_REPAIR_INSTRUCTION_MAX_CHARS,
    );
    expect(browserBarrel.FOCUSED_REPAIR_MAX_RETRIES).toBe(FOCUSED_REPAIR_MAX_RETRIES);
    expect(browserBarrel.FOCUSED_REPAIR_MAX_CANDIDATE_OPS).toBe(FOCUSED_REPAIR_MAX_CANDIDATE_OPS);

    const browserIndexSrc = readFileSync(resolve(HERE, '../src/browser-index.ts'), 'utf8');
    expect(browserIndexSrc).toContain("export type * from './contracts/focused-state-repair';");
    expect(browserIndexSrc).not.toMatch(
      /export\s+\*\s+from\s+'\.\/contracts\/focused-state-repair'/,
    );
    expect(browserIndexSrc).toContain(
      "export type * from './contracts/setting-md-surgical-guard';",
    );

    const sectionLockSrc = readFileSync(
      resolve(HERE, '../src/contracts/setting-md-section-lock.ts'),
      'utf8',
    );
    expect(sectionLockSrc).not.toMatch(/^\s*import\s/m);
  });
});
