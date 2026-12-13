import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import {
  MANUSCRIPT_EXPORT_LIMITS,
  createDefaultWritingRulesConfig,
  manuscriptExportSnapshotSchema,
  type LintFullReport,
  type ManuscriptExportSnapshot,
} from '@closure/shared-contracts';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { useAppStore, type ProjectMeta } from '../src/shared/store/appStore';
import { useToastStore } from '../src/shared/store/toastStore';
import { translate } from '../src/shared/i18n/useI18n';
import { SideNav } from '../src/features/side-nav/SideNav';
import { WorkspaceLayout } from '../src/widgets/layout/WorkspaceLayout';
import { WritingRulesPage } from '../src/features/writing-rules/WritingRulesPage';
import {
  clearCachedWritingRules,
  setCachedWritingRules,
} from '../src/features/writing-rules/writingRulesApi';
import { LintPanel, selectShuffledCandidateAtStep } from '../src/features/bottom-panel/LintPanel';
import { ExportDialog } from '../src/shared/components/ExportDialog';

function flattenYamlKeys(obj: unknown, prefix = ''): Map<string, string> {
  const out = new Map<string, string>();
  if (!obj || typeof obj !== 'object') return out;
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    const nextKey = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      for (const [subK, subV] of flattenYamlKeys(v, nextKey)) {
        out.set(subK, subV);
      }
    } else {
      out.set(nextKey, String(v ?? ''));
    }
  }
  return out;
}

function buildMultiChapterExportSnapshot(
  projectPath: string,
  registryId: string,
  entries: ReadonlyArray<{
    id: string;
    title: string;
    relPath: string;
    body: string;
    hashChar: string;
  }>,
): ManuscriptExportSnapshot {
  const work = { namespace: 'project' as const, registryId, workId: 'work-wave3d' };
  const docHash = 'b'.repeat(64);
  let totalBytes = 0;
  const chapters = entries.map((entry, idx) => {
    const byteLength = new TextEncoder().encode(entry.body).length;
    totalBytes += byteLength;
    const fileHash = entry.hashChar.repeat(64);
    const absPath = `${projectPath}/${entry.relPath}`;
    const proof = {
      relativePath: entry.relPath,
      absolutePath: absPath,
      realPath: absPath,
      byteLength,
      sha256: fileHash,
      sourceRef: {
        work,
        domain: 'chapter-file' as const,
        sourceId: entry.id,
        clock: 'chapter-file-sha' as const,
        revision: fileHash,
        contentHash: fileHash,
        locator: { kind: 'chapter-file' as const, key: entry.relPath },
      },
    };
    return {
      id: entry.id,
      title: entry.title,
      sortOrder: idx,
      body: entry.body,
      sections: [
        {
          id: `${entry.id}-main`,
          sortOrder: 0,
          contentFile: entry.relPath,
          content: entry.body,
          proof,
        },
      ],
    };
  });

  return manuscriptExportSnapshotSchema.parse({
    kind: 'manuscript-export-snapshot',
    version: 1,
    captureId: '00000000-0000-4000-8000-000000000099',
    capturedAtMs: 100,
    verifiedAtMs: 101,
    projectPath,
    realProjectPath: projectPath,
    work,
    project: { name: '双轨与R18测试书', type: 'novel', version: 2 },
    document: {
      relativePath: 'project.yaml',
      absolutePath: `${projectPath}/project.yaml`,
      realPath: `${projectPath}/project.yaml`,
      byteLength: 120,
      sha256: docHash,
      sourceRef: {
        work,
        domain: 'project-document',
        sourceId: 'project.yaml',
        clock: 'project-document-version',
        revision: '2',
        contentHash: docHash,
        locator: { kind: 'project-document', key: 'project.yaml' },
      },
    },
    chapters,
    totalManuscriptBytes: totalBytes,
    limits: MANUSCRIPT_EXPORT_LIMITS,
    snapshotSha256: 'f'.repeat(64),
  });
}

const bodyRect = vi.spyOn(document.body, 'getBoundingClientRect');
const offsetParent = vi.spyOn(HTMLElement.prototype, 'offsetParent', 'get');
const anchorClick = vi
  .spyOn(HTMLAnchorElement.prototype, 'click')
  .mockImplementation(() => undefined);
