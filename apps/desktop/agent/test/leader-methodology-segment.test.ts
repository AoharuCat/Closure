import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { rmBestEffort } from './rmBestEffort';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ─────────────────────────────────────────────────────────────────────────────
// E9.2 W4（design §5）：leader system prompt 方法论能力段。
// 三态防御：零方法论 → 段缺省；有 → 段含 name/description/appliesTo + 引导措辞（只给
// 清单不给主动性）；清单面抛错 → 段缺省不炸（prompt 其余部分照常组装）。
// 验证方式 mirror leader-research-prompt.test.ts：mock generate() 捕获 system prompt，
// 走 runtime.sendMessage 全链（不读源文件，抗重构）。
// ─────────────────────────────────────────────────────────────────────────────

const SEGMENT_HEADER = '方法论 skill（生成式提问程序）';
const GUIDANCE = '调用 `skill` 工具按名加载即可';

function writeSkill(
  skillDir: string,
  frontmatter: Record<string, string>,
  body = '提问序列正文。',
): void {
  mkdirSync(skillDir, { recursive: true });
  const lines = ['---', `name: ${path.basename(skillDir)}`];
  for (const [key, value] of Object.entries(frontmatter)) {
    if (key !== 'name') lines.push(`${key}: ${value}`);
  }
  lines.push('---', '', body);
  writeFileSync(path.join(skillDir, 'SKILL.md'), lines.join('\n'), 'utf-8');
}

