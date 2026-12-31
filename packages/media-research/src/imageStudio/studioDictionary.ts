import fs from 'node:fs';
import path from 'node:path';
import { resolveClosureDataDir } from '@closure/shell-core/bootstrap/closureUserDirs';

function resolveStudioDictionaryDir(): string {
  if (process.env.CLOSURE_APP_DATA_DIR && process.env.CLOSURE_APP_DATA_DIR.trim()) {
    return process.env.CLOSURE_APP_DATA_DIR.trim();
  }
  return resolveClosureDataDir();
}

export type StudioTagCategory =
  | 'ArtistEra'
  | 'Subject'
  | 'Identity'
  | 'Body'
  | 'Clothing'
  | 'Action'
  | 'Environment'
  | 'Composition'
  | 'StyleQuality'
  | 'Unsorted';

export interface StudioDictionaryEntry {
  zh: string;
  category: StudioTagCategory;
  source: 'builtin' | 'user' | 'ai';
  updatedAt: string;
}

export interface StudioDictionaryListItem extends StudioDictionaryEntry {
  key: string;
  tag: string;
}

const VALID_CATEGORIES = new Set<StudioTagCategory>([
  'ArtistEra',
  'Subject',
  'Identity',
  'Body',
  'Clothing',
  'Action',
  'Environment',
  'Composition',
  'StyleQuality',
  'Unsorted',
]);

export function normalizeCategory(raw: unknown): StudioTagCategory {
  if (typeof raw === 'string' && VALID_CATEGORIES.has(raw as StudioTagCategory)) {
    return raw as StudioTagCategory;
  }
  return 'Unsorted';
}

export function normalizeTagKey(raw: string): string {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_');
}

export function toSpaceTagKey(raw: string): string {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/_/g, ' ')
    .replace(/\s+/g, ' ');
}

const BUILTIN_TIMESTAMP = '2026-11-08T00:00:00.000Z';

