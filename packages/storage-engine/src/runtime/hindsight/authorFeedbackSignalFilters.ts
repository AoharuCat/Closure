/**
 * Pure deterministic noise filters and polarity gates for implicit author-feedback auto-retain.
 * Prevents session-control commands, short confirmations, option picks, questions, one-off edits,
 * and pasted novel prose from being misclassified as durable book/author craft preferences.
 */

export const STRONG_DURABLE_DIRECTIVE_RE =
  /(?:以后(?:都)?|今后|一直|全书|都不要|别再|记住|所有书|跨书|一贯|原则上|始终|永远|每本书|所有作品|全部作品|from\s+now\s+on|always\s+(?:avoid|keep|use)|remember\s+to|never\s+use|stop\s+writing)/i;

const SLASH_OR_SKILL_COMMAND_RE = /^(?:\/[a-zA-Z0-9_\u4e00-\u9fa5-]+|@[a-zA-Z0-9_-]+)(?:\s|$)/;

const MAX_SHORT_UTTERANCE_LEN = 80;

const PURE_ALPHANUMERIC_CHOICE_RE =
  /^(?:[a-zA-Z]|\d{1,3})(?:\s*[+&,./、，和与\-]\s*(?:[a-zA-Z]|\d{1,3}))*$/;

const OPTION_SELECTION_RE =
  /^(?:(?:好的|好|行|可以|嗯|那|我|就|先|请|那就)?[，,\s]*)?(?:(?:我|先|就)?(?:选|选择|采用|按|用|走|看))?(?:(?:方向|方案|选项|版本|路线|思路|组合|第)\s*[a-zA-Z0-9一二三四五六七八九十]+|[a-zA-Z0-9一二三四五六七八九十]+\s*(?:号|方案|方向|选项|版本|组合)|(?:[a-zA-Z]|\d{1,2})\s*[+&,./、，和与]\s*(?:[a-zA-Z]|\d{1,2})(?:\s*(?:组合|方案|方向))?)(?:[，,\s]*(?:吧|啊|呀|来|走|做|办|继续|就行|即可|可以|挺好|不错|没问题)){0,2}$/i;

const SINGLE_CONFIRMATION_SEGMENT_RE =
  /^(?:好|好哒|好咧|嗯嗯|嗯|哦|行|可以|没问题|同意|赞成|认可|收到|明白|知道|了解|确认|批准|通过|就这么做|就这么办|就这样|先这样|按这个来|就按这个来|按你说的来|照这个来|听你的|没意见|都行|都可以|挺好|不错|很好|太好|辛苦|谢谢|感谢|多谢|ok|okay|yes|yep|yeah|no|nope|sure|fine|lgtm|done|approved|sounds\s+good|go\s+ahead|got\s+it)[吧啊呀呢啦了的]?$/i;

const SINGLE_SESSION_CONTROL_SEGMENT_RE =
  /^(?:(?:请|帮我|帮忙|麻烦|先|现在|直接)\s*)?(?:(?:不要再|别再|先别|不要|别|不用|不必)\s*)?(?:继续(?:上一轮|上轮|上次|刚才|前面|之前|本轮|这轮|当前)?(?:的)?(?:对话|聊天|讨论|会话|话题|写作|创作|生成|输出|执行|推进|写|说|讲|做)?|接着(?:上一轮|刚才|前面|之前)?(?:说|写|讲|聊|做|来|往下|往下写|往下说|生成|输出|推进)?|(?:上一轮|上轮|上次|本轮|这轮|当前)(?:的)?(?:对话|聊天|讨论|会话)(?:继续|接着来|接着说|接着写|没说完|还没说完|断了|中断了)?|(?:新开|开启新|开始新|新建|结束|退出|清空|清除|重置|重开|重启|恢复|切回|回到)(?:一?个|一?轮|上?一?轮|新)?(?:的)?(?:对话|会话|聊天|话题)|(?:切换|切到|打开)(?:到)?[^，。！？\n]{0,8}(?:面板|标签页|页面|视图)|重新生成|重新输出|重新写|重新来|重新开始|重写一遍|重来|再来一版|再来一次|换一版|换一个|跳过(?:这?一步|这步)?|暂停|先暂停|停止|先停一下|中止|取消|算了|不用了|先到这里|先到这|下一章|下一段|下一步|往下写|往下说|(?:please\s+)?(?:continue|resume|proceed|go\s+on|keep\s+going|keep\s+writing|next|retry|regenerate|redo|restart|reset|new\s+chat|end\s+chat|skip|pause|stop|cancel|switch\s+(?:panel|tab|view))(?:\s+(?:the\s+)?(?:last|previous|current)?\s*(?:conversation|chat|turn|session|dialogue|writing|generation))?)(?:\s*(?:一下|[吧啊呀哦先了]))?$/i;

