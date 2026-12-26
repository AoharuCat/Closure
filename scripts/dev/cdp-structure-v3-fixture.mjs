import fs from 'node:fs';
import path from 'node:path';

const j = JSON.stringify;

function buildStructureV3Yaml(projectId, now) {
  return `meta:
  id: work-golden-visual
  project_id: "${projectId}"
  version: 3
  name: "雾城档案（黄金样本）"
  type: novel
  logline: "档案员与巡警追查消失的七夜记录，在钟塔停摆前解开双生旧誓。"
  genre: "悬疑"
  target_audience: "adult"
  distribution_profile: public_serialized
  default_rating_track: all_ages
  created_at: "${now}"
  updated_at: "${now}"
novel:
  chapters:
    - { id: ch01, title: "雾起旧港", sort_order: 0, episodeRefs: [ep-01], summary: "沈知言发现逆序页码。", summary_source: user, status: final, word_count: 1120, chapter_kind: mainline, display_number: "1", distribution_mode: public_platform, canon_memory_policy: full_canon_merge, sections: [{ id: ch01_main, sort_order: 0, content_file: chapters/ch01.md, word_count: 1120 }] }
    - { id: ch02, title: "钟塔暗契", sort_order: 1, episodeRefs: [ep-02], summary: "钟塔下核对半张通行证。", summary_source: user, status: final, word_count: 1240, chapter_kind: mainline, display_number: "2", distribution_mode: public_platform, canon_memory_policy: full_canon_merge, sections: [{ id: ch02_main, sort_order: 0, content_file: chapters/ch02.md, word_count: 1240 }] }
    - { id: ch03, title: "灰烬档案", sort_order: 2, episodeRefs: [ep-03], summary: "陈守港交出浸水值班册。", summary_source: user, status: revised, word_count: 980, chapter_kind: mainline, display_number: "3", distribution_mode: public_platform, canon_memory_policy: full_canon_merge, sections: [{ id: ch03_main, sort_order: 0, content_file: chapters/ch03.md, word_count: 980 }] }
  story_decisions:
    - { id: dec-v3-001, summary: "第三章保留陈守港的证词缺口，延至渡口夜谈再揭全貌", reason: "维持读者大于巡警、巡警大于档案员的三方信息差梯度。", risk: "须在第五章镜廊审讯及时补全缺口避免悬念拖沓。", status: decided, source: user, relatedEpisodeId: ep-03, landingState: "已落地于 ch03 灰烬档案", createdAt: "${now}" }
    - { id: dec-v3-002, summary: "跨章延续场次覆盖钟塔联防至灰烬复核，禁止瞬移省略耗时", reason: "强化潮汐封港的物理压迫感与空间连续性。", risk: "注意节奏衔接，避免步行转场稀释主线紧迫感。", status: decided, source: user, relatedEpisodeId: ep-02, landingState: "已锁定至 scene_graph 跨章排期", createdAt: "${now}" }
outline_v2:
  story_type: "多线悬疑结构示范"
  phases:
    - id: vol-01
      title: "第一卷 · 雾起旧港"
      goal: "建立旧港封闸危机与双人查档默契。"
      estimated_chapters: 3
      story_units:
        - { id: unit-01, phase_ref: vol-01, title: "单元一 · 逆序值班册与铜钟暗契", estimated_episodes: 3, plot_mode: "线索递增" }
    - id: vol-02
      title: "第二卷 · 潮落真相"
      goal: "渡口夜审揭露七夜失踪案并兑现旧誓。"
      estimated_chapters: 3
      story_units:
        - { id: unit-02, phase_ref: vol-02, title: "单元二 · 渡口对质与黎明封存", estimated_episodes: 3, plot_mode: "真相回收" }
episode_outlines:
  - { id: ep-01, index: 0, title: "雾起旧港", summary: "沈知言发现失踪前夜的骑缝签章被撕去半边。", phase_ref: vol-01, unit_ref: unit-01, character_progressions: [], emotional_beats: [冷雾初起], pacing_beats: [慢镜开场], foreshadowing: [半张骑缝通行证], payoffs: [], dependsOn: [] }
  - { id: ep-02, index: 1, title: "钟塔暗契", summary: "沈知言与陆沉舟在雾港钟塔双线交汇并约定夜巡。", phase_ref: vol-01, unit_ref: unit-01, character_progressions: [], emotional_beats: [试探结盟], pacing_beats: [压迫递增], foreshadowing: [三声铜钟封港令], payoffs: [], dependsOn: [ep-01] }
  - { id: ep-03, index: 2, title: "灰烬档案", summary: "陈守港递出浸水值班册，识别出双人笔迹差。", phase_ref: vol-01, unit_ref: unit-01, character_progressions: [], emotional_beats: [信任裂痕], pacing_beats: [中盘反转], foreshadowing: [旧誓编号07], payoffs: [], dependsOn: [ep-02] }
  - { id: ep-04, index: 3, title: "渡口伏击", summary: "涨潮前渡口暗巷爆发对峙，陆沉舟护住残页。", phase_ref: vol-02, unit_ref: unit-02, character_progressions: [], emotional_beats: [紧绷突围], pacing_beats: [高潮动作], foreshadowing: [], payoffs: [半张骑缝通行证], dependsOn: [ep-03] }
  - { id: ep-05, index: 4, title: "镜廊审讯", summary: "旧誓编号 07 指向十九年前封存档案署名人。", phase_ref: vol-02, unit_ref: unit-02, character_progressions: [], emotional_beats: [克制揭面], pacing_beats: [心理拉锯], foreshadowing: [], payoffs: [三声铜钟封港令], dependsOn: [ep-04] }
  - { id: ep-06, index: 5, title: "雾散晨光", summary: "真相落档封存，旧港主闸破晓重启。", phase_ref: vol-02, unit_ref: unit-02, character_progressions: [], emotional_beats: [清澈释然], pacing_beats: [余韵收束], foreshadowing: [], payoffs: [旧誓编号07], dependsOn: [ep-05] }
asset_cards:
  - { id: char-shen, type: character, name: "沈知言", tier: core, characterTier: S, summary: "首席档案员，冷静克制，擅长笔迹与页码比对。" }
  - { id: char-lu, type: character, name: "陆沉舟", tier: core, characterTier: A, summary: "港务巡警队长，重证据但愿为搭档守门。" }
  - { id: char-chen, type: character, name: "陈守港", tier: core, characterTier: A, summary: "老守闸人，握有浸水值班册与旧誓钥匙。" }
  - { id: loc-archive, type: location, name: "旧港档案馆", tier: core, summary: "地下三层保存百年值班手稿。" }
  - { id: loc-belltower, type: location, name: "雾港钟塔", tier: core, summary: "涨潮前敲响三声铜音以封锁主闸。" }
  - { id: loc-ferry, type: location, name: "北岸渡口", tier: core, summary: "雾夜船只停靠处，连接主城与海岬。" }
growth_curve:
  - character_id: char-shen
    start_state: "只信冷硬纸面档案，抗拒与巡警共享疑点。"
    desire: "还原七夜失踪案完整签章链。"
    need: "学会把背影托付给可靠的活人同伴。"
    turning_points:
      - { turning_point: "钟塔下主动交出半张骑缝证换取联防", linked_episode_ids: [ep-02] }
      - { turning_point: "镜廊对质后放下独行执念", linked_episode_ids: [ep-05] }
    regressions: ["第 3 章发现笔迹疑似故人后一度隐瞒关键页码"]
    end_state: "坦然署名结案，与陆沉舟并肩走向晨光。"
    fourBeatJourney: { origin: "孤守档案库的冷静审校者。", transition: "钟塔交汇被迫交出半张信物。", turn: "渡口遇险看清同伴担当。", destination: "放下自保戒心完成真相落档。" }
    linked_episode_ids: [ep-01, ep-02, ep-03, ep-05, ep-06]
  - character_id: char-lu
    start_state: "按条例封港，不信档案室传闻。"
    turning_points:
      - { turning_point: "选择压下报告替沈知言争取一晚查证时间", linked_episode_ids: [ep-03] }
    regressions: ["第 4 章前夕曾因上级追责动摇，险些重新上交封港令"]
    end_state: "从程序执行者转为守望旧港的同行者。"
    linked_episode_ids: [ep-02, ep-03, ep-04]
pacing_curve:
  unit: episode
  points:
    - { refId: ep-01, intensity: 5.5, informationDensity: 6.5, actionLevel: 3, recoveryLevel: 5, note: "逆序页码开钩" }
    - { refId: ep-02, intensity: 7.5, informationDensity: 7.5, actionLevel: 6, recoveryLevel: 3, note: "双线钟塔交汇" }
    - { refId: ep-03, intensity: 6.5, informationDensity: 8.5, actionLevel: 3.5, recoveryLevel: 4.5, note: "值班册笔迹差" }
    - { refId: ep-04, intensity: 9.0, informationDensity: 7.0, actionLevel: 9.0, recoveryLevel: 2, note: "渡口伏击高峰" }
    - { refId: ep-05, intensity: 8.0, informationDensity: 9.0, actionLevel: 4.5, recoveryLevel: 3.5, note: "镜廊揭面" }
    - { refId: ep-06, intensity: 4.0, informationDensity: 4.5, actionLevel: 1.5, recoveryLevel: 9, note: "黎明收束" }
  target_shape: "双峰递进悬疑曲线"
  risks: []
emotion_curve:
  unit: episode
  points:
    - { refId: ep-01, sceneMood: "潮湿压抑的孤灯审档", plotSignificance: backbone, authorPulse: fond, authorImpulseNote: "撕边骑缝签章特写开篇定调。", sceneVad: { v: -0.2, a: 0.35, d: 0.25 }, characters: [{ characterId: char-shen, emotion: "审慎防备", vad: { v: -0.1, a: 0.3, d: 0.2 } }] }
    - { refId: ep-02, sceneMood: "雾塔铜音下的短暂默契", plotSignificance: turning_point, authorPulse: obsessed, authorImpulseNote: "核心饺子醋：两人在第三声钟响里对上目光。", sceneVad: { v: 0.3, a: 0.72, d: 0.45 }, characters: [{ characterId: char-shen, emotion: "试探松动", vad: { v: 0.25, a: 0.6, d: 0.3 } }, { characterId: char-lu, emotion: "果断担责", vad: { v: 0.35, a: 0.65, d: 0.7 } }] }
    - { refId: ep-03, sceneMood: "湿冷纸灰与隐忍裂缝", plotSignificance: backbone, authorPulse: craft, authorImpulseNote: "稳步埋下故人笔迹疑点。", sceneVad: { v: -0.35, a: 0.55, d: -0.1 }, characters: [] }
    - { refId: ep-04, sceneMood: "涨潮突围的紧迫燃点", plotSignificance: turning_point, authorPulse: obsessed, authorImpulseNote: "动作与信任双重兑现。", sceneVad: { v: 0.1, a: 0.9, d: 0.4 }, characters: [] }
    - { refId: ep-05, sceneMood: "真相落地的静默震荡", plotSignificance: backbone, authorPulse: fond, authorImpulseNote: "克制对白揭开旧誓 07。", sceneVad: { v: 0.45, a: 0.65, d: 0.55 }, characters: [] }
    - { refId: ep-06, sceneMood: "海雾散尽的清澈余甘", plotSignificance: transition, authorPulse: skip, authorImpulseNote: "短笔收束，留白给读者。", sceneVad: { v: 0.8, a: 0.25, d: 0.75 }, characters: [] }
  emotional_promises: ["每一次压抑悬念后必有一处具体物件的正反馈"]
  catharsis_points: [ep-02, ep-04, ep-06]
promise_registry:
  version: 3
  updatedBy: user
  promises:
    - id: prom-pass-half
      title: "半张骑缝通行证"
      summary: "失踪前夜被撕去半边的双人骑缝通行证归属。"
      status: open
      statusOrigin: initial
      paused: false
      importance: 0.9
      category: setup_payoff
      tags: [核心物证]
      cadenceChapters: 2
      deadlineEpisodeId: ep-04
      source_type: manual
      related_asset_ids: [char-shen, char-lu]
      related_promise_ids: []
      autoFulfill: true
      sourceRefs: [chapters/ch01.md]
      milestones:
        - { id: ms-p1-plant, track: manuscript_verified, beat: plant, episodeId: ep-01, sceneId: node-s01, chapterIndex: 0, summary: "档案馆发现半张通行证。", sourceRef: chapters/ch01.md }
        - { id: ms-p1-hint, track: manuscript_claimed, beat: hint, episodeId: ep-02, sceneId: node-s02, chapterIndex: 1, summary: "钟塔比对撕口吻合旧印。", sourceRef: chapters/ch02.md }
        - { id: ms-p1-payoff, track: planned, beat: payoff, episodeId: ep-04, sceneId: node-s06, chapterIndex: 3, summary: "渡口伏击夺回另一半证物。" }
    - id: prom-bell-law
      title: "三声铜钟封港令"
      summary: "第三声落下前主闸为何提前五分钟闭锁。"
      status: open
      statusOrigin: initial
      paused: false
      importance: 0.8
      category: prophecy
      tags: [规则怪谈]
      cadenceChapters: 2
      deadlineEpisodeId: ep-05
      source_type: manual
      related_asset_ids: [loc-belltower]
      related_promise_ids: []
      autoFulfill: true
      sourceRefs: [chapters/ch02.md]
      milestones:
        - { id: ms-p2-plant, track: manuscript_verified, beat: plant, episodeId: ep-02, sceneId: node-s02, chapterIndex: 1, summary: "钟响时间差引起注意。", sourceRef: chapters/ch02.md }
        - { id: ms-p2-advance, track: manuscript_claimed, beat: advance, episodeId: ep-03, sceneId: node-s05, chapterIndex: 2, summary: "值班册确认手动拨快。", sourceRef: chapters/ch03.md }
        - { id: ms-p2-payoff, track: planned, beat: payoff, episodeId: ep-05, sceneId: node-s07, chapterIndex: 4, summary: "镜廊揭晓封闸真因。" }
    - id: prom-oath-07
      title: "旧誓编号 07 署名"
      summary: "十九年前封存页背后留下的无名代号。"
      status: open
      statusOrigin: initial
      paused: false
      importance: 0.85
      category: motif
      tags: [终局真相]
      cadenceChapters: 3
      deadlineEpisodeId: ep-06
      source_type: manual
      related_asset_ids: [char-chen]
      related_promise_ids: []
      autoFulfill: true
      sourceRefs: [chapters/ch03.md]
      milestones:
        - { id: ms-p3-plant, track: manuscript_verified, beat: plant, episodeId: ep-03, sceneId: node-s04, chapterIndex: 2, summary: "灰烬残页露出编号 07。", sourceRef: chapters/ch03.md }
        - { id: ms-p3-payoff, track: planned, beat: payoff, episodeId: ep-06, sceneId: node-s08, chapterIndex: 5, summary: "破晓封存揭晓旧誓原貌。" }
    - id: prom-ledger-stamp
      title: "值班册逆序页码之谜"
      summary: "档案处地下三层为何出现逆序装订的签章页。"
      status: fulfilled
      statusOrigin: author
      paused: false
      importance: 0.7
      category: setup_payoff
      tags: [前期回收]
      source_type: manual
      related_asset_ids: [char-shen, loc-archive]
      related_promise_ids: []
      autoFulfill: true
      sourceRefs: [chapters/ch01.md, chapters/ch02.md]
      milestones:
        - { id: ms-p4-plant, track: manuscript_verified, beat: plant, episodeId: ep-01, sceneId: node-s01, chapterIndex: 0, summary: "发现逆序装订的值班册页码。", sourceRef: chapters/ch01.md }
        - { id: ms-p4-payoff, track: manuscript_verified, beat: payoff, episodeId: ep-02, sceneId: node-s02, chapterIndex: 1, summary: "钟塔对证确认系有人刻意倒置遮掩时间差。", sourceRef: chapters/ch02.md }
  beats: []
  arrangements: []
  occurrences: []
info_release_map:
  version: 3
  updatedBy: user
  entries:
    - { id: irm-01, sceneRef: node-s01, episodeId: ep-01, reveal: ["沈知言持有被撕毁的半张骑缝通行证"], withhold: ["撕毁通行证者的真实姓名"], dramaticIrony: ["读者先于陆沉舟看见沈知言藏起的第二页副本"], directive: { mode: reveal_first, actions: [plant, dramatic_irony], forbiddenMoves: ["禁止第 1 章揭晓陈守港身份"], target: "半张证物与三方知情差" } }
    - { id: irm-02, sceneRef: node-s02, episodeId: ep-02, reveal: ["铜钟第三声提前了五分钟"], withhold: ["主闸暗锁被人为改动"], dramaticIrony: ["陆沉舟以为只是机械老化，读者却已对照过值班册"], directive: { mode: method_foreseen, actions: [withhold, dramatic_irony], target: "钟塔时间差试探" } }
    - { id: irm-03, sceneRef: node-s04, episodeId: ep-03, reveal: ["编号 07 与十九年前旧案同源"], withhold: [], dramaticIrony: ["他者仍以为案件已于七夜前终结"], directive: { mode: sustain_unknown, actions: [release], target: "旧誓编号线索推进" } }
arc_registry:
  version: 1
  updatedBy: user
  beats:
    - { id: ab-1, episodeId: ep-01, episodeIndex: 0, arcRef: vol-01, arcKind: volume, action: advance, note: "第一卷开启" }
    - { id: ab-2, episodeId: ep-06, episodeIndex: 5, arcRef: vol-02, arcKind: volume, action: close, note: "第二卷收束" }
scene_graph:
  version: 3
  updatedBy: user
  lines:
    - { id: line-main, name: "案件主线", topology_role: converging, is_main_thread: true, displacement: none, visibility: { status: open } }
    - { id: line-truth, name: "旧誓解密线", topology_role: converging, is_main_thread: false, displacement: none, visibility: { status: open } }
    - { id: line-bond, name: "搭档信任线", topology_role: side, is_main_thread: false, displacement: none, visibility: { status: open } }
  nodes:
    - { id: node-s01, timePlanRef: { planId: plan-s01 }, lineTags: [line-main], episodeId: ep-01, storyTime: 1, storyTimeLabel: "第1夜 22:10", presentationOrder: { chapter: 0, pos: 0 }, placement: { status: scheduled, episodeIds: [ep-01], orderInChapter: 0, span: single }, role: normal, outcomeType: "推进", pacingRole: "铺垫", title: "逆序值班册", summary: "沈知言发现骑缝签章被撕去半边，页码逆序排列。", assetRefs: [char-shen, loc-archive], location_refs: [loc-archive], locationIds: [loc-archive], literaryTime: { tier: 3, timePlanRef: { planId: plan-s01 }, rawLabel: "第1夜 22:10", orderKey: 100 }, craftBlueprint: { relationAdvanceCap: hold, authoredBy: manual_ui } }
    - { id: node-s02, timePlanRef: { planId: plan-s02 }, lineTags: [line-main, line-truth], episodeId: ep-02, storyTime: 2, storyTimeLabel: "第1夜 23:45", presentationOrder: { chapter: 1, pos: 0 }, placement: { status: scheduled, episodeIds: [ep-02], orderInChapter: 0, span: single }, role: core-anchor, outcomeType: "达成", pacingRole: "高潮", title: "钟塔双线交汇", summary: "沈知言与陆沉舟在雾港钟塔正面会合，比对半张证物与提前响起的铜钟。", assetRefs: [char-shen, char-lu, loc-belltower], location_refs: [loc-belltower], locationIds: [loc-belltower], literaryTime: { tier: 3, timePlanRef: { planId: plan-s02 }, rawLabel: "第1夜 23:45", orderKey: 200 }, craftBlueprint: { relationAdvanceCap: leave_door_ajar, authoredBy: manual_ui } }
    - { id: node-s03, lineTags: [line-truth], episodeId: ep-02, storyTime: 3, storyTimeLabel: "第2日 凌晨", presentationOrder: { chapter: 1, pos: 1 }, presentationSpans: [{ episodeId: ep-02, pos: 1 }, { episodeId: ep-03, pos: 0 }], placement: { status: scheduled, episodeIds: [ep-02, ep-03], orderInChapter: 1, span: multi }, role: secondary-anchor, outcomeType: "推进", pacingRole: "推进", title: "夜巡查闸（跨章延续）", summary: "从钟塔下沿潮湿石阶连续查验至黎明前的档案灰烬室。", assetRefs: [char-shen, char-lu, loc-belltower, loc-archive], location_refs: [loc-belltower, loc-archive], locationIds: [loc-belltower, loc-archive], literaryTime: { tier: 1, anchorEvent: "雾港钟塔会合后", dayOffset: 0, timeOfDay: "凌晨", timeOfDayRank: 10, rawLabel: "会合后凌晨", orderKey: 210 } }
    - { id: node-s04, lineTags: [line-main, line-bond], episodeId: ep-03, storyTime: 4, storyTimeLabel: "第2日 07:20", presentationOrder: { chapter: 2, pos: 0 }, placement: { status: scheduled, episodeIds: [ep-03], orderInChapter: 0, span: single }, role: secondary-anchor, outcomeType: "反转", pacingRole: "推进", title: "灰烬室与编号07（跨轨呼应）", summary: "非相邻主线与信任线在此呼应，陈守港递出浸水值班册。", assetRefs: [char-shen, char-chen, loc-archive], location_refs: [loc-archive], locationIds: [loc-archive], literaryTime: { tier: 1, anchorEvent: "雾港钟塔会合后", dayOffset: 1, timeOfDay: "清晨", timeOfDayRank: 22, rawLabel: "次日清晨", orderKey: 322 }, craftBlueprint: { relationAdvanceCap: probe_only, authoredBy: manual_ui } }
    - { id: node-s05, lineTags: [line-bond], episodeId: ep-03, storyTime: 5, storyTimeLabel: "数日阴雨间", presentationOrder: { chapter: 2, pos: 1 }, placement: { status: scheduled, episodeIds: [ep-03], orderInChapter: 1, span: single }, role: normal, outcomeType: "喘息", pacingRole: "喘息", title: "石阶分灯", summary: "陆沉舟压下上报单替搭档争得一晚查证窗口。", assetRefs: [char-shen, char-lu, loc-archive], location_refs: [loc-archive], locationIds: [loc-archive], literaryTime: { tier: 2, eraLabel: "旧港梅雨季", fuzzyLabel: "数日阴雨间 · 未锚定插曲", rawLabel: "数日阴雨间", orderKey: 360 } }
    - { id: node-s06, lineTags: [line-main, line-truth], episodeId: ep-04, storyTime: 6, storyTimeLabel: "第3夜 涨潮", presentationOrder: { chapter: 3, pos: 0 }, placement: { status: scheduled, episodeIds: [ep-04], orderInChapter: 0, span: single }, role: core-anchor, outcomeType: "惨胜", pacingRole: "高潮", title: "渡口伏击夺证", summary: "涨潮前北岸渡口爆发交锋，夺回通行证另一半。", assetRefs: [char-shen, char-lu, loc-ferry], location_refs: [loc-ferry], locationIds: [loc-ferry], literaryTime: { tier: 1, anchorEvent: "雾港钟塔会合后", dayOffset: 2, timeOfDay: "深夜", timeOfDayRank: 90, rawLabel: "第三夜涨潮", orderKey: 490 } }
    - { id: node-s07, lineTags: [line-truth], episodeId: ep-05, storyTime: 7, storyTimeLabel: "第4夜 镜廊", presentationOrder: { chapter: 4, pos: 0 }, placement: { status: scheduled, episodeIds: [ep-05], orderInChapter: 0, span: single }, role: normal, outcomeType: "反转", pacingRole: "推进", title: "镜廊揭面审讯", summary: "揭晓十九年前封闸指令来自守夜旧誓。", assetRefs: [char-shen, char-chen, loc-archive], location_refs: [loc-archive], locationIds: [loc-archive], literaryTime: { tier: 1, anchorEvent: "雾港钟塔会合后", dayOffset: 3, timeOfDay: "深夜", timeOfDayRank: 88, rawLabel: "第四夜镜廊", orderKey: 588 } }
    - { id: node-s08, lineTags: [line-main, line-truth, line-bond], episodeId: ep-06, storyTime: 8, storyTimeLabel: "破晓雾散", presentationOrder: { chapter: 5, pos: 0 }, placement: { status: scheduled, episodeIds: [ep-06], orderInChapter: 0, span: single }, role: core-anchor, outcomeType: "达成", pacingRole: "收束", title: "雾散启闸终章", summary: "三条故事线在破晓晨光中合流，旧誓落档。", assetRefs: [char-shen, char-lu, char-chen, loc-ferry], location_refs: [loc-ferry], locationIds: [loc-ferry], literaryTime: { tier: 2, eraLabel: "旧港新晨", fuzzyLabel: "雾散天明 · 终章", rawLabel: "破晓雾散", orderKey: 700 } }
  edges:
    - { id: e1, from: node-s01, to: node-s02, type: CAUSAL }
    - { id: e2, from: node-s02, to: node-s03, type: CAUSAL }
    - { id: e3, from: node-s03, to: node-s04, type: CAUSAL }
    - { id: e4, from: node-s04, to: node-s05, type: SUSPENSE }
    - { id: e5, from: node-s04, to: node-s06, type: CAUSAL }
    - { id: e6, from: node-s06, to: node-s07, type: CAUSAL }
    - { id: e7, from: node-s07, to: node-s08, type: CAUSAL }
    - { id: e8, from: node-s05, to: node-s08, type: SUSPENSE }
  narrativeTime:
    workId: work-golden-visual
    revision: "1"
    calendars:
      - calendarId: gregorian
        revision: "1"
        domain: { workId: work-golden-visual, domainId: main, revision: "1" }
        cycleYears: 1
        segments:
          - { segmentId: "1", label: "1", kind: month, days: 31, outsideWeek: false, leapDays: [] }
          - { segmentId: "2", label: "2", kind: month, days: 28, outsideWeek: false, leapDays: [] }
          - { segmentId: "3", label: "3", kind: month, days: 31, outsideWeek: false, leapDays: [] }
          - { segmentId: "4", label: "4", kind: month, days: 30, outsideWeek: false, leapDays: [] }
          - { segmentId: "5", label: "5", kind: month, days: 31, outsideWeek: false, leapDays: [] }
          - { segmentId: "6", label: "6", kind: month, days: 30, outsideWeek: false, leapDays: [] }
          - { segmentId: "7", label: "7", kind: month, days: 31, outsideWeek: false, leapDays: [] }
          - { segmentId: "8", label: "8", kind: month, days: 31, outsideWeek: false, leapDays: [] }
          - { segmentId: "9", label: "9", kind: month, days: 30, outsideWeek: false, leapDays: [] }
          - { segmentId: "10", label: "10", kind: month, days: 31, outsideWeek: false, leapDays: [] }
          - { segmentId: "11", label: "11", kind: month, days: 30, outsideWeek: false, leapDays: [] }
          - { segmentId: "12", label: "12", kind: month, days: 31, outsideWeek: false, leapDays: [] }
        week: { length: 7, dayZeroWeekday: 5 }
        ticksPerDay: "86400"
        units: [{ unitId: second, ticks: "1" }, { unitId: minute, ticks: "60" }, { unitId: hour, ticks: "3600" }]
        eras: []
    anchors:
      - { anchorId: anc-s01, revision: "1", domain: { workId: work-golden-visual, domainId: main, revision: "1" }, calendar: { calendarId: gregorian, revision: "1" }, original: { text: "第1夜 22:10", unit: minute, precision: subday }, value: { kind: exact, tick: "63959235000", quantum: "60" } }
      - { anchorId: anc-s02, revision: "1", domain: { workId: work-golden-visual, domainId: main, revision: "1" }, calendar: { calendarId: gregorian, revision: "1" }, original: { text: "第1夜 23:45", unit: minute, precision: subday }, value: { kind: exact, tick: "63959240700", quantum: "60" } }
    plans:
      - { planId: plan-s01, revision: "1", kind: point, at: { anchorId: anc-s01, revision: "1" }, original: { text: "第1夜 22:10", unit: minute, precision: subday }, provenance: { kind: author-plan } }
      - { planId: plan-s02, revision: "1", kind: point, at: { anchorId: anc-s02, revision: "1" }, original: { text: "第1夜 23:45", unit: minute, precision: subday }, provenance: { kind: author-plan } }
relationship_graph: { nodes: [], edges: [] }
storyboard: { shots: [] }
`;
}

