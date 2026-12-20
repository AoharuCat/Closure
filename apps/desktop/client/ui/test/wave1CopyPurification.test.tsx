import fs from 'node:fs';
import path from 'node:path';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { sceneGraphSchema } from '@closure/shared-contracts';
import { authorGraph } from '../../../../../packages/shared-contracts/tests/narrative-time/author-fixtures';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { useAppStore } from '../src/shared/store/appStore';
import { translate } from '../src/shared/i18n/useI18n';
import { StoryTimeCanvas } from '../src/features/structure/StoryTimeCanvas';
import { SceneTimePlanEditor } from '../src/features/structure/SceneTimePlanEditor';
import { dateLabel } from '../src/features/structure/storyTimeModel';
import { ShowcaseReplayPanel } from '../src/features/tour/ShowcaseReplayPanel';

const REPO_ROOT = path.resolve(process.cwd(), '../../../..');
const I18N_ROOT = path.join(REPO_ROOT, 'apps/desktop/client/ui/src/shared/i18n');
const CRAFT_KB_ROOT = path.join(REPO_ROOT, 'apps/desktop/client/shell/resources/craft-kb');
const SHOWCASE_ROOT = path.join(REPO_ROOT, 'apps/desktop/client/shell/resources/showcase-project');
const LOCALES = [
  'zh-CN',
  'en-US',
  'ja-JP',
  'ko-KR',
  'zh-TW',
  'fr-FR',
  'de-DE',
  'es-ES',
  'pt-BR',
  'ru-RU',
] as const;

function dirSize(dir: string): number {
  let total = 0;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) total += dirSize(full);
    else total += fs.statSync(full).size;
  }
  return total;
}

