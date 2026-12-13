---
id: wave7-sabc-character-tiers
title: "S/A/B/C 四級角色預算、活棋手邊界與配角晉升規範"
craft_type: character
rating_scope: general
source: closure-wave7-core-theory-2026
summary: "依戲份實行 S/A/B/C 四級角色建檔預算：S 級須齊備 6 錨點 + 成長弧，A 級須 4 錨點 + 唯讀 npcAutonomy 種子，B 級限 3 輕量錨點，C 級僅留 roleTag/speechTic/oneLineAnchor 三極簡欄位且禁入 L0 與離線時鐘。規範 dramaticMisalignment 戲劇錯位三子型、CognitionGraph 認知盲區物理裁切與 B->A 寫後晉升確認流程。"
tags: [character, SABC分級, 細節預算, 配角晉升, 防OOC, 上下文最佳化, 活棋手, 戲劇錯位, 認知隔離]
---

# S/A/B/C 四級角色細節預算、活棋手邊界與配角晉升規範

> 寫長篇網文最忌「平均用力」：給出場三行的茶館掌櫃寫五百字悲慘童年，把上下文視窗全餵了廢料；卻給核心反派只留「陰險狡詐」四個字。**戲份決定建檔深度，預算鎖死記憶密度；只有活躍 S/A 級作為「活棋手」進入背景世界時鐘推演，B/C 級零時鐘計算、零介面噪音。**

---

## 一、四檔建檔硬指標對照

| 檔位 | `characterTier` | 對應人物地位 | 必填結構錨點（缺一即不達標） | 嚴禁浪費區 |
| :--- | :--- | :--- | :--- | :--- |
| **S 級** | `S` (`macro`) | 主角、全書終極對手、一號搭檔／核心女主角（**核心活棋手**） | **6 大核心錨點 + 1 條成長弧 (`growth_curve`)，按需附 `npcAutonomy` / `dramaticMisalignment`**：<br>1. 欲望與底線（`coreDesire` / `coreFear` / `oocAnchors`）<br>2. 表裡人設與方法（`surface` / `innerTruth` / `personaApproach`）<br>3. 關鍵過往創傷事件（`keyPastEvents`）<br>4. 聲線與行為習慣（`speechStyle` / `behaviorStyle` / `catchphrases`）<br>5. 外貌與標誌性記憶點（`visualSignature` / `attireAndDemeanor` / `habitualGesture`）<br>6. 功能角色定位 + 實體關係圖強邊 | 缺 `oocAnchors` 導致遇到困境隨意雙標降智；忽視 `CognitionGraph` 認知盲區 |
| **A 級** | `A` (`meso`) | 單元大反派、勢力支柱、強力盟友／競爭者（**活棋手主力**） | **4 大核心錨點 + 自主議程 `npcAutonomy`（可選 `dramaticMisalignment`）**：<br>1. 功能角色 + 人設建構法<br>2. 當前核心私利欲望 + 底線<br>3. 聲線／外貌標誌點<br>4. `npcAutonomy`（獨立離線目標 `independentAgenda`、局部優勢 `localSuperiority`、資源上限 `resourceCeiling`、倒戈／翻轉門檻 `flipPrerequisites`） | 站在原地等主角來踢館、離線期間時間靜止的工具人；讓背景推演直接覆寫角色卡 |
| **B 級** | `B` (`micro`) | 單元常駐助手、黑市情報販、反覆碰面的對手下屬 | **3 個輕量錨點**：<br>1. 當前切身私欲（貪財／保命／升職）<br>2. 一個標誌性小動作或外貌特徵<br>3. 一句核心特質 + 功能定位 | 強行編造無關主線的過往創傷、獨立成長弧或離線時鐘計算 |
| **C 級** | `C` (`micro`) | 路人、門衛、店小二、一章退場砲灰 | **3 個極簡欄位（`details` 內聯）**：<br>- `roleTag`（身分短籤）<br>- `speechTic`（一句話口癖）<br>- `oneLineAnchor`（一個動作／外觀掛鉤點） | **嚴禁放進 L0 核心記憶前綴**，嚴禁寫長傳記與無用關係邊 |

---

## 二、配角寫後晉升梯（C → B → A → S）與 B→A 偵測配合