export function writeStructureV3Scaffold(projectDir, projectId, now) {
  fs.mkdirSync(path.join(projectDir, 'chapters'), { recursive: true });
  fs.mkdirSync(path.join(projectDir, 'materials/.derived'), { recursive: true });
  const chapters = [
    ['ch01.md', '# 第 1 章 雾起旧港\n\n海雾漫过石阶，沈知言在地下三层掀开逆序值班册。\n'],
    ['ch02.md', '# 第 2 章 钟塔暗契\n\n第三声铜钟提前五分钟落下，陆沉舟在阴影里接过半张通行证。\n'],
    ['ch03.md', '# 第 3 章 灰烬档案\n\n陈守港推来浸水的值班册，编号 07 在煤油灯下泛着浅灰。\n'],
  ];
  for (const [name, body] of chapters) {
    fs.writeFileSync(path.join(projectDir, 'chapters', name), body, 'utf8');
  }
  fs.writeFileSync(path.join(projectDir, 'project.yaml'), buildStructureV3Yaml(projectId, now));
}

export async function captureStructureV3(cdp, opts, theme, shots, helpers) {
  const { openNavByLabel, domAuditExpr, sleep } = helpers;
  const mustWait = async (expr, label, ms = 12000) => {
    if (!(await cdp.waitFor(expr, ms))) {
      const diag = await cdp
        .eval('({ body: (document.body.innerText || "").replace(/\\s+/g, " ").slice(0, 260) })')
        .catch(() => null);
      throw new Error(`Structure v3 timeout waiting for ${label} (${theme}) diag=${j(diag)}`);
    }
  };
  const take = async (name, domFacts) => {
    await sleep(120);
    const audit = await cdp.eval(domAuditExpr);
    const snap = await cdp.screenshot(
      path.join(opts.outDir, `${name}-${theme}.png`),
      opts.minPngBytes,
    );
    shots.push({ page: name, theme, file: snap.file, bytes: snap.bytes, ...audit, domFacts });
    console.error(`[cdp-visual-harness] ${name}/${theme} domFacts=${j(domFacts)}`);
  };

  const click = (sel) => cdp.eval(`document.querySelector(${j(sel)})?.click()`);
  const waitSel = (sel, label = sel) =>
    mustWait(`Boolean(document.querySelector(${j(sel)}))`, label);

  await openNavByLabel(cdp, '结构|Structure');
  await mustWait(
    'Boolean(document.querySelector(\'[data-structure-layout="v3"]\')) && Boolean(document.querySelector(\'[data-testid="stream-score-view"]\'))',
    'stream-score-view',
  );
  const trackFacts = await cdp.eval(
    '({ volumes: document.querySelectorAll("[data-stream-volume]").length, lines: document.querySelectorAll("[data-stream-col-line]").length, convergences: document.querySelectorAll(\'[data-stream-card-kind="convergence"]\').length, continuations: document.querySelectorAll(\'[data-stream-card-kind="continuation"]\').length, echos: document.querySelectorAll(\'[data-stream-card-kind="echo"]\').length })',
  );
  await take('structure-v3-stream-tracks', trackFacts);

  await click('[data-stream-mode="ribbon"]');
  await waitSel('[data-testid="stream-ribbon-view"]', 'stream-ribbon-view');
  await take(
    'structure-v3-stream-ribbon',
    await cdp.eval(
      '({ ribbonVolumes: document.querySelectorAll("[data-ribbon-volume]").length, ribbonCells: document.querySelectorAll("[data-ribbon-cell]").length })',
    ),
  );
  await click('[data-stream-mode="tracks"]');
  await waitSel('[data-testid="stream-score-view"]', 'return-stream-tracks');

  await cdp.eval(
    '(() => { const el = document.querySelector(\'[data-node-id="node-s02"]\') || document.querySelector("[data-node-id]"); el?.click(); })()',
  );
  await waitSel('[data-scene-detail="pane"]', 'scene-detail-pane');
  await take(
    'structure-v3-detail-pane',
    await cdp.eval(
      '({ hasDetailPane: Boolean(document.querySelector(\'[data-scene-detail="pane"]\')), identity: document.querySelector(\'[data-meta="identity"]\')?.textContent || "" })',
    ),
  );
  await click('[data-scene-detail="pane"] [data-action="close"]');
  await sleep(140);
  if (await cdp.eval('Boolean(document.querySelector(\'[data-scene-detail="pane"]\'))')) {
    await cdp.pressEscape();
    await sleep(140);
  }

  await click('[data-action="open-macro-review"]');
  await mustWait(
    'document.querySelector(".structure-v3-macro-drawer-host")?.getAttribute("data-open") === "true"',
    'macro-drawer-open',
  );
  await take(
    'structure-v3-macro-drawer',
    await cdp.eval(
      '({ hostOpen: document.querySelector(".structure-v3-macro-drawer-host")?.getAttribute("data-open"), hasDrawer: Boolean(document.querySelector(\'[data-testid="macro-review-center-drawer"]\')) })',
    ),
  );
  await cdp.pressEscape();
  await sleep(160);
  const macroClosedOk = await cdp.waitFor(
    '(() => { const h = document.querySelector(".structure-v3-macro-drawer-host"); return Boolean(h) && h.getAttribute("data-open") === "false" && h.hasAttribute("inert"); })()',
    3000,
  );
  if (!macroClosedOk) {
    await click(
      '[data-testid="macro-review-center-drawer"] button[aria-label*="关"], [data-testid="macro-review-center-drawer"] [data-action="close"]',
    );
    await sleep(180);
  }
  const macroClosedFacts = await cdp.eval(
    '(() => { const h = document.querySelector(".structure-v3-macro-drawer-host"); return { dataOpen: h?.getAttribute("data-open") ?? null, inertAttr: Boolean(h?.hasAttribute("inert")), inertProp: Boolean(h?.inert) }; })()',
  );
  const macroShot = shots.findLast(
    (s) => s.page === 'structure-v3-macro-drawer' && s.theme === theme,
  );
  if (macroShot) macroShot.domFacts = { ...macroShot.domFacts, closedCheck: macroClosedFacts };

  await click('[data-structure-tab="flow"]');
  await waitSel('[data-testid="emotion-pacing-workbench"]', 'emotion-pacing-workbench');
  const flowFacts = await cdp.eval(
    '({ hasFlowTab: Boolean(document.querySelector(\'[data-testid="flow-workbench-tab"]\')), hasEmotionWorkbench: Boolean(document.querySelector(\'[data-testid="emotion-pacing-workbench"]\')) })',
  );
  await take('structure-v3-flow-workbench', flowFacts);

  await click('[data-testid="flow-subtab-infogap"]');
  await waitSel('[data-testid="info-release-matrix-panel"]', 'info-release-matrix-panel');
  const infoGapFacts = await cdp.eval(
    '({ infoGapEntries: document.querySelectorAll(\'[data-testid^="infogap-edit-"]\').length, hasEvidenceRail: Boolean(document.querySelector(\'[data-testid="cognitive-evidence-rail"]\')) })',
  );
  await take('structure-v3-flow-infogap', infoGapFacts);

  await click('[data-structure-tab="time"]');
  await waitSel('[data-testid="literary-time-tab"]', 'literary-time-tab');
  await take(
    'structure-v3-literary-time',
    await cdp.eval(
      '({ hasCalendarRulesBtn: Boolean(document.querySelector(\'[data-testid="open-calendar-rules-btn"]\')), timeGroupCount: document.querySelectorAll("[data-time-group]").length, hasTier3Group: Boolean(document.querySelector(\'[data-time-group="tier-3"]\')), hasTier2Group: Boolean(document.querySelector(\'[data-time-group="tier-2"]\')) })',
    ),
  );

  await click('[data-structure-tab="promises"]');
  await waitSel('[data-testid="promise-ledger-panel"]', 'promise-ledger-panel');
  await click('[data-testid="pa-subtab-ledger"]');
  await waitSel('[data-testid="promise-ledger-panel"]', 'return-promise-ledger');
  await take(
    'structure-v3-promises-list',
    await cdp.eval(
      '({ promiseRows: document.querySelectorAll(\'[data-testid^="promise-row-"]\').length })',
    ),
  );

  await click('[data-testid="pa-ledger-mode-gantt"]');
  await waitSel('[data-testid="promise-gantt-board"]', 'promise-gantt-board');
  await take(
    'structure-v3-promises-gantt',
    await cdp.eval(
      '({ ganttRows: document.querySelectorAll(\'[data-testid^="promise-gantt-row-"]\').length })',
    ),
  );

  await click('[data-testid="pa-subtab-arcs"]');
  await mustWait(
    'Boolean(document.querySelector(\'[data-testid="character-arcs-section"]\')) && Boolean(document.querySelector(\'[data-testid="story-decisions-section"]\'))',
    'arcs-and-decisions-panel',
  );
  const arcsFacts = await cdp.eval(
    '({ arcCards: document.querySelectorAll(\'[data-testid^="arc-card-"]\').length, hasShenRegressions: Boolean(document.querySelector(\'[data-testid="arc-regressions-char-shen"]\')), hasLuRegressions: Boolean(document.querySelector(\'[data-testid="arc-regressions-char-lu"]\')), decisions: document.querySelectorAll(\'[data-testid^="adr-row-"]\').length })',
  );
  await take('structure-v3-arcs-decisions', arcsFacts);
}
