# docs/assets

公开文档（`README.md`、`README.en.md`、`docs/guides/`）与应用界面引用的视觉素材清单。

## 1. 品牌与实机界面截图（Closure 自有界面资产）

| 文件 | 主题 | 内容说明 | 引用位置 |
|---|---|---|---|
| `logo.png` | 通用 | Closure 应用主徽标 | `README.md`、`README.en.md` 首屏头部 |
| `overview-setup-0.5.webp` | 暗色 | `0.5.0` 立项总览盘：全年龄连载 / 双轨制（公开主线 + 解限番外）/ 原生 R18 三模式、主叙事视角与分卷规划 | `README.md`、`README.en.md` 界面展示 |
| `genre-guardrails-0.5.webp` | 亮色 | `0.5.0` 题材承诺矩阵与六大网文防写崩护栏（流派标签、世界“绝不”规则、一键防崩预设与工作台五问定规） | `README.md`、`README.en.md` 界面展示 |
| `research-hub-0.5.webp` | 暗色 | `0.5.0` 联网研究与文档解析中心：免 Key 多源搜索、7 大百科预设、动态网页提纯与隔离研究浏览器 | `README.md`、`README.en.md` 界面展示 |
| `persona-studio-0.5.webp` | 亮色 | `0.5.0` 对话人设工作台：四套官方搭档（含可露希尔、猫娘搭档·琉璃幻梦）、自定义人设库与双层净水隔离保护 | `README.md`、`README.en.md` 界面展示 |
| `structure-page.webp` | 亮色 | `0.5.0` 结构页总览驾驶舱：两卷十章五线因果骨架、情绪与节奏叠层、分卷章节规划工作台及同构锁步高亮（《魔法少女米浴》示范数据） | `README.md`、`README.en.md` 结构页章节 |

> 注：全部实机界面截图均在隔离合成演示工程（《灰烬回响：北境暗鸦录》与《魔法少女米浴》）中截取，不含任何个人隐私路径、真实账号或外部私有数据。

## 2. 系统架构与核心链路图

以下静态预览图由 `docs/diagrams/` 下对应的结构化源定义（`.json`）与交互视图（`.html`）渲染导出：

| 文件 | 对应源定义 | 内容说明 | 引用位置 |
|---|---|---|---|
| `closure-architecture.webp` | `docs/diagrams/closure-architecture.json` | 总体架构图：本地明文项目 + Git 版本层、Electron 44 主进程能力注入、33 个专职 Agent 编排与多通道模型/研究底座 | `README.md`、`README.en.md` 架构概览 |
| `write-chapter-chain.webp` | `docs/diagrams/write-chapter-chain.json` | 写章链全流程图：动笔前细纲体检、`k-1` 零剧透上下文装配、两阶段调查成稿、人在环审批、多维审稿与词级保义修订 | `README.md`、`README.en.md` 架构概览 |
| `review-funnel.webp` | `docs/diagrams/review-funnel.json` | 双层审核漏斗图：本地零成本三层引号掩码 `llmlint` + 跨章复读词雷达初筛 → 带原文引证的多维语义细审与微创急救 | `README.md`、`README.en.md` 架构概览 |

## 3. 可露希尔立绘（第三方美术）

| 文件 | 内容 | 界面用法 |
|---|---|---|
| `立绘_可露希尔_1.png` | 精英一，全身站姿，透明底 | 转换为 `apps/desktop/client/ui/src/assets/portraits/closure-e1.webp`：项目选择页欢迎区、工作台侧边低透明背景 |
| `立绘_可露希尔_2.png` | 精英二，带场景 | 转换为 `apps/desktop/client/ui/src/assets/portraits/closure-e2.webp`：设置「关于」页 |

- 来源：《明日方舟》角色「可露希尔」官方立绘。
- 版权：鹰角网络（上海鹰角网络科技有限公司）所有。本项目不主张任何权利，这两张图不适用项目的 AGPL-3.0-or-later 许可证。
- 删除：如权利方需要删除，请联系项目所有者（AoharuCat，<https://github.com/AoharuCat/Closure/issues>），收到后会尽快移除。
- 用户可在「设置 → 外观 → 显示立绘」关闭界面中的立绘。

重新导出立绘 WebP（裁掉透明留白；精英一长边 1200，精英二长边 1600，质量 86）：

```python
from PIL import Image
im = Image.open('docs/assets/立绘_可露希尔_1.png').convert('RGBA')
im = im.crop(im.getchannel('A').point(lambda v: 255 if v > 10 else 0).getbbox())
im.thumbnail((1200, 1200), Image.LANCZOS)
im.save('apps/desktop/client/ui/src/assets/portraits/closure-e1.webp', 'WEBP', quality=86, method=6)
```
