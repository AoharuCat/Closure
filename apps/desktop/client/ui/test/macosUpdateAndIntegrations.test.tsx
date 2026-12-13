import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  ExternalMcpConfigSource,
  LocalRuntimeProbeItem,
  ModelConfig,
} from '@closure/shared-contracts';
import {
  UpdateAvailableDialog,
  isSafeHttpsDownloadUrl,
} from '../src/shared/components/UpdateAvailableDialog';
import { ProjectTree, shouldSkipDroppedName } from '../src/features/project-tree/ProjectTree';
import {
  canonicalProjectKey,
  canonicalProjectPath,
  isSameCanonicalProjectPath,
} from '../src/shared/store/canonicalProjectPath';
import {
  ExternalMcpDiscoverySection,
  buildSanitizedProjectMcpJson,
  redactCommandArgs,
  redactMcpEndpointUrl,
  type ExternalMcpImportPayload,
} from '../src/shared/components/settings/ExternalMcpDiscoverySection';
import { ResearchSettingsPage } from '../src/features/research-settings/ResearchSettingsPage';
import { ModelSettingsPage } from '../src/features/model-settings/ModelSettingsPage';
import {
  LocalRuntimeProbeBar,
  supportsOpenAiCompatiblePrefill,
} from '../src/features/model-settings/LocalRuntimeProbeBar';
import {
  isLocalLoopbackBaseUrl,
  resolveLocalRuntimeOpenAiBaseUrl,
} from '../src/features/model-settings/localLoopback';
import {
  emptyKeyDraft,
  emptyModelDefaults,
  emptyModelPricing,
  findKeyDraftIssue,
} from '../src/features/model-settings/utils';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { useAppStore } from '../src/shared/store/appStore';
import { useToastStore } from '../src/shared/store/toastStore';
import { useModalStackStore } from '../src/shared/store/modalStackStore';
import { useConfirmStore } from '../src/shared/store/confirmStore';
import { translate } from '../src/shared/i18n/useI18n';

const tZh = (key: string, vars?: Record<string, string | number>) => translate('zh-CN', key, vars);
const tEn = (key: string, vars?: Record<string, string | number>) => translate('en-US', key, vars);

