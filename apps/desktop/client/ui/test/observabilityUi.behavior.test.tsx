import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  DiagnosticAttachmentView,
  DiagnosticDraft,
  ObservabilityCommand,
  ObservabilityCommandResult,
  ObservabilitySnapshot,
  SafeDiagnosticEvent,
  SafeLogRecord,
} from '@closure/shared-contracts';
import {
  ObservabilityIncidentPrompts,
  ObservabilityNoticeBar,
} from '../src/features/observability/ObservabilityNoticeBar';
import { PrivacySettingsPage } from '../src/features/observability/PrivacySettingsPage';
import { DiagnosticReportDialog } from '../src/features/observability/DiagnosticReportDialog';
import { formatBytes } from '../src/features/observability/observabilityFormatters';
import { NotificationCenter } from '../src/features/notifications/NotificationCenter';
import { ErrorBoundary } from '../src/shared/components/ErrorBoundary';
import { ConfirmDialog } from '../src/shared/components/ConfirmDialog';
import { SettingsDialog } from '../src/shared/components/SettingsDialog';
import { ClosureFluentProvider } from '../src/shared/themes/ClosureFluentProvider';
import { useAppStore } from '../src/shared/store/appStore';
import { useConfirmStore } from '../src/shared/store/confirmStore';
import { useToastStore } from '../src/shared/store/toastStore';
import { translate } from '../src/shared/i18n/useI18n';
import { loadYamlDocument } from '../src/shared/utils/yaml';
import enObsRaw from '../src/shared/i18n/en-US/agent.yaml?raw';
import zhObsRaw from '../src/shared/i18n/zh-CN/agent.yaml?raw';

vi.mock('../src/shared/components/settings/GeneralSettingsPage', () => ({
  GeneralSettingsPage: () => <div>General content</div>,
}));
vi.mock('../src/shared/components/settings/AppearanceSettingsPage', () => ({
  AppearanceSettingsPage: () => <div>Appearance content</div>,
}));
vi.mock('../src/shared/components/settings/WritingSettingsPage', () => ({
  WritingSettingsPage: () => <div>Writing content</div>,
}));
vi.mock('../src/features/model-settings/ModelSettingsPage', () => ({
  ModelSettingsPage: () => <div>Model content</div>,
}));
vi.mock('../src/shared/components/settings/AgentSettingsPage', () => ({
  AgentSettingsPage: () => <div>Agent content</div>,
}));
vi.mock('../src/shared/components/settings/PersonaSettingsPage', () => ({
  PersonaSettingsPage: () => <div>Persona content</div>,
}));
vi.mock('../src/features/kb-index/KbIndexSettingsPage', () => ({
  KbIndexSettingsPage: () => <div>Index content</div>,
}));
vi.mock('../src/features/research-settings/ResearchSettingsPage', () => ({
  ResearchSettingsPage: () => <div>Research content</div>,
}));
vi.mock('../src/shared/components/settings/StudioServiceSettingsPage', () => ({
  StudioServiceSettingsPage: () => <div>Studio service content</div>,
}));
vi.mock('../src/shared/components/settings/StudioPreferencesSettingsPage', () => ({
  StudioPreferencesSettingsPage: () => <div>Studio preferences content</div>,
}));
vi.mock('../src/shared/components/settings/StudioDictionarySettingsPage', () => ({
  StudioDictionarySettingsPage: () => <div>Studio dictionary content</div>,
}));
vi.mock('../src/features/usage/UsageSettingsPage', () => ({
  UsageSettingsPage: () => <div>Usage content</div>,
}));
vi.mock('../src/shared/components/settings/AboutSettingsPage', () => ({
  AboutSettingsPage: () => <div>About content</div>,
}));
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const SHA_DRAFT = 'c'.repeat(64);
const SHA_MANIFEST = 'd'.repeat(64);
const INCIDENT_ID = '11111111-1111-4111-8111-111111111111';
const ATT_IMG_ID = '22222222-2222-4222-8222-222222222222';
const ATT_LOG_ID = '33333333-3333-4333-8333-333333333333';
const DRAFT_ID_1 = '44444444-4444-4444-8444-444444444444';
const DRAFT_ID_2 = '55555555-5555-4555-8555-555555555555';
const UPLOAD_ID_1 = '66666666-6666-4666-8666-666666666666';
const UPLOAD_ID_2 = '77777777-7777-4777-8777-777777777777';
const UPLOAD_ID_3 = '88888888-8888-4888-8888-888888888888';

function makeSnapshot(overrides: Partial<ObservabilitySnapshot> = {}): ObservabilitySnapshot {
  return {
    preferences: { basicEnabled: true, diagnosticsEnabled: false, noticeSeenVersion: 0 },
    policyVersion: 1,
    noticeRequired: true,
    connection: 'ready',
    incidents: [],
    uploads: [],
    stagedAttachments: [],
    localFault: null,
    ...overrides,
  };
}

function makeDraft(
  draftId: string,
  attachments: DiagnosticAttachmentView[] = [],
  userDescription?: string,
  extras?: { events?: SafeDiagnosticEvent[]; logs?: SafeLogRecord[] },
): DiagnosticDraft {
  const report = {
    schemaVersion: 1 as const,
    policyVersion: 1 as const,
    reportId: '99999999-9999-4999-8999-999999999999',
    createdAt: '2026-11-12T10:00:00.000Z',
    release: '0.5.0',
    buildId: 'development',
    platform: 'windows' as const,
    grantMode: 'once' as const,
    trigger: 'manual' as const,
    code: 'renderer_error' as const,
    source: 'renderer' as const,
    severity: 'error' as const,
    outcome: 'failed' as const,
    events: extras?.events ?? [],
    ...(extras?.logs ? { logs: extras.logs } : {}),
    ...(userDescription ? { userDescription } : {}),
  };
  const payloadPreview = JSON.stringify(report, null, 2);
  return {
    draftId,
    digest: SHA_DRAFT,
    report,
    payloadPreview,
    attachments,
    ...(attachments.length > 0
      ? {
          manifest: {
            schemaVersion: 2 as const,
            policyVersion: 1 as const,
            bundleId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            reportId: report.reportId,
            createdAt: report.createdAt,
            items: attachments.map(({ attachmentId, kind, mediaType, bytes, sha256 }) => ({
              attachmentId,
              kind,
              mediaType,
              bytes,
              sha256,
            })),
          },
          manifestDigest: SHA_MANIFEST,
        }
      : {}),
  };
}

let currentSnapshot: ObservabilitySnapshot;
let commandCalls: ObservabilityCommand[];
let commandImpl: (cmd: ObservabilityCommand) => Promise<ObservabilityCommandResult>;
let previousAnimate: PropertyDescriptor | undefined;
const bodyRect = vi.spyOn(document.body, 'getBoundingClientRect');
const offsetParent = vi.spyOn(HTMLElement.prototype, 'offsetParent', 'get');

