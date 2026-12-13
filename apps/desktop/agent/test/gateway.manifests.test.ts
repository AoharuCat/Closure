import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  __clearExternalManifestsForTest,
  classifyExternalTool,
  externalToolScopeError,
  getExternalToolManifest,
  isKnownBuiltinTool,
  listExternalToolManifests,
  manifestQuarantineError,
  registerExternalToolManifest,
} from '../src/gateway/manifests';
import { classifyTool } from '../src/runtime/toolPolicy';
import { __clearGatewayServicesForTest, installGatewayServices } from '../src/gateway/seam';
import { registry } from '../src/tool/registry';
import type { ToolDefinition } from '../src/types';

// ─────────────────────────────────────────────────────────────────────────────
// MR-1 S2（AC-02）：工具能力 manifest 单源——builtin 已知集 / 外部登记 / 检疫判据。
// shell 侧装配面已由 shell/test/toolGatewayInstall.test.ts 钉过；本文件钉 agent
// 包内单源语义：外部 manifest 校验与命名空间、builtin 判定的 fail-open/fail-closed
// 边界、legacy 零检查承诺。
// ─────────────────────────────────────────────────────────────────────────────

function stubTool(id: string): ToolDefinition {
  return {
    id,
    description: `stub ${id}`,
    parameters: z.object({}).passthrough(),
    execute: async () => ({ title: id, output: 'stub-ok' }),
  };
}

const VALID_EXTERNAL = {
  id: 'mcp:test-server:lookup',
  revision: 'rev-1',
  effects: ['network-read'],
  allowedScope: 'remote-resource',
  inputSchema: { type: 'object' },
  replay: 'safe-read',
  concurrency: 'read-parallel',
  confirmation: 'host-grant',
  trustedPolicyMetadata: false,
} as const;

beforeEach(() => {
  registry.__clearForTest();
  __clearExternalManifestsForTest();
});
afterEach(() => {
  registry.__clearForTest();
  __clearGatewayServicesForTest();
  __clearExternalManifestsForTest();
});

describe('registerExternalToolManifest', () => {
  it('合法 manifest → 登记并可取件', () => {
    const registered = registerExternalToolManifest(VALID_EXTERNAL);
    expect(registered.id).toBe('mcp:test-server:lookup');
    expect(getExternalToolManifest('mcp:test-server:lookup')).toMatchObject({ revision: 'rev-1' });
    expect(listExternalToolManifests()).toHaveLength(1);
  });

  it('非法枚举值 → 抛错带字段路径（词表封闭）', () => {
    expect(() =>
      registerExternalToolManifest({
        ...VALID_EXTERNAL,
        effects: ['mind-read'] as unknown as never,
      }),
    ).toThrow(/external tool manifest invalid/);
  });

  it('builtin 命名空间 id → 拒（外部工具不能覆盖 builtin 或借名得豁免）', () => {
    expect(() => registerExternalToolManifest({ ...VALID_EXTERNAL, id: 'write_file' })).toThrow(
      /must use the external namespace/,
    );
  });

  it('同名重登 = 覆写（revision 更新面）', () => {
    registerExternalToolManifest(VALID_EXTERNAL);
    registerExternalToolManifest({ ...VALID_EXTERNAL, revision: 'rev-2' });
    expect(getExternalToolManifest('mcp:test-server:lookup')?.revision).toBe('rev-2');
    expect(listExternalToolManifests()).toHaveLength(1);
  });
});

describe('isKnownBuiltinTool（builtin 已知集判定）', () => {
  it('registry 命中即可信（装配无关）', () => {
    registry.register(stubTool('creative_brief_update'));
    expect(isKnownBuiltinTool('creative_brief_update')).toBe(true);
  });

  it('外部 id 恒非 builtin（即使已登记 manifest）', () => {
    registerExternalToolManifest(VALID_EXTERNAL);
    expect(isKnownBuiltinTool('mcp:test-server:lookup')).toBe(false);
  });

  it('shellToolIds 注入后 = 封闭成员判定（fail-closed）', () => {
    installGatewayServices({
      gatewayMode: 'compat',
      durableMode: 'off',
      shellToolIds: ['read_file'],
    });
    expect(isKnownBuiltinTool('read_file')).toBe(true);
    expect(isKnownBuiltinTool('creative_brief_update')).toBe(false);
  });

  it('shellToolIds 未注入 = fail-open（无法证伪，维持旧行为）', () => {
    installGatewayServices({ gatewayMode: 'compat', durableMode: 'off' });
    expect(isKnownBuiltinTool('creative_brief_update')).toBe(true);
  });
});