const RAW_BUILTIN_TAGS: ReadonlyArray<readonly [string, string, StudioTagCategory]> = [
  // Subject
  ['1girl', '1个女孩', 'Subject'],
  ['2girls', '2个女孩', 'Subject'],
  ['3girls', '3个女孩', 'Subject'],
  ['multiple_girls', '多个女孩', 'Subject'],
  ['1boy', '1个男孩', 'Subject'],
  ['2boys', '2个男孩', 'Subject'],
  ['multiple_boys', '多个男孩', 'Subject'],
  ['solo', '单人', 'Subject'],
  ['solo_focus', '单人聚焦', 'Subject'],
  ['couple', '情侣/双人', 'Subject'],
  ['no_humans', '无人像/纯景物', 'Subject'],
  ['chibi', 'Q版人物', 'Subject'],
  [' duo', '双人组合', 'Subject'],

  // Identity
  ['elf', '精灵', 'Identity'],
  ['pointy_ears', '尖耳', 'Identity'],
  ['animal_ears', '兽耳', 'Identity'],
  ['cat_ears', '猫耳', 'Identity'],
  ['fox_ears', '狐耳', 'Identity'],
  ['rabbit_ears', '兔耳', 'Identity'],
  ['wolf_ears', '狼耳', 'Identity'],
  ['kemonomimi_mode', '兽耳娘模式', 'Identity'],
  ['angel', '天使', 'Identity'],
  ['demon_girl', '恶魔少女', 'Identity'],
  ['magical_girl', '魔法少女', 'Identity'],
  ['witch', '魔女', 'Identity'],
  ['maid', '女仆', 'Identity'],
  ['miko', '巫女', 'Identity'],
  ['knight', '骑士', 'Identity'],
  ['princess', '公主', 'Identity'],
  ['vampire', '吸血鬼', 'Identity'],
  ['cyborg', '赛博格/机械改造人', 'Identity'],
  ['halo', '头顶光环', 'Identity'],
  ['wings', '翅膀', 'Identity'],
  ['angel_wings', '天使羽翼', 'Identity'],
  ['demon_wings', '恶魔翅膀', 'Identity'],
  ['horns', '角', 'Identity'],
  ['tail', '尾巴', 'Identity'],
  ['cat_tail', '猫尾', 'Identity'],
  ['fox_tail', '狐尾', 'Identity'],

  // Body
  ['long_hair', '长发', 'Body'],
  ['very_long_hair', '及腰超长发', 'Body'],
  ['short_hair', '短发', 'Body'],
  ['medium_hair', '中长发', 'Body'],
  ['twintails', '双马尾', 'Body'],
  ['low_twintails', '低双马尾', 'Body'],
  ['ponytail', '单马尾', 'Body'],
  ['side_ponytail', '侧马尾', 'Body'],
  ['braid', '辫子', 'Body'],
  ['twin_braids', '双麻花辫', 'Body'],
  ['single_braid', '单麻花辫', 'Body'],
  ['hair_bun', '丸子头/发髻', 'Body'],
  ['double_bun', '双丸子头', 'Body'],
  ['bob_cut', '波波头', 'Body'],
  ['hime_cut', '姬发式', 'Body'],
  ['ahoge', '呆毛', 'Body'],
  ['bangs', '刘海', 'Body'],
  ['blunt_bangs', '齐刘海', 'Body'],
  ['swept_bangs', '斜刘海', 'Body'],
  ['parted_bangs', '中分/分刘海', 'Body'],
  ['hair_over_one_eye', '单眼遮发', 'Body'],
  ['floating_hair', '飘逸发丝', 'Body'],
  ['wavy_hair', '波浪卷发', 'Body'],
  ['curly_hair', '卷发', 'Body'],
  ['straight_hair', '直发', 'Body'],
  ['multicolored_hair', '挑染/多色发', 'Body'],
  ['gradient_hair', '渐变发色', 'Body'],
  ['blonde_hair', '金发', 'Body'],
  ['silver_hair', '银发', 'Body'],
  ['white_hair', '白发', 'Body'],
  ['black_hair', '黑发', 'Body'],
  ['brown_hair', '棕发', 'Body'],
  ['pink_hair', '粉发', 'Body'],
  ['blue_hair', '蓝发', 'Body'],
  ['light_blue_hair', '浅蓝发', 'Body'],
  ['purple_hair', '紫发', 'Body'],
  ['red_hair', '红发', 'Body'],
  ['green_hair', '绿发', 'Body'],
  ['grey_hair', '灰发', 'Body'],
  ['blue_eyes', '蓝瞳', 'Body'],
  ['red_eyes', '红瞳', 'Body'],
  ['golden_eyes', '金瞳', 'Body'],
  ['yellow_eyes', '黄瞳', 'Body'],
  ['green_eyes', '绿瞳', 'Body'],
  ['purple_eyes', '紫瞳', 'Body'],
  ['pink_eyes', '粉瞳', 'Body'],
  ['brown_eyes', '棕瞳', 'Body'],
  ['aqua_eyes', '水蓝瞳', 'Body'],
  ['heterochromia', '异色瞳', 'Body'],
  ['slit_pupils', '竖瞳', 'Body'],
  ['glowing_eyes', '发光瞳孔', 'Body'],
  ['pale_skin', '白皙皮肤', 'Body'],
  ['dark_skin', '深色皮肤', 'Body'],
  ['tan', '小麦色皮肤', 'Body'],
  ['slender', '修长体态', 'Body'],
  ['collarbone', '锁骨', 'Body'],
  ['bare_shoulders', '露肩', 'Body'],
  ['blush', '脸红/红晕', 'Body'],
  ['tears', '泪水', 'Body'],
  ['mole_under_eye', '泪痣', 'Body'],
  ['fang', '小虎牙', 'Body'],

  // Clothing
  ['dress', '连衣裙', 'Clothing'],
  ['white_dress', '白色连衣裙', 'Clothing'],
  ['black_dress', '黑色连衣裙', 'Clothing'],
  ['sundress', '夏日吊带裙', 'Clothing'],
  ['wedding_dress', '婚纱', 'Clothing'],
  ['evening_gown', '晚礼服', 'Clothing'],
  ['school_uniform', '校园制服', 'Clothing'],
  ['serafuku', '水手服', 'Clothing'],
  ['blazer', '西装外套', 'Clothing'],
  ['shirt', '衬衫', 'Clothing'],
  ['collared_shirt', '翻领衬衫', 'Clothing'],
  ['white_shirt', '白衬衫', 'Clothing'],
  ['sleeveless_shirt', '无袖上衣', 'Clothing'],
  ['sweater', '毛衣/针织衫', 'Clothing'],
  ['turtleneck_sweater', '高领毛衣', 'Clothing'],
  ['ribbed_sweater', '罗纹毛衣', 'Clothing'],
  ['cardigan', '针织开衫', 'Clothing'],
  ['hoodie', '连帽卫衣', 'Clothing'],
  ['jacket', '夹克外套', 'Clothing'],
  ['coat', '大衣/外套', 'Clothing'],
  ['trench_coat', '风衣', 'Clothing'],
  ['winter_coat', '冬装大衣', 'Clothing'],
  ['cape', '披风/斗篷', 'Clothing'],
  ['cloak', '长斗篷', 'Clothing'],
  ['hood', '兜帽', 'Clothing'],
  ['skirt', '半身裙', 'Clothing'],
  ['pleated_skirt', '百褶裙', 'Clothing'],
  ['miniskirt', '短裙', 'Clothing'],
  ['long_skirt', '长裙', 'Clothing'],
  ['shorts', '短裤', 'Clothing'],
  ['denim_shorts', '牛仔短裤', 'Clothing'],
  ['pants', '长裤', 'Clothing'],
  ['jeans', '牛仔裤', 'Clothing'],
  ['kimono', '和服', 'Clothing'],
  ['yukata', '浴衣', 'Clothing'],
  ['hanfu', '汉服', 'Clothing'],
  ['china_dress', '旗袍', 'Clothing'],
  ['cheongsam', '旗袍', 'Clothing'],
  ['gothic_lolita', '哥特洛丽塔装', 'Clothing'],
  ['frills', '荷叶边', 'Clothing'],
  ['lace', '蕾丝', 'Clothing'],
  ['ribbon', '丝带', 'Clothing'],
  ['hair_ribbon', '发带/蝴蝶结发饰', 'Clothing'],
  ['neck_ribbon', '颈部丝带', 'Clothing'],
  ['bow', '蝴蝶结', 'Clothing'],
  ['hair_bow', '蝴蝶结发饰', 'Clothing'],
  ['bowtie', '领结', 'Clothing'],
  ['necktie', '领带', 'Clothing'],
  ['scarf', '围巾', 'Clothing'],
  ['choker', '颈链/项圈', 'Clothing'],
  ['necklace', '项链', 'Clothing'],
  ['earrings', '耳环/耳饰', 'Clothing'],
  ['jewelry', '珠宝首饰', 'Clothing'],
  ['hair_ornament', '发饰', 'Clothing'],
  ['hair_flower', '发花', 'Clothing'],
  ['hairclip', '发夹', 'Clothing'],
  ['hairband', '发箍', 'Clothing'],
  ['crown', '王冠', 'Clothing'],
  ['tiara', '冕状头饰', 'Clothing'],
  ['hat', '帽子', 'Clothing'],
  ['witch_hat', '魔女帽', 'Clothing'],
  ['beret', '贝雷帽', 'Clothing'],
  ['straw_hat', '草帽', 'Clothing'],
  ['glasses', '眼镜', 'Clothing'],
  ['sunglasses', '太阳镜', 'Clothing'],
  ['eyepatch', '眼罩', 'Clothing'],
  ['mask', '面具/口罩', 'Clothing'],
  ['gloves', '手套', 'Clothing'],
  ['white_gloves', '白手套', 'Clothing'],
  ['black_gloves', '黑手套', 'Clothing'],
  ['fingerless_gloves', '露指手套', 'Clothing'],
  ['elbow_gloves', '长手套', 'Clothing'],
  ['thighhighs', '过膝长袜', 'Clothing'],
  ['black_thighhighs', '黑色过膝袜', 'Clothing'],
  ['white_thighhighs', '白色过膝袜', 'Clothing'],
  ['pantyhose', '连裤袜', 'Clothing'],
  ['kneehighs', '及膝袜', 'Clothing'],
  ['socks', '短袜', 'Clothing'],
  ['boots', '靴子', 'Clothing'],
  ['high_heels', '高跟鞋', 'Clothing'],
  ['loafers', '乐福鞋', 'Clothing'],
  ['shoes', '鞋子', 'Clothing'],
  ['barefoot', '赤足', 'Clothing'],
  ['armor', '铠甲', 'Clothing'],
  ['detached_sleeves', '分离式袖子', 'Clothing'],
  ['wide_sleeves', '宽袖/振袖', 'Clothing'],
  ['long_sleeves', '长袖', 'Clothing'],
  ['short_sleeves', '短袖', 'Clothing'],
  ['apron', '围裙', 'Clothing'],
  ['swimsuit', '泳装', 'Clothing'],

  // Action
  ['smile', '微笑', 'Action'],
  ['light_smile', '浅笑', 'Action'],
  ['grin', '露齿笑', 'Action'],
  ['laughing', '欢笑', 'Action'],
  ['open_mouth', '张嘴', 'Action'],
  ['closed_mouth', '闭嘴', 'Action'],
  ['closed_eyes', '闭眼', 'Action'],
  ['one_eye_closed', '单眼闭合/眨眼', 'Action'],
  ['wink', '眨眼', 'Action'],
  ['expressionless', '无表情/冷淡', 'Action'],
  ['serious', '严肃表情', 'Action'],
  ['frown', '蹙眉', 'Action'],
  ['angry', '生气', 'Action'],
  ['sad', '悲伤', 'Action'],
  ['crying', '哭泣', 'Action'],
  ['surprised', '惊讶', 'Action'],
  ['shy', '害羞', 'Action'],
  ['embarrassed', '羞怯', 'Action'],
  ['smug', '得意表情', 'Action'],
  ['sleepy', '困倦', 'Action'],
  ['sleeping', '睡眠中', 'Action'],
  ['looking_at_viewer', '看向观众/直视镜头', 'Action'],
  ['looking_away', '移开视线', 'Action'],
  ['looking_back', '回眸', 'Action'],
  ['looking_up', '仰视', 'Action'],
  ['looking_down', '俯视/低头', 'Action'],
  ['looking_to_the_side', '看向侧面', 'Action'],
  ['standing', '站立', 'Action'],
  ['sitting', '坐姿', 'Action'],
  ['kneeling', '跪坐/单膝跪', 'Action'],
  ['lying', '躺姿', 'Action'],
  ['walking', '行走', 'Action'],
  ['running', '奔跑', 'Action'],
  ['jumping', '跳跃', 'Action'],
  ['floating', '漂浮', 'Action'],
  ['flying', '飞翔', 'Action'],
  ['dancing', '起舞', 'Action'],
  ['leaning_forward', '身体前倾', 'Action'],
  ['arms_behind_back', '双手背在身后', 'Action'],
  ['crossed_arms', '双臂交叉抱胸', 'Action'],
  ['outstretched_arms', '张开双臂', 'Action'],
  ['reaching_out', '伸出手', 'Action'],
  ['hand_on_hip', '单手叉腰', 'Action'],
  ['hands_on_hips', '双手叉腰', 'Action'],
  ['hand_to_own_mouth', '手掩嘴', 'Action'],
  ['hand_on_own_chest', '手贴胸口', 'Action'],
  ['hand_on_own_cheek', '托腮/手贴脸颊', 'Action'],
  ['adjusting_hair', '整理头发', 'Action'],
  ['adjusting_glasses', '推眼镜', 'Action'],
  ['waving', '挥手', 'Action'],
  ['peace_sign', '比V手势', 'Action'],
  ['holding', '手持物品', 'Action'],
  ['holding_sword', '持剑', 'Action'],
  ['holding_book', '捧书', 'Action'],
  ['holding_umbrella', '撑伞', 'Action'],
  ['holding_flower', '手捧花朵', 'Action'],
  ['holding_cup', '端着杯子', 'Action'],
  ['reading', '阅读', 'Action'],
  ['drinking_tea', '品茶', 'Action'],
  ['praying', '祈祷', 'Action'],
  ['hugging', '拥抱', 'Action'],
  ['holding_hands', '牵手', 'Action'],

  // Environment
  ['outdoors', '户外', 'Environment'],
  ['indoors', '室内', 'Environment'],
  ['day', '白天', 'Environment'],
  ['night', '夜晚', 'Environment'],
  ['sunset', '日落/黄昏', 'Environment'],
  ['sunrise', '日出/黎明', 'Environment'],
  ['twilight', '暮色/逢魔时刻', 'Environment'],
  ['sunlight', '阳光', 'Environment'],
  ['dappled_sunlight', '斑驳树影阳光', 'Environment'],
  ['moonlight', '月光', 'Environment'],
  ['moon', '月亮', 'Environment'],
  ['full_moon', '满月', 'Environment'],
  ['crescent_moon', '新月/弯月', 'Environment'],
  ['starry_sky', '星空', 'Environment'],
  ['sky', '天空', 'Environment'],
  ['blue_sky', '蓝天', 'Environment'],
  ['cloud', '云朵', 'Environment'],
  ['cloudy_sky', '多云天空', 'Environment'],
  ['rain', '雨景', 'Environment'],
  ['snow', '雪景', 'Environment'],
  ['snowing', '飘雪', 'Environment'],
  ['wind', '微风/风吹', 'Environment'],
  ['fog', '薄雾', 'Environment'],
  ['forest', '森林', 'Environment'],
  ['woods', '树林', 'Environment'],
  ['tree', '树木', 'Environment'],
  ['cherry_blossoms', '樱花', 'Environment'],
  ['falling_petals', '飘落花瓣', 'Environment'],
  ['flower', '花朵', 'Environment'],
  ['flower_field', '花海/花田', 'Environment'],
  ['rose', '玫瑰', 'Environment'],
  ['sunflower', '向日葵', 'Environment'],
  ['lily', '百合花', 'Environment'],
  ['grass', '草地', 'Environment'],
  ['meadow', '草原', 'Environment'],
  ['mountain', '山峦', 'Environment'],
  ['ocean', '海洋', 'Environment'],
  ['sea', '大海', 'Environment'],
  ['beach', '海滩', 'Environment'],
  ['water', '水面/水景', 'Environment'],
  ['lake', '湖泊', 'Environment'],
  ['river', '河流', 'Environment'],
  ['reflection', '水面反射/倒影', 'Environment'],
  ['underwater', '水下', 'Environment'],
  ['city', '城市', 'Environment'],
  ['cityscape', '城市风光', 'Environment'],
  ['street', '街道', 'Environment'],
  ['alley', '小巷', 'Environment'],
  ['ruins', '废墟/遗迹', 'Environment'],
  ['castle', '城堡', 'Environment'],
  ['church', '教堂', 'Environment'],
  ['shrine', '神社', 'Environment'],
  ['torii', '鸟居', 'Environment'],
  ['classroom', '教室', 'Environment'],
  ['library', '图书馆', 'Environment'],
  ['bedroom', '卧室', 'Environment'],
  ['cafe', '咖啡馆', 'Environment'],
  ['window', '窗户', 'Environment'],
  ['stained_glass', '彩绘玻璃', 'Environment'],
  ['curtains', '窗帘', 'Environment'],
  ['bed', '床铺', 'Environment'],
  ['chair', '椅子', 'Environment'],
  ['table', '桌子', 'Environment'],
  ['bookshelf', '书架', 'Environment'],
  ['lantern', '灯笼/提灯', 'Environment'],
  ['candlelight', '烛光', 'Environment'],
  ['fireflies', '萤火虫', 'Environment'],
  ['sparkles', '星芒微光', 'Environment'],
  ['light_particles', '光粒', 'Environment'],
  ['lens_flare', '镜头光晕', 'Environment'],
  ['backlighting', '逆光', 'Environment'],
  ['cinematic_lighting', '电影感布光', 'Environment'],
  ['dramatic_lighting', '戏剧性光影', 'Environment'],
  ['rim_lighting', '轮廓光', 'Environment'],
  ['volumetric_lighting', '体积光/丁达尔光', 'Environment'],
  ['simple_background', '简洁背景', 'Environment'],
  ['white_background', '白色背景', 'Environment'],
  ['black_background', '黑色背景', 'Environment'],
  ['gradient_background', '渐变背景', 'Environment'],
  ['blurry_background', '背景虚化', 'Environment'],
  ['detailed_background', '精细背景', 'Environment'],

  // Composition
  ['close-up', '特写镜头', 'Composition'],
  ['portrait', '肖像构图', 'Composition'],
  ['headshot', '头部特写', 'Composition'],
  ['upper_body', '上半身', 'Composition'],
  ['cowboy_shot', '七分身/牛仔景别', 'Composition'],
  ['full_body', '全身构图', 'Composition'],
  ['wide_shot', '远景/广角镜头', 'Composition'],
  ['establishing_shot', '大远景/环境交代镜头', 'Composition'],
  ['from_above', '俯拍视角', 'Composition'],
  ['from_below', '仰拍视角', 'Composition'],
  ['from_side', '侧面视角', 'Composition'],
  ['from_behind', '背影视角', 'Composition'],
  ['profile', '侧脸轮廓', 'Composition'],
  ['pov', '第一人称视角 (POV)', 'Composition'],
  ['dutch_angle', '倾斜构图 (荷兰角)', 'Composition'],
  ['dynamic_angle', '动态视角', 'Composition'],
  ['dynamic_pose', '动态姿势', 'Composition'],
  ['foreshortening', '透视缩短', 'Composition'],
  ['fisheye', '鱼眼镜头', 'Composition'],
  ['depth_of_field', '景深效果', 'Composition'],
  ['bokeh', '散景光斑', 'Composition'],
  ['motion_blur', '动态模糊', 'Composition'],
  ['symmetry', '对称构图', 'Composition'],
  ['centered_composition', '居中构图', 'Composition'],
  [' framing', '框架构图', 'Composition'],

  // StyleQuality
  ['masterpiece', '杰作', 'StyleQuality'],
  ['best_quality', '最佳画质', 'StyleQuality'],
  ['high_quality', '高品质', 'StyleQuality'],
  ['amazing_quality', '惊艳画质', 'StyleQuality'],
  ['great_quality', '优秀画质', 'StyleQuality'],
  ['very_aesthetic', '极具美感', 'StyleQuality'],
  ['aesthetic', '唯美美学', 'StyleQuality'],
  ['absurdres', '超高分辨率', 'StyleQuality'],
  ['highres', '高分辨率', 'StyleQuality'],
  ['ultra-detailed', '极致细节', 'StyleQuality'],
  ['extremely_detailed', '极其精细', 'StyleQuality'],
  ['intricate_details', '繁复精致细节', 'StyleQuality'],
  ['official_art', '官方原画品质', 'StyleQuality'],
  ['illustration', '插画风格', 'StyleQuality'],
  ['fine_art_parody', '名画艺术感', 'StyleQuality'],
  ['watercolor_(medium)', '水彩画风', 'StyleQuality'],
  ['oil_painting_(medium)', '油画质感', 'StyleQuality'],
  ['ink_wash_painting', '水墨画风', 'StyleQuality'],
  ['sketch', '素描/速写', 'StyleQuality'],
  ['lineart', '线稿', 'StyleQuality'],
  ['monochrome', '单色/黑白', 'StyleQuality'],
  ['greyscale', '灰度色调', 'StyleQuality'],
  ['pastel_colors', '柔和粉彩配色', 'StyleQuality'],
  ['vibrant_colors', '鲜明饱和色彩', 'StyleQuality'],
  ['soft_lighting', '柔光', 'StyleQuality'],
  ['painterly', '厚涂绘本感', 'StyleQuality'],
  ['cel_shading', '赛璐璐平涂', 'StyleQuality'],
  ['impasto', '厚涂肌理', 'StyleQuality'],
  ['chromatic_aberration', '色差特效', 'StyleQuality'],
  ['film_grain', '胶片颗粒感', 'StyleQuality'],
  ['bad_anatomy', '人体结构崩坏(负面)', 'StyleQuality'],
  ['bad_hands', '手部崩坏(负面)', 'StyleQuality'],
  ['lowres', '低分辨率(负面)', 'StyleQuality'],
  ['worst_quality', '最差画质(负面)', 'StyleQuality'],
  ['low_quality', '低画质(负面)', 'StyleQuality'],
  ['blurry', '模糊(负面)', 'StyleQuality'],
  ['jpeg_artifacts', '压缩噪点(负面)', 'StyleQuality'],
  ['watermark', '水印(负面)', 'StyleQuality'],
  ['signature', '签名(负面)', 'StyleQuality'],
  ['extra_digits', '多余手指(负面)', 'StyleQuality'],

  // ArtistEra
  ['year_2024', '2024年代画风', 'ArtistEra'],
  ['year_2023', '2023年代画风', 'ArtistEra'],
  ['year_2022', '2022年代画风', 'ArtistEra'],
  ['retro_artstyle', '复古动漫风格', 'ArtistEra'],
  ['1990s_(style)', '90年代赛璐璐风', 'ArtistEra'],
  ['anime_coloring', '日式动画上色', 'ArtistEra'],
];