beforeEach(() => {
  document.documentElement.dataset.motion = 'reduced';
  bodyRect.mockReturnValue(DOMRect.fromRect({ width: 1280, height: 900 }));
  offsetParent.mockImplementation(function (this: HTMLElement) {
    return this.hidden || getComputedStyle(this).display === 'none' ? null : this.parentElement;
  });
  previousAnimate = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'animate');
  Object.defineProperty(HTMLElement.prototype, 'animate', {
    configurable: true,
    value(this: HTMLElement) {
      const animation = {
        playState: 'running',
        onfinish: null as (() => void) | null,
        oncancel: null as (() => void) | null,
        finish() {
          this.playState = 'finished';
          this.onfinish?.();
        },
        cancel() {
          this.playState = 'idle';
          this.oncancel?.();
        },
        pause() {},
        play() {},
        reverse() {},
        persist() {},
      };
      queueMicrotask(() => animation.finish());
      return animation as unknown as Animation;
    },
  });
  vi.stubGlobal('matchMedia', () => ({
    matches: false,
    addEventListener() {},
    removeEventListener() {},
  }));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  currentSnapshot = makeSnapshot();
  commandCalls = [];
  let draftCounter = 0;

  commandImpl = async (cmd) => {
    commandCalls.push(cmd);
    if (cmd.type === 'set-preferences') {
      currentSnapshot = {
        ...currentSnapshot,
        preferences: {
          ...currentSnapshot.preferences,
          ...(cmd.basicEnabled !== undefined ? { basicEnabled: cmd.basicEnabled } : {}),
          ...(cmd.diagnosticsEnabled !== undefined
            ? { diagnosticsEnabled: cmd.diagnosticsEnabled }
            : {}),
        },
      };
      return { ok: true, snapshot: currentSnapshot };
    }
    if (cmd.type === 'acknowledge-notice') {
      currentSnapshot = {
        ...currentSnapshot,
        noticeRequired: false,
        preferences: { ...currentSnapshot.preferences, noticeSeenVersion: cmd.policyVersion },
      };
      return { ok: true, snapshot: currentSnapshot };
    }
    if (cmd.type === 'prepare-report') {
      draftCounter += 1;
      const chosen = currentSnapshot.stagedAttachments.filter((a) =>
        cmd.attachmentIds.includes(a.attachmentId),
      );
      const draft = makeDraft(
        draftCounter === 1 ? DRAFT_ID_1 : DRAFT_ID_2,
        chosen,
        cmd.userDescription,
      );
      return { ok: true, snapshot: currentSnapshot, draft };
    }
    if (cmd.type === 'approve-report') {
      return { ok: true, snapshot: currentSnapshot };
    }
    if (cmd.type === 'export-draft') {
      return { ok: true, snapshot: currentSnapshot, exported: true };
    }
    if (cmd.type === 'remove-file') {
      currentSnapshot = {
        ...currentSnapshot,
        stagedAttachments: currentSnapshot.stagedAttachments.filter(
          (a) => a.attachmentId !== cmd.attachmentId,
        ),
      };
      return { ok: true, snapshot: currentSnapshot };
    }
    if (cmd.type === 'mark-read') {
      currentSnapshot = {
        ...currentSnapshot,
        incidents: currentSnapshot.incidents.map((inc) =>
          !cmd.incidentId || inc.incidentId === cmd.incidentId ? { ...inc, read: true } : inc,
        ),
      };
      return { ok: true, snapshot: currentSnapshot };
    }
    if (cmd.type === 'clear-notifications') {
      const scope = cmd.scope ?? 'all';
      currentSnapshot = {
        ...currentSnapshot,
        incidents:
          scope === 'all' || scope === 'incidents'
            ? cmd.incidentId
              ? currentSnapshot.incidents.filter((inc) => inc.incidentId !== cmd.incidentId)
              : []
            : currentSnapshot.incidents,
        uploads:
          scope === 'all' || scope === 'uploads'
            ? currentSnapshot.uploads.map((upl) =>
                !cmd.objectId || upl.objectId === cmd.objectId ? { ...upl, dismissed: true } : upl,
              )
            : currentSnapshot.uploads,
      };
      return { ok: true, snapshot: currentSnapshot };
    }
    return { ok: true, snapshot: currentSnapshot };
  };

  Object.assign(window, {
    closureDesktop: {
      settings: {},
      observability: {
        read: vi.fn(async () => currentSnapshot),
        command: vi.fn((cmd: ObservabilityCommand) => commandImpl(cmd)),
        onChanged: vi.fn(() => () => {}),
      },
    },
  });

  useConfirmStore.setState({ confirmOpen: false, confirmOptions: null, confirmResolve: null });
  useToastStore.setState({ toasts: [] });
  useAppStore.setState({
    resolvedLocale: 'en-US',
    theme: 'light',
    animationEffects: false,
    guideOpen: false,
    observabilitySnapshot: currentSnapshot,
    observabilityLoading: false,
    observabilityError: null,
    reportDialogOpen: false,
    reportIncidentId: undefined,
    notifications: [],
    unreadCount: 0,
    notificationPanelOpen: false,
  } as never);
});

afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.motion;
  if (previousAnimate) {
    Object.defineProperty(HTMLElement.prototype, 'animate', previousAnimate);
  } else {
    delete (HTMLElement.prototype as { animate?: unknown }).animate;
  }
  bodyRect.mockReset();
  offsetParent.mockReset();
  vi.unstubAllGlobals();
});

