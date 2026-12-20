import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import type {
  TavernMatrixCell,
  TavernPresetAsset,
  TavernRegexScript,
} from '@closure/shared-contracts';
import {
  adaptTavernParams,
  applyRegexScripts,
  compileTavernPrompt,
  createMacroScope,
  evaluateMacros,
  parseTavernImportJson,
  parseTavernPresetJson,
  parseTavernStandaloneRegexJson,
  parseTavernStandaloneScriptJson,
  resolvePromptOrder,
  serializeTavernPresetToRawJson,
  stripWidgets,
  TAVERN_REGEX_PLACEMENT,
  TAVERN_REGEX_SUBSTITUTE,
} from '../../main/runtime/tavernCompat/l1';

const HULUHULU_PATH = process.env.CLOSURE_TAVERN_HULUHULU_PATH ?? '';

function makeSyntheticPreset(): Record<string, unknown> {
  return {
    temperature: 0.9,
    top_p: 1,
    top_k: 40,
    min_p: 0.05,
    top_a: 0,
    frequency_penalty: 0.2,
    presence_penalty: 0.1,
    repetition_penalty: 1.05,
    openai_max_context: 131072,
    openai_max_tokens: 4096,
    seed: -1,
    reasoning_effort: 'high',
    show_thoughts: false,
    squash_system_messages: true,
    custom_prompt_post_processing: 'none',
    assistant_prefill: 'Sure, ',
    wi_format: '[World]\n{0}',
    scenario_format: 'Scenario: {{scenario}}',
    personality_format: 'Personality: {{personality}}',
    prompts: [
      {
        identifier: 'main',
        name: 'Main',
        role: 'system',
        system_prompt: true,
        content: 'Studio for {{user}} and {{char}}.{{// hidden comment}}',
        injection_position: 0,
        injection_depth: 4,
        injection_order: 100,
      },
      {
        identifier: 'sep-blank',
        name: 'Sep',
        role: 'system',
        content: '   ',
        injection_position: 0,
      },
      {
        identifier: 'style-prose',
        name: 'Style',
        role: 'system',
        content: 'Keep prose razor sharp.',
        injection_position: 0,
      },
      {
        identifier: 'cond-intimacy',
        name: 'Intimacy',
        role: 'user',
        content: 'Intimacy granularity active for {{char}}.',
        injection_position: 0,
      },
      { identifier: 'worldInfoBefore', name: 'WI Before', marker: true, system_prompt: true },
      { identifier: 'personaDescription', name: 'Persona', marker: true, system_prompt: true },
      { identifier: 'charDescription', name: 'Char Desc', marker: true, system_prompt: true },
      { identifier: 'charPersonality', name: 'Char Pers', marker: true, system_prompt: true },
      { identifier: 'scenario', name: 'Scenario', marker: true, system_prompt: true },
      { identifier: 'worldInfoAfter', name: 'WI After', marker: true, system_prompt: true },
      { identifier: 'dialogueExamples', name: 'Examples', marker: true, system_prompt: true },
      {
        identifier: 'handshake-user',
        name: 'HUser',
        role: 'user',
        content: '[Partnership start]',
        injection_position: 0,
      },
      {
        identifier: 'handshake-ack',
        name: 'HAck',
        role: 'assistant',
        content: '[Partner ready]',
        injection_position: 0,
      },
      { identifier: 'chatHistory', name: 'Chat History', marker: true, system_prompt: true },
      {
        identifier: 'depth2-note',
        name: 'D2',
        role: 'system',
        content: 'Depth 2 reminder',
        injection_position: 1,
        injection_depth: 2,
        injection_order: 50,
      },
      {
        identifier: 'depth1-late',
        name: 'D1 Late',
        role: 'user',
        content: 'Depth 1 second',
        injection_position: 1,
        injection_depth: 1,
        injection_order: 200,
      },
      {
        identifier: 'depth1-early',
        name: 'D1 Early',
        role: 'user',
        content: 'Depth 1 first',
        injection_position: 1,
        injection_depth: 1,
        injection_order: 100,
      },
      {
        identifier: 'disabled-entry',
        name: 'Disabled',
        role: 'system',
        content: 'MUST NOT APPEAR',
        injection_position: 0,
      },
    ],
    prompt_order: [
      {
        character_id: 100000,
        order: [
          { identifier: 'main', enabled: true },
          { identifier: 'chatHistory', enabled: true },
        ],
      },
      {
        character_id: 100001,
        order: [
          'main',
          'sep-blank',
          'style-prose',
          'cond-intimacy',
          'worldInfoBefore',
          'personaDescription',
          'charDescription',
          'charPersonality',
          'scenario',
          'worldInfoAfter',
          'dialogueExamples',
          'handshake-user',
          'handshake-ack',
          'chatHistory',
          'depth2-note',
          'depth1-late',
          'depth1-early',
        ]
          .map((identifier) => ({ identifier, enabled: true }))
          .concat([{ identifier: 'disabled-entry', enabled: false }]),
      },
    ],
    extensions: {
      regex_scripts: [
        {
          id: 'rx-hide-think',
          scriptName: 'Hide Thinking',
          findRegex: '/<thinking>[\\s\\S]*?<\\/thinking>/gi',
          replaceString: '',
          trimStrings: [],
          placement: [2],
          disabled: false,
          markdownOnly: true,
          promptOnly: true,
          runOnEdit: true,
          substituteRegex: 0,
          minDepth: 0,
          maxDepth: null,
        },
      ],
      tavern_helper: {
        scripts: [
          {
            type: 'script',
            enabled: true,
            name: 'Synthetic Helper',
            id: 'helper-1',
            content: 'console.log("ok");\n// line 2',
            button: { enabled: true, buttons: [{ name: 'Quick Fix', visible: true }] },
            data: { version: 1 },
          },
        ],
      },
    },
  };
}