網文連載中常有「原本隨手寫的龍套意外討喜，或戲份自然拉長」的情況。寫後統計節點（`mention-ledger-node`）與晉升建議（`PromotionRecommendation`）協同執行**增量升級**，嚴格遵守 `AuthorLock`（鎖卡不推薦、絕不靜默改寫 `characterTier`）：
1. **C → B 晉升**：同一 C 級人物連續或累計出場 **>= 3 章**（或單章高頻提及且發生有效交易／狀態變化）。保留舊名字、口癖與外形記憶點，補一條當下私欲與穩定行為特徵即可。
2. **B → A 晉升（自然晉升偵測主力）**：滿足下列任一訊號即在設定頁浮現柔和建議條 **`[✨ 升為 A 級活棋手]`**：
   - 正式出場 **>= 4 章**，或出場 **>= 3 章**且累計粗略提及 **>= 15 次**／狀態變化 **>= 2 章**；
   - **或與 S 級核心人物在 `CharacterGraph`（`derived + undercurrent`）建立 `>= 2` 條有效因果關係邊且正式登場 `>= 2` 章**（C 級若建立 `>= 2` 條 S 級因果邊且伴隨狀態變更／高頻提及亦觸發評估）。
   - **作者點擊確認後**方才升為 `'A'` 級並增量補足 `npcAutonomy` 四要素，使其正式作為活棋手入局暗流時鐘；先前名字、口癖、外貌與因果邊全部無損保留。
3. **A → S 晉升**：跨卷常駐（如出場 `>= 8` 章且高權重）並承接主線關鍵情緒線，或升格為核心對手。補全 6 大錨點與獨立 `growth_curve`，若此前已設 `AuthorLock`（如 `lockScope: 'core_identity'`），只擴寫新變化，嚴禁吃書竄改舊設定。

---

## 三、開書與寫前品管紅線

- **主角開書即齊**：正文動筆前至少有 1 個完整 S 級主角卡（帶 `growth_curve`）與 1 個 S/A 級首單元核心對手。
- **關係只進圖不塞卡**：敵友、師徒、偽裝秘密、債務全寫進實體關係圖邊，不在卡片正文裡堆冗長文字總結「他倆曾經如何」。
- **`npcAutonomy` 唯讀藍圖原則**：S/A 級卡片裡的 `npcAutonomy` 只作為 `WorldClockEngine` 運轉離線棋步（`ActorAgendaClock`）的唯讀種子，任何背景推演都寫進獨立暗流表，**永不反向覆寫角色卡正文**（尤防破壞 `AuthorLock`）；倒戈壓力 `currentPressure` 達到 `80+` 時觸發臨近倒戈預警，`100` 觸發翻臉。

---

## 四、三大人設體系 × 戲劇錯位（`dramaticMisalignment`）× `CognitionGraph` 認知盲區

### 1. 三大人設體系（`personality.personaApproach`）
- **`刻板極端人設`**：單一特徵拉到極致並 100% 行動兌現，開篇秒抓記憶點（後續可按需挖出合理性或反差，不能只停留在淺層臉譜）。
- **`表裡反差人設`**：`surface`（外在表層）與 `innerTruth`（內在真實）相反，但由同一過往創傷與核心私欲統一驅動，反轉有血有肉不割裂。
- **`戲劇錯位人設`（結構化欄位 `dramaticMisalignment`）**：利用人物內在特質／技能與外在場景／身分／假面之間的錯位催化天然戲劇反應，分為三類列舉（`kind`）：
  1. **`skill_scene_mismatch`（技能-場景錯位）**：專業技能／特殊體質與當下場景強反差（例：現代解剖知識遇鍊金屍傀、天生不怕鬼遇靈異壓抑場）；
  2. **`identity_value_mismatch`（身分-三觀錯位）**：真實三觀／原則與外在社會地位衝撞（例：三觀極正者穿成紈絝子弟）；
  3. **`forced_persona_contrast`（偽裝-本性反差）**：被迫扮演的假面與真實本性在觸發條件下撕裂反轉（例：端方正經人為任務裝好色油膩客，緊要關頭不得不顯露真面反殺）。
  - 寫入欄位：`kind`、`innerTraitOrSkill`（內裡特質／技能）、`outerRoleOrContext`（外在身分／場景／假面）、`triggerSceneCues`（1–6 個場景線索詞）、`expectedIronyPayoff`（預期反諷／反轉收益）。寫前編譯（`world-sim-precheck`）與審校節點（`multi-review-node`）確定性匹配 `triggerSceneCues`，命中即自動注入 `dramaticMisalignmentCue`。

### 2. `CognitionGraph` 認知盲區約束（嚴禁反派全知透視）
- **物理裁切硬門禁**：每次運行 `WorldClockEngine` 活棋手推演或 `DeepInquiry` 世界沙盤棋手推演（Sister）前，系統呼叫 `CognitionGraph` 物理刪除該角色處於 `unaware` 的主角秘密、他方密謀及尚未抵達目標節點的 `in_transit` 因果漣漪，並將其 `false_belief` / `deceived` 誤判列為第一決策依據。
- **防「讀心」與防「瞬間傳訊」**：反派只能基於自己已知情報做最優計算；寫作頁隨章抽屜與寫前潛台詞卡會標出 `[盲區 N]`（`cognitiveBlindSpots`），配合地圖擴散延遲，徹底杜絕「剛在邊城暗算完，下一章萬里外宗主當場知情震怒」的全知失真。
