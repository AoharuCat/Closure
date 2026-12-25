import { describe, expect, it } from 'vitest';
import {
  applyPostProcessing,
  applyRegexScripts,
  compileTavernPrompt,
  createMacroScope,
  dryRunCompileTavernPreset,
  estimateTokensCjkAware,
  evaluateMacros,
  inspectPresetExtensions,
  inspectPresetPromptDependencies,
  listDetachedPresetPrompts,
  parseTavernPresetJson,
  squashConsecutiveSystemMessages,
  TAVERN_NAMES_BEHAVIOR,
  TAVERN_REGEX_PLACEMENT,
  type CompiledPromptMessage,
} from '@closure/creative-domains/runtime/tavernCompat/l1';

const p = (id: string, extra: Record<string, unknown>) => ({ identifier: id, name: id, ...extra });
const ic = (
  id: string,
  role: 'system' | 'user' | 'assistant',
  content?: string,
  order = 100,
  extra: Record<string, unknown> = {},
) =>
  p(id, {
    role,
    ...(content !== undefined ? { content } : {}),
    injection_position: 1,
    injection_depth: 1,
    injection_order: order,
    ...extra,
  });

function buildParityPreset() {
  const activeOrder =
    'main jailbreak continue-only xml-info-open xml-char-open charDescription disabled-inside xml-char-close xml-info-close xml-wi-open worldInfoBefore xml-wi-close scenario chatHistory inchat-sys inchat-user-1 inchat-user-2 inchat-asst lwb_story_outline sogon-summary xb-frontend'
      .split(' ')
      .map((identifier) => ({
        identifier,
        enabled: identifier !== 'disabled-inside' && identifier !== 'xb-frontend',
      }));

  return parseTavernPresetJson({
    openai_max_context: 65536,
    squash_system_messages: false,
    continue_nudge_prompt: '[Continue writing for {{char}}]',
    impersonation_prompt: '[Write from {{user}} perspective]',
    group_nudge_prompt: '[Reply next as {{char}}]',
    send_if_empty: 'Please begin the scene.',
    prompts: [
      p('main', {
        role: 'system',
        system_prompt: true,
        content: 'Core rule for {{user}} and {{char}}.',
        forbid_overrides: false,
      }),
      p('jailbreak', {
        role: 'system',
        content: 'Immutable preset jailbreak.',
        forbid_overrides: true,
      }),
      p('continue-only', {
        role: 'system',
        content: 'Continue-specific guidance.',
        injection_trigger: ['continue'],
      }),
      p('xml-info-open', { role: 'system', content: '<!-- c --> <info> {{// comment}}' }),
      p('xml-char-open', { role: 'system', content: '<character>' }),
      p('charDescription', { marker: true, system_prompt: true }),
      p('disabled-inside', { role: 'system', content: 'Should stay off' }),
      p('xml-char-close', { role: 'system', content: '</character>' }),
      p('xml-info-close', { role: 'system', content: '</info>' }),
      p('xml-wi-open', { role: 'system', content: '<world_info>' }),
      p('worldInfoBefore', { marker: true, system_prompt: true }),
      p('xml-wi-close', { role: 'system', content: '</world_info>' }),
      ic('scenario', 'user', undefined, 50, { marker: true }),
      p('chatHistory', { marker: true, system_prompt: true }),
      ic('inchat-sys', 'system', 'SYS_SLOT'),
      ic('inchat-user-1', 'user', 'USER_A'),
      ic('inchat-user-2', 'user', 'USER_B'),
      ic('inchat-asst', 'assistant', 'ASST_SLOT'),
      p('detached-ghost', { role: 'system', content: 'NEVER COMPILE ME' }),
      p('lwb_story_outline', { name: '剧情地图', role: 'system', content: '', extension: true }),
      p('sogon-summary', {
        name: 'Sogon-前情提要',
        role: 'system',
        content: '前情：{{xbgetvar::DemoSogon主程序.summary}}',
      }),
      p('xb-frontend', {
        name: '自由创建前端(开启小白x渲染可互动)',
        role: 'system',
        content: '使用小白x渲染面板。',
      }),
    ],
    prompt_order: [
      {
        character_id: 100000,
        order: [{ identifier: 'main', enabled: true }],
        xiaobai_ext: {
          scheduledTasks: [
            {
              name: '✦ Sample选项盒',
              triggerTiming: 'chat_changed',
              buttonActivated: true,
              commands: 'ui()',
            },
            { name: 'Demo-小白x', triggerTiming: 'chat_changed', commands: 'panel()' },
            {
              name: 'DemoSogon主程序',
              interval: 11,
              commands: '/xbsetvar DemoSogon主程序.summary ok',
            },
            { name: 'Demo档案馆主程序', interval: 25, commands: 'archive summary' },
          ],
        },
      },
      { character_id: 100001, order: activeOrder },
    ],
  }).asset;
}