describe('macOS Wave A3: UpdateAvailableDialog, ProjectTree junk filter, canonicalProjectPath, External MCP & Local Runtime UI', () => {
  const origAppState = useAppStore.getState();

  beforeEach(() => {
    vi.restoreAllMocks();
    window.localStorage.clear();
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
    useToastStore.setState({ toasts: [] });
    useModalStackStore.setState({ entries: [] } as never);
    useConfirmStore.setState({ confirmOpen: false } as never);
    useAppStore.setState(origAppState, true);
  });

  afterEach(() => {
    cleanup();
    delete (window as unknown as { closureDesktop?: unknown }).closureDesktop;
    vi.unstubAllGlobals();
  });

  describe('1. UpdateAvailableDialog (darwin openExternal + DMG manual guidance)', () => {
    it('calls system.openExternal (never openPath) and displays macOS DMG manual guide on darwin', async () => {
      const openExternal = vi.fn(async () => {});
      const openPath = vi.fn(async () => {});
      const dismissUpdateDialog = vi.fn();
      (window as unknown as { closureDesktop: unknown }).closureDesktop = {
        system: {
          platform: 'darwin',
          openExternal,
          openPath,
        },
      };

      useAppStore.setState({
        resolvedLocale: 'zh-CN',
        updateDialogOpen: true,
        updatePhase: 'idle',
        downloadPercent: 0,
        dismissUpdateDialog,
        updateLastResult: {
          status: 'available',
          currentVersion: '0.5.0',
          latestVersion: '0.5.1',
          isMajor: false,
          manual: true,
          downloadUrl: 'https://github.com/AoharuCat/Closure/releases/latest',
          releaseNotes: 'macOS universal release',
        },
      } as never);

      render(
        <ClosureFluentProvider>
          <UpdateAvailableDialog />
        </ClosureFluentProvider>,
      );

      const macGuide = document.querySelector('[data-macos-manual-guide="true"]');
      expect(macGuide).not.toBeNull();
      expect(macGuide?.textContent).toContain(tZh('update.macosManualTitle'));
      expect(macGuide?.textContent).toContain('.dmg');
      expect(macGuide?.textContent).not.toContain('update.macosManual');

      const downloadBtn = screen.getByRole('button', { name: tZh('update.download') });
      fireEvent.click(downloadBtn);

      expect(openExternal).toHaveBeenCalledTimes(1);
      expect(openExternal).toHaveBeenCalledWith(
        'https://github.com/AoharuCat/Closure/releases/latest',
      );
      expect(openPath).not.toHaveBeenCalled();
      expect(dismissUpdateDialog).toHaveBeenCalledTimes(1);
    });

    it('hides macOS DMG guide on win32 while still routing manual download via openExternal', () => {
      const openExternal = vi.fn(async () => {});
      const openPath = vi.fn(async () => {});
      (window as unknown as { closureDesktop: unknown }).closureDesktop = {
        system: {
          platform: 'win32',
          openExternal,
          openPath,
        },
      };

      useAppStore.setState({
        resolvedLocale: 'en-US',
        updateDialogOpen: true,
        updatePhase: 'idle',
        downloadPercent: 0,
        dismissUpdateDialog: vi.fn(),
        updateLastResult: {
          status: 'available',
          currentVersion: '0.5.0',
          latestVersion: '0.5.1',
          isMajor: false,
          manual: true,
          downloadUrl: 'https://github.com/AoharuCat/Closure/releases/latest',
        },
      } as never);

      render(
        <ClosureFluentProvider>
          <UpdateAvailableDialog />
        </ClosureFluentProvider>,
      );

      expect(document.querySelector('[data-macos-manual-guide="true"]')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: tEn('update.download') }));
      expect(openExternal).toHaveBeenCalledWith(
        'https://github.com/AoharuCat/Closure/releases/latest',
      );
      expect(openPath).not.toHaveBeenCalled();
    });

    it('rejects non-https download URLs (javascript:, file://, http:) in both button gating and window.open fallback', () => {
      expect(isSafeHttpsDownloadUrl('https://github.com/AoharuCat/Closure/releases/latest')).toBe(
        true,
      );
      expect(isSafeHttpsDownloadUrl('  https://example.com/Closure.dmg  ')).toBe(true);
      expect(isSafeHttpsDownloadUrl('javascript:alert(1)')).toBe(false);
      expect(isSafeHttpsDownloadUrl('file:///Applications/Closure.app')).toBe(false);
      expect(isSafeHttpsDownloadUrl('http://insecure.example.com/Closure.dmg')).toBe(false);
      expect(isSafeHttpsDownloadUrl('data:text/html,<script>alert(1)</script>')).toBe(false);
      expect(isSafeHttpsDownloadUrl('')).toBe(false);
      expect(isSafeHttpsDownloadUrl(undefined)).toBe(false);

      const windowOpenSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
      const unsafeUrls = [
        'javascript:alert(1)',
        'file:///Applications/Closure.dmg',
        'http://insecure.example.com/Closure.dmg',
      ];

      for (const unsafeUrl of unsafeUrls) {
        cleanup();
        delete (window as unknown as { closureDesktop?: unknown }).closureDesktop;
        useAppStore.setState({
          resolvedLocale: 'en-US',
          updateDialogOpen: true,
          updatePhase: 'idle',
          downloadPercent: 0,
          dismissUpdateDialog: vi.fn(),
          updateLastResult: {
            status: 'available',
            currentVersion: '0.5.0',
            latestVersion: '0.5.1',
            isMajor: false,
            manual: true,
            downloadUrl: unsafeUrl,
          },
        } as never);

        render(
          <ClosureFluentProvider>
            <UpdateAvailableDialog />
          </ClosureFluentProvider>,
        );

        expect(screen.queryByRole('button', { name: tEn('update.download') })).toBeNull();
        expect(screen.getByRole('button', { name: tEn('update.later') })).toBeInTheDocument();
      }

      expect(windowOpenSpy).not.toHaveBeenCalled();

      // Valid https URL still opens via window.open fallback when desktop bridge is absent
      cleanup();
      useAppStore.setState({
        resolvedLocale: 'en-US',
        updateDialogOpen: true,
        updatePhase: 'idle',
        downloadPercent: 0,
        dismissUpdateDialog: vi.fn(),
        updateLastResult: {
          status: 'available',
          currentVersion: '0.5.0',
          latestVersion: '0.5.1',
          isMajor: false,
          manual: true,
          downloadUrl: 'https://github.com/AoharuCat/Closure/releases/latest',
        },
      } as never);
      render(
        <ClosureFluentProvider>
          <UpdateAvailableDialog />
        </ClosureFluentProvider>,
      );
      fireEvent.click(screen.getByRole('button', { name: tEn('update.download') }));
      expect(windowOpenSpy).toHaveBeenCalledTimes(1);
      expect(windowOpenSpy).toHaveBeenCalledWith(
        'https://github.com/AoharuCat/Closure/releases/latest',
        '_blank',
        'noopener,noreferrer',
      );
    });
  });

  describe('2. ProjectTree macOS system junk filtering (.DS_Store / ._* / __MACOSX)', () => {
    it('filters macOS junk from shouldSkipDroppedName, rendered directory tree, and drag-and-drop imports', async () => {
      expect(shouldSkipDroppedName('.DS_Store')).toBe(true);
      expect(shouldSkipDroppedName('._chapter1.md')).toBe(true);
      expect(shouldSkipDroppedName('__MACOSX')).toBe(true);
      expect(shouldSkipDroppedName('.Spotlight-V100')).toBe(true);
      expect(shouldSkipDroppedName('.Trashes')).toBe(true);
      expect(shouldSkipDroppedName('chapter1.md')).toBe(false);

      const readDirectory = vi.fn(async () => [
        { name: '.DS_Store', path: '/.DS_Store', isDir: false },
        { name: '._secret.md', path: '/._secret.md', isDir: false },
        {
          name: '__MACOSX',
          path: '/__MACOSX',
          isDir: true,
          children: [{ name: '._ch1.md', path: '/__MACOSX/._ch1.md', isDir: false }],
        },
        {
          name: 'chapters',
          path: '/chapters',
          isDir: true,
          children: [
            { name: '._ch1.md', path: '/chapters/._ch1.md', isDir: false },
            { name: 'ch1.md', path: '/chapters/ch1.md', isDir: false },
          ],
        },
        { name: 'readme.md', path: '/readme.md', isDir: false },
      ]);
      const importFileBuffers = vi.fn(async () => ['/clean.md']);

      (window as unknown as { closureDesktop: unknown }).closureDesktop = {
        system: { platform: 'darwin' },
        fs: { readDirectory, importFileBuffers },
        project: { watchProject: vi.fn(), unwatchProject: vi.fn() },
      };
      useAppStore.setState({
        resolvedLocale: 'en-US',
        currentProject: {
          projectId: 'p-mac-tree',
          name: 'Mac Novel',
          path: '/Users/dev/MacNovel',
          type: 'novel',
        },
        openFiles: [],
        activeFilePath: null,
        mainView: 'files',
      } as never);

      render(
        <ClosureFluentProvider>
          <ProjectTree />
        </ClosureFluentProvider>,
      );

      expect(await screen.findByText('readme.md')).toBeInTheDocument();
      expect(screen.queryByText('.DS_Store')).toBeNull();
      expect(screen.queryByText('._secret.md')).toBeNull();
      expect(screen.queryByText('__MACOSX')).toBeNull();

      // Expand chapters and verify nested AppleDouble file was stripped
      fireEvent.click(screen.getByText('Chapters'));
      expect(await screen.findByText('ch1.md')).toBeInTheDocument();
      expect(screen.queryByText('._ch1.md')).toBeNull();

      // Drag-and-drop skips .DS_Store, ._ch2.md, and __MACOSX while importing clean.md
      const dropTarget = screen.getByRole('tree');
      fireEvent.drop(dropTarget, {
        dataTransfer: {
          files: [
            new File(['junk'], '.DS_Store', { type: 'application/octet-stream' }),
            new File(['junk'], '._ch2.md', { type: 'text/markdown' }),
            new File(['junk'], '__MACOSX', { type: 'application/octet-stream' }),
            new File(['# Clean'], 'clean.md', { type: 'text/markdown' }),
          ],
          items: [],
        },
      });

      await waitFor(() => expect(importFileBuffers).toHaveBeenCalledTimes(1));
      const imported = importFileBuffers.mock.calls[0]?.[2] as Array<{ name: string }>;
      expect(imported.map((entry) => entry.name)).toEqual(['clean.md']);
    });
  });

  describe('3. canonicalProjectPath NFC & darwin APFS normalization', () => {
    it('normalizes NFD to NFC and folds APFS case on darwin while preserving POSIX case on linux', () => {
      const nfdCafe = '/Users/Author/Books/Cafe\u0301/';
      const nfcCafeUpper = '/USERS/AUTHOR/BOOKS/Caf\u00e9';
      const nfdHangul = '/Users/Author/\u1112\u1161\u11ab\u1100\u1173\u11af/';
      const nfcHangul = '/users/author/\ud55c\uae00';

      (window as unknown as { closureDesktop: unknown }).closureDesktop = {
        system: { platform: 'darwin' },
      };
      expect(canonicalProjectPath(nfdCafe)).toBe('/users/author/books/caf\u00e9');
      expect(canonicalProjectPath(nfcCafeUpper)).toBe('/users/author/books/caf\u00e9');
      expect(isSameCanonicalProjectPath(nfdCafe, nfcCafeUpper)).toBe(true);
      expect(isSameCanonicalProjectPath(nfdHangul, nfcHangul)).toBe(true);
      expect(canonicalProjectKey(nfdHangul)).toBe('/users/author/\ud55c\uae00');

      // Dynamic switch to linux: still normalizes NFD -> NFC, preserves POSIX casing
      (
        window as unknown as { closureDesktop: { system: { platform: string } } }
      ).closureDesktop.system.platform = 'linux';
      expect(canonicalProjectPath(nfdCafe)).toBe('/Users/Author/Books/Caf\u00e9');
      expect(isSameCanonicalProjectPath(nfdCafe, nfcCafeUpper)).toBe(false);

      // Windows drive paths remain NFC + lowercased regardless of host
      expect(canonicalProjectPath('C:\\Users\\Cafe\u0301\\Book\\')).toBe('c:/users/caf\u00e9/book');
    });
  });

  describe('4. ExternalMcpDiscoverySection (scan, redaction, import & 00000 sandbox guard)', () => {
    it('redacts sensitive args/URLs, renders discovered sources without leaking secrets, and imports selected servers', async () => {
      expect(
        redactCommandArgs(['--api-key=sk-live-secret', '--token', 'tok_123', '--port', '3000']),
      ).toEqual(['--api-key=[REDACTED]', '--token', '[REDACTED]', '--port', '3000']);
      expect(
        redactMcpEndpointUrl('https://user:pass@mcp.example.com/sse?token=secret123&mode=read'),
      ).toBe('https://mcp.example.com/sse?token=REDACTED&mode=read');

      const mockSources: ExternalMcpConfigSource[] = [
        {
          sourceId: 'claude-desktop',
          label: 'Claude Desktop',
          configPath: '/Users/dev/Library/Application Support/Claude/claude_desktop_config.json',
          exists: true,
          serverCount: 2,
          serverNames: ['filesystem', 'github'],
          servers: [
            {
              name: 'filesystem',
              transport: 'stdio',
              command: 'npx',
              args: ['-y', '@modelcontextprotocol/server-filesystem', '/Users/dev/docs'],
              envKeys: ['MCP_ROOT'],
            } as ExternalMcpConfigSource['servers'][number],
            {
              name: 'github',
              transport: 'streamable-http',
              url: 'https://user:secret@api.githubcopilot.com/mcp/?api_key=ghp_SUPER_SECRET',
              env: { GITHUB_TOKEN: 'ghp_RAW_SECRET_NEVER_SHOW' },
            } as unknown as ExternalMcpConfigSource['servers'][number],
          ],
        },
        {
          sourceId: 'cursor',
          label: 'Cursor',
          configPath: '/Users/dev/.cursor/mcp.json',
          exists: false,
          serverCount: 0,
          serverNames: [],
        },
      ];

      const discoverExternalConfigs = vi.fn(async () => mockSources);
      const listServers = vi.fn(async () => [
        { serverId: 'filesystem', configRevision: 'r1', connected: false },
      ]);
      (window as unknown as { closureDesktop: unknown }).closureDesktop = {
        system: { platform: 'darwin' },
        mcp: { discoverExternalConfigs, listServers },
      };

      useAppStore.setState({
        resolvedLocale: 'zh-CN',
        currentProject: {
          projectId: 'p-real',
          name: '真实作品',
          path: '/Users/dev/RealNovel',
          type: 'novel',
          isSandboxShowcase: false,
        },
      } as never);

      const importedPayloads: ExternalMcpImportPayload[] = [];
      const onImportServers = vi.fn(async (payload: ExternalMcpImportPayload) => {
        importedPayloads.push(payload);
      });

      const { container } = render(
        <ClosureFluentProvider>
          <ExternalMcpDiscoverySection t={tZh} onImportServers={onImportServers} />
        </ClosureFluentProvider>,
      );

      await userEvent.click(
        screen.getByRole('button', { name: tZh('agent.externalMcp.scanAction') }),
      );

      await waitFor(() => expect(discoverExternalConfigs).toHaveBeenCalledTimes(1));
      expect(await screen.findByText('Claude Desktop')).toBeInTheDocument();
      expect(screen.getByText('Cursor')).toBeInTheDocument();
      expect(
        screen.getByText(
          '/Users/dev/Library/Application Support/Claude/claude_desktop_config.json',
        ),
      ).toBeInTheDocument();
      expect(screen.getByText('MCP_ROOT')).toBeInTheDocument();
      expect(screen.getByText('GITHUB_TOKEN')).toBeInTheDocument();
      expect(screen.getByText(tZh('agent.externalMcp.alreadyConfigured'))).toBeInTheDocument();

      // Plaintext secrets MUST NEVER be rendered anywhere in DOM
      expect(container.textContent).not.toContain('ghp_RAW_SECRET_NEVER_SHOW');
      expect(container.textContent).not.toContain('ghp_SUPER_SECRET');
      expect(container.textContent).not.toContain('user:secret');

      // Select github server and batch import
      const checkbox = screen.getByRole('checkbox', {
        name: tZh('agent.externalMcp.selectServer', { name: 'github' }),
      });
      await userEvent.click(checkbox);
      await userEvent.click(
        screen.getByRole('button', { name: tZh('agent.externalMcp.importSelected', { count: 1 }) }),
      );

      await waitFor(() => expect(onImportServers).toHaveBeenCalledTimes(1));
      expect(importedPayloads[0]?.servers.map((s) => s.name)).toEqual(['github']);
      expect(importedPayloads[0]?.targetConfigPath).toBe('/Users/dev/RealNovel/.closure/mcp.json');
      expect(importedPayloads[0]?.mcpJsonText).not.toContain('ghp_RAW_SECRET_NEVER_SHOW');
      const parsedJson = JSON.parse(importedPayloads[0]!.mcpJsonText) as {
        version: number;
        servers: Record<string, unknown>;
      };
      expect(parsedJson.version).toBe(2);
      expect(parsedJson.servers.github).toBeTruthy();

      // Verify sanitized stdio JSON helper outputs empty env object
      const stdioSnippet = JSON.parse(
        buildSanitizedProjectMcpJson([
          {
            name: 'fs',
            transport: 'stdio',
            command: 'npx',
            args: ['-y', 'server'],
            envKeys: ['SECRET_KEY'],
          },
        ]),
      ) as { version: number; servers: { fs: { transport: { env: Record<string, string> } } } };
      expect(stdioSnippet.servers.fs.transport.env).toEqual({});
    });

    it('enforces read-only preview mode inside 00000 showcase sandbox and mounts inside ResearchSettingsPage', async () => {
      const discoverExternalConfigs = vi.fn(
        async (): Promise<ExternalMcpConfigSource[]> => [
          {
            sourceId: 'windsurf',
            label: 'Windsurf',
            configPath: '/Users/dev/.codeium/windsurf/mcp_config.json',
            exists: true,
            serverCount: 1,
            serverNames: ['memory'],
            servers: [{ name: 'memory', transport: 'stdio', command: 'uvx' }],
          },
        ],
      );
      (window as unknown as { closureDesktop: unknown }).closureDesktop = {
        system: { platform: 'darwin' },
        mcp: { discoverExternalConfigs },
        settings: {
          loadResearchConfig: vi.fn(async () => ({
            net: { proxyMode: 'system' },
            search: {
              jinaFallbackEnabled: false,
              tavilyApiKey: '',
              bochaApiKey: '',
              anysearchApiKey: '',
              braveApiKey: '',
              exaApiKey: '',
              tavilyApiKeySet: false,
              bochaApiKeySet: false,
              anysearchApiKeySet: false,
              braveApiKeySet: false,
              exaApiKeySet: false,
            },
            docParser: {},
            wikiPresets: [],
          })),
          saveResearchConfig: vi.fn(async () => undefined),
        },
        research: {
          probeResearchDocParser: vi.fn(),
          getResearchManagedToolsStatus: vi.fn(async () => ({
            asrMode: 'api',
            whisperModelReady: false,
            tools: {
              browser: { id: 'browser', state: 'missing', source: 'none', canDownload: false },
              ffmpeg: { id: 'ffmpeg', state: 'missing', source: 'none', canDownload: false },
              ytDlp: { id: 'ytDlp', state: 'missing', source: 'none', canDownload: false },
              whisper: { id: 'whisper', state: 'missing', source: 'none', canDownload: false },
            },
          })),
          runResearchManagedToolAction: vi.fn(),
          onResearchManagedToolsProgress: vi.fn(() => () => {}),
        },
      };

      useAppStore.setState({
        resolvedLocale: 'zh-CN',
        currentProject: {
          projectId: '00000',
          name: '示范书',
          path: '/sandbox/00000',
          type: 'novel',
          isSandboxShowcase: true,
        },
      } as never);

      render(
        <ClosureFluentProvider>
          <ResearchSettingsPage t={tZh} />
        </ClosureFluentProvider>,
      );

      // Expand External MCP SettingsExpander inside global ResearchSettingsPage
      const mcpExpander = await screen.findByTestId('expander-external-mcp');
      expect(screen.queryByTestId('external-mcp-discovery')).toBeNull();
      await userEvent.click(within(mcpExpander).getByRole('button', { name: tZh('agent.mcp') }));
      const discovery = await screen.findByTestId('external-mcp-discovery');
      expect(
        within(discovery).getByText(tZh('agent.externalMcp.sandboxReadonly')),
      ).toBeInTheDocument();

      await userEvent.click(
        within(discovery).getByRole('button', { name: tZh('agent.externalMcp.scanAction') }),
      );
      expect(await within(discovery).findByText('Windsurf')).toBeInTheDocument();
      // In 00000 sandbox: zero checkboxes and zero import buttons!
      expect(within(discovery).queryByRole('checkbox')).toBeNull();
      expect(
        within(discovery).queryByRole('button', { name: tZh('agent.externalMcp.importOne') }),
      ).toBeNull();
    });

    it('resets scoped MCP state on project/sandbox switches and drops stale out-of-order scan/import completions', async () => {
      const sourceA: ExternalMcpConfigSource[] = [
        {
          sourceId: 'claude-desktop',
          label: 'Claude Desktop',
          configPath: '/Users/dev/Library/Application Support/Claude/claude_desktop_config.json',
          exists: true,
          serverCount: 2,
          serverNames: ['filesystem', 'github'],
          servers: [
            {
              name: 'filesystem',
              transport: 'stdio',
              command: 'npx',
              args: ['-y', 'fs'],
            } as ExternalMcpConfigSource['servers'][number],
            {
              name: 'github',
              transport: 'streamable-http',
              url: 'https://mcp.example.com/github',
            } as ExternalMcpConfigSource['servers'][number],
          ],
        },
      ];
      const sourceB: ExternalMcpConfigSource[] = [
        {
          sourceId: 'cursor',
          label: 'Cursor',
          configPath: '/Users/dev/.cursor/mcp.json',
          exists: true,
          serverCount: 1,
          serverNames: ['sqlite'],
          servers: [
            {
              name: 'sqlite',
              transport: 'stdio',
              command: 'uvx',
              args: ['mcp-server-sqlite'],
            } as ExternalMcpConfigSource['servers'][number],
          ],
        },
      ];

      let resolveDeferredScanA: ((value: ExternalMcpConfigSource[]) => void) | null = null;
      let scanCallCount = 0;
      const discoverExternalConfigs = vi.fn(() => {
        scanCallCount += 1;
        if (scanCallCount === 1) return Promise.resolve(sourceA);
        if (scanCallCount === 2) {
          return new Promise<ExternalMcpConfigSource[]>((resolve) => {
            resolveDeferredScanA = resolve;
          });
        }
        return Promise.resolve(sourceB);
      });
      const listServers = vi.fn(async (projectPath: string) =>
        projectPath === '/Users/dev/ProjectA'
          ? [{ serverId: 'filesystem', configRevision: 'r1', connected: true }]
          : [],
      );

      (window as unknown as { closureDesktop: unknown }).closureDesktop = {
        system: { platform: 'darwin' },
        mcp: { discoverExternalConfigs, listServers },
      };

      useAppStore.setState({
        resolvedLocale: 'zh-CN',
        currentProject: {
          projectId: 'proj-a',
          name: '项目 A',
          path: '/Users/dev/ProjectA',
          type: 'novel',
          isSandboxShowcase: false,
        },
      } as never);

      render(
        <ClosureFluentProvider>
          <ExternalMcpDiscoverySection t={tZh} />
        </ClosureFluentProvider>,
      );

      // 1) Scan in Project A, select github, generate snippet containing ProjectA path
      await userEvent.click(
        screen.getByRole('button', { name: tZh('agent.externalMcp.scanAction') }),
      );
      expect(
        await screen.findByText(tZh('agent.externalMcp.alreadyConfigured')),
      ).toBeInTheDocument();
      const githubCheckbox = screen.getByRole('checkbox', {
        name: tZh('agent.externalMcp.selectServer', { name: 'github' }),
      });
      await userEvent.click(githubCheckbox);
      expect(githubCheckbox).toBeChecked();
      await userEvent.click(
        screen.getByRole('button', { name: tZh('agent.externalMcp.importSelected', { count: 1 }) }),
      );
      const preview = await screen.findByTestId('ext-mcp-import-preview');
      expect(preview.textContent).toContain('/Users/dev/ProjectA/.closure/mcp.json');

      // 2) Switch to Project B -> configuredIds, selectedBySource, importNotice, generatedSnippet MUST reset
      act(() => {
        useAppStore.setState({
          currentProject: {
            projectId: 'proj-b',
            name: '项目 B',
            path: '/Users/dev/ProjectB',
            type: 'novel',
            isSandboxShowcase: false,
          },
        } as never);
      });

      expect(screen.queryByText(tZh('agent.externalMcp.alreadyConfigured'))).toBeNull();
      expect(screen.queryByTestId('ext-mcp-import-preview')).toBeNull();
      expect(
        screen.getByRole('checkbox', {
          name: tZh('agent.externalMcp.selectServer', { name: 'github' }),
        }),
      ).not.toBeChecked();

      // 3) Out-of-order scan race: start slow scan in Project B, switch to Project A, run fast scan, then settle stale scan
      await userEvent.click(
        screen.getByRole('button', { name: tZh('agent.externalMcp.scanAction') }),
      );
      expect(resolveDeferredScanA).not.toBeNull();

      act(() => {
        useAppStore.setState({
          currentProject: {
            projectId: 'proj-c',
            name: '项目 C',
            path: '/Users/dev/ProjectC',
            type: 'novel',
            isSandboxShowcase: false,
          },
        } as never);
      });

      await userEvent.click(
        screen.getByRole('button', { name: tZh('agent.externalMcp.scanAction') }),
      );
      expect(await screen.findByText('Cursor')).toBeInTheDocument();

      // Stale scan from Project B resolves late -> MUST NOT overwrite Project C's Cursor result
      await act(async () => {
        resolveDeferredScanA?.(sourceA);
        await Promise.resolve();
      });
      expect(screen.getByText('Cursor')).toBeInTheDocument();
      expect(screen.queryByText('Claude Desktop')).toBeNull();

      // 4) Stale import race: switch to 00000 sandbox while onImportServers is pending -> must not emit notice/toast
      cleanup();
      useToastStore.setState({ toasts: [] });
      let resolveDeferredImport: (() => void) | null = null;
      const slowImport = vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveDeferredImport = resolve;
          }),
      );
      discoverExternalConfigs.mockResolvedValue(sourceB);
      useAppStore.setState({
        resolvedLocale: 'zh-CN',
        currentProject: {
          projectId: 'proj-c',
          name: '项目 C',
          path: '/Users/dev/ProjectC',
          type: 'novel',
          isSandboxShowcase: false,
        },
      } as never);

      render(
        <ClosureFluentProvider>
          <ExternalMcpDiscoverySection t={tZh} onImportServers={slowImport} />
        </ClosureFluentProvider>,
      );

      await userEvent.click(
        screen.getByRole('button', { name: tZh('agent.externalMcp.scanAction') }),
      );
      expect(await screen.findByText('Cursor')).toBeInTheDocument();
      await userEvent.click(
        screen.getByRole('button', { name: tZh('agent.externalMcp.importOne') }),
      );
      expect(resolveDeferredImport).not.toBeNull();

      act(() => {
        useAppStore.setState({
          currentProject: {
            projectId: '00000',
            name: '示范书',
            path: '/sandbox/00000',
            type: 'novel',
            isSandboxShowcase: true,
          },
        } as never);
      });

      await act(async () => {
        resolveDeferredImport?.();
        await Promise.resolve();
      });
      expect(screen.getByText(tZh('agent.externalMcp.sandboxReadonly'))).toBeInTheDocument();
      expect(screen.queryByText(tZh('agent.externalMcp.importSuccess', { count: 1 }))).toBeNull();
      expect(useToastStore.getState().toasts).toHaveLength(0);
    });
  });

  describe('5. LocalRuntimeProbeBar & loopback optional API key validation', () => {
    it('recognizes only genuine loopback endpoints and formats OpenAI-compatible URLs cleanly', () => {
      expect(isLocalLoopbackBaseUrl('http://127.0.0.1:11434')).toBe(true);
      expect(isLocalLoopbackBaseUrl('http://localhost:1234/v1')).toBe(true);
      expect(isLocalLoopbackBaseUrl('http://[::1]:11434/v1')).toBe(true);
      expect(isLocalLoopbackBaseUrl('https://localhost:8443/v1')).toBe(true);

      expect(isLocalLoopbackBaseUrl('https://api.openai.com/v1')).toBe(false);
      expect(isLocalLoopbackBaseUrl('http://127.0.0.1.evil.com/v1')).toBe(false);
      expect(isLocalLoopbackBaseUrl('http://localhost.evil.com/v1')).toBe(false);
      expect(isLocalLoopbackBaseUrl('http://0.0.0.0:11434/v1')).toBe(false);
      expect(isLocalLoopbackBaseUrl('file:///localhost')).toBe(false);
      expect(isLocalLoopbackBaseUrl('')).toBe(false);

      expect(
        resolveLocalRuntimeOpenAiBaseUrl({ kind: 'ollama', baseUrl: 'http://127.0.0.1:11434/' }),
      ).toBe('http://127.0.0.1:11434/v1');
      expect(
        resolveLocalRuntimeOpenAiBaseUrl({
          kind: 'lm-studio',
          baseUrl: 'http://127.0.0.1:1234/v1',
        }),
      ).toBe('http://127.0.0.1:1234/v1');
      expect(
        resolveLocalRuntimeOpenAiBaseUrl({ kind: 'custom', baseUrl: 'http://127.0.0.1:8188/' }),
      ).toBe('http://127.0.0.1:8188');

      // findKeyDraftIssue allows blank API key for loopback, rejects blank API key for remote
      const localDraft = {
        ...emptyKeyDraft(),
        name: 'Local Ollama',
        baseUrl: 'http://127.0.0.1:11434/v1',
        apiKey: '',
        models: [
          {
            id: 'qwen2.5:14b',
            alias: 'qwen2.5:14b',
            capability: 'text' as const,
            enabled: true,
            defaults: emptyModelDefaults(),
            extraBody: '',
            pricing: emptyModelPricing(),
          },
        ],
      };
      expect(findKeyDraftIssue(localDraft)).toBeNull();

      const remoteDraft = {
        ...localDraft,
        name: 'Remote OpenAI',
        baseUrl: 'https://api.openai.com/v1',
        apiKey: '',
      };
      expect(findKeyDraftIssue(remoteDraft)).toEqual({ key: 'settings.remoteApiKeyRequired' });
    });

    it('probes local runtimes, prefills OpenAI-compatible provider form, allows keyless local refresh/save, and blocks keyless remote save', async () => {
      const probedRuntimes: LocalRuntimeProbeItem[] = [
        {
          kind: 'ollama',
          label: 'Ollama',
          baseUrl: 'http://127.0.0.1:11434',
          reachable: true,
          latencyMs: 14,
          models: ['qwen2.5:14b', 'llama3.2:latest'],
          version: '0.5.7',
        },
        {
          kind: 'lm-studio',
          label: 'LM Studio',
          baseUrl: 'http://127.0.0.1:1234/v1',
          reachable: false,
          models: [],
        },
        {
          kind: 'custom',
          label: 'ComfyUI',
          baseUrl: 'http://127.0.0.1:8188',
          reachable: true,
          latencyMs: 9,
          models: [],
          version: '0.3.10',
        },
      ];

      const probeLocalRuntimes = vi.fn(async () => probedRuntimes);
      const listRemoteModels = vi.fn(async () => [
        { id: 'qwen2.5:14b', alias: 'Qwen 2.5 14B', capability: 'text' as const },
        { id: 'deepseek-r1:14b', alias: 'DeepSeek R1 14B', capability: 'text' as const },
      ]);

      (window as unknown as { closureDesktop: unknown }).closureDesktop = {
        system: { platform: 'darwin' },
        models: {
          probeLocalRuntimes,
          listRemoteModels,
          discoverCliProvider: vi.fn(async (input: { protocol: string }) => ({
            protocol: input.protocol,
            status: 'not-installed',
            checkedAt: 1,
            models: [],
          })),
          getCliBridgeConsent: vi.fn(async (protocol: string) => ({
            protocol,
            state: 'missing-consent',
            conflicts: [],
          })),
        },
      };

      let savedConfig: ModelConfig = { keys: [] };
      const setModelConfig = vi.fn(async (next: ModelConfig) => {
        savedConfig = next;
      });

      render(
        <ClosureFluentProvider>
          <ModelSettingsPage t={tZh} modelConfig={savedConfig} setModelConfig={setModelConfig} />
        </ClosureFluentProvider>,
      );

      const probeBar = screen.getByTestId('local-runtime-probe-bar');
      await userEvent.click(
        within(probeBar).getByRole('button', {
          name: tZh('settings.localRuntimeProbe.probeAction'),
        }),
      );

      await waitFor(() => expect(probeLocalRuntimes).toHaveBeenCalledTimes(1));
      const ollamaRow = probeBar.querySelector('[data-local-runtime-kind="ollama"]') as HTMLElement;
      const lmStudioRow = probeBar.querySelector(
        '[data-local-runtime-kind="lm-studio"]',
      ) as HTMLElement;
      const comfyRow = probeBar.querySelector('[data-local-runtime-kind="custom"]') as HTMLElement;
      expect(ollamaRow).not.toBeNull();
      expect(lmStudioRow).not.toBeNull();
      expect(comfyRow).not.toBeNull();
      expect(ollamaRow.textContent).toContain('http://127.0.0.1:11434');
      expect(ollamaRow.textContent).toContain(
        tZh('settings.localRuntimeProbe.modelsCount', { count: 2 }),
      );
      expect(lmStudioRow.textContent).toContain(tZh('settings.localRuntimeProbe.offline'));
      expect(within(lmStudioRow).queryByRole('button')).toBeNull();
      // ComfyUI (:8188) is online with version badge but MUST NOT expose OpenAI-compatible prefill button
      expect(comfyRow.textContent).toContain('ComfyUI');
      expect(comfyRow.textContent).toContain('0.3.10');
      expect(comfyRow.textContent).toContain(tZh('settings.localRuntimeProbe.online'));
      expect(within(comfyRow).queryByRole('button')).toBeNull();

      // Click prefill on Ollama -> opens ProviderDetail with loopback baseUrl and optional API key hint
      await userEvent.click(
        within(ollamaRow).getByRole('button', {
          name: tZh('settings.localRuntimeProbe.prefillAction'),
        }),
      );

      expect(screen.getByLabelText(tZh('settings.profileName'))).toHaveValue('Ollama');
      expect(screen.getByLabelText(tZh('settings.baseUrl'))).toHaveValue(
        'http://127.0.0.1:11434/v1',
      );
      expect(screen.getByLabelText(tZh('settings.apiKey'))).toHaveValue('');
      expect(screen.getByLabelText(tZh('settings.apiKey'))).toHaveAttribute(
        'placeholder',
        tZh('settings.localEndpointKeyPlaceholder'),
      );
      expect(document.querySelector('[data-local-key-optional="true"]')).not.toBeNull();
      expect(screen.getByText(tZh('settings.localEndpointKeyOptionalDesc'))).toBeInTheDocument();

      // Refresh models on local loopback works WITHOUT entering an API key
      await userEvent.click(screen.getByRole('button', { name: tZh('settings.refreshModels') }));
      await waitFor(() => expect(listRemoteModels).toHaveBeenCalledTimes(1));
      expect(listRemoteModels).toHaveBeenCalledWith({
        protocol: 'openai-compatible',
        apiKey: '',
        baseUrl: 'http://127.0.0.1:11434/v1',
      });
      expect(await screen.findByText('deepseek-r1:14b')).toBeInTheDocument();

      // Switch baseUrl to remote endpoint while keeping API key empty -> MUST block save & refresh
      const baseUrlInput = screen.getByLabelText(tZh('settings.baseUrl'));
      await userEvent.clear(baseUrlInput);
      await userEvent.type(baseUrlInput, 'https://api.openai.com/v1');
      expect(document.querySelector('[data-local-key-optional="true"]')).toBeNull();
      expect(screen.getByLabelText(tZh('settings.apiKey'))).toHaveAttribute(
        'placeholder',
        'sk-...',
      );

      await userEvent.click(screen.getByRole('button', { name: tZh('settings.applyChanges') }));
      expect(await screen.findByText(tZh('settings.remoteApiKeyRequired'))).toBeInTheDocument();
      expect(setModelConfig).not.toHaveBeenCalled();

      // Switch back to local loopback endpoint -> keyless save succeeds!
      await userEvent.clear(baseUrlInput);
      await userEvent.type(baseUrlInput, 'http://localhost:11434/v1');
      expect(document.querySelector('[data-local-key-optional="true"]')).not.toBeNull();

      await userEvent.click(screen.getByRole('button', { name: tZh('settings.applyChanges') }));
      await waitFor(() => expect(setModelConfig).toHaveBeenCalledTimes(1));
      expect(savedConfig.keys).toHaveLength(1);
      expect(savedConfig.keys[0]?.baseUrl).toBe('http://localhost:11434/v1');
      expect(savedConfig.keys[0]?.apiKey).toBe('');
      expect(savedConfig.keys[0]?.models.length).toBeGreaterThanOrEqual(2);
    });

    it('restricts prefill to ollama/lm-studio and guards LocalRuntimeProbeBar against late unmount resolution', async () => {
      expect(supportsOpenAiCompatiblePrefill({ kind: 'ollama' })).toBe(true);
      expect(supportsOpenAiCompatiblePrefill({ kind: 'lm-studio' })).toBe(true);
      expect(supportsOpenAiCompatiblePrefill({ kind: 'custom' })).toBe(false);

      let resolveDeferredProbe: ((items: LocalRuntimeProbeItem[]) => void) | null = null;
      const probeLocalRuntimes = vi.fn(
        () =>
          new Promise<LocalRuntimeProbeItem[]>((resolve) => {
            resolveDeferredProbe = resolve;
          }),
      );
      (window as unknown as { closureDesktop: unknown }).closureDesktop = {
        system: { platform: 'darwin' },
        models: { probeLocalRuntimes },
      };

      const onSelectRuntime = vi.fn();
      const { unmount } = render(
        <ClosureFluentProvider>
          <LocalRuntimeProbeBar t={tZh} onSelectRuntime={onSelectRuntime} />
        </ClosureFluentProvider>,
      );

      await userEvent.click(
        screen.getByRole('button', { name: tZh('settings.localRuntimeProbe.probeAction') }),
      );
      expect(resolveDeferredProbe).not.toBeNull();

      // Unmount while probe is still pending -> late resolution must be ignored cleanly
      unmount();
      await act(async () => {
        resolveDeferredProbe?.([
          {
            kind: 'lm-studio',
            label: 'LM Studio',
            baseUrl: 'http://127.0.0.1:1234',
            reachable: true,
            models: ['qwen2.5-7b'],
          },
        ]);
        await Promise.resolve();
      });
      expect(onSelectRuntime).not.toHaveBeenCalled();

      // Fresh mount: LM Studio online DOES expose prefill button and passes /v1 URL
      probeLocalRuntimes.mockResolvedValue([
        {
          kind: 'lm-studio',
          label: 'LM Studio',
          baseUrl: 'http://127.0.0.1:1234',
          reachable: true,
          models: ['qwen2.5-7b'],
          version: '0.3.14',
        },
        {
          kind: 'custom',
          label: 'ComfyUI',
          baseUrl: 'http://127.0.0.1:8188',
          reachable: true,
          models: [],
          version: '0.3.10',
        },
      ]);

      render(
        <ClosureFluentProvider>
          <LocalRuntimeProbeBar t={tZh} onSelectRuntime={onSelectRuntime} />
        </ClosureFluentProvider>,
      );

      await userEvent.click(
        screen.getByRole('button', { name: tZh('settings.localRuntimeProbe.probeAction') }),
      );
      const lmRow = await waitFor(() => {
        const el = document.querySelector('[data-local-runtime-kind="lm-studio"]');
        expect(el).not.toBeNull();
        return el as HTMLElement;
      });
      const comfyRow = document.querySelector('[data-local-runtime-kind="custom"]') as HTMLElement;
      expect(within(comfyRow).queryByRole('button')).toBeNull();

      await userEvent.click(
        within(lmRow).getByRole('button', {
          name: tZh('settings.localRuntimeProbe.prefillAction'),
        }),
      );
      expect(onSelectRuntime).toHaveBeenCalledTimes(1);
      expect(onSelectRuntime).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'lm-studio', label: 'LM Studio' }),
        'http://127.0.0.1:1234/v1',
      );
    });

    it('distinguishes saved keyless local loopback providers from stored-key providers on re-edit (NIT-4)', async () => {
      (window as unknown as { closureDesktop: unknown }).closureDesktop = {
        system: { platform: 'darwin' },
        models: {
          discoverCliProvider: vi.fn(async (input: { protocol: string }) => ({
            protocol: input.protocol,
            status: 'not-installed',
            checkedAt: 1,
            models: [],
          })),
          getCliBridgeConsent: vi.fn(async (protocol: string) => ({
            protocol,
            state: 'missing-consent',
            conflicts: [],
          })),
        },
      };

      const savedConfig: ModelConfig = {
        keys: [
          {
            id: 'key_local_keyless',
            name: 'Local Ollama',
            protocol: 'openai-compatible',
            baseUrl: 'http://127.0.0.1:11434/v1',
            apiKey: '',
            models: [
              { id: 'qwen2.5:14b', alias: 'qwen2.5:14b', capability: 'text', enabled: true },
            ],
          },
          {
            id: 'key_local_with_preview',
            name: 'Local Auth Gateway',
            protocol: 'openai-compatible',
            baseUrl: 'http://127.0.0.1:1234/v1',
            apiKey: '',
            keyPreview: 'sk-...9999',
            models: [
              { id: 'local-model', alias: 'local-model', capability: 'text', enabled: true },
            ],
          } as ModelConfig['keys'][number],
          {
            id: 'key_remote',
            name: 'Remote Cloud',
            protocol: 'openai-compatible',
            baseUrl: 'https://api.openai.com/v1',
            apiKey: '',
            models: [{ id: 'gpt-4o', alias: 'gpt-4o', capability: 'text', enabled: true }],
          },
        ],
      };

      render(
        <ClosureFluentProvider>
          <ModelSettingsPage
            t={tZh}
            modelConfig={savedConfig}
            setModelConfig={vi.fn(async () => {})}
          />
        </ClosureFluentProvider>,
      );

      // 1) Re-editing keyless local Ollama must NOT show green "API Key 已配置"; shows local-optional hint
      await userEvent.click(screen.getByText('Local Ollama'));
      expect(screen.queryByText(tZh('settings.apiKeyConfigured'))).toBeNull();
      expect(document.querySelector('[data-local-key-optional="true"]')).not.toBeNull();
      expect(screen.getByText(tZh('settings.localEndpointKeyOptionalDesc'))).toBeInTheDocument();

      // Back to provider list
      await userEvent.click(screen.getByRole('button', { name: tZh('settings.modelConfig') }));

      // 2) Re-editing local provider with explicit keyPreview DOES show green "API Key 已配置"
      await userEvent.click(screen.getByText('Local Auth Gateway'));
      expect(screen.getByText(tZh('settings.apiKeyConfigured'))).toBeInTheDocument();
      expect(document.querySelector('[data-local-key-optional="true"]')).toBeNull();

      // Back to provider list
      await userEvent.click(screen.getByRole('button', { name: tZh('settings.modelConfig') }));

      // 3) Re-editing saved remote provider retains green "API Key 已配置"
      await userEvent.click(screen.getByText('Remote Cloud'));
      expect(screen.getByText(tZh('settings.apiKeyConfigured'))).toBeInTheDocument();
      expect(document.querySelector('[data-local-key-optional="true"]')).toBeNull();
    });
  });
});
