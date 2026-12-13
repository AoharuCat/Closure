import type { ToolDefinition } from '../types';
import { isRemoteProxyTool } from './remote';

class ToolRegistry {
  private tools = new Map<string, ToolDefinition>();
  /**
   * Retired legacy read tools retained strictly for programmatic internal delegation
   * (e.g. chain nodes / unified retrieval facades). NEVER returned by `all()`, `ids()`,
   * or `getPublic()`, and NEVER exposed to any LLM tool face.
   */
  private internalDelegates = new Map<string, ToolDefinition>();

  register(tool: ToolDefinition): void {
    this.internalDelegates.delete(tool.id);
    this.tools.set(tool.id, tool);
  }

  /**
   * Register an internal-only retired legacy read delegate.
   * Visible to programmatic `registry.get(id)` / `registry.getInternalDelegate(id)` callers
   * so existing chain nodes keep functioning, while completely absent from `registry.all()`,
   * `registry.ids()`, and every LLM-exposed tool surface.
   */
  registerInternalDelegate(tool: ToolDefinition): void {
    this.tools.delete(tool.id);
    this.internalDelegates.set(tool.id, tool);
  }

  get(id: string): ToolDefinition | undefined {
    return this.tools.get(id) ?? this.internalDelegates.get(id);
  }

  /** Lookup strictly among public LLM-callable tools (excludes all 38 retired legacy read tools). */
  getPublic(id: string): ToolDefinition | undefined {
    return this.tools.get(id);
  }

  /** Lookup strictly among retired internal-only delegates. */
  getInternalDelegate(id: string): ToolDefinition | undefined {
    return this.internalDelegates.get(id);
  }

  isRetiredLegacyReadTool(id: string): boolean {
    return this.internalDelegates.has(id);
  }

  /**
   * 本地工具取件（09-20 F17 桥车道工具对等 design §1.1）：proxy 件（remoteToolProxy 注册
   * ——执行经 setExecuteToolFn 注入缝转发 shell）返回 undefined；defineTool 直建件
   * （write_chapter / dispatch_* / spawn_agent 族——进程内 ToolContext 执行）原样返回。
   * 桥车道执行缝（shell agyBridge executeBridgeToolCall）的分派判据——单源判定，不维护
   * 第二份本地工具 id 清单（防漂移；枚举基准留档 research/g6 §1.1）。
   */
  getLocalToolDefinition(id: string): ToolDefinition | undefined {
    const tool = this.tools.get(id) ?? this.internalDelegates.get(id);
    if (tool === undefined || isRemoteProxyTool(tool)) return undefined;
    return tool;
  }

  /** All public LLM-callable tools (excludes all 38 retired legacy read delegates). */
  all(): ToolDefinition[] {
    return [...this.tools.values()];
  }

  /** All public LLM-callable tool IDs (excludes all 38 retired legacy read delegates). */
  ids(): string[] {
    return [...this.tools.keys()];
  }

  /** IDs of all retired legacy read delegates registered for internal programmatic delegation only. */
  retiredDelegateIds(): string[] {
    return [...this.internalDelegates.keys()];
  }

  /** Diagnostic/internal view combining public tools and retired internal delegates. */
  allIncludingInternalDelegates(): ToolDefinition[] {
    return [...this.tools.values(), ...this.internalDelegates.values()];
  }

  /**
   * Test-only reset for this module singleton (mirror of the UI layer's
   * `__clearProjectResets` helper). Wiring tests call it in beforeEach so the
   * chain e2e "registry empty → draft-writer legacy direct-write" path and the
   * "registerBuiltinTools → two-phase" path are each assembled from an explicit
   * registry state instead of depending on describe execution order.
   */
  __clearForTest(): void {
    this.tools.clear();
    this.internalDelegates.clear();
  }
}

export const registry = new ToolRegistry();

/** 模块级取件面（agent 包根再导出——design §1.1；单源走 registry 实例方法）。 */
export function getLocalToolDefinition(id: string): ToolDefinition | undefined {
  return registry.getLocalToolDefinition(id);
}
