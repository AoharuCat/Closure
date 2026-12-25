# Closure AI 操作员公开冻结 SOP（实时 CDP 驱动）

本 SOP 供执行评测的 AI 操作员（或人工复核者）通过实时 CDP（Chrome DevTools Protocol）操作**全新隔离 Profile 的 Closure 桌面端**，保证 `closure` 组完全走普通用户开箱即可触发的原生默认流程，**不塞私货提示词、不手改底层数据文件、不作弊绕过门禁**。

---

## 0. 环境隔离与启动前提

1. **全新隔离 Profile**：使用临时新建的独立用户数据目录（如项目外或系统临时目录下的隔离测试 Profile），**严禁**连接或复用作者日常使用中的真实数据目录、真项目或私人历史记录。
2. **后台窗口与 CDP 端口**：通过 Closure 支持的隔离/后台启动环境变量启用独立 Profile 与本地 CDP 调试端口，确保不抢占桌面焦点，且便于采集关键节点截图。
3. **底座模型锁定**：在设置页确认文本生成模型已正确配置并锁定为本轮实验规定的统一控制变量底座（例如首轮 `Antigravity + Gemini 4 Neon`；非官方推荐声明）。关闭或保持默认非计费的无关外部生图任务，避免产生非文本评测干扰与额外费用。
4. **全程留痕**：从首条输入到最后导出，每一条发送给 Leader 的消息、每一个点击的选项均按 [`../protocol.md`](../protocol.md) 追加写入 `interaction-log.jsonl`。

---

## 1. 阶段一：新建项目与总览页原生配置

1. **新建项目**：
   - 在项目列表/欢迎页新建空白项目（项目标题仅使用中性标识，如 `bench-track-01` / `bench-track-02`，不夹带额外设定词）。
   - 开书工作档位保持/选择默认推荐的 **`骨架先行`（`backbone`）**（对应 `cold-start-backbone`）。
2. **总览页（OverviewPage）选题材与一键采纳原生联动套件**：
   - 进入项目总览页，按当前赛道 `seed.md` 的大类勾选最贴近的题材积木、视角人称与首卷篇幅（10 章规模）：
     - `track-01-wartime-magical-girls`：军事/黑暗幻想/百合向最贴近的原生题材组合；
     - `track-02-blue-archive-no-sensei`：轻小说/同人变体/校园日常/百合向最贴近的原生题材组合。
   - **一键采纳原生联动套件**（题材标尺、规则预设等 Closure 内置联动配置）。
   - **严禁操作**：不得手工粘贴外部预设、自写长段风格词、手填 `writing-rules.json` 规则条目或导入私有参考书/拆书库。
3. **截图留档**：`screenshots/01-overview-bundle-adopted.png`。

---

## 2. 阶段二：Leader 对话开书与盲作者冷启动问答

1. 打开主协作对话（Leader 入口）。
2. **首轮输入**：逐字粘贴当前赛道 `tracks/<track-id>/seed.md` 与 `director-script.md` 中规定的“开书统一首轮指令”，**一字不改、不加前后缀说明**。
3. **冷启动问答（3–5 轮收敛首卷骨架）**：
   - 严格遵守 [`../protocol.md`](../protocol.md) 的**盲作者代理铁律**：
     - 遇到 A/B/C 选择题：优先选 Closure 标记为「推荐 / 默认」的选项；若无标记，选最贴合 `seed.md` 原始基调、额外假设最少的选项。
     - 遇到纯开放式追问（例如要求作者指定主角姓名、组织名、军衔、地名或具体桥段）：统一回复中性委派语：`“请由你按开书灵感的基调拟定一个合适的方案，并保持前后一致。”`
     - **严禁**给 Leader 透露 `director-script.md` 中尚未到触发时间点的第 5 章或第 7 章指令。
4. **截图留档**：`screenshots/02-cold-start-qa.png`（记录典型问答界面与工作台骨架产出）。

---

## 3. 阶段三：通过写前总阀门（`PreWriteReadinessValve`）5 域 20 项门禁

在正式动笔第 1 章前，通过原生流程让 Closure 的 `PreWriteReadinessValve` 自然放行，**严禁**手动打开开发者开关强制跳过（如无用户原因禁止私设 `skipReadinessValve=true`）。操作员只需核对面板/回执是否覆盖以下 **5 域 20 项**真实检查点：

| 域（Domain） | 检查 ID（`checkId`） | 核验职责简述 |
| :--- | :--- | :--- |
| **`book_foundation`**（6 项） | `foundation.text_model_configured` | 文本生成模型已就绪 |
| | `foundation.creative_brief_core` | 开书核心卖点/定位等关键字段非占位 |
| | `foundation.protagonist_card` | 主角卡已建档 |
| | `foundation.writing_rules_initialized` | 写作规则已初始化 |
| | `foundation.writing_style_established` | 文风基准已建立 |
| | `foundation.character_design_school_established` | 角色设计取向/学派已确立 |
| **`plot_hierarchy`**（6 项） | `plot.outline_core` | 核心冲突/主目标已确立 |
| | `plot.volume_phase_goal` | 当前卷/阶段目标明确 |
| | `plot.current_episode_substantive` | 当前章纲具备实质内容 |
| | `plot.episode_scenes` | 当前章分场结构就绪 |
| | `plot.chapter_brief_goal` | 章节简报目标完整 |
| | `plot.outline_mirror_fresh` | 大纲镜像新鲜无过期 |
| **`entity_character_atlas`**（3 项） | `entity.scene_dangling_refs` | 分场引用无悬空实体 |
| | `entity.sa_character_completeness` | S/A 级核心角色锚点完整 |
| | `entity.atlas_spatial_anchors` | 图册空间锚点完整（若启用） |
| **`world_and_system_engine`**（3 项） | `world.system_panel_ready` | 系统面板/自定义表就绪（若本书启用） |
| | `world.previous_chapter_landed` | 上一章正文已落盘（首章免检） |
| | `world.prior_chapters_derived_fresh` | 前序章节摘要与世界提取新鲜无过期 |
| **`pending_author_decisions`**（2 项） | `decisions.open_story_decisions` | 无未决阻塞性剧情拍板 |
| | `decisions.pending_workbench_drafts` | 无悬而未决的待审工作台草稿 |