describe('ST Parity 1 & 2: PromptManager, ST fields, In-Chat priority, XML shell pruning', () => {
  it('excludes detached prompts, lists detached pool, and filters injection_trigger', () => {
    const preset = buildParityPreset();
    expect(listDetachedPresetPrompts(preset, 100001).map((x) => x.identifier)).toEqual([
      'detached-ghost',
    ]);

    const normal = compileTavernPrompt(preset, {
      macroContext: { user: 'Alice', char: 'Claire' },
      markers: { worldInfoBefore: 'Iron Citadel', chatHistory: [{ role: 'user', content: 'Hi' }] },
    });
    expect(normal.messages.some((m) => m.content.includes('NEVER COMPILE ME'))).toBe(false);
    expect(normal.skippedTriggerPromptIds).toEqual(['continue-only']);
    expect(normal.messages.some((m) => m.content.includes('Continue-specific'))).toBe(false);

    const cont = compileTavernPrompt(preset, {
      generationType: 'continue',
      macroContext: { user: 'Alice', char: 'Claire' },
      markers: { chatHistory: [{ role: 'user', content: 'Hi' }] },
    });
    expect(cont.skippedTriggerPromptIds).toEqual([]);
    expect(cont.messages.some((m) => m.content.includes('Continue-specific guidance.'))).toBe(true);
    expect(cont.messages.some((m) => m.content === '[Continue writing for Claire]')).toBe(true);
  });

  it('enforces forbid_overrides + {{original}}, disabled main anchor, names_behavior, and control prompts', () => {
    const preset = buildParityPreset();
    const res = compileTavernPrompt(preset, {
      macroContext: { user: 'Alice', char: 'Claire' },
      characterOverrides: { main: 'Head. {{original}} Foot.', jailbreak: 'Blocked override' },
      namesBehavior: TAVERN_NAMES_BEHAVIOR.CONTENT,
      isGroupChat: true,
      markers: { chatHistory: [{ role: 'assistant', content: 'Ready.' }] },
    });
    expect(res.messages.find((m) => m.sourceIds.includes('main'))?.content).toBe(
      'Head. Core rule for Alice and Claire. Foot.',
    );
    expect(res.messages.find((m) => m.sourceIds.includes('jailbreak'))?.content).toBe(
      'Immutable preset jailbreak.',
    );
    expect(res.messages.some((m) => m.content === 'Claire: Ready.')).toBe(true);
    expect(res.messages.some((m) => m.content === 'Please begin the scene.')).toBe(true);
    expect(res.messages.some((m) => m.content === '[Reply next as Claire]')).toBe(true);

    const imp = compileTavernPrompt(preset, {
      generationType: 'impersonate',
      promptEnabledOverrides: { main: false },
      macroContext: { user: 'Alice', char: 'Claire' },
      markers: { chatHistory: [{ role: 'user', content: 'Go' }] },
    });
    expect(imp.messages.some((m) => m.sourceIds.includes('main'))).toBe(false);
    expect(imp.messages[0]!.sourceIds).toEqual(['jailbreak']);
    expect(imp.messages.some((m) => m.content === '[Write from Alice perspective]')).toBe(true);
  });

  it('supports marker custom role/in-chat placement and ST In-Chat assistant->user->system priority + merge', () => {
    const preset = buildParityPreset();
    const res = compileTavernPrompt(preset, {
      markers: {
        scenario: 'Moonlit harbor',
        chatHistory: [
          { role: 'user', content: 'Turn 1' },
          { role: 'user', content: 'Turn 2' },
        ],
      },
    });
    const turn2Idx = res.messages.findIndex((m) => m.content === 'Turn 2');
    const slice = res.messages.slice(turn2Idx - 4, turn2Idx);
    expect(slice[0]).toMatchObject({
      role: 'user',
      content: 'Moonlit harbor',
      sourceIds: ['scenario'],
    });
    expect(slice[1]).toMatchObject({
      role: 'assistant',
      content: 'ASST_SLOT',
      sourceIds: ['inchat-asst'],
    });
    expect(slice[2]).toMatchObject({
      role: 'user',
      content: 'USER_A\nUSER_B',
      sourceIds: ['inchat-user-1', 'inchat-user-2'],
    });
    expect(slice[3]).toMatchObject({
      role: 'system',
      content: 'SYS_SLOT',
      sourceIds: ['inchat-sys'],
    });
  });

  it('prunes nested empty XML shells while preserving non-empty wrappers and pruneEmptyXmlShells=false', () => {
    const preset = buildParityPreset();
    const pruned = compileTavernPrompt(preset, {
      markers: { worldInfoBefore: 'Silver Empire', chatHistory: [{ role: 'user', content: 'Hi' }] },
    });
    expect(pruned.prunedXmlShellIds).toEqual([
      'xml-info-open',
      'xml-char-open',
      'xml-char-close',
      'xml-info-close',
    ]);
    expect(pruned.messages.some((m) => m.content.includes('<character>'))).toBe(false);
    expect(pruned.messages.some((m) => m.content.includes('<world_info>'))).toBe(true);
    expect(pruned.messages.some((m) => m.content.includes('</world_info>'))).toBe(true);

    const unpruned = compileTavernPrompt(preset, {
      pruneEmptyXmlShells: false,
      markers: { chatHistory: [{ role: 'user', content: 'Hi' }] },
    });
    expect(unpruned.prunedXmlShellIds).toEqual([]);
    expect(unpruned.messages.some((m) => m.content === '<character>')).toBe(true);
  });
});

