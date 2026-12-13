/**
 * F5（09-27-fluent2-writing-reviews D1）：链节点图标映射覆盖穷尽性——nodeCatalog 全部
 * icon 名在 ChainTimeline 的翻译层（NODE_ICON_BARREL/DIRECT）有**显式**映射。
 *
 * mirror F4 fluentAgentIcons 的 hasExplicitIconMapping 覆盖谱（CR-…-11）：未登记名渲染走
 * FlowchartRegular 通用回落（永不渲空），但已知节点图标落到通用图形 = 语义退化——agent
 * 侧加节点/改图标名时此测试即红，防静默漂移。
 *
 * CR-2（三层 CR 2026-09-28）：原守卫只锁「已注册」不锁「互异」——edit_note/history_edu
 * 曾同落 'edit'、checklist/fact_check 曾同落 TaskListLtrRegular（不同链节点类型渲染同一
 * glyph）。第二用例经 resolveChainNodeIcon 锁映射值两两互异（barrel 名按字符串、direct
 * 组件按引用身份进同一 Set 比对——同 glyph 即碰撞即红）。
 */
import { describe, expect, it } from 'vitest';
import { CHAIN_NODE_CATALOG } from '../src/features/writing/nodeCatalog';
import {
  hasChainNodeIconMapping,
  resolveChainNodeIcon,
} from '../src/features/writing/ChainTimeline';

function catalogIconNames(): string[] {
  return [...new Set(Object.values(CHAIN_NODE_CATALOG).map((entry) => entry.icon))];
}

describe('链节点图标 Material→Fluent 映射覆盖（F5 D1）', () => {
  it('nodeCatalog 全部 icon 名有显式映射（不落 Flowchart 通用回落）', () => {
    const names = catalogIconNames();
    expect(names.length).toBeGreaterThan(0);
    const unmapped = names.filter((name) => !hasChainNodeIconMapping(name));
    expect(unmapped).toEqual([]);
  });

  it('映射值两两互异（不同 icon 名不共用同一 glyph——CR-2 碰撞守卫）', () => {
    const names = catalogIconNames();
    const identities = names.map((name) => {
      const resolution = resolveChainNodeIcon(name);
      // 覆盖穷尽性由上一用例锁；此处 undefined 归 'unmapped' 保比较集完整（真出现时两用例同红）。
      if (resolution === undefined) return 'unmapped';
      return resolution.tier === 'barrel' ? `barrel:${resolution.name}` : resolution.icon;
    });
    expect(new Set(identities).size).toBe(identities.length);
  });
});
