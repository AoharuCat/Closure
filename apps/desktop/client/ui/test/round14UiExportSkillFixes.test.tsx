// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { createStore } from 'zustand/vanilla';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildDocxPackage,
  escapeXml,
  markdownToSafeXhtml,
  type ChapterManuscript,
} from '../src/shared/export/exportBuilder';
import { buildEpub3FallbackPackage } from '../src/shared/components/ExportDialog';
import { createAgentSkillSlice, type AgentSkillSlice } from '../src/shared/store/agentSkillSlice';
import { useAppStore } from '../src/shared/store/appStore';
import { AgentPanel } from '../src/features/agent-panel/AgentPanel';
import * as agentApi from '../src/shared/api/agent';
import type { AgentSkillInfo } from '../src/shared/api/agent';

const ILLEGAL_XML_1_0_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/;

function hasLoneSurrogate(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      } else {
        return true;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function readStoredZipEntries(bytes: Uint8Array): Map<string, string> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const decoder = new TextDecoder();
  const entries = new Map<string, string>();
  let offset = 0;
  while (offset + 30 <= bytes.byteLength && view.getUint32(offset, true) === 0x04034b50) {
    const compSize = view.getUint32(offset + 18, true);
    const nameLen = view.getUint16(offset + 26, true);
    const extraLen = view.getUint16(offset + 28, true);
    const nameStart = offset + 30;
    const dataStart = nameStart + nameLen + extraLen;
    const name = decoder.decode(bytes.subarray(nameStart, nameStart + nameLen));
    const content = decoder.decode(bytes.subarray(dataStart, dataStart + compSize));
    entries.set(name, content);
    offset = dataStart + compSize;
  }
  return entries;
}

