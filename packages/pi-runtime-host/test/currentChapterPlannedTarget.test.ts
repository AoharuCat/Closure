import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { allowPath, revokePath } from '@closure/shell-core/core/pathGuard';
import {
  matchesEnhancedGoalOwnedPauseState,
  resolvePlannedNewChapterIdForReview,
} from '../src/runtime/piDurable/currentChapterPlannedTarget';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    revokePath(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('currentChapterPlannedTarget Fail-Closed guards', () => {
  it('resolves valid planned new chapter id and rejects missing, conflicting, or unsafe plans', () => {
    const dir = mkdtempSync(join(tmpdir(), 'planned-ch-guard-'));
    dirs.push(dir);
    allowPath(dir);
    const episodes = [
      { id: 'ep-1', index: 0 },
      { id: 'ep-2', index: 1 },
    ];
    const chapters = [{ id: '第01章', sort_order: 0, episodeRefs: ['ep-1'] }];
    const validPlan = { stem: '第02章', episodeIndex: 1, title: '第02章' };

    expect(
      resolvePlannedNewChapterIdForReview({
        physicalProjectPath: dir,
        episodeId: 'ep-2',
        episodeOutlines: episodes,
        novelChapters: chapters,
        artifacts: {
          chapter_creation_plan: validPlan,
          target_chapter_id: '第02章',
          native_enhanced_chapter_target: { chapterId: '第02章', title: '第02章' },
        },
      }),
    ).toBe('第02章');

    expect(
      resolvePlannedNewChapterIdForReview({
        physicalProjectPath: dir,
        episodeId: 'ep-2',
        episodeOutlines: episodes,
        novelChapters: chapters,
        artifacts: { target_chapter_id: '第02章' },
      }),
    ).toBeUndefined();

    expect(
      resolvePlannedNewChapterIdForReview({
        physicalProjectPath: dir,
        episodeId: 'ep-2',
        episodeOutlines: episodes,
        novelChapters: chapters,
        artifacts: { chapter_creation_plan: validPlan, target_chapter_id: '第03章' },
      }),
    ).toBeUndefined();

    expect(
      resolvePlannedNewChapterIdForReview({
        physicalProjectPath: dir,
        episodeId: 'ep-2',
        episodeOutlines: episodes,
        novelChapters: chapters,
        artifacts: { chapter_creation_plan: { stem: '../escape', episodeIndex: 1, title: 'x' } },
      }),
    ).toBeUndefined();

    expect(
      resolvePlannedNewChapterIdForReview({
        physicalProjectPath: dir,
        episodeId: 'ep-2',
        episodeOutlines: episodes,
        novelChapters: [...chapters, { id: '冲突章', sort_order: 1 }],
        artifacts: { chapter_creation_plan: validPlan },
      }),
    ).toBeUndefined();

    expect(
      resolvePlannedNewChapterIdForReview({
        physicalProjectPath: dir,
        episodeId: 'ep-2',
        episodeOutlines: episodes,
        novelChapters: [...chapters, { id: '旧章', sort_order: 5, episodeRefs: ['ep-2'] }],
        artifacts: { chapter_creation_plan: validPlan },
      }),
    ).toBeUndefined();

    // P1-1: Reject tampered chapter_creation_plan with forged title suffix (e.g. 第02章-evil).
    expect(
      resolvePlannedNewChapterIdForReview({
        physicalProjectPath: dir,
        episodeId: 'ep-2',
        episodeOutlines: episodes,
        novelChapters: chapters,
        artifacts: {
          chapter_creation_plan: { stem: '第02章-evil', episodeIndex: 1, title: 'evil' },
          target_chapter_id: '第02章-evil',
        },
      }),
    ).toBeUndefined();
  });

  it('rejects completed enhanced goal ownership when state.input or descriptor.input is undefined', () => {
    const hash = (value: unknown) => JSON.stringify(value);
    const ref = { goalKey: 'chapter:k', operation: { id: 'op-1' } };
    expect(
      matchesEnhancedGoalOwnedPauseState({
        state: {
          stage: 'normal',
          family: 'write',
          completed: true,
          ref,
          publication: { status: 'confirmed', receipt: { text: 'draft' } },
        },
        isArchived: false,
        goalKey: 'chapter:k',
        opHash: hash(ref.operation),
        artifacts: {
          native_enhanced_chapter: { deliveryMode: 'final-review-candidate' },
          native_enhanced_discussion_candidate: { text: 'draft' },
        },
        hash,
      }),
    ).toBe(false);
    expect(
      matchesEnhancedGoalOwnedPauseState({
        state: {
          stage: 'normal',
          family: 'write',
          completed: true,
          input: { text: 'req' },
          ref,
          publication: { status: 'confirmed' },
        },
        isArchived: false,
        goalKey: 'chapter:k',
        opHash: hash(ref.operation),
        artifacts: {
          native_enhanced_chapter: {
            deliveryMode: 'final-review-candidate',
            input: { text: 'req' },
          },
          native_enhanced_discussion_candidate: { text: 'draft' },
        },
        hash,
      }),
    ).toBe(false);
  });
});
