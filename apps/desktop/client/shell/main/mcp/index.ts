// ── MR-2 M2_BINDING：shell/main/mcp 公共出口（模块唯一公共面）──
//
// 边界纪律：
// - 只出口本目录自有的类型/函数/DTO；**不 re-export SDK（@modelcontextprotocol/
//   client）的任何 runtime 对象**（zod4 线隔离——宿主 zod3 与 SDK 嵌套 zod4
//   之间只传 JSON Schema/DTO）。
// - Durable 接缝类型（PiGatewayServices/ClosurePiAuthority）由调用方从
//   runtime/piDurable 取得后注入；本模块不 import runtime 实现细节到出口面
//   （service/durableBinding 内部消费是实现依赖）。
// - MR-3 唯一集成 owner 消费本出口装配 IPC/registry；其他包不经此出口直接
//   import mcp 子模块。
export * from './config';
export * from './owner';
export * from './catalog';
export * from './rawEnvelope';
export * from './scopedFetch';
export * from './oauthProvider';
export * from './oauthStore';
export * from './callWrapper';
export * from './procTree';
export * from './resources';
export * from './durableBinding';
export * from './service';
