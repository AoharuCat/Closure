import type { TavernOverlapKind } from '@closure/shared-contracts';

/**
 * Static regex signal tables for R9 four-class stratification and 6 Closure native-overlap categories.
 */

export const CLOSURE_NATIVE_FEATURE_KEYS: Readonly<Record<TavernOverlapKind, string>> =
  Object.freeze({
    memory_rag: 'tavernCompat.nativeOverlap.memoryRag',
    world_map: 'tavernCompat.nativeOverlap.worldMap',
    state_var_db: 'tavernCompat.nativeOverlap.stateVarDb',
    outline_structure: 'tavernCompat.nativeOverlap.outlineStructure',
    image_gen: 'tavernCompat.nativeOverlap.imageGen',
    auto_rewrite: 'tavernCompat.nativeOverlap.autoRewrite',
  });

export interface SignalPattern {
  readonly id: string;
  readonly regex: RegExp;
  readonly weight: number;
  readonly target: 'meta' | 'code' | 'both';
}

export const TRANSPORT_PATTERNS: readonly SignalPattern[] = [
  {
    id: 'twintail_marker',
    regex: /__twintailPlugin__|twintail-plugin|双马尾插件/i,
    weight: 8,
    target: 'both',
  },
  {
    id: 'fetch_monkey_patch',
    regex:
      /\b(?:window|globalThis|win|topWin)\.fetch\s*=|Object\.defineProperty\s*\([^,]+,\s*['"]fetch['"]/,
    weight: 5,
    target: 'code',
  },
  {
    id: 'llm_chat_endpoint_rx',
    regex:
      /\/v1\/(?:chat\/completions|responses|messages)|streamGenerateContent|\/api\/backends\/chat-completions\/generate/,
    weight: 4,
    target: 'code',
  },
  {
    id: 'sse_stream_decoder',
    regex:
      /\b(?:ProtocolStreamDecoder|StreamingUnmasker|IncrementalFieldExtractor|text\/event-stream|ReadableStream|input_json_delta|finish_reason)\b/,
    weight: 4,
    target: 'code',
  },
  {
    id: 'transport_meta_keywords',
    regex:
      /流式抗截断|流式解包|协议脱敏|模型传输|fetch\s*拦截|anti-truncation|stream\s*decoder|wire\s*escape/i,
    weight: 5,
    target: 'meta',
  },
  {
    id: 'synthetic_tool_carrier',
    regex: /\b(?:submit_story_output|transam_content|hulu_content|salvageIncompletePayload)\b/,
    weight: 5,
    target: 'code',
  },
];

export const PROMPT_REWRITE_PATTERNS: readonly SignalPattern[] = [
  {
    id: 'prompt_ready_event',
    regex: /\bCHAT_COMPLETION_PROMPT_READY\b|\bCHAT_COMPLETION_SETTINGS_READY\b/,
    weight: 5,
    target: 'code',
  },
  {
    id: 'message_formatter_hook',
    regex: /messageFormatter\.addHook\s*\(|BEFORE_REGEX|AFTER_REGEX/,
    weight: 4,
    target: 'code',
  },
  {
    id: 'prompt_slot_rewrite',
    regex:
      /\b(?:STITCH_SLOT_META|REVERSIBLE_RULES|BLUNT_RULES|ONE_WAY_RULES|stripRoutingTags|aliasReverseMap)\b/,
    weight: 6,
    target: 'code',
  },
  {
    id: 'huluhulu_meta',
    regex:
      /呼噜呼噜|顺毛急救|缝合体检|隐形面具|提示词预设|发包改写|prompt\s*rewrite|regex_scripts/i,
    weight: 5,
    target: 'meta',
  },
  {
    id: 'slash_rescue_button',
    regex: /\beventOnButton\b|\bgetButtonEvent\b|\btriggerSlash\b/,
    weight: 2,
    target: 'code',
  },
];

export const OVERLAP_PATTERNS: Readonly<Record<TavernOverlapKind, readonly SignalPattern[]>> = {
  memory_rag: [
    {
      id: 'fish_memory_id',
      regex: /\bfish[-_]?memory\b|fish-memory-pool-v1|\[DWM Rules\]/i,
      weight: 9,
      target: 'both',
    },
    {
      id: 'epistemic_graph_rag_id',
      regex: /\bst-epistemic-graph-rag\b|epistemic[-_\s]?graph[-_\s]?rag|<ta_graph_delta>/i,
      weight: 9,
      target: 'both',
    },
    {
      id: 'xiaobai_littlewhitebox_id',
      regex: /\b(?:xiaobai_ext|LittleWhiteBox|XBTasks)\b|小白X|内置档案馆/i,
      weight: 9,
      target: 'both',
    },
    {
      id: 'memory_rag_meta',
      regex:
        /\b(?:graph\s*rag|vector\s*memory|long[- ]term\s*memory|memory\s*summarizer|rag\s*memory)\b|记忆总结|长期记忆|向量记忆|认知图谱|动态世界书记忆|记忆管理插件/i,
      weight: 6,
      target: 'meta',
    },
    {
      id: 'memory_rag_code',
      regex:
        /\b(?:cosineSimilarity|embedText|vectorStore|summaryMemory|memoryPool|epistemicGraph|knowledgeGraph)\b/,
      weight: 5,
      target: 'code',
    },
  ],
  world_map: [
    {
      id: 'world_map_meta',
      regex:
        /\b(?:world[-_\s]?map|spatial[-_\s]?atlas|interactive[-_\s]?map|location[-_\s]?map)\b|世界地图|地图插件|地点地图|探索地图|空间地图/i,
      weight: 7,
      target: 'meta',
    },
    {
      id: 'world_map_code',
      regex:
        /\b(?:L\.map|leaflet|mapboxgl|worldMapNodes|travelDuration|mapCoordinates|renderWorldMap)\b/i,
      weight: 6,
      target: 'code',
    },
  ],
  state_var_db: [
    {
      id: 'mvu_gvu_id',
      regex: /\b(?:MagVarUpdate|GlobalVariableUpdate|MVU|GVU)\b|柏宝书|gvu包/i,
      weight: 9,
      target: 'meta',
    },
    {
      id: 'mvu_gvu_runtime_code',
      regex:
        /initializeGlobal\s*\(\s*['"]Mvu['"]|global_Mvu_initialized|\bMagVarUpdate\b|\bGlobalVariableUpdate\b|\bupdateVariablesWith\b|\bconformData\b/,
      weight: 8,
      target: 'code',
    },
    {
      id: 'state_var_db_meta',
      regex:
        /\b(?:state\s*variable|variable\s*framework|stat_data|rpg\s*database|table\s*database)\b|变量更新框架|状态变量库|状态栏数据库|表格数据库插件|数值状态机/i,
      weight: 6,
      target: 'meta',
    },
    {
      id: 'state_var_db_code',
      regex:
        /\b(?:stat_data|setChatVariables|insertOrAssignVariables|applyJsonPatchToState|variableSchema)\b/,
      weight: 5,
      target: 'code',
    },
  ],
  outline_structure: [
    {
      id: 'outline_structure_meta',
      regex:
        /\b(?:story[-_\s]?outline|plot[-_\s]?planner|chapter[-_\s]?outline|scene[-_\s]?planner|timeline[-_\s]?manager)\b|大纲管理|剧情大纲|章节规划|故事线管理|事件线规划|细纲插件/i,
      weight: 7,
      target: 'meta',
    },
    {
      id: 'outline_structure_code',
      regex:
        /\b(?:outlineNodes|chapterOutlineTree|plotBeatsManager|sceneGraphStore|storyTimeline)\b/i,
      weight: 6,
      target: 'code',
    },
  ],
  image_gen: [
    {
      id: 'image_gen_meta',
      regex:
        /智绘姬|\b(?:novelai|sd[-_\s]?webui|comfyui|txt2img|img2img|auto[-_\s]?illustrate|image[-_\s]?generator)\b|自动生图|插画生成|绘图插件|立绘生成/i,
      weight: 8,
      target: 'meta',
    },
    {
      id: 'image_gen_code',
      regex:
        /\/sdapi\/v1\/txt2img|\/api\/novelai\/generate|\/prompt\b.*comfy|generateNovelAiImage|\btriggerImageGeneration\b/i,
      weight: 7,
      target: 'code',
    },
  ],
  auto_rewrite: [
    {
      id: 'auto_rewrite_id',
      regex: /\b(?:SillyTavern-Auto-Rewrite|Auto[-_\s]?Rewrite)\b|自动改稿|自动重写|同楼双稿重写/i,
      weight: 9,
      target: 'both',
    },
    {
      id: 'auto_rewrite_code',
      regex:
        /\b(?:feedbackEntries|autoRewriteEnabled|rewriteTargetMessage|runAutoRewrite|generateQuietPrompt\s*\([^)]*rewrite)\b/i,
      weight: 7,
      target: 'code',
    },
    {
      id: 'auto_rewrite_meta',
      regex:
        /\b(?:auto[-_\s]?polisher|ai[-_\s]?proofreader|chapter[-_\s]?rewriter)\b|一键重写正文|AI审稿改写|自动润色改稿/i,
      weight: 6,
      target: 'meta',
    },
  ],
};

export const COMPLEMENTARY_META_PATTERNS: readonly SignalPattern[] = [
  {
    id: 'complementary_meta',
    regex:
      /服装设计|换装|穿搭|道具设计|招式灵感|配色面板|起名器|\b(?:outfit|costume|wardrobe|fashion|name[-_\s]?generator|dice[-_\s]?roller)\b/i,
    weight: 4,
    target: 'meta',
  },
];
