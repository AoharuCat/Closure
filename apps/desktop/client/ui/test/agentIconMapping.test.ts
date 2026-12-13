/**
 * CR-09-27-fluent2-workbench-11（F4 三层 CR）：图标翻译层覆盖穷尽性守护。
 *
 * 背景：fluentAgentIcons 的 Material→Fluent 翻译表此前只有注释断言「toolMeta 72 名
 * 须全部可达」——新登记工具图标漏翻译时静默落扳手回落（build→WrenchScrewdriver），
 * 已知语义工具渲染成通用"工具"错图，无任何测试拦截。
 *
 * 锁定的行为契约：
 * - toolMeta 全部工具映射的图标名（含 FALLBACK 'build'——build/troubleshoot 本就
 *   显式映射为扳手，属合法语义非回落）在翻译层显式可达。
 * - Collapsible chevron 默认名（expand_less/expand_more）可达——chevron 对照已
 *   单源化（CR-…-10），此处锁单源展开后仍覆盖 Collapsible 默认值。
 * - 真·未登记名（数据漂移/未来 Material 名）走扳手回落（非显式映射）——回落是
 *   有意语义（通用工具图形 + 原始 id 文案，见 toolMeta FALLBACK），不做「未知省略」：
 *   决策记录 slice-A [D-12]。
 */
import { describe, expect, it } from 'vitest';
import { toolIconNames } from '../src/features/agent-panel/toolMeta';
import { hasExplicitIconMapping } from '../src/features/agent-panel/fluentAgentIcons';
import { CHEVRON_MATERIAL_TO_FLUENT } from '../src/shared/components/Collapsible';

describe('图标翻译层覆盖穷尽性（CR-09-27-fluent2-workbench-11）', () => {
  it('toolMeta 全部图标名（含 FALLBACK）显式可达——漏翻译即红', () => {
    const names = toolIconNames();
    expect(names.length).toBeGreaterThan(50); // 72+ 工具映射去重后的规模下限（表被清空时红）
    const unmapped = names.filter((n) => !hasExplicitIconMapping(n));
    expect(unmapped).toEqual([]);
  });

  it('Collapsible chevron 默认名（open/closed）经单源对照可达', () => {
    // Collapsible 的缺省 chevronIcons——单源展开后翻译层必须仍覆盖。
    expect(hasExplicitIconMapping('expand_less')).toBe(true);
    expect(hasExplicitIconMapping('expand_more')).toBe(true);
    // 单源对照表全部键同样可达（展开引用不丢键）。
    for (const materialName of Object.keys(CHEVRON_MATERIAL_TO_FLUENT)) {
      expect(hasExplicitIconMapping(materialName)).toBe(true);
    }
  });

  it('真·未登记名走扳手回落（非显式映射）——回落语义有意保留', () => {
    expect(hasExplicitIconMapping('definitely_not_a_material_icon')).toBe(false);
  });
});
