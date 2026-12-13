import { afterEach, describe, expect, it } from 'vitest';
import { RESEARCH_TOOL_POLICY, researchToolPolicy } from '@closure/shared-contracts/server';
import { registerBuiltinTools } from '../src/tool/builtin';
import { registry } from '../src/tool/registry';
import {
  assertToolAllowed,
  classifyTool,
  filterToolsForPolicy,
  type SessionPermissionMode,
} from '../src/runtime/toolPolicy';
import { builtinToolDescriptor, resolvePersistingEffects } from '../src/gateway/dispatch';

const MEDIA_WRITE_TOOLS = ['media_transcribe', 'video_fetch_evidence'] as const;

afterEach(() => {
  registry.__clearForTest();
});

describe('Round 13 Micro P1-1 — media_transcribe & video_fetch_evidence write policy enforcement', () => {
  it('registers media_transcribe and video_fetch_evidence as write/persisting in RESEARCH_TOOL_POLICY and classifyTool', () => {
    for (const toolId of MEDIA_WRITE_TOOLS) {
      expect(RESEARCH_TOOL_POLICY[toolId]).toEqual({ capability: 'write', persists: true });
      expect(researchToolPolicy(toolId)).toEqual({ capability: 'write', persists: true });
      expect(classifyTool(toolId)).toBe('write');
    }

    // Existing read-only research tools remain 'read'
    for (const readId of [
      'browser_start',
      'browser_action',
      'browser_observe',
      'browser_list',
      'browser_close',
      'media_observe',
      'media_subtitles',
      'research_media_candidate',
    ] as const) {
      expect(researchToolPolicy(readId)?.capability).toBe('read');
      expect(classifyTool(readId)).toBe('read');
    }
  });

  it('blocks media_transcribe and video_fetch_evidence in readonly, discussion, and suggest modes, and allows them only in execution and auto', () => {
    registerBuiltinTools();
    const allTools = registry.all();

    for (const blockedMode of [
      'readonly',
      'discussion',
      'suggest',
    ] as const satisfies readonly SessionPermissionMode[]) {
      const visible = new Set(
        filterToolsForPolicy({ tools: allTools, sessionMode: blockedMode }).map((t) => t.id),
      );
      for (const toolId of MEDIA_WRITE_TOOLS) {
        expect(visible.has(toolId), `${toolId} must be hidden in ${blockedMode}`).toBe(false);
        expect(() => assertToolAllowed({ toolName: toolId, sessionMode: blockedMode })).toThrow(
          /requires an authorized execution scope/,
        );
      }
    }

    for (const allowedMode of [
      'execution',
      'auto',
    ] as const satisfies readonly SessionPermissionMode[]) {
      const visible = new Set(
        filterToolsForPolicy({ tools: allTools, sessionMode: allowedMode }).map((t) => t.id),
      );
      for (const toolId of MEDIA_WRITE_TOOLS) {
        expect(visible.has(toolId), `${toolId} must be visible in ${allowedMode}`).toBe(true);
        expect(() =>
          assertToolAllowed({ toolName: toolId, sessionMode: allowedMode }),
        ).not.toThrow();
      }
    }

    // Monotonic skill tightening: execution session + readonly/discussion/suggest skill MUST still block
    for (const skillMode of [
      'readonly',
      'discussion',
      'suggest',
    ] as const satisfies readonly SessionPermissionMode[]) {
      for (const toolId of MEDIA_WRITE_TOOLS) {
        expect(() =>
          assertToolAllowed({
            toolName: toolId,
            sessionMode: 'execution',
            activeSkillPermission: skillMode,
          }),
        ).toThrow(/requires an authorized execution scope/);
      }
    }
  });

  it('reports write persisting effects and write capability descriptors in gateway dispatch', () => {
    registerBuiltinTools();

    expect(
      resolvePersistingEffects('media_transcribe', { filePath: 'materials/clip.mp4' }),
    ).toEqual(['write']);
    expect(
      resolvePersistingEffects('video_fetch_evidence', { url: 'https://example.com/v' }),
    ).toEqual(['write']);

    for (const toolId of MEDIA_WRITE_TOOLS) {
      const tool = registry.get(toolId)!;
      expect(tool).toBeDefined();
      const desc = builtinToolDescriptor(tool);
      expect(desc).toContain(`${toolId}|write|`);
      expect(desc).toContain('|managed-evidence:true');
    }
  });
});