describe('ST Parity 3: prompt-converters post-processing & squash exclusion', () => {
  const sampleWithTool: CompiledPromptMessage[] = [
    { role: 'system', content: 'Lead sys', sourceIds: ['main'], cacheZone: 'static_prefix' },
    { role: 'user', content: 'Run tool', sourceIds: ['chatHistory:0'], cacheZone: 'chat_history' },
    {
      role: 'assistant',
      content: '',
      tool_calls: [{ id: 'tc1' }],
      sourceIds: ['chatHistory:1'],
      cacheZone: 'chat_history',
    },
    {
      role: 'tool',
      tool_call_id: 'tc1',
      content: '{"v":1}',
      sourceIds: ['chatHistory:2'],
      cacheZone: 'chat_history',
    },
    { role: 'system', content: 'Late sys', sourceIds: ['post'], cacheZone: 'post_history' },
  ];

  it('handles single, claude, pure-system strict, and distinguishes *_tools vs non-*_tools', () => {
    const single = applyPostProcessing(sampleWithTool, 'single', '');
    expect(single).toHaveLength(1);
    expect(single[0]!.role).toBe('user');
    expect(single[0]!.content).toContain('Lead sys');
    expect(single[0]!.content).toContain('{"v":1}');

    const claude = applyPostProcessing(sampleWithTool, 'claude', '[Start]');
    expect(claude[0]!.role).toBe('system');
    expect(claude.some((m) => m.role === 'tool' || Boolean(m.tool_calls?.length))).toBe(false);
    expect(claude.slice(1).every((m) => m.role !== 'system')).toBe(true);

    const mergeNoTools = applyPostProcessing(sampleWithTool, 'merge', '');
    expect(mergeNoTools.some((m) => m.role === 'tool' || Boolean(m.tool_calls?.length))).toBe(
      false,
    );

    const mergeTools = applyPostProcessing(sampleWithTool, 'merge_tools', '');
    const tcIdx = mergeTools.findIndex((m) => m.role === 'assistant' && m.tool_calls?.length);
    expect(tcIdx).toBeGreaterThan(-1);
    expect(mergeTools[tcIdx + 1]?.role).toBe('tool');

    const pureSys: CompiledPromptMessage[] = [
      { role: 'system', content: 'Only system', sourceIds: ['main'], cacheZone: 'static_prefix' },
    ];
    const strictPure = applyPostProcessing(pureSys, 'strict', '[New Chat]');
    expect(strictPure).toHaveLength(2);
    expect(strictPure[1]).toMatchObject({ role: 'user', content: '[New Chat]' });
  });

  it('respects ST squashSystemMessages exclusion table (groupNudge/newChat/in-chat)', () => {
    const msgs: CompiledPromptMessage[] = [
      { role: 'system', content: 'S1', sourceIds: ['main'], cacheZone: 'static_prefix' },
      { role: 'system', content: 'S2', sourceIds: ['sub'], cacheZone: 'static_prefix' },
      { role: 'system', content: 'Nudge', sourceIds: ['groupNudge'], cacheZone: 'static_prefix' },
      { role: 'system', content: 'InChat', sourceIds: ['d1'], cacheZone: 'dynamic_depth1' },
      { role: 'system', content: 'InChat2', sourceIds: ['d2'], cacheZone: 'dynamic_depth1' },
    ];
    const squashed = squashConsecutiveSystemMessages(msgs);
    expect(squashed).toHaveLength(4);
    expect(squashed[0]!.content).toBe('S1\nS2');
    expect(squashed[1]!.content).toBe('Nudge');
    expect(squashed[2]!.content).toBe('InChat');
    expect(squashed[3]!.content).toBe('InChat2');
  });
});