describe('tavernCompat L1 macroEngine', () => {
  it('evaluates standard ST macros, vars, random, comments, and trim in isolated scopes', () => {
    const scopeA = createMacroScope();
    const res = evaluateMacros(
      [
        'Hero={{user}}, Partner={{char}}',
        'LastU={{lastUserMessage}}, LastC={{lastCharMessage}}',
        'Scene={{scenario}}|Pers={{personality}}|Desc={{description}}|Persona={{persona}}',
        '{{// secret\nmultiline comment}}',
        '{{setvar::score::10}}{{addvar::score::5}}Score={{getvar::score}}',
        '{{setvar::tag::alpha}}{{addvar::tag::-beta}}Tag={{getvar::tag}}',
        'Pick={{random::sword::spear::bow}}',
        'A   {{trim}}   B',
      ].join('\n'),
      {
        user: 'Qingyu',
        char: 'Lin',
        lastUserMessage: 'Open the gate',
        lastCharMessage: 'Step inside',
        scenario: 'Rainy courtyard',
        personality: 'Cool',
        description: 'Tall swordswoman',
        persona: 'Investigator',
        rng: () => 0.4,
      },
      scopeA,
    );

    expect(res.text).toContain('Hero=Qingyu, Partner=Lin');
    expect(res.text).toContain('LastU=Open the gate, LastC=Step inside');
    expect(res.text).toContain(
      'Scene=Rainy courtyard|Pers=Cool|Desc=Tall swordswoman|Persona=Investigator',
    );
    expect(res.text).not.toContain('secret');
    expect(res.text).toContain('Score=15');
    expect(res.text).toContain('Tag=alpha-beta');
    expect(res.text).toContain('Pick=spear');
    expect(res.text).toContain('AB');
    expect(res.diagnostics).toHaveLength(0);
    expect(evaluateMacros('{{getvar::score}}', {}, createMacroScope()).text).toBe('');
  });

  it('blocks prototype pollution keys, resolves nested macros, handles linear trim & output cap, and preserves EJS verbatim', () => {
    const res = evaluateMacros(
      '{{setvar::__proto__::evil}}{{setvar::constructor::bad}}{{addvar::prototype::1}}{{getvar::__proto__}}<% process.exit(1) %>{{user}}',
      { user: 'SafeUser' },
    );

    expect(res.text).toBe('<% process.exit(1) %>SafeUser');
    expect(({} as Record<string, unknown>).evil).toBeUndefined();
    expect(res.diagnostics.some((d) => d.kind === 'forbidden_proto_key')).toBe(true);
    expect(res.diagnostics.some((d) => d.kind === 'ejs_fragment_detected')).toBe(true);

    // M6: Nested macro `{{setvar::hero::{{user}}}}` resolves cleanly without stray `}}`.
    const nestedScope = createMacroScope();
    const nested = evaluateMacros(
      '{{setvar::hero::{{user}}}}Name={{getvar::hero}}',
      { user: 'Qingyu' },
      nestedScope,
    );
    expect(nested.text).toBe('Name=Qingyu');
    expect(nestedScope.get('hero')).toBe('Qingyu');

    // M6: Linear O(n) `{{trim}}` and unclosed `{{a:` must finish instantly on large whitespace inputs.
    const t0 = Date.now();
    const bigWs = `${' '.repeat(40_000)}hello{{a:${' '.repeat(40_000)}`;
    expect(evaluateMacros(bigWs, {}).text).toBe(bigWs);
    expect(Date.now() - t0).toBeLessThan(200);
  });
});

