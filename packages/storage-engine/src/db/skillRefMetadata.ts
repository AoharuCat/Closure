/**
 * Static metadata catalog for bundled skill `references/*.md` files indexed
 * read-only by `search_craft` (`skillref:` namespace).
 *
 * Extracted as a pure leaf module so `craftKbPaths.ts` stays well under its
 * architecture line ceiling with zero main-process import cycles.
 */

export const CRAFT_SEARCHABLE_SKILL_IDS = [
  'character-naming',
  'narrative-depth-architect',
  'scene-storycraft-director',
  'character-craft-architect',
  'screenwriting-craft',
  'opening-three-chapters-optimizer',
] as const;

export type CraftSearchableSkillId = (typeof CRAFT_SEARCHABLE_SKILL_IDS)[number];

export interface SkillRefMetadataRule {
  readonly craftType: string;
  readonly tags: readonly string[];
}

const skillRefMeta = (craftType: string, csv: string): SkillRefMetadataRule => ({
  craftType,
  tags: csv.split('|'),
});

export const SKILL_REF_DEFAULT_META: Readonly<
  Record<CraftSearchableSkillId, SkillRefMetadataRule>
> = {
  'character-naming': skillRefMeta(
    'character',
    'character-naming|角色命名|防撞名|语源命名|namingProfile',
  ),
  'narrative-depth-architect': skillRefMeta(
    'pattern',
    'narrative-depth-architect|宏大叙事|深层母题',
  ),
  'scene-storycraft-director': skillRefMeta(
    'qiaoduan',
    'scene-storycraft-director|叙事演出|群像调度',
  ),
  'character-craft-architect': skillRefMeta(
    'character',
    'character-craft-architect|角色魂骨|三层剥洋葱|三锚点白描|待机微动作|主角镜像',
  ),
  'screenwriting-craft': skillRefMeta(
    'pattern',
    'screenwriting-craft|编剧思维|戏剧设计|创作观|箱书|单场极性|同题三景',
  ),
  'opening-three-chapters-optimizer': skillRefMeta(
    'jiezou',
    'opening-three-chapters-optimizer|黄金三章|开篇公式|通用范本|双拍复合|关系磁极|Opening Arena|容量标尺|换地图',
  ),
};

