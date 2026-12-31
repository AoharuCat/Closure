import { useCallback, useEffect, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { WORKSPACE_DIRECTORY_NAME, type ExternalMcpConfigSource } from '@closure/shared-contracts';
import { Badge, Button, Checkbox, FluentIcon, Spinner } from '../fluent';
import { AlertBanner, FieldError, InlineNotice } from '../feedback';
import { useAppStore } from '../../store/appStore';
import { useToastStore } from '../../store/toastStore';
import { isSandboxShowcaseMeta } from '../../../features/tour/sandboxGuard';
import './external-mcp-discovery.css';
import { callDesktop, getDesktopNamespace, hasDesktopMethod } from '../../api/callDesktop';

export interface ExternalMcpServerView {
  name: string;
  transport: 'stdio' | 'sse' | 'streamable-http' | 'unknown';
  command?: string;
  args?: readonly string[];
  url?: string;
  envKeys?: readonly string[];
}

export interface ExternalMcpImportPayload {
  sourceId: string;
  sourceLabel: string;
  servers: ExternalMcpServerView[];
  mcpJsonText: string;
  targetConfigPath: string;
}

type Props = {
  t: (key: string, vars?: Record<string, string | number>) => string;
  /** Optional host hook to apply imported MCP servers into Closure's MCP config flow. */
  onImportServers?: (payload: ExternalMcpImportPayload) => Promise<void> | void;
};

type RawServerCandidate = NonNullable<ExternalMcpConfigSource['servers']>[number] & {
  args?: readonly string[];
  envKeys?: readonly string[];
  env?: Record<string, unknown>;
};

const SENSITIVE_ARG_FLAG_RE = /^(--?(?:api[-_]?key|token|secret|password|auth|bearer)=).+$/i;
const SENSITIVE_QUERY_PARAM_RE = /(?:key|token|secret|password|auth|signature|sig)/i;

/** Redact credential-looking CLI arguments while keeping command identity legible. */
export function redactCommandArgs(args?: readonly string[]): string[] {
  if (!Array.isArray(args)) return [];
  const out: string[] = [];
  let redactNext = false;
  for (const raw of args) {
    if (typeof raw !== 'string') continue;
    if (redactNext) {
      out.push('[REDACTED]');
      redactNext = false;
      continue;
    }
    if (/^--?(?:api[-_]?key|token|secret|password|auth)$/i.test(raw)) {
      out.push(raw);
      redactNext = true;
      continue;
    }
    if (SENSITIVE_ARG_FLAG_RE.test(raw)) {
      out.push(raw.replace(SENSITIVE_ARG_FLAG_RE, '$1[REDACTED]'));
      continue;
    }
    out.push(raw);
  }
  return out;
}

/** Strip embedded URL userinfo and sensitive query values before display or export. */
export function redactMcpEndpointUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    parsed.username = '';
    parsed.password = '';
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (SENSITIVE_QUERY_PARAM_RE.test(key)) {
        parsed.searchParams.set(key, 'REDACTED');
      }
    }
    return parsed.toString();
  } catch {
    return trimmed;
  }
}

/** Extract sanitized server descriptors; never exposes any raw env values. */
export function normalizeDiscoveredServers(
  source: ExternalMcpConfigSource,
): ExternalMcpServerView[] {
  if (Array.isArray(source.servers) && source.servers.length > 0) {
    return source.servers.map((raw) => {
      const candidate = raw as RawServerCandidate;
      const envKeys = Array.isArray(candidate.envKeys)
        ? candidate.envKeys.filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
        : candidate.env && typeof candidate.env === 'object' && !Array.isArray(candidate.env)
          ? Object.keys(candidate.env).filter((k) => k.trim().length > 0)
          : [];
      const sanitizedArgs = redactCommandArgs(candidate.args);
      return {
        name: candidate.name,
        transport: candidate.transport,
        ...(typeof candidate.command === 'string' && candidate.command.trim()
          ? { command: candidate.command.trim() }
          : {}),
        ...(sanitizedArgs.length > 0 ? { args: sanitizedArgs } : {}),
        ...(typeof candidate.url === 'string' && candidate.url.trim()
          ? { url: redactMcpEndpointUrl(candidate.url) }
          : {}),
        ...(envKeys.length > 0 ? { envKeys } : {}),
      };
    });
  }
  return source.serverNames.map((name) => ({ name, transport: 'unknown' }));
}

function isImportableServer(server: ExternalMcpServerView): boolean {
  if (server.transport === 'stdio') return Boolean(server.command);
  if (server.transport === 'sse' || server.transport === 'streamable-http')
    return Boolean(server.url);
  return Boolean(server.command || server.url);
}