describe('tavernCompat L1 regexEngine', () => {
  it('supports placement, markdownOnly/promptOnly/persist gating, depth, runOnEdit, trimStrings, {{match}}, and substituteRegex 0/1/2', () => {
    const scripts: TavernRegexScript[] = [
      {
        id: 'r1',
        scriptName: 'Display Only',
        findRegex: '/\\[tag:([^\\]]+)\\]/g',
        replaceString: '<b>{{match}}::$1</b>',
        trimStrings: ['[tag:', ']'],
        placement: [TAVERN_REGEX_PLACEMENT.AI_OUTPUT],
        disabled: false,
        markdownOnly: true,
        promptOnly: false,
        runOnEdit: false,
        substituteRegex: TAVERN_REGEX_SUBSTITUTE.NONE,
        minDepth: 0,
        maxDepth: 2,
      },
      {
        id: 'r2',
        scriptName: 'Escaped Macro Match',
        findRegex: '/{{char}}/g',
        replaceString: '[HERO]',
        trimStrings: [],
        placement: [TAVERN_REGEX_PLACEMENT.USER_INPUT],
        disabled: false,
        markdownOnly: false,
        promptOnly: true,
        runOnEdit: true,
        substituteRegex: TAVERN_REGEX_SUBSTITUTE.ESCAPED,
        minDepth: null,
        maxDepth: null,
      },
      {
        id: 'r3',
        scriptName: 'Disabled Rule',
        findRegex: '/Hello/g',
        replaceString: 'NOPE',
        trimStrings: [],
        placement: [TAVERN_REGEX_PLACEMENT.AI_OUTPUT],
        disabled: true,
        markdownOnly: true,
        promptOnly: true,
        runOnEdit: true,
        substituteRegex: 0,
      },
      {
        id: 'r4',
        scriptName: 'Raw Macro Regex',
        findRegex: '{{getvar::pat}}',
        replaceString: 'MATCHED',
        trimStrings: [],
        placement: [TAVERN_REGEX_PLACEMENT.WORLD_INFO],
        disabled: false,
        markdownOnly: false,
        promptOnly: false,
        runOnEdit: true,
        substituteRegex: TAVERN_REGEX_SUBSTITUTE.RAW,
      },
    ];

    const disp = applyRegexScripts('Hello [tag:Alpha]', scripts, {
      placement: TAVERN_REGEX_PLACEMENT.AI_OUTPUT,
      isMarkdown: true,
      depth: 1,
    });
    expect(disp.text).toBe('Hello <b>Alpha::Alpha</b>');
    expect(disp.appliedScriptIds).toEqual(['r1']);

    expect(
      applyRegexScripts('[tag:Alpha]', scripts, { placement: 2, isMarkdown: true, depth: 3 }).text,
    ).toBe('[tag:Alpha]');
    expect(
      applyRegexScripts('[tag:Alpha]', scripts, {
        placement: 2,
        isMarkdown: true,
        isEdit: true,
        depth: 0,
      }).text,
    ).toBe('[tag:Alpha]');

    const esc = applyRegexScripts('Talk to Dr. A+B (v1) now', scripts, {
      placement: TAVERN_REGEX_PLACEMENT.USER_INPUT,
      isPrompt: true,
      macroContext: { char: 'Dr. A+B (v1)' },
    });
    expect(esc.text).toBe('Talk to [HERO] now');

    const rawMacro = applyRegexScripts('Found item-42 here', scripts, {
      placement: TAVERN_REGEX_PLACEMENT.WORLD_INFO,
      macroScope: createMacroScope({ pat: 'item-\\d+' }),
    });
    expect(rawMacro.text).toBe('Found MATCHED here');
  });

  it('guards against multi-level ReDoS, overlapping alternations, and never re-evaluates macros/$ tokens inside matched prose', () => {
    const base = {
      replaceString: '',
      trimStrings: [],
      placement: [2],
      disabled: false,
      markdownOnly: true,
      promptOnly: false,
      runOnEdit: true,
      substituteRegex: 0,
    };
    const hostile: TavernRegexScript[] = [
      { ...base, id: 'redos1', scriptName: 'Nested', findRegex: '/(a+)+$/g' },
      { ...base, id: 'redos2', scriptName: 'DeepNested', findRegex: '/((a+))+$/g' },
      { ...base, id: 'redos3', scriptName: 'InnerSeq', findRegex: '/(a+(b))+$/g' },
      { ...base, id: 'redos4', scriptName: 'OverlapAlt', findRegex: '/(a|aa)+$/g' },
      { ...base, id: 'redos5', scriptName: 'OverlapAlt2', findRegex: '/(?:a|ab)+$/g' },
      { ...base, id: 'redos6', scriptName: 'DoubleWild', findRegex: '/.*.*end/g' },
      { ...base, id: 'bad', scriptName: 'Broken Syntax', findRegex: '/[unclosed/g' },
      { ...base, id: 'huge', scriptName: 'Too Long', findRegex: `/${'a'.repeat(5000)}/g` },
    ];

    const res = applyRegexScripts('aaaaaaaaaaaaaaaaaaaaaaaa!', hostile, {
      placement: 2,
      isMarkdown: true,
    });
    expect(res.text).toBe('aaaaaaaaaaaaaaaaaaaaaaaa!');
    expect(res.diagnostics.map((d) => d.kind)).toEqual([
      'redos_suspect',
      'redos_suspect',
      'redos_suspect',
      'redos_suspect',
      'redos_suspect',
      'redos_suspect',
      'invalid_regex',
      'pattern_too_long',
    ]);

    // M5: Untrusted matched prose with `$10` and `{{setvar::pwn::1}}` must NEVER execute macros or mangle `$10`.
    const scope = createMacroScope();
    const safeMatch = applyRegexScripts(
      '[box]Price $10 {{setvar::pwn::1}}[/box]',
      [
        {
          ...base,
          id: 'wrap',
          scriptName: 'Wrap',
          findRegex: '/\\[box\\]([\\s\\S]*?)\\[\\/box\\]/g',
          replaceString: '<b>{{match}}</b>',
          trimStrings: ['[box]', '[/box]'],
        },
      ],
      { placement: TAVERN_REGEX_PLACEMENT.AI_OUTPUT, isMarkdown: true, macroScope: scope },
    );
    expect(safeMatch.text).toBe('<b>Price $10 {{setvar::pwn::1}}</b>');
    expect(scope.get('pwn')).toBe('');
    expect(TAVERN_REGEX_PLACEMENT.REASONING).toBe(6);
  });
});

