/** Shared pure-type definitions for domain-level IPC manifests (zero runtime imports). */

export type IpcTransportKind = 'invoke' | 'send' | 'event' | 'event-unsubscribe' | 'local';

export type IpcRiskLevel = 'read' | 'write' | 'billing' | 'privileged';

export type IpcSandboxPolicy =
  'allow' | 'deny-showcase-write' | 'deny-showcase-billing' | 'allow-global-in-sandbox';

export type IpcAuditOrigin =
  | 'baseline-247'
  | 'audited-wave-a1-93'
  | 'audited-wave-c1-credits'
  | 'audited-wave-e-file-grant'
  | 'audited-wave-5'
  | 'audited-wave-w2b'
  | 'audited-wave-w3b'
  | 'audited-wave-05x';

export type IpcFunctionalDomain =
  | 'agent'
  | 'atlas'
  | 'auth-oauth'
  | 'chapter-chain'
  | 'character-graph'
  | 'cli-bridge'
  | 'config-preferences'
  | 'craft'
  | 'decon'
  | 'deep-inquiry'
  | 'fields-scene'
  | 'git'
  | 'image-studio'
  | 'lint'
  | 'local-ml'
  | 'materials'
  | 'mcp'
  | 'model-generation'
  | 'model-providers'
  | 'observability-logging'
  | 'project-files'
  | 'project-lifecycle'
  | 'project-meta'
  | 'promise'
  | 'research'
  | 'safe-delete'
  | 'showcase-sandbox'
  | 'source-lifecycle'
  | 'tasks-assets'
  | 'updater'
  | 'usage'
  | 'visual-studio'
  | 'window'
  | 'workbench'
  | 'world'
  | 'world-sim'
  | 'writing-rules';

export type IpcCustomBindingKind =
  | 'commitSceneGraphStructure'
  | 'runAuditRescue'
  | 'gitListBranches'
  | 'getLocale'
  | 'platform'
  | 'pathForFile';

export interface IpcRegistryEntry {
  readonly preloadPath: string;
  readonly topLevelKey: string;
  readonly channels: readonly string[];
  readonly transport: IpcTransportKind;
  readonly domain: IpcFunctionalDomain;
  readonly risk: IpcRiskLevel;
  readonly mainFrameOnly: true;
  readonly sandboxPolicy: IpcSandboxPolicy;
  readonly origin: IpcAuditOrigin;
  readonly deprecatedAliasOf?: string;
  readonly omitUndefinedSingleArg?: true;
  readonly deduplicateEvent?: true;
  readonly customBinding?: IpcCustomBindingKind;
}

export interface IpcChannelPolicy {
  readonly channel: string;
  readonly domain: IpcFunctionalDomain;
  readonly risk: IpcRiskLevel;
  readonly mainFrameOnly: true;
  readonly sandboxPolicy: IpcSandboxPolicy;
  readonly transport: Exclude<IpcTransportKind, 'local'>;
  readonly preloadPaths: readonly string[];
}

export interface IpcDomainManifest {
  readonly id: string;
  readonly domains: readonly IpcFunctionalDomain[];
  readonly entries: readonly IpcRegistryEntry[];
}