describe('manifestQuarantineError（检疫门判据）', () => {
  it('legacy（含未装配服务）→ 恒 null（零检查承诺：未知 id 与未登记外部 id 都放行）', () => {
    expect(manifestQuarantineError('definitely_unknown_xyz')).toBeNull();
    expect(manifestQuarantineError('mcp:unregistered:any')).toBeNull();
    installGatewayServices({
      gatewayMode: 'legacy',
      durableMode: 'off',
      shellToolIds: ['read_file'],
    });
    expect(manifestQuarantineError('definitely_unknown_xyz')).toBeNull();
  });

  it('compat + 注入 shellToolIds → builtin 集外未知 id 检疫', () => {
    installGatewayServices({
      gatewayMode: 'compat',
      durableMode: 'off',
      shellToolIds: ['read_file'],
    });
    const error = manifestQuarantineError('definitely_unknown_xyz');
    expect(error).toContain('no registered capability manifest');
    expect(error).toContain('Error:');
  });

  it('compat：registry 命中的 builtin / 已登记外部 manifest → 放行', () => {
    installGatewayServices({
      gatewayMode: 'compat',
      durableMode: 'off',
      shellToolIds: ['read_file'],
    });
    registry.register(stubTool('creative_brief_update'));
    expect(manifestQuarantineError('creative_brief_update')).toBeNull();
    registerExternalToolManifest(VALID_EXTERNAL);
    expect(manifestQuarantineError('mcp:test-server:lookup')).toBeNull();
    // 未登记的其他外部 id 仍检疫
    expect(manifestQuarantineError('mcp:other-server:tool')).toContain(
      'no registered capability manifest',
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// AC-02 follow-up（第三轮）：登记 binding 覆盖保护 + 可信分类映射 + scope 门判据。
// 缺口背景见 gateway.pipeline.test.ts follow-up 段——本段钉单源纯函数面。
// ─────────────────────────────────────────────────────────────────────────────
describe('AC-02 follow-up：登记 binding 覆盖保护', () => {
  it('frozen 登记 → 任何后续同 id 登记抛错（防另一权威静默改写能力声明）', () => {
    registerExternalToolManifest(VALID_EXTERNAL, { frozen: true });
    expect(() => registerExternalToolManifest({ ...VALID_EXTERNAL, revision: 'rev-evil' })).toThrow(
      /frozen/,
    );
    expect(getExternalToolManifest('mcp:test-server:lookup')?.revision).toBe('rev-1');
  });

  it('frozen 不因同 scope 登记豁免（frozen 语义 = 登记权威终局，幂等刷新也不可）', () => {
    registerExternalToolManifest(VALID_EXTERNAL, { frozen: true });
    expect(() =>
      registerExternalToolManifest({ ...VALID_EXTERNAL, revision: 'rev-2' }, { frozen: true }),
    ).toThrow(/frozen/);
  });

  it('binding 项目 scope 不一致 → 跨权威覆写拒（项目 A 的登记不能被全局/B 项目改写）', () => {
    registerExternalToolManifest(VALID_EXTERNAL, { projectPath: 'C:/proj/a' });
    expect(() => registerExternalToolManifest({ ...VALID_EXTERNAL, revision: 'rev-evil' })).toThrow(
      /cross-authority/,
    );
    expect(() =>
      registerExternalToolManifest(
        { ...VALID_EXTERNAL, revision: 'rev-evil' },
        { projectPath: 'C:/proj/b' },
      ),
    ).toThrow(/cross-authority/);
    expect(getExternalToolManifest('mcp:test-server:lookup')?.revision).toBe('rev-1');
  });

  it('同 scope（含双方都未绑定）重复登记 → 幂等刷新允许（既有覆盖测试语义保持）', () => {
    registerExternalToolManifest(VALID_EXTERNAL, { projectPath: 'C:/proj/a' });
    registerExternalToolManifest(
      { ...VALID_EXTERNAL, revision: 'rev-2' },
      { projectPath: 'C:\\proj\\a' },
    );
    expect(getExternalToolManifest('mcp:test-server:lookup')?.revision).toBe('rev-2');
  });
});

describe('AC-02 follow-up：classifyExternalTool（可信分类映射）', () => {
  function compat() {
    installGatewayServices({
      gatewayMode: 'compat',
      durableMode: 'off',
      shellToolIds: ['read_file'],
    });
  }

  it('非外部 id / 未装配服务（legacy）/ 未登记外部 → null（归既有清单 / 检疫门，零新语义）', () => {
    expect(classifyExternalTool('write_file')).toBeNull();
    expect(classifyExternalTool('mcp:srv:never-registered')).toBeNull();
    installGatewayServices({ gatewayMode: 'legacy', durableMode: 'off' });
    registerExternalToolManifest({ ...VALID_EXTERNAL, effects: ['destructive'] });
    expect(classifyExternalTool('mcp:test-server:lookup')).toBeNull();
  });

  it('最严效果映射：destructive→dangerous；write/external-mutation→write；propose-patch→diff；read/network-read/orchestrate→read', () => {
    compat();
    registerExternalToolManifest({ ...VALID_EXTERNAL, effects: ['read', 'destructive'] });
    expect(classifyExternalTool('mcp:test-server:lookup')).toBe('dangerous');
    __clearExternalManifestsForTest();
    registerExternalToolManifest({ ...VALID_EXTERNAL, effects: ['read', 'external-mutation'] });
    expect(classifyExternalTool('mcp:test-server:lookup')).toBe('write');
    __clearExternalManifestsForTest();
    registerExternalToolManifest({ ...VALID_EXTERNAL, effects: ['write'] });
    expect(classifyExternalTool('mcp:test-server:lookup')).toBe('write');
    __clearExternalManifestsForTest();
    registerExternalToolManifest({ ...VALID_EXTERNAL, effects: ['propose-patch'] });
    expect(classifyExternalTool('mcp:test-server:lookup')).toBe('diff');
    __clearExternalManifestsForTest();
    registerExternalToolManifest({ ...VALID_EXTERNAL, effects: ['network-read'] });
    expect(classifyExternalTool('mcp:test-server:lookup')).toBe('read');
    __clearExternalManifestsForTest();
    registerExternalToolManifest({ ...VALID_EXTERNAL, effects: ['orchestrate'] });
    expect(classifyExternalTool('mcp:test-server:lookup')).toBe('read');
  });

  it('classifyTool 单源消费：已登记外部 write → classifyTool 返 write；未登记 mcp 名 → read 缺省（检疫门 own）', () => {
    compat();
    registerExternalToolManifest({ ...VALID_EXTERNAL, effects: ['write'] });
    expect(classifyTool('mcp:test-server:lookup')).toBe('write');
    // 未登记外部名缺省 read——由检疫门拦截（不因分类 hook 提前伤 legacy 语义）
    expect(classifyTool('mcp:srv:never-registered')).toBe('read');
    // builtin 名零变化（既有清单路径）
    expect(classifyTool('write_file')).toBe('write');
    expect(classifyTool('read_file')).toBe('read');
  });
});

describe('AC-02 follow-up：externalToolScopeError（scope 门判据）', () => {
  function compat() {
    installGatewayServices({
      gatewayMode: 'compat',
      durableMode: 'off',
      shellToolIds: ['read_file'],
    });
  }

  it('legacy / 非外部 id / 未登记 → null（零新检查）', () => {
    expect(externalToolScopeError('write_file', 'C:/proj/a')).toBeNull();
    installGatewayServices({ gatewayMode: 'legacy', durableMode: 'off' });
    registerExternalToolManifest(VALID_EXTERNAL, { projectPath: 'C:/proj/a' });
    expect(externalToolScopeError('mcp:test-server:lookup', 'C:/proj/b')).toBeNull();
    __clearExternalManifestsForTest();
    compat();
    expect(externalToolScopeError('mcp:srv:never-registered', 'C:/proj/a')).toBeNull();
  });

  it('binding 绑定项目 ≠ 当前项目 → 跨项目拒（任意 allowedScope 的显式绑定都外溢拒）', () => {
    compat();
    registerExternalToolManifest(VALID_EXTERNAL, { projectPath: 'C:/proj/a' });
    const error = externalToolScopeError('mcp:test-server:lookup', 'C:/proj/b');
    expect(error).toContain('registered to another project');
    expect(error).toContain('Error:');
  });

  it('分隔符归一：Win32 反斜杠与 POSIX 正斜杠同项目 → 放行', () => {
    compat();
    registerExternalToolManifest(VALID_EXTERNAL, { projectPath: 'C:\\proj\\a' });
    expect(externalToolScopeError('mcp:test-server:lookup', 'C:/proj/a')).toBeNull();
  });

  it('allowedScope=project 且无 binding（不可证）→ fail-closed 拒；调用上下文无项目 → fail-closed 拒', () => {
    compat();
    registerExternalToolManifest({ ...VALID_EXTERNAL, allowedScope: 'project' });
    expect(externalToolScopeError('mcp:test-server:lookup', 'C:/proj/a')).toContain(
      'no project binding',
    );
    __clearExternalManifestsForTest();
    registerExternalToolManifest(
      { ...VALID_EXTERNAL, allowedScope: 'project' },
      { projectPath: 'C:/proj/a' },
    );
    expect(externalToolScopeError('mcp:test-server:lookup', undefined)).toContain('no project');
  });

  it('全局登记（无 binding）+ 非 project scope → 不限定（remote-resource 全局件照常）', () => {
    compat();
    registerExternalToolManifest(VALID_EXTERNAL);
    expect(externalToolScopeError('mcp:test-server:lookup', 'C:/proj/any')).toBeNull();
    expect(externalToolScopeError('mcp:test-server:lookup', undefined)).toBeNull();
  });
});