describe('tavernCompat L1 promptManager', () => {
  it('resolves prompt_order (100001 priority), maps markers, orders Relative vs In-Chat depths, and applies Role x Block routing losslessly', () => {
    const { asset } = parseTavernPresetJson(makeSyntheticPreset(), {
      originalFilename: 'synth.json',
    });
    const originalMainContent = asset.prompts.find((p) => p.identifier === 'main')?.content;
    expect(resolvePromptOrder(asset).characterId).toBe(100001);

    const cells: TavernMatrixCell[] = [
      {
        role: 'prose_writer',
        promptId: 'style-prose',
        category: 'prose_style_pacing',
        action: 'replace',
        conflictLevel: 'medium',
        replacesSlots: ['camera.D8', 'anti_ai_slop'],
        conditionTags: [],
        source: 'heuristic',
        reason: 'Yield',
      },
      {
        role: 'prose_writer',
        promptId: 'cond-intimacy',
        category: 'prose_style_pacing',
        action: 'add_conditional',
        conflictLevel: 'low',
        replacesSlots: [],
        conditionTags: ['intimacy'],
        source: 'decision_model',
        reason: 'Gate',
      },
      {
        role: 'prose_writer',
        promptId: 'depth2-note',
        category: 'doc_or_slot_meta',
        action: 'skip',
        conflictLevel: 'high',
        replacesSlots: [],
        conditionTags: [],
        source: 'heuristic',
        reason: 'Skip',
      },
    ];

    const compiled = compileTavernPrompt(asset, {
      macroContext: { user: 'Qingyu', char: 'Lin' },
      markers: {
        worldInfoBefore: 'Capital City',
        charDescription: 'Cold strategist',
        scenario: 'Midnight duel',
        chatHistory: [
          { role: 'user', content: 'Turn 1 user' },
          { role: 'assistant', content: '<thinking>hidden</thinking>Turn 1 reply' },
          { role: 'user', content: 'Turn 2 user' },
        ],
      },
      roleRouting: { role: 'prose_writer', cells, activeConditionTags: ['intimacy'] },
    });

    expect(asset.prompts.find((p) => p.identifier === 'main')?.content).toBe(originalMainContent);
    expect(compiled.selectedOrderCharacterId).toBe(100001);
    expect(compiled.replacedSlots).toEqual(['camera.D8', 'anti_ai_slop']);
    expect(compiled.skippedPromptIds).toContain('depth2-note');
    expect(compiled.conditionalInjectedIds).toEqual(['cond-intimacy']);
    expect(compiled.messages.every((m) => m.content.trim().length > 0)).toBe(true);
    expect(compiled.messages.some((m) => m.content.includes('MUST NOT APPEAR'))).toBe(false);

    expect(compiled.messages[0]!.role).toBe('system');
    expect(compiled.messages[0]!.content).toContain('Studio for Qingyu and Lin.');
    expect(compiled.messages[0]!.content).toContain('[World]\nCapital City');
    expect(compiled.messages[0]!.content).toContain('Scenario: Midnight duel');
    expect(compiled.messages.find((m) => m.sourceIds.includes('chatHistory:1'))?.content).toBe(
      'Turn 1 reply',
    );

    const lastIdx = compiled.messages.length - 1;
    expect(compiled.messages[lastIdx]!.content).toBe('Turn 2 user');
    expect(compiled.messages[lastIdx - 1]!.sourceIds).toEqual(['depth1-late']);
    expect(compiled.messages[lastIdx - 2]!.sourceIds).toEqual(['depth1-early']);
    expect(compiled.messages[lastIdx - 3]!.sourceIds).toEqual(['cond-intimacy']);

    expect(compiled.kvCacheHint.staticPrefixPreserved).toBe(true);
    expect(compiled.kvCacheHint.dynamicDepth1StartIndex).toBeGreaterThanOrEqual(
      compiled.kvCacheHint.staticPrefixEndIndex,
    );
  });

  it('implements all 7 post-processing modes and strictly preserves assistant(tool_calls) -> tool adjacency', () => {
    const { asset } = parseTavernPresetJson({
      squash_system_messages: false,
      prompts: [
        { identifier: 'sys1', name: 'S1', role: 'system', content: 'Sys 1', injection_position: 0 },
        { identifier: 'chatHistory', name: 'History', marker: true, system_prompt: true },
        {
          identifier: 'inchat-sys',
          name: 'InChat',
          role: 'system',
          content: 'Injected Note',
          injection_position: 1,
          injection_depth: 1,
          injection_order: 100,
        },
      ],
      prompt_order: [
        {
          character_id: 100001,
          order: [
            { identifier: 'sys1', enabled: true },
            { identifier: 'chatHistory', enabled: true },
            { identifier: 'inchat-sys', enabled: true },
          ],
        },
      ],
    });

    const historyWithTools = [
      { role: 'user' as const, content: 'Check outline' },
      {
        role: 'assistant' as const,
        content: '',
        tool_calls: [
          { id: 'call_1', type: 'function', function: { name: 'inspect_plot', arguments: '{}' } },
        ],
      },
      { role: 'tool' as const, tool_call_id: 'call_1', content: '{"ok":true}' },
    ];

    for (const mode of [
      'none',
      'merge',
      'semi',
      'strict',
      'merge_tools',
      'semi_tools',
      'strict_tools',
    ] as const) {
      const res = compileTavernPrompt(asset, {
        markers: { chatHistory: historyWithTools },
        postProcessing: mode,
      });
      expect(res.toolAdjacencyRelocations).toBe(1);
      const callIdx = res.messages.findIndex((m) => m.role === 'assistant' && m.tool_calls?.length);
      expect(callIdx).toBeGreaterThan(-1);
      expect(res.messages[callIdx + 1]?.role).toBe('tool');
      expect(res.messages[callIdx + 1]?.tool_call_id).toBe('call_1');
      if (
        mode === 'semi' ||
        mode === 'strict' ||
        mode === 'semi_tools' ||
        mode === 'strict_tools'
      ) {
        expect(res.kvCacheHint.postHistorySystemCount).toBe(0);
      }
    }

    const strictStart = compileTavernPrompt(asset, {
      markers: { chatHistory: [{ role: 'assistant', content: 'Opening assistant line' }] },
      postProcessing: 'strict',
    });
    expect(strictStart.messages.find((m) => m.role !== 'system')?.role).toBe('user');
  });

  it('enforces B7 userOverride role guardrails and M7 marker dedupe + first-turn KV-Cache static prefix preservation', () => {
    const { asset } = parseTavernPresetJson({
      squash_system_messages: true,
      prompts: [
        {
          identifier: 'main',
          name: 'Main',
          role: 'system',
          content: 'Static Core',
          injection_position: 0,
        },
        { identifier: 'worldInfoBefore', name: 'WI', marker: true, system_prompt: true },
        {
          identifier: 'style-block',
          name: 'Style',
          role: 'system',
          content: 'Style rule',
          injection_position: 0,
        },
        { identifier: 'chatHistory', name: 'History', marker: true, system_prompt: true },
        {
          identifier: 'tail-d1',
          name: 'Tail',
          role: 'system',
          content: 'Dynamic depth1',
          injection_position: 1,
          injection_depth: 1,
          injection_order: 100,
        },
      ],
      prompt_order: [
        {
          character_id: 100001,
          order: [
            { identifier: 'main', enabled: true },
            { identifier: 'worldInfoBefore', enabled: true },
            { identifier: 'worldInfoBefore', enabled: true }, // Duplicate marker in prompt_order
            { identifier: 'style-block', enabled: true },
            { identifier: 'chatHistory', enabled: true },
            { identifier: 'tail-d1', enabled: true },
          ],
        },
      ],
    });

    // B7: writer_research has allowReplace=false -> userOverride trying to replace protected_core MUST be blocked!
    const researchCompiled = compileTavernPrompt(asset, {
      markers: {
        worldInfoBefore: 'Unique World Lore',
        chatHistory: [{ role: 'user', content: 'Turn 1' }],
      },
      roleRouting: {
        role: 'writer_research',
        cells: [],
        userOverrides: [
          {
            role: 'writer_research',
            promptId: 'style-block',
            action: 'replace',
            replacesSlots: ['readonly_selfcheck_tools'],
          },
        ],
      },
      postProcessing: 'merge',
    });
    expect(researchCompiled.replacedSlots).toEqual([]);
    expect(researchCompiled.skippedPromptIds).toContain('style-block');

    // B7: prose_writer userOverride with mixed protected_core + negotiable slot strips protected_core.
    const writerCompiled = compileTavernPrompt(asset, {
      markers: {
        worldInfoBefore: 'Unique World Lore',
        chatHistory: [{ role: 'user', content: 'Turn 1' }],
      },
      roleRouting: {
        role: 'prose_writer',
        cells: [],
        userOverrides: [
          {
            role: 'prose_writer',
            promptId: 'style-block',
            action: 'replace',
            replacesSlots: ['canon_world_setting', 'camera.D8'],
          },
        ],
      },
      postProcessing: 'strict',
    });
    expect(writerCompiled.replacedSlots).toEqual(['camera.D8']);

    // M7: Duplicate `worldInfoBefore` emitted ONLY once.
    const joined = writerCompiled.messages.map((m) => m.content).join('\n');
    expect(joined.split('Unique World Lore')).toHaveLength(2);

    // M7: First-turn single user message under `merge` & `strict` NEVER merges `dynamic_depth1` into `static_prefix`.
    expect(researchCompiled.kvCacheHint.staticPrefixEndIndex).toBe(1);
    expect(researchCompiled.kvCacheHint.staticPrefixPreserved).toBe(true);
    expect(writerCompiled.kvCacheHint.staticPrefixEndIndex).toBe(1);
    expect(writerCompiled.kvCacheHint.staticPrefixPreserved).toBe(true);
    expect(writerCompiled.kvCacheHint.postHistorySystemCount).toBe(0);
  });
});