describe('leader system prompt — 方法论能力段（E9.2 W4）', () => {
  let projectPath = '';
  let homePath = '';

  beforeEach(() => {
    projectPath = mkdtempSync(path.join(os.tmpdir(), 'orison-method-seg-project-'));
    homePath = mkdtempSync(path.join(os.tmpdir(), 'orison-method-seg-home-'));
    // homedir 隔离（mirror skill.catalogBundled.test.ts）：防真 home 的 skills.json 配置漏进断言。
    vi.doMock('node:os', async () => {
      const actual = await vi.importActual<typeof import('node:os')>('node:os');
      return {
        ...actual,
        default: {
          ...actual.default,
          homedir: () => homePath,
        },
        homedir: () => homePath,
      };
    });
  });

  afterEach(async () => {
    // 测试内 runtime.createSession 开的句柄先关再删目录（mirror leader-research-prompt.test.ts）。
    const { closeDb } = await import('../src/agent/persistence');
    closeDb(projectPath);
    rmBestEffort(projectPath);
    rmBestEffort(homePath);
    vi.restoreAllMocks();
    vi.resetModules();
  });

  async function sendAndCaptureSystem(): Promise<string> {
    const capturedSystem: string[] = [];
    const { createWorkflowRuntime } = await import('./nativeWorkflowFixture');
    const runtime = createWorkflowRuntime({
      generate: vi.fn(async (_messages, system) => {
        if (typeof system === 'string') capturedSystem.push(system);
        return { content: 'done', finishReason: 'stop' as const };
      }),
    });
    const session = runtime.createSession({ agentName: 'writer', projectPath });
    await runtime.sendMessage({ sessionId: session.id, content: '随便聊聊' });
    expect(capturedSystem.length).toBeGreaterThan(0);
    return capturedSystem.join('\n');
  }

  it('零方法论 → 段缺省（prompt 照常组装）', async () => {
    const system = await sendAndCaptureSystem();
    expect(system).not.toContain(SEGMENT_HEADER);
    expect(system).toContain('Project path');
  });

  it('有方法论 → 段含 skill 名 + description + appliesTo + 引导措辞（只给清单不给主动性）', async () => {
    writeSkill(path.join(projectPath, '.orison', 'skills', 'six-step-method'), {
      kind: 'methodology',
      description: '六步法场景设计——逼出每步真选择',
      appliesTo: '场景设计/新场景起步',
      // CR-09-22-e9-2bcd-7 部分覆盖判据后，能力段过滤要求带齐全路由写工具。
      'allowed-tools': '[scene_graph_update, creative_brief_update]',
      produces: 'scene-design',
    });
    // 非方法论 skill 不进本段（只过滤 kind）。
    writeSkill(path.join(projectPath, '.orison', 'skills', 'plain-skill'), {
      description: '普通技能',
    });

    const system = await sendAndCaptureSystem();
    expect(system).toContain(SEGMENT_HEADER);
    expect(system).toContain('`six-step-method`');
    expect(system).toContain('Applies to / 适用语境: 场景设计/新场景起步');
    expect(system).toContain(GUIDANCE);
    // 非方法论 skill 只出现在既有 Available Skills 段，不进方法论段；方法论段不再重复展开描述。
    const methodologySection = system.slice(system.indexOf(SEGMENT_HEADER));
    expect(methodologySection).not.toContain('plain-skill');
    expect(methodologySection).toContain('`six-step-method`');
    expect(methodologySection).not.toContain('六步法场景设计——逼出每步真选择');
  });

  it('一致性不过的方法论不进能力段（CR-17），合法方法论照常在', async () => {
    writeSkill(path.join(projectPath, '.orison', 'skills', 'broken-method'), {
      kind: 'methodology',
      produces: 'scene-design',
      // 无 allowed-tools → D-3 恒查 issue → 清单面过滤（一致性 warn 在 catalog 装配期另发）。
    });
    writeSkill(path.join(projectPath, '.orison', 'skills', 'good-method'), {
      kind: 'methodology',
      produces: 'scene-design',
      // CR-09-22-e9-2bcd-7 后合法态 = 全路由覆盖（部分覆盖也会被过滤出能力段）。
      'allowed-tools': '[scene_graph_update, creative_brief_update]',
    });

    // broken-method 的一致性 warn 不进本断言面，mock 掉保持输出干净。
    const { logger } = await import('../src/logger');
    vi.spyOn(logger, 'warn').mockImplementation(() => {});

    const system = await sendAndCaptureSystem();
    expect(system).toContain(SEGMENT_HEADER);
    expect(system).toContain('`good-method`');
    const methodologySection = system.slice(system.indexOf(SEGMENT_HEADER));
    expect(methodologySection).not.toContain('broken-method');
  });

  it('Available Skills 紧凑索引超长触发语截断为 120 字符加省略号，且方法论段不双份重复', async () => {
    const longText = '长'.repeat(300);
    writeSkill(path.join(projectPath, '.orison', 'skills', 'long-method'), {
      kind: 'methodology',
      description: longText,
      appliesTo: longText,
      produces: 'scene-design',
      'allowed-tools': '[scene_graph_update, creative_brief_update]',
    });

    const system = await sendAndCaptureSystem();
    const availableSection = system.slice(
      system.indexOf('## Available Skills'),
      system.indexOf('## 高频工具分工地图'),
    );
    expect(availableSection).toContain(`${'长'.repeat(120)}…`);
    expect(availableSection).not.toContain('长'.repeat(121));
    const methodologySection = system.slice(system.indexOf(SEGMENT_HEADER));
    expect(methodologySection).toContain('`long-method`');
    expect(methodologySection).not.toContain('长'.repeat(40));
  });

  it('9.5 W2 交接措辞：清单段尾指向两态信号面（判定推荐 / 提议信号），旧「还没用过方法论」门措辞退役', async () => {
    writeSkill(path.join(projectPath, '.orison', 'skills', 'six-step-method'), {
      kind: 'methodology',
      description: '六步法场景设计',
      produces: 'scene-design',
      'allowed-tools': '[scene_graph_update, creative_brief_update]',
    });

    const system = await sendAndCaptureSystem();
    const methodologySection = system.slice(system.indexOf(SEGMENT_HEADER));
    // 双态交接：成功态（按排序与理由）/ 降级态（挑 2-3 条适配）。
    expect(methodologySection).toContain('「方法论推荐（判定）」时按它的排序与理由向作者提议');
    expect(methodologySection).toContain('「方法论提议信号」时从本清单挑 2-3 条适配的向作者提议');
    // 9.5 重燃门后「这场对话还没用过方法论」不再是门措辞（end 后指纹变会再给信号）。
    expect(methodologySection).not.toContain('这场对话还没用过方法论');
  });

  it('清单面抛错 → 段缺省不炸（skills 段照常在）', async () => {
    writeSkill(path.join(projectPath, '.orison', 'skills', 'doomed-method'), {
      kind: 'methodology',
      produces: 'scene-design',
      'allowed-tools': '[scene_graph_update]',
    });
    // 部分打桩：catalog 主体照常（buildSkillCatalog 真跑），仅清单面抛错。
    vi.doMock('../src/skill/catalog', async (importOriginal) => {
      const actual = await importOriginal<typeof import('../src/skill/catalog')>();
      return {
        ...actual,
        listMethodologies: () => {
          throw new Error('boom: methodology listing exploded');
        },
      };
    });

    const { logger } = await import('../src/logger');
    const warnSpy = vi.spyOn(logger, 'warn').mockImplementation(() => {});

    const system = await sendAndCaptureSystem();
    // 不炸：prompt 照常组装且方法论段缺省；降级 warn 留痕（mirror Edge-006 降级纪律）。
    expect(system).not.toContain(SEGMENT_HEADER);
    expect(system).toContain('## Available Skills');
    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({ err: expect.stringContaining('boom') }),
      'methodology capability segment build failed → segment omitted',
    );
  });
});
