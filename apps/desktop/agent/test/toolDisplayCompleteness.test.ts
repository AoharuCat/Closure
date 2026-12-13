import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import {
  INSPECT_ATLAS_MODES,
  INSPECT_PLOT_MODES,
  INSPECT_WORLD_MODES,
  READ_CHAPTERS_MODES,
  RECALL_STORY_MODES,
  SEARCH_CRAFT_MODES,
} from '@closure/shared-contracts';
import {
  M2_COUNCIL_LOOP_ROLES,
  M2_IN_CHAIN_LOOP_NODE_IDS,
  M2_SPECIALIST_LOOP_ROLES,
  M2_STRICT_ONESHOT_ROLES,
  M2_ZERO_TOOL_ISOLATED_ROLES,
} from '../src/agent/agentDefinitions';
import { registerBuiltinTools } from '../src/tool/builtin';
import { registry } from '../src/tool/registry';
import {
  roleLabel,
  toolLabel,
  toolPresentation,
  toolSummary,
} from '../../client/ui/src/features/agent-panel/toolMeta';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DESKTOP_DIR = path.resolve(__dirname, '..', '..');
const UI_I18N_DIR = path.join(DESKTOP_DIR, 'client', 'ui', 'src', 'shared', 'i18n');
const AGENT_PROMPTS_DIR = path.join(DESKTOP_DIR, 'agent', 'prompts');

const TEN_LOCALES = [
  'zh-CN',
  'zh-TW',
  'en-US',
  'ja-JP',
  'ko-KR',
  'es-ES',
  'fr-FR',
  'de-DE',
  'pt-BR',
  'ru-RU',
] as const;

type LocaleTree = Record<string, unknown>;

function lookupKey(tree: LocaleTree, dotKey: string): string | undefined {
  let cur: unknown = tree;
  for (const seg of dotKey.split('.')) {
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return typeof cur === 'string' ? cur : undefined;
}

function makeTranslator(
  tree: LocaleTree,
): (key: string, vars?: Record<string, string | number>) => string {
  return (key, vars) => {
    const raw = lookupKey(tree, key);
    if (raw === undefined) return key;
    if (!vars) return raw;
    return raw.replace(/\{(\w+)\}/g, (_m, k: string) => (k in vars ? String(vars[k]) : `{${k}}`));
  };
}

const localeTranslators = new Map<string, ReturnType<typeof makeTranslator>>();
for (const locale of TEN_LOCALES) {
  const raw = fs.readFileSync(path.join(UI_I18N_DIR, locale, 'agent.yaml'), 'utf8');
  const parsed = parseYaml(raw) as LocaleTree;
  localeTranslators.set(locale, makeTranslator(parsed));
}

const FACADE_MODES: ReadonlyArray<readonly [string, readonly string[]]> = [
  ['recall_story', RECALL_STORY_MODES],
  ['read_chapters', READ_CHAPTERS_MODES],
  ['inspect_world', INSPECT_WORLD_MODES],
  ['inspect_plot', INSPECT_PLOT_MODES],
  ['inspect_atlas', INSPECT_ATLAS_MODES],
  ['search_craft', SEARCH_CRAFT_MODES],
];

describe('UI tool, facade mode, and subagent role display completeness across all 10 locales', () => {
  beforeAll(() => {
    registry.__clearForTest();
    registerBuiltinTools();
  });

  it('maps every registered public tool in toolMeta.ts and translates it cleanly in all 10 locales', () => {
    const publicIds = registry.ids().sort();
    expect(publicIds.length).toBeGreaterThan(50);

    const missingMeta: string[] = [];
    const missingOrRawTranslations: string[] = [];

    for (const id of publicIds) {
      const pres = toolPresentation(id);
      if (pres.i18nKey !== `agent.tool.${id}`) {
        missingMeta.push(`${id} -> "${pres.i18nKey}"`);
        continue;
      }
      for (const locale of TEN_LOCALES) {
        const t = localeTranslators.get(locale)!;
        const label = toolLabel(id, t).trim();
        if (!label || label === id || label === pres.i18nKey) {
          missingOrRawTranslations.push(`${locale}:${id} -> "${label}"`);
        }
      }
    }

    expect(missingMeta).toEqual([]);
    expect(missingOrRawTranslations).toEqual([]);

    // Ensure zh-CN / zh-TW tool labels do not leak bare English "Promise"
    for (const locale of ['zh-CN', 'zh-TW'] as const) {
      const t = localeTranslators.get(locale)!;
      for (const id of ['query_promise', 'promise_ledger_update']) {
        const label = toolLabel(id, t);
        expect(label).not.toMatch(/\bPromise\b/i);
      }
    }
  });

  it('translates every mode of all 6 unified retrieval facades in all 10 locales without raw fallback', () => {
    const missingModes: string[] = [];

    for (const [toolName, modes] of FACADE_MODES) {
      for (const mode of modes) {
        for (const locale of TEN_LOCALES) {
          const t = localeTranslators.get(locale)!;
          const summary = toolSummary({ toolName, metadata: { mode } }, t)?.trim() ?? '';
          if (!summary || summary === mode || summary.startsWith('agent.toolMode.')) {
            missingModes.push(`${locale}:${toolName}(${mode}) -> "${summary}"`);
          }
        }
      }
    }

    expect(missingModes).toEqual([]);
  });

  it('maps every canonical subagent role from agentDefinitions and prompts/*.yaml in all 10 locales', () => {
    const promptRoles = fs
      .readdirSync(AGENT_PROMPTS_DIR)
      .filter((f) => f.endsWith('.yaml'))
      .map((f) => f.slice(0, -'.yaml'.length));

    const definedAgentRoles = [
      ...M2_COUNCIL_LOOP_ROLES,
      ...M2_IN_CHAIN_LOOP_NODE_IDS,
      ...M2_SPECIALIST_LOOP_ROLES,
      ...M2_STRICT_ONESHOT_ROLES,
      ...M2_ZERO_TOOL_ISOLATED_ROLES,
    ].filter((r) => r.endsWith('-agent'));

    const allRoles = [...new Set([...promptRoles, ...definedAgentRoles])].sort();
    expect(allRoles).toContain('world-extractor-agent');
    expect(allRoles).toContain('story-sync-agent');
    expect(allRoles).toContain('reader-audit-agent');

    const unmappedRoles: string[] = [];
    for (const role of allRoles) {
      for (const locale of TEN_LOCALES) {
        const t = localeTranslators.get(locale)!;
        const label = roleLabel(role, t).trim();
        if (!label || label === role || label.startsWith('agent.role.')) {
          unmappedRoles.push(`${locale}:${role} -> "${label}"`);
        }
      }
    }

    expect(unmappedRoles).toEqual([]);
  });
});