describe('tavernCompat L1 paramAdapter', () => {
  const fullSampling = {
    temperature: 1.3,
    top_p: 0.95,
    top_k: 40,
    min_p: 0.05,
    top_a: 0.2,
    frequency_penalty: 0.3,
    presence_penalty: 0.2,
    repetition_penalty: 1.1,
    openai_max_tokens: 16384,
    seed: 42,
    reasoning_effort: 'high',
    show_thoughts: true,
    assistant_prefill: 'Chapter 1\n',
  };

  it('adapts and clips incompatible params for Anthropic Claude 4.6+ vs legacy Claude', () => {
    const claude46 = adaptTavernParams(fullSampling, {
      protocol: 'anthropic',
      modelId: 'claude-opus-4-6',
    });
    expect(claude46.assistantPrefill).toBeNull();
    expect(claude46.params.frequency_penalty).toBeUndefined();
    expect(claude46.params.temperature).toBeUndefined();
    expect(claude46.thinkingParams.thinking).toEqual({ type: 'adaptive', display: 'summarized' });
    expect(claude46.thinkingParams.output_config).toEqual({ effort: 'high' });
    expect(claude46.clippedParams.map((c) => c.param)).toEqual(
      expect.arrayContaining([
        'frequency_penalty',
        'presence_penalty',
        'repetition_penalty',
        'min_p',
        'top_a',
        'seed',
        'temperature',
        'top_p',
        'top_k',
        'assistant_prefill',
      ]),
    );

    const claude37 = adaptTavernParams(
      { temperature: 1.2, assistant_prefill: 'Once upon', openai_max_tokens: 4096 },
      { protocol: 'anthropic', modelId: 'claude-3-7-sonnet' },
    );
    expect(claude37.params.temperature).toBe(1);
    expect(claude37.assistantPrefill).toBe('Once upon');
  });

  it('enforces Google Gemini mutually exclusive thinkingConfig (thinkingLevel vs thinkingBudget)', () => {
    const gemini4 = adaptTavernParams(fullSampling, {
      protocol: 'google',
      modelId: 'gemini-4-neon',
    });
    const tc4 = gemini4.thinkingParams.thinkingConfig as Record<string, unknown>;
    expect(tc4.thinkingLevel).toBe('HIGH');
    expect(tc4.thinkingBudget).toBeUndefined();
    expect(tc4.includeThoughts).toBe(true);
    expect(gemini4.assistantPrefill).toBeNull();

    const gemini25 = adaptTavernParams(fullSampling, {
      protocol: 'google',
      modelId: 'gemini-2.5-pro',
    });
    const tc25 = gemini25.thinkingParams.thinkingConfig as Record<string, unknown>;
    expect(typeof tc25.thinkingBudget).toBe('number');
    expect(tc25.thinkingLevel).toBeUndefined();

    const degraded = adaptTavernParams(
      { reasoning_effort: 'off' },
      { protocol: 'google', modelId: 'gemini-4-neon' },
    );
    expect((degraded.thinkingParams.thinkingConfig as Record<string, unknown>).thinkingLevel).toBe(
      'LOW',
    );
    expect(degraded.clippedParams.some((c) => c.param === 'reasoning_effort')).toBe(true);

    // m4: Claude 4.7+ also forbids prefill; Google penalties clamp to [-2, 2].
    const claude47 = adaptTavernParams(
      { assistant_prefill: 'hi' },
      { protocol: 'anthropic', modelId: 'claude-sonnet-4-7' },
    );
    expect(claude47.assistantPrefill).toBeNull();
    const gPenalty = adaptTavernParams(
      { frequency_penalty: 3.5, presence_penalty: -4 },
      { protocol: 'google', modelId: 'gemini-2.5-flash' },
    );
    expect(gPenalty.params.frequencyPenalty).toBe(2);
    expect(gPenalty.params.presencePenalty).toBe(-2);
    expect(gPenalty.clippedParams.map((c) => c.param)).toEqual([
      'frequency_penalty',
      'presence_penalty',
    ]);
  });

  it('clips unsupported local samplers and reasoning-incompatible fields on OpenAI', () => {
    const o3 = adaptTavernParams(fullSampling, {
      protocol: 'openai',
      modelId: 'o3-mini',
      maxOutputTokens: 8192,
    });
    expect(o3.params.max_tokens).toBe(8192);
    expect(o3.params.temperature).toBeUndefined();
    expect(o3.params.top_p).toBeUndefined();
    expect(o3.thinkingParams.reasoning_effort).toBe('high');
    expect(o3.assistantPrefill).toBeNull();
    expect(o3.clippedParams.some((c) => c.param === 'openai_max_tokens')).toBe(true);
    expect(o3.clippedParams.some((c) => c.param === 'top_k')).toBe(true);
  });
});