const SESSION_DIALOGUE_PHRASE_RE =
  /(?:(?:不要再|别再|先别|不要|别|不用|不必|停止|暂停|取消|跳过)?\s*(?:继续|接着|沿用|恢复|新开|开启新|开始新|新建|结束|退出|清空|清除|重置|重开|重启|切回|回到)?\s*(?:上一轮|上轮|上次|本轮|这轮|这一轮|当前|刚才(?:那|这)?(?:一)?轮|历史|多轮|整轮|这场|这次)(?:的)?对话|(?:不要再|别再|先别|不要|别|不用|不必|停止|暂停|取消|跳过)?\s*(?:继续|接着|沿用|恢复|新开|开启新|开始新|新建|结束|退出|清空|清除|重置|重开|重启|切回|回到)(?:的)?对话|对话(?:历史|记录|上下文|窗口|轮次|会话|框|栏))(?:[了吧啊呀]+)?(?:[，,、\s]+)?/g;

const QUESTION_ENDING_RE = /(?:[？?]|吗|么|呢)\s*$/;

const CHINESE_QUESTION_BODY_RE =
  /(?:是不是|有没有|要不要|好不好|行不行|对不对|算不算|像不像|够不够|多不多|慢不慢|快不快|会不会|需不需要|用不用|值不值得|能不能|可不可以|是否|怎么样|(?<!不管|无论)怎么(?:写|改|处理|安排|调整|办|看|样)|(?<!不管|无论)如何(?:写|改|处理|安排|调整|设计|推进|衔接|收尾|开头|切入|表达|体现|表现|刻画|塑造)|为什么|为何|咋办|咋写|写到哪了|到哪了|哪里(?:不对|有问题|奇怪|慢|快)|哪儿(?:不对|有问题|奇怪|慢|快)|有哪些|哪几个|谁说的|几岁|什么意思|啥意思|有什么|还有什么|什么(?:事件|情节|冲突|伏笔|钩子|办法|方法|建议|问题|原因|理由|地方|内容|区别|作用|意义|方向|方案))/;

const ENGLISH_QUESTION_START_RE =
  /^(?:is|are|was|were|do|does|did|can|could|should|would|will|what|why|how|where|when|who|which)\s+/i;

const ONE_OFF_ANALYSIS_QUERY_RE =
  /(?:^(?:请|帮我|帮忙|麻烦|先|再|顺便)?\s*(?:分析|看看|看下|看一下|查一下|查查|检查|审一下|审阅|评价|点评|评估|诊断|梳理|整理|总结|概括|提炼|列一下|列出|罗列|对比|比较|解释一下|讲讲|说说|聊聊|讨论|探讨|构思|拆解|拆一下|提取|找一下|找出|检索|查询|搜索|核对|校验)(?:一下|下)?|(?:帮我|帮忙|请你|麻烦你)\s*(?:分析|看看|看下|看一下|查一下|检查|审一下|审阅|评价|点评|评估|诊断|梳理|整理|总结|概括|提炼|列一下|列出|对比|比较|解释一下|讲讲|说说|聊聊|讨论|探讨|构思|拆解|提取|找一下|找出|检索|查询|搜索|核对|校验)|(?:分析|梳理|整理|总结|检查|评估|诊断|拆解|核对|校验|看看|查|解释)一下)/;

const ONE_OFF_LOCAL_BA_EDIT_RE =
  /(?:^|(?:请|帮我|帮忙|麻烦|先|顺便)?\s*)把[^，。！？\n]{1,28}(?:删掉|删除|去掉|删去|删了|移除|挪到|移到|改成|换成|改用|换个|换一种|改得|写得|调得|替换为|改一下|改一改|重写一下|重写)/;

const ONE_OFF_LOCAL_SPAN_EDIT_RE =
  /(?:第[一二三四五六七八九十\d]+[章节段句行]|这里|这句|这几句|这段|这一段|这一章|这章|上面|刚才|下面|结尾这句|开头这几句)[^，。！？\n]{0,20}(?:改成|换成|改用|换个|换一种|改得|写得|调得|改一下|改一改|替换为|删掉|删除|去掉|删去|删了|移除|挪到|移到|加一句|加上|补一句|补充|写一下|重写一下|润色一下|扩写一下|缩写一下|精简一下|调整一下|微调一下|修改一下)/;

const ONE_OFF_VERB_FIRST_LOCAL_EDIT_RE =
  /(?:^|(?:请|帮我|帮忙|麻烦|先|顺便)?\s*)(?:删掉|删除|去掉|删去|移除|挪走|改掉|重写|润色|扩写|缩写)(?:一下)?(?:这|那|上面|刚才|第[一二三四五六七八九十\d]+[章节段句行])/;

