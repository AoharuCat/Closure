# docs/assets

公开文档（`README.md`、`README.en.md`、`docs/guides/`）与应用界面引用的视觉素材清单。

## 1. 品牌与实机界面截图（Closure 自有界面资产）

| 文件 | 主题 | 内容说明 | 引用位置 |
|---|---|---|---|
| `logo.png` | 通用 | Closure 应用主徽标 | `README.md`、`README.en.md` 首屏头部 |
| `overview-setup-0.5.webp` | 亮色（默认浅色玫红） | `0.5.0` 立项总览盘：全年龄连载 / 双轨制（公开主线 + 解限番外）/ 原生 R18 三模式、主叙事视角与分卷规划 | `README.md`、`README.en.md` 界面展示 |
| `tavern-dual-track-0.5.webp` | 亮色（默认浅色玫红） | `0.5.0` 酒馆预设兼容与分轨生成（BYO 沙盒）：全年龄 / R18 物理分轨页签、自备酒馆预设兼容卡片与独立 R18 酒馆开关 | `README.md`、`README.en.md` 界面展示 |
| `genre-guardrails-0.5.webp` | 亮色（默认浅色玫红） | `0.5.0` 题材承诺矩阵与六大网文防写崩护栏（世界“绝不”规则、核心承诺、6/6 防崩护栏与工作方式） | `README.md`、`README.en.md` 界面展示 |
| `research-hub-0.5.webp` | 亮色（默认浅色玫红） | `0.5.0` 联网研究与文档解析中心：6 路免 Key 免费搜索引擎、7 大百科预设、动态网页提纯与隔离研究浏览器 | `README.md`、`README.en.md` 联网研究章节 |
| `persona-studio-0.5.webp` | 亮色（默认浅色玫红） | `0.5.0` 对话人设工作台：四套官方搭档（含可露希尔、猫娘搭档·琉璃幻梦）、自定义人设库与双层净水隔离保护 | `README.md`、`README.en.md` 界面展示 |
| `structure-page.webp` | 亮色（默认浅色玫红） | `0.5.0` 结构页总览驾驶舱：两卷十章五线因果骨架、四线交汇核心锚点、反转公平性三件套检视抽屉与章节规划工作台（《魔法少女米浴》示范数据） | `README.md`、`README.en.md` 结构页章节 |

> 注：全部实机界面截图均在内置 `00000` 隔离示范沙盒（《魔法少女米浴》）中以默认浅色玫红主题统一截取，不含任何个人隐私路径、真实账号或外部私有数据。

## 2. 系统架构与核心链路图

以下静态预览图由 `docs/diagrams/` 下对应的结构化源定义（`.json`）与交互视图（`.html`）渲染导出：

| 文件 | 对应源定义 | 内容说明 | 引用位置 |
|---|---|---|---|
| `closure-architecture.webp` | `docs/diagrams/closure-architecture.json` | 总体架构图：本地明文项目 + Git 影子分支版本层、Electron 45.6.1 安全主进程、36 个专职 Agent / 19 项主动技能与 Wave 6 六门面、统一 `sqlite-vec` 图谱、双轨酒馆沙盒与闲置自动卸载本地 AI 栈 | `README.md`、`README.en.md` 架构概览 |
| `write-chapter-chain.webp` | `docs/diagrams/write-chapter-chain.json` | 写章与双轨兼容执行链图：动笔前 11 维细纲体检、`k-1` 防剧透装配、全年龄反拒答直出 / R18 BYO 酒馆兼容沙盒 / 可选 TVD 严格验证、两阶段核证成稿、人在环词级审批、多档写后与统一 SDK-NWM 刷新 | `README.md`、`README.en.md` 架构概览 |
| `review-funnel.webp` | `docs/diagrams/review-funnel.json` | 双层审核漏斗图：L1 零 Token 三层引号掩码 `llmlint` + `<30ms` 跨章复读词雷达初筛 → L2 强制原文引证多维语义细审 + 零工具单轮仲裁（`adjudicator-agent`）、局部微创急救、分级打标缓存与双轨隔离校验 | `README.md`、`README.en.md` 架构概览 |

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