describe('ST Parity 4 & 5: Macros & Regex Engine', () => {
  it('supports uppercase <USER>/<BOT>/<CHAR>, nested xbsetvar/xbgetvar, global/flush vars, {{if}}, datetime/context, and newline-only {{trim}}', () => {
    const scope = createMacroScope(undefined, {
      overrides: {
        DemoSogon主程序: JSON.stringify({ summary: '雨夜重逢', tags: ['悬疑', '古风'] }),
      },
    });
    const fixedDate = new Date(2026, 11, 25, 14, 5, 0);
    const res = evaluateMacros(
      [
        'Angle=<USER>/<BOT>/<CHAR> KeepXml=<user></user>',
        '{{xbsetvar::a.b[0].c::nestedVal}}XB={{xbgetvar::a.b[0].c}}|Sogon={{xbgetvar::DemoSogon主程序.summary}}|Tag={{xbgetvar::DemoSogon主程序.tags[1]}}',
        '{{setglobalvar::g::10}}{{addglobalvar::g::5}}Inc={{incglobalvar::g}}Dec={{decglobalvar::g}}{{flushglobalvar::g}}AfterFlush={{getglobalvar::g}}',
        '{{setvar::tmp::ok}}{{flushvar::tmp}}Tmp={{getvar::tmp}}',
        '{{if {{getvar::flag}} == ""}}BRANCH_A{{setvar::taken::1}}{{else}}BRANCH_B{{setvar::untaken::1}}{{/if}}',
        'Inline={{if::2 > 1::YES::NO}}',
        'DT={{isodate}} {{isotime}} {{weekday}} {{date}} {{time}} Ctx={{maxContext}}#{{lastMessageId}}',
        'Spaces=A   {{trim}}   B',
        'Lines=X\n\n{{trim}}\n\nY',
      ].join('\n'),
      { user: 'Alice', char: 'Claire', now: fixedDate, maxContext: 32768, lastMessageId: 7 },
      scope,
    );

    expect(res.text).toContain('Angle=Alice/Claire/Claire KeepXml=<user></user>');
    expect(res.text).toContain('XB=nestedVal|Sogon=雨夜重逢|Tag=古风');
    expect(res.text).toContain('Inc=16Dec=15AfterFlush=');
    expect(res.text).toContain('Tmp=\n');
    expect(res.text).toContain('BRANCH_A');
    expect(res.text).not.toContain('BRANCH_B');
    expect(scope.get('taken')).toBe('1');
    expect(scope.has('untaken')).toBe(false);
    expect(res.text).toContain('Inline=YES');
    expect(res.text).toContain('DT=2026-12-25 14:05 Friday December 25, 2026 2:05 PM Ctx=32768#7');
    expect(res.text).toContain('Spaces=A      B');
    expect(res.text).toContain('Lines=XY');

    const protoRes = evaluateMacros('{{xbsetvar::a.__proto__.pwn::1}}', {}, createMacroScope());
    expect(protoRes.diagnostics.some((d) => d.kind === 'forbidden_proto_key')).toBe(true);
    expect(({} as Record<string, unknown>).pwn).toBeUndefined();
  });

  it('supports minDepth=-1, REASONING(6) channel, and WORLD_INFO(5) prompt regex trigger', () => {
    const scripts = [
      {
        id: 'neg-depth',
        scriptName: 'Draft',
        findRegex: '/draft/g',
        replaceString: 'FINAL',
        placement: [TAVERN_REGEX_PLACEMENT.USER_INPUT],
        minDepth: -1,
        maxDepth: -1,
      },
      {
        id: 'reason-clean',
        scriptName: 'Reason',
        findRegex: '/SECRET/g',
        replaceString: '[REDACTED]',
        placement: [TAVERN_REGEX_PLACEMENT.REASONING],
      },
      {
        id: 'wi-general',
        scriptName: 'WI',
        findRegex: '/Citadel/g',
        replaceString: 'Fortress',
        placement: [TAVERN_REGEX_PLACEMENT.WORLD_INFO],
        promptOnly: false,
        markdownOnly: false,
      },
    ];
    expect(
      applyRegexScripts('draft msg', scripts, {
        placement: TAVERN_REGEX_PLACEMENT.USER_INPUT,
        depth: -1,
      }).text,
    ).toBe('FINAL msg');
    expect(
      applyRegexScripts('draft msg', scripts, {
        placement: TAVERN_REGEX_PLACEMENT.USER_INPUT,
        depth: 0,
      }).text,
    ).toBe('draft msg');
    expect(
      applyRegexScripts('Thought SECRET here', scripts, {
        placement: TAVERN_REGEX_PLACEMENT.REASONING,
      }).text,
    ).toBe('Thought [REDACTED] here');

    const compiled = compileTavernPrompt(buildParityPreset(), {
      regexScripts: scripts.map((s) => ({
        ...s,
        trimStrings: [],
        disabled: false,
        markdownOnly: s.markdownOnly ?? false,
        promptOnly: s.promptOnly ?? false,
        runOnEdit: false,
        substituteRegex: 0,
      })),
      markers: { worldInfoBefore: 'Iron Citadel' },
    });
    expect(compiled.messages.some((m) => m.content.includes('Iron Fortress'))).toBe(true);
  });
});