const createUrl = vi.fn((_blob: Blob) => 'blob:wave3d-export');
const revokeUrl = vi.fn();
const origCreateUrl = Object.getOwnPropertyDescriptor(URL, 'createObjectURL');
const origRevokeUrl = Object.getOwnPropertyDescriptor(URL, 'revokeObjectURL');
Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: createUrl });
Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeUrl });

async function readBlobText(blob: Blob): Promise<string> {
  if (typeof blob.text === 'function') return blob.text();
  return new Response(blob).text();
}

describe('Wave 3D — WritingRulesStudio + LintPanel Dual-View + ExportDialog 3-Mode Guard', () => {
  const testProject: ProjectMeta = {
    projectId: '00039',
    name: '红尘诡道录',
    path: 'C:/fixture/wave3d-book',
    type: 'novel',
    genre: '都市, R18, 悬疑',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    clearCachedWritingRules();
    localStorage.clear();
    document.documentElement.dataset.motion = 'reduced';
    vi.stubGlobal('matchMedia', () => ({
      matches: false,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    }));
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    bodyRect.mockReturnValue(DOMRect.fromRect({ width: 1440, height: 900 }));
    offsetParent.mockImplementation(function (this: HTMLElement) {
      return this.hidden || getComputedStyle(this).display === 'none' ? null : this.parentElement;
    });
    useToastStore.setState({ toasts: [] });
  });

  afterEach(() => {
    cleanup();
    clearCachedWritingRules();
    vi.unstubAllGlobals();
  });

  afterAll(() => {
    anchorClick.mockRestore();
    if (origCreateUrl) Object.defineProperty(URL, 'createObjectURL', origCreateUrl);
    if (origRevokeUrl) Object.defineProperty(URL, 'revokeObjectURL', origRevokeUrl);
  });

  it('maintains 100% zh-CN / en-US key symmetry and zero age/moral preaching in writingRulesStudio.yaml & builtInSuites', () => {
    const i18nRoot = path.resolve(__dirname, '../src/shared/i18n');
    const zhDoc = parseYaml(fs.readFileSync(path.join(i18nRoot, 'zh-CN/writing.yaml'), 'utf8'));
    const enDoc = parseYaml(fs.readFileSync(path.join(i18nRoot, 'en-US/writing.yaml'), 'utf8'));
    const zhFlat = flattenYamlKeys(zhDoc);
    const enFlat = flattenYamlKeys(enDoc);

    expect([...zhFlat.keys()].sort()).toEqual([...enFlat.keys()].sort());
    expect(zhFlat.size).toBeGreaterThan(120);

    for (const [k, val] of zhFlat) {
      expect(val.trim().length, `Empty zh-CN value at ${k}`).toBeGreaterThan(0);
      expect(enFlat.get(k)?.trim().length, `Empty en-US value at ${k}`).toBeGreaterThan(0);
    }

    // Directives #12 & #17: zero age constraints and zero moralistic preaching
    const suitesSrc = fs.readFileSync(
      path.resolve(__dirname, '../src/features/writing-rules/builtInSuites.ts'),
      'utf8',
    );
    const combinedCorpus = [...[...zhFlat.values()], ...[...enFlat.values()], suitesSrc].join('\n');

    const forbiddenPatterns = [
      /18\+/i,
      /未成年/,
      /成年角色/,
      /成年底线/,
      /必须成年/,
      /道德底线/,
      /公序良俗/,
      /三观端正/,
      /健康向上/,
      /必须平等温和/,
      /must be 18/i,
      /moral boundary/i,
      /wholesome only/i,
    ];
    for (const pat of forbiddenPatterns) {
      expect(combinedCorpus).not.toMatch(pat);
    }
  });

  it('mounts writing_rules in SideNav and lazy-renders WritingRulesPage inside WorkspaceLayout', async () => {
    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      project: { watchProject: vi.fn(), unwatchProject: vi.fn() },
      fs: {
        readFile: vi.fn(async () => null),
        writeFile: vi.fn(async () => true),
        createEntry: vi.fn(async () => true),
      },
    };
    useAppStore.setState({
      currentProject: { ...testProject },
      activePage: 'overview',
      mainView: 'page',
      openFiles: [],
      resolvedLocale: 'zh-CN',
      agentPanelOpen: false,
      projectTreeOpen: false,
    } as never);

    render(
      <ClosureFluentProvider>
        <SideNav labelled />
      </ClosureFluentProvider>,
    );

    const navBtn = screen.getByRole('button', { name: '文风规则' });
    fireEvent.click(navBtn);
    expect(useAppStore.getState().activePage).toBe('writing_rules');
    cleanup();

    render(
      <ClosureFluentProvider>
        <WorkspaceLayout />
      </ClosureFluentProvider>,
    );
    await waitFor(() => {
      expect(screen.getByTestId('writing-rules-page')).toBeInTheDocument();
    });
    expect(screen.getByText('文风与规则工作台')).toBeInTheDocument();
  });

  it('supports 5-stage suite apply, cross-suite slot swap, white-box inline edit, personal presets, style.md status, D1-D8 conflict yellow-lights, volume smart exemptions, and R18 controls', async () => {
    const savedFiles = new Map<string, string>();
    const writeFileMock = vi.fn(async (fullPath: string, content: string) => {
      savedFiles.set(fullPath, content);
      return true;
    });
    const readFileMock = vi.fn(async (fullPath: string) => {
      if (fullPath.endsWith('settings/style.md')) {
        return '# Style Profile\n\n## 1. Voice\nCold noir.\n## 2. Cadence\nCrisp.';
      }
      return savedFiles.get(fullPath) ?? null;
    });

    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      fs: {
        readFile: readFileMock,
        writeFile: writeFileMock,
        createEntry: vi.fn(async () => true),
      },
    };

    useAppStore.setState({
      currentProject: { ...testProject },
      resolvedLocale: 'zh-CN',
      agentPanelOpen: false,
      creativeFields: {
        outline: {
          phases: [{ id: 'phase-vol-1', title: '第一卷：暗夜降临' }],
        },
      },
    } as never);

    render(
      <ClosureFluentProvider>
        <WritingRulesPage />
      </ClosureFluentProvider>,
    );

    // 1. Macro style profile status detected as compact header entry (zero internal filename jargon)
    await waitFor(() => {
      const styleEntry = screen.getByTestId('style-md-complement-strip');
      expect(styleEntry).toHaveTextContent('查看文风画像');
      expect(styleEntry.getAttribute('aria-description')).toContain('已关联本书宏观文风画像');
    });
    expect(screen.getByTestId('style-md-complement-strip').textContent).not.toContain('style.md');

    // 1b. All-ages unestablished state: R18 controls & suites physically hidden, no false active urban suite
    expect(screen.getByTestId('writing-style-unestablished-banner')).toBeInTheDocument();
    expect(screen.queryByTestId('adult-r18-panel')).toBeNull();
    expect(screen.queryByTestId('apply-suite-suite-11-r18-taboo-power-tension')).toBeNull();
    expect(screen.getByTestId('wr-tab-intimacy').textContent).not.toMatch(/R18/i);
    expect(screen.getByTestId('suite-bar-title').textContent).toContain('10');
    const d7SelectPublic = screen.getByTestId('d7-intimacy-select');
    expect(within(d7SelectPublic).queryByRole('option', { name: /炽热直白/ })).toBeNull();

    // 2. Wake AI workbench button opens right-hand AgentPanel
    fireEvent.click(screen.getByTestId('wake-ai-style-btn'));
    expect(useAppStore.getState().agentPanelOpen).toBe(true);

    // 3. Switch book distribution track to dual_track_hybrid -> unlocks R18 suite-11 & adult panel (default gentle_mutual)
    fireEvent.change(screen.getByTestId('book-distribution-select'), {
      target: { value: 'dual_track_hybrid' },
    });
    expect(screen.getByTestId('suite-bar-title').textContent).toContain('12');
    expect(screen.getByTestId('adult-r18-panel')).toBeInTheDocument();
    const suite11Btn = screen.getByTestId('apply-suite-suite-11-r18-taboo-power-tension');
    expect(suite11Btn).not.toBeDisabled();
    fireEvent.click(suite11Btn);
    expect(screen.queryByTestId('writing-style-unestablished-banner')).toBeNull();
    expect(screen.getByDisplayValue('禁忌开局·权力错位与越界半寸')).toBeInTheDocument();

    // 4. Cross-suite single-slot mix-and-match: swap proseNarrative to suite-04-hardboiled-noir-suspense
    fireEvent.change(screen.getByTestId('swap-slot-proseNarrative'), {
      target: { value: 'suite-04-hardboiled-noir-suspense' },
    });
    expect(screen.getByDisplayValue('刑侦正文·摄影机零度外显')).toBeInTheDocument();
    expect(screen.getByText('自由混搭中')).toBeInTheDocument();

    // 5. White-box inline directive edit marks card customized
    const dirInput = screen.getByTestId('directive-opening-0');
    fireEvent.change(dirInput, { target: { value: '开篇第一句直接砸出桌上的染血怀表' } });
    expect(screen.getAllByText('已手改定制').length).toBeGreaterThan(0);

    // 6. Save as cross-book personal preset
    const presetInput = screen.getByPlaceholderText(/输入个人预设名称/);
    fireEvent.change(presetInput, { target: { value: '暗夜混搭预设' } });
    fireEvent.click(screen.getByTestId('save-personal-preset-btn'));
    await waitFor(() => {
      expect(screen.getByText('暗夜混搭预设')).toBeInTheDocument();
    });

    // 7. Rule load bar (zero Tokens jargon) & conflict balance notices (zero L{tier} prefix)
    expect(screen.getByTestId('hot-layer-budget-bar')).toHaveTextContent('/ 600');
    expect(screen.getByTestId('hot-layer-budget-bar').textContent).not.toContain('Tokens');
    fireEvent.change(screen.getByTestId('d4-dialogue-ratio'), {
      target: { value: 'pure_dialogue_stage' },
    });
    fireEvent.change(screen.getByTestId('d3-expansion'), {
      target: { value: 'rich_elaboration' },
    });
    const banner = screen.getByTestId('conflict-arbitration-banner');
    expect(banner).toHaveTextContent('舞台纯对白高占比模式');
    expect(banner.textContent).not.toMatch(/L\d\s*·/);

    // 8. Per-volume chapter title custom sample -> smart punctuation & length exemption badges!
    const volInput = screen.getByTestId('volume-example-input-phase-vol-1');
    fireEvent.change(volInput, { target: { value: '沉沦——The Revolution' } });
    fireEvent.click(screen.getByTestId('volume-add-example-phase-vol-1'));
    const exemptionsBox = screen.getByTestId('volume-smart-exemptions-phase-vol-1');
    expect(exemptionsBox).toHaveTextContent('样题含破折号 · 自动豁免禁破折号');
    expect(exemptionsBox).toHaveTextContent('样题字数超默认区间');

    // Switch per-volume anti-clone mode
    fireEvent.change(screen.getByTestId('volume-anti-clone-phase-vol-1'), {
      target: { value: 'fixed_pattern_vary_core' },
    });

    // 9. Native R18 adaptive controls: arousalGatePolicy, dictionTier, D/s subtone, earside ASMR, kinematics, white-box prompt
    fireEvent.change(screen.getByTestId('r18-arousal-gate-select'), {
      target: { value: 'unrestricted_erotica' },
    });
    fireEvent.change(screen.getByTestId('r18-diction-tier-select'), {
      target: { value: 'direct_candid' },
    });
    fireEvent.click(screen.getByTestId('r18-subtone-power_tension_yielding'));
    fireEvent.change(screen.getByTestId('r18-whitebox-prompt'), {
      target: { value: '保持丝绒手套与冷冽指令细节连续' },
    });

    // 10. Explicit Save persists valid WritingRulesConfig to settings/writing-rules.json
    fireEvent.click(screen.getByTestId('save-writing-rules-btn'));
    await waitFor(() => {
      expect(writeFileMock).toHaveBeenCalled();
    });
    const persistedJson = savedFiles.get('C:/fixture/wave3d-book/settings/writing-rules.json');
    expect(persistedJson).toBeTruthy();
    const parsed = JSON.parse(persistedJson!);
    expect(parsed.bookDistributionProfile).toBe('dual_track_hybrid');
    expect(parsed.adultIntimacy.intimacyTone).toBe('power_tension_yielding');
    expect(parsed.adultIntimacy.whiteBoxPreferencePrompt).toBe('保持丝绒手套与冷冽指令细节连续');
    expect(parsed.chapterTitlePolicy.volumeOverrides['phase-vol-1'].exampleTitles).toContain(
      '沉沦——The Revolution',
    );
    expect(parsed.chapterTitlePolicy.volumeOverrides['phase-vol-1'].antiCloneMode).toBe(
      'fixed_pattern_vary_core',
    );
  });

  it('upgrades LintPanel with collapsible word families, without-replacement shuffled candidate cycling + ADR-3 explicit confirm, and Cross-Chapter Repetition Radar', async () => {
    // Verify pure without-replacement shuffle guarantee across rounds
    const pool = ['暗自', '一时', '指尖微顿', '未及多想便'];
    const round1 = [0, 1, 2, 3].map(
      (step) => selectShuffledCandidateAtStep(pool, 'seed-1', step).word,
    );
    expect(new Set(round1).size).toBe(4);
    const round2First = selectShuffledCandidateAtStep(pool, 'seed-1', 4).word;
    expect(round2First).not.toBe(round1[3]);

    const lintApplyFixMock = vi.fn(async () => ({ applied: 1 }));
    const openFileMock = vi.fn();
    const ch1Text = [
      '---',
      'order: 0',
      '---',
      '# 第一章 寒夜',
      '',
      '“林默，别回头！”顾清寒低声说道。',
      '寒意顺着走廊蔓延，诡异的气息笼罩四周。诡异的影子在墙角晃动，诡异的脚步声逼近，诡异的风吹灭烛火，诡异的低语回荡。',
      '夜色沉重，骨节泛白，骨节发紧。',
    ].join('\n');
    const ch2Text = [
      '# 第二章 旧宅',
      '',
      '林默推开木门，骨节微响，骨节泛白，骨节紧绷。诡异的雾气再次弥漫，诡异的铜铃无风自动。',
    ].join('\n');

    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      fs: { readFile: vi.fn(async (fp: string) => (fp.includes('ch_001') ? ch1Text : ch2Text)) },
      lint: { lintApplyFix: lintApplyFixMock },
    };

    const slopReport: LintFullReport = {
      chapters: [
        {
          chapterId: 'ch_001',
          issues: [
            {
              ruleId: 'slop.involuntarily',
              namespace: 'slop',
              title: '不由得词族',
              level: 'medium',
              review: 'human',
              fixability: 'candidate',
              chapterId: 'ch_001',
              line: 6,
              column: 2,
              endLine: 6,
              endColumn: 4,
              match: '不由得',
              context: { before: '他', current: '不由得', after: '握紧了刀柄。' },
            },
          ],
          densityIssues: [],
          summary: { total: 1, high: 0, medium: 1, low: 0, visibleChars: 120 },
          upstream: { repo: 'r', commit: 'c', ruleVersion: 'v' },
        },
      ],
      generatedAt: '2026-11-15T00:00:00.000Z',
      stats: { chapters: 1, total: 1, high: 0, medium: 1, low: 0, densityIssues: 0 },
    };

    useAppStore.setState({
      currentProject: { ...testProject },
      resolvedLocale: 'zh-CN',
      lintReport: slopReport,
      lintChapterFiles: [
        {
          chapterId: 'ch_001',
          title: '第一章 寒夜',
          filePath: 'C:/fixture/wave3d-book/chapters/ch_001.md',
        },
        {
          chapterId: 'ch_002',
          title: '第二章 旧宅',
          filePath: 'C:/fixture/wave3d-book/chapters/ch_002.md',
        },
      ],
      lintSkipped: [],
      lintFixPatches: [],
      lintClassifyResult: null,
      lintModelAvailable: true,
      lintScanning: false,
      lintClassifying: false,
      lintApplying: false,
      lintSeverityFilter: 'all',
      lintSelectedChapterIds: [],
      lintConfirmOpen: false,
      probeLintModel: vi.fn(async () => undefined),
      runLintScan: vi.fn(),
      openFile: openFileMock,
      creativeFields: {
        asset_cards: [
          { id: 'c1', type: 'character', name: '林默', aliases: [] },
          { id: 'c2', type: 'character', name: '顾清寒', aliases: [] },
        ],
      },
    } as never);

    const tZh = (key: string, vars?: Record<string, string | number>) =>
      translate('zh-CN', key, vars);

    const { container } = render(
      <ClosureFluentProvider>
        <LintPanel t={tZh} />
      </ClosureFluentProvider>,
    );

    // 1. Word-family collapse & expand
    expect(container.querySelectorAll('[data-lint-issue]').length).toBe(1);
    const foldBtn = container.querySelector('[data-lint-family-toggle="slop.involuntarily"]')!;
    fireEvent.click(foldBtn);
    expect(container.querySelectorAll('[data-lint-issue]').length).toBe(0);
    fireEvent.click(foldBtn);
    expect(container.querySelectorAll('[data-lint-issue]').length).toBe(1);

    // 2. Click shuffle candidate chip -> cycles candidates WITHOUT modifying disk (ADR-3)
    const cycleBtn = container.querySelector('[data-lint-shuffle-cycle]') as HTMLButtonElement;
    expect(cycleBtn).toBeTruthy();
    const firstLabel = cycleBtn.textContent;
    fireEvent.click(cycleBtn);
    expect(cycleBtn.textContent).not.toBe(firstLabel);
    expect(lintApplyFixMock).not.toHaveBeenCalled();

    // 3. Click apply candidate -> opens explicit confirmation dialog first; confirm triggers lintApplyFix
    const applyCandBtn = container.querySelector(
      '[data-lint-apply-candidate]',
    ) as HTMLButtonElement;
    fireEvent.click(applyCandBtn);
    expect(lintApplyFixMock).not.toHaveBeenCalled();
    const confirmDialog = await screen.findByRole('alertdialog');
    expect(confirmDialog).toBeInTheDocument();
    const confirmBtn = confirmDialog.querySelector(
      '[data-lint-candidate-confirm-apply]',
    ) as HTMLButtonElement;
    act(() => confirmBtn.focus());
    fireEvent.click(confirmBtn);
    await waitFor(() => {
      expect(lintApplyFixMock).toHaveBeenCalledTimes(1);
    });

    // 4. Switch to Cross-Chapter Repetition Radar view -> detects Sticky ('诡异' / '骨节') while masking character names ('林默')
    const radarTab = container.querySelector('[data-lint-view="radar"]') as HTMLButtonElement;
    fireEvent.click(radarTab);
    await waitFor(() => {
      expect(screen.getByTestId('radar-sticky-card')).toBeInTheDocument();
    });
    expect(container.querySelector('[data-radar-sticky="诡异"]')).not.toBeNull();
    expect(container.querySelector('[data-radar-sticky="林默"]')).toBeNull();

    // Click Locate on sticky word jumps to file with reveal
    const locateStickyBtn = container.querySelector(
      '[data-radar-locate="sticky:诡异"]',
    ) as HTMLButtonElement;
    fireEvent.click(locateStickyBtn);
    expect(openFileMock).toHaveBeenCalled();
  });

  it('enforces 3-mode ExportDialog foolproofing: dual_track_hybrid auto-excludes 12.5 internal_unlocked with badge (switchable to full archive) and adult_native_r18 exports full book unobstructed', async () => {
    const dualSnapshot = buildMultiChapterExportSnapshot(testProject.path, testProject.projectId!, [
      {
        id: 'ch_12',
        title: '第12章 临界夜雨',
        relPath: 'chapters/ch_12.md',
        body: '---\norder: 0\ndistribution_mode: public_platform\nchapter_kind: interlude_bonus\n---\n# 第12章 临界夜雨\n\n公开主线正文。',
        hashChar: '1',
      },
      {
        id: 'ch_12_5',
        title: '番外 12.5 密室暗涌',
        relPath: 'chapters/ch_12_5.md',
        body: '---\norder: 1\ndistribution_mode: internal_unlocked\ndisplay_number: "12.5"\n---\n# 番外 12.5 密室暗涌\n\n内部解锁深度番外正文。',
        hashChar: '2',
      },
    ]);

    const captureMock = vi.fn(async () => dualSnapshot);
    const verifyMock = vi.fn(async () => undefined);
    (window as unknown as { closureDesktop: unknown }).closureDesktop = {
      fs: {
        captureManuscriptExportSnapshot: captureMock,
        assertManuscriptExportSnapshotCurrent: verifyMock,
        writeFile: vi.fn(async () => true),
      },
      project: {
        syncChaptersMeta: vi.fn(async () => ({ ok: true })),
        saveProjectMeta: vi.fn(async () => ({ ok: true })),
      },
    };

    useAppStore.setState({
      currentProject: { ...testProject },
      resolvedLocale: 'zh-CN',
      openFiles: [],
      chaptersMetaPending: false,
      projectDocumentHydrated: true,
      creativeFields: {
        episode_outlines: [
          {
            id: 'ch_12',
            title: '第12章 临界夜雨',
            chapterKind: 'interlude_bonus',
            distributionMode: 'public_platform',
          },
          {
            id: 'ch_12_5',
            title: '番外 12.5 密室暗涌',
            displayNumber: '12.5',
            distributionMode: 'internal_unlocked',
          },
        ],
      },
    } as never);
    useAppStore.getState().setNovelChapters(
      [
        {
          id: 'ch_12',
          title: '第12章 临界夜雨',
          sortOrder: 0,
          status: 'final',
          sections: [{ id: 's1', sortOrder: 0, contentFile: 'chapters/ch_12.md' }],
        },
        {
          id: 'ch_12_5',
          title: '番外 12.5 密室暗涌',
          sortOrder: 1,
          status: 'final',
          sections: [{ id: 's2', sortOrder: 0, contentFile: 'chapters/ch_12_5.md' }],
        },
      ],
      { persist: false },
    );

    // Case A: dual_track_hybrid defaults to public_only & excludes 12.5
    setCachedWritingRules(
      testProject.path,
      createDefaultWritingRulesConfig({ bookDistributionProfile: 'dual_track_hybrid' }),
    );
    const onClose1 = vi.fn();
    render(
      <ClosureFluentProvider>
        <ExportDialog onClose={onClose1} />
      </ClosureFluentProvider>,
    );

    const guard = screen.getByTestId('export-dual-track-guard');
    expect(within(guard).getByTestId('export-excluded-badge')).toHaveTextContent('12.5');

    fireEvent.click(screen.getByRole('button', { name: translate('zh-CN', 'export.download') }));
    await waitFor(() => expect(onClose1).toHaveBeenCalledTimes(1));
    expect(verifyMock).toHaveBeenCalledWith(dualSnapshot);

    const publicBlob = createUrl.mock.calls[0]![0];
    const publicMd = await readBlobText(publicBlob);
    expect(publicMd).toContain('公开主线正文');
    expect(publicMd).not.toContain('内部解锁深度番外正文');
    cleanup();

    // Case B: dual_track_hybrid switched manually to full_archive -> exports both chapters
    createUrl.mockClear();
    const onClose2 = vi.fn();
    render(
      <ClosureFluentProvider>
        <ExportDialog onClose={onClose2} />
      </ClosureFluentProvider>,
    );
    fireEvent.click(screen.getByTestId('export-scope-full-archive'));
    fireEvent.click(screen.getByRole('button', { name: translate('zh-CN', 'export.download') }));
    await waitFor(() => expect(onClose2).toHaveBeenCalledTimes(1));
    const fullBlob = createUrl.mock.calls[0]![0];
    const fullMd = await readBlobText(fullBlob);
    expect(fullMd).toContain('公开主线正文');
    expect(fullMd).toContain('内部解锁深度番外正文');
    cleanup();

    // Case C: adult_native_r18 -> unobstructed full-book export, zero dual-track exclusion guard
    createUrl.mockClear();
    setCachedWritingRules(
      testProject.path,
      createDefaultWritingRulesConfig({ bookDistributionProfile: 'adult_native_r18' }),
    );
    const onClose3 = vi.fn();
    render(
      <ClosureFluentProvider>
        <ExportDialog onClose={onClose3} />
      </ClosureFluentProvider>,
    );
    expect(screen.queryByTestId('export-dual-track-guard')).toBeNull();
    expect(screen.getByTestId('export-r18-native-badge')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: translate('zh-CN', 'export.download') }));
    await waitFor(() => expect(onClose3).toHaveBeenCalledTimes(1));
    const r18Blob = createUrl.mock.calls[0]![0];
    const r18Md = await readBlobText(r18Blob);
    expect(r18Md).toContain('公开主线正文');
    expect(r18Md).toContain('内部解锁深度番外正文');
  });
});