const BUILTIN_MAP = new Map<string, StudioDictionaryEntry>();
for (const [rawKey, zh, category] of RAW_BUILTIN_TAGS) {
  const key = normalizeTagKey(rawKey);
  if (!key) continue;
  BUILTIN_MAP.set(key, {
    zh,
    category,
    source: 'builtin',
    updatedAt: BUILTIN_TIMESTAMP,
  });
}

interface CustomDictionaryDiskData {
  entries: Record<string, StudioDictionaryEntry>;
  removedBuiltinKeys?: string[];
}

let memoryCustomEntries: Map<string, StudioDictionaryEntry> | null = null;
let memoryRemovedBuiltins: Set<string> | null = null;
let lastDictionaryDir: string | null = null;

function getDictionaryFilePath(): string | null {
  try {
    const dictDir = resolveStudioDictionaryDir();
    if (lastDictionaryDir !== dictDir) {
      lastDictionaryDir = dictDir;
      memoryCustomEntries = null;
      memoryRemovedBuiltins = null;
    }
    return path.join(dictDir, 'studio-dictionary.json');
  } catch {
    return null;
  }
}

function ensureLoaded(): {
  custom: Map<string, StudioDictionaryEntry>;
  removed: Set<string>;
} {
  const file = getDictionaryFilePath();
  if (memoryCustomEntries && memoryRemovedBuiltins) {
    return { custom: memoryCustomEntries, removed: memoryRemovedBuiltins };
  }
  memoryCustomEntries = new Map();
  memoryRemovedBuiltins = new Set();
  if (file && fs.existsSync(file)) {
    try {
      const parsed = JSON.parse(
        fs.readFileSync(file, 'utf-8'),
      ) as Partial<CustomDictionaryDiskData>;
      if (parsed && parsed.entries && typeof parsed.entries === 'object') {
        for (const [k, v] of Object.entries(parsed.entries)) {
          const norm = normalizeTagKey(k);
          if (norm && v && typeof v.zh === 'string') {
            memoryCustomEntries.set(norm, {
              zh: v.zh.trim(),
              category: normalizeCategory(v.category),
              source: v.source === 'ai' ? 'ai' : 'user',
              updatedAt: typeof v.updatedAt === 'string' ? v.updatedAt : new Date().toISOString(),
            });
          }
        }
      }
      if (Array.isArray(parsed?.removedBuiltinKeys)) {
        for (const k of parsed.removedBuiltinKeys) {
          const norm = normalizeTagKey(k);
          if (norm) memoryRemovedBuiltins.add(norm);
        }
      }
    } catch {
      // Ignore corrupt disk file and use in-memory defaults
    }
  }
  return { custom: memoryCustomEntries, removed: memoryRemovedBuiltins };
}