function assertValidXml(xml: string): void {
  expect(ILLEGAL_XML_1_0_RE.test(xml)).toBe(false);
  expect(hasLoneSurrogate(xml)).toBe(false);
  const parsed = new DOMParser().parseFromString(xml, 'application/xml');
  expect(parsed.querySelector('parsererror')).toBeNull();
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function makeSkill(name: string): AgentSkillInfo {
  return {
    name,
    location: `/skills/${name}`,
    format: 'directory',
    capabilities: [],
  };
}

describe('Round 14 UI Fixes — XML 1.0 export sanitization', () => {
  it('escapeXml strips XML 1.0 illegal controls and lone UTF-16 surrogates while preserving whitespace, CJK, emoji pairs, and XML entities', () => {
    const allIllegalC0 = [
      '\u0000',
      '\u0001',
      '\u0002',
      '\u0003',
      '\u0004',
      '\u0005',
      '\u0006',
      '\u0007',
      '\u0008',
      '\u000B',
      '\u000C',
      '\u000E',
      '\u000F',
      '\u0010',
      '\u0011',
      '\u0012',
      '\u0013',
      '\u0014',
      '\u0015',
      '\u0016',
      '\u0017',
      '\u0018',
      '\u0019',
      '\u001A',
      '\u001B',
      '\u001C',
      '\u001D',
      '\u001E',
      '\u001F',
      '\uFFFE',
      '\uFFFF',
    ].join('');
    const loneSurrogates =
      '\uD83D' +
      'A' +
      '\uDE00' +
      'B' +
      '\uDE00\uD83D' +
      'C' +
      '\uD83D\uD83D\uDE00' +
      'D' +
      '\uD83D\uDE00\uDE00';

    const input = `中文\t\n\r${allIllegalC0}😀🚀𠮷 & < > " ' ${loneSurrogates}`;
    const escaped = escapeXml(input);

    expect(ILLEGAL_XML_1_0_RE.test(escaped)).toBe(false);
    expect(hasLoneSurrogate(escaped)).toBe(false);
    expect(escaped).toBe('中文\t\n\r😀🚀𠮷 &amp; &lt; &gt; &quot; &apos; ABC😀D😀');
  });

  it('buildDocxPackage and buildEpub3FallbackPackage emit strictly valid XML 1.0 when manuscripts contain Word/PDF control chars and lone surrogates', () => {
    const dirtyChapter: ChapterManuscript = {
      id: 'ch-1',
      volumeTitle: '第一卷\u000B星火\uFFFE & 暗潮',
      title: "夜雨\u000C初临\u0000 '序' \uD83D",
      body: [
        '第一段\u000B软换行续句\u000C换页\u0000空字节\u001F分隔\uFFFE\uFFFF与合法Emoji 😀🚀',
        '',
        "**强调\u000B文字** 与孤立代理\uDE00保留中文𠮷 & <系统提示> '引号'",
      ].join('\n'),
    };

    const docxEntries = readStoredZipEntries(buildDocxPackage([dirtyChapter], { locale: 'zh-CN' }));
    const documentXml = docxEntries.get('word/document.xml') ?? '';
    expect(documentXml.length).toBeGreaterThan(0);
    assertValidXml(documentXml);
    expect(documentXml).toContain('第一卷星火 &amp; 暗潮');
    expect(documentXml).toContain('夜雨初临 &apos;序&apos;');
    expect(documentXml).toContain('第一段软换行续句换页空字节分隔与合法Emoji 😀🚀');
    expect(documentXml).toContain('&lt;系统提示&gt;');
    expect(documentXml).toContain('保留中文𠮷');

    const epubEntries = readStoredZipEntries(
      buildEpub3FallbackPackage({
        title: "霜夜\u000B测试\uFFFF 'Book' \uD83D😀",
        chapters: [dirtyChapter],
        locale: 'zh-CN',
      }),
    );
    const contentOpf = epubEntries.get('OEBPS/content.opf') ?? '';
    const navXhtml = epubEntries.get('OEBPS/nav.xhtml') ?? '';
    const chXhtml = epubEntries.get('OEBPS/ch-001.xhtml') ?? '';

    for (const xml of [contentOpf, navXhtml, chXhtml]) {
      expect(xml.length).toBeGreaterThan(0);
      assertValidXml(xml);
    }
    expect(contentOpf).toContain('<dc:title>霜夜测试 &apos;Book&apos; 😀</dc:title>');
    expect(navXhtml).toContain('霜夜测试 &apos;Book&apos; 😀');
    expect(chXhtml).toContain('第一卷星火 &amp; 暗潮');
    expect(chXhtml).toContain('第一段软换行续句换页空字节分隔与合法Emoji 😀🚀');
    expect(chXhtml).toContain('<strong>强调文字</strong>');

    const safeXhtml = markdownToSafeXhtml(dirtyChapter.body);
    expect(ILLEGAL_XML_1_0_RE.test(safeXhtml)).toBe(false);
    expect(hasLoneSurrogate(safeXhtml)).toBe(false);
  });
});

describe('Round 14 UI Fixes — agentSkillSlice reset & race hardening + AgentPanel project switch reload', () => {
  const initialState = useAppStore.getState();

  beforeEach(() => {
    vi.restoreAllMocks();
    (window as unknown as { closureDesktop?: unknown }).closureDesktop = {
      agent: {
        abortAgentRun: vi.fn(),
        listAgentSkills: vi.fn().mockResolvedValue([]),
      },
      project: {
        loadProjectDocument: vi.fn().mockResolvedValue(null),
      },
    };
    useAppStore.setState(initialState, true);
    useAppStore.setState({
      currentProject: null,
      addRecentProject: vi.fn(),
      loadBgTasks: vi.fn(),
      loadAgentBgTasks: vi.fn().mockResolvedValue(undefined),
      loadInterruptedWork: vi.fn().mockResolvedValue(undefined),
      dcLoadActivities: vi.fn().mockResolvedValue(undefined),
      diLoadRuns: vi.fn().mockResolvedValue(undefined),
      diLoadReadingSessions: vi.fn().mockResolvedValue(undefined),
      agentSkills: [],
      agentSkillError: null,
      agentSkillsLoading: false,
      resolvedLocale: 'zh-CN',
    } as never);
  });

  afterEach(() => {
    cleanup();
    useAppStore.setState(initialState, true);
    vi.restoreAllMocks();
  });

  it('clears agentSkills, error, and loading immediately on project switch/close via registerProjectReset and discards late in-flight results', async () => {
    const projA = {
      projectId: 'p-a',
      name: 'Book A',
      path: 'C:/Projects/BookA',
      type: 'novel' as const,
    };
    const projB = {
      projectId: 'p-b',
      name: 'Book B',
      path: 'C:/Projects/BookB',
      type: 'novel' as const,
    };
    const slowA = deferred<AgentSkillInfo[]>();
    const slowB = deferred<AgentSkillInfo[]>();
    const listSpy = vi
      .spyOn(agentApi, 'listAgentSkills')
      .mockReturnValueOnce(slowA.promise)
      .mockReturnValueOnce(slowB.promise);

    useAppStore.setState({ currentProject: projA } as never);
    const loadA = useAppStore.getState().loadAgentSkills();
    expect(useAppStore.getState().agentSkillsLoading).toBe(true);

    // Switch project while A is still in flight -> reset runs synchronously
    useAppStore.setState({ currentProject: projB } as never);
    expect(useAppStore.getState().agentSkills).toEqual([]);
    expect(useAppStore.getState().agentSkillError).toBeNull();
    expect(useAppStore.getState().agentSkillsLoading).toBe(false);

    // Start B's load, then settle stale A before B finishes -> B's loading flag stays true & A's skills are ignored
    const loadB = useAppStore.getState().loadAgentSkills();
    expect(useAppStore.getState().agentSkillsLoading).toBe(true);
    slowA.resolve([makeSkill('stale-from-A')]);
    await loadA;
    expect(useAppStore.getState().agentSkills).toEqual([]);
    expect(useAppStore.getState().agentSkillsLoading).toBe(true);

    slowB.resolve([makeSkill('fresh-from-B')]);
    await loadB;
    expect(listSpy).toHaveBeenNthCalledWith(1, projA.path);
    expect(listSpy).toHaveBeenNthCalledWith(2, projB.path);
    expect(useAppStore.getState().agentSkills.map((s) => s.name)).toEqual(['fresh-from-B']);
    expect(useAppStore.getState().agentSkillsLoading).toBe(false);

    // Closing project wipes loaded skills & any error state cleanly
    useAppStore.setState({ agentSkillError: 'old-err' } as never);
    useAppStore.setState({ currentProject: null } as never);
    expect(useAppStore.getState().agentSkills).toEqual([]);
    expect(useAppStore.getState().agentSkillError).toBeNull();
    expect(useAppStore.getState().agentSkillsLoading).toBe(false);
  });

  it.each(['resolve', 'reject'] as const)(
    'resets agentSkillsLoading to false without writing stale data when an in-flight request is interrupted by project change without reset (%s)',
    async (outcome) => {
      const pending = deferred<AgentSkillInfo[]>();
      vi.spyOn(agentApi, 'listAgentSkills').mockReturnValueOnce(pending.promise);
      const standalone = createStore<
        AgentSkillSlice & { currentProject: { path?: string } | null }
      >()((set, get, api) => ({
        currentProject: { path: 'C:/Projects/SoloA' },
        ...createAgentSkillSlice(set, get, api),
      }));

      const req = standalone.getState().loadAgentSkills();
      expect(standalone.getState().agentSkillsLoading).toBe(true);

      // Interrupt with a direct project path switch without invoking a second load
      standalone.setState({ currentProject: { path: 'C:/Projects/SoloB' } });
      if (outcome === 'resolve') pending.resolve([makeSkill('stale-solo-A')]);
      else pending.reject(new Error('stale-solo-err'));
      await req;

      expect(standalone.getState().agentSkills).toEqual([]);
      expect(standalone.getState().agentSkillError).toBeNull();
      expect(standalone.getState().agentSkillsLoading).toBe(false);
    },
  );

  it('AgentPanel reloads skills when currentProject?.path switches without unmounting and skips loading when project closes or enters sandbox showcase', async () => {
    const projA = {
      projectId: 'p-a',
      name: 'Book A',
      path: 'C:/Projects/PanelA',
      type: 'novel' as const,
    };
    const projB = {
      projectId: 'p-b',
      name: 'Book B',
      path: 'C:/Projects/PanelB',
      type: 'novel' as const,
    };
    const sandbox = {
      projectId: '00000',
      name: 'Showcase',
      path: 'C:/Temp/showcase-sandbox/demo',
      type: 'novel' as const,
      isSandboxShowcase: true,
    };
    const listSpy = vi
      .spyOn(agentApi, 'listAgentSkills')
      .mockImplementation(async (projectPath: string) => {
        if (projectPath === projA.path) return [makeSkill('panel-skill-A')];
        if (projectPath === projB.path) return [makeSkill('panel-skill-B')];
        return [];
      });

    useAppStore.setState({ currentProject: projA } as never);
    render(<AgentPanel />);

    await waitFor(() => {
      expect(useAppStore.getState().agentSkills.map((s) => s.name)).toEqual(['panel-skill-A']);
    });
    expect(listSpy).toHaveBeenCalledTimes(1);
    expect(listSpy).toHaveBeenLastCalledWith(projA.path);

    // Switch directly A -> B while AgentPanel stays mounted
    act(() => {
      useAppStore.setState({ currentProject: projB } as never);
    });

    await waitFor(() => {
      expect(useAppStore.getState().agentSkills.map((s) => s.name)).toEqual(['panel-skill-B']);
    });
    expect(listSpy).toHaveBeenCalledTimes(2);
    expect(listSpy).toHaveBeenLastCalledWith(projB.path);
    expect(useAppStore.getState().agentSkillsLoading).toBe(false);

    // Close project -> reset clears skills, no extra invalid IPC call or error
    act(() => {
      useAppStore.setState({ currentProject: null } as never);
    });
    await waitFor(() => {
      expect(useAppStore.getState().agentSkills).toEqual([]);
    });
    expect(useAppStore.getState().agentSkillError).toBeNull();
    expect(useAppStore.getState().agentSkillsLoading).toBe(false);
    expect(listSpy).toHaveBeenCalledTimes(2);

    // Enter sandbox showcase -> does not invoke listAgentSkills; leaving into projA reloads cleanly
    act(() => {
      useAppStore.setState({ currentProject: sandbox } as never);
    });
    expect(listSpy).toHaveBeenCalledTimes(2);

    act(() => {
      useAppStore.setState({ currentProject: projA } as never);
    });
    await waitFor(() => {
      expect(useAppStore.getState().agentSkills.map((s) => s.name)).toEqual(['panel-skill-A']);
    });
    expect(listSpy).toHaveBeenCalledTimes(3);
  });
});