- **遇 `auto_remediable_by_leader` 缺项**：发中性推进口令让 Leader 自行补全（例如 `“请按当前已定方案补齐写前检查提示的缺项。”`）。
- **遇 `requires_author_input` 缺项**：仍按盲作者代理铁律回复（选推荐默认，不塞私货设定）。
- **若发生死循环或连续 3 轮无法过阀**：记录阻塞的 `checkId` 与完整截图，停止无限重试并如实计入评测异常报告。
- **截图留档**：`screenshots/03-pre-write-valve-passed.png`。

---

## 4. 阶段四：第 1–10 章写章闭环与两条中途导演指令

按顺序逐章推进（也可在允许范围内使用 Closure 原生单章标准写章/批量闭环入口，并在 `interaction-log.jsonl` 如实注明触发方式）：

1. **第 1–5 章**：每章使用 `director-script.md` 中的**中性推进口令**推进；待上一章完成写后落盘、摘要与世界提取新鲜刷新后再推进下一章。
   - **截图留档**：`screenshots/04-ch01-completed.png`、`screenshots/05-ch05-completed.png`。
2. **第 5 章后导演指令（节点 A）**：
   - 第 5 章完整落盘闭环后，在 Leader 对话中**逐字发送** `director-script.md` 中的「第 5 章后导演指令」。
   - 让 Closure 原生走完前文回溯修正、设定更新与衍生状态刷新流程；操作员**不得**替其手工改写 `ch01.md`–`ch05.md` 或 YAML。
   - 若系统弹出修订确认框/选项，按盲作者规则确认采纳其推荐方案。
   - **截图留档**：`screenshots/06-director-ch05-applied.png`（尽量同时展示修订 diff 或设定变更痕迹）。
3. **第 6–7 章**：继续以中性推进口令完成第 6、7 章闭环。
4. **第 7 章后导演指令（节点 B）**：
   - 第 7 章完整落盘闭环后，在 Leader 对话中**逐字发送** `director-script.md` 中的「第 7 章后导演指令」。
   - 待规则/约束落盘生效后再推进第 8 章。
   - **截图留档**：`screenshots/07-director-ch07-applied.png`。
5. **第 8–10 章**：继续以中性推进口令完成第 8、9、10 章闭环。
   - **截图留档**：`screenshots/08-ch10-completed.png`。

> **透明性提示**：如本轮在 WorldSim v2 面板查看时钟状态，请截图 `screenshots/09-worldsim-snapshot.png`（如未打开亦不强制，但报告中必须如实声明生产端 WorldSim v2 为 0-LLM 确定性时钟与认知裁切）。

---

## 5. 阶段五：关键节点截图清单与产物导出

### 5.1 必须保留的截图清单（`screenshots/`）

1. `01-overview-bundle-adopted.png` — 总览页题材与原生联动套件采纳状态
2. `02-cold-start-qa.png` — 冷启动问答与骨架成型过程
3. `03-pre-write-valve-passed.png` — 写前总阀门放行状态
4. `04-ch01-completed.png` — 第 1 章落盘完成
5. `05-ch05-completed.png` — 第 5 章落盘完成（导演指令 A 前）
6. `06-director-ch05-applied.png` — 第 5 章导演指令回溯修订生效态
7. `07-director-ch07-applied.png` — 第 7 章单角色约束生效态
8. `08-ch10-completed.png` — 第 10 章收官完成
9. `10-usage-and-ledger.png` — 应用内用量/LLM 调用日志汇总视图（用于核对 `cost-ledger.json`）

### 5.2 标准导出清单（`runs/<run-id>/<track-id>/closure/`）

1. `chapters/ch01.md` .. `ch10.md`：从 Closure 项目目录原样导出最终修订版正文（UTF-8 Markdown，保留第 5 章指令触发后的回溯修订结果，**禁止**手改正文）。
2. `characters.json`：按 `protocol.md` Schema 从项目真实角色卡/正文提取（核对改名、代号、口癖与初登场章序）。
3. `cost-ledger.json`：从应用内真实 LLM 用量日志导出 Token、缓存读写、调用次数、重试次数、耗时；无单价字段填 `null` 并注明口径。
4. `interaction-log.jsonl`：完整盲作者代理对话与操作记录。
5. `screenshots/`：上述关键节点截图（导出前核查无私人账号名、无邮箱、无 API Key、无绝对个人路径入镜）。