function persistCustomDictionary(): void {
  const { custom, removed } = ensureLoaded();
  const file = getDictionaryFilePath();
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const data: CustomDictionaryDiskData = {
      entries: Object.fromEntries(custom.entries()),
      removedBuiltinKeys: Array.from(removed),
    };
    fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf-8');
  } catch {
    // Test / read-only environment fallback
  }
}

export function getMergedDictionaryMap(): Map<string, StudioDictionaryEntry> {
  const { custom, removed } = ensureLoaded();
  const merged = new Map<string, StudioDictionaryEntry>();
  for (const [k, v] of BUILTIN_MAP.entries()) {
    if (!removed.has(k)) {
      merged.set(k, v);
    }
  }
  for (const [k, v] of custom.entries()) {
    merged.set(k, v);
  }
  return merged;
}

export function listDictionary(input: Record<string, unknown> = {}): {
  entries: Record<string, StudioDictionaryEntry>;
  items: StudioDictionaryListItem[];
  total: number;
} {
  const merged = getMergedDictionaryMap();
  const query = typeof input.query === 'string' ? input.query.trim().toLowerCase() : '';
  const categoryFilter =
    typeof input.category === 'string' && input.category !== 'all' ? input.category : '';
  const entries: Record<string, StudioDictionaryEntry> = {};
  const items: StudioDictionaryListItem[] = [];

  for (const [key, entry] of merged.entries()) {
    const spaceKey = toSpaceTagKey(key);
    entries[key] = entry;
    if (spaceKey !== key) {
      entries[spaceKey] = entry;
    }
    if (categoryFilter && entry.category !== categoryFilter) continue;
    if (
      query &&
      !key.includes(query) &&
      !spaceKey.includes(query) &&
      !entry.zh.toLowerCase().includes(query)
    ) {
      continue;
    }
    items.push({
      key: spaceKey,
      tag: spaceKey,
      ...entry,
    });
  }

  return {
    entries,
    items,
    total: items.length,
  };
}

