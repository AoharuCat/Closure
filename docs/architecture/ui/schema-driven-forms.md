# ui 层 spec - schema 驱动表单（设定页范式）

> 当 UI 需要把一个 **Zod schema 定义的复杂结构化字段**（discriminatedUnion / 深嵌套组）做成**全字段编辑表单**时照本文件范式。首个实例：`features/setting/`（fieldSpec.ts / CardForm.tsx / formControls.tsx / formCardOps.ts）。

## Pattern 1：FIELD_SPEC 手写规格 + 双向对拍测试防漂移（防漂移主闸）

表单控件/标签/排序需要一份「字段规格」（path→控件/词表/钳制/组序）；规格从 schema 自动生成不可行（控件选择与主次显排序是语义判断），手写又会随 schema 演进漂移。解法 = 手写 `FIELD_SPEC`（纯数据）+ **双向对拍测试**守死（`test/fieldSpec.schemaCrossCheck.test.ts`）：

1. **正向**：spec 每 path 逐段 walk Zod schema shape 必须存在，且叶子类型匹配 control（string→text/textarea/select/string[]、number→number、boolean→boolean）。
2. **反向**：schema 每叶子（排除 base/结构键）必须出现在 spec——`SKIP_OBJECT_ARRAYS` 显式清单是唯一豁免口，且清单每项测试验证「真实存在于 schema 且叶确为 object[]」（防假跳过）。
3. schema 新增字段 → 反向红逼登记；spec 写错 path → 正向红。

```ts
type FieldControl = 'text' | 'textarea' | 'number' | 'select' | 'string[]' | 'boolean';
interface FieldSpecEntry { path: string; control: FieldControl; vocabKey?: string; min?: number; max?: number }
interface GroupSpec { key: string; fields: FieldSpecEntry[] }   // 组序=显示序
export const FIELD_SPEC: Record<AssetCardType, TypeFieldSpec>;
```

**值域从 schema 单源派生**（如 `assetCardStatusSchema.options`），禁手抄值域清单（`STATUS_VALUES = ['draft',...]`）——schema 加值时 select 缺项 + 编辑落盘把新值改写旧默认，对拍测试也守不住此漂移。**数值域同理**：min/max/integer 从 schema 同文件导出常量（如 `MODEL_DEFAULT_RANGES` 三元组），UI 预检 / lenient 读侧 / 占位文案三面 import 同一常量——手抄范围字面量（含占位串「0–2」）= 第二真相源，schema 收紧时静默漂移。不用 Zod introspection 自动生成表单：控件选择（text vs textarea）/词表挂接（`*_TYPE_VOCAB`）/组序（主显/次显）都是语义判断——纯代码只做「存在性与类型对拍」（ADR-3：结构判定归代码，语义归人/LLM 设计）。

## Pattern 2：落盘时机——键盘类 blur 存 / 离散类 change 即存

| 控件类 | 例 | 落盘时机 | 原因 |
|---|---|---|---|
| 键盘连续输入 | text / textarea / **number** / select 自由输入 | **blur** | 防每键 `updateField`（每键一次 syncField IPC + field_metadata version bump/undo 栈）+ 中间脏值（0.5→0.75 三连落盘） |
| 离散点选 | select 选项 / segmented / chips 增删 / boolean | change 即存 | 单次原子操作，无中间态 |

**number 是键盘类不是离散类**——把它归「离散 change 即存」即产生逐键三 IPC + 盘上中间值。

## Pattern 3：回声抑制——聚焦期不回写外部值（echo suppression）

全字段表单直连 live store（`outline:changed → refreshProjectDocument` 实时链），agent 写卡回声 ≤1s 到达即清掉用户输入中的草稿。标准 echo 抑制（`formControls.tsx` FormTextControl/FormNumberControl/FormSelectControl）：

- 控件**聚焦期间不回写**外部传入 value（本地草稿优先）；
- blur 时**用户未动而外部已翻新 → 收养外部值**（防陈旧草稿反向覆盖）；
- `lastSyncedRef` 记上次同步值，`stored !== lastSyncedRef` 才考虑同步。