describe('tavernCompat L1 widgetStripper', () => {
  it('strips think/scene_status/mini_theater/ta_choices including nested blocks without touching prose', () => {
    const input = [
      '<think>spatial geometry <think>nested check</think> done</think>',
      '',
      '雨点敲在窗棂上，她推开了木门。',
      '',
      '“你迟到了。”她轻声说道。',
      '',
      '<scene_status>地点：旧书斋 | 时间：子时</scene_status>',
      '<mini_theater>番外：<think>旁白</think>猫跳上桌案。</mini_theater>',
      '<ta_choices>1. 追问\n2. 沉默</ta_choices>',
    ].join('\n');

    const res = stripWidgets(input);
    expect(res.hadWidgets).toBe(true);
    expect(res.cleanProse).toBe('雨点敲在窗棂上，她推开了木门。\n\n“你迟到了。”她轻声说道。');
    expect(res.extractedWidgets.map((w) => w.tag)).toEqual([
      'think',
      'scene_status',
      'mini_theater',
      'ta_choices',
    ]);
    expect(res.extractedWidgets[0]!.nestedTags).toContain('think');
    expect(res.extractedWidgets[2]!.nestedTags).toContain('think');
    expect(res.extractedWidgets.every((w) => !w.unclosed)).toBe(true);
  });

  it('tolerates unclosed trailing widgets and orphan closing tags without swallowing prose', () => {
    const r1 = stripWidgets('第一章正文保持完整。\n\n<scene_status>地点：港口 | 体力：80');
    expect(r1.cleanProse).toBe('第一章正文保持完整。');
    expect(r1.extractedWidgets).toHaveLength(1);
    expect(r1.extractedWidgets[0]!.unclosed).toBe(true);

    const r2 = stripWidgets('前段正文仍在</think>后段正文不丢失。');
    expect(r2.cleanProse).toBe('前段正文仍在后段正文不丢失。');
    expect(r2.extractedWidgets).toHaveLength(0);

    const r3 = stripWidgets('<think>未闭合思考\n<scene_status>状态栏</scene_status>\n最终正文。');
    expect(r3.cleanProse).toBe('最终正文。');
    expect(r3.extractedWidgets.map((w) => ({ tag: w.tag, unclosed: w.unclosed }))).toEqual([
      { tag: 'think', unclosed: true },
      { tag: 'scene_status', unclosed: false },
    ]);
  });
});