export function lookupDictionary(input: Record<string, unknown> = {}): {
  entries: Record<string, StudioDictionaryEntry>;
} {
  const merged = getMergedDictionaryMap();
  const rawKeys = Array.isArray(input.keys)
    ? input.keys
    : Array.isArray(input.tags)
      ? input.tags
      : null;

  if (!rawKeys) {
    const all: Record<string, StudioDictionaryEntry> = {};
    for (const [key, entry] of merged.entries()) {
      const spaceKey = toSpaceTagKey(key);
      all[key] = entry;
      all[spaceKey] = entry;
    }
    return { entries: all };
  }

  const entries: Record<string, StudioDictionaryEntry> = {};
  for (const raw of rawKeys) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const norm = normalizeTagKey(trimmed);
    const spaceKey = toSpaceTagKey(trimmed);
    const hit = merged.get(norm);
    if (hit) {
      entries[trimmed] = hit;
      entries[trimmed.toLowerCase()] = hit;
      entries[norm] = hit;
      entries[spaceKey] = hit;
    } else if (norm.startsWith('artist:') || norm.startsWith('artist_')) {
      const artistName = toSpaceTagKey(norm.replace(/^artist[:_]/, ''));
      const artistEntry: StudioDictionaryEntry = {
        zh: `画师: ${artistName}`,
        category: 'ArtistEra',
        source: 'builtin',
        updatedAt: BUILTIN_TIMESTAMP,
      };
      entries[trimmed] = artistEntry;
      entries[trimmed.toLowerCase()] = artistEntry;
      entries[norm] = artistEntry;
      entries[spaceKey] = artistEntry;
    }
  }
  return { entries };
}