const WORKFLOW_STEP_ORCHESTRATION_RE =
  /(?:(?:^|[，,：:\s])(?:接下来|下面|现在|然后|随后|下一步|紧接着|顺便|先|再)?\s*(?:请|请你|帮我|帮忙|麻烦|麻烦你|直接|开始|继续|依次|按顺序|逐步)?\s*(?:执行|推进|进入|开展|进行|开始|完成|落实|启动|实施)\s*(?:第\s*[一二三四五六七八九十百\dxX]+\s*[步阶段轮环项节]|(?:下一步|下阶段|以下|上面|上述|这(?:一)?(?:步|阶段|轮|批)|筹备|建档|立项|初始化)(?:的)?(?:步骤|任务|工作|流程|安排|计划|清单)?)|(?:^|[\s,:])(?:now|next|then)?\s*(?:please\s+)?(?:execute|run|perform|proceed\s+to|move\s+to|complete|start)\s+(?:step\s+\w+|phase\s+\w+|the\s+(?:next|first|second|third|fourth|fifth)\s+step|the\s+following\s+(?:steps|tasks|checklist)))/i;

const WORKSPACE_ARTIFACT_NOUN_RE =
  /(?:作品(?:页面|档案|库|设定|文档)?|大纲(?:页|页面)?|长篇大纲|总纲|分卷(?:规划|大纲)?|分场(?:细纲|大纲)?|细纲|章节(?:大纲|结构|规划)?|结构画布|故事结构|设定集|设定页|设定文档|人物卡|角色卡|世界观卡|设定卡|资产卡|关系图(?:谱)?|伏笔账本|地图|写作规则(?:页|文档)?|项目(?:文件|档案|设定)?|页面|档案|表单|卡片|文档|磁盘|本地)/;

const WORKFLOW_WRITE_VERB_RE =
  /(?:真正|正式|直接|统一|批量|完整|依次|顺便|一并)?(?:写入|录入|落盘|填入|填进|导入|写进|放进|同步到|保存到|提交到|归档到|更新到|落到|建进|补进)/;

const WORKFLOW_BA_WRITE_COMMAND_RE =
  /(?:^|[，,：:\s])(?:请|请你|帮我|帮忙|麻烦|麻烦你|顺便|先|再|直接)?\s*(?:把|将)[^。！？\n]{1,64}(?:真正|正式|直接|统一|批量|完整)?(?:写入|录入|落盘|填入|填进|写进|放进|同步到|保存到|提交到|归档到|更新到|落到|建进|补进)/;

const WORKFLOW_BA_OUTLINE_COMMAND_RE =
  /(?:^|[，,：:\s])(?:请|请你|帮我|帮忙|麻烦|麻烦你|顺便|先|再|直接)\s*(?:把|将)[^。！？\n]{0,12}(?:长篇大纲|总纲|分卷(?:规划|大纲)?|分场(?:细纲|大纲)?|细纲|章节(?:大纲|规划)?)(?:\s*$|[^。！？\n]{0,24}(?:写出来|做出来|生成|规划|补全|完善|理出来|扩写|细化|拆分|拆解|整理|输出|发给我|列出来))/;

const WORKFLOW_SCAFFOLD_VERB_TARGET_RE =
  /(?:^|[，,：:\s])(?:请|请你|帮我|帮忙|麻烦|麻烦你|先|再|顺便|依次|正式)?\s*(?:创建|新建|建立|搭建|补全|补齐|初始化|导入|生成|规划|梳理并写入|拆解并写入|整理并写入|确立并写入|正式确立|确立本作)\s*[^。！？\n]{0,36}(?:长篇大纲|总纲|大纲|分卷|分场|细纲|人物卡|角色卡|设定卡|资产卡|设定集|世界观|关系图|伏笔账本|写作规则|本作|基调|筹备|建档|立项|页面|档案|文档|自检清单)/;

const NUMBERED_LIST_MARKER_RE =
  /(?:^|[\n；;，,\s])(?:\(\s*\d{1,2}\s*\)|（\s*\d{1,2}\s*）|\d{1,2}\s*[)）.\]、]|[一二三四五六七八九十]{1,2}\s*[、.)）])\s*/g;

const LEADING_NUMBERED_LIST_MARKER_RE =
  /^\s*(?:\(\s*\d{1,2}\s*\)|（\s*\d{1,2}\s*）|\d{1,2}\s*[)）.\]、]|[一二三四五六七八九十]{1,2}\s*[、.)）])\s*/;

