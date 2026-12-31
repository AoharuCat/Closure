import { describe, expect, it } from 'vitest';
import {
  deriveWorkspaceLayout,
  resolveWritingSidebarLayout,
} from '../src/widgets/layout/workspaceLayoutModel';

describe('responsive workspace layout', () => {
  it('honours manual navigation width while keeping drawer safety temporary', () => {
    expect(deriveWorkspaceLayout(1600, false, 220, false, 360, null, false).navWidth).toBe(48);
    expect(deriveWorkspaceLayout(1100, false, 220, false, 360, null, true).navWidth).toBe(184);
    const small = deriveWorkspaceLayout(800, false, 220, false, 360, null, true);
    expect(small).toMatchObject({ navWidth: 48, drawerNavigation: true });
    expect(deriveWorkspaceLayout(1100, false, 220, false, 360, small, true).navWidth).toBe(184);
  });

  it('reserves the collapsed workbench rail when deciding whether files fit', () => {
    expect(deriveWorkspaceLayout(1000, true, 300, false, 360).treeDocked).toBe(false);
    expect(deriveWorkspaceLayout(1100, true, 300, false, 360).treeDocked).toBe(true);
  });

  it('keeps editor width while deriving temporary panel visibility from actual width', () => {
    expect(deriveWorkspaceLayout(1600, true, 280, true, 380)).toMatchObject({
      navWidth: 184,
      treeDocked: true,
      singleSurface: false,
      drawerNavigation: false,
    });
    expect(deriveWorkspaceLayout(1200, true, 280, true, 380)).toMatchObject({
      navWidth: 48,
      treeDocked: false,
      singleSurface: false,
      drawerNavigation: false,
    });
    expect(deriveWorkspaceLayout(800, true, 280, true, 380)).toMatchObject({
      treeDocked: false,
      singleSurface: true,
      drawerNavigation: true,
    });
  });

  it('clamps the effective workbench width without changing stored preferences', () => {
    const preferred = { treeWidth: 312, agentWidth: 600 };
    expect(
      deriveWorkspaceLayout(1700, true, preferred.treeWidth, true, preferred.agentWidth).agentWidth,
    ).toBe(440);
    expect(preferred).toEqual({ treeWidth: 312, agentWidth: 600 });
  });
});

// CR-09-27-fluent2-shell-23：断点迟滞。宽度在断点附近抖动（拖拽缩放、分数缩放）
// 曾导致布局模式逐像素来回翻转；传入上一次模型后，模式只在宽度越过断点
// ±LAYOUT_HYSTERESIS_PX 带缘时才释放，进入仍精确发生在断点处。
describe('breakpoint hysteresis', () => {
  it('keeps the wide nav through the hysteresis band and releases past it', () => {
    const wide = deriveWorkspaceLayout(1600, true, 280, true, 380);
    expect(wide).toMatchObject({ navWidth: 184, singleSurface: false });
    // Held: shrinking into the band (1440−16 = 1424) must not flip the nav.
    expect(deriveWorkspaceLayout(1424, true, 280, true, 380, wide).navWidth).toBe(184);
    expect(deriveWorkspaceLayout(1425, true, 280, true, 380, wide).navWidth).toBe(184);
    // Released only clearly below the band.
    expect(deriveWorkspaceLayout(1423, true, 280, true, 380, wide).navWidth).toBe(48);
  });

  it('holds single-surface until the width clears 1180 by the margin', () => {
    const single = deriveWorkspaceLayout(1100, true, 280, false, 380);
    expect(single.singleSurface).toBe(true);
    expect(deriveWorkspaceLayout(1195, true, 280, false, 380, single).singleSurface).toBe(true);
    expect(deriveWorkspaceLayout(1196, true, 280, false, 380, single).singleSurface).toBe(false);
  });

  it('holds drawer navigation until the width clears 900 by the margin', () => {
    const drawer = deriveWorkspaceLayout(850, true, 280, false, 380);
    expect(drawer.drawerNavigation).toBe(true);
    expect(deriveWorkspaceLayout(915, true, 280, false, 380, drawer).drawerNavigation).toBe(true);
    expect(deriveWorkspaceLayout(916, true, 280, false, 380, drawer).drawerNavigation).toBe(false);
  });

  it('keeps drawer and single-surface nesting consistent inside the band', () => {
    // 910 sits between 900 and 900+16: the drawer is held, and single-surface
    // (threshold 1180, release 1196) must hold with it.
    const drawer = deriveWorkspaceLayout(850, true, 280, false, 380);
    const held = deriveWorkspaceLayout(910, true, 280, false, 380, drawer);
    expect(held).toMatchObject({ drawerNavigation: true, singleSurface: true });
  });

  it('keeps the exact thresholds when no previous model exists', () => {
    expect(deriveWorkspaceLayout(1439, true, 280, false, 380).navWidth).toBe(48);
    expect(deriveWorkspaceLayout(1440, true, 280, false, 380).navWidth).toBe(184);
    expect(deriveWorkspaceLayout(1179, true, 280, false, 380).singleSurface).toBe(true);
    expect(deriveWorkspaceLayout(1180, true, 280, false, 380).singleSurface).toBe(false);
    expect(deriveWorkspaceLayout(899, true, 280, false, 380).drawerNavigation).toBe(true);
    expect(deriveWorkspaceLayout(900, true, 280, false, 380).drawerNavigation).toBe(false);
  });

  it('is idempotent: re-deriving with the previous result changes nothing', () => {
    // StrictMode renders twice per commit; the model must be a fixed point.
    const first = deriveWorkspaceLayout(1428, true, 280, true, 380);
    const second = deriveWorkspaceLayout(1428, true, 280, true, 380, first);
    expect(second).toEqual(first);
  });

  it('docks workspace sidebar at 1440px on Writing page without overlaying editor text', () => {
    const res = resolveWritingSidebarLayout(1440, true, true, 280, true, 360, null, null);
    expect(res.layout.navWidth).toBe(48);
    expect(res.layout.treeDocked).toBe(true);
    expect(res.yieldWritingChapters).toBe(true);
  });
});
