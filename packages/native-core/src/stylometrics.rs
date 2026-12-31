use std::borrow::Cow;
use std::sync::OnceLock;

use aho_corasick::{AhoCorasick, AhoCorasickBuilder, MatchKind};
use napi_derive::napi;
use regex::{Regex, RegexBuilder, RegexSet, RegexSetBuilder};
use rustc_hash::{FxHashMap, FxHashSet};

use crate::radar::zh_word_segmenter;
use crate::utf16::{str_utf16_len, truncate_utf16_with_ellipsis};

const EP22_PSEUDO_TRANSITION_HINT: &str = "删去旁白式伪进展宣告，改用 EP22 三感范式之一：①三要素切入（借环境声/路人动作立情景空出主角位）；②强情绪砸场（用精准踩拍的强台词或具体动作直接掀开转折）；③定论吐槽做结（以斩钉截铁金句或犀利吐槽自然切段）。";

// ── Public N-API Types ──

#[napi(object)]
#[derive(Clone, Debug)]
pub struct AiSlopParagraphSpan {
    pub paragraph_id: String,
    pub paragraph_index: u32,
    pub start: u32,
    pub end: u32,
    pub line: u32,
    pub text: String,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct SentenceBurstinessMetrics {
    pub sentence_count: u32,
    pub mean_length: f64,
    pub std_dev: f64,
    pub cv: f64,
    pub mean_adjacent_jump: f64,
    pub max_jump: f64,
    pub short_sentence_ratio: f64,
    pub long_sentence_ratio: f64,
    pub uniform_medium_run_count: u32,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct LexicalDiversityMetrics {
    pub mtld: f64,
    pub mtld_forward: f64,
    pub mtld_backward: f64,
    pub ttr: f64,
    pub token_count: u32,
    pub unique_token_count: u32,
    pub language_profile: String,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct ModifierLoadMetrics {
    pub verb_count: u32,
    pub modifier_count: u32,
    pub modifier_to_verb_ratio: f64,
    pub purple_modifier_stack_hits: u32,
    pub purple_modifier_samples: Vec<String>,
    pub purple_prose_risk_score: u32,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct ParagraphTailSummaryMetrics {
    pub paragraph_count: u32,
    pub summary_tail_hits: u32,
    pub summary_tail_ratio: f64,
    pub samples: Vec<String>,
    pub paragraph_ids: Vec<String>,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct DirectEmotionLabelMetrics {
    pub hits: u32,
    pub per_kilo: f64,
    pub samples: Vec<String>,
    pub paragraph_ids: Vec<String>,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct LightSourceProjectionProfile {
    pub distribution: String,
    pub intensity: String,
    pub paragraph_ending_tendency: String,
    pub primary_orientation: String,
    pub projected_impression: String,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct TriadBalanceShares {
    pub dialogue: f64,
    pub description: f64,
    pub interiority: f64,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct DialogueDescClusterProfile {
    pub score: f64,
    pub alternation_rate: f64,
    pub cluster_count: u32,
    pub single_line_emphasis_count: u32,
    pub pattern: String,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct DialogueLengthAsymmetryShiftMetrics {
    pub detected: bool,
    pub max_length_ratio: f64,
    pub shift_paragraph_ids: Vec<String>,
    pub summary: String,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct ClauseNodeWaveProfile {
    pub clause_node_avg: f64,
    pub anaerobic_closeup_count: u32,
    pub dense_short_burst_count: u32,
    pub has_wave_contrast: bool,
    pub anaerobic_paragraph_ids: Vec<String>,
    pub dense_burst_paragraph_ids: Vec<String>,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct EmotionalPunctuationCounts {
    pub dunhao: u32,
    pub ellipsis: u32,
    pub exclamation: u32,
    pub question: u32,
    pub em_dash: u32,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct EmotionalPunctuationDensityMetrics {
    pub per_kilo: f64,
    pub total_hits: u32,
    pub counts: EmotionalPunctuationCounts,
    pub restrained_style_exempt: bool,
    pub alert: bool,
    pub note: Option<String>,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct ScreenwritingProseScalesReport {
    pub pov_pronoun_pullback_rate: f64,
    pub pov_pullback_hits: u32,
    pub subjective_paragraph_count: u32,
    pub pov_pullback_paragraph_ids: Vec<String>,
    pub pov_pullback_samples: Vec<String>,
    pub dialogue_description_tug_count: u32,
    pub dialogue_description_tug_paragraph_ids: Vec<String>,
    pub static_exposition_stall_ratio: f64,
    pub static_exposition_chars: u32,
    pub longest_static_run_chars: u32,
    pub static_stall_paragraph_ids: Vec<String>,
    pub triad_uniformity_score: f64,
    pub uniform_cadence_warning: bool,
    pub triad_shares: TriadBalanceShares,
    pub light_source_profile: LightSourceProjectionProfile,
    pub dialogue_desc_cluster_score: f64,
    pub dialogue_desc_cluster_profile: DialogueDescClusterProfile,
    pub dialogue_length_asymmetry_shift: DialogueLengthAsymmetryShiftMetrics,
    pub clause_node_wave_profile: ClauseNodeWaveProfile,
    pub emotional_punctuation_density: EmotionalPunctuationDensityMetrics,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct LiteraryStylometricsReport {
    pub visible_chars: u32,
    pub burstiness: SentenceBurstinessMetrics,
    pub lexical_diversity: LexicalDiversityMetrics,
    pub modifier_load: ModifierLoadMetrics,
    pub paragraph_tail_summary: ParagraphTailSummaryMetrics,
    pub direct_emotion_labels: DirectEmotionLabelMetrics,
    pub cliche_density_per_kilo: f64,
    pub ai_slop_composite_penalty: f64,
    pub purple_prose_penalty: f64,
    pub archetype_hint: String,
    pub signals: Vec<String>,
    pub screenwriting_scales: ScreenwritingProseScalesReport,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct AiSlopDimensionScore {
    pub dimension: String,
    pub label: String,
    pub score: u32,
    pub level: String,
    pub hits: u32,
    pub per_kilo: f64,
    pub samples: Vec<String>,
    pub paragraph_ids: Vec<String>,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct AiSlopSixDimensions {
    pub cliche_density: AiSlopDimensionScore,
    pub parallelism_overload: AiSlopDimensionScore,
    pub abstract_adjectives: AiSlopDimensionScore,
    pub sentence_entropy: AiSlopDimensionScore,
    pub preachy_ending: AiSlopDimensionScore,
    pub dialogue_tag_monotony: AiSlopDimensionScore,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct AiSlopFirstLines {
    pub cliche_density: u32,
    pub parallelism_overload: u32,
    pub abstract_adjectives: u32,
    pub sentence_entropy: u32,
    pub preachy_ending: u32,
    pub dialogue_tag_monotony: u32,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct PseudoTransitionHit {
    pub paragraph_id: String,
    pub line: u32,
    pub matched_phrase: String,
    pub rewrite_hint: String,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct PseudoTransitionFormulaReport {
    pub detected: bool,
    pub hits: Vec<PseudoTransitionHit>,
    pub paragraph_ids: Vec<String>,
    pub samples: Vec<String>,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct CrossChapterEightGramReport {
    pub checked: bool,
    pub overlap_ratio: f64,
    pub matched_grams: u32,
    pub total_current_grams: u32,
    pub sample_phrases: Vec<String>,
}

#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct ScreenwritingProseScalesOptions {
    pub known_character_names: Option<Vec<String>>,
    pub language: Option<String>,
    pub expression_light: Option<String>,
    pub cadence_projection: Option<String>,
}

#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct LiteraryStylometricsOptions {
    pub ignore_terms: Option<Vec<String>>,
    pub respect_dialogue_mask: Option<bool>,
    pub known_character_names: Option<Vec<String>>,
    pub expression_light: Option<String>,
    pub cadence_projection: Option<String>,
}

#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct PseudoTransitionOptions {
    pub ignore_terms: Option<Vec<String>>,
    pub respect_dialogue_mask: Option<bool>,
}

#[napi(object)]
#[derive(Clone, Debug, Default)]
pub struct FusedProseScanOptions {
    pub ignore_terms: Option<Vec<String>>,
    pub respect_dialogue_mask: Option<bool>,
    pub previous_chapter_text: Option<String>,
    pub known_character_names: Option<Vec<String>>,
    pub expression_light: Option<String>,
    pub cadence_projection: Option<String>,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct FusedProseScanResult {
    pub visible_chars: u32,
    pub paragraph_count: u32,
    pub overall_score: u32,
    pub severity: String,
    pub dimensions: AiSlopSixDimensions,
    pub first_lines: AiSlopFirstLines,
    pub flagged_paragraph_ids: Vec<String>,
    pub literary_stylometrics: LiteraryStylometricsReport,
    pub pseudo_transition_formula: PseudoTransitionFormulaReport,
    pub cross_chapter_eight_gram: Option<CrossChapterEightGramReport>,
}

#[napi(object)]
#[derive(Clone, Debug)]
pub struct AlignedRhythmUnitExcerpt {
    pub excerpt: String,
    pub start_offset: u32,
    pub end_offset: u32,
    pub expanded_to_unit_boundary: bool,
}

// ── Static Pre-Compiled Matchers (Zero Per-Call RegExp Compilation) ──

struct RegexGroup {
    set: RegexSet,
    res: Vec<Regex>,
}

impl RegexGroup {
    fn new(patterns: &[(&str, bool)]) -> Self {
        let mut set_pats = Vec::with_capacity(patterns.len());
        let mut res = Vec::with_capacity(patterns.len());
        for &(pat, ci) in patterns {
            if ci {
                set_pats.push(format!("(?i:{pat})"));
                res.push(RegexBuilder::new(pat).case_insensitive(true).build().unwrap());
            } else {
                set_pats.push(pat.to_string());
                res.push(Regex::new(pat).unwrap());
            }
        }
        let set = RegexSetBuilder::new(&set_pats).build().unwrap();
        Self { set, res }
    }
}

struct ProseMatchers {
    cliche_ac: AhoCorasick,
    parallelism: RegexGroup,
    abstract_adj: RegexGroup,
    preachy_end: RegexGroup,
    pseudo_trans: RegexGroup,
    dialogue_tag_re: Regex,

    purple_zh_ac: AhoCorasick,
    purple_zh_extra_re: Regex,
    purple_en_re: Regex,
    zh_mod_stack_re: Regex,
    en_mod_re: Regex,
    zh_concrete_verb_ac: AhoCorasick,
    en_action_verb_re: Regex,
    tail_summary: RegexGroup,
    direct_emotion: RegexGroup,
    cliche_and_parallel_extra: RegexGroup,

    // Screenwriting scales
    dialogue_quote_re: Regex,
    subjective_pov_zh_ac: AhoCorasick,
    subjective_pov_en_re: Regex,
    interior_zh_ac: AhoCorasick,
    interior_en_re: Regex,
    exposition_zh_ac: AhoCorasick,
    exposition_en_re: Regex,
    screen_action_zh_ac: AhoCorasick,
    screen_action_en_re: Regex,
    high_intensity_zh_ac: AhoCorasick,
    high_intensity_en_re: Regex,
    restrained_zh_ac: AhoCorasick,
    restrained_en_re: Regex,
    panoramic_zh_ac: AhoCorasick,
    panoramic_en_re: Regex,
    pronoun_start_re: Regex,
    infer_name_re: Regex,
    scene_break_re: Regex,
    continuation_start_re: Regex,
    new_unit_open_re: Regex,
    closing_sense_re: Regex,
    ellipsis_re: Regex,
    em_dash_re: Regex,
}

#[inline]
fn has_ascii_alpha(s: &str) -> bool {
    s.bytes().any(|b| b.is_ascii_alphabetic())
}

fn ac_leftmost(patterns: &[&str]) -> AhoCorasick {
    AhoCorasickBuilder::new()
        .match_kind(MatchKind::LeftmostFirst)
        .build(patterns)
        .unwrap()
}

fn rx(pat: &str) -> Regex {
    Regex::new(pat).unwrap()
}

fn rxi(pat: &str) -> Regex {
    RegexBuilder::new(pat).case_insensitive(true).build().unwrap()
}

fn matchers() -> &'static ProseMatchers {
    static M: OnceLock<ProseMatchers> = OnceLock::new();
    M.get_or_init(|| ProseMatchers {
        cliche_ac: ac_leftmost(&[
            "空气仿佛凝固", "时间仿佛静止", "死一般的寂静", "眼中闪过一丝", "眼底闪过一抹",
            "唇角勾起一抹", "嘴角勾起一抹", "瞳孔猛地一缩", "倒吸一口凉气", "如遭雷击",
            "五味杂陈", "百感交集", "掀起了惊涛骇浪", "命运的齿轮", "空气中弥漫着",
            "一阵寒意从脚底", "不由自主地", "仿佛在诉说着", "无声地诉说着", "这一刻，",
        ]),
        parallelism: RegexGroup::new(&[
            (r"不是[^，。！？\n]{1,24}，而是[^，。！？\n]{1,24}", false),
            (r"既[^，。！？\n]{1,18}，又[^，。！？\n]{1,18}，(?:更|还)[^，。！？\n]{1,18}", false),
            (r"没有[^，。！？\n]{1,14}，没有[^，。！？\n]{1,14}，(?:只有|也没有)[^，。！？\n]{1,18}", false),
            (r"有的[^，。！？\n]{1,14}，有的[^，。！？\n]{1,14}，有的[^，。！？\n]{1,14}", false),
            (r"仿佛[^，。！？\n]{1,16}，又仿佛[^，。！？\n]{1,16}", false),
            (r"一[边面][^，。！？\n]{1,16}，一[边面][^，。！？\n]{1,16}", false),
        ]),
        abstract_adj: RegexGroup::new(&[
            (r"难以言喻|无法形容|不可名状|复杂的情绪|一种说不清道不明的", false),
            (r"莫名的(?:情绪|感觉|悸动|压迫|哀伤|恐惧)", false),
            (r"深深地(?:震撼|触动|烙印|刺痛)", false),
            (r"无比(?:震撼|震惊|沉重|压抑|复杂|荒诞)", false),
            (r"极致的(?:压迫|冷静|温柔|恐惧|痛苦)", false),
            (r"某种无形的(?:力量|压力|契约|枷锁)", false),
            (r"深沉而(?:压抑|克制|冰冷|复杂)", false),
            (r"淡淡的(?:忧伤|笑意|寒意|哀愁|疏离)", false),
        ]),
        preachy_end: RegexGroup::new(&[
            (r"(?:然而|但是|可是)?[^。！？\n]{0,20}(?:一切才刚刚开始|真正的考验才刚刚开始|风暴才刚刚拉开序幕|序幕才刚刚拉开)[。！]?$", false),
            (r"(?:他|她|他们|众人)并不知道[，,][^。！？\n]{4,40}[。！]?$", false),
            (r"(?:殊不知|却不知)[，,][^。！？\n]{4,40}[。！]?$", false),
            (r"(?:也许|或许|原来)[，,]?(?:这就是|这正是)[^。！？\n]{4,36}(?:代价|命运|成长|意义|真相)[。！]?$", false),
            (r"这一刻[^。！？\n]{2,32}(?:彻底明白|终于懂得|注定改变)[。！]?$", false),
            (r"属于[^。！？\n]{1,16}的(?:时代|篇章|故事|命运)[^。！？\n]{0,16}(?:开始了|落下了帷幕|就此改写)[。！]?$", false),
        ]),
        pseudo_trans: RegexGroup::new(&[
            (r"气氛(?:陡然|骤然|瞬间|一下子|顿时|一时|忽然|突然)(?:一变|凝固|凝重|剑拔弩张|紧张起来|僵住|沉了下来|冷了下来|压抑起来)", false),
            (r"场中气氛(?:骤然|陡然|瞬间|顿时|一时)(?:一变|凝重|紧张|剑拔弩张|凝固)", false),
            (r"空气(?:仿佛|似乎|瞬间|顿时|一下子)(?:凝固|凝滞|静止|沉重|结冰|焦灼)(?:了)?", false),
            (r"四周(?:瞬间|顿时|一下子)(?:安静下来|寂静下来|鸦雀无声|气氛凝重)", false),
            (r"场面(?:一度|瞬间|顿时|陡然)(?:失控|陷入僵局|陷入死寂|变得紧张|剑拔弩张)", false),
            (r"局势(?:陡然|骤然|瞬间|顿时)(?:逆转|紧张起来|一变)", false),
            (r"剑拔弩张的气氛(?:瞬间|顿时|迅速)?(?:蔓延|笼罩|弥漫)", false),
            (r"(?-u:\b)the (?:atmosphere|air) (?:suddenly |instantly )?(?:shifted|changed|froze|grew (?:tense|heavy|thick)|seemed to freeze)(?-u:\b)", true),
        ]),
        dialogue_tag_re: rx(
            r"(?:[”」』])\s*[^，。！？\n]{0,12}?(说道|问道|答道|笑道|冷笑道|淡声道|沉声道|轻声道|低声道|开口道|缓缓道|淡淡地说|冷冷地说|轻声说|低声说|说道：|问道：)",
        ),
        purple_zh_ac: ac_leftmost(&[
            "璀璨夺目", "流光溢彩", "美轮美奂", "如梦似幻", "恍若隔世", "金碧辉煌", "气势磅礴",
            "荡气回肠", "波澜壮阔", "光影交错", "斑驳陆离", "星河倾泻", "命运交织", "灵魂深处",
            "血脉偾张", "刻骨铭心", "痛彻心扉", "肝肠寸断", "撕心裂肺", "如痴如醉", "倾国倾城",
            "绝世无双", "惊艳绝伦", "鬼斧神工", "氤氲缭绕", "熠熠生辉", "浩瀚无垠", "幽深静谧",
            "缥缈虚无", "绚丽多彩", "凄美动人", "沧桑厚重", "璀璨星河", "无尽深渊", "沧海桑田",
            "风起云涌", "宛如星辰", "仿佛天籁", "史诗般", "宿命般", "交响曲般", "诗意般",
        ]),
        purple_zh_extra_re: rx(r"华丽而(?:凄美|哀伤|冰冷|宏大|繁复)|瑰丽而(?:诡谲|虚幻|壮阔|绝望)"),
        purple_en_re: rxi(r"(?-u:\b)(?:ethereal|luminous|resplendent|cacophony|symphony|tapestry|kaleidoscope|labyrinthine|ineffable|mellifluous|shimmering|gossamer|glistening|iridescent|opalescent|transcendent|halcyon|gilded|velvety|ephemeral|melancholic|phantasmagoria)(?-u:\b)"),
        zh_mod_stack_re: rx(
            r"(?:[\u4e00-\u9fff]{2,5}的){2,}|(?:[\u4e00-\u9fff]{2,4}地){2,}|[\u4e00-\u9fff]{2,4}的[\u4e00-\u9fff]{1,4}而[\u4e00-\u9fff]{2,4}的",
        ),
        en_mod_re: rxi(
            r"(?-u:\b)(?:[a-z]{4,}ly|very|utterly|deeply|profoundly|incredibly|remarkably|extraordinarily|breathtakingly|exquisitely|hauntingly|magnificently|dramatically|overwhelmingly|unbearably|vividly|endlessly|eternally)(?-u:\b)",
        ),
        zh_concrete_verb_ac: ac_leftmost(&[
            "走", "跑", "站", "坐", "躺", "抓", "握", "捏", "推", "拉", "拽", "抬", "低", "转",
            "看", "盯", "望", "扫", "听", "闻", "咬", "吞", "吐", "喝", "吃", "倒", "泼", "摔",
            "砸", "敲", "拍", "按", "点", "划", "割", "劈", "刺", "挡", "退", "冲", "跃", "落",
            "停", "收", "放", "递", "接", "掏", "摸", "擦", "拧", "折", "撕", "扯", "掀", "推开",
            "合上", "关上", "打开", "踩", "踏", "迈", "弯", "伸", "缩", "抽", "拔", "扣", "锁",
            "解", "系", "披", "脱", "穿", "塞", "扔", "抛", "捡", "举", "扛", "背", "抱", "扶",
            "按住", "摁", "甩", "拨", "翻", "写", "画", "刻", "烧", "熄", "亮", "响", "震", "颤",
            "滴", "流", "涌", "飘", "吹", "刮", "淋", "浸", "沉", "浮", "裂", "碎", "断", "折断",
            "卡住", "滑落",
        ]),
        en_action_verb_re: rxi(
            r"(?-u:\b)(?:walked|ran|stood|sat|grabbed|held|pushed|pulled|lifted|turned|looked|stared|watched|heard|bit|drank|poured|slammed|knocked|pressed|cut|stepped|dropped|stopped|picked|reached|wiped|locked|opened|closed|threw|caught|struck|shook|bent|leaned|slid|cracked|snapped|walk|run|stand|sit|grab|hold|push|pull|lift|turn|look|stare|watch|hear|bite|drink|pour|slam|knock|press|cut|step|drop|stop|pick|reach|wipe|lock|open|close|throw|catch|strike|shake|bend|lean|slide|crack|snap)(?-u:\b)",
        ),
        tail_summary: RegexGroup::new(&[
            (r"(?:然而|但是|可是)?[^。！？\n]{0,20}(?:一切才刚刚开始|真正的考验才刚刚开始|风暴才刚刚拉开序幕|序幕才刚刚拉开)[。！]?$", false),
            (r"(?:他|她|他们|众人)并不知道[，,][^。！？\n]{4,40}[。！]?$", false),
            (r"(?:殊不知|却不知)[，,][^。！？\n]{4,40}[。！]?$", false),
            (r"(?:也许|或许|原来)[，,]?(?:这就是|这正是)[^。！？\n]{4,36}(?:代价|命运|成长|意义|真相)[。！]?$", false),
            (r"这一刻[^。！？\n]{2,32}(?:彻底明白|终于懂得|注定改变)[。！]?$", false),
            (r"属于[^。！？\n]{1,16}的(?:时代|篇章|故事|命运)[^。！？\n]{0,16}(?:开始了|落下了帷幕|就此改写)[。！]?$", false),
            (r"(?:总而言之|归根结底|说到底|换句话说)[，,][^。！？\n]{3,48}[。！]?$", false),
            (r"(?:没有人|谁也无法|无人)(?:知道|预料|明白)[^。！？\n]{2,40}(?:未来|代价|明天|风暴|结局|命运)[。！]?$", false),
            (r"(?:时间|历史|岁月)(?:会证明|的车轮|终将)[^。！？\n]{2,36}[。！]?$", false),
            (r"在那一(?:刻|瞬间)[，,]?[^。！？\n]{2,36}(?:永恒|铭刻|注定|改变|醒悟|明白)[。！]?$", false),
            (r"(?:这就是|这正是|或许这便是)[^。！？\n]{2,36}(?:真谛|宿命|铁律|残酷|答案|起点|终点)[。！]?$", false),
            (r"(?:命运的齿轮|时代的风暴|漫长的长夜)[^。！？\n]{0,28}(?:悄然|缓缓|正式)?(?:转动|拉开|降临|开始)[。！]?$", false),
            (r"(?:little did (?:he|she|they) know|in that moment[,\s]+(?:he|she|they) (?:realized|understood)|perhaps this was (?:the true meaning|what it meant)|the gears of (?:fate|destiny)|it was only the beginning|a stark reminder that|a testament to|would never be the same)[^.!?\n]{0,60}[.!?]?$", true),
        ]),
        direct_emotion: RegexGroup::new(&[
            (r"(?:感到|觉得|心头涌起|涌上心头|油然而生|充斥着|弥漫着|笼罩着|蔓延开来)[^，。！？\n]{0,12}(?:悲伤|恐惧|愤怒|绝望|喜悦|孤独|空虚|愧疚|震惊|不安|焦虑|委屈|痛苦|恨意|感动|欣慰|失落|无力|迷茫|哀愁)", false),
            (r"(?:一阵|一股|一种)(?:难以言喻的|无法形容的|莫名的|强烈的|深沉的|冰冷的|无名的|奇异的)?(?:悲伤|恐惧|愤怒|绝望|喜悦|孤独|空虚|愧疚|震惊|不安|焦虑|痛苦|寒意|暖流|无力感|窒息感|失落感|压迫感)", false),
            (r"内心(?:充满|涌起|泛起|翻涌着|五味杂陈|百感交集|波澜起伏|无比复杂|掀起)", false),
            (r"心里(?:一阵|涌起|泛起|满是|十分|格外)(?:发酸|发寒|发紧|悲凉|慌乱|害怕|愤怒|委屈|失落|空落落)", false),
            (r"(?-u:\b)(?:felt a (?:wave|surge|pang|rush|sense) of (?:[a-z]+\s+){0,2}(?:sadness|fear|anger|dread|despair|grief|loneliness|guilt|relief|joy|melancholy)|overwhelmed by (?:[a-z]+\s+){0,2}(?:emotion|grief|fear|sadness|despair)|an? (?:indescribable|ineffable|unspoken|overwhelming) (?:sense of )?(?:sadness|dread|fear|melancholy|loneliness))(?-u:\b)", true),
        ]),
        cliche_and_parallel_extra: RegexGroup::new(&[
            (r"不是[^，。！？\n]{1,24}，而是[^，。！？\n]{1,24}", false),
            (r"既[^，。！？\n]{1,18}，又[^，。！？\n]{1,18}，(?:更|还)[^，。！？\n]{1,18}", false),
            (r"没有[^，。！？\n]{1,14}，没有[^，。！？\n]{1,14}，(?:只有|也没有)[^，。！？\n]{1,18}", false),
            (r"仿佛[^，。！？\n]{1,16}，又仿佛[^，。！？\n]{1,16}", false),
            (r"(?-u:\b)(?:a testament to|tapestry of|symphony of|dance of shadows|time seemed to (?:freeze|stand still)|air grew (?:thick|heavy)|shiver down (?:his|her|their) spine|weight of the world|unspoken truth|deafening silence|delicate balance)(?-u:\b)", true),
        ]),
        dialogue_quote_re: rx("“[^”\\n]*”|「[^」\\n]*」|『[^』\\n]*』|\"[^\"\\n]{2,}\""),
        subjective_pov_zh_ac: ac_leftmost(&[
            "心想", "暗想", "心头", "心底", "心里", "觉得", "感到", "意识到", "想起", "恍然",
            "明白", "视线", "目光", "眼神", "耳边", "喉咙", "胸口", "心跳", "呼吸", "眼前",
            "脑海", "忍不住", "暗自", "不由得", "仿佛", "似乎", "偏偏", "难道", "居然", "竟然",
        ]),
        subjective_pov_en_re: rxi(
            r"(?-u:\b)(?:thought|felt|realized|noticed|wondered|knew|remembered|stared|sensed|heart|breath)(?-u:\b)",
        ),
        interior_zh_ac: ac_leftmost(&[
            "心想", "暗想", "心头", "心底", "心里", "觉得", "感到", "意识到", "想起", "明白",
            "思忖", "盘算", "暗道", "暗自", "猜测", "怀疑", "犹豫", "后悔", "愧疚", "慌乱",
            "焦躁", "庆幸", "心虚", "脑海里", "仿佛", "似乎", "难道", "毕竟", "其实", "只怕",
            "恐怕",
        ]),
        interior_en_re: rxi(
            r"(?-u:\b)(?:thought|felt|wondered|realized|knew|feared|hoped|remembered|doubted|silently|inside)(?-u:\b)",
        ),
        exposition_zh_ac: ac_leftmost(&[
            "因为", "所以", "其实", "事实上", "所谓", "原本", "一直以来", "众所周知", "换句话说",
            "也就是说", "要知道", "毕竟", "本质上", "历来", "自古以来", "通常情况下", "简单来说",
            "不仅如此", "除此之外", "归根结底", "总而言之", "正因如此", "根据规定", "按照惯例",
        ]),
        exposition_en_re: rxi(
            r"(?-u:\b)(?:because|actually|in fact|historically|essentially|traditionally|meanwhile|furthermore|therefore|moreover|in other words)(?-u:\b)",
        ),
        screen_action_zh_ac: ac_leftmost(&[
            "推开", "推过去", "合上", "关上", "打开", "起身", "转身", "迈步", "点头", "摇头",
            "挥手", "举杯", "合拢", "按住", "摁住", "放下", "拉起", "抽出", "拔出", "踢开",
            "踹开", "摔在", "砸在", "拍在", "敲响", "拧紧", "折断", "撕碎", "扯下", "掀开",
            "踩住", "跨过", "跨进", "弯腰", "伸手", "缩回", "摸出", "掏出", "擦去", "扣上",
            "扣住", "扣在", "锁上", "解开", "披上", "脱下", "摘下", "塞进", "扔进", "捡起",
            "扛起", "扶住", "拨亮", "拨旺", "挂在", "冲向", "冲出", "往后门冲", "跃起", "扑过去",
            "退后", "挡在", "刺向", "劈开", "握紧", "捏紧", "攥紧", "抓住", "拎起", "端起",
            "倒满", "泼出", "咬紧", "吐出", "盯住", "瞪着", "望向", "跑开", "走近", "坐下",
            "站起", "抬手", "低头", "拍桌", "摔门",
        ]),
        screen_action_en_re: rxi(
            r"(?-u:\b)(?:walked|ran|stood|sat|grabbed|held|pushed|pulled|lifted|turned|stared|slammed|knocked|pressed|cut|stepped|dropped|picked|reached|wiped|locked|opened|closed|threw|caught|struck|shook|bent|leaned|slid|cracked|snapped|kicked|ripped|tossed)(?-u:\b)",
        ),
        high_intensity_zh_ac: ac_leftmost(&[
            "猛地", "骤然", "轰然", "炸裂", "嘶吼", "咆哮", "暴喝", "厉声", "狠狠", "死死",
            "疯狂", "剧烈", "瞬间", "鲜血", "碎裂", "撞碎", "震耳欲聋", "颤抖", "尖叫", "撕裂",
            "爆发", "翻涌", "沸腾", "惊涛", "崩塌",
        ]),
        high_intensity_en_re: rxi(
            r"(?-u:\b)(?:slammed|shattered|screamed|roared|exploded|violently|furiously|desperately|blood|trembled|burst)(?-u:\b)",
        ),
        restrained_zh_ac: ac_leftmost(&[
            "轻轻", "缓缓", "微微", "平静", "淡然", "安静", "沉默", "默然", "低声", "克制",
            "冷静", "简短", "停顿", "不动声色", "毫无波澜",
        ]),
        restrained_en_re: rxi(
            r"(?-u:\b)(?:quietly|calmly|softly|still|flatly|silently|paused|steady)(?-u:\b)",
        ),
        panoramic_zh_ac: ac_leftmost(&[
            "远处", "天空", "云层", "空气", "阳光", "月光", "风吹", "微风", "街道", "人群",
            "屋檐", "影子", "灯光", "夕阳", "黄昏", "夜色", "四周", "周围", "整个", "仿佛",
            "宛如", "犹如", "弥漫", "笼罩", "矗立", "延展", "苍茫", "寂静", "斑驳", "映照",
        ]),
        panoramic_en_re: rxi(
            r"(?-u:\b)(?:distant|sky|clouds|sunlight|moonlight|street|shadows|horizon|air|silence|stretched|towered|glowed)(?-u:\b)",
        ),
        pronoun_start_re: rxi(r"^(?:(?:他|她|这人|那人|少年|少女|男子|女子)(?:们)?|(?:he|she)(?-u:\b))"),
        infer_name_re: rx(
            r"^([\u4e00-\u9fff]{2,3})(?:看|盯|想|觉得|感到|意识|听|走|站|坐|抬|低|捏|握|摸|笑|叹|皱|回|转|深吸|闭上|睁开|心中|心里|心头|眉头|嘴角|眼底|目光|视线|慢慢|缓缓|轻轻|没有|并不|忽然|突然|只是)",
        ),
        scene_break_re: rx(r"^(?:\*{3,}|-{3,}|={3,}|#{1,6}\s|—{3,}|·{3,})$"),
        continuation_start_re: rx(
            r"^(?:接着|于是|随后|但是|不过|可是|然而|同时|说完|听完|话音未落|此时|这时|不仅如此|除此之外|可|但)",
        ),
        new_unit_open_re: rx(
            r"^(?:次日|第二天|翌日|转眼|半个时辰后|片刻后|回到|另一边|与此同时|入夜|天明|清晨|傍晚|午后)",
        ),
        closing_sense_re: rx(
            "(?:转身|关上门|合上门|推门而出|离开了|走了|沉默下来|再没开口|闭上嘴|冷笑一声|罢了|算了|就这么办|成交|行，|好。|散了|结束了)[。！”」』\"]?$",
        ),
        ellipsis_re: rx(r"……|\.{3,}|…"),
        em_dash_re: rx(r"——|--|—{2,}"),
    })
}

// ── Shared Fast Helpers ──

#[inline]
fn is_cjk(c: char) -> bool {
    ('\u{4E00}'..='\u{9FFF}').contains(&c)
}

#[inline]
fn count_visible_u16(s: &str) -> usize {
    let mut n = 0usize;
    for ch in s.chars() {
        if !ch.is_whitespace() {
            n += ch.len_utf16();
        }
    }
    n
}

#[inline]
fn clamp_score(v: f64) -> u32 {
    if !v.is_finite() {
        return 0;
    }
    v.round().clamp(0.0, 100.0) as u32
}

#[inline]
fn round_metric(v: f64, digits: i32) -> f64 {
    if !v.is_finite() {
        return 0.0;
    }
    let factor = 10f64.powi(digits);
    (v * factor).round() / factor
}

#[inline]
fn score_to_level(score: u32) -> &'static str {
    if score >= 70 {
        "high"
    } else if score >= 45 {
        "medium"
    } else if score >= 22 {
        "low"
    } else {
        "ok"
    }
}

#[inline]
fn count_screen_action_verbs(text: &str) -> usize {
    let m = matchers();
    let zh = m.screen_action_zh_ac.find_iter(text).count();
    if has_ascii_alpha(text) {
        zh + m.screen_action_en_re.find_iter(text).count()
    } else {
        zh
    }
}

/// Fast zero-regex counter for `/[\u4e00-\u9fff]{2,4}[的地]/g` (non-overlapping greedy 2..=4 CJK + 的/地).
fn count_zh_single_modifiers(text: &str) -> usize {
    if !text.contains(['的', '地']) {
        return 0;
    }
    let mut count = 0usize;
    let mut cjk_run = 0usize;
    for ch in text.chars() {
        if (ch == '的' || ch == '地') && cjk_run >= 2 {
            count += 1;
            cjk_run = 0;
        } else if is_cjk(ch) {
            cjk_run += 1;
        } else {
            cjk_run = 0;
        }
    }
    count
}

/// Fast single-pass dialogue extractor replacing 3 separate regex passes in `parse_prose_view`.
fn parse_dialogue_spans_single_pass(raw_line: &str) -> (String, String, usize, usize) {
    if !raw_line.contains(['\u{201C}', '「', '『', '"']) {
        return (raw_line.to_string(), raw_line.to_string(), 0, 0);
    }
    let mut nar_masked = String::with_capacity(raw_line.len());
    let mut scr_nar = String::with_capacity(raw_line.len());
    let mut dlg_chars = 0usize;
    let mut quote_count = 0usize;
    let bytes = raw_line.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;

    while i < len {
        let ch = raw_line[i..].chars().next().unwrap();
        let ch_len = ch.len_utf8();
        let closer_opt = match ch {
            '\u{201C}' => Some(('\u{201D}', 0usize, true)),
            '「' => Some(('」', 0usize, true)),
            '『' => Some(('』', 0usize, true)),
            '"' => Some(('"', 2usize, false)),
            _ => None,
        };
        if let Some((cl, min_inner, mask_in_nar)) = closer_opt {
            let after_open = i + ch_len;
            let rest = &raw_line[after_open..];
            let mut found_end = None;
            let mut inner_chars = 0usize;
            let mut inner_vis_u16 = 0usize;
            let mut span_u16 = ch.len_utf16();
            for (rel, c2) in rest.char_indices() {
                if c2 == '\n' {
                    break;
                }
                span_u16 += c2.len_utf16();
                if c2 == cl {
                    if inner_chars >= min_inner {
                        found_end = Some(after_open + rel + c2.len_utf8());
                    }
                    break;
                }
                inner_chars += 1;
                if !c2.is_whitespace() && !matches!(c2, '“' | '”' | '「' | '」' | '『' | '』' | '"') {
                    inner_vis_u16 += c2.len_utf16();
                }
            }
            if let Some(end_byte) = found_end {
                quote_count += 1;
                dlg_chars += inner_vis_u16;
                scr_nar.push(' ');
                if mask_in_nar {
                    for _ in 0..span_u16 {
                        nar_masked.push(' ');
                    }
                } else {
                    nar_masked.push_str(&raw_line[i..end_byte]);
                }
                i = end_byte;
                continue;
            }
        }
        nar_masked.push(ch);
        scr_nar.push(ch);
        i += ch_len;
    }

    (nar_masked, scr_nar, dlg_chars, quote_count)
}

fn extract_dialogue_chars(text: &str) -> usize {
    if !text.contains(['\u{201C}', '「', '『', '"']) {
        return 0;
    }
    parse_dialogue_spans_single_pass(text).2
}

/// Shared single-pass parsed prose view (eliminates 3x paragraph splitting & dialogue masking).
struct ParaInfo<'a> {
    paragraph_id: String,
    paragraph_index: u32,
    line: u32,
    raw: &'a str,
    trimmed: &'a str,
    visible_len: usize,
    narrative_masked: String,
    screen_narrative: String,
    dialogue_chars: usize,
    quote_count: usize,
    action_verbs: usize,
}

struct ParsedProseView<'a> {
    normalized: &'a str,
    visible_chars: usize,
    paragraphs: Vec<ParaInfo<'a>>,
}

fn normalize_lf(text: &str) -> Cow<'_, str> {
    if text.contains("\r\n") {
        Cow::Owned(text.replace("\r\n", "\n"))
    } else {
        Cow::Borrowed(text)
    }
}

fn parse_prose_view<'a>(normalized: &'a str) -> ParsedProseView<'a> {
    let mut paragraphs = Vec::new();
    let mut visible_chars = 0usize;
    let mut para_idx = 0u32;

    for (line_idx, raw_line) in normalized.split('\n').enumerate() {
        let trimmed = raw_line.trim();
        if !trimmed.is_empty() {
            para_idx += 1;
            let vis = count_visible_u16(raw_line);
            visible_chars += vis;
            let (narrative_masked, screen_narrative, dialogue_chars, quote_count) =
                parse_dialogue_spans_single_pass(raw_line);
            let action_verbs = count_screen_action_verbs(raw_line);
            paragraphs.push(ParaInfo {
                paragraph_id: format!("P{para_idx}"),
                paragraph_index: para_idx,
                line: (line_idx + 1) as u32,
                raw: raw_line,
                trimmed,
                visible_len: vis,
                narrative_masked,
                screen_narrative,
                dialogue_chars,
                quote_count,
                action_verbs,
            });
        }
    }

    ParsedProseView {
        normalized,
        visible_chars,
        paragraphs,
    }
}

fn matches_ignored(snippet: &str, ignore_terms: &[String]) -> bool {
    for term in ignore_terms {
        if str_utf16_len(term) >= 2 && snippet.contains(term.as_str()) {
            return true;
        }
    }
    false
}

/// Split sentences matching `/(?:[。！？!?…]+|\.(?=\s|["”’')\]]|$)|\n+)/` (or without `\n+`).
fn split_sentences_raw(text: &str, split_newline: bool) -> Vec<&str> {
    let mut out = Vec::new();
    let bytes = text.as_bytes();
    let len = bytes.len();
    let mut start = 0usize;
    let mut iter = text.char_indices().peekable();

    while let Some((idx, ch)) = iter.next() {
        let is_delim = matches!(ch, '。' | '！' | '？' | '!' | '?' | '…')
            || (split_newline && ch == '\n')
            || (ch == '.' && {
                let next_byte = idx + 1;
                if next_byte >= len {
                    true
                } else {
                    let next_ch = text[next_byte..].chars().next().unwrap();
                    next_ch.is_whitespace()
                        || matches!(next_ch, '"' | '”' | '’' | '\'' | ')' | ']')
                }
            });
        if is_delim {
            out.push(&text[start..idx]);
            // Consume consecutive delimiters (for [。！？!?…]+ or \n+)
            if ch != '.' {
                while let Some(&(_, next_c)) = iter.peek() {
                    let same_group = if ch == '\n' {
                        next_c == '\n'
                    } else {
                        matches!(next_c, '。' | '！' | '？' | '!' | '?' | '…')
                    };
                    if same_group {
                        iter.next();
                    } else {
                        break;
                    }
                }
            }
            start = iter.peek().map_or(len, |&(next_i, _)| next_i);
        }
    }
    if start < len {
        out.push(&text[start..len]);
    }
    out
}

fn count_cjk_and_latin_words(s: &str) -> (usize, usize) {
    let mut cjk = 0usize;
    let mut latin_words = 0usize;
    let mut in_word = false;
    let chars: Vec<char> = s.chars().collect();
    for (i, &c) in chars.iter().enumerate() {
        if is_cjk(c) {
            cjk += 1;
            in_word = false;
        } else if c.is_ascii_alphabetic() {
            if !in_word {
                latin_words += 1;
                in_word = true;
            }
        } else if c == '\'' && in_word && chars.get(i + 1).is_some_and(|n| n.is_ascii_alphabetic())
        {
            // contraction part of same word
        } else {
            in_word = false;
        }
    }
    (cjk, latin_words)
}

fn split_paragraph_sentences(text: &str) -> Vec<&str> {
    let mut out = Vec::new();
    for part in split_sentences_raw(text, false) {
        let trimmed = part.trim();
        let substantive = trimmed
            .chars()
            .filter(|c| {
                !c.is_whitespace()
                    && !matches!(
                        c,
                        '“' | '”'
                            | '「'
                            | '」'
                            | '『'
                            | '』'
                            | '"'
                            | '‘'
                            | '’'
                            | '\''
                            | '（'
                            | '）'
                            | '('
                            | ')'
                            | '【'
                            | '】'
                            | '['
                            | ']'
                            | '，'
                            | ','
                            | '、'
                            | '；'
                            | ';'
                            | '：'
                            | ':'
                    )
            })
            .map(char::len_utf16)
            .sum::<usize>();
        if substantive >= 2 {
            out.push(trimmed);
        }
    }
    out
}

// ── Pattern Collection Helper ──

struct PatternHitSummary {
    hits: u32,
    samples: Vec<String>,
    paragraph_ids: Vec<String>,
    first_line: u32,
}

fn collect_para_hits(
    view: &ParsedProseView<'_>,
    ac: Option<&AhoCorasick>,
    group: Option<&RegexGroup>,
    ignore_terms: &[String],
    respect_dialogue_mask: bool,
    match_tail_only: bool,
) -> PatternHitSummary {
    let mut hits = 0u32;
    let mut samples = Vec::new();
    let mut seen_samples: FxHashSet<String> = FxHashSet::default();
    let mut paragraph_ids = Vec::new();
    let mut seen_pids: FxHashSet<u32> = FxHashSet::default();
    let mut first_line = 0u32;

    let mut record = |para: &ParaInfo<'_>, raw_match: &str| {
        let snippet = raw_match.trim();
        if snippet.is_empty() || matches_ignored(snippet, ignore_terms) {
            return;
        }
        hits += 1;
        if first_line == 0 {
            first_line = para.line;
        }
        if seen_pids.insert(para.paragraph_index) {
            paragraph_ids.push(para.paragraph_id.clone());
        }
        if samples.len() < 5 {
            let short = truncate_utf16_with_ellipsis(snippet, 36);
            if seen_samples.insert(short.clone()) {
                samples.push(short);
            }
        }
    };

    for para in &view.paragraphs {
        let target: &str = if match_tail_only {
            para.trimmed
        } else if respect_dialogue_mask {
            para.narrative_masked.as_str()
        } else {
            para.raw
        };
        if let Some(a) = ac {
            for mat in a.find_iter(target) {
                record(para, &target[mat.start()..mat.end()]);
            }
        }
        if let Some(g) = group {
            let matched = g.set.matches(target);
            if matched.matched_any() {
                for idx in matched.into_iter() {
                    for mat in g.res[idx].find_iter(target) {
                        record(para, mat.as_str());
                    }
                }
            }
        }
    }

    PatternHitSummary {
        hits,
        samples,
        paragraph_ids,
        first_line: if first_line == 0 { 1 } else { first_line },
    }
}

// ── Screenwriting Prose Scales Core ──

fn infer_leading_character_names(view: &ParsedProseView<'_>) -> Vec<String> {
    let m = matchers();
    static STOP: OnceLock<FxHashSet<&'static str>> = OnceLock::new();
    let stop = STOP.get_or_init(|| {
        [
            "但是", "然而", "可是", "因为", "所以", "如果", "虽然", "不过", "而且", "或者",
            "这时", "此时", "此刻", "那一", "这一", "这里", "那里", "周围", "远处", "空气",
            "时间", "人们", "众人", "大家", "他们", "她们", "我们", "自己", "什么", "怎么",
        ]
        .into_iter()
        .collect()
    });
    let mut counts: FxHashMap<String, u32> = FxHashMap::default();
    for para in &view.paragraphs {
        for sent in split_paragraph_sentences(&para.screen_narrative) {
            if let Some(cap) = m.infer_name_re.captures(sent) {
                if let Some(name) = cap.get(1) {
                    let s = name.as_str();
                    if !stop.contains(s) {
                        *counts.entry(s.to_string()).or_insert(0) += 1;
                    }
                }
            }
        }
    }
    let mut list: Vec<(String, u32)> = counts.into_iter().filter(|(_, c)| *c >= 2).collect();
    list.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    list.into_iter().take(3).map(|(n, _)| n).collect()
}

fn count_clause_pronoun_pullbacks(sent: &str) -> u32 {
    // Matches /[，,；;]\s*(?:他|她)(?=[^们])/g
    let mut count = 0u32;
    let chars: Vec<char> = sent.chars().collect();
    let len = chars.len();
    let mut i = 0usize;
    while i < len {
        if matches!(chars[i], '，' | ',' | '；' | ';') {
            let mut j = i + 1;
            while j < len && chars[j].is_whitespace() {
                j += 1;
            }
            if j < len && matches!(chars[j], '他' | '她') {
                if j + 1 < len && chars[j + 1] != '们' {
                    count += 1;
                }
                i = j + 1;
                continue;
            }
        }
        i += 1;
    }
    count
}

fn is_detached_panoramic_span(text: &str) -> bool {
    let m = matchers();
    let clean_len = count_visible_u16(text);
    if clean_len < 16 {
        return false;
    }
    let verbs = count_screen_action_verbs(text);
    let ascii = has_ascii_alpha(text);
    let has_cue = m.panoramic_zh_ac.is_match(text)
        || m.exposition_zh_ac.is_match(text)
        || (ascii && (m.panoramic_en_re.is_match(text) || m.exposition_en_re.is_match(text)));
    has_cue && verbs <= (clean_len / 45).max(1)
}

fn build_objective_impression(
    distribution: &str,
    intensity: &str,
    ending: &str,
    orientation: &str,
    lang: &str,
) -> String {
    if lang == "en" {
        return format!(
            "Objective projection: {orientation} orientation, {distribution} distribution, {intensity} intensity, {ending} paragraph endings."
        );
    }
    let dist_zh = match distribution {
        "uniform" => "三元均分（近匀速分布）",
        "clustered" => "分块聚集（疏密成组）",
        "dialogue_heavy" => "高密度对白主导",
        "action_heavy" => "高密度动作推进",
        _ => "分块聚集（疏密成组）",
    };
    let int_zh = match intensity {
        "restrained" => "用词克制平稳",
        "surging" => "用词强冲汹涌",
        _ => "用词力度适中",
    };
    let end_zh = match ending {
        "interior" => "段尾多落于内心独白",
        "external_action" => "段尾多落于外部动作",
        "dialogue" => "段尾多落于人物台词",
        _ => "段尾落点交替混合",
    };
    let ori_zh = match orientation {
        "information" => "信息传递导向",
        "emotion" => "情绪渲染导向",
        "dramatic_performance" => "演剧表演导向",
        _ => "综合叙事导向",
    };

    let tail = if orientation == "information" && intensity == "restrained" {
        if ending == "interior" {
            "整体投射出冷静、疏离或理性分析感"
        } else {
            "整体投射出清晰交代、稳健平实的通俗说书感"
        }
    } else if orientation == "dramatic_performance" {
        "整体投射出强临场感与镜头演出张力"
    } else if orientation == "emotion" && intensity == "surging" {
        "整体投射出强情绪冲击与高密度主观沉浸感"
    } else if distribution == "uniform" {
        "整体呈匀速推进感，若意在波澜起伏则可适当拉开疏密反差"
    } else {
        "整体读感均衡平实，需对照本书表达起点判断取舍"
    };

    format!("客观投射画像：{ori_zh}、{dist_zh}、{int_zh}、{end_zh}——{tail}。")
}

fn compute_screenwriting_scales_from_view(
    view: &ParsedProseView<'_>,
    options: &ScreenwritingProseScalesOptions,
) -> ScreenwritingProseScalesReport {
    let m = matchers();
    let lang = if let Some(ref l) = options.language {
        if l == "en" { "en" } else { "zh" }
    } else {
        let (cjk, latin) = count_cjk_and_latin_words(view.normalized);
        if (latin as f64) > (cjk as f64) * 1.5 {
            "en"
        } else {
            "zh"
        }
    };

    // 1. POV pronoun pullback
    let mut names: Vec<String> = match options.known_character_names.as_deref() {
        Some(list) if !list.is_empty() => list.to_vec(),
        _ => infer_leading_character_names(view),
    }
    .into_iter()
    .map(|n| n.trim().to_string())
    .filter(|n| {
        let l = str_utf16_len(n);
        (2..=16).contains(&l)
    })
    .collect();
    names.sort_by(|a, b| str_utf16_len(b).cmp(&str_utf16_len(a)));

    let mut subjective_paragraph_count = 0u32;
    let mut eligible_follow_up = 0u32;
    let mut pov_hits = 0u32;
    let mut pov_pids = Vec::new();
    let mut pov_samples = Vec::new();

    for para in &view.paragraphs {
        let narrative = para.screen_narrative.trim();
        let has_pov_cue = m.subjective_pov_zh_ac.is_match(narrative)
            || (has_ascii_alpha(narrative) && m.subjective_pov_en_re.is_match(narrative));
        if str_utf16_len(narrative) < 16 || !has_pov_cue {
            continue;
        }
        let sents = split_paragraph_sentences(narrative);
        if sents.len() < 2 {
            continue;
        }
        subjective_paragraph_count += 1;
        let mut para_hit = false;
        for sent_raw in sents.iter().skip(1) {
            let sent = sent_raw.trim_start_matches(|c: char| {
                c.is_whitespace() || matches!(c, '，' | ',' | '、' | '；' | ';' | '：' | ':')
            });
            eligible_follow_up += 1;
            let hit_start = m.pronoun_start_re.is_match(sent)
                || names.iter().any(|n| sent.starts_with(n.as_str()));
            let clause_hits = count_clause_pronoun_pullbacks(sent);
            if hit_start || clause_hits > 0 {
                pov_hits += u32::from(hit_start) + clause_hits;
                para_hit = true;
                if pov_samples.len() < 5 {
                    pov_samples.push(truncate_utf16_with_ellipsis(sent, 34));
                }
            }
        }
        if para_hit {
            pov_pids.push(para.paragraph_id.clone());
        }
    }
    let pov_rate = if eligible_follow_up > 0 {
        round_metric((pov_hits as f64 / eligible_follow_up as f64).min(1.0), 3)
    } else {
        0.0
    };

    // 2. Dialogue-description tug
    let mut tug_count = 0u32;
    let mut tug_flagged: Vec<String> = Vec::new();
    let mut tug_seen: FxHashSet<String> = FxHashSet::default();
    let mut push_tug_pid = |pid: &str| {
        if tug_seen.insert(pid.to_string()) {
            tug_flagged.push(pid.to_string());
        }
    };

    for para in &view.paragraphs {
        if para.quote_count >= 2 {
            let detached_count = m
                .dialogue_quote_re
                .split(para.raw)
                .filter(|p| !p.trim().is_empty() && is_detached_panoramic_span(p))
                .count();
            if detached_count >= 2 {
                tug_count += (detached_count - 1) as u32;
                push_tug_pid(&para.paragraph_id);
            }
        }
    }

    #[derive(Clone, Copy, PartialEq, Eq)]
    enum TugKind {
        Dialogue,
        DetachedDesc,
        Other,
    }
    let kinds: Vec<(&str, TugKind)> = view
        .paragraphs
        .iter()
        .map(|p| {
            let kind = if p.visible_len > 0 && (p.dialogue_chars as f64 / p.visible_len as f64) >= 0.42 {
                TugKind::Dialogue
            } else if p.dialogue_chars == 0 && is_detached_panoramic_span(p.raw) {
                TugKind::DetachedDesc
            } else {
                TugKind::Other
            };
            (p.paragraph_id.as_str(), kind)
        })
        .collect();
    let mut tug_run = 0u32;
    for i in 1..kinds.len() {
        let prev = kinds[i - 1];
        let curr = kinds[i];
        if (prev.1 == TugKind::Dialogue && curr.1 == TugKind::DetachedDesc)
            || (prev.1 == TugKind::DetachedDesc && curr.1 == TugKind::Dialogue)
        {
            tug_run += 1;
            if tug_run >= 2 {
                tug_count += 1;
                push_tug_pid(prev.0);
                push_tug_pid(curr.0);
            }
        } else {
            tug_run = 0;
        }
    }

    // 3. Static exposition stall
    let mut static_chars = 0usize;
    let mut cur_static_run = 0usize;
    let mut longest_static_run = 0usize;
    let mut static_pids = Vec::new();
    for para in &view.paragraphs {
        if para.visible_len == 0 {
            continue;
        }
        let has_expo = m.exposition_zh_ac.is_match(para.raw)
            || (has_ascii_alpha(para.raw) && m.exposition_en_re.is_match(para.raw));
        let is_static = para.dialogue_chars == 0
            && ((para.action_verbs == 0 && para.visible_len >= 35)
                || (has_expo && para.action_verbs <= 1 && para.visible_len >= 50));
        if is_static {
            static_chars += para.visible_len;
            cur_static_run += para.visible_len;
            if cur_static_run > longest_static_run {
                longest_static_run = cur_static_run;
            }
            static_pids.push(para.paragraph_id.clone());
        } else {
            cur_static_run = 0;
        }
    }
    let static_ratio = if view.visible_chars > 0 {
        round_metric((static_chars as f64 / view.visible_chars as f64).min(1.0), 3)
    } else {
        0.0
    };

    // 4. Triad & Light Source
    let mut dlg_weight = 0usize;
    let mut int_weight = 0usize;
    let mut desc_weight = 0usize;
    let mut total_verbs = 0usize;
    let mut total_expo_hits = 0usize;
    let mut end_interior = 0usize;
    let mut end_action = 0usize;
    let mut end_dialogue = 0usize;

    for para in &view.paragraphs {
        dlg_weight += para.dialogue_chars;
        let sents = split_paragraph_sentences(&para.screen_narrative);
        let para_has_ascii = has_ascii_alpha(&para.screen_narrative);
        let mut last_sent_verbs = 0usize;
        let mut last_sent_int = false;
        for s in &sents {
            let len = count_visible_u16(s);
            let verbs = count_screen_action_verbs(s);
            total_verbs += verbs;
            if m.exposition_zh_ac.is_match(s)
                || (para_has_ascii && m.exposition_en_re.is_match(s))
            {
                total_expo_hits += 1;
            }
            let is_int =
                m.interior_zh_ac.is_match(s) || (para_has_ascii && m.interior_en_re.is_match(s));
            if is_int && verbs == 0 {
                int_weight += len;
            } else {
                desc_weight += len;
            }
            last_sent_verbs = verbs;
            last_sent_int = is_int;
        }
        if para
            .trimmed
            .ends_with(|c| matches!(c, '”' | '」' | '』' | '"'))
        {
            end_dialogue += 1;
        } else if !sents.is_empty() {
            if last_sent_int && last_sent_verbs == 0 {
                end_interior += 1;
            } else if last_sent_verbs >= 1 {
                end_action += 1;
            }
        }
    }

    let total_w = (dlg_weight + int_weight + desc_weight).max(1) as f64;
    let triad_shares = TriadBalanceShares {
        dialogue: round_metric(dlg_weight as f64 / total_w, 3),
        description: round_metric(desc_weight as f64 / total_w, 3),
        interiority: round_metric(int_weight as f64 / total_w, 3),
    };
    let l1_dist = (triad_shares.dialogue - 1.0 / 3.0).abs()
        + (triad_shares.description - 1.0 / 3.0).abs()
        + (triad_shares.interiority - 1.0 / 3.0).abs();
    let triad_uniformity_score = round_metric((1.0 - l1_dist / (4.0 / 3.0)).clamp(0.0, 1.0), 3);
    let min_share = triad_shares
        .dialogue
        .min(triad_shares.description)
        .min(triad_shares.interiority);
    let uniform_cadence_warning = view.visible_chars >= 120
        && view.paragraphs.len() >= 3
        && triad_uniformity_score >= 0.76
        && min_share >= 0.18;

    let kilo = (view.visible_chars as f64 / 1000.0).max(0.2);
    let verbs_per_kilo = total_verbs as f64 / kilo;
    let mut excl_runs = 0usize;
    let mut prev_excl = false;
    for ch in view.normalized.chars() {
        let is_e = ch == '！' || ch == '!';
        if is_e && !prev_excl {
            excl_runs += 1;
        }
        prev_excl = is_e;
    }
    let norm_has_ascii = has_ascii_alpha(view.normalized);
    let high_int_hits = m.high_intensity_zh_ac.find_iter(view.normalized).count()
        + excl_runs
        + if norm_has_ascii {
            m.high_intensity_en_re.find_iter(view.normalized).count()
        } else {
            0
        };
    let restrained_hits = m.restrained_zh_ac.find_iter(view.normalized).count()
        + if norm_has_ascii {
            m.restrained_en_re.find_iter(view.normalized).count()
        } else {
            0
        };
    let high_int_per_kilo = high_int_hits as f64 / kilo;
    let restrained_per_kilo = restrained_hits as f64 / kilo;

    let distribution = if uniform_cadence_warning {
        "uniform"
    } else if triad_shares.dialogue >= 0.48 {
        "dialogue_heavy"
    } else if verbs_per_kilo >= 14.0 && triad_shares.description >= 0.45 {
        "action_heavy"
    } else {
        "clustered"
    };

    let intensity = if high_int_per_kilo >= 8.0 {
        "surging"
    } else if high_int_per_kilo <= 2.5 && (restrained_per_kilo >= 2.0 || high_int_per_kilo <= 1.2) {
        "restrained"
    } else {
        "moderate"
    };

    let total_ends = view.paragraphs.len().max(1) as f64;
    let ending = if (end_interior as f64 / total_ends) >= 0.45
        && end_interior >= end_action
        && end_interior >= end_dialogue
    {
        "interior"
    } else if (end_dialogue as f64 / total_ends) >= 0.45 && end_dialogue >= end_action {
        "dialogue"
    } else if (end_action as f64 / total_ends) >= 0.45 {
        "external_action"
    } else {
        "mixed"
    };

    let orientation = if static_ratio >= 0.35
        || (total_expo_hits >= 2 && verbs_per_kilo < 10.0 && triad_shares.dialogue < 0.25)
    {
        "information"
    } else if triad_shares.dialogue >= 0.38
        || (verbs_per_kilo >= 14.0 && triad_shares.interiority < 0.35)
    {
        "dramatic_performance"
    } else if triad_shares.interiority >= 0.34 || high_int_per_kilo >= 7.0 {
        "emotion"
    } else {
        "mixed"
    };

    let light_source_profile = LightSourceProjectionProfile {
        distribution: distribution.to_string(),
        intensity: intensity.to_string(),
        paragraph_ending_tendency: ending.to_string(),
        primary_orientation: orientation.to_string(),
        projected_impression: build_objective_impression(
            distribution,
            intensity,
            ending,
            orientation,
            lang,
        ),
    };

    // 5. EP18-1: Dialogue-Desc Clustering
    let mut classified: Vec<bool> = Vec::new(); // true = dialogue, false = desc
    for para in &view.paragraphs {
        if para.visible_len < 2 {
            continue;
        }
        if para.dialogue_chars > 0 && (para.dialogue_chars as f64 / para.visible_len as f64) >= 0.4
        {
            classified.push(true);
        } else if para.visible_len >= 6 {
            classified.push(false);
        }
    }
    let cluster_profile = if classified.len() < 2 {
        DialogueDescClusterProfile {
            score: 1.0,
            alternation_rate: 0.0,
            cluster_count: u32::from(!classified.is_empty()),
            single_line_emphasis_count: 0,
            pattern: "single_dominant".to_string(),
        }
    } else {
        let mut runs: Vec<(bool, usize)> = Vec::new();
        for kind in classified.iter().copied() {
            if let Some(last) = runs.last_mut() {
                if last.0 == kind {
                    last.1 += 1;
                    continue;
                }
            }
            runs.push((kind, 1));
        }
        if runs.len() == 1 {
            DialogueDescClusterProfile {
                score: 1.0,
                alternation_rate: 0.0,
                cluster_count: 1,
                single_line_emphasis_count: 0,
                pattern: "single_dominant".to_string(),
            }
        } else {
            let transitions = runs.len() - 1;
            let alternation_rate = round_metric(transitions as f64 / (classified.len() - 1) as f64, 3);
            let cluster_count = runs.iter().filter(|r| r.1 >= 2).count() as u32;
            let mut single_line_emphasis_count = 0u32;
            let mut ping_pong_pairs = 0usize;
            for i in 0..runs.len() {
                if i > 0
                    && i + 1 < runs.len()
                    && runs[i].1 == 1
                    && runs[i - 1].1 >= 2
                    && runs[i + 1].1 >= 2
                {
                    single_line_emphasis_count += 1;
                }
                if i + 1 < runs.len() && runs[i].1 == 1 && runs[i + 1].1 == 1 {
                    ping_pong_pairs += 1;
                }
            }
            let ping_pong_ratio = if transitions > 0 {
                ping_pong_pairs as f64 / transitions as f64
            } else {
                0.0
            };
            let clustered_lines: usize = runs.iter().filter(|r| r.1 >= 2).map(|r| r.1).sum();
            let clustered_weight =
                ((clustered_lines + single_line_emphasis_count as usize) as f64 / classified.len() as f64)
                    .min(1.0);
            let score = round_metric(
                (clustered_weight * 0.7 + (1.0 - ping_pong_ratio) * 0.3).clamp(0.0, 1.0),
                3,
            );
            let pattern = if ping_pong_ratio >= 0.65 && cluster_count == 0 {
                "ping_pong"
            } else if score >= 0.72 {
                "clustered"
            } else {
                "mixed"
            };
            DialogueDescClusterProfile {
                score,
                alternation_rate,
                cluster_count,
                single_line_emphasis_count,
                pattern: pattern.to_string(),
            }
        }
    };

    // 6. EP18-2: Dialogue Length Asymmetry Shift
    let mut dlg_runs: Vec<Vec<(&str, usize)>> = Vec::new();
    let mut cur_dlg_run: Vec<(&str, usize)> = Vec::new();
    for para in &view.paragraphs {
        if para.dialogue_chars >= 2 {
            cur_dlg_run.push((para.paragraph_id.as_str(), para.dialogue_chars));
        } else if !cur_dlg_run.is_empty() {
            dlg_runs.push(std::mem::take(&mut cur_dlg_run));
        }
    }
    if !cur_dlg_run.is_empty() {
        dlg_runs.push(cur_dlg_run);
    }
    let mut max_len_ratio = 1.0f64;
    let mut shift_ids: Vec<String> = Vec::new();
    let mut shift_seen: FxHashSet<&str> = FxHashSet::default();
    for run in &dlg_runs {
        if run.len() < 4 {
            continue;
        }
        for i in 2..run.len() {
            let curr = run[i].1;
            let prev_same = run[i - 2].1;
            let other = run[i - 1].1;
            let prev_other = if i >= 3 { run[i - 3].1 } else { other };
            let self_ratio = curr.max(prev_same) as f64 / curr.min(prev_same).max(2) as f64;
            let other_ratio = other.max(prev_other) as f64 / other.min(prev_other).max(2) as f64;
            let cross_ratio = curr.max(other) as f64 / curr.min(other).max(2) as f64;
            if self_ratio >= 2.5
                && curr.abs_diff(prev_same) >= 14
                && (other_ratio < 1.8 || cross_ratio >= 2.5)
            {
                if self_ratio > max_len_ratio {
                    max_len_ratio = self_ratio;
                }
                if shift_seen.insert(run[i].0) {
                    shift_ids.push(run[i].0.to_string());
                }
            }
        }
    }
    let asym_detected = !shift_ids.is_empty();
    let rounded_ratio = round_metric(max_len_ratio, 3);
    let asymmetry = DialogueLengthAsymmetryShiftMetrics {
        detected: asym_detected,
        max_length_ratio: rounded_ratio,
        summary: if asym_detected {
            format!(
                "检测到 {} 处双人对白不对称长短反转（最大倍率 {}x，段落 {}），标志情绪先转折信号。",
                shift_ids.len(),
                rounded_ratio,
                shift_ids.join("/")
            )
        } else {
            "双人对白长度保持均衡，未触发不对称长短反转。".to_string()
        },
        shift_paragraph_ids: shift_ids,
    };

    // 7. EP18-3: Clause Node Wave Profile
    let mut node_counts: Vec<usize> = Vec::new();
    let mut anaerobic_count = 0u32;
    let mut dense_burst_count = 0u32;
    let mut anaerobic_pids = Vec::new();
    let mut dense_burst_pids = Vec::new();
    let mut seen_ana: FxHashSet<&str> = FxHashSet::default();
    let mut seen_burst: FxHashSet<&str> = FxHashSet::default();

    for para in &view.paragraphs {
        for sent in split_paragraph_sentences(para.raw) {
            let unit_len = if lang == "en" {
                count_cjk_and_latin_words(sent).1
            } else {
                sent.chars()
                    .filter(|c| {
                        !c.is_whitespace()
                            && !matches!(
                                c,
                                '“' | '”'
                                    | '「'
                                    | '」'
                                    | '『'
                                    | '』'
                                    | '"'
                                    | '\''
                                    | '（'
                                    | '）'
                                    | '('
                                    | ')'
                                    | '【'
                                    | '】'
                                    | '['
                                    | ']'
                                    | '，'
                                    | ','
                                    | '、'
                                    | '；'
                                    | ';'
                                    | '：'
                                    | ':'
                                    | '。'
                                    | '！'
                                    | '？'
                                    | '!'
                                    | '?'
                                    | '…'
                                    | '—'
                                    | '-'
                            )
                    })
                    .map(char::len_utf16)
                    .sum::<usize>()
            };
            if unit_len < 6 {
                continue;
            }
            let nodes = sent
                .chars()
                .filter(|c| matches!(c, '，' | ',' | '、' | '；' | ';'))
                .count();
            node_counts.push(nodes);
            let ana_min = if lang == "en" { 18 } else { 26 };
            if nodes <= 2 && unit_len >= ana_min {
                anaerobic_count += 1;
                if seen_ana.insert(para.paragraph_id.as_str()) {
                    anaerobic_pids.push(para.paragraph_id.clone());
                }
            }
            let clause_cnt = sent
                .split(|c| matches!(c, '，' | ',' | '、' | '；' | ';'))
                .filter(|c| !c.trim().is_empty())
                .count();
            let avg_clause_len = if clause_cnt > 0 {
                unit_len as f64 / clause_cnt as f64
            } else {
                unit_len as f64
            };
            let burst_max = if lang == "en" { 6.0 } else { 9.0 };
            if nodes >= 3 && avg_clause_len <= burst_max {
                dense_burst_count += 1;
                if seen_burst.insert(para.paragraph_id.as_str()) {
                    dense_burst_pids.push(para.paragraph_id.clone());
                }
            }
        }
    }
    let clause_wave = if node_counts.is_empty() {
        ClauseNodeWaveProfile {
            clause_node_avg: 0.0,
            anaerobic_closeup_count: 0,
            dense_short_burst_count: 0,
            has_wave_contrast: false,
            anaerobic_paragraph_ids: Vec::new(),
            dense_burst_paragraph_ids: Vec::new(),
        }
    } else {
        let n_f = node_counts.len() as f64;
        let mean = node_counts.iter().sum::<usize>() as f64 / n_f;
        let var = node_counts
            .iter()
            .map(|&v| (v as f64 - mean).powi(2))
            .sum::<f64>()
            / n_f;
        let std_dev = var.sqrt();
        let min_n = *node_counts.iter().min().unwrap();
        let max_n = *node_counts.iter().max().unwrap();
        let spread = max_n - min_n;
        let has_wave_contrast = node_counts.len() >= 3
            && ((anaerobic_count >= 1 && dense_burst_count >= 1)
                || (std_dev >= 1.1 && spread >= 3));
        ClauseNodeWaveProfile {
            clause_node_avg: round_metric(mean, 3),
            anaerobic_closeup_count: anaerobic_count,
            dense_short_burst_count: dense_burst_count,
            has_wave_contrast,
            anaerobic_paragraph_ids: anaerobic_pids,
            dense_burst_paragraph_ids: dense_burst_pids,
        }
    };

    // 8. EP18-4: Emotional Punctuation Density (with steady_cool exemption)
    let mut dunhao = 0u32;
    let mut exclamation = 0u32;
    let mut question = 0u32;
    for ch in view.normalized.chars() {
        match ch {
            '、' => dunhao += 1,
            '！' | '!' => exclamation += 1,
            '？' | '?' => question += 1,
            _ => {}
        }
    }
    let ellipsis = m.ellipsis_re.find_iter(view.normalized).count() as u32;
    let em_dash = m.em_dash_re.find_iter(view.normalized).count() as u32;
    let total_emo = dunhao + ellipsis + exclamation + question + em_dash;
    let emo_per_kilo = round_metric(total_emo as f64 / kilo, 3);
    let explicit_steady_cool = options.expression_light.as_deref() == Some("steady_cool")
        || options.cadence_projection.as_deref() == Some("steady_cool");
    let restrained_exempt =
        explicit_steady_cool || (intensity == "restrained" && emo_per_kilo < 45.0);
    let emo_alert = !restrained_exempt && emo_per_kilo >= 45.0 && total_emo >= 6;
    let emo_note = if restrained_exempt {
        Some("冷静克制（steady_cool）风格豁免：低/平稳情绪标点密度属刻意留白，不作误罚。".to_string())
    } else if emo_alert {
        Some(format!(
            "五大情绪标点密度偏高（{emo_per_kilo}/千字），注意避免连续高强情绪疲劳。"
        ))
    } else {
        None
    };

    ScreenwritingProseScalesReport {
        pov_pronoun_pullback_rate: pov_rate,
        pov_pullback_hits: pov_hits,
        subjective_paragraph_count,
        pov_pullback_paragraph_ids: pov_pids,
        pov_pullback_samples: pov_samples,
        dialogue_description_tug_count: tug_count,
        dialogue_description_tug_paragraph_ids: tug_flagged,
        static_exposition_stall_ratio: static_ratio,
        static_exposition_chars: static_chars as u32,
        longest_static_run_chars: longest_static_run as u32,
        static_stall_paragraph_ids: static_pids,
        triad_uniformity_score,
        uniform_cadence_warning,
        triad_shares,
        light_source_profile,
        dialogue_desc_cluster_score: cluster_profile.score,
        dialogue_desc_cluster_profile: cluster_profile,
        dialogue_length_asymmetry_shift: asymmetry,
        clause_node_wave_profile: clause_wave,
        emotional_punctuation_density: EmotionalPunctuationDensityMetrics {
            per_kilo: emo_per_kilo,
            total_hits: total_emo,
            counts: EmotionalPunctuationCounts {
                dunhao,
                ellipsis,
                exclamation,
                question,
                em_dash,
            },
            restrained_style_exempt: restrained_exempt,
            alert: emo_alert,
            note: emo_note,
        },
    }
}

// ── Literary Stylometrics Core ──

fn compute_mtld_one_dir<'a, I>(tokens: I, len: usize) -> f64
where
    I: Iterator<Item = &'a str>,
{
    if len == 0 {
        return 0.0;
    }
    const TTR_THRESHOLD: f64 = 0.72;
    let mut factors = 0.0f64;
    let mut count = 0usize;
    let mut seen: FxHashSet<&'a str> = FxHashSet::default();
    seen.reserve(64);

    for tok in tokens {
        count += 1;
        seen.insert(tok);
        let ttr = seen.len() as f64 / count as f64;
        if ttr <= TTR_THRESHOLD {
            factors += 1.0;
            count = 0;
            seen.clear();
        }
    }
    if count > 0 {
        let final_ttr = seen.len() as f64 / count as f64;
        if final_ttr < 1.0 {
            factors += (1.0 - final_ttr) / (1.0 - TTR_THRESHOLD);
        }
    }
    if factors <= 0.0 {
        len as f64
    } else {
        len as f64 / factors
    }
}

fn compute_literary_stylometrics_from_view(
    view: &ParsedProseView<'_>,
    ignore_terms: &[String],
    respect_dialogue_mask: bool,
    known_character_names: Option<Vec<String>>,
    expression_light: Option<String>,
    cadence_projection: Option<String>,
) -> LiteraryStylometricsReport {
    let m = matchers();
    let kilo = (view.visible_chars as f64 / 1000.0).max(0.2);

    // 1. Sentence Burstiness
    let mut lengths: Vec<f64> = Vec::new();
    for part in split_sentences_raw(view.normalized, true) {
        let (cjk, latin) = count_cjk_and_latin_words(part);
        if cjk >= 2 || latin >= 2 {
            lengths.push((cjk as f64 + latin as f64 * 2.0).round());
        }
    }
    let sentence_count = lengths.len();
    let mean_length = if sentence_count > 0 {
        lengths.iter().sum::<f64>() / sentence_count as f64
    } else {
        0.0
    };
    let variance = if sentence_count > 0 {
        lengths
            .iter()
            .map(|&l| (l - mean_length).powi(2))
            .sum::<f64>()
            / sentence_count as f64
    } else {
        0.0
    };
    let std_dev = variance.sqrt();
    let cv = if mean_length > 0.0 {
        std_dev / mean_length
    } else {
        0.0
    };

    let mut jump_sum = 0.0f64;
    let mut max_jump = 0.0f64;
    for i in 1..lengths.len() {
        let j = (lengths[i] - lengths[i - 1]).abs();
        jump_sum += j;
        if j > max_jump {
            max_jump = j;
        }
    }
    let mean_adjacent_jump = if lengths.len() > 1 {
        jump_sum / (lengths.len() - 1) as f64
    } else {
        0.0
    };
    let short_ratio = if sentence_count > 0 {
        lengths.iter().filter(|&&l| l <= 10.0).count() as f64 / sentence_count as f64
    } else {
        0.0
    };
    let long_ratio = if sentence_count > 0 {
        lengths.iter().filter(|&&l| l >= 28.0).count() as f64 / sentence_count as f64
    } else {
        0.0
    };

    let mut uniform_medium_run_count = 0u32;
    let mut run_len = 0u32;
    for (i, &l) in lengths.iter().enumerate() {
        let prev = if i > 0 { lengths[i - 1] } else { l };
        if (14.0..=36.0).contains(&l) && (run_len == 0 || (l - prev).abs() <= 6.0) {
            run_len += 1;
        } else {
            if run_len >= 3 {
                uniform_medium_run_count += 1;
            }
            run_len = if (14.0..=36.0).contains(&l) { 1 } else { 0 };
        }
    }
    if run_len >= 3 {
        uniform_medium_run_count += 1;
    }

    let burstiness = SentenceBurstinessMetrics {
        sentence_count: sentence_count as u32,
        mean_length: round_metric(mean_length, 2),
        std_dev: round_metric(std_dev, 2),
        cv: round_metric(cv, 3),
        mean_adjacent_jump: round_metric(mean_adjacent_jump, 2),
        max_jump: round_metric(max_jump, 2),
        short_sentence_ratio: round_metric(short_ratio, 3),
        long_sentence_ratio: round_metric(long_ratio, 3),
        uniform_medium_run_count,
    };

    // 2. Bilingual MTLD Lexical Diversity (using singleton icu_segmenter)
    let (cjk_total, latin_total) = count_cjk_and_latin_words(view.normalized);
    let language_profile = if cjk_total > 0 && (latin_total as f64) > (cjk_total as f64 * 0.25).max(8.0) {
        "mixed"
    } else if cjk_total >= latin_total {
        "zh"
    } else {
        "en"
    };

    let seg = zh_word_segmenter();
    let mut tokens: Vec<Cow<'_, str>> = Vec::with_capacity(view.normalized.len() / 4);
    let mut seg_start = 0usize;
    for (seg_end, wt) in seg.segment_str(view.normalized).iter_with_word_type() {
        if seg_end == 0 {
            continue;
        }
        let s = seg_start;
        seg_start = seg_end;
        if !wt.is_word_like() {
            continue;
        }
        let raw = view.normalized[s..seg_end].trim();
        if !raw.is_empty() {
            if raw.bytes().any(|b| b.is_ascii_uppercase()) {
                tokens.push(Cow::Owned(raw.to_lowercase()));
            } else {
                tokens.push(Cow::Borrowed(raw));
            }
        }
    }
    let unique_set: FxHashSet<&str> = tokens.iter().map(|s| s.as_ref()).collect();
    let unique_token_count = unique_set.len();
    let ttr = if !tokens.is_empty() {
        unique_token_count as f64 / tokens.len() as f64
    } else {
        0.0
    };
    let mtld_fwd = compute_mtld_one_dir(tokens.iter().map(|s| s.as_ref()), tokens.len());
    let mtld_bwd = compute_mtld_one_dir(tokens.iter().rev().map(|s| s.as_ref()), tokens.len());
    let mtld = if !tokens.is_empty() {
        (mtld_fwd + mtld_bwd) / 2.0
    } else {
        0.0
    };
    let lexical_diversity = LexicalDiversityMetrics {
        mtld: round_metric(mtld, 2),
        mtld_forward: round_metric(mtld_fwd, 2),
        mtld_backward: round_metric(mtld_bwd, 2),
        ttr: round_metric(ttr, 3),
        token_count: tokens.len() as u32,
        unique_token_count: unique_token_count as u32,
        language_profile: language_profile.to_string(),
    };

    // 3. Verb vs Modifier Load Ratio & Purple Prose Stacking (single pass over paragraphs)
    let mut verb_count = 0usize;
    let mut zh_single_mods = 0usize;
    let mut en_mods = 0usize;
    let mut stack_hits = 0usize;
    let mut ornate_hits = 0usize;
    let mut ornate_samples: Vec<String> = Vec::new();
    let mut stack_samples: Vec<String> = Vec::new();
    let mut seen_ornate: FxHashSet<String> = FxHashSet::default();
    let mut seen_stack: FxHashSet<String> = FxHashSet::default();

    for para in &view.paragraphs {
        let target: &str = if respect_dialogue_mask {
            para.narrative_masked.as_str()
        } else {
            para.raw
        };
        let target_has_ascii = has_ascii_alpha(target);
        verb_count += m.zh_concrete_verb_ac.find_iter(target).count()
            + if target_has_ascii {
                m.en_action_verb_re.find_iter(target).count()
            } else {
                0
            };
        zh_single_mods += count_zh_single_modifiers(target);
        if target_has_ascii {
            en_mods += m.en_mod_re.find_iter(target).count();
        }

        if target.contains(['的', '地']) {
            for mat in m.zh_mod_stack_re.find_iter(target) {
                let snip = mat.as_str().trim();
                if snip.is_empty() || matches_ignored(snip, ignore_terms) {
                    continue;
                }
                stack_hits += 1;
                if stack_samples.len() < 6 {
                    let short = truncate_utf16_with_ellipsis(snip, 36);
                    if seen_stack.insert(short.clone()) {
                        stack_samples.push(short);
                    }
                }
            }
        }
        for mat in m.purple_zh_ac.find_iter(target) {
            let snip = target[mat.start()..mat.end()].trim();
            if snip.is_empty() || matches_ignored(snip, ignore_terms) {
                continue;
            }
            ornate_hits += 1;
            if ornate_samples.len() < 6 {
                let short = truncate_utf16_with_ellipsis(snip, 36);
                if seen_ornate.insert(short.clone()) {
                    ornate_samples.push(short);
                }
            }
        }
        if target.contains('而') {
            for mat in m.purple_zh_extra_re.find_iter(target) {
                let snip = mat.as_str().trim();
                if snip.is_empty() || matches_ignored(snip, ignore_terms) {
                    continue;
                }
                ornate_hits += 1;
                if ornate_samples.len() < 6 {
                    let short = truncate_utf16_with_ellipsis(snip, 36);
                    if seen_ornate.insert(short.clone()) {
                        ornate_samples.push(short);
                    }
                }
            }
        }
        if target_has_ascii {
            for mat in m.purple_en_re.find_iter(target) {
                let snip = mat.as_str().trim();
                if snip.is_empty() || matches_ignored(snip, ignore_terms) {
                    continue;
                }
                ornate_hits += 1;
                if ornate_samples.len() < 6 {
                    let short = truncate_utf16_with_ellipsis(snip, 36);
                    if seen_ornate.insert(short.clone()) {
                        ornate_samples.push(short);
                    }
                }
            }
        }
    }

    let purple_modifier_stack_hits = stack_hits + ornate_hits;
    let modifier_count = zh_single_mods + en_mods + ornate_hits;
    let modifier_to_verb_ratio = modifier_count as f64 / verb_count.max(1) as f64;
    let ornate_per_kilo = ornate_hits as f64 / kilo;
    let stack_per_kilo = stack_hits as f64 / kilo;
    let ratio_excess = (modifier_to_verb_ratio - 1.35).max(0.0);
    let purple_prose_risk_score =
        clamp_score(ornate_per_kilo * 12.0 + stack_per_kilo * 16.0 + ratio_excess * 18.0);
    let mut purple_samples = ornate_samples;
    for s in stack_samples {
        if purple_samples.len() >= 6 {
            break;
        }
        purple_samples.push(s);
    }
    let modifier_load = ModifierLoadMetrics {
        verb_count: verb_count as u32,
        modifier_count: modifier_count as u32,
        modifier_to_verb_ratio: round_metric(modifier_to_verb_ratio, 3),
        purple_modifier_stack_hits: purple_modifier_stack_hits as u32,
        purple_modifier_samples: purple_samples,
        purple_prose_risk_score,
    };

    // 4. Paragraph-Tail Summary
    let tail_hit = collect_para_hits(
        view,
        None,
        Some(&m.tail_summary),
        ignore_terms,
        false,
        true,
    );
    let summary_tail_ratio = if !view.paragraphs.is_empty() {
        tail_hit.hits as f64 / view.paragraphs.len() as f64
    } else {
        0.0
    };
    let paragraph_tail_summary = ParagraphTailSummaryMetrics {
        paragraph_count: view.paragraphs.len() as u32,
        summary_tail_hits: tail_hit.hits,
        summary_tail_ratio: round_metric(summary_tail_ratio, 3),
        samples: tail_hit.samples,
        paragraph_ids: tail_hit.paragraph_ids,
    };

    // 5. Direct Emotion Labels & Cliché Density
    let emotion_hit = collect_para_hits(
        view,
        None,
        Some(&m.direct_emotion),
        ignore_terms,
        respect_dialogue_mask,
        false,
    );
    let emotion_per_kilo = round_metric(emotion_hit.hits as f64 / kilo, 2);
    let direct_emotion_labels = DirectEmotionLabelMetrics {
        hits: emotion_hit.hits,
        per_kilo: emotion_per_kilo,
        samples: emotion_hit.samples,
        paragraph_ids: emotion_hit.paragraph_ids,
    };

    let cliche_all = collect_para_hits(
        view,
        Some(&m.cliche_ac),
        Some(&m.cliche_and_parallel_extra),
        ignore_terms,
        respect_dialogue_mask,
        false,
    );
    let cliche_density_per_kilo = round_metric(cliche_all.hits as f64 / kilo, 2);

    let flatness_penalty = if sentence_count >= 5 && cv < 0.34 {
        (((0.34 - cv) / 0.34) * 12.0 + uniform_medium_run_count as f64 * 2.0).min(12.0)
    } else if uniform_medium_run_count >= 2 {
        (uniform_medium_run_count as f64 * 2.5).min(8.0)
    } else {
        0.0
    };
    let cliche_penalty = (cliche_density_per_kilo * 2.2).min(14.0);
    let tail_penalty = (tail_hit.hits as f64 * 4.0 + summary_tail_ratio * 10.0).min(12.0);
    let emotion_penalty = (emotion_per_kilo * 2.5).min(10.0);
    let purple_prose_penalty = round_metric((purple_prose_risk_score as f64 * 0.3).min(30.0), 2);
    let ai_slop_composite_penalty = round_metric(
        (flatness_penalty
            + cliche_penalty
            + tail_penalty
            + emotion_penalty
            + purple_prose_penalty * 0.5)
            .min(45.0),
        2,
    );

    let mut signals = Vec::new();
    if sentence_count >= 5 && cv < 0.32 {
        signals.push(format!(
            "低突发度均质句长（CV={}，相邻跳变均值={}）",
            burstiness.cv, burstiness.mean_adjacent_jump
        ));
    }
    if purple_prose_risk_score >= 40 {
        signals.push(format!(
            "高密度紫散文修饰堆砌告警（风险={}/100，修饰/动词比={}）",
            purple_prose_risk_score, modifier_load.modifier_to_verb_ratio
        ));
    }
    if tail_hit.hits > 0 {
        signals.push(format!(
            "段尾抽象总结/升华句 {}/{} 段",
            tail_hit.hits,
            view.paragraphs.len()
        ));
    }
    if emotion_hit.hits > 0 {
        signals.push(format!(
            "直接情绪贴签（告诉而非展示）{} 处（{}/千字）",
            emotion_hit.hits, emotion_per_kilo
        ));
    }
    if cliche_density_per_kilo >= 2.0 {
        signals.push(format!("高频 AI 套话/排比密度 {cliche_density_per_kilo}/千字"));
    }

    let archetype_hint = if purple_prose_risk_score >= 45 {
        "purple_prose_trap"
    } else if ai_slop_composite_penalty >= 14.0
        || (cliche_density_per_kilo >= 3.0 && (tail_hit.hits >= 1 || emotion_hit.hits >= 1))
        || (sentence_count >= 5
            && cv < 0.28
            && (cliche_density_per_kilo >= 1.5 || emotion_hit.hits >= 1 || tail_hit.hits >= 1))
    {
        "ai_fluent_flat"
    } else if purple_prose_risk_score < 25
        && ai_slop_composite_penalty < 6.0
        && (cv >= 0.38 || mean_adjacent_jump >= 8.0)
        && verb_count >= 4
        && modifier_to_verb_ratio <= 1.25
    {
        "precise_literary"
    } else if purple_prose_risk_score < 35 && ai_slop_composite_penalty < 10.0 && verb_count >= 3 {
        "vivid_commercial"
    } else {
        "plain_neutral"
    };

    let screenwriting_scales = compute_screenwriting_scales_from_view(
        view,
        &ScreenwritingProseScalesOptions {
            known_character_names,
            language: Some(if language_profile == "en" { "en" } else { "zh" }.to_string()),
            expression_light,
            cadence_projection,
        },
    );

    LiteraryStylometricsReport {
        visible_chars: view.visible_chars as u32,
        burstiness,
        lexical_diversity,
        modifier_load,
        paragraph_tail_summary,
        direct_emotion_labels,
        cliche_density_per_kilo,
        ai_slop_composite_penalty,
        purple_prose_penalty,
        archetype_hint: archetype_hint.to_string(),
        signals,
        screenwriting_scales,
    }
}

// ── Pseudo Transition & 8-gram Helpers ──

fn detect_pseudo_transition_from_view(
    view: &ParsedProseView<'_>,
    ignore_terms: &[String],
    respect_dialogue_mask: bool,
) -> PseudoTransitionFormulaReport {
    let m = matchers();
    let mut hits = Vec::new();
    let mut paragraph_ids = Vec::new();
    let mut samples = Vec::new();
    let mut seen_pids: FxHashSet<&str> = FxHashSet::default();
    let mut seen_samples: FxHashSet<String> = FxHashSet::default();

    for para in &view.paragraphs {
        let target: &str = if respect_dialogue_mask {
            para.narrative_masked.as_str()
        } else {
            para.raw
        };
        let matched = m.pseudo_trans.set.matches(target);
        if !matched.matched_any() {
            continue;
        }
        for idx in matched.into_iter() {
            for mat in m.pseudo_trans.res[idx].find_iter(target) {
                let phrase = mat.as_str().trim();
                if phrase.is_empty() || matches_ignored(phrase, ignore_terms) {
                    continue;
                }
                hits.push(PseudoTransitionHit {
                    paragraph_id: para.paragraph_id.clone(),
                    line: para.line,
                    matched_phrase: phrase.to_string(),
                    rewrite_hint: EP22_PSEUDO_TRANSITION_HINT.to_string(),
                });
                if seen_pids.insert(para.paragraph_id.as_str()) {
                    paragraph_ids.push(para.paragraph_id.clone());
                }
                if samples.len() < 5 && seen_samples.insert(phrase.to_string()) {
                    samples.push(phrase.to_string());
                }
            }
        }
    }

    PseudoTransitionFormulaReport {
        detected: !hits.is_empty(),
        hits,
        paragraph_ids,
        samples,
    }
}

fn clean_for_eight_gram(s: &str) -> Vec<char> {
    let mut out = Vec::with_capacity(s.len() / 2);
    for ch in s.chars() {
        if ch.is_whitespace()
            || ch == '\u{3000}'
            || matches!(
                ch,
                '“' | '”'
                    | '"'
                    | '\''
                    | '‘'
                    | '’'
                    | '「'
                    | '」'
                    | '『'
                    | '』'
                    | '《'
                    | '》'
                    | '〈'
                    | '〉'
                    | '（'
                    | '）'
                    | '('
                    | ')'
                    | '【'
                    | '】'
                    | '['
                    | ']'
                    | '，'
                    | '。'
                    | '！'
                    | '？'
                    | '、'
                    | '；'
                    | '：'
                    | ','
                    | '.'
                    | '!'
                    | '?'
                    | ';'
                    | ':'
                    | '…'
                    | '—'
                    | '-'
            )
        {
            continue;
        }
        out.push(ch);
    }
    out
}

fn compute_eight_gram_impl(current_text: &str, prev_text: &str) -> CrossChapterEightGramReport {
    let prev = clean_for_eight_gram(prev_text);
    let curr = clean_for_eight_gram(current_text);
    if prev.len() < 8 || curr.len() < 8 {
        return CrossChapterEightGramReport {
            checked: true,
            overlap_ratio: 0.0,
            matched_grams: 0,
            total_current_grams: 0,
            sample_phrases: Vec::new(),
        };
    }
    let mut prev_set: FxHashSet<&[char]> = FxHashSet::default();
    prev_set.reserve(prev.len() - 7);
    for i in 0..=(prev.len() - 8) {
        prev_set.insert(&prev[i..i + 8]);
    }
    let total_current_grams = (curr.len() - 7) as u32;
    let mut matched_grams = 0u32;
    let mut sample_phrases = Vec::with_capacity(5);
    let mut seen_samples: FxHashSet<&[char]> = FxHashSet::default();
    for i in 0..=(curr.len() - 8) {
        let g = &curr[i..i + 8];
        if prev_set.contains(g) {
            matched_grams += 1;
            if sample_phrases.len() < 5 && seen_samples.insert(g) {
                sample_phrases.push(g.iter().collect());
            }
        }
    }
    let ratio = if total_current_grams > 0 {
        round_metric(matched_grams as f64 / total_current_grams as f64, 4)
    } else {
        0.0
    };
    CrossChapterEightGramReport {
        checked: true,
        overlap_ratio: ratio,
        matched_grams,
        total_current_grams,
        sample_phrases,
    }
}

// ── 6-Dim AI-Slop Entropy & Dialogue Tag Monotony ──

fn analyze_sentence_entropy(view: &ParsedProseView<'_>) -> (u32, u32, Vec<String>, Vec<String>, u32) {
    struct SentRec<'a> {
        len: usize,
        pid: &'a str,
        line: u32,
    }
    let mut sentences: Vec<SentRec<'_>> = Vec::new();
    for para in &view.paragraphs {
        for part in para
            .raw
            .split(|c| matches!(c, '。' | '！' | '？' | '!' | '?'))
        {
            let len = count_visible_u16(part);
            if len >= 4 {
                sentences.push(SentRec {
                    len,
                    pid: para.paragraph_id.as_str(),
                    line: para.line,
                });
            }
        }
    }
    if sentences.len() < 6 {
        return (0, 0, Vec::new(), Vec::new(), 1);
    }

    let n_f = sentences.len() as f64;
    let mean = sentences.iter().map(|s| s.len as f64).sum::<f64>() / n_f;
    let var = sentences
        .iter()
        .map(|s| (s.len as f64 - mean).powi(2))
        .sum::<f64>()
        / n_f;
    let cv = if mean > 0.0 { var.sqrt() / mean } else { 0.0 };

    let mut bins = [0usize; 6];
    for s in &sentences {
        let idx = if s.len < 10 {
            0
        } else if s.len < 18 {
            1
        } else if s.len < 28 {
            2
        } else if s.len < 40 {
            3
        } else if s.len < 56 {
            4
        } else {
            5
        };
        bins[idx] += 1;
    }
    let mut entropy = 0.0f64;
    for &c in &bins {
        if c > 0 {
            let p = c as f64 / n_f;
            entropy -= p * p.log2();
        }
    }
    let norm_entropy = entropy / 6.0f64.log2();

    let mut mono_runs: Vec<(&str, u32, String)> = Vec::new();
    let mut run_start = 0usize;
    for i in 1..=sentences.len() {
        let prev = &sentences[i - 1];
        if let Some(curr) = sentences.get(i) {
            if curr.len.abs_diff(prev.len) <= 4 {
                continue;
            }
        }
        let run_len = i - run_start;
        if run_len >= 4 {
            let head = &sentences[run_start];
            mono_runs.push((
                head.pid,
                head.line,
                format!("连续 {run_len} 句字长齐整（约 {} 字）", head.len),
            ));
        }
        run_start = i;
    }

    let cv_pen = if cv < 0.42 {
        ((0.42 - cv) / 0.42) * 55.0
    } else {
        0.0
    };
    let ent_pen = if norm_entropy < 0.68 {
        ((0.68 - norm_entropy) / 0.68) * 35.0
    } else {
        0.0
    };
    let run_pen = (mono_runs.len() as f64 * 14.0).min(30.0);
    let score = clamp_score(cv_pen + ent_pen + run_pen);

    let mut pids = Vec::new();
    let mut seen: FxHashSet<&str> = FxHashSet::default();
    for r in &mono_runs {
        if seen.insert(r.0) {
            pids.push(r.0.to_string());
        }
    }
    let mut samples = Vec::new();
    if score >= 22 {
        samples.push(format!(
            "句长变异系数 CV={:.2}，熵={:.2}",
            cv, norm_entropy
        ));
    }
    for r in mono_runs.iter().take(3) {
        samples.push(r.2.clone());
    }
    let first_line = mono_runs
        .first()
        .map(|r| r.1)
        .or_else(|| view.paragraphs.first().map(|p| p.line))
        .unwrap_or(1);
    let hits = mono_runs.len() as u32 + u32::from(cv < 0.3);
    (score, hits, samples, pids, first_line)
}

fn analyze_dialogue_tag_monotony(
    view: &ParsedProseView<'_>,
) -> (u32, u32, Vec<String>, Vec<String>, u32) {
    let m = matchers();
    let mut tag_counts: FxHashMap<String, u32> = FxHashMap::default();
    let mut tag_order: Vec<String> = Vec::new();
    let mut tag_pids: FxHashMap<String, Vec<String>> = FxHashMap::default();
    let mut total_tags = 0u32;
    let mut first_line = 1u32;

    for para in &view.paragraphs {
        for cap in m.dialogue_tag_re.captures_iter(para.raw) {
            let raw_tag = cap
                .get(1)
                .or_else(|| cap.get(0))
                .map_or("", |g| g.as_str())
                .trim_end_matches('：');
            if total_tags == 0 {
                first_line = para.line;
            }
            total_tags += 1;
            let key = raw_tag.to_string();
            let entry = tag_counts.entry(key.clone()).or_insert_with(|| {
                tag_order.push(key.clone());
                0
            });
            *entry += 1;
            let list = tag_pids.entry(key).or_default();
            if !list.iter().any(|p| p == &para.paragraph_id) {
                list.push(para.paragraph_id.clone());
            }
        }
    }
    if total_tags < 3 {
        return (0, 0, Vec::new(), Vec::new(), first_line);
    }

    let mut sorted: Vec<(String, u32)> = tag_order
        .into_iter()
        .map(|k| {
            let c = tag_counts[&k];
            (k, c)
        })
        .collect();
    sorted.sort_by(|a, b| b.1.cmp(&a.1));
    let (top_tag, top_count) = sorted[0].clone();
    let dominance = top_count as f64 / total_tags as f64;
    let unique_ratio = sorted.len() as f64 / total_tags as f64;

    let dom_pen = if dominance > 0.55 {
        ((dominance - 0.55) / 0.45) * 65.0
    } else {
        0.0
    };
    let rep_bonus = if top_count >= 4 {
        ((top_count - 3) as f64 * 10.0).min(35.0)
    } else {
        0.0
    };
    let low_div = if unique_ratio < 0.4 { 15.0 } else { 0.0 };
    let score = clamp_score(dom_pen + rep_bonus + low_div);

    if score >= 22 {
        let samples = sorted
            .iter()
            .take(3)
            .map(|(t, c)| format!("「{t}」重复 {c}/{total_tags} 次"))
            .collect();
        let pids = tag_pids.remove(&top_tag).unwrap_or_default();
        (score, top_count, samples, pids, first_line)
    } else {
        (score, 0, Vec::new(), Vec::new(), first_line)
    }
}

// ── Exported N-API Functions ──

#[napi]
pub fn split_numbered_paragraphs_native(text: String) -> Vec<AiSlopParagraphSpan> {
    let norm = normalize_lf(&text);
    let mut spans = Vec::new();
    let mut offset = 0usize;
    let mut para_idx = 0u32;
    for (i, raw_line) in norm.split('\n').enumerate() {
        let u16_len = str_utf16_len(raw_line);
        if !raw_line.trim().is_empty() {
            para_idx += 1;
            spans.push(AiSlopParagraphSpan {
                paragraph_id: format!("P{para_idx}"),
                paragraph_index: para_idx,
                start: offset as u32,
                end: (offset + u16_len) as u32,
                line: (i + 1) as u32,
                text: raw_line.to_string(),
            });
        }
        offset += u16_len + 1;
    }
    spans
}

#[napi]
pub fn has_concrete_physical_action_native(text: String) -> bool {
    count_screen_action_verbs(&text) > 0
}

#[napi]
pub fn detect_pseudo_transition_formulas_native(
    text: String,
    options: Option<PseudoTransitionOptions>,
) -> PseudoTransitionFormulaReport {
    let opts = options.unwrap_or_default();
    let ignore_terms: Vec<String> = opts
        .ignore_terms
        .unwrap_or_default()
        .into_iter()
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .collect();
    let respect_dialogue = opts.respect_dialogue_mask.unwrap_or(true);
    let norm = normalize_lf(&text);
    let view = parse_prose_view(&norm);
    detect_pseudo_transition_from_view(&view, &ignore_terms, respect_dialogue)
}

#[napi]
pub fn compute_cross_chapter_eight_gram_overlap_native(
    current_text: String,
    prev_text: String,
) -> CrossChapterEightGramReport {
    compute_eight_gram_impl(&current_text, &prev_text)
}

#[napi]
pub fn compute_screenwriting_prose_scales_native(
    text: String,
    options: Option<ScreenwritingProseScalesOptions>,
) -> ScreenwritingProseScalesReport {
    let norm = normalize_lf(&text);
    let view = parse_prose_view(&norm);
    compute_screenwriting_scales_from_view(&view, &options.unwrap_or_default())
}

#[napi]
pub fn compute_literary_stylometrics_native(
    text: String,
    options: Option<LiteraryStylometricsOptions>,
) -> LiteraryStylometricsReport {
    let opts = options.unwrap_or_default();
    let ignore_terms: Vec<String> = opts
        .ignore_terms
        .unwrap_or_default()
        .into_iter()
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .collect();
    let respect_dialogue = opts.respect_dialogue_mask.unwrap_or(true);
    let norm = normalize_lf(&text);
    let view = parse_prose_view(&norm);
    compute_literary_stylometrics_from_view(
        &view,
        &ignore_terms,
        respect_dialogue,
        opts.known_character_names,
        opts.expression_light,
        opts.cadence_projection,
    )
}

#[napi]
pub fn scan_prose_full_fused(
    text: String,
    options: Option<FusedProseScanOptions>,
) -> FusedProseScanResult {
    let m = matchers();
    let opts = options.unwrap_or_default();
    let ignore_terms: Vec<String> = opts
        .ignore_terms
        .unwrap_or_default()
        .into_iter()
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty())
        .collect();
    let respect_dialogue = opts.respect_dialogue_mask.unwrap_or(true);

    let norm = normalize_lf(&text);
    let view = parse_prose_view(&norm);
    let kilo = (view.visible_chars as f64 / 1000.0).max(0.25);

    let cliche = collect_para_hits(
        &view,
        Some(&m.cliche_ac),
        None,
        &ignore_terms,
        respect_dialogue,
        false,
    );
    let cliche_pk = round_metric(cliche.hits as f64 / kilo, 2);
    let cliche_score = clamp_score(cliche_pk * 18.0);

    let parallel = collect_para_hits(
        &view,
        None,
        Some(&m.parallelism),
        &ignore_terms,
        respect_dialogue,
        false,
    );
    let parallel_pk = round_metric(parallel.hits as f64 / kilo, 2);
    let parallel_score = clamp_score(parallel_pk * 24.0);

    let abstract_h = collect_para_hits(
        &view,
        None,
        Some(&m.abstract_adj),
        &ignore_terms,
        respect_dialogue,
        false,
    );
    let abstract_pk = round_metric(abstract_h.hits as f64 / kilo, 2);
    let abstract_score = clamp_score(abstract_pk * 20.0);

    let (ent_score, ent_hits, ent_samples, ent_pids, ent_line) = analyze_sentence_entropy(&view);
    let ent_pk = round_metric(ent_hits as f64 / kilo, 2);

    let preachy = collect_para_hits(
        &view,
        None,
        Some(&m.preachy_end),
        &ignore_terms,
        false,
        true,
    );
    let preachy_pk = round_metric(preachy.hits as f64 / kilo, 2);
    let preachy_score = clamp_score(preachy.hits as f64 * 28.0);

    let (dlg_score, dlg_hits, dlg_samples, dlg_pids, dlg_line) =
        analyze_dialogue_tag_monotony(&view);
    let dlg_pk = round_metric(dlg_hits as f64 / kilo, 2);

    let dimensions = AiSlopSixDimensions {
        cliche_density: AiSlopDimensionScore {
            dimension: "clicheDensity".into(),
            label: "高频AI套话密度".into(),
            score: cliche_score,
            level: score_to_level(cliche_score).into(),
            hits: cliche.hits,
            per_kilo: cliche_pk,
            samples: cliche.samples,
            paragraph_ids: cliche.paragraph_ids,
        },
        parallelism_overload: AiSlopDimensionScore {
            dimension: "parallelismOverload".into(),
            label: "排比与三段式过载".into(),
            score: parallel_score,
            level: score_to_level(parallel_score).into(),
            hits: parallel.hits,
            per_kilo: parallel_pk,
            samples: parallel.samples,
            paragraph_ids: parallel.paragraph_ids,
        },
        abstract_adjectives: AiSlopDimensionScore {
            dimension: "abstractAdjectives".into(),
            label: "抽象形容词与情绪贴签堆砌".into(),
            score: abstract_score,
            level: score_to_level(abstract_score).into(),
            hits: abstract_h.hits,
            per_kilo: abstract_pk,
            samples: abstract_h.samples,
            paragraph_ids: abstract_h.paragraph_ids,
        },
        sentence_entropy: AiSlopDimensionScore {
            dimension: "sentenceEntropy".into(),
            label: "句长熵与节奏板结度".into(),
            score: ent_score,
            level: score_to_level(ent_score).into(),
            hits: ent_hits,
            per_kilo: ent_pk,
            samples: ent_samples,
            paragraph_ids: ent_pids,
        },
        preachy_ending: AiSlopDimensionScore {
            dimension: "preachyEnding".into(),
            label: "说教总结与预告尾句".into(),
            score: preachy_score,
            level: score_to_level(preachy_score).into(),
            hits: preachy.hits,
            per_kilo: preachy_pk,
            samples: preachy.samples,
            paragraph_ids: preachy.paragraph_ids,
        },
        dialogue_tag_monotony: AiSlopDimensionScore {
            dimension: "dialogueTagMonotony".into(),
            label: "对话标签单调度".into(),
            score: dlg_score,
            level: score_to_level(dlg_score).into(),
            hits: dlg_hits,
            per_kilo: dlg_pk,
            samples: dlg_samples,
            paragraph_ids: dlg_pids,
        },
    };

    let weighted = cliche_score as f64 * 0.24
        + parallel_score as f64 * 0.16
        + abstract_score as f64 * 0.18
        + ent_score as f64 * 0.16
        + preachy_score as f64 * 0.14
        + dlg_score as f64 * 0.12;
    let overall_score = clamp_score(weighted);
    let severity = if overall_score >= 65 {
        "high"
    } else if overall_score >= 40 {
        "elevated"
    } else if overall_score >= 20 {
        "watch"
    } else {
        "clean"
    };

    let mut flagged_paragraph_ids = Vec::new();
    let mut flagged_seen: FxHashSet<String> = FxHashSet::default();
    let mut push_dim_pids = |dim: &AiSlopDimensionScore| {
        if dim.level != "ok" {
            for pid in &dim.paragraph_ids {
                if flagged_seen.insert(pid.clone()) {
                    flagged_paragraph_ids.push(pid.clone());
                }
            }
        }
    };
    push_dim_pids(&dimensions.cliche_density);
    push_dim_pids(&dimensions.parallelism_overload);
    push_dim_pids(&dimensions.abstract_adjectives);
    push_dim_pids(&dimensions.sentence_entropy);
    push_dim_pids(&dimensions.preachy_ending);
    push_dim_pids(&dimensions.dialogue_tag_monotony);

    let literary_stylometrics = compute_literary_stylometrics_from_view(
        &view,
        &ignore_terms,
        respect_dialogue,
        opts.known_character_names,
        opts.expression_light,
        opts.cadence_projection,
    );
    let pseudo_transition_formula =
        detect_pseudo_transition_from_view(&view, &ignore_terms, respect_dialogue);
    if pseudo_transition_formula.detected {
        for pid in &pseudo_transition_formula.paragraph_ids {
            if flagged_seen.insert(pid.clone()) {
                flagged_paragraph_ids.push(pid.clone());
            }
        }
    }

    let cross_chapter_eight_gram = opts
        .previous_chapter_text
        .as_deref()
        .filter(|s| !s.is_empty())
        .map(|prev| compute_eight_gram_impl(&text, prev));

    FusedProseScanResult {
        visible_chars: view.visible_chars as u32,
        paragraph_count: view.paragraphs.len() as u32,
        overall_score,
        severity: severity.to_string(),
        dimensions,
        first_lines: AiSlopFirstLines {
            cliche_density: cliche.first_line,
            parallelism_overload: parallel.first_line,
            abstract_adjectives: abstract_h.first_line,
            sentence_entropy: ent_line,
            preachy_ending: preachy.first_line,
            dialogue_tag_monotony: dlg_line,
        },
        flagged_paragraph_ids,
        literary_stylometrics,
        pseudo_transition_formula,
        cross_chapter_eight_gram,
    }
}

#[napi]
pub fn align_excerpt_to_complete_rhythm_unit_native(
    full_text: String,
    start_offset: u32,
    end_offset: u32,
    max_chars: Option<u32>,
) -> AlignedRhythmUnitExcerpt {
    let m = matchers();
    if full_text.is_empty() {
        return AlignedRhythmUnitExcerpt {
            excerpt: String::new(),
            start_offset: 0,
            end_offset: 0,
            expanded_to_unit_boundary: false,
        };
    }
    let map = crate::utf16::Utf16IndexMap::new(&full_text);
    let len_u16 = map.utf16_len();
    let raw_start = (start_offset as usize).min(len_u16);
    let raw_end = (end_offset as usize).min(len_u16);
    let clamped_start = raw_start.min(raw_end);
    let clamped_end = raw_start.max(raw_end);

    struct BlockPara<'a> {
        u16_start: usize,
        u16_end: usize,
        text: &'a str,
        scene_block_id: usize,
        is_dialogue: bool,
    }

    let bytes = full_text.as_bytes();
    let mut paragraphs: Vec<BlockPara<'_>> = Vec::new();
    let mut b_cur = 0usize;
    let mut u16_cur = 0usize;
    let mut scene_block_id = 0usize;
    let mut blank_run = 0usize;

    loop {
        let nl = memchr::memchr(b'\n', &bytes[b_cur..]).map(|off| b_cur + off);
        let line_end = nl.unwrap_or(bytes.len());
        let has_cr = line_end > b_cur && bytes[line_end - 1] == b'\r';
        let content_end = if has_cr { line_end - 1 } else { line_end };
        let raw_line = &full_text[b_cur..content_end];
        let line_u16_len = str_utf16_len(raw_line);
        let trimmed = raw_line.trim();
        if trimmed.is_empty() {
            blank_run += 1;
            if blank_run >= 2 && !paragraphs.is_empty() {
                scene_block_id += 1;
            }
        } else if m.scene_break_re.is_match(trimmed) {
            if !paragraphs.is_empty() {
                scene_block_id += 1;
            }
            blank_run = 0;
        } else {
            blank_run = 0;
            let dlg = extract_dialogue_chars(raw_line);
            let trim_u16 = str_utf16_len(trimmed).max(1);
            paragraphs.push(BlockPara {
                u16_start: u16_cur,
                u16_end: u16_cur + line_u16_len,
                text: raw_line,
                scene_block_id,
                is_dialogue: dlg > 0 && (dlg as f64 / trim_u16 as f64) >= 0.4,
            });
        }
        if let Some(nl_pos) = nl {
            u16_cur += line_u16_len + if has_cr { 2 } else { 1 };
            b_cur = nl_pos + 1;
        } else {
            break;
        }
    }

    if paragraphs.is_empty() {
        let s_b = map.utf16_to_byte(clamped_start);
        let e_b = map.utf16_to_byte(clamped_end);
        return AlignedRhythmUnitExcerpt {
            excerpt: full_text[s_b..e_b].to_string(),
            start_offset: clamped_start as u32,
            end_offset: clamped_end as u32,
            expanded_to_unit_boundary: false,
        };
    }

    let first_idx = paragraphs
        .iter()
        .position(|p| p.u16_end > clamped_start)
        .unwrap_or(paragraphs.len() - 1);
    let mut last_idx = first_idx;
    for (i, p) in paragraphs.iter().enumerate().skip(first_idx) {
        if p.u16_start < clamped_end {
            last_idx = i;
        } else {
            break;
        }
    }

    let effective_max = max_chars.filter(|&v| v > 0).unwrap_or(2400) as usize;
    let start_block = paragraphs[first_idx].scene_block_id;
    let end_block = paragraphs[last_idx].scene_block_id;

    let is_continuation = |idx: usize| -> bool {
        let p = &paragraphs[idx];
        m.continuation_start_re.is_match(p.text.trim())
            || (p.is_dialogue
                && idx > 0
                && paragraphs[idx - 1].scene_block_id == p.scene_block_id
                && paragraphs[idx - 1].is_dialogue)
    };
    let has_closing_sense = |idx: usize| -> bool {
        let p = &paragraphs[idx];
        let trimmed = p.text.trim();
        let without_tail_q = trimmed.trim_end_matches(|c| matches!(c, '”' | '」' | '』' | '"' | '\''));
        if without_tail_q.ends_with(['？', '?', '…']) || without_tail_q.ends_with("——") {
            return false;
        }
        if m.closing_sense_re.is_match(trimmed) {
            return true;
        }
        if p.is_dialogue
            && idx + 1 < paragraphs.len()
            && paragraphs[idx + 1].scene_block_id == p.scene_block_id
            && paragraphs[idx + 1].is_dialogue
        {
            return false;
        }
        trimmed.ends_with(['。', '！', '”', '」', '』', '"'])
    };

    let mut lo = first_idx;
    let mut hi = last_idx;
    for _ in 0..2 {
        if lo == 0 || paragraphs[lo - 1].scene_block_id != start_block {
            break;
        }
        if !(hi - lo + 1 < 3 || is_continuation(lo)) {
            break;
        }
        if paragraphs[hi].u16_end - paragraphs[lo - 1].u16_start > effective_max {
            break;
        }
        lo -= 1;
        if !is_continuation(lo) && hi - lo + 1 >= 3 {
            break;
        }
    }
    for _ in 0..2 {
        if hi + 1 >= paragraphs.len() || paragraphs[hi + 1].scene_block_id != end_block {
            break;
        }
        if m.new_unit_open_re.is_match(paragraphs[hi + 1].text.trim()) {
            break;
        }
        if !(hi - lo + 1 < 3 || !has_closing_sense(hi)) {
            break;
        }
        if paragraphs[hi + 1].u16_end - paragraphs[lo].u16_start > effective_max {
            break;
        }
        hi += 1;
        if has_closing_sense(hi) && hi - lo + 1 >= 3 {
            break;
        }
    }

    let final_start = paragraphs[lo].u16_start;
    let mut final_end = paragraphs[hi].u16_end;
    if final_end - final_start > effective_max {
        let cap_end_u16 = (final_start + effective_max).min(len_u16);
        let s_b = map.utf16_to_byte(final_start);
        let e_b = map.utf16_to_byte(cap_end_u16);
        let capped = &full_text[s_b..e_b];
        let mut snapped_u16 = 0usize;
        let mut cur_u16 = 0usize;
        let chars: Vec<char> = capped.chars().collect();
        for (i, &c) in chars.iter().enumerate() {
            let c_u16 = c.len_utf16();
            if matches!(c, '。' | '！' | '？' | '!' | '?') {
                let mut cand = cur_u16 + c_u16;
                if let Some(&nc) = chars.get(i + 1) {
                    if matches!(nc, '”' | '」' | '』' | '"' | '\'') {
                        cand += nc.len_utf16();
                    }
                }
                if cand <= effective_max {
                    snapped_u16 = cand;
                }
            } else if c == '\n'
                || (c == '.' && chars.get(i + 1).map_or(true, |nc| nc.is_whitespace()))
            {
                let cand = cur_u16 + c_u16;
                if cand <= effective_max {
                    snapped_u16 = cand;
                }
            }
            cur_u16 += c_u16;
        }
        let min_snap = effective_max.min(20);
        final_end = final_start + if snapped_u16 >= min_snap { snapped_u16 } else { effective_max };
    }

    let s_b = map.utf16_to_byte(final_start);
    let e_b = map.utf16_to_byte(final_end);
    AlignedRhythmUnitExcerpt {
        excerpt: full_text[s_b..e_b].to_string(),
        start_offset: final_start as u32,
        end_offset: final_end as u32,
        expanded_to_unit_boundary: final_start != clamped_start || final_end != clamped_end,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fused_prose_scan_detects_cliches_pseudo_transitions_and_steady_cool_exemption() {
        let text = "空气仿佛凝固，他的眼中闪过一丝难以言喻的复杂情绪。气氛骤然一变。\n\n他推开铁门，迈步走入雨中。这一刻，他终于懂得，一切才刚刚开始。";
        let res = scan_prose_full_fused(
            text.into(),
            Some(FusedProseScanOptions {
                expression_light: Some("steady_cool".into()),
                ..Default::default()
            }),
        );
        assert!(res.dimensions.cliche_density.hits >= 2);
        assert!(res.dimensions.preachy_ending.hits >= 1);
        assert!(res.pseudo_transition_formula.detected);
        assert!(
            res.literary_stylometrics
                .screenwriting_scales
                .emotional_punctuation_density
                .restrained_style_exempt
        );
        assert!(res.literary_stylometrics.lexical_diversity.token_count > 0);
    }

    #[test]
    fn eight_gram_overlap_matches_repeated_passage() {
        let a = "北境星门在寒冬子夜缓缓开启，守门长老点燃青铜古灯。";
        let b = "北境星门在寒冬子夜缓缓开启，众人仰望星海。";
        let r = compute_cross_chapter_eight_gram_overlap_native(a.into(), b.into());
        assert!(r.checked);
        assert!(r.matched_grams >= 6);
        assert!(r.overlap_ratio > 0.2);
    }
}