export function suggestDictionary(input: Record<string, unknown> = {}): {
  items: StudioDictionaryListItem[];
  suggestions: StudioDictionaryListItem[];
  entries: Record<string, StudioDictionaryEntry>;
} {
  const merged = getMergedDictionaryMap();
  const rawQuery =
    typeof input.query === 'string'
      ? input.query
      : typeof input.prefix === 'string'
        ? input.prefix
        : typeof input.keyword === 'string'
          ? input.keyword
          : '';
  const query = rawQuery.trim().toLowerCase();
  const normQuery = normalizeTagKey(query);
  const spaceQuery = toSpaceTagKey(query);
  const limit =
    typeof input.limit === 'number' && input.limit > 0 ? Math.min(input.limit, 100) : 24;
  const categoryFilter =
    typeof input.category === 'string' && input.category !== 'all' ? input.category : '';

  const prefixMatches: StudioDictionaryListItem[] = [];
  const substringMatches: StudioDictionaryListItem[] = [];

  for (const [key, entry] of merged.entries()) {
    if (categoryFilter && entry.category !== categoryFilter) continue;
    const spaceKey = toSpaceTagKey(key);
    const zhLower = entry.zh.toLowerCase();
    const item: StudioDictionaryListItem = {
      key: spaceKey,
      tag: spaceKey,
      ...entry,
    };

    if (!query) {
      prefixMatches.push(item);
      if (prefixMatches.length >= limit) break;
      continue;
    }

    if (key.startsWith(normQuery) || spaceKey.startsWith(spaceQuery) || zhLower.startsWith(query)) {
      prefixMatches.push(item);
    } else if (
      key.includes(normQuery) ||
      spaceKey.includes(spaceQuery) ||
      zhLower.includes(query)
    ) {
      substringMatches.push(item);
    }
  }

  const combined = [...prefixMatches, ...substringMatches].slice(0, limit);
  const entries: Record<string, StudioDictionaryEntry> = {};
  for (const item of combined) {
    entries[item.key] = {
      zh: item.zh,
      category: item.category,
      source: item.source,
      updatedAt: item.updatedAt,
    };
    entries[normalizeTagKey(item.key)] = entries[item.key];
  }

  return {
    items: combined,
    suggestions: combined,
    entries,
  };
}