/** Build a schema-valid Closure `version: 2` `.closure/mcp.json` snippet with zero plaintext secrets. */
export function buildSanitizedProjectMcpJson(servers: readonly ExternalMcpServerView[]): string {
  const entries: Record<string, unknown> = {};
  for (const server of servers) {
    const serverId = server.name.trim();
    if (!serverId) continue;
    if ((server.transport === 'stdio' || (!server.url && server.command)) && server.command) {
      entries[serverId] = {
        transport: {
          type: 'stdio',
          command: server.command,
          args: server.args ? [...server.args] : [],
          env: {},
          protocolMode: 'legacy',
        },
      };
    } else if (server.url) {
      entries[serverId] = {
        transport: {
          type: 'http',
          url: server.url,
          headers: {},
          protocolMode: 'auto',
        },
        auth: { mode: 'none' },
      };
    }
  }
  return `${JSON.stringify({ version: 2, servers: entries }, null, 2)}\n`;
}

export function ExternalMcpDiscoverySection({ t, onImportServers }: Props) {
  const { currentProject } = useAppStore(useShallow((s) => ({ currentProject: s.currentProject })));
  const showToast = useToastStore((s) => s.showToast);

  const isSandbox = isSandboxShowcaseMeta(currentProject);
  const projectPath = currentProject?.path ?? null;
  const scopeKey = isSandbox ? 'sandbox' : (projectPath ?? '');
  const canImport = !isSandbox && (Boolean(onImportServers) || Boolean(projectPath));
  const targetConfigPath = projectPath
    ? `${projectPath.replace(/[\\/]+$/, '')}/${WORKSPACE_DIRECTORY_NAME}/mcp.json`
    : `${WORKSPACE_DIRECTORY_NAME}/mcp.json`;

  const mountedRef = useRef(true);
  const scopeKeyRef = useRef(scopeKey);
  const scanSeqRef = useRef(0);
  const importSeqRef = useRef(0);
  scopeKeyRef.current = scopeKey;

  const [scanning, setScanning] = useState(false);
  const [scannedOnce, setScannedOnce] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [sources, setSources] = useState<ExternalMcpConfigSource[]>([]);
  const [configuredIds, setConfiguredIds] = useState<Set<string>>(() => new Set());
  const [selectedBySource, setSelectedBySource] = useState<Record<string, Set<string>>>({});
  const [importingSourceId, setImportingSourceId] = useState<string | null>(null);
  const [importNotice, setImportNotice] = useState<{
    intent: 'success' | 'info' | 'error';
    message: string;
  } | null>(null);
  const [generatedSnippet, setGeneratedSnippet] = useState<{
    targetPath: string;
    jsonText: string;
  } | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      scanSeqRef.current += 1;
      importSeqRef.current += 1;
    };
  }, []);

  useEffect(() => {
    scopeKeyRef.current = scopeKey;
    scanSeqRef.current += 1;
    importSeqRef.current += 1;
    setConfiguredIds(new Set());
    setSelectedBySource({});
    setImportNotice(null);
    setGeneratedSnippet(null);
    setScanning(false);
    setImportingSourceId(null);
  }, [scopeKey]);

  const handleScan = useCallback(async () => {
    const seq = ++scanSeqRef.current;
    const capturedScope = scopeKey;
    const isCurrentScan = () =>
      mountedRef.current && scanSeqRef.current === seq && scopeKeyRef.current === capturedScope;

    const discover = getDesktopNamespace('mcp')?.discoverExternalConfigs;
    if (typeof discover !== 'function') {
      if (!isCurrentScan()) return;
      setUnavailable(true);
      setScannedOnce(true);
      setSources([]);
      setConfiguredIds(new Set());
      setSelectedBySource({});
      return;
    }
    setUnavailable(false);
    setScanError(null);
    setImportNotice(null);
    setGeneratedSnippet(null);
    setScanning(true);
    try {
      const [found, existing] = await Promise.all([
        discover(),
        projectPath && !isSandbox && hasDesktopMethod('mcp', 'listServers')
          ? callDesktop('mcp', 'listServers', projectPath).catch(() => [])
          : Promise.resolve([]),
      ]);
      if (!isCurrentScan()) return;
      const safeSources = Array.isArray(found) ? found : [];
      setSources(safeSources);
      setConfiguredIds(new Set(existing.map((entry) => entry.serverId)));
      setSelectedBySource({});
      setScannedOnce(true);
    } catch {
      if (!isCurrentScan()) return;
      setScanError(t('agent.externalMcp.scanFailed'));
      setScannedOnce(true);
    } finally {
      if (isCurrentScan()) {
        setScanning(false);
      }
    }
  }, [isSandbox, projectPath, scopeKey, t]);

  const toggleServerSelection = (sourceId: string, serverName: string, checked: boolean) => {
    setSelectedBySource((prev) => {
      const nextSet = new Set(prev[sourceId] ?? []);
      if (checked) nextSet.add(serverName);
      else nextSet.delete(serverName);
      return { ...prev, [sourceId]: nextSet };
    });
  };

  const handleImport = async (
    source: ExternalMcpConfigSource,
    serversToImport: ExternalMcpServerView[],
  ) => {
    if (!canImport || serversToImport.length === 0) return;
    const seq = ++importSeqRef.current;
    const capturedScope = scopeKey;
    const isCurrentImport = () =>
      mountedRef.current && importSeqRef.current === seq && scopeKeyRef.current === capturedScope;

    const mcpJsonText = buildSanitizedProjectMcpJson(serversToImport);
    const payload: ExternalMcpImportPayload = {
      sourceId: source.sourceId,
      sourceLabel: source.label,
      servers: serversToImport,
      mcpJsonText,
      targetConfigPath,
    };
    setImportingSourceId(source.sourceId);
    setImportNotice(null);
    try {
      if (onImportServers) {
        await onImportServers(payload);
        if (!isCurrentImport()) return;
        setImportNotice({
          intent: 'success',
          message: t('agent.externalMcp.importSuccess', { count: serversToImport.length }),
        });
        showToast(
          t('agent.externalMcp.importSuccess', { count: serversToImport.length }),
          'success',
        );
      } else {
        try {
          await navigator.clipboard?.writeText?.(mcpJsonText);
        } catch {
          // Clipboard access is best-effort; the inline snippet remains visible for manual copy.
        }
        if (!isCurrentImport()) return;
        setGeneratedSnippet({ targetPath: targetConfigPath, jsonText: mcpJsonText });
        const message = t('agent.externalMcp.importCopiedGuidance', {
          count: serversToImport.length,
          path: targetConfigPath,
        });
        setImportNotice({ intent: 'info', message });
        showToast(message, 'info');
      }
    } catch {
      if (!isCurrentImport()) return;
      setImportNotice({ intent: 'error', message: t('agent.externalMcp.importFailed') });
    } finally {
      if (isCurrentImport()) {
        setImportingSourceId(null);
      }
    }
  };

  const handleCopySnippet = async () => {
    if (!generatedSnippet) return;
    const capturedScope = scopeKey;
    try {
      await navigator.clipboard?.writeText?.(generatedSnippet.jsonText);
      if (!mountedRef.current || scopeKeyRef.current !== capturedScope) return;
      showToast(t('agent.externalMcp.snippetCopied'), 'success');
    } catch {
      if (!mountedRef.current || scopeKeyRef.current !== capturedScope) return;
      showToast(t('agent.externalMcp.copyFailed'), 'error');
    }
  };

  const hasAnyDiscoveredServer = sources.some((source) => source.exists && source.serverCount > 0);

  return (
    <div className="ext-mcp-discovery" data-testid="external-mcp-discovery">
      <div className="ext-mcp-discovery__header">
        <div className="ext-mcp-discovery__intro">
          <p className="ext-mcp-discovery__desc">{t('agent.externalMcp.description')}</p>
          <p className="ext-mcp-discovery__privacy">
            <FluentIcon name="shield" />
            <span>{t('agent.externalMcp.secretsRedactedHint')}</span>
          </p>
        </div>
        <Button
          type="button"
          appearance="secondary"
          size="small"
          icon={scanning ? <Spinner size="tiny" /> : <FluentIcon name="search" />}
          disabled={scanning}
          onClick={() => void handleScan()}
        >
          {scanning ? t('agent.externalMcp.scanning') : t('agent.externalMcp.scanAction')}
        </Button>
      </div>

      {isSandbox && (
        <AlertBanner intent="info" compact>
          {t('agent.externalMcp.sandboxReadonly')}
        </AlertBanner>
      )}

      {!isSandbox && !canImport && scannedOnce && hasAnyDiscoveredServer && (
        <AlertBanner intent="info" compact>
          {t('agent.externalMcp.openProjectToImport')}
        </AlertBanner>
      )}

      {unavailable && (
        <AlertBanner intent="info" compact>
          {t('agent.externalMcp.unavailable')}
        </AlertBanner>
      )}

      {scanError && (
        <AlertBanner intent="error" compact role="alert">
          {scanError}
        </AlertBanner>
      )}

      {importNotice && (
        <AlertBanner
          intent={importNotice.intent}
          compact
          role={importNotice.intent === 'error' ? 'alert' : 'status'}
        >
          {importNotice.message}
        </AlertBanner>
      )}

      {scannedOnce && !unavailable && !scanError && sources.length === 0 && (
        <InlineNotice intent="neutral" compact role="status">
          {t('agent.externalMcp.empty')}
        </InlineNotice>
      )}

      {sources.length > 0 && (
        <div className="ext-mcp-discovery__sources">
          {sources.map((source) => {
            const servers = normalizeDiscoveredServers(source);
            const selectedSet = selectedBySource[source.sourceId] ?? new Set<string>();
            const selectedServers = servers.filter(
              (server) => isImportableServer(server) && selectedSet.has(server.name),
            );
            const badgeColor = source.error
              ? 'warning'
              : !source.exists
                ? 'subtle'
                : source.serverCount > 0
                  ? 'success'
                  : 'informative';
            const badgeLabel = source.error
              ? t('agent.externalMcp.sourceError')
              : !source.exists
                ? t('agent.externalMcp.notFound')
                : t('agent.externalMcp.serverCount', { count: source.serverCount });

            return (
              <div
                key={source.sourceId}
                className="ext-mcp-source"
                data-mcp-source-id={source.sourceId}
              >
                <div className="ext-mcp-source__top">
                  <span className="ext-mcp-source__title">
                    <FluentIcon name="code" />
                    <span>{source.label}</span>
                  </span>
                  <Badge appearance="tint" color={badgeColor} size="small">
                    {badgeLabel}
                  </Badge>
                </div>

                <code className="ext-mcp-source__path">{source.configPath}</code>

                {source.error && (
                  <FieldError className="ext-mcp-source__error">{source.error}</FieldError>
                )}

                {source.exists && servers.length > 0 && (
                  <>
                    <ul className="ext-mcp-server-list">
                      {servers.map((server) => {
                        const importable = isImportableServer(server);
                        const checked = selectedSet.has(server.name);
                        const alreadyInProject = configuredIds.has(server.name);
                        const commandSummary = server.command
                          ? [server.command, ...(server.args ?? [])].join(' ')
                          : (server.url ?? '');

                        return (
                          <li
                            key={`${source.sourceId}:${server.name}`}
                            className="ext-mcp-server-item"
                            data-mcp-server-name={server.name}
                          >
                            <div className="ext-mcp-server-item__main">
                              {canImport && (
                                <Checkbox
                                  checked={checked}
                                  disabled={!importable}
                                  aria-label={t('agent.externalMcp.selectServer', {
                                    name: server.name,
                                  })}
                                  onChange={(_, data) =>
                                    toggleServerSelection(
                                      source.sourceId,
                                      server.name,
                                      data.checked === true,
                                    )
                                  }
                                />
                              )}
                              <div className="ext-mcp-server-item__body">
                                <div className="ext-mcp-server-item__name-row">
                                  <span className="ext-mcp-server-item__name">{server.name}</span>
                                  <Badge appearance="outline" size="small">
                                    {server.transport}
                                  </Badge>
                                  {alreadyInProject && (
                                    <Badge appearance="tint" color="informative" size="small">
                                      {t('agent.externalMcp.alreadyConfigured')}
                                    </Badge>
                                  )}
                                </div>
                                {commandSummary && (
                                  <code className="ext-mcp-server-item__cmd">{commandSummary}</code>
                                )}
                                {server.envKeys && server.envKeys.length > 0 && (
                                  <div className="ext-mcp-server-item__env">
                                    <span>{t('agent.externalMcp.envKeysLabel')}</span>
                                    {server.envKeys.map((envKey) => (
                                      <code key={envKey} className="ext-mcp-server-item__env-key">
                                        {envKey}
                                      </code>
                                    ))}
                                  </div>
                                )}
                              </div>
                            </div>
                            {canImport && importable && (
                              <Button
                                type="button"
                                appearance="subtle"
                                size="small"
                                icon={<FluentIcon name="download" />}
                                disabled={importingSourceId !== null}
                                onClick={() => void handleImport(source, [server])}
                              >
                                {t('agent.externalMcp.importOne')}
                              </Button>
                            )}
                          </li>
                        );
                      })}
                    </ul>

                    {canImport && selectedServers.length > 0 && (
                      <div className="ext-mcp-source__actions">
                        <Button
                          type="button"
                          appearance="primary"
                          size="small"
                          icon={<FluentIcon name="download" />}
                          disabled={importingSourceId !== null}
                          onClick={() => void handleImport(source, selectedServers)}
                        >
                          {t('agent.externalMcp.importSelected', { count: selectedServers.length })}
                        </Button>
                      </div>
                    )}
                  </>
                )}
              </div>
            );
          })}
        </div>
      )}

      {generatedSnippet && (
        <div className="ext-mcp-import-preview" data-testid="ext-mcp-import-preview">
          <div className="ext-mcp-import-preview__header">
            <code className="ext-mcp-source__path">{generatedSnippet.targetPath}</code>
            <Button
              type="button"
              appearance="secondary"
              size="small"
              icon={<FluentIcon name="copy" />}
              onClick={() => void handleCopySnippet()}
            >
              {t('agent.externalMcp.copySnippet')}
            </Button>
          </div>
          <pre className="ext-mcp-import-preview__code">{generatedSnippet.jsonText}</pre>
        </div>
      )}
    </div>
  );
}
