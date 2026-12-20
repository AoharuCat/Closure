# LLM 投入分析（LLM Investment）

> 判断一个功能/环节该用纯代码还是 LLM 的方法。方法论不变式，落地引用 `epics.md` + `architecture.md` ADR-3/6。

张力：创造性/语义判断只有 LLM 能做（纯代码机械外推 = 泛泔水）；纯代码快、便宜、可复现。两种错误分配：该 LLM 的给纯代码（创造性被机械外推）；该纯代码的给 LLM（慢、贵、不可复现）。LLM 调用点按需增加，标准是效果与成本平衡，不是「调用点最少」；成本由 C3 基建（计量 ledger + 模型路由 + prompt caching）管。

## AGENT-001：逐环节拆解判断

评估一个功能的 LLM 投入，拆成最小环节逐个判断：

- 纯代码能做好的（建模 / 存储 / 查询 / 编译 / 数学 / 调度 / 确定性传播）→ **纯代码**（KB / 检索 / 统计 stylometry / 涟漪传播 / 插值 / slot 排序）
- 需要理解 / 推断 / 阅读理解的（抽取 / 识别 / 判断 / 精排 / 创造性目标生成）→ **LLM**（便宜模型优先，重活强模型）

## AGENT-002：结构纯函数 × 表达 LLM 分层

- **结构层**（欲望/关系/信息差/情绪弧的结构）→ 纯函数 / codify schema，可复现，保证审核一致性。
- **文本层**（具体台词/即兴反应）→ LLM，可即兴，保证文学性。

codify>prompting 重定义为「把叙事设计表示成结构化 schema，让 LLM 写入并对它负责」，非「纯代码编译叙事」。结构层纯代码存查 + 确定性计算；LLM 写入 schema + 语义裁判（ADR-6 范式桥接）。

## 例

- **情绪目标**：纯代码 = 衰减/插值数学（`emotion(t)=setpoint+(peak-setpoint)·e^{-t/τ}`）+ VAD 映射；LLM = 目标质量生成（Director per-scene）+ 实际情绪抽取。
- **记忆检索**：纯代码 = 召回（FTS5 + sqlite-vec + 结构化预过滤 + RRF + 图遍历 CTE）+ DTW 距离；LLM = cross-encoder 精排 + 压缩入热层。
- **信息差**：纯代码 = CognitionGraph 状态追踪 + forbiddenMoves 禁制；LLM = 正向操控策略生成（Director per-scene）+ 「是否真表现知情」语义裁判（Reader-Audit）。

## 演化纪律

- 新模块每个环节过一遍「纯代码能做好吗」。
- 便宜模型能力边界变化时可把环节从强模型降到便宜模型，但不从 LLM 降为纯代码（除非证明等效）。
- 新增 LLM 调用点须接 agent runtime 注入式 provider（ADR-2）+ 计量 ledger，不裸调。

## Convention: 产品不预设用户 API 并发限制

产品运行时默认并行调用合法（embed 批量、多索引并发）——用户各配各的 endpoint，并发能力未知；把开发过程的 API 纪律误当产品约束会引入过度保守设计（物化链被无谓串行拖慢）。产品代码评审中「并发调用违 API 纪律」不是有效论据；串行队列的正当性 = 资源合并/顺序保证，非 API 礼貌。

## Related

- `creative-vs-mechanical.md`（Forbidden Pattern 展开）/ `decision-principles.md` 维度0/1 / architecture.md ADR-3/6/2