**Pattern 3b：多字段单 dirty 旗的保存/拒绝必须按字段分歧重算**。单 `dirty` 旗 + 基线重置门控（`if (detail === null || dirty || saving) return`）的多字段表单（如 ProvenanceForm 七字段）两坑：

- 单字段保存成功 `setDirty(false)` = 整旗清零 → 基线重置效应把**其他字段未 blur 的草稿**静默吞掉（保存 A 字段 → force 重拉 → B 字段草稿没了）。
- 拒绝分支（必填空值回显）只回显不清旗 → dirty 卡 true → 回声抑制永久武装，服务器刷新全被吞。

修：保存/拒绝后 `setDirty(draftDiffersFrom(draftRef.current, serverMaterial))` **按全字段实际分歧重算**——草稿镜像 `draftRef`（异步回调读最新草稿非闭包陈旧值）+ 字段级分歧纯函数（未 trim 对照，保草稿优先）。测试必含：跨字段草稿保留（A 字段 blur 保存 → B 字段草稿存活）+ 拒绝后刷新恢复两用例。

## Pattern 4：🔑 raw 直改契约——守卫投影不得写回（防静默删数据）

读侧守卫（`coerceXxx` 元素级丢弃垃圾/畸形元素）产出的**净化数组是渲染投影**；写回时若用净化数组调 `updateField`，守卫丢弃的每个元素 = **静默从盘上删除**。

```
读：raw（unknown）→ coerce 投影（渲染）
写：raw 原数组直改（map 替换目标元素；守卫丢的垃圾原样保留）→ updateField
```

实例 `formCardOps.ts`：`replaceCardById`（raw 直改、垃圾保留）/ `appendCard`（新建流显式追加）。**配套竞态守卫**：`replaceCardById` 无匹配**不 append**（目标卡已被删时丢弃本次保存，防表单滞留编辑复活已删卡）；新建流走显式 `appendCard`。测试断言点名「垃圾元素保留」（`settingPageCrud.test.ts`：null/42 元素原样保留 + 兄弟卡引用不动）。

```ts
// ❌ updateField('asset_cards', rows.map(...));          // 守卫净化后的 rows 写回 = 静默删盘上垃圾/未知元素
// ✅ updateField('asset_cards', replaceCardById(raw, nextCard));  // raw 直改，仅替换目标 id
```

## Pattern 5：主次分层——常用直出 + 高级折叠

参数面字段多（>6）时按使用频率分层：高频参数（temperature / 窗口 / 输出上限）直出主区，低频/专家参数（topP / penalties / extraBody / pricing）收进「高级设置」折叠区。平铺 40 字段的表单吓退新手、埋没高频项；折叠是默认态收起，展开态不持久化（下次进入重新收起）。判层准则：普通用户日常调的是常用层，读不懂参数名的是高级层——宁多折叠勿多平铺。

## 标签出口单源 + i18n 键路由

- 全部标签经**唯一出口函数族**（`labelFor`/`groupLabelFor`/`typeLabelFor`…，纯 TS 收可选 `t` 参数，缺省回落 path 末段）；组件不散落硬编码标签，接 i18n 时只换出口内部。
- **伪命名空间路由**：共享组字段（多 variant 共用的公共 sub-schema）键走 `field.common.<组>-<叶>`（省 8 类重复 ~96 键）；per-type 走 `field.<type>.<path 点换短横>`。键派生函数与 yaml 对拍测试兜死（`test/fieldSpec.fieldKeys.test.ts` 逐字段双侧对拍）。
- i18n parity 测试：zh/en 键集完全相等 + 壳键（组件实际消费清单）逐键在位——**死键即红**（守卫成「活键」的死键 = 伪装已交付功能）。

## 复用清单（下一个 schema 驱动表单——伏笔面板/关系图编辑面等）

1. FIELD_SPEC 结构 + 双向对拍测试骨架（schemaCrossCheck 可模板化）；2. 控件族（text/textarea/number 钳制/select 词表/chips/boolean/kv）+ 回声抑制；3. raw 直改 ops（replaceCardById/appendCard 语义）；4. 唯一标签出口 + 伪命名空间键路由 + parity 测试；5. 视图态 slice（选中/过滤持久化，mirror settingSlice 按项目键控）。