export function setDictionaryEntry(input: Record<string, unknown> = {}): {
  ok: true;
  entry: StudioDictionaryListItem | null;
  entries: Record<string, StudioDictionaryEntry>;
  items: StudioDictionaryListItem[];
} {
  const rawKey =
    typeof input.key === 'string' ? input.key : typeof input.tag === 'string' ? input.tag : '';
  const norm = normalizeTagKey(rawKey);
  if (!norm) {
    const listed = listDictionary();
    return { ok: true, entry: null, entries: listed.entries, items: listed.items };
  }
  const { custom, removed } = ensureLoaded();
  removed.delete(norm);
  const now = new Date().toISOString();
  const existing = custom.get(norm) ?? BUILTIN_MAP.get(norm);
  const zh =
    typeof input.zh === 'string' && input.zh.trim()
      ? input.zh.trim()
      : (existing?.zh ?? toSpaceTagKey(norm));
  const category =
    input.category !== undefined
      ? normalizeCategory(input.category)
      : (existing?.category ?? 'Unsorted');
  const source: 'user' | 'ai' = input.source === 'ai' ? 'ai' : 'user';

  const saved: StudioDictionaryEntry = {
    zh,
    category,
    source,
    updatedAt: now,
  };
  custom.set(norm, saved);
  persistCustomDictionary();

  const spaceKey = toSpaceTagKey(norm);
  const listed = listDictionary();
  return {
    ok: true,
    entry: { key: spaceKey, tag: spaceKey, ...saved },
    entries: listed.entries,
    items: listed.items,
  };
}

