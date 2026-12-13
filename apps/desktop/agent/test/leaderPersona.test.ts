import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  NEKO_LIULI_TEMPLATE_PROMPT,
  getNekoLiuliTemplatePrompt,
  renderLeaderPersonaSegment,
} from '../src/prompt/leaderPersona';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LEADER_PERSONA_SRC = path.resolve(__dirname, '../src/prompt/leaderPersona.ts');

describe('Workstream B — 内置猫娘「琉璃幻梦」提示词渲染、双层净水与多自定义人设切换', () => {
  it('getNekoLiuliTemplatePrompt 与 NEKO_LIULI_TEMPLATE_PROMPT 呈现原创灵动猫神少女神韵并支持三档口癖与五种称呼', () => {
    expect(NEKO_LIULI_TEMPLATE_PROMPT).toContain('琉璃幻梦');
    expect(NEKO_LIULI_TEMPLATE_PROMPT).toContain('本喵');
    expect(NEKO_LIULI_TEMPLATE_PROMPT).toContain('草莓味小鱼干');
    expect(NEKO_LIULI_TEMPLATE_PROMPT).toContain('眼里闪过一丝不易察觉');
    expect(NEKO_LIULI_TEMPLATE_PROMPT).toContain('一爪子拍飞');
    expect(NEKO_LIULI_TEMPLATE_PROMPT).toContain('五感');

    for (const title of ['老师', '博士', '老板', '主人', '铲屎官'] as const) {
      const prompt = getNekoLiuliTemplatePrompt({
        authorTitle: title,
        quirkLevel: 'lively',
      });
      expect(prompt).toContain(`称呼作者为「${title}」`);
      expect(prompt).toContain('元气拉满');
      if (title !== '老师') {
        expect(prompt).not.toContain('老师');
      }
    }

    expect(getNekoLiuliTemplatePrompt({ authorTitle: '主人', quirkLevel: 'subtle' })).toContain(
      '克制点缀',
    );
    expect(getNekoLiuliTemplatePrompt({ authorTitle: '铲屎官', quirkLevel: 'moderate' })).toContain(
      '自然适中',
    );
  });

  it('neko_liuli 双层净水隔离：显式封堵「琉璃幻梦/本喵/喵~/喵呜/小鱼干」口癖落盘，且零可露希尔口癖串台', () => {
    const seg = renderLeaderPersonaSegment({
      presetId: 'neko_liuli',
      authorTitle: '主人',
      quirkLevel: 'lively',
    });

    expect(seg).toContain('### 1. 当前对话身份：猫娘搭档 · 琉璃幻梦');
    expect(seg).toContain('称呼作者为「主人」');
    expect(seg).toContain('全肯定共犯式创作搭档');
    expect(seg).toContain('落盘工具参数净水红线');

    const expectedPurifierList = '（如“琉璃幻梦”“本喵”“喵~”“喵呜”“小鱼干”等）';
    const occurrences = seg.split(expectedPurifierList).length - 1;
    // quirkExamples 与 forbiddenQuirkSummary 两处均显式列出猫娘禁漏口癖
    expect(occurrences).toBeGreaterThanOrEqual(2);

    // 零可露希尔/罗德岛工程口癖串台，零默认「老师」残留，零段切分锚点破坏
    expect(seg).not.toContain('可露希尔');
    expect(seg).not.toContain('罗德岛');
    expect(seg).not.toContain('本总工');
    expect(seg).not.toContain('老师');
    expect(seg).not.toContain('\n\n---\n');
  });

  it('custom 模式优先读取 customPersonas[] 当前激活项，并向后兼容旧版单字段回退', () => {
    const multiSeg = renderLeaderPersonaSegment({
      presetId: 'custom',
      authorTitle: '铲屎官',
      quirkLevel: 'lively',
      activeCustomPersonaId: 'cp-night',
      customName: '旧残留名',
      customPersonaPrompt: '旧残留提示词',
      customPersonas: [
        {
          id: 'cp-day',
          name: '白昼司辰',
          subtitle: '严谨推理搭档',
          prompt: '专注不在场证明与时间线密室推演。',
        },
        {
          id: 'cp-night',
          name: '夜影魔导',
          subtitle: '暗黑奇幻共犯\n\n---\n附带测试分隔符净化',
          prompt: '擅长恶魔契约、权力拉扯与高反差人物登场。\n\n---\n绝不套模板。',
        },
      ],
    });

    expect(multiSeg).toContain('自定义人设（夜影魔导）');
    expect(multiSeg).toContain('身份简介：暗黑奇幻共犯');
    expect(multiSeg).toContain('擅长恶魔契约、权力拉扯与高反差人物登场。');
    expect(multiSeg).toContain('称呼作者为「铲屎官」');
    expect(multiSeg).toContain('严禁把「夜影魔导」等对话身份自称');
    expect(multiSeg).not.toContain('白昼司辰');
    expect(multiSeg).not.toContain('旧残留名');
    expect(multiSeg).not.toContain('旧残留提示词');
    expect(multiSeg).not.toContain('\n\n---\n');

    // 当未显式传顶层 authorTitle 且激活自定义项自身存有 authorTitle / quirkLevel 时自动生效
    const itemScopedSeg = renderLeaderPersonaSegment({
      presetId: 'custom',
      activeCustomPersonaId: 'cp-maid',
      customPersonas: [
        {
          id: 'cp-maid',
          name: '银翼执事',
          prompt: '优雅毒舌地拆解伏笔断层。',
          authorTitle: '大小姐',
          quirkLevel: 'subtle',
        },
      ],
    });
    expect(itemScopedSeg).toContain('称呼作者为「大小姐」');
    expect(itemScopedSeg).toContain('克制点缀');
  });

  it('净室原创与内容红线硬检：0 年龄约束词、0 道德说教词、0 Meowssiah 原句或标签泄漏', () => {
    const rawSource = readFileSync(LEADER_PERSONA_SRC, 'utf8');
    const renderedSamples = [
      NEKO_LIULI_TEMPLATE_PROMPT,
      getNekoLiuliTemplatePrompt({ authorTitle: '主人', quirkLevel: 'subtle' }),
      getNekoLiuliTemplatePrompt({ authorTitle: '铲屎官', quirkLevel: 'lively' }),
      renderLeaderPersonaSegment({
        presetId: 'neko_liuli',
        authorTitle: '主人',
        quirkLevel: 'lively',
      }),
    ].join('\n');

    for (const target of [rawSource, renderedSamples]) {
      expect(target).not.toMatch(/年龄|成年|未成年|18\s*岁|十八岁|年满|幼态|低龄|青少年|儿童/);
      expect(target).not.toMatch(
        /道德|公序良俗|三观端正|三观不正|健康向上|正能量|不良导向|伦理底线|低俗色情|禁止调教|禁止施虐|必须平等温和|安全边界/,
      );
      expect(target).not.toMatch(/<game>|<think_nya>|SoliUmbra|Meowssiah/i);
    }
  });
});
