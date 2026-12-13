import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

// ─────────────────────────────────────────────────────────────────────────────
// 09-25 CR 批 CR-13（e9-6）：裁决器 prompt 教 EscalateFinding 新字段 flag/basis 语义。
// 背景：extractEscalateFindings 投影白名单加了 flag/basis 透传（B1 定谳必须）——无契约解释的
// 新字段流入裁决 payload 是盲料（「不可信」被当风格偏好处理 / 忽略 source-grounded 与
// model-knowledge 的硬度差异）。adjudicator-agent 不进 CONTRACTS[]（链段派发 yaml agent，
// mirror route/retrieval 先例）→ 无 ADR-4 镜像面，yaml 单源钉。
// ─────────────────────────────────────────────────────────────────────────────

describe('adjudicator-agent.yaml — EscalateFinding flag/basis 语义段（CR-13）', () => {
  it('yaml 含两级语义行：flag=implausible（大概率写错非风格偏好，accept 须正面回应）+ basis=source-grounded（有对照材料支持，比凭印象硬）', () => {
    const yaml = readFileSync(resolve(__dirname, '../prompts/adjudicator-agent.yaml'), 'utf8');
    // 两字段语义在场（拼写锚——防后续 prompt 改写丢段）。
    expect(yaml).toContain('flag=implausible');
    expect(yaml).toContain('basis=');
    expect(yaml).toContain('source-grounded');
    // 语义要点：不可信 = 大概率写错（非风格偏好——accept 选项须正面回应「为什么审核判错了」）。
    expect(yaml).toContain('大概率写错');
    expect(yaml).toContain('为什么审核判错了');
    // 有出处 = 判断基于对照材料（与凭印象的硬度差异要掂量）。
    expect(yaml).toContain('对照材料');
    expect(yaml).toContain('凭印象');
  });
});