export function setManyDictionaryEntries(input: Record<string, unknown> = {}): {
  ok: true;
  count: number;
  entries: Record<string, StudioDictionaryEntry>;
  items: StudioDictionaryListItem[];
} {
  const { custom, removed } = ensureLoaded();
  const now = new Date().toISOString();
  let count = 0;

  const rawEntries = input.entries ?? input.items;
  if (Array.isArray(rawEntries)) {
    for (const raw of rawEntries) {
      if (!raw || typeof raw !== 'object') continue;
      const rec = raw as Record<string, unknown>;
      const rawKey =
        typeof rec.key === 'string' ? rec.key : typeof rec.tag === 'string' ? rec.tag : '';
      const norm = normalizeTagKey(rawKey);
      if (!norm) continue;
      const existing = custom.get(norm) ?? BUILTIN_MAP.get(norm);
      const zh =
        typeof rec.zh === 'string' && rec.zh.trim()
          ? rec.zh.trim()
          : (existing?.zh ?? toSpaceTagKey(norm));
      const category =
        rec.category !== undefined
          ? normalizeCategory(rec.category)
          : (existing?.category ?? 'Unsorted');
      const source: 'user' | 'ai' = rec.source === 'ai' ? 'ai' : 'user';
      removed.delete(norm);
      custom.set(norm, { zh, category, source, updatedAt: now });
      count += 1;
    }
  } else if (rawEntries && typeof rawEntries === 'object') {
    for (const [rawKey, val] of Object.entries(rawEntries as Record<string, unknown>)) {
      const norm = normalizeTagKey(rawKey);
      if (!norm) continue;
      const existing = custom.get(norm) ?? BUILTIN_MAP.get(norm);
      if (typeof val === 'string') {
        removed.delete(norm);
        custom.set(norm, {
          zh: val.trim() || existing?.zh || toSpaceTagKey(norm),
          category: existing?.category ?? 'Unsorted',
          source: 'user',
          updatedAt: now,
        });
        count += 1;
      } else if (val && typeof val === 'object') {
        const rec = val as Record<string, unknown>;
        const zh =
          typeof rec.zh === 'string' && rec.zh.trim()
            ? rec.zh.trim()
            : (existing?.zh ?? toSpaceTagKey(norm));
        const category =
          rec.category !== undefined
            ? normalizeCategory(rec.category)
            : (existing?.category ?? 'Unsorted');
        const source: 'user' | 'ai' = rec.source === 'ai' ? 'ai' : 'user';
        removed.delete(norm);
        custom.set(norm, { zh, category, source, updatedAt: now });
        count += 1;
      }
    }
  }

  if (count > 0) {
    persistCustomDictionary();
  }
  const listed = listDictionary();
  return {
    ok: true,
    count,
    entries: listed.entries,
    items: listed.items,
  };
}

export function removeDictionaryEntry(input: Record<string, unknown> = {}): {
  ok: true;
  entries: Record<string, StudioDictionaryEntry>;
  items: StudioDictionaryListItem[];
} {
  const { custom, removed } = ensureLoaded();
  const keysToRemove: string[] = [];
  if (typeof input.key === 'string') keysToRemove.push(input.key);
  if (typeof input.tag === 'string') keysToRemove.push(input.tag);
  if (Array.isArray(input.keys)) {
    for (const k of input.keys) {
      if (typeof k === 'string') keysToRemove.push(k);
    }
  }

  let changed = false;
  for (const rawKey of keysToRemove) {
    const norm = normalizeTagKey(rawKey);
    if (!norm) continue;
    if (custom.delete(norm)) changed = true;
    if (BUILTIN_MAP.has(norm) && !removed.has(norm)) {
      removed.add(norm);
      changed = true;
    }
  }
  if (changed) {
    persistCustomDictionary();
  }
  const listed = listDictionary();
  return {
    ok: true,
    entries: listed.entries,
    items: listed.items,
  };
}