export const SKILL_REF_FILE_META: Readonly<Record<string, SkillRefMetadataRule>> = {
  'character-naming/anti-cliche-and-audit-checklist.md': skillRefMeta(
    'character',
    'character-naming|角色命名|防撞名|反AI味|排雷清单|nameAudit|五维防撞|namingProfile|safe_entity_rename',
  ),
  'character-naming/classical-cn-and-global-etymology.md': skillRefMeta(
    'character',
    'character-naming|角色命名|语源命名|古典词池|楚辞|诗经|多语系正字法|外文命名',
  ),
  'character-naming/cultural-prism-and-closed-sets.md': skillRefMeta(
    'character',
    'character-naming|角色命名|文化棱镜|封闭序列集|四层身份|阶梯华丽度|称谓矩阵|衍生命名',
  ),
  'character-naming/evolution-awakening-and-occult.md': skillRefMeta(
    'character',
    'character-naming|角色命名|学科语义网|觉醒改名|神秘学展品|异化度光谱|心境后缀',
  ),
  'character-naming/intimate-tonal-and-containment.md': skillRefMeta(
    'character',
    'character-naming|角色命名|声调亲密学|写实都市烟火气|收容钢印|破例编号|平仄声调',
  ),
  'character-naming/tactical-dual-track-and-surnames.md': skillRefMeta(
    'character',
    'character-naming|角色命名|战术双轨|母语正字法|岁兽神嗣|华夏姓氏|名与字|弃名删除线',
  ),
  'screenwriting-craft/01-conception-and-premise.md': skillRefMeta(
    'pattern',
    'screenwriting-craft|六大创作观|创作观|EP11|EP15|EP21|意短情长|包装后置|Premise|表达光源',
  ),
  'screenwriting-craft/02-character-bone-and-arc.md': skillRefMeta(
    'character',
    'screenwriting-craft|人物骨相|三骨相|四格弧|Want与Need|强反派镜像|戏剧缺陷|称呼矩阵',
  ),
  'screenwriting-craft/03-box-script-and-pacing.md': skillRefMeta(
    'jiezou',
    'screenwriting-craft|箱书|boxScriptBudget|双重点详略|多尺度切镜|EP12|EP13|EP14|换地图因果桥',
  ),
  'screenwriting-craft/04-scene-polarity-and-scenario.md': skillRefMeta(
    'qiaoduan',
    'screenwriting-craft|单场极性|极性反转|同题三景|3x3取景|晚进早出|Goal与Obstacle|冲突引擎',
  ),
  'screenwriting-craft/05-staging-subtext-and-rhythm.md': skillRefMeta(
    'qiaoduan',
    'screenwriting-craft|潜台词|舞台调度|EP18|EP19|EP20|EP22|表演动机|三感节奏|以垫为主',
  ),
  'screenwriting-craft/06-three-pass-and-anti-script-flavor.md': skillRefMeta(
    'pattern',
    'screenwriting-craft|去剧本腔|三遍分轨|卡文急救|改稿自检|编剧室',
  ),
  'narrative-depth-architect/world-axiom-and-paradox.md': skillRefMeta(
    'liliang',
    'narrative-depth-architect|创世公理|同源悖论|同源灾变悖论|能源即绝症|三方阶层|多文明箱庭|世界观',
  ),
  'narrative-depth-architect/antagonist-dialectic-and-mirror.md': skillRefMeta(
    'character',
    'narrative-depth-architect|反派辩证法|反派80-20|反派80/20|80/20压测|三阶异端救世|宿敌镜像|Meta-Shift|界面劫持',
  ),
  'narrative-depth-architect/long-serial-topologies-and-tricks.md': skillRefMeta(
    'pattern',
    'narrative-depth-architect|六大拓扑|抗膨胀拓扑|百万字结构|五幕双轨|公平反转|流派轮换|多战线棋盘',
  ),
  'narrative-depth-architect/philosophical-crucible-metaphors.md': skillRefMeta(
    'pattern',
    'narrative-depth-architect|哲学母题|二维哲学坐标系|五大思想实验|反说教|微物高潮|微物破局|萨赫蛋糕|称谓改换',
  ),
  'scene-storycraft-director/protagonist-gravity-and-cast.md': skillRefMeta(
    'character',
    'scene-storycraft-director|主角去摄像头化|主角引力场|三重义务|唯一因果钥匙|泛用羁绊漏斗|单章立人设|三千字立人设|凡人常识锚点|群像平衡',
  ),
  'scene-storycraft-director/polyphonic-dialogue-and-climax.md': skillRefMeta(
    'qiaoduan',
    'scene-storycraft-director|甲提乙附|复调对白|复调微转折|对白去AI味|冲突带设定|专属隐喻词库|微光蓄水|微物高潮|微物引爆|萨赫蛋糕',
  ),
  'scene-storycraft-director/five-relic-lore-and-blueprint.md': skillRefMeta(
    'qiaoduan',
    'scene-storycraft-director|五维残卷|五维器物残卷|圣遗物五维|卷首语|花羽沙杯冠|成稿自检|废稿陷阱|蓝图映射',
  ),
  'character-craft-architect/three-layer-persona-and-power.md': skillRefMeta(
    'character',
    'character-craft-architect|角色魂骨|三层剥洋葱|社交假面|socialMask|假面裂隙|三次剥壳|创伤异能同构|创伤即异能|偏执放大律|理智越界',
  ),
  'character-craft-architect/visual-prose-and-idles.md': skillRefMeta(
    'character',
    'character-craft-architect|三锚点白描|150字白描|去颜值套话|非对称服饰|解剖学印记|反讽私物|ironicProp|待机微动作|三态待机微动作|idleActions',
  ),
  'character-craft-architect/mirror-matrix-and-archetype-mashup.md': skillRefMeta(
    'character',
    'character-craft-architect|风土生人|16选1|原型错位|错位转职|dramaticMisalignment|主角镜像|主角镜像折射|防撞味|双人对照组|Foil Pairs',
  ),
  'opening-three-chapters-optimizer/01-meta-formula-and-diagnostics.md': skillRefMeta(
    'jiezou',
    'opening-three-chapters-optimizer|黄金三章|开篇公式|跨题材通用公式|元公式|开篇诊断|新人签约|newbie_contract|第一桶金|四维诊断',
  ),
  'opening-three-chapters-optimizer/02-five-universal-archetype-templates.md': skillRefMeta(
    'jiezou',
    'opening-three-chapters-optimizer|黄金三章|通用范本|五套范本|开篇公式|横向对照|关系磁极|双拍复合|日常反差|文学留白',
  ),
  'opening-three-chapters-optimizer/03-composite-blending-and-opening-arena.md': skillRefMeta(
    'jiezou',
    'opening-three-chapters-optimizer|黄金三章|双拍复合|复合题材|关系磁极|Opening Arena|开篇竞技场|多方案比稿|表层日常暗线异常',
  ),
  'opening-three-chapters-optimizer/04-long-serial-capacity-and-map-bridge.md': skillRefMeta(
    'jiezou',
    'opening-three-chapters-optimizer|黄金三章|容量标尺|换地图|前埋网状因果法|长篇开局|50升级点|中观单元|续篇桥接',
  ),
};
