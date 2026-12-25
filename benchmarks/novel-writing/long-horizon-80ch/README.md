# 80 章长程埋雷压测基准（Long-Horizon 80-Chapter Benchmark）

离线冻结、100% 确定性可复现的 80 章（4 卷 × 20 章，每卷 2 个 10 章单元）长篇宏观压测夹具，用于按 **RFC v6 §3 Wave 4 / §4.2** 量化验证 Closure 已落地的真实 L0/L2/L5 引擎，**零付费远端 LLM 调用**。

## 运行命令

```bash
# 重新生成冻结 groundTruth.json（确定性种子 closure-w4-80ch-v1）
node benchmarks/novel-writing/long-horizon-80ch/corpusGenerator.mjs

# 运行完整 80 章压测并输出 report.json（任一红线未达标即 exit code 1）
node benchmarks/novel-writing/long-horizon-80ch/run-80ch-benchmark.mjs
```

## 驱动的真实仓内引擎

- `@closure/storage-engine`：`extractChapterDepictionExposures`、`upsertChapterDepictionExposures`、`queryChapterDepictionExposureContext`、`DEPICTION_EXPOSURE_DDL`、`MACRO_REVIEW_DDL`
- `@closure/desktop-agent`：`compileDepictionDeltaView`、`extractFoldableDepictionSlots`、`partitionBlindFreshnessFindings`、`applyAdjudicatorHardProofOverrides`
- `@closure/creative-domains`：`detectMacroReviewBoundary`、`packMacroReviewEvidence`、`runLayer1Pulse`、`runLayer2DeepJudge`、`estimateLayer2Cost`

## 8 类长篇宏观病灶真阳 + 卷末结算附加项

| ID | 病灶类型 | 埋雷坐标 | 期望信号码 |
|---|---|---|---|
| `tp_1_homogenized_plot` | 桥段与破局手段同质化（含向量聚类） | `vol_1` (`ch_04,07,14,17`) | `homogenized_plot_solution` |
| `tp_2_power_cost_inflation` | 战力/代价/威胁通胀与资源稀缺蒸发 | `vol_2` (`ch_34,39`) | `power_cost_inflation`, `resource_scarcity_evaporation` |
| `tp_3_character_drift_toolization` | 角色停滞/工具人化/声线漂移 | `vol_3` (`ch_56–60`, `char_chen`) | `character_growth_stagnation`, `character_toolization`, `character_voice_drift` |
| `tp_4_world_amnesia_zombie_asset` | 世界无记忆与设定僵尸资产 | `vol_2` (`ch_25`, `ev_depot_blast`, `prop_astrolabe`) | `world_amnesia_zero_aftermath`, `zombie_setting_asset` |
| `tp_5_suspense_epistemic_stall` | 悬念与信息差保质期失控 | `vol_2` (`p_cipher_letter`, `p_mole_truth`) | `suspense_shelf_life_expired`, `epistemic_gap_stall` |
| `tp_6_timeline_density_distortion` | 宏观时间线密度失真 | `vol_4` (`ch_61–80`) | `timeline_density_distortion` |
| `tp_7_prose_drift_ai_cliche` | 慢性文风漂移与跨章 AI 口癖 | `vol_4` (`ch_65,68,71,74,77`) | `prose_style_drift`, `cross_chapter_ai_cliche_ngram` |
| `tp_8_depiction_fatigue_forget` | 跨章设定复读疲劳与长期遗忘断层 | `vol_1` (`ch_02,05,08,11`) / `vol_2` | `depiction_repetition_fatigue`, `depiction_long_forget_gap` |
| `tp_9_volume_settlement_sag`（+1 附加） | 卷末结算力不足与防贤者时间 | `vol_1` (`ch_18–20`) | `volume_settlement_weak`, `post_volume_sag_risk` |

## 3 类合法偏爱 / 合法初心转向假阳陷阱

1. **`trap_1_obsession_beauty_progression`**：命中 `obs_beauty_light`（`author_confirmed`）的艾蕾娜光影美貌递进回味（`ch_11,14,17,20`），验证写前 `exempt_author_obsession` 豁免、L1 裁决器硬举证放行与 L1/L2 冲突并排仲裁。
2. **`trap_2_obsession_political_and_sir_bee`**：命中 `obs_political_debate` / `obs_sir_bee_comedy`（`author_confirmed`）的末日政治思辨与毕爵士喜剧缝隙（`ch_24,28,32,36`），验证零误杀与写前豁免。
3. **`trap_3_legitimate_commitment_revision`**：经 `commitmentRevisions[]` 正式登记的 `vol_2 → vol_3` 合法主题升级转向（`ch_41–44`, `cr_vol2_to_vol3`），验证盲审透传与非作者视角剥离。

## 5 项硬放行红线

1. **层 1 客观信号召回率** `>= 90%`
2. **综合 8 大病灶召回率** `>= 80%`
3. **合法偏爱 / 合法初心转向误杀率** `<= 10%`
4. **L1 熟面孔外貌复读提示盐度 / 触发降幅相对基线** `>= 70%`
5. **单卷 L3 端到端层 1 耗时与估算 Token 上限**：单卷 L1 耗时 `<= 500 ms`，常规卷 L3 估算 Token `<= 150,000`，含里程碑偶卷 `<= 220,000`
