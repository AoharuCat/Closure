import { afterEach, describe, expect, it } from 'vitest';
import { DEEP_INQUIRY_TOOL_IDS } from '@closure/shared-contracts';
import { registerBuiltinTools } from '../src/tool/builtin';
import { registry } from '../src/tool/registry';
import {
  READ_TOOLS,
  assertToolAllowed,
  classifyTool,
  filterToolsForPolicy,
  type SessionPermissionMode,
} from '../src/runtime/toolPolicy';

afterEach(() => {
  registry.__clearForTest();
});

describe('Wave 6B — deep_inquiry_start readonly policy & deep_inquiry_apply write policy enforcement', () => {
  it('classifies deep_inquiry_start and deep_inquiry_read as read, while keeping deep_inquiry_apply as write', () => {
    expect(READ_TOOLS.has('deep_inquiry_start')).toBe(true);
    expect(classifyTool('deep_inquiry_start')).toBe('read');
    expect(classifyTool('deep_inquiry_apply')).toBe('write');

    expect(READ_TOOLS.has('deep_inquiry_read')).toBe(true);
    expect(classifyTool('deep_inquiry_read')).toBe('read');
  });

  it('allows deep_inquiry_start in discussion/suggest/execution/auto, blocks it in readonly, and blocks deep_inquiry_apply outside execution/auto', () => {
    registerBuiltinTools();
    const allTools = registry.all();

    // Wave 10 S1-P0-6: strict readonly mode MUST forbid deep_inquiry_start (SQLite/LLM side effects)
    const readonlyVisible = new Set(
      filterToolsForPolicy({
        tools: allTools,
        sessionMode: 'readonly',
        sessionRole: 'primary',
      }).map((t) => t.id),
    );
    expect(
      readonlyVisible.has('deep_inquiry_start'),
      'deep_inquiry_start must be hidden in readonly',
    ).toBe(false);
    expect(
      readonlyVisible.has('deep_inquiry_apply'),
      'deep_inquiry_apply must be hidden in readonly',
    ).toBe(false);
    expect(
      readonlyVisible.has('deep_inquiry_read'),
      'deep_inquiry_read remains visible in readonly',
    ).toBe(true);
    expect(() =>
      assertToolAllowed({
        toolName: 'deep_inquiry_start',
        sessionMode: 'readonly',
        sessionRole: 'primary',
      }),
    ).toThrow(/forbidden in readonly mode/);
    expect(() =>
      assertToolAllowed({
        toolName: 'deep_inquiry_apply',
        sessionMode: 'readonly',
        sessionRole: 'primary',
      }),
    ).toThrow(/requires an authorized execution scope/);
    expect(() =>
      assertToolAllowed({
        toolName: 'deep_inquiry_read',
        sessionMode: 'readonly',
        sessionRole: 'primary',
      }),
    ).not.toThrow();

    for (const discussionOrSuggestMode of [
      'discussion',
      'suggest',
    ] as const satisfies readonly SessionPermissionMode[]) {
      const visible = new Set(
        filterToolsForPolicy({
          tools: allTools,
          sessionMode: discussionOrSuggestMode,
          sessionRole: 'primary',
        }).map((t) => t.id),
      );
      expect(
        visible.has('deep_inquiry_start'),
        `deep_inquiry_start must be visible in ${discussionOrSuggestMode}`,
      ).toBe(true);
      expect(
        visible.has('deep_inquiry_apply'),
        `deep_inquiry_apply must be hidden in ${discussionOrSuggestMode}`,
      ).toBe(false);
      expect(
        visible.has('deep_inquiry_read'),
        `deep_inquiry_read remains visible in ${discussionOrSuggestMode}`,
      ).toBe(true);

      expect(() =>
        assertToolAllowed({
          toolName: 'deep_inquiry_start',
          sessionMode: discussionOrSuggestMode,
          sessionRole: 'primary',
        }),
      ).not.toThrow();
      expect(() =>
        assertToolAllowed({
          toolName: 'deep_inquiry_apply',
          sessionMode: discussionOrSuggestMode,
          sessionRole: 'primary',
        }),
      ).toThrow(/requires an authorized execution scope/);
      expect(() =>
        assertToolAllowed({
          toolName: 'deep_inquiry_read',
          sessionMode: discussionOrSuggestMode,
          sessionRole: 'primary',
        }),
      ).not.toThrow();
    }

    for (const allowedMode of [
      'execution',
      'auto',
    ] as const satisfies readonly SessionPermissionMode[]) {
      const visible = new Set(
        filterToolsForPolicy({
          tools: allTools,
          sessionMode: allowedMode,
          sessionRole: 'primary',
        }).map((t) => t.id),
      );
      expect(
        visible.has('deep_inquiry_start'),
        `deep_inquiry_start must be visible in ${allowedMode}`,
      ).toBe(true);
      expect(
        visible.has('deep_inquiry_apply'),
        `deep_inquiry_apply must be visible in ${allowedMode}`,
      ).toBe(true);
      expect(
        visible.has('deep_inquiry_read'),
        `deep_inquiry_read must be visible in ${allowedMode}`,
      ).toBe(true);

      expect(() =>
        assertToolAllowed({
          toolName: 'deep_inquiry_start',
          sessionMode: allowedMode,
          sessionRole: 'primary',
        }),
      ).not.toThrow();
      expect(() =>
        assertToolAllowed({
          toolName: 'deep_inquiry_apply',
          sessionMode: allowedMode,
          sessionRole: 'primary',
        }),
      ).not.toThrow();
    }

    // Monotonic skill tightening: execution session + readonly/discussion/suggest skill MUST still block deep_inquiry_apply,
    // and readonly skill MUST also block deep_inquiry_start.
    for (const skillMode of [
      'readonly',
      'discussion',
      'suggest',
    ] as const satisfies readonly SessionPermissionMode[]) {
      expect(() =>
        assertToolAllowed({
          toolName: 'deep_inquiry_apply',
          sessionMode: 'execution',
          activeSkillPermission: skillMode,
          sessionRole: 'primary',
        }),
      ).toThrow(/requires an authorized execution scope/);
      if (skillMode === 'readonly') {
        expect(() =>
          assertToolAllowed({
            toolName: 'deep_inquiry_start',
            sessionMode: 'execution',
            activeSkillPermission: skillMode,
            sessionRole: 'primary',
          }),
        ).toThrow(/forbidden in readonly mode/);
      } else {
        expect(() =>
          assertToolAllowed({
            toolName: 'deep_inquiry_start',
            sessionMode: 'execution',
            activeSkillPermission: skillMode,
            sessionRole: 'primary',
          }),
        ).not.toThrow();
      }
    }
  });

  it('continues blocking all DEEP_INQUIRY_TOOL_IDS inside child and chapter-chain workflows even in execution/auto', () => {
    registerBuiltinTools();
    const diTools = DEEP_INQUIRY_TOOL_IDS.map((id) => registry.get(id)!);
    expect(diTools.every(Boolean)).toBe(true);

    for (const mode of ['execution', 'auto'] as const satisfies readonly SessionPermissionMode[]) {
      expect(
        filterToolsForPolicy({ tools: diTools, sessionMode: mode, sessionRole: 'child' }),
      ).toEqual([]);
      expect(
        filterToolsForPolicy({
          tools: diTools,
          sessionMode: mode,
          workflowId: 'chapter-chain-writer',
        }),
      ).toEqual([]);
      for (const toolId of DEEP_INQUIRY_TOOL_IDS) {
        expect(() =>
          assertToolAllowed({ toolName: toolId, sessionMode: mode, sessionRole: 'child' }),
        ).toThrow(/restricted to primary leader dialogue surface/);
      }
    }
  });
});