describe('ST Parity 6 & 7: Extension breakdown, Dependency scanner, Dry-Run token inspector', () => {
  it('classifies xiaobai_ext config_panel vs native_overlap_task and scans prompt dependencies', () => {
    const preset = buildParityPreset();
    const extRes = inspectPresetExtensions({
      promptOrder: preset.prompt_order,
      rawExtensions: preset.rawExtensions,
      embeddedScripts: preset.embeddedScripts,
      existingSampling: preset.sampling,
    });
    expect(extRes.xiaobaiBreakdown?.configPanels.map((t) => t.name)).toEqual([
      '✦ Sample选项盒',
      'Demo-小白x',
    ]);
    expect(extRes.xiaobaiBreakdown?.nativeOverlapTasks.map((t) => t.name)).toEqual([
      'DemoSogon主程序',
      'Demo档案馆主程序',
    ]);
    expect(extRes.detectedExtensions[0]?.summary).toContain('2 项配置选项盒');
    expect(extRes.detectedExtensions[0]?.summary).toContain('2 项与 Closure 原生能力重合');

    const byId = new Map(
      inspectPresetPromptDependencies(preset, 100001).map((d) => [d.identifier, d]),
    );
    expect(byId.get('xml-char-open')).toMatchObject({
      isPureXmlShell: true,
      xmlTagName: 'character',
      isMarker: false,
    });
    expect(byId.get('detached-ghost')?.isDetached).toBe(true);
    expect(byId.get('lwb_story_outline')).toMatchObject({
      isLwbDynamicSlot: true,
      dependsOnSkippedExtension: true,
    });
    expect(byId.get('sogon-summary')).toMatchObject({
      dependsOnSkippedExtension: true,
      referencedXbVars: ['DemoSogon主程序.summary'],
    });
    expect(byId.get('xb-frontend')?.dependsOnSkippedExtension).toBe(true);
  });

  it('runs dryRunCompileTavernPreset with CJK-aware tokens, entry statuses, zones, pruned shells, and unresolved vars', () => {
    expect(estimateTokensCjkAware('')).toBe(0);
    expect(estimateTokensCjkAware('北境雪原古堡设定。')).toBe(6);
    expect(estimateTokensCjkAware('Hello world!')).toBe(3);

    const dry = dryRunCompileTavernPreset({
      preset: buildParityPreset(),
      characterId: 100001,
      macroContext: { user: '林清寒', char: '苏墨' },
      markerSourceLabels: { worldInfoBefore: 'Closure 静态世界观' },
      markers: {
        worldInfoBefore: '北境雪原古堡设定。',
        chatHistory: [{ role: 'user', content: '继续推演下一场戏。' }],
      },
    });

    const byId = new Map(dry.entries.map((e) => [e.identifier, e]));
    expect(byId.get('worldInfoBefore')).toMatchObject({
      status: 'active',
      mappedSourceLabel: 'Closure 静态世界观',
      realTokens: 6,
    });
    expect([
      byId.get('charDescription')?.status,
      byId.get('xml-char-open')?.status,
      byId.get('continue-only')?.status,
      byId.get('disabled-inside')?.status,
      byId.get('detached-ghost')?.status,
    ]).toEqual(['empty_marker', 'pruned_xml_shell', 'skipped_trigger', 'disabled', 'detached']);
    expect(dry.prunedXmlShellIds).toEqual([
      'xml-info-open',
      'xml-char-open',
      'xml-char-close',
      'xml-info-close',
    ]);
    expect(dry.unresolvedMacroVars).toContain('DemoSogon主程序.summary');
    expect(dry.compiledMessages.some((m) => m.zone === 'static_prefix')).toBe(true);
    expect(dry.compiledMessages.some((m) => m.zone === 'dynamic_in_chat')).toBe(true);
    expect(dry.totalTokens).toBe(dry.staticPrefixTokens + dry.dynamicInChatTokens);
    expect(dry.totalTokens).toBeGreaterThan(0);
  });
});
