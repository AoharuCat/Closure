/**
 * Unit tests for UI locale raw-emoji (G1a) and forbidden author-jargon (G3a) guards
 * exported by `scripts/check-i18n-parity.mjs`.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FORBIDDEN_AUTHOR_JARGON_RULES,
  RAW_UI_EMOJI_ALLOWED_KEYS,
  scanForbiddenAuthorJargonInLocaleLeaves,
  scanRawUiEmojiInLocaleLeaves,
} from '../check-i18n-parity.mjs';

function makePerFileLeaves(entriesByFile) {
  const perFile = new Map();
  for (const [file, kv] of Object.entries(entriesByFile)) {
    perFile.set(file, new Map(Object.entries(kv)));
  }
  return perFile;
}

test('G1a: flags raw UI emojis and raw status symbols in non-whitelisted YAML leaves', () => {
  const leaves = makePerFileLeaves({
    'guide.yaml': {
      'guide.v2.sandbox.exitAndCreate': '🚀 退出并新建',
      'guide.v2.done': '✓ 已完成',
      'guide.v2.warn': '⚠ 需要检查',
      'guide.v2.cross': '✕ 关闭',
      'guide.v2.star': '★ 核心锚点',
      'guide.v2.arrowBad': '➔ 供应线',
      'guide.v2.list': ['普通文本', '🔥 热门'],
    },
  });

  const hits = scanRawUiEmojiInLocaleLeaves('zh-CN', leaves);
  assert.equal(hits.length, 7);
  assert.deepEqual(
    hits.map((h) => `${h.file}:${h.key}`),
    [
      'guide.yaml:guide.v2.sandbox.exitAndCreate',
      'guide.yaml:guide.v2.done',
      'guide.yaml:guide.v2.warn',
      'guide.yaml:guide.v2.cross',
      'guide.yaml:guide.v2.star',
      'guide.yaml:guide.v2.arrowBad',
      'guide.yaml:guide.v2.list[1]',
    ],
  );
});

test('G1a: allows Closure brand sparkle (✦), standard typography punctuation, and the 6 infoGap legend keys', () => {
  const allowedLegendEntries = {};
  for (const key of RAW_UI_EMOJI_ALLOWED_KEYS) {
    allowedLegendEntries[key] = '读✓ 主✓ 敌✗';
  }
  assert.equal(RAW_UI_EMOJI_ALLOWED_KEYS.size, 6);

  const leaves = makePerFileLeaves({
    'outline.yaml': {
      ...allowedLegendEntries,
      'structure.legend.aiNew': '✦ AI 新建',
      'outlinePage.v3.unitSignalSupply': '铺垫 → 回收 ← 对照 ↔ 共鸣 · 间隔 — 省略… ◆ 节点',
    },
    'common.yaml': {
      'common.save': '保存修改',
      'common.nonString': 42,
    },
  });

  const hits = scanRawUiEmojiInLocaleLeaves('zh-CN', leaves);
  assert.deepEqual(hits, []);
});

test('G3a: flags all 15 forbidden internal engineering jargon patterns across author-visible YAML leaves', () => {
  assert.equal(FORBIDDEN_AUTHOR_JARGON_RULES.length, 15);

  const samples = {
    'j.opusAnlas': '使用 Opus 0-Anlas 生成预览',
    'j.zeroAnlas': '支持 0-Anlas 与 0 Anlas 模式',
    'j.zeroLlm': '0-LLM 本地规则体检',
    'j.fts5': '启用 SQLite FTS5 全文检索',
    'j.fts5Bare': 'FTS5 索引构建中',
    'j.finalContext': '查看 FinalContext 快照',
    'j.sanitizedSummary': '字段 sanitized_fact_summary 为空',
    'j.llmlint': '运行 llmlint 校验',
    'j.fiveAxis': '全量五轴同步',
    'j.fifteenTargets': '15 项落盘目标已就绪',
    'j.saTier': 'S/A 分级设定卡',
    'j.wave19': 'Wave 19 架构升级',
    'j.yimai': '一脉四干主线结构',
    'j.fourVerbPov': '启用 4 动词 POV 校验',
    'j.arcSeal': '应用 arc-ch05-seal 封存',
    'j.pureCssZh': '纯 CSS 渲染动画',
    'j.pureCssEn': 'Rendered with Pure CSS effects',
    'j.drawMode': 'Switch to Draw Mode now',
    'j.poisonSource': '检测到 poison_source 污染',
    'j.prosePopular': '当前档位 popular_clarity',
    'j.proseDramatic': '当前档位 dramatic_immersion',
    'j.proseLiterary': '当前档位 literary_resonance',
    'j.quota4x': '新版已修复自定义 Agent 4 倍额度消耗问题',
    'j.hostToolBlock': '物理屏蔽宿主内置工具',
    'j.zeroAdultSource': '零成人露骨正文入源码',
  };

  const leaves = makePerFileLeaves({ 'settings.yaml': samples });
  const hits = scanForbiddenAuthorJargonInLocaleLeaves('zh-CN', leaves);
  const hitKeys = new Set(hits.map((h) => h.key));
  const hitRules = new Set(hits.map((h) => h.rule));

  for (const key of Object.keys(samples)) {
    assert.ok(hitKeys.has(key), `Expected forbidden jargon key "${key}" to be flagged`);
  }
  for (const { name } of FORBIDDEN_AUTHOR_JARGON_RULES) {
    assert.ok(hitRules.has(name), `Expected jargon rule "${name}" to be triggered in test matrix`);
  }
});

test('G3a: allows legitimate author terminology including Token billing context and SHA-256 verification', () => {
  const leaves = makePerFileLeaves({
    'settings.yaml': {
      'settings.tokenBudget': '上下文 Token 预算与用量统计',
      'settings.sha256Verify': '安装前将核对 SHA-256 文件校验值以保障安全',
      'settings.localCheck': '本地规则体检与实时词典检索预览',
      'settings.fullSync': '完整同步 · 23 步',
      'settings.styleDesc': '从作者真实改稿修改前后对照中提炼文风偏好',
      'settings.quotaSaverDesc': '默认关闭，仅在需要额外节省外部额度时开启，切换后下一轮生效。',
      'settings.tags': ['核心与重要设定卡', '导出时自动保护原图，不改动原始图库。'],
    },
  });

  const hits = scanForbiddenAuthorJargonInLocaleLeaves('zh-CN', leaves);
  assert.deepEqual(hits, []);
});