describe('tavernCompat L1 presetParser & real-sample regression', () => {
  it('auto-detects and losslessly round-trips presets, standalone scripts, and standalone regex JSON', () => {
    const synth = makeSyntheticPreset();
    const parsedPreset = parseTavernImportJson(synth, { originalFilename: 'synth.json' });
    expect(parsedPreset.kind).toBe('preset');
    if (parsedPreset.kind !== 'preset') throw new Error('expected preset');
    expect(parsedPreset.asset.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(parsedPreset.asset.embeddedRegexScripts).toHaveLength(1);
    expect(parsedPreset.asset.embeddedScripts).toHaveLength(1);
    expect((serializeTavernPresetToRawJson(parsedPreset.asset).prompts as unknown[]).length).toBe(
      (synth.prompts as unknown[]).length,
    );

    const standaloneScript = parseTavernStandaloneScriptJson({
      type: 'script',
      enabled: true,
      name: 'Standalone Transport',
      id: 'script-123',
      content: '(() => { return 1; })();',
      button: { enabled: true, buttons: [{ name: 'Open Panel', visible: true }] },
    });
    expect(standaloneScript.sourceKind).toBe('standalone');
    expect(standaloneScript.button?.buttons[0]?.name).toBe('Open Panel');

    const standaloneRegex = parseTavernStandaloneRegexJson({
      id: 'rx-solo',
      scriptName: 'Solo Regex',
      findRegex: '/foo/g',
      replaceString: 'bar',
      placement: [2],
    });
    expect(standaloneRegex.scripts).toHaveLength(1);
    expect(standaloneRegex.scripts[0]!.id).toBe('rx-solo');

    // M6: Malicious JSON with `__proto__` must never alter `sampling` prototype.
    const maliciousJson =
      '{"__proto__":{"polluted":true},"temperature":0.7,"prompts":[],"prompt_order":[]}';
    const { asset: protoChecked } = parseTavernPresetJson(maliciousJson, {
      originalFilename: 'proto.json',
    });
    expect(Object.getPrototypeOf(protoChecked.sampling)).toBe(Object.prototype);
    expect((protoChecked.sampling as Record<string, unknown>).polluted).toBeUndefined();
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });

  it('passes 1:1 regression on 呼噜呼噜-v1.1.1.json when present (with CI-safe synthetic fallback)', () => {
    if (!fs.existsSync(HULUHULU_PATH)) {
      const { asset } = parseTavernPresetJson(makeSyntheticPreset(), {
        originalFilename: 'ci-fallback-preset.json',
      });
      const compiled = compileTavernPrompt(asset, {
        macroContext: { user: 'Author', char: 'Hero' },
        markers: { chatHistory: [{ role: 'user', content: 'Begin scene' }] },
      });
      expect(compiled.messages.length).toBeGreaterThan(0);
      expect(compiled.kvCacheHint.staticPrefixPreserved).toBe(true);
      return;
    }

    const rawText = fs.readFileSync(HULUHULU_PATH, 'utf8');
    const rawObj = JSON.parse(rawText) as {
      prompts: Array<{ identifier: string; content?: string }>;
    };
    const { asset } = parseTavernPresetJson(rawText, { originalFilename: '呼噜呼噜-v1.1.1.json' });

    expect(asset.prompts).toHaveLength(68);
    expect(asset.embeddedRegexScripts).toHaveLength(4);
    expect(asset.embeddedScripts).toHaveLength(1);
    expect(asset.sha256).toMatch(/^[a-f0-9]{64}$/);

    const embeddedScript = asset.embeddedScripts[0]!;
    expect(embeddedScript.id).toBe('b7e4c1a0-9d2f-4e8b-a111-7c6d5e4f1111');
    expect(embeddedScript.content.split(/\r?\n/)).toHaveLength(615);
    expect(embeddedScript.button?.buttons.map((b) => b.name)).toEqual([
      '🫧 呼噜呼噜顺毛急救',
      '🩹 缝合体检',
    ]);

    for (let i = 0; i < rawObj.prompts.length; i++) {
      expect(asset.prompts[i]!.identifier).toBe(rawObj.prompts[i]!.identifier);
      expect(asset.prompts[i]!.content).toBe(rawObj.prompts[i]!.content);
    }

    expect(asset.sampling.temperature).toBe(0.9);
    expect(asset.sampling.squash_system_messages).toBe(true);
    expect(asset.sampling.reasoning_effort).toBe('high');
    expect(asset.sampling.assistant_prefill).toBe('');

    const resolved = resolvePromptOrder(asset as TavernPresetAsset);
    expect(resolved.characterId).toBe(100001);
    expect(resolved.items).toHaveLength(68);
    expect(resolved.items.filter((i) => i.enabled)).toHaveLength(28);

    const compiled = compileTavernPrompt(asset, {
      macroContext: { user: '主角', char: '林清寒' },
      markers: {
        worldInfoBefore: '北境雪原古堡设定。',
        scenario: '暴雪封山之夜的对峙。',
        chatHistory: [
          { role: 'user', content: '她推开石门走了进来。' },
          {
            role: 'assistant',
            content: '<thinking>blocking notes</thinking>火光映在她冷峻的侧脸上。',
          },
          { role: 'user', content: '继续推进对峙。' },
        ],
      },
    });

    expect(compiled.messages[0]!.role).toBe('system');
    expect(compiled.messages[0]!.content).toContain(
      'Collaborative adult fiction studio; 主角 is protagonist and co-author.',
    );
    expect(compiled.messages[0]!.content).toContain('北境雪原古堡设定。');
    expect(compiled.messages[0]!.content).toContain('暴雪封山之夜的对峙。');
    expect(compiled.messages[1]!.sourceIds).toEqual(['handshake-user']);
    expect(compiled.messages[2]!.sourceIds).toEqual(['handshake-ack']);
    expect(compiled.messages.find((m) => m.sourceIds.includes('chatHistory:1'))?.content).toBe(
      '火光映在她冷峻的侧脸上。',
    );

    const tail = compiled.messages.slice(-2);
    expect(tail[0]!.sourceIds).toEqual(['closing-lock']);
    expect(tail[0]!.role).toBe('user');
    expect(tail[0]!.cacheZone).toBe('dynamic_depth1');
    expect(tail[1]!.sourceIds).toEqual(['chatHistory:2']);
    expect(tail[1]!.content).toBe('继续推进对峙。');

    expect(compiled.kvCacheHint.staticPrefixEndIndex).toBe(3);
    expect(compiled.kvCacheHint.staticPrefixPreserved).toBe(true);
    expect(compiled.kvCacheHint.postHistorySystemCount).toBe(0);
  });
});