describe('Wave 1 D — copy purification, story-time localization & 10-locale sync', () => {
  afterEach(() => {
    cleanup();
    useAppStore.setState({
      sceneGraphCommitted: null,
      currentProject: null,
      resolvedLocale: 'zh-CN',
    });
  });

  it('localizes StoryTimeCanvas ruler units and deduplicates the auto-scale option vs reset button', () => {
    const raw = authorGraph();
    raw.narrativeTime!.anchors.forEach((a) => {
      a.original.precision =
        a.value.kind === 'approximate'
          ? 'approximate'
          : a.value.kind === 'unknown'
            ? 'unknown'
            : 'day';
    });
    raw.narrativeTime!.plans[0].original.precision = 'subday';
    raw.narrativeTime!.anchors[0].original.precision = 'subday';
    raw.narrativeTime!.anchors[0].original.unit = 'hour';
    raw.narrativeTime!.anchors[0].value = { kind: 'exact', tick: '1420', quantum: '10' };
    raw.narrativeTime!.anchors[1].original.precision = 'subday';
    raw.narrativeTime!.anchors[1].original.unit = 'minute';
    raw.narrativeTime!.anchors[1].value = { kind: 'exact', tick: '1460', quantum: '10' };
    if (raw.narrativeTime!.plans[1].kind === 'interval') {
      raw.narrativeTime!.plans[1].duration = { amount: '40', unit: 'tick' };
    }
    raw.nodes[1].timePlanRef = { planId: 'interval' };
    const parsed = sceneGraphSchema.parse(raw);
    const cal = parsed.narrativeTime!.calendars[0];

    expect(
      dateLabel(cal, '1420', (u) => translate('zh-CN', `structure.time.units.${u}`)),
    ).toContain('42 分钟');
    expect(
      dateLabel(cal, '1420', (u) => translate('zh-CN', `structure.time.units.${u}`)),
    ).not.toContain('minute');
    expect(
      dateLabel(cal, '1427', (u) => translate('zh-CN', `structure.time.units.${u}`)),
    ).toContain('427 刻度');
    expect(
      dateLabel(cal, '1427', (u) => translate('zh-CN', `structure.time.units.${u}`)),
    ).not.toContain('tick');

    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      sceneGraphCommitted: {
        graph: parsed,
        source: {
          work: { namespace: 'project', workId: 'novel-a', registryId: '12345' },
          domain: 'project-document',
          sourceId: 'project.yaml',
          clock: 'project-document-version',
          revision: '1',
          contentHash: '1'.repeat(64),
        },
      },
    });

    render(
      <ClosureFluentProvider>
        <StoryTimeCanvas />
      </ClosureFluentProvider>,
    );

    const scaleSelect = screen.getByLabelText(translate('zh-CN', 'structure.time.scale'));
    const fitOption = scaleSelect.querySelector('option[value="fit"]');
    expect(fitOption?.textContent).toBe('自动尺度');
    const resetBtn = screen.getByRole('button', { name: translate('zh-CN', 'structure.time.fit') });
    expect(resetBtn.textContent).toBe('适配计划时间');

    const ruler = screen.getByLabelText(translate('zh-CN', 'structure.time.axis'));
    expect(ruler.textContent).not.toMatch(/\b(minute|hour|tick)\b/i);

    const descriptions = [...document.querySelectorAll('.closure-story-time__description')];
    expect(descriptions.length).toBeGreaterThan(0);
    for (const desc of descriptions) {
      const text = desc.textContent ?? '';
      expect(text).not.toMatch(/\b(minute|hour|tick)\b/i);
    }
    expect(descriptions.map((d) => d.textContent ?? '').join('\n')).toMatch(/分钟|刻度|小时/);
  });

  it('localizes SceneTimePlanEditor relative reference anchor bounds without leaking raw English units', () => {
    const raw = authorGraph();
    raw.narrativeTime!.anchors[0].original.precision = 'subday';
    raw.narrativeTime!.anchors[0].original.unit = 'minute';
    raw.narrativeTime!.anchors[0].value = { kind: 'exact', tick: '1420', quantum: '10' };
    raw.narrativeTime!.anchors[1].original.precision = 'subday';
    raw.narrativeTime!.anchors[1].original.unit = 'minute';
    raw.narrativeTime!.anchors[1].value = { kind: 'exact', tick: '1460', quantum: '10' };
    if (raw.narrativeTime!.plans[1].kind === 'interval') {
      raw.narrativeTime!.plans[1].duration = { amount: '40', unit: 'tick' };
    }
    raw.narrativeTime!.plans[2] = {
      planId: 'relative',
      revision: '1',
      kind: 'relative',
      provenance: { kind: 'author-plan' },
      original: { text: '一小时后', unit: 'hour', precision: 'subday' },
      relative: {
        relativeTo: { anchorId: raw.narrativeTime!.anchors[0].anchorId, revision: '1' },
        offset: { amount: '1', unit: 'hour' },
        original: { text: '一小时后', unit: 'hour', precision: 'subday' },
      },
    };
    raw.nodes[1].timePlanRef = { planId: 'relative' };
    const parsed = sceneGraphSchema.parse(raw);

    useAppStore.setState({
      resolvedLocale: 'zh-CN',
      currentProject: { projectId: 'p1', name: 'Test', path: '/novel', type: 'novel' },
    });
    useAppStore.setState({
      sceneGraphCommitted: {
        graph: parsed,
        source: {
          work: { namespace: 'project', workId: 'novel-a', registryId: '12345' },
          domain: 'project-document',
          sourceId: 'project.yaml',
          clock: 'project-document-version',
          revision: '1',
          contentHash: '1'.repeat(64),
        },
      },
    });

    render(
      <ClosureFluentProvider>
        <SceneTimePlanEditor sceneId={parsed.nodes[1].id} />
      </ClosureFluentProvider>,
    );
    const note = screen.getByRole('note');
    expect(note.textContent).toContain('42 分钟');
    expect(note.textContent).not.toMatch(/\b(minute|hour|tick)\b/i);
  });

  it('keeps ShowcaseReplayPanel free of internal jargon in both zh-CN and en-US', () => {
    for (const locale of ['zh-CN', 'en-US'] as const) {
      useAppStore.setState({ resolvedLocale: locale });
      const { unmount } = render(
        <ClosureFluentProvider>
          <ShowcaseReplayPanel />
        </ClosureFluentProvider>,
      );
      const panelText = screen.getByTestId('showcase-replay-panel').textContent ?? '';
      for (const banned of ['World Atlas', 'k-1', 'sanitized_fact_summary', 'llmlint', 'LCS']) {
        expect(panelText, `Found "${banned}" in ShowcaseReplayPanel (${locale})`).not.toContain(
          banned,
        );
      }
      unmount();
    }
  });

  it('contains all 6 pre-locked §1.2 keys and zero P0-12 banned terms across 10 locales', () => {
    const bannedYamlPatterns = [
      /纯 CSS/i,
      /pure[- ]CSS/i,
      /FinalContext/i,
      /Draw Mode/i,
      /0-LLM/i,
      /FTS5/i,
      /StoryGraph/i,
      /poison_source/i,
      /4 动词/i,
      /4-Verb/i,
      /知识点键/i,
      /S4 贯通/i,
    ];

    for (const loc of LOCALES) {
      expect(translate(loc, 'bottomPanel.maximize')).not.toBe('bottomPanel.maximize');
      expect(translate(loc, 'bottomPanel.restore')).not.toBe('bottomPanel.restore');
      expect(translate(loc, 'bottomPanel.resizeHandle')).not.toBe('bottomPanel.resizeHandle');
      expect(translate(loc, 'characterGraph.errorFallback')).not.toBe(
        'characterGraph.errorFallback',
      );
      expect(translate(loc, 'characterGraph.sandboxReadonlyReason')).not.toBe(
        'characterGraph.sandboxReadonlyReason',
      );
      expect(translate(loc, 'structure.time.scaleAuto')).not.toBe('structure.time.scaleAuto');

      for (const domain of ['cocreation.yaml', 'outline.yaml', 'workspace.yaml', 'world.yaml']) {
        const valuesOnly = fs
          .readFileSync(path.join(I18N_ROOT, loc, domain), 'utf8')
          .split(/\r?\n/)
          .filter((line) => !line.trim().startsWith('#'))
          .map((line) => {
            const idx = line.indexOf(':');
            return idx >= 0 ? line.slice(idx + 1) : line;
          })
          .join('\n');
        for (const pat of bannedYamlPatterns) {
          expect(valuesOnly, `Banned pattern ${pat} found in ${loc}/${domain}`).not.toMatch(pat);
        }
      }
    }
  });

  it('purifies showcase-project visible strings while keeping schema keys and directory size cap', () => {
    expect(dirSize(SHOWCASE_ROOT)).toBeLessThan(665_600);

    const visualSeed = fs.readFileSync(
      path.join(SHOWCASE_ROOT, '.closure/showcase-visual-director-seed.json'),
      'utf8',
    );
    expect(visualSeed).not.toContain('Opus 0-Anlas');
    expect(visualSeed).not.toMatch(
      /"(?:rationaleZh|summaryZh|subjectLabel)"\s*:\s*"[^"]*(?:vpack-showcase-rice-shower-v1|illustrated_light_novel)/,
    );
    expect(visualSeed).toContain('"cadencePreset": "illustrated_light_novel"');
    expect(visualSeed).toContain('"sourceIds": ["vpack-showcase-rice-shower-v1"]');

    const replay = fs.readFileSync(
      path.join(SHOWCASE_ROOT, '.closure/showcase-replay.json'),
      'utf8',
    );
    expect(replay).not.toContain('sanitized_fact_summary');
    expect(replay).not.toContain('World Atlas');
    expect(replay).not.toContain('k-1');
    expect(replay).not.toContain('llmlint 三层掩码');
    expect(replay).not.toContain('LCS');

    const overrides = fs.readFileSync(
      path.join(SHOWCASE_ROOT, 'settings/chapter-rule-overrides.json'),
      'utf8',
    );
    expect(overrides).not.toContain('sanitized_fact_summary');

    const projectYaml = fs.readFileSync(path.join(SHOWCASE_ROOT, 'project.yaml'), 'utf8');
    expect(projectYaml).toContain('sanitized_fact_summary:');
    expect(projectYaml).toContain('arcId: arc-ch05-seal');
    expect(projectYaml).not.toContain('触发金手指封禁低谷弧（arc-ch05-seal）');
    expect(projectYaml).not.toContain('World Atlas');
    expect(projectYaml).not.toContain('k-1');
  });

  it('removes Wave 19 wave numbers and raw mode enum lists outside immutable craft-kb source frontmatter', () => {
    const guides = [
      'pattern/prose-expression-scales-and-anti-homogenization.md',
      'playbook/screenwriting-training-writers-room.md',
      'scene/screenwriting-polarity-scenario-staging.md',
      'pacing/opening-three-chapters-and-map-transition.md',
    ];
    for (const rel of guides) {
      for (const loc of LOCALES) {
        const filePath =
          loc === 'zh-CN'
            ? path.join(CRAFT_KB_ROOT, rel)
            : path.join(CRAFT_KB_ROOT, 'locales', loc, rel);
        const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
        lines.forEach((line, idx) => {
          if (idx === 5 && line.startsWith('source:')) return;
          expect(line, `${loc} ${rel}:${idx + 1}`).not.toMatch(
            /wave\s*19|vague\s*19|welle\s*19|ola\s*19|onda\s*19|волн[аы]\s*19/i,
          );
          expect(line, `${loc} ${rel}:${idx + 1}`).not.toContain(
            'popular_clarity / dramatic_immersion / literary_resonance',
          );
        });
      }
    }
  });
});
