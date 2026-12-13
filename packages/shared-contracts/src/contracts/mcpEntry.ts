// ── MR-3 MCP entry IPC 契约（M2 提案接缝 D：renderer 只经 preload 拿 DTO）──
//
// 本文件只定义 renderer↔main 的 JSON DTO 形状；执行真相在 shell 侧
// （dialogueHost mcp lane → MR-2 冻结模块 McpProjectService → Durable
// authority/gateway）。renderer 的 approve 载荷是「请求宿主签发决定」的输入，
// 不是权限本身——决定由宿主按当前 actor/project/session/manifest/canonical
// params 签发（spec shell/mcp-binding.md §3）。

/** 配置面 server 投影（host.mcp.listServers 委托；未连接 server 也列出）。 */
export type McpEntryServerView = {
  serverId: string;
  configRevision: string;
  connected: boolean;
};

/** catalog 工具条目投影——显式选择的输入（native turn input.tools 按名准入）。 */
export type McpEntryToolView = {
  /** 宿主稳定 id：`mcp:<serverId>:<providerSafeName>`。 */
  hostId: string;
  /** native registry/模型 wire 上的工具名（显式选择用这个名字）。 */
  providerSafeName: string;
  description?: string;
};

/** connect 结果投影（extension 对象不出 host；只回名字与登记事实）。 */
export type McpEntryConnectResult = {
  serverId: string;
  connected: boolean;
  extensionName: string;
  entries: McpEntryToolView[];
  diff: { added: number; updated: number; removed: number };
};

/**
 * 宿主签发的 MCP 工具确认决定。decisionId/payloadHash 由宿主（main）经
 * recordMcpApproval 锚定签发时 authority/manifest 基线产出；renderer 只回显，
 * 不自铸。签发后 canonical args/manifest 漂移 = 旧决定失效（typed 拒绝）。
 */
export type McpEntryApprovalResult = {
  decisionId: string;
  payloadHash: string;
};

/** OAuth redirect 推送事件载荷（server 发起 OAuth 流时宿主转发；url 非 secret）。 */
export type McpEntryOAuthRedirectEvent = {
  serverId: string;
  url: string;
};
