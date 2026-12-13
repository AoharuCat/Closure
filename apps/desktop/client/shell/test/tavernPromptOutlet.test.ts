import { describe, expect, it } from 'vitest';
import type { TavernPresetAsset } from '@closure/shared-contracts';
import { compileTavernPrompt } from '../main/runtime/tavernCompat/l1/promptManager';

function makeMinimalPreset(prompts: TavernPresetAsset['prompts']): TavernPresetAsset {
  return {
    id: 'preset-outlet-test',
    name: 'Outlet Test Preset',
    format: 'sillytavern',
    sampling: {
      temperature: 0.7,
      top_p: 0.9,
      squash_system_messages: false,
      custom_prompt_post_processing: 'none',
      new_chat_prompt: '',
    },
    prompts,
    prompt_order: [
      {
        character_id: 100001,
        order: prompts.map((p) => ({ identifier: p.identifier, enabled: true })),
      },
    ],
  } as unknown as TavernPresetAsset;
}

describe('compileTavernPrompt deferred Outlet expansion (P1-12A)', () => {
  it('backfills earlier {{outlet::name}} slots from later {{#outlet:name}} blocks and external options.outlets', () => {
    const preset = makeMinimalPreset([
      {
        identifier: 'sys_header',
        name: 'Header',
        role: 'system',
        content: 'SYSTEM CHARTER:\n{{outlet::world_rules}}\nEMPTY:[{{outlet:unused_slot}}]',
      },
      {
        identifier: 'mid_scene',
        name: 'Scene',
        role: 'user',
        content: 'Scene for {{char}} and {{user}}.',
      },
      {
        identifier: 'late_contrib',
        name: 'Late World Rule',
        role: 'system',
        content: '{{#outlet:world_rules}}Rule from late block for {{char}}.{{/outlet}}',
      },
    ]);

    const compiled = compileTavernPrompt(preset, {
      macroContext: { char: 'Aoi', user: 'Author' },
      outlets: { world_rules: 'External preset rule 0.' },
    });

    // Late contributor-only message was stripped cleanly after teleporting into sys_header
    expect(compiled.messages).toHaveLength(2);
    expect(compiled.messages[0]?.role).toBe('system');
    expect(compiled.messages[0]?.content).toContain('External preset rule 0.');
    expect(compiled.messages[0]?.content).toContain('Rule from late block for Aoi.');
    expect(compiled.messages[0]?.content).toContain('EMPTY:[]');
    expect(compiled.messages[0]?.content).not.toContain('{{outlet');
    expect(compiled.messages[1]?.content).toBe('Scene for Aoi and Author.');
  });

  it('preserves fast path identically when no outlet syntax exists', () => {
    const preset = makeMinimalPreset([
      { identifier: 'p1', name: 'P1', role: 'system', content: 'Plain prompt for {{user}}.' },
    ]);
    const compiled = compileTavernPrompt(preset, { macroContext: { user: 'Qingyu' } });
    expect(compiled.messages).toHaveLength(1);
    expect(compiled.messages[0]?.content).toBe('Plain prompt for Qingyu.');
  });
});
