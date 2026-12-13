# Original-license 静态 fixture provenance

| 文件 | sha256 | 来源 | 核验 |
|---|---|---|---|
| `mcp-client-core-2.2.0-LICENSE.txt` | `0382b0057770ca05e9c350a50aa3b1c1fea84da0bc81d723bf00b9aa841be58a` | `LICENSES/mcp-client-core-2.2.0-LICENSE.txt`（2026-10-03 MR-0 许可基线归档原件，同步登记于 `LICENSES/native-runtime.MANIFEST.json`） | 逐字节一致，本地重算 sha256 等于 `build/beforePackOriginalLicenses.mjs` 钉死值 |

MCP 项目许可过渡公开声明（MIT → Apache-2.0），属公开静态许可证文本、无凭据或个人数据。
本静态副本供 `apps/desktop/client/shell/test/packagedResourceInclusion.test.ts` 在任意独立克隆环境下稳定执行打包资源完整性与防篡改校验，不再依赖仓外历史归档目录；`CLOSURE_ORIGINAL_MCP_LICENSE` 环境变量覆盖仍保留作外部基线重放入口。负向防篡改断言（refuses changed original bytes / duplicate catalog entry / conflicting destination / changed MCP original）语义保持不变——钩子的 sha256 校验面对的仍是同一条真实原始字节。