describe('observability, privacy & diagnostics UI behaviors', () => {
  it('never auto-acknowledges on mount, turns off basic stats BEFORE acknowledging notice, and preserves upgraded basicEnabled=false', async () => {
    const user = userEvent.setup();
    const { rerender } = render(
      <ClosureFluentProvider>
        <ObservabilityNoticeBar />
      </ClosureFluentProvider>,
    );

    expect(commandCalls).toEqual([]);
    expect(screen.getByRole('region', { name: /Anonymous basic statistics/i })).toBeInTheDocument();

    // Hidden while GuideHub is open
    act(() => useAppStore.setState({ guideOpen: true }));
    expect(screen.queryByRole('region', { name: /Anonymous basic statistics/i })).toBeNull();
    act(() => useAppStore.setState({ guideOpen: false }));

    // If disabling basic stats fails, it must NOT acknowledge notice
    const originalImpl = commandImpl;
    commandImpl = async (cmd) => {
      commandCalls.push(cmd);
      return { ok: false, error: 'storage-failed', snapshot: currentSnapshot };
    };
    await user.click(screen.getByRole('button', { name: 'Turn off basic statistics' }));
    expect(commandCalls).toEqual([{ type: 'set-preferences', basicEnabled: false }]);
    expect(useAppStore.getState().observabilitySnapshot?.noticeRequired).toBe(true);

    // Now succeed: set-preferences(basicEnabled: false) MUST complete BEFORE acknowledge-notice
    commandCalls = [];
    commandImpl = originalImpl;
    await user.click(screen.getByRole('button', { name: 'Turn off basic statistics' }));
    expect(commandCalls).toEqual([
      { type: 'set-preferences', basicEnabled: false },
      { type: 'acknowledge-notice', policyVersion: 1 },
    ]);
    await waitFor(() =>
      expect(screen.queryByRole('region', { name: /Anonymous basic statistics/i })).toBeNull(),
    );

    // Preserved basicEnabled=false on upgrade shows honest retained-off copy without redundant turn-off button
    currentSnapshot = makeSnapshot({
      preferences: { basicEnabled: false, diagnosticsEnabled: false, noticeSeenVersion: 0 },
      noticeRequired: true,
    });
    act(() => useAppStore.setState({ observabilitySnapshot: currentSnapshot }));
    rerender(
      <ClosureFluentProvider>
        <ObservabilityNoticeBar />
      </ClosureFluentProvider>,
    );
    expect(
      screen.getByText(/previous choice to keep basic statistics off has been preserved/i),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Turn off basic statistics' })).toBeNull();
    commandCalls = [];
    await user.click(screen.getByRole('button', { name: 'Got it' }));
    expect(commandCalls).toEqual([{ type: 'acknowledge-notice', policyVersion: 1 }]);
  });

  it('keeps manual report one-time by default and only enables ongoing diagnostics when explicitly checked', async () => {
    const user = userEvent.setup();
    currentSnapshot = makeSnapshot({
      preferences: { basicEnabled: true, diagnosticsEnabled: false, noticeSeenVersion: 1 },
      noticeRequired: false,
    });
    useAppStore.setState({ observabilitySnapshot: currentSnapshot, reportDialogOpen: true });

    render(
      <ClosureFluentProvider>
        <DiagnosticReportDialog />
      </ClosureFluentProvider>,
    );

    const dialog = await screen.findByRole('dialog', { name: /Submit feedback/i });
    expect(
      within(dialog).getByRole('checkbox', { name: 'Include recent anonymous fault records' }),
    ).toBeChecked();
    expect(
      within(dialog).getByText(/Selected content is used solely for troubleshooting/i),
    ).toBeInTheDocument();

    const ongoingCheckbox = within(dialog).getByRole('checkbox', {
      name: /Also enable Automatic error reports/i,
    });
    expect(ongoingCheckbox).not.toBeChecked();

    const sendOnceBtn = within(dialog).getByRole('button', { name: 'Submit feedback' });
    expect(sendOnceBtn).toBeDisabled();

    await user.click(within(dialog).getByRole('button', { name: 'Prepare preview' }));
    await waitFor(() => expect(sendOnceBtn).not.toBeDisabled());

    // Detailed JSON preview is collapsed by default behind "View detailed data"
    expect(within(dialog).queryByText(/"reportId"/)).toBeNull();
    await user.click(within(dialog).getByRole('button', { name: 'View detailed data' }));
    expect(within(dialog).getByText(/"reportId"/)).toBeInTheDocument();

    // Submit one-time report WITHOUT checking ongoing diagnostics
    commandCalls = [];
    await user.click(sendOnceBtn);
    expect(commandCalls).toEqual([
      { type: 'approve-report', draftId: DRAFT_ID_1, digest: SHA_DRAFT },
    ]);
    expect(useAppStore.getState().observabilitySnapshot?.preferences.diagnosticsEnabled).toBe(
      false,
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    // Reopen, check ongoing diagnostics explicitly, prepare, and confirm
    act(() => useAppStore.getState().openDiagnosticReport());
    const reopened = await screen.findByRole('dialog', { name: /Submit feedback/i });
    await user.click(within(reopened).getByRole('button', { name: 'Prepare preview' }));
    const alsoOngoing = within(reopened).getByRole('checkbox', {
      name: /Also enable Automatic error reports/i,
    });
    expect(alsoOngoing).not.toBeChecked();
    await user.click(alsoOngoing);
    expect(alsoOngoing).toBeChecked();

    commandCalls = [];
    const sendAndEnableBtn = within(reopened).getByRole('button', {
      name: 'Submit & enable auto reports',
    });
    await user.click(sendAndEnableBtn);
    expect(commandCalls).toEqual([
      { type: 'set-preferences', diagnosticsEnabled: true },
      { type: 'approve-report', draftId: DRAFT_ID_2, digest: SHA_DRAFT },
    ]);
  });

  it('stages attachments unchecked by default without SHA-256 labels, formats KB/MB cleanly, and invalidates draft immediately on any edit', async () => {
    const user = userEvent.setup();
    const screenshotAtt: DiagnosticAttachmentView = {
      attachmentId: ATT_IMG_ID,
      kind: 'screenshot',
      mediaType: 'image/png',
      bytes: 128 * 1024,
      sha256: SHA_A,
      displayName: 'canvas-glitch.png',
      previewDataUrl:
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4////fwAJ+wP9KobjigAAAABJRU5ErkJggg==',
    };
    const logAtt: DiagnosticAttachmentView = {
      attachmentId: ATT_LOG_ID,
      kind: 'text',
      mediaType: 'text/plain',
      bytes: 96 * 1024,
      sha256: SHA_B,
      displayName: 'renderer-output.log',
      previewText: '[info] boot sequence started\n[error] code=renderer_error',
      previewTruncated: true,
    };

    currentSnapshot = makeSnapshot({
      preferences: { basicEnabled: true, diagnosticsEnabled: false, noticeSeenVersion: 1 },
      noticeRequired: false,
      stagedAttachments: [screenshotAtt, logAtt],
    });
    useAppStore.setState({ observabilitySnapshot: currentSnapshot, reportDialogOpen: true });

    render(
      <ClosureFluentProvider>
        <DiagnosticReportDialog />
      </ClosureFluentProvider>,
    );

    const dialog = await screen.findByRole('dialog', { name: /Submit feedback/i });

    // Both previews are visible BEFORE checking, checkboxes start UNCHECKED, and no SHA-256 chip leaks
    expect(within(dialog).getByRole('img', { name: 'canvas-glitch.png' })).toBeInTheDocument();
    expect(within(dialog).getByText(/Showing first 32 KB/i)).toBeInTheDocument();
    expect(within(dialog).getByText('128 KB')).toBeInTheDocument();
    expect(within(dialog).queryByText(/SHA-256/i)).toBeNull();
    expect(within(dialog).getByText(/\[error\] code=renderer_error/)).toBeInTheDocument();

    const imgCheck = within(dialog).getByRole('checkbox', { name: 'canvas-glitch.png' });
    const logCheck = within(dialog).getByRole('checkbox', { name: 'renderer-output.log' });
    expect(imgCheck).not.toBeChecked();
    expect(logCheck).not.toBeChecked();

    // Preparing without checking any attachment sends attachmentIds: []
    commandCalls = [];
    await user.click(within(dialog).getByRole('button', { name: 'Prepare preview' }));
    expect(commandCalls).toEqual([
      { type: 'prepare-report', attachmentIds: [], includeSafeEvents: true },
    ]);
    const sendBtn = within(dialog).getByRole('button', { name: 'Submit feedback' });
    expect(sendBtn).not.toBeDisabled();

    // Checking an attachment AFTER preparing immediately invalidates the draft and sends discard-draft
    commandCalls = [];
    await user.click(imgCheck);
    expect(imgCheck).toBeChecked();
    expect(commandCalls).toEqual([{ type: 'discard-draft', draftId: DRAFT_ID_1 }]);
    expect(sendBtn).toBeDisabled();
    expect(
      within(dialog).getByText(/Prepare a fresh preview before submitting/i),
    ).toBeInTheDocument();

    // Re-prepare with the checked screenshot, then edit description -> invalidates again!
    commandCalls = [];
    await user.click(within(dialog).getByRole('button', { name: 'Prepare preview' }));
    expect(commandCalls).toEqual([
      { type: 'prepare-report', attachmentIds: [ATT_IMG_ID], includeSafeEvents: true },
    ]);
    expect(sendBtn).not.toBeDisabled();
    expect(
      within(dialog).getByText(/Selected attachments: 1 files \(128 KB total\)/i),
    ).toBeInTheDocument();

    commandCalls = [];
    const descField = within(dialog).getByRole('textbox', { name: /Additional notes/i });
    await user.type(descField, 'a');
    expect(commandCalls).toEqual([{ type: 'discard-draft', draftId: DRAFT_ID_2 }]);
    expect(sendBtn).toBeDisabled();
  });

  it('displays unconfigured honesty in dialog, suppresses unconfigured wall on settings page, merges upload status into a single plain badge, and masks unknown reasons', async () => {
    const user = userEvent.setup();
    currentSnapshot = makeSnapshot({
      preferences: { basicEnabled: false, diagnosticsEnabled: false, noticeSeenVersion: 1 },
      noticeRequired: false,
      connection: 'unconfigured',
      uploads: [
        {
          objectId: UPLOAD_ID_1,
          purpose: 'diagnostics',
          state: 'received',
          attempts: 1,
          nextAttemptAt: null,
          reason: 'verification-pending',
          createdAt: '2026-11-12T09:30:00.000Z',
          expiresAt: '2026-11-19T09:30:00.000Z',
          trigger: 'manual',
          code: 'renderer_error',
          attachmentCount: 2,
          attachmentBytes: 512 * 1024,
          attachmentState: 'uploaded_unverified',
          receipt: 'rcpt-1234567890',
        },
        {
          objectId: UPLOAD_ID_2,
          purpose: 'diagnostics',
          state: 'delete_pending',
          attempts: 2,
          nextAttemptAt: '2026-11-12T12:00:00.000Z',
          reason: 'delete-pending',
          createdAt: '2026-11-12T08:00:00.000Z',
          expiresAt: '2026-11-19T08:00:00.000Z',
          trigger: 'automatic',
          code: 'storage_failed',
          attachmentCount: 0,
          attachmentBytes: 0,
        },
        {
          objectId: UPLOAD_ID_3,
          purpose: 'basic',
          state: 'failed',
          attempts: 3,
          nextAttemptAt: '2026-11-12T13:00:00.000Z',
          reason: 'raw_internal_undocumented_transport_code_42',
          createdAt: '2026-11-12T07:00:00.000Z',
          expiresAt: '2026-11-19T07:00:00.000Z',
          trigger: 'automatic',
          attachmentCount: 0,
          attachmentBytes: 0,
        },
      ],
    });
    useAppStore.setState({ observabilitySnapshot: currentSnapshot, reportDialogOpen: true });

    const t = (key: string, vars?: Record<string, string | number>) =>
      translate('en-US', key, vars);
    render(
      <ClosureFluentProvider>
        <PrivacySettingsPage t={t} />
        <DiagnosticReportDialog />
      </ClosureFluentProvider>,
    );

    // Unconfigured report dialog supports local export and never labels queue button as "Submit"
    const dialog = await screen.findByRole('dialog', { name: /Submit feedback/i });
    expect(within(dialog).getByText(/No feedback service is configured/i)).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: /Submit feedback/i })).toBeNull();
    expect(within(dialog).getByRole('button', { name: 'Save locally' })).toBeDisabled();

    await user.click(within(dialog).getByRole('button', { name: 'Prepare preview' }));
    const exportBtn = within(dialog).getByRole('button', { name: 'Export to local file…' });
    expect(exportBtn).not.toBeDisabled();
    commandCalls = [];
    await user.click(exportBtn);
    expect(commandCalls).toEqual([{ type: 'export-draft', draftId: DRAFT_ID_1 }]);

    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    // PrivacySettingsPage has NO Refresh button and NO unconfigured warning banner wall
    expect(screen.queryByRole('button', { name: /Refresh/i })).toBeNull();
    expect(screen.queryByText(/No feedback service is configured/i)).toBeNull();

    // Upload rows show merged single status badge, no #shortId, and no Receipt copy button
    const rows = await screen.findAllByRole('listitem');
    expect(rows).toHaveLength(3);
    expect(screen.queryByText(/#66666666/)).toBeNull();
    expect(screen.queryByText(/rcpt-1234567890/)).toBeNull();

    // Row 1: received + uploaded_unverified -> merged "Sending" + Retry button
    expect(within(rows[0]!).getByText('Issue feedback')).toBeInTheDocument();
    expect(within(rows[0]!).getByText('Sending')).toBeInTheDocument();
    expect(within(rows[0]!).getByRole('button', { name: 'Retry' })).toBeInTheDocument();

    // Row 2: delete_pending -> merged "Deleting", never "Deleted"
    expect(within(rows[1]!).getByText('Deleting')).toBeInTheDocument();
    expect(within(rows[1]!).queryByText('Deleted')).toBeNull();

    // Row 3: failed with unknown machine reason -> merged "Send failed" + masked fallback reason
    expect(within(rows[2]!).getByText('Usage statistics')).toBeInTheDocument();
    expect(within(rows[2]!).getByText('Send failed')).toBeInTheDocument();
    expect(screen.queryByText(/raw_internal_undocumented_transport_code_42/)).toBeNull();
    expect(
      within(rows[2]!).getByText(/Transfer has not completed yet; try again later/i),
    ).toBeInTheDocument();
  });

  it('renders minimalist zh-CN three-tier layout, offline pill, unified cleanup card, and default-collapsed 3-point privacy details', async () => {
    const user = userEvent.setup();
    currentSnapshot = makeSnapshot({
      preferences: { basicEnabled: true, diagnosticsEnabled: true, noticeSeenVersion: 0 },
      noticeRequired: true,
      connection: 'offline',
      uploads: [],
    });
    useAppStore.setState({ resolvedLocale: 'zh-CN', observabilitySnapshot: currentSnapshot });
    const t = (key: string, vars?: Record<string, string | number>) =>
      translate('zh-CN', key, vars);

    render(
      <ClosureFluentProvider>
        <PrivacySettingsPage t={t} />
        <ConfirmDialog />
      </ClosureFluentProvider>,
    );

    // Header: title, concise 1-sentence subtitle, Offline pill, and single primary button
    expect(screen.getByRole('heading', { name: '隐私与诊断' })).toBeInTheDocument();
    expect(
      screen.getByText('管理匿名统计与问题反馈，你的创作内容始终留在本地。'),
    ).toBeInTheDocument();
    expect(screen.getByText('离线')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: '提交问题反馈…' })).toHaveLength(1);
    expect(screen.queryByRole('button', { name: '刷新状态' })).toBeNull();

    // Group 1: 数据共享 (2 clean cards + compact inline notice bar)
    expect(screen.getByRole('heading', { name: '数据共享' })).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: '匿名使用统计' })).toBeChecked();
    expect(screen.getByRole('switch', { name: '自动错误报告' })).toBeChecked();
    expect(screen.getByText('确认后才会开始发送统计')).toBeInTheDocument();

    commandCalls = [];
    await user.click(screen.getByRole('button', { name: '知道了' }));
    expect(commandCalls).toEqual([{ type: 'acknowledge-notice', policyVersion: 1 }]);

    // Group 2: 记录与数据管理 (single-line empty state + unified 清除已上传数据 card)
    expect(screen.getByRole('heading', { name: '记录与数据管理' })).toBeInTheDocument();
    expect(screen.getByText('暂无发送记录')).toBeInTheDocument();
    expect(screen.getByText('清除已上传数据')).toBeInTheDocument();

    commandCalls = [];
    await user.click(screen.getByRole('button', { name: '全部关闭' }));
    expect(commandCalls).toEqual([{ type: 'disable-all-uploads' }]);

    // Add a retained upload record to verify Delete remote data… ConfirmDialog flow
    currentSnapshot = {
      ...currentSnapshot,
      uploads: [
        {
          objectId: UPLOAD_ID_1,
          purpose: 'diagnostics',
          state: 'available',
          attempts: 1,
          nextAttemptAt: null,
          reason: null,
          createdAt: '2026-11-12T09:30:00.000Z',
          expiresAt: '2026-11-19T09:30:00.000Z',
          trigger: 'manual',
          code: 'unexpected_error',
          attachmentCount: 0,
          attachmentBytes: 0,
          receipt: 'rcpt-ok',
        },
      ],
    };
    act(() => useAppStore.setState({ observabilitySnapshot: currentSnapshot }));

    commandCalls = [];
    await user.click(screen.getByRole('button', { name: '删除远端数据…' }));
    const confirmDialog = await screen.findByRole('alertdialog', {
      name: /申请删除全部远端已上传数据/i,
    });
    await user.click(within(confirmDialog).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(commandCalls).toEqual([]);

    await user.click(await screen.findByRole('button', { name: '删除远端数据…' }));
    const confirmDialog2 = await screen.findByRole('alertdialog', {
      name: /申请删除全部远端已上传数据/i,
    });
    await user.click(within(confirmDialog2).getByRole('button', { name: '确认全部删除' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(commandCalls).toEqual([{ type: 'delete-all' }]);

    // Bottom SettingsExpander: collapsed by default, expands on click to show 3 plain bullet points
    const expanderBtn = await screen.findByRole('button', { name: '隐私与数据说明' });
    expect(expanderBtn).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText(/绝不自动收集小说正文/)).toBeNull();

    await user.click(expanderBtn);
    expect(expanderBtn).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText(/绝不自动收集小说正文、大纲、设定、拆书资料/)).toBeInTheDocument();
    expect(
      screen.getByText(/开启开关后仅发送应用版本、系统类型与匿名故障摘要/),
    ).toBeInTheDocument();
    expect(screen.getByText(/报告最长 30 天、附件最长 7 天/)).toBeInTheDocument();
  });

  it('integrates NotificationCenter tabs & incident report trigger, plus ErrorBoundary report button', async () => {
    const user = userEvent.setup();
    currentSnapshot = makeSnapshot({
      preferences: { basicEnabled: true, diagnosticsEnabled: false, noticeSeenVersion: 1 },
      noticeRequired: false,
      incidents: [
        {
          incidentId: INCIDENT_ID,
          firstAt: '2026-11-12T09:00:00.000Z',
          at: '2026-11-12T09:05:00.000Z',
          code: 'provider_failed',
          source: 'provider',
          severity: 'error',
          outcome: 'failed',
          failureKind: 'server',
          count: 3,
          read: false,
        },
      ],
      uploads: [
        {
          objectId: UPLOAD_ID_1,
          purpose: 'diagnostics',
          state: 'queued',
          attempts: 0,
          nextAttemptAt: null,
          reason: 'network-unavailable',
          createdAt: '2026-11-12T09:10:00.000Z',
          expiresAt: '2026-11-19T09:10:00.000Z',
          trigger: 'manual',
          code: 'provider_failed',
          attachmentCount: 0,
          attachmentBytes: 0,
        },
      ],
    });
    useAppStore.setState({
      observabilitySnapshot: currentSnapshot,
      notificationPanelOpen: true,
      reportDialogOpen: false,
    });

    const { unmount } = render(<NotificationCenter />);
    const dropdown = screen.getByRole('dialog', { name: 'Notifications' });
    const allTab = within(dropdown).getByRole('tab', { name: 'All' });
    expect(allTab).toHaveAttribute('aria-selected', 'true');

    // Roving arrow key navigation across All -> Incidents -> Transfers
    act(() => allTab.focus());
    await user.keyboard('{ArrowRight}');
    const incidentsTab = within(dropdown).getByRole('tab', { name: /Incidents/ });
    expect(incidentsTab).toHaveFocus();
    expect(incidentsTab).toHaveAttribute('aria-selected', 'true');
    expect(within(dropdown).getByText('×3')).toBeInTheDocument();

    // Clicking Report… opens DiagnosticReportDialog targeted at that incidentId
    await user.click(within(dropdown).getByRole('button', { name: 'Report…' }));
    expect(useAppStore.getState().reportDialogOpen).toBe(true);
    expect(useAppStore.getState().reportIncidentId).toBe(INCIDENT_ID);
    unmount();

    // ErrorBoundary fallback exposes Generate diagnostic report button
    act(() => useAppStore.getState().closeDiagnosticReport());
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    function Boom(): never {
      throw new Error('simulated render crash');
    }
    try {
      render(
        <ClosureFluentProvider>
          <ErrorBoundary>
            <Boom />
          </ErrorBoundary>
        </ClosureFluentProvider>,
      );
      const reportBtn = screen.getByRole('button', { name: 'Generate diagnostic report' });
      fireEvent.click(reportBtn);
      expect(useAppStore.getState().reportDialogOpen).toBe(true);
    } finally {
      consoleSpy.mockRestore();
    }
  });

  it('surfaces a non-blocking rate-limited toast on new unread error incidents only when automatic diagnostics are off', () => {
    const existingIncidentId = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
    const freshIncidentId = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb';
    currentSnapshot = makeSnapshot({
      preferences: { basicEnabled: true, diagnosticsEnabled: false, noticeSeenVersion: 1 },
      noticeRequired: false,
      incidents: [
        {
          incidentId: existingIncidentId,
          firstAt: '2026-11-12T08:00:00.000Z',
          at: '2026-11-12T08:00:00.000Z',
          code: 'storage_failed',
          source: 'storage',
          severity: 'error',
          outcome: 'failed',
          count: 1,
          read: false,
        },
      ],
    });
    useAppStore.setState({ observabilitySnapshot: currentSnapshot, reportDialogOpen: false });

    render(<ObservabilityIncidentPrompts />);

    // Initial snapshot load does NOT spam a toast for pre-existing incidents
    expect(useToastStore.getState().toasts).toEqual([]);

    // New unread error incident arrives while diagnosticsEnabled === false -> shows non-blocking toast
    act(() => {
      useAppStore.setState({
        observabilitySnapshot: {
          ...currentSnapshot,
          incidents: [
            {
              incidentId: freshIncidentId,
              firstAt: '2026-11-12T09:00:00.000Z',
              at: '2026-11-12T09:00:00.000Z',
              code: 'main_process_error',
              source: 'main',
              severity: 'fatal',
              outcome: 'failed',
              count: 1,
              read: false,
            },
            ...currentSnapshot.incidents,
          ],
        },
      });
    });

    const toasts = useToastStore.getState().toasts;
    expect(toasts).toHaveLength(1);
    expect(toasts[0]?.action?.label).toBe('Review & report');
    act(() => toasts[0]?.action?.onClick());
    expect(useAppStore.getState().reportDialogOpen).toBe(true);
    expect(useAppStore.getState().reportIncidentId).toBe(freshIncidentId);
  });

  it('maintains complete bilingual parity and zero server/infrastructure/jargon leakage in observability dictionaries', () => {
    function collectLeafPaths(obj: unknown, prefix = ''): string[] {
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
        return prefix ? [prefix] : [];
      }
      return Object.entries(obj as Record<string, unknown>).flatMap(([k, v]) =>
        collectLeafPaths(v, prefix ? `${prefix}.${k}` : k),
      );
    }

    const enDoc = loadYamlDocument(enObsRaw);
    const zhDoc = loadYamlDocument(zhObsRaw);
    const enKeys = collectLeafPaths(enDoc).sort();
    const zhKeys = collectLeafPaths(zhDoc).sort();
    expect(zhKeys).toEqual(enKeys);

    const bannedServerAndJargonRe =
      /cloudflare|d1|google|drive|worker|sha-256|sha256|kib|mib|\bL1\b|\bL2\b|\bL3\b|维护者私有|小报告|字节已上传|续传偏移|有界队列|policyVersion/i;

    expect(JSON.stringify(enDoc.observability)).not.toMatch(bannedServerAndJargonRe);
    expect(JSON.stringify(zhDoc.observability)).not.toMatch(bannedServerAndJargonRe);

    for (const key of enKeys) {
      if (!key.startsWith('observability.')) continue;
      const enVal = translate('en-US', key);
      const zhVal = translate('zh-CN', key);
      expect(enVal).not.toBe(key);
      expect(zhVal).not.toBe(key);
      expect(enVal).not.toMatch(bannedServerAndJargonRe);
      expect(zhVal).not.toMatch(bannedServerAndJargonRe);
    }

    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(2048)).toBe('2.0 KB');
    expect(formatBytes(2 * 1024 * 1024)).toBe('2.00 MB');
  });

  it('restores focus and clears aria-hidden on outer SettingsDialog after opening and cancelling or Escaping DiagnosticReportDialog', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    (window.closureDesktop as Record<string, unknown>).settings.loadModelConfig = vi.fn(
      async () => ({ keys: [] }),
    );
    delete document.documentElement.dataset.motion;

    currentSnapshot = makeSnapshot({
      preferences: { basicEnabled: true, diagnosticsEnabled: false, noticeSeenVersion: 1 },
      noticeRequired: false,
    });
    useAppStore.setState({
      animationEffects: true,
      settingsDialogOpen: true,
      settingsSectionTarget: { section: 'privacy', id: 1 },
      observabilitySnapshot: currentSnapshot,
      reportDialogOpen: false,
    } as never);

    render(
      <ClosureFluentProvider>
        <SettingsDialog
          open={true}
          onClose={() => useAppStore.getState().setSettingsDialogOpen(false)}
        />
        <DiagnosticReportDialog />
      </ClosureFluentProvider>,
    );

    const settingsDialog = await screen.findByRole('dialog', { name: 'Settings' });
    const headerTrigger = await within(settingsDialog).findByRole('button', {
      name: 'Submit feedback…',
    });

    // 1) Open DiagnosticReportDialog from inside SettingsDialog and cancel via Cancel button
    await user.click(headerTrigger);
    const reportDialog = await screen.findByRole('dialog', {
      name: /Submit feedback/i,
    });
    await user.click(within(reportDialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: /Submit feedback/i })).toBeNull(),
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    const liveSettingsAfterCancel = screen.getByRole('dialog', { name: 'Settings' });
    expect(liveSettingsAfterCancel).toBe(settingsDialog);
    expect(liveSettingsAfterCancel.closest('[aria-hidden="true"]')).toBeNull();
    expect(headerTrigger).toHaveFocus();

    // Keyboard Tab navigation continues cleanly inside the outer SettingsDialog
    await user.tab();
    expect(document.activeElement).not.toBe(document.body);
    expect(liveSettingsAfterCancel.contains(document.activeElement)).toBe(true);

    // 2) Open again from header button and dismiss with Escape -> returns focus to headerTrigger
    await user.click(headerTrigger);
    await screen.findByRole('dialog', { name: /Submit feedback/i });
    await user.keyboard('{Escape}');
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: /Submit feedback/i })).toBeNull(),
    );
    try {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(400);
      });
      expect(
        screen.getByRole('dialog', { name: 'Settings' }).closest('[aria-hidden="true"]'),
      ).toBeNull();
      expect(headerTrigger).toHaveFocus();
    } finally {
      vi.useRealTimers();
    }
  });

  it('enables single-record remote deletion for cancelled and expired uploads while blocking untouched queued and deleted records', async () => {
    const user = userEvent.setup();
    const cancelledId = 'cccccccc-1111-4111-8111-cccccccccccc';
    const expiredId = 'dddddddd-2222-4222-8222-dddddddddddd';
    const untouchedQueuedId = 'eeeeeeee-3333-4333-8333-eeeeeeeeeeee';
    const deletedId = 'ffffffff-4444-4444-8444-ffffffffffff';

    currentSnapshot = makeSnapshot({
      preferences: { basicEnabled: true, diagnosticsEnabled: false, noticeSeenVersion: 1 },
      noticeRequired: false,
      uploads: [
        {
          objectId: cancelledId,
          purpose: 'diagnostics',
          state: 'cancelled',
          attempts: 1,
          nextAttemptAt: null,
          reason: 'cancelled',
          createdAt: '2026-11-12T09:00:00.000Z',
          expiresAt: '2026-11-19T09:00:00.000Z',
          trigger: 'manual',
          code: 'renderer_error',
          attachmentCount: 0,
          attachmentBytes: 0,
        },
        {
          objectId: expiredId,
          purpose: 'diagnostics',
          state: 'expired',
          attempts: 2,
          nextAttemptAt: null,
          reason: 'retention-expired',
          createdAt: '2026-11-05T09:00:00.000Z',
          expiresAt: '2026-11-12T09:00:00.000Z',
          trigger: 'manual',
          code: 'storage_failed',
          attachmentCount: 0,
          attachmentBytes: 0,
        },
        {
          objectId: untouchedQueuedId,
          purpose: 'diagnostics',
          state: 'queued',
          attempts: 0,
          nextAttemptAt: null,
          reason: 'network-unavailable',
          createdAt: '2026-11-12T09:15:00.000Z',
          expiresAt: '2026-11-19T09:15:00.000Z',
          trigger: 'manual',
          code: 'network_failed',
          attachmentCount: 0,
          attachmentBytes: 0,
        },
        {
          objectId: deletedId,
          purpose: 'diagnostics',
          state: 'deleted',
          attempts: 1,
          nextAttemptAt: null,
          reason: null,
          createdAt: '2026-11-12T08:00:00.000Z',
          expiresAt: '2026-11-19T08:00:00.000Z',
          trigger: 'automatic',
          code: 'unexpected_error',
          attachmentCount: 0,
          attachmentBytes: 0,
        },
      ],
    });
    useAppStore.setState({ observabilitySnapshot: currentSnapshot });
    const t = (key: string, vars?: Record<string, string | number>) =>
      translate('en-US', key, vars);

    render(
      <ClosureFluentProvider>
        <PrivacySettingsPage t={t} />
        <ConfirmDialog />
      </ClosureFluentProvider>,
    );

    const rows = screen.getAllByRole('listitem');
    const cancelledRow = rows[0]!;
    const expiredRow = rows[1]!;
    const untouchedRow = rows[2]!;
    const deletedRow = rows[3]!;

    expect(
      within(cancelledRow).getByRole('button', { name: 'Delete remote data' }),
    ).toBeInTheDocument();
    expect(
      within(expiredRow).getByRole('button', { name: 'Delete remote data' }),
    ).toBeInTheDocument();
    expect(
      within(untouchedRow).getByText(/Network unavailable; will retry automatically/i),
    ).toBeInTheDocument();
    expect(within(untouchedRow).queryByRole('button', { name: 'Delete remote data' })).toBeNull();
    expect(within(deletedRow).queryByRole('button', { name: 'Delete remote data' })).toBeNull();

    commandCalls = [];
    await user.click(within(cancelledRow).getByRole('button', { name: 'Delete remote data' }));
    const confirm1 = await screen.findByRole('alertdialog', {
      name: /Request deletion of this remote record/i,
    });
    await user.click(within(confirm1).getByRole('button', { name: 'Delete remote data' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(commandCalls).toEqual([{ type: 'delete', objectId: cancelledId }]);

    commandCalls = [];
    await user.click(await within(expiredRow).findByRole('button', { name: 'Delete remote data' }));
    const confirm2 = await screen.findByRole('alertdialog', {
      name: /Request deletion of this remote record/i,
    });
    await user.click(within(confirm2).getByRole('button', { name: 'Delete remote data' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(commandCalls).toEqual([{ type: 'delete', objectId: expiredId }]);
  });

  it('summarizes fault & log counts cleanly in DiagnosticReportDialog without repeated disclaimers', async () => {
    const user = userEvent.setup();
    currentSnapshot = makeSnapshot({
      preferences: { basicEnabled: true, diagnosticsEnabled: false, noticeSeenVersion: 1 },
      noticeRequired: false,
    });
    useAppStore.setState({ observabilitySnapshot: currentSnapshot, reportDialogOpen: true });

    const sampleEvents: SafeDiagnosticEvent[] = [
      {
        at: '2026-11-12T09:50:00.000Z',
        code: 'provider_failed',
        source: 'provider',
        severity: 'error',
        outcome: 'failed',
        failureKind: 'server',
        count: 2,
      },
      {
        at: '2026-11-12T09:55:00.000Z',
        code: 'renderer_error',
        source: 'renderer',
        severity: 'error',
        outcome: 'failed',
        count: 1,
      },
    ];
    const sampleLogs: SafeLogRecord[] = [
      {
        at: '2026-11-12T09:55:01.000Z',
        source: 'main',
        level: 'error',
        event: 'ChatGPT action failed',
        error: {
          type: 'Error',
          frames: [{ file: 'main/observability/service.ts', line: 120, column: 9 }],
        },
      },
      {
        at: '2026-11-12T09:55:02.000Z',
        source: 'renderer',
        level: 'warn',
        event: 'Unhandled renderer error',
      },
      {
        at: '2026-11-12T09:55:03.000Z',
        source: 'agent',
        level: 'error',
        event: 'Lance retrieval degraded',
      },
    ];

    const baseImpl = commandImpl;
    commandImpl = async (cmd) => {
      if (cmd.type === 'prepare-report') {
        commandCalls.push(cmd);
        return {
          ok: true,
          snapshot: currentSnapshot,
          draft: makeDraft(DRAFT_ID_1, [], cmd.userDescription, {
            events: sampleEvents,
            logs: sampleLogs,
          }),
        };
      }
      return baseImpl(cmd);
    };

    render(
      <ClosureFluentProvider>
        <DiagnosticReportDialog />
      </ClosureFluentProvider>,
    );

    const dialog = await screen.findByRole('dialog', { name: /Submit feedback/i });
    const descField = within(dialog).getByRole('textbox', { name: /Additional notes/i });

    await user.type(descField, 'Steps right before crash');
    // Exactly ONE concise privacy notice above the submit footer
    expect(
      within(dialog).getAllByText(/Selected content is used solely for troubleshooting/i),
    ).toHaveLength(1);

    await user.click(within(dialog).getByRole('button', { name: 'Prepare preview' }));
    expect(
      within(dialog).getByText('Includes 2 fault records · 3 log entries · notes included'),
    ).toBeInTheDocument();
  });

  it('allows manual child attachment retry on available+failed while blocking retry on received+expired', async () => {
    const user = userEvent.setup();
    const availFailedId = '12121212-1212-4212-8212-121212121212';
    const recvExpiredId = '34343434-3434-4434-8434-343434343434';

    currentSnapshot = makeSnapshot({
      preferences: { basicEnabled: true, diagnosticsEnabled: true, noticeSeenVersion: 1 },
      noticeRequired: false,
      uploads: [
        {
          objectId: availFailedId,
          purpose: 'diagnostics',
          state: 'available',
          attempts: 5,
          nextAttemptAt: null,
          reason: 'http-503',
          createdAt: '2026-11-12T09:00:00.000Z',
          expiresAt: '2026-11-19T09:00:00.000Z',
          trigger: 'manual',
          code: 'renderer_error',
          attachmentCount: 2,
          attachmentBytes: 2048,
          attachmentState: 'failed',
          receipt: 'rcpt-avail-ok',
        },
        {
          objectId: recvExpiredId,
          purpose: 'diagnostics',
          state: 'received',
          attempts: 3,
          nextAttemptAt: null,
          reason: 'retention-expired',
          createdAt: '2026-11-05T09:00:00.000Z',
          expiresAt: '2026-11-12T09:00:00.000Z',
          trigger: 'manual',
          code: 'provider_failed',
          attachmentCount: 1,
          attachmentBytes: 1024,
          attachmentState: 'expired',
          receipt: 'rcpt-recv-ok',
        },
      ],
    });
    useAppStore.setState({ observabilitySnapshot: currentSnapshot });
    const t = (key: string, vars?: Record<string, string | number>) =>
      translate('en-US', key, vars);

    render(
      <ClosureFluentProvider>
        <PrivacySettingsPage t={t} />
      </ClosureFluentProvider>,
    );

    const rows = screen.getAllByRole('listitem');
    const availFailedRow = rows[0]!;
    const recvExpiredRow = rows[1]!;

    // Row 1: parent report available + child attachments failed -> merged "Send failed" + Retry enabled!
    expect(within(availFailedRow).getByText('Send failed')).toBeInTheDocument();
    expect(within(availFailedRow).getByText(/Server temporarily busy/i)).toBeInTheDocument();
    const retryBtn = within(availFailedRow).getByRole('button', { name: 'Retry' });
    commandCalls = [];
    await user.click(retryBtn);
    expect(commandCalls).toEqual([{ type: 'retry', objectId: availFailedId }]);

    // Row 2: parent report received + child attachments expired -> merged "Delivered", NOT retryable, Delete remote data available
    expect(within(recvExpiredRow).getByText('Delivered')).toBeInTheDocument();
    expect(within(recvExpiredRow).queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(
      within(recvExpiredRow).getByRole('button', { name: 'Delete remote data' }),
    ).toBeInTheDocument();
  });

  it('suppresses false-positive renderer_error capture on ResizeObserver loop ErrorEvents while NotificationCenter is mounted', async () => {
    const writeLog = vi.fn(async () => {});
    (window.closureDesktop as Record<string, unknown>).observability.writeLog = writeLog;
    currentSnapshot = makeSnapshot({
      preferences: { basicEnabled: true, diagnosticsEnabled: false, noticeSeenVersion: 1 },
      noticeRequired: false,
    });
    useAppStore.setState({
      observabilitySnapshot: currentSnapshot,
      notificationPanelOpen: true,
    });

    const dispose = useAppStore.getState().initObservability();
    try {
      render(<NotificationCenter />);
      await waitFor(() => expect(useAppStore.getState().observabilityLoading).toBe(false));
      commandCalls = [];

      act(() => {
        window.dispatchEvent(
          new ErrorEvent('error', {
            message: 'ResizeObserver loop completed with undelivered notifications.',
          }),
        );
        window.dispatchEvent(
          new ErrorEvent('error', {
            message: 'ResizeObserver loop limit exceeded',
          }),
        );
      });
      expect(commandCalls).toEqual([]);
      expect(writeLog).not.toHaveBeenCalled();

      act(() => {
        window.dispatchEvent(
          new ErrorEvent('error', {
            message: 'Uncaught Error: layout tree invariant failed',
            filename: 'http://localhost:5173/src/app/App.tsx',
            lineno: 91,
            colno: 5,
            error: new Error('layout tree invariant failed'),
          }),
        );
      });
      expect(commandCalls).toEqual([
        {
          type: 'capture',
          code: 'renderer_error',
          source: 'renderer',
          severity: 'error',
          outcome: 'unknown',
        },
      ]);
      expect(writeLog).toHaveBeenCalledTimes(1);
    } finally {
      dispose();
    }
  });

  it('clears mixed notifications, read/unread incidents, and feed uploads cleanly across tabs while keeping PrivacySettingsPage history intact', async () => {
    const user = userEvent.setup();
    const readIncidentId = 'aaaaaaaa-9999-4999-8999-aaaaaaaaaaaa';
    const unreadIncidentId = 'bbbbbbbb-9999-4999-8999-bbbbbbbbbbbb';

    const mixedUploads = Array.from({ length: 12 }, (_, idx) => ({
      objectId: `00000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
      purpose: (idx === 0 ? 'basic' : 'diagnostics') as 'basic' | 'diagnostics',
      state: (idx % 3 === 0 ? 'queued' : idx % 3 === 1 ? 'available' : 'cancelled') as
        | 'queued'
        | 'available'
        | 'cancelled',
      attempts: idx % 3 === 0 ? 0 : 1,
      nextAttemptAt: null,
      reason: idx % 3 === 0 ? 'unconfigured' : null,
      createdAt: '2026-11-12T09:10:00.000Z',
      expiresAt: '2026-11-19T09:10:00.000Z',
      trigger: 'manual' as const,
      code: 'provider_failed' as const,
      attachmentCount: 0,
      attachmentBytes: 0,
      ...(idx % 3 === 1 ? { receipt: `rcpt-${idx}` } : {}),
    }));

    currentSnapshot = makeSnapshot({
      preferences: { basicEnabled: true, diagnosticsEnabled: false, noticeSeenVersion: 1 },
      noticeRequired: false,
      incidents: [
        {
          incidentId: unreadIncidentId,
          firstAt: '2026-11-12T09:00:00.000Z',
          at: '2026-11-12T09:05:00.000Z',
          code: 'provider_failed',
          source: 'provider',
          severity: 'error',
          outcome: 'failed',
          failureKind: 'server',
          count: 2,
          read: false,
        },
        {
          incidentId: readIncidentId,
          firstAt: '2026-11-12T08:00:00.000Z',
          at: '2026-11-12T08:05:00.000Z',
          code: 'network_failed',
          source: 'provider',
          severity: 'warning',
          outcome: 'failed',
          failureKind: 'network',
          count: 1,
          read: true,
        },
      ],
      uploads: mixedUploads,
    });

    useAppStore.setState({
      observabilitySnapshot: currentSnapshot,
      notifications: [
        {
          id: 'n-session-1',
          key: 'quarantine:test',
          title: 'Project file could not be parsed',
          body: 'Backed up locally',
          icon: 'warning',
          timestamp: Date.now(),
          read: true,
        },
      ],
      unreadCount: 0,
      notificationPanelOpen: true,
    });

    const t = (key: string, vars?: Record<string, string | number>) =>
      translate('en-US', key, vars);
    render(
      <ClosureFluentProvider>
        <NotificationCenter />
        <PrivacySettingsPage t={t} />
      </ClosureFluentProvider>,
    );

    const dropdown = screen.getByRole('dialog', { name: 'Notifications' });
    // Silent basic telemetry (idx=0) is excluded from bell -> 1 notification + 2 incidents + 11 diagnostics uploads = 14
    expect(dropdown.querySelector('.closure-panel__count')).toHaveTextContent('14');
    // Opening bell with unread incidents automatically triggers mark-read
    await waitFor(() => expect(commandCalls.some((c) => c.type === 'mark-read')).toBe(true));

    // 1) Switch to Incidents tab: Clear all clears BOTH unread and already-read incidents ONLY
    await user.click(within(dropdown).getByRole('tab', { name: /Incidents \(2\)/ }));
    commandCalls = [];
    await user.click(within(dropdown).getByRole('button', { name: 'Clear all' }));
    expect(commandCalls).toEqual([{ type: 'clear-notifications', scope: 'incidents' }]);
    await waitFor(() =>
      expect(within(dropdown).getByText('No recorded runtime incidents')).toBeInTheDocument(),
    );
    // Clear button hides on the now-empty Incidents (0) sub-tab while session notifications & uploads remain
    expect(within(dropdown).queryByRole('button', { name: 'Clear all' })).toBeNull();
    expect(useAppStore.getState().notifications).toHaveLength(1);
    expect(dropdown.querySelector('.closure-panel__count')).toHaveTextContent('12');

    // 2) Add an already-read incident back (unreadIncidents === 0!) and switch to All tab:
    // Clear all MUST still appear and clear notifications + read incidents + ALL 12 feed uploads at once
    currentSnapshot = {
      ...currentSnapshot,
      incidents: [
        {
          incidentId: readIncidentId,
          firstAt: '2026-11-12T08:00:00.000Z',
          at: '2026-11-12T08:05:00.000Z',
          code: 'renderer_error',
          source: 'renderer',
          severity: 'error',
          outcome: 'failed',
          count: 1,
          read: true,
        },
      ],
    };
    act(() => useAppStore.setState({ observabilitySnapshot: currentSnapshot }));
    await user.click(within(dropdown).getByRole('tab', { name: 'All' }));

    const clearAllOnAllTab = within(dropdown).getByRole('button', { name: 'Clear all' });
    commandCalls = [];
    await user.click(clearAllOnAllTab);
    expect(commandCalls).toEqual([{ type: 'clear-notifications', scope: 'all' }]);

    await waitFor(() => expect(within(dropdown).getByText('No notifications')).toBeInTheDocument());
    expect(useAppStore.getState().notifications).toEqual([]);
    expect(within(dropdown).queryByRole('tablist')).toBeNull();
    expect(within(dropdown).queryByRole('button', { name: 'Clear all' })).toBeNull();
    expect(dropdown.querySelector('.closure-panel__count')).toBeNull();
    // Never issued cancel / delete / delete-all!
    expect(
      commandCalls.some(
        (c) => c.type === 'cancel' || c.type === 'delete' || c.type === 'delete-all',
      ),
    ).toBe(false);

    // PrivacySettingsPage STILL retains all 12 upload records for history & remote management!
    const settingsUploadList = document.querySelector('.observability-upload-list')!;
    expect(within(settingsUploadList as HTMLElement).getAllByRole('listitem')).toHaveLength(12);
  });

  it('zeros unread badge on Clear all, keeps dropdown open across ConfirmDialog cancel, and closes on Escape returning focus to bell', async () => {
    const user = userEvent.setup();
    currentSnapshot = makeSnapshot({
      preferences: { basicEnabled: true, diagnosticsEnabled: false, noticeSeenVersion: 1 },
      noticeRequired: false,
      incidents: [
        {
          incidentId: INCIDENT_ID,
          firstAt: '2026-11-12T09:00:00.000Z',
          at: '2026-11-12T09:05:00.000Z',
          code: 'provider_failed',
          source: 'provider',
          severity: 'error',
          outcome: 'failed',
          count: 1,
          read: false,
        },
      ],
      uploads: [
        {
          objectId: UPLOAD_ID_1,
          purpose: 'diagnostics',
          state: 'available',
          attempts: 1,
          nextAttemptAt: null,
          reason: null,
          createdAt: '2026-11-12T09:10:00.000Z',
          expiresAt: '2026-11-19T09:10:00.000Z',
          trigger: 'manual',
          code: 'provider_failed',
          attachmentCount: 0,
          attachmentBytes: 0,
          receipt: 'rcpt-1',
        },
      ],
    });
    useAppStore.setState({
      observabilitySnapshot: currentSnapshot,
      notifications: [
        { id: 'n-unread', title: 'Live unread session alert', timestamp: Date.now(), read: false },
      ],
      unreadCount: 1,
      notificationPanelOpen: true,
    });

    render(
      <ClosureFluentProvider>
        <NotificationCenter />
        <ConfirmDialog />
      </ClosureFluentProvider>,
    );

    const bell = document.querySelector<HTMLButtonElement>('.notification-bell')!;
    // Opening bell triggers mark-read for unread incidents; remaining unread session notification keeps badge at 1 until Clear all
    await waitFor(() => expect(commandCalls.some((c) => c.type === 'mark-read')).toBe(true));
    await waitFor(() => expect(bell.querySelector('.notification-badge')).toHaveTextContent('1'));

    // Cancelling inline remote deletion in ConfirmDialog must NOT prematurely close NotificationCenter
    const dropdown = screen.getByRole('dialog', { name: 'Notifications' });
    await user.click(within(dropdown).getByRole('button', { name: 'Delete remote data' }));
    const confirmDialog = await screen.findByRole('alertdialog', {
      name: /Request deletion of this remote record/i,
    });
    await user.click(within(confirmDialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(useAppStore.getState().notificationPanelOpen).toBe(true);

    // Clear all zeros both unreadCount and unreadIncidents -> bell badge disappears
    await user.click(within(dropdown).getByRole('button', { name: 'Clear all' }));
    await waitFor(() => expect(bell.querySelector('.notification-badge')).toBeNull());
    expect(useAppStore.getState().unreadCount).toBe(0);

    // Pressing Escape while focused inside NotificationCenter closes it and restores focus to bell
    const privacyBtn = within(dropdown).getByRole('button', { name: /Privacy & Diagnostics/i });
    act(() => privacyBtn.focus());
    await user.keyboard('{Escape}');
    expect(useAppStore.getState().notificationPanelOpen).toBe(false);
    expect(bell).toHaveFocus();
  });

  it('excludes silent basic telemetry from bell, hides unknown failureKind, auto-marks read on open, and supports single-incident dismiss', async () => {
    const user = userEvent.setup();
    const incidentA = 'aaaaaaaa-1111-4111-8111-111111111111';
    const incidentB = 'bbbbbbbb-2222-4222-8222-222222222222';
    currentSnapshot = makeSnapshot({
      preferences: { basicEnabled: true, diagnosticsEnabled: false, noticeSeenVersion: 1 },
      noticeRequired: false,
      incidents: [
        {
          incidentId: incidentA,
          firstAt: '2026-11-12T09:00:00.000Z',
          at: '2026-11-12T09:05:00.000Z',
          code: 'provider_failed',
          source: 'provider',
          severity: 'error',
          outcome: 'failed',
          failureKind: 'unknown',
          count: 1,
          read: false,
        },
        {
          incidentId: incidentB,
          firstAt: '2026-11-12T09:06:00.000Z',
          at: '2026-11-12T09:07:00.000Z',
          code: 'network_failed',
          source: 'provider',
          severity: 'warning',
          outcome: 'failed',
          failureKind: 'network',
          count: 1,
          read: true,
        },
      ],
      uploads: [
        {
          objectId: UPLOAD_ID_1,
          purpose: 'basic',
          state: 'available',
          attempts: 1,
          nextAttemptAt: null,
          reason: null,
          createdAt: '2026-11-12T09:10:00.000Z',
          expiresAt: '2026-11-19T09:10:00.000Z',
          trigger: 'automatic',
          attachmentCount: 0,
          attachmentBytes: 0,
        },
      ],
    });
    useAppStore.setState({
      observabilitySnapshot: currentSnapshot,
      notifications: [],
      unreadCount: 0,
      notificationPanelOpen: true,
    });

    render(
      <ClosureFluentProvider>
        <NotificationCenter />
      </ClosureFluentProvider>,
    );

    const dropdown = screen.getByRole('dialog', { name: 'Notifications' });
    // Silent basic telemetry is omitted from bell count, list, and Transfers tab
    expect(dropdown.querySelector('.closure-panel__count')).toHaveTextContent('2');
    expect(within(dropdown).queryByRole('tab', { name: /Transfers/i })).toBeNull();
    expect(dropdown.textContent ?? '').not.toContain('Usage stats');
    // failureKind === 'unknown' omits Category: Unclassified
    expect(dropdown.textContent ?? '').not.toContain('Unclassified');
    expect(dropdown.textContent ?? '').not.toContain('待归类');
    // Opening bell triggers mark-read automatically
    await waitFor(() => expect(commandCalls.some((c) => c.type === 'mark-read')).toBe(true));

    // Per-item Dismiss removes only incidentA via clear-notifications(incidentId)
    commandCalls = [];
    const dismissButtons = within(dropdown).getAllByTestId('notification-dismiss-incident-btn');
    expect(dismissButtons).toHaveLength(2);
    await user.click(dismissButtons[0]);
    expect(commandCalls).toEqual([
      { type: 'clear-notifications', scope: 'incidents', incidentId: incidentA },
    ]);
    await waitFor(() =>
      expect(within(dropdown).getAllByTestId('notification-dismiss-incident-btn')).toHaveLength(1),
    );
  });
});