const NUMBERED_OPERATIONAL_TASK_HEAD_RE =
  /^\s*(?:\(\s*\d{1,2}\s*\)|（\s*\d{1,2}\s*）|\d{1,2}\s*[)）.\]、]|[一二三四五六七八九十]{1,2}\s*[、.)）])\s*(?:请|帮我|先|再|顺便|统一|完整|正式|真正)?\s*(?:把|将|确立|建立|搭建|创建|新建|生成|编写|撰写|规划|补全|补齐|完善|写入|落盘|录入|初始化|落实|推进|执行|完成|输出|产出|整理|梳理|导入|更新|同步|提交|核对|自检)/;

const EXPLICIT_DURABLE_CRAFT_MEMORY_RE =
  /(?:记住以后|以后(?:所有书|写书|都)?(?:不要|别|少用|少写|多用|多写|保持|尽量)|跨书(?:记住|不要|别)|所有书都|每本书都|from\s+now\s+on|always\s+avoid)/i;

const CHAPTER_ADVANCE_COMMAND_RE =
  /^(?:(?:接下来|下面|然后|随后|现在|下一步)[，,、:\s]*)?(?:(?:请|请你|帮我|帮忙|麻烦|麻烦你|先|直接|那么|那)\s*)?(?:(?:继续(?:推进并完成|推进并写|推进并撰写|写完|完成|推进|撰写|编写|写|创作|生成|输出)|(?:推进并完成|推进并写|开始写|开始撰写|写完|完成|撰写|编写|生成|输出|动笔写))\s*(?:第\s*[一二三四五六七八九十百千万\d]+\s*章(?:正文|初稿|草稿|内容|细纲)?|下一章(?:正文|初稿|草稿|内容)?|这一章(?:正文|初稿|草稿|内容)?|这章(?:正文|初稿|草稿|内容)?|本章(?:正文|初稿|草稿|内容)?|当章(?:正文|初稿|草稿|内容)?)(?=$|[\s，,。：:（(吧吗呢])|(?:please\s+)?(?:continue|resume|proceed|write|draft|complete|finish)(?:\s+and\s+(?:complete|finish|write|draft))?\s+(?:chapter|ch\.?)\s*\d+\b)/i;

const ROUTINE_CONTINUITY_REMINDER_RE =
  /^(?:同时|并|注意|务必|请)?\s*保持(?:与)?(?:前文|上文|前面|之前|现有|既有|当前|设定)[^。！？\n]{0,40}一致\s*$/;

const DIALOGUE_ATTRIBUTION_RE =
  /(?:说道|问道|笑道|冷笑道|叹道|喊道|低声道|轻声道|开口道|冷声道|沉声道|怒道|叫道|答道|回道|呢喃道|嘀咕道|自语道|道|才说|轻声说|低声说|冷声说|开口说|笑着说|叹气说|喃喃说)[：:]?\s*[“"「『]/;

const COLON_QUOTED_SPEECH_RE = /[：:]\s*[“"「『][^”"」』\n]+[”"」』]/;

const ALL_QUOTED_TEXT_RE = /[“"「『][^”"」』\n]*[”"」』]/g;

const QUOTED_DIALOGUE_STRIP_RE =
  /(?:(?<=[：:说问答笑叹喊叫道声])\s*[“"「『][^”"」』\n]*[”"」』]|[“"「『][^”"」』\n]*(?:[，。！？!?,.;；][^”"」』\n]*|[^”"」』\n]{5,})[”"」』])/g;

const NARRATIVE_ACTION_CUE_ANY_RE =
  /(?:微微|缓缓|轻轻|猛地|突然|顿时|不禁|不由得|皱眉|抬头|低头|转身|起身|冷笑|一笑|叹了口气|看了一眼|盯着|望着|抿唇|伸手|握紧|沉默|一怔|一愣|半晌)/g;

const NARRATIVE_ACTION_CLAUSE_RE =
  /(?:^|[，,])(?:(?:他|她|它|少年|少女|男人|女人|老人|那人|对方)[^，。！？\n]{0,6}(?:微微|缓缓|轻轻|猛地|突然|顿时|不禁|不由得|皱眉|抬头|低头|转身|起身|冷笑|一笑|叹了口气|盯着|望着|抿唇|伸手|握紧|沉默|开口|说话|一怔|一愣)|我[^，。！？\n]{0,4}(?:微微|缓缓|轻轻|猛地|突然|顿时|不禁|不由得|皱眉|抬头|低头|转身|起身|冷笑|叹了口气|盯着|望着|抿唇|伸手|握紧|一怔|一愣))/;

const AUTHOR_META_DIRECTIVE_RE =
  /(?:以后|今后|记住|全书|所有书|跨书|写作规则|写作要求|文风要求|创作偏好|作者偏好|原则上|以后写书|请记住|不要老用|不要写这么多|少用|禁用|忌用|给我白描)/;

const CLAUSE_AUTHOR_META_RE =
  /(?:以后|今后|记住|全书|所有书|跨书|写作|文风|主角|女主|反派|人物|角色|作者|不要老用|不要写|别写|少写|少用|禁用|忌用|给我白描)/;

const STRUCTURED_RULE_LIST_LINE_RE =
  /^\s*(?:[-*•]|\d+[.)、])\s*.*(?:不要|别|保持|避免|少用|少写|多用|多写|偏好|要求|太|更|紧凑|口语|克制|白描|禁用)/;

const QUOTED_SPEECH_RE = /[“"「『][^”"」』\n]{6,}[”"」』]/;

const NARRATIVE_PROSE_CUE_RE =
  /(?:他|她|它|我)[^，。！？\n]{0,8}(?:微微|缓缓|轻轻|猛地|突然|顿时|不禁|不由得|皱眉|抬头|低头|转身|起身|冷笑|一笑|叹了口气|看了一眼|盯着|望着|抿唇|伸手|握紧|推开|走近|停下|沉默|心想|心中|心里|一怔|一愣)/g;

const CRAFT_POLARITY_NEGATIVE_RE =
  /(?:不要|别|少用|少写|忌|禁用|禁止|杜绝|避免|莫|勿|不喜欢|讨厌|反感|少来点|去装饰|去ai味)/i;

const CRAFT_POLARITY_EVAL_DEGREE_RE =
  /(?:太(?!阳|空|太|平|子|后|监|极|守|师|傅|医|岁|古|初|虚|阴|白|原|行|湖|仓|和|乙)[\u4e00-\u9fa5]{1,4}|过于|不够|过度|偏(?:慢|快|多|少|长|短|冷|热|硬|软|重|轻|淡|浓|书面|口语|文艺|平实|白描|散|水|弱|强|腻|干|直白|含蓄|克制|啰嗦|拖沓|华丽|古风|现代|写实|轻松|严肃|压抑|黑暗|日常)|更(?:冷|狠|快|慢|紧|紧凑|短|长|简|简练|简洁|干脆|利落|克制|口语|自然|细腻|含蓄|直白|平实|硬|稳|毒舌|寡言|像|重|轻|少|多|强|弱|深|浅|浓|淡|收|放|注重|偏向|偏重|贴近|接近|符合)|再(?:快|慢|冷|狠|紧|紧凑|短|长|简|干脆|克制|口语|自然|细腻|含蓄|直白|平实|硬|稳|收|放|多|少)|多一点|少一点|多点|少点|(?:多|少|更|再|冷|狠|快|慢|紧|紧凑|口语|自然|克制|简练|简洁|干脆|利落|细腻|含蓄|直白|平实|硬|稳|收|放|轻|重|淡|浓|短|长|毒舌|寡言|真实|接地气|生动|精简|精炼)一?点|克制|紧凑|口语|自然(?!地|界|而然|风光|环境|规律|现象)|简练|简洁|干脆|利落|细腻|含蓄|直白|拖沓|油腻|书面|生硬|突兀|啰嗦|平淡|慢热|端着|矫情|浮夸|堆砌|说教|鸡汤|套路|僵硬|扁平|脸谱化|ai味|机械|冷硬|凝练|明快|寡言|毒舌|废话|注水|精简|精炼)/i;

const CRAFT_POLARITY_DIRECTIVE_RE =
  /(?:保持|记住|以后|今后|一直|偏好|喜欢|希望[^，。！？\n]{0,16}(?:保持|多|少|更|不要|别|偏|用|走|写|克制|紧凑|口语|自然|简练|干脆|细腻|含蓄|直白|冷|快|慢)|风格要|写法要|原则上|一贯|全书|统一用|统一走|一律|始终|尽量|务必|必须|一定要|给我(?:白描|短句|长句|留白|克制|紧凑|口语|冷硬|干脆|平实|加快|放慢)|多用|多写|多留白|改写成|偏好用|优先用|要(?:更|偏|保持|走|用|写得|显得|冷|狠|快|慢|紧|简|干脆|克制|自然|口语|含蓄|细腻|直白|平实|稳))/;

const CRAFT_POLARITY_STYLE_SWITCH_RE = /(?:改用|换成|改为)/;

const CRAFT_POLARITY_ENGLISH_RE =
  /\b(?:avoid|never|don't|do\s+not|stop|ban|no\s+more|less|more|too|overly|keep|always|prefer|remember|from\s+now\s+on|instead\s+use|replace\s+with|tighter|faster|slower|leaner|colder|crisper|punchier|over-explain)\b/i;

function stripMildEdgePunctuation(text: string): string {
  return text.trim().replace(/^[，,、。！!~～\s]+|[，,、。！!~～\s]+$/gu, '');
}

export function isSlashOrSkillCommand(text: string): boolean {
  return SLASH_OR_SKILL_COMMAND_RE.test(text.trim());
}

export function isPureConfirmationOrChoice(text: string): boolean {
  const cleaned = stripMildEdgePunctuation(text);
  if (!cleaned) return true;
  if (cleaned.length > MAX_SHORT_UTTERANCE_LEN) return false;
  if (PURE_ALPHANUMERIC_CHOICE_RE.test(cleaned)) return true;
  if (OPTION_SELECTION_RE.test(cleaned)) return true;
  const segments = cleaned
    .split(/[，,、]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return segments.length > 0 && segments.every((seg) => SINGLE_CONFIRMATION_SEGMENT_RE.test(seg));
}

export function isSessionControlCommand(text: string): boolean {
  const cleaned = stripMildEdgePunctuation(text);
  if (!cleaned) return true;
  if (cleaned.length > MAX_SHORT_UTTERANCE_LEN) return false;
  const segments = cleaned
    .split(/[，,、]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (segments.length === 0) return true;
  let hasSessionControl = false;
  for (const seg of segments) {
    if (SINGLE_SESSION_CONTROL_SEGMENT_RE.test(seg)) {
      hasSessionControl = true;
      continue;
    }
    if (SINGLE_CONFIRMATION_SEGMENT_RE.test(seg)) continue;
    return false;
  }
  return hasSessionControl;
}

export function stripQuotedDialogueForCraftMatch(clause: string): string {
  return clause.replace(QUOTED_DIALOGUE_STRIP_RE, '').trim();
}

export function stripAllQuotesForPolarity(clause: string): string {
  return clause.replace(ALL_QUOTED_TEXT_RE, '').trim();
}

const NOVEL_CRAFT_ANCHOR_RE =
  /(?:台词|对白|角色|人物|主角|女主|反派|人设|说话|语气|声线|口吻|心理|白描|紫散文|辞藻|开篇|开头|打斗|战斗|伏笔|悬念|视角|文风|描写|微微|狠狠|顿时|小说|正文|章节)/;

export function neutralizeSessionDialoguePhrases(clause: string): string {
  if (!SESSION_DIALOGUE_PHRASE_RE.test(clause)) {
    SESSION_DIALOGUE_PHRASE_RE.lastIndex = 0;
    return clause.trim();
  }
  SESSION_DIALOGUE_PHRASE_RE.lastIndex = 0;
  const stripped = clause.replace(SESSION_DIALOGUE_PHRASE_RE, '').trim();
  // If the clause referred to chat/session dialogue and contains no explicit novel-craft anchor,
  // treat the entire clause as meta-chat feedback rather than a novel craft rule.
  if (!NOVEL_CRAFT_ANCHOR_RE.test(stripped)) return '';
  return stripped;
}

export function isQuestionClause(clause: string): boolean {
  const trimmed = clause.trim();
  if (!trimmed) return false;
  if (QUESTION_ENDING_RE.test(trimmed)) return true;
  if (ENGLISH_QUESTION_START_RE.test(trimmed)) return true;
  return CHINESE_QUESTION_BODY_RE.test(trimmed);
}

export function isOneOffAnalysisOrQueryClause(clause: string): boolean {
  const trimmed = clause.trim();
  if (!trimmed || STRONG_DURABLE_DIRECTIVE_RE.test(trimmed)) return false;
  return ONE_OFF_ANALYSIS_QUERY_RE.test(trimmed);
}

export function isOneOffLocalEditClause(clause: string): boolean {
  const trimmed = clause.trim();
  if (!trimmed || STRONG_DURABLE_DIRECTIVE_RE.test(trimmed)) return false;
  return (
    ONE_OFF_LOCAL_BA_EDIT_RE.test(trimmed) ||
    ONE_OFF_LOCAL_SPAN_EDIT_RE.test(trimmed) ||
    ONE_OFF_VERB_FIRST_LOCAL_EDIT_RE.test(trimmed)
  );
}

/**
 * Detects one-off workflow orchestration / step execution / workspace page-write commands
 * (e.g. "接下来请执行第二步：帮我把长篇大纲…真正写入…", "5）正式确立本作冷峻克制的…")
 * so operational instructions are never misclassified as permanent novel craft rules.
 */
export function isWorkflowOrchestrationOrWriteCommandClause(clause: string): boolean {
  const trimmed = clause.trim();
  if (!trimmed) return false;
  if (WORKFLOW_STEP_ORCHESTRATION_RE.test(trimmed)) return true;
  if (WORKFLOW_BA_WRITE_COMMAND_RE.test(trimmed)) return true;
  if (WORKFLOW_BA_OUTLINE_COMMAND_RE.test(trimmed)) return true;
  if (WORKFLOW_WRITE_VERB_RE.test(trimmed) && WORKSPACE_ARTIFACT_NOUN_RE.test(trimmed)) {
    return true;
  }
  if (NUMBERED_OPERATIONAL_TASK_HEAD_RE.test(trimmed)) return true;
  if (WORKFLOW_SCAFFOLD_VERB_TARGET_RE.test(trimmed)) {
    // Allow explicit cross-turn durable craft memory unless paired with a page-write verb.
    if (EXPLICIT_DURABLE_CRAFT_MEMORY_RE.test(trimmed) && !WORKFLOW_WRITE_VERB_RE.test(trimmed)) {
      return false;
    }
    return true;
  }
  return false;
}

function extractNumberedChecklistItems(message: string): string[] {
  const matches = [...message.matchAll(NUMBERED_LIST_MARKER_RE)];
  if (matches.length < 2) return [];
  const items: string[] = [];
  for (let i = 0; i < matches.length; i += 1) {
    const start = matches[i]!.index ?? 0;
    const end = i + 1 < matches.length ? (matches[i + 1]!.index ?? message.length) : message.length;
    const slice = message.slice(start, end).trim();
    if (slice.length >= 4) items.push(slice);
  }
  return items;
}

/**
 * Detects multi-step operational task checklists / workflow orchestration prompts as a whole
 * message, while preserving genuine numbered author craft-rule lists (e.g. "1. 别用太多心理独白").
 */
export function isMultiStepWorkflowChecklistMessage(message: string): boolean {
  const normalized = message.replace(/\r\n/g, '\n').trim();
  if (!normalized) return false;
  const numberedItems = extractNumberedChecklistItems(normalized);
  const hasStepHeader = WORKFLOW_STEP_ORCHESTRATION_RE.test(normalized);
  const hasPageWriteHeader =
    WORKFLOW_BA_WRITE_COMMAND_RE.test(normalized) ||
    (WORKFLOW_WRITE_VERB_RE.test(normalized) && WORKSPACE_ARTIFACT_NOUN_RE.test(normalized));

  if (hasStepHeader) {
    if (numberedItems.length >= 2) return true;
    if (hasPageWriteHeader) return true;
    if (!EXPLICIT_DURABLE_CRAFT_MEMORY_RE.test(normalized)) return true;
  }

  if (numberedItems.length >= 2) {
    let operationalCount = 0;
    for (const item of numberedItems) {
      const stripped = item.replace(LEADING_NUMBERED_LIST_MARKER_RE, '').trim();
      if (
        isWorkflowOrchestrationOrWriteCommandClause(item) ||
        isWorkflowOrchestrationOrWriteCommandClause(stripped)
      ) {
        operationalCount += 1;
      }
    }
    if (operationalCount >= 2) return true;
    if (hasPageWriteHeader && operationalCount >= 1) return true;
  }

  return false;
}

export function isNarrativeProseClause(clause: string): boolean {
  const trimmed = clause.trim();
  if (!trimmed) return false;
  if (DIALOGUE_ATTRIBUTION_RE.test(trimmed)) return true;
  const unquoted = trimmed.replace(ALL_QUOTED_TEXT_RE, '');
  if (CLAUSE_AUTHOR_META_RE.test(unquoted)) return false;
  if (COLON_QUOTED_SPEECH_RE.test(trimmed)) return true;
  const hasQuote = ALL_QUOTED_TEXT_RE.test(trimmed);
  ALL_QUOTED_TEXT_RE.lastIndex = 0;
  const narrativeCueCount = unquoted.match(NARRATIVE_ACTION_CUE_ANY_RE)?.length ?? 0;
  if (hasQuote && narrativeCueCount >= 1) return true;
  if (narrativeCueCount >= 2) return true;
  return NARRATIVE_ACTION_CLAUSE_RE.test(trimmed);
}

export function isLikelyPastedProseMessage(message: string): boolean {
  const normalized = message.replace(/\r\n/g, '\n').trim();
  if (!normalized) return false;

  const nonEmptyLines = normalized
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (nonEmptyLines.length === 0) return false;

  if (nonEmptyLines.every((line) => line.startsWith('>'))) return true;
  if (normalized.startsWith('```') && normalized.endsWith('```')) return true;

  if (normalized.length < 60) return false;
  const unquoted = normalized.replace(ALL_QUOTED_TEXT_RE, '');
  if (AUTHOR_META_DIRECTIVE_RE.test(unquoted)) return false;

  const ruleListLines = nonEmptyLines.filter((line) => STRUCTURED_RULE_LIST_LINE_RE.test(line));
  if (ruleListLines.length > 0 && ruleListLines.length * 2 >= nonEmptyLines.length) {
    return false;
  }

  if (DIALOGUE_ATTRIBUTION_RE.test(normalized)) return true;

  const narrativeHits = normalized.match(NARRATIVE_PROSE_CUE_RE)?.length ?? 0;
  if (narrativeHits >= 2) return true;
  if (QUOTED_SPEECH_RE.test(normalized) && narrativeHits >= 1) return true;

  const hasChapterHeader = /^第[一二三四五六七八九十百千万\d]+章(?:\s+\S+|$)/.test(
    nonEmptyLines[0] ?? '',
  );
  if (hasChapterHeader && nonEmptyLines.length >= 2 && normalized.length >= 100) return true;

  return false;
}

export function shouldSkipWholeUserMessage(trimmedMessage: string): boolean {
  if (trimmedMessage.length < 4) return true;
  if (isSlashOrSkillCommand(trimmedMessage)) return true;
  if (isPureConfirmationOrChoice(trimmedMessage)) return true;
  if (isSessionControlCommand(trimmedMessage)) return true;
  if (isMultiStepWorkflowChecklistMessage(trimmedMessage)) return true;
  if (isLikelyPastedProseMessage(trimmedMessage)) return true;
  return false;
}

/**
 * Detects one-shot chapter-writing / continuation prompts (e.g. "请继续推进并完成第 3 章正文…保持前文…一致")
 * so routine chapter execution commands are never saved as standing book preferences.
 */
export function isChapterAdvanceCommandClause(clause: string): boolean {
  const trimmed = clause.trim();
  if (!trimmed) return false;
  if (EXPLICIT_DURABLE_CRAFT_MEMORY_RE.test(trimmed)) return false;
  if (CHAPTER_ADVANCE_COMMAND_RE.test(trimmed)) return true;
  if (!STRONG_DURABLE_DIRECTIVE_RE.test(trimmed) && ROUTINE_CONTINUITY_REMINDER_RE.test(trimmed)) {
    return true;
  }
  return false;
}

export function shouldSkipCandidateClause(clause: string): boolean {
  const trimmed = clause.trim();
  if (trimmed.length < 4) return true;
  if (isSlashOrSkillCommand(trimmed)) return true;
  if (isPureConfirmationOrChoice(trimmed)) return true;
  if (isSessionControlCommand(trimmed)) return true;
  if (isQuestionClause(trimmed)) return true;
  if (isNarrativeProseClause(trimmed)) return true;
  if (isChapterAdvanceCommandClause(trimmed)) return true;
  if (isWorkflowOrchestrationOrWriteCommandClause(trimmed)) return true;
  if (isOneOffAnalysisOrQueryClause(trimmed)) return true;
  if (isOneOffLocalEditClause(trimmed)) return true;
  return false;
}

export function hasCraftPreferencePolarity(
  clause: string,
  options: { readonly allowStyleSwitch?: boolean } = {},
): boolean {
  const unquoted = stripAllQuotesForPolarity(clause);
  if (!unquoted) return false;
  if (
    CRAFT_POLARITY_NEGATIVE_RE.test(unquoted) ||
    CRAFT_POLARITY_EVAL_DEGREE_RE.test(unquoted) ||
    CRAFT_POLARITY_DIRECTIVE_RE.test(unquoted) ||
    CRAFT_POLARITY_ENGLISH_RE.test(unquoted)
  ) {
    return true;
  }
  const allowStyleSwitch = options.allowStyleSwitch ?? true;
  if (
    allowStyleSwitch &&
    !isQuestionClause(unquoted) &&
    !isOneOffLocalEditClause(unquoted) &&
    CRAFT_POLARITY_STYLE_SWITCH_RE.test(unquoted)
  ) {
    return true;
  }
  return false;
}

/** Splits into clauses while retaining trailing `?`/`？` so question filters see Chinese question marks. */
export function splitCandidateClauses(raw: string): string[] {
  const normalized = raw.replace(/\r\n/g, '\n').trim();
  if (!normalized) return [];
  const pieces = normalized
    .split(/(?<=[。！？；;!?])|\n+/)
    .map((p) => p.replace(/[。！；;!]+$/u, '').trim())
    .filter((p) => p.length >= 4);
  return pieces;
}
