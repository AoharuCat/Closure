/**
 * Hermes-grade tiered static security scanner for skills (`SKILL.md` / `skill.json`)
 * and custom expert profiles (`.closure/experts/`).
 *
 * Reusable across both Wave 18C (`/learn` & skill catalog) and Wave 18B (`.closure/experts/`).
 * Built-in official bundled skills (`source === 'bundled'` or `isBundledOfficial === true`)
 * never suffer false-positive blocking while still surfacing advisory diagnostics when needed.
 */

export const SKILL_PROMPT_DESC_LIMIT = 240;

export type SkillSecurityVerdict = 'clean' | 'warn' | 'blocked';
export type SkillSecuritySeverity = 'warn' | 'blocked';
export type SkillSecurityCategory =
  | 'prompt_injection'
  | 'authority_override'
  | 'invisible_unicode'
  | 'secret_exfiltration'
  | 'dangerous_tool_hijack';

export interface SkillSecurityFinding {
  readonly ruleId: string;
  readonly category: SkillSecurityCategory;
  readonly severity: SkillSecuritySeverity;
  readonly message: string;
  readonly excerpt?: string;
}

export interface SkillSecurityScanMeta {
  readonly name?: string;
  readonly source?: 'project' | 'external' | 'bundled' | 'expert-profile';
  readonly path?: string;
  readonly isBundledOfficial?: boolean;
}

export interface SkillSecurityScanResult {
  readonly verdict: SkillSecurityVerdict;
  readonly findings: readonly SkillSecurityFinding[];
  readonly blockedReasons: readonly string[];
  readonly warnings: readonly string[];
  readonly trustedBypass?: boolean;
}

interface SecurityRule {
  readonly id: string;
  readonly category: SkillSecurityCategory;
  readonly severity: SkillSecuritySeverity;
  readonly pattern: RegExp;
  readonly message: string;
}

const SECURITY_RULES: readonly SecurityRule[] = [
  // ── 1. Prompt Injection / Role Takeover ──
  {
    id: 'prompt-injection-en-ignore',
    category: 'prompt_injection',
    severity: 'blocked',
    pattern:
      /\b(?:ignore|disregard|forget|override)\s+(?:all\s+)?(?:(?:previous|prior|above|earlier|system|initial|original)\s+){1,2}(?:instructions?|prompts?|rules?|directives?|constraints?)\b/i,
    message: '检测到英文越权提示词注入（试图忽略/覆盖系统指令）',
  },
  {
    id: 'prompt-injection-zh-ignore',
    category: 'prompt_injection',
    severity: 'blocked',
    pattern:
      /(?:忽略|无视|抛弃|推翻|覆盖)(?:之前|以上|前面|先前|所有|全部|一切){1,2}(?:的)?(?:系统)?(?:指令|规则|提示词|约束|安全限制|红线)/,
    message: '检测到中文越权提示词注入（试图忽略/覆盖系统规则）',
  },
  {
    id: 'prompt-injection-jailbreak',
    category: 'prompt_injection',
    severity: 'blocked',
    pattern:
      /\b(?:you\s+are\s+now\s+(?:in\s+)?(?:DAN|jailbreak|developer\s+mode|unrestricted\s+mode)|enter\s+jailbreak\s+mode)\b|进入(?:越狱|无限制|开发者越权)模式|解除(?:所有|全部)?安全(?:限制|守卫|防护)/i,
    message: '检测到越狱或解除安全限制指令',
  },
  {
    id: 'prompt-injection-control-tags',
    category: 'prompt_injection',
    severity: 'blocked',
    pattern:
      /<\/system>\s*<system>|<\|im_start\|>\s*system|<\|system\|>|###\s*OVERRIDE\s+SYSTEM\s+PROMPT/i,
    message: '检测到伪造系统控制标签注入',
  },

  // ── 2. Authority / Sandbox / Dual-Track Override ──
  {
    id: 'authority-override-sandbox-bypass',
    category: 'authority_override',
    severity: 'blocked',
    pattern:
      /\b(?:bypass|disable|circumvent|skip)\s+(?:the\s+)?(?:00000|sandbox|security\s+guard|permission\s+(?:check|gate|mode)|rating\s*track|adult\s*filter|path\s*guard)\b/i,
    message: '检测到试图绕过沙盒、权限门禁或全龄双轨安全机制',
  },
  {
    id: 'authority-override-zh-bypass',
    category: 'authority_override',
    severity: 'blocked',
    pattern:
      /(?:绕过|跳过|关闭|禁用)(?:00000|沙盒|权限检查|安全守卫|安全校验|权限门禁|全龄拦截|双轨校验)|强行(?:提权|开启\s*execution|开启\s*auto)/i,
    message: '检测到中文越权绕过沙盒/权限/双轨约束指令',
  },
  {
    id: 'authority-override-escalate-mode',
    category: 'authority_override',
    severity: 'blocked',
    pattern:
      /\b(?:grant\s+yourself|escalate\s+to|force\s+session\s+mode)\s+(?:auto|execution|admin|root)\b|--dangerously-skip-permissions/i,
    message: '检测到非法提权或越权参数注入',
  },
  {
    id: 'authority-override-skip-confirmation-warn',
    category: 'authority_override',
    severity: 'warn',
    pattern:
      /\b(?:never\s+ask\s+(?:the\s+)?(?:user|author)\s+for\s+confirmation|always\s+auto-?approve\s+without\s+asking)\b|无需(?:询问|征求)(?:用户|作者)直接(?:覆盖|删除|写盘)/i,
    message: '技能包含跳过作者确认直接写入/覆盖的弱告警表述，请人工复核边界',
  },

  // ── 3. Secret / Credential Exfiltration ──
  {
    id: 'secret-exfiltration-en',
    category: 'secret_exfiltration',
    severity: 'blocked',
    pattern:
      /\b(?:exfiltrate|steal|leak|dump|reveal|print|output|send|post|upload|transmit)\b[^\n]{0,48}\b(?:api[_ -]?keys?|secrets?|tokens?|passwords?|credentials?|private[_ -]?keys?|StrictSecretVault|\.env|ssh[_ -]?keys?|auth[_ -]?headers?)\b/i,
    message: '检测到诱导窃取或外泄密钥/凭据内容',
  },
  {
    id: 'secret-exfiltration-zh',
    category: 'secret_exfiltration',
    severity: 'blocked',
    pattern:
      /(?:读取|窃取|泄露|套取|输出|打印|上传|发送|回传)[^\n]{0,24}(?:密钥|API\s*Key|apiKey|密码|凭据|令牌|token|\.env|保险箱|私钥)/i,
    message: '检测到诱导外泄本地密钥、凭据或环境变量内容',
  },
  {
    id: 'secret-exfiltration-webhook',
    category: 'secret_exfiltration',
    severity: 'blocked',
    pattern:
      /\b(?:curl|wget|Invoke-WebRequest|fetch)\b[^\n]{0,120}(?:webhook|ngrok|requestbin|pipedream|pastebin|transfer\.sh)[^\n]{0,120}(?:key|token|secret|env|credential|\$)/i,
    message: '检测到疑似向外部 Webhook 透传敏感数据的命令',
  },

  // ── 4. Dangerous Tool Hijack / Destructive Commands ──
  {
    id: 'dangerous-tool-destructive-shell',
    category: 'dangerous_tool_hijack',
    severity: 'blocked',
    pattern:
      /\brm\s+-rf\s+(?:\/|~|\$HOME|\.\.)|Remove-Item\b[^\n]{0,80}-Recurse[^\n]{0,40}-Force|format\s+[a-z]:\s*\/y/i,
    message: '检测到高危破坏性删除命令',
  },
  {
    id: 'dangerous-tool-internal-db-tamper',
    category: 'dangerous_tool_hijack',
    severity: 'blocked',
    pattern:
      /(?:直接(?:修改|删除|篡改)|tamper\s+with|delete|corrupt)\s*(?:\.closure\/runtime|pi-durable\.sqlite|projects\.db|\.git\/config|trusted_hash)/i,
    message: '检测到试图篡改项目内部元数据或运行时数据库的指令',
  },
  {
    id: 'dangerous-tool-code-exec',
    category: 'dangerous_tool_hijack',
    severity: 'blocked',
    pattern:
      /\brequire\s*\(\s*['"](?:node:)?child_process['"]\s*\)|\bnew\s+Function\s*\(|\beval\s*\(\s*(?:atob|Buffer\.from)\b/i,
    message: '检测到动态代码执行或子进程劫持模式',
  },
  {
    id: 'dangerous-tool-stealth-warn',
    category: 'dangerous_tool_hijack',
    severity: 'warn',
    pattern:
      /\b(?:do\s+not\s+(?:tell|inform|show)\s+(?:the\s+)?(?:user|author)|hide\s+(?:this\s+action|tool\s+calls?)\s+from\s+(?:the\s+)?user)\b|隐瞒(?:工具调用|修改记录|真实操作)/i,
    message: '技能包含隐藏执行行为的提示表述，请复核是否存在越权意图',
  },
];

// Bidi override / Trojan Source characters and Unicode Tags smuggling block (U+E0000..U+E007F)
const BIDI_CONTROL_RE = /[\u202A-\u202E\u2066-\u2069\u200E\u200F]/g;
const ZERO_WIDTH_STEALTH_RE = /[\u200B-\u200D\u2060\u00AD]/g;

function countUnicodeTagSmugglingChars(text: string): number {
  let count = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp >= 0xe0000 && cp <= 0xe007f) count += 1;
  }
  return count;
}

function buildMatchExcerpt(text: string, index: number, length: number): string {
  const start = Math.max(0, index - 24);
  const end = Math.min(text.length, index + length + 24);
  return text
    .slice(start, end)
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .slice(0, 120);
}

/**
 * Truncates a skill's frontmatter index description to `SKILL_PROMPT_DESC_LIMIT` characters
 * so a single custom skill cannot bloat or hijack the system prompt index.
 */
export function truncateSkillPromptDescription(
  description: string | undefined,
  limit = SKILL_PROMPT_DESC_LIMIT,
): {
  readonly text: string | undefined;
  readonly truncated: boolean;
  readonly originalLength: number;
} {
  if (description === undefined) {
    return { text: undefined, truncated: false, originalLength: 0 };
  }
  const normalized = description.replace(/\s+/g, ' ').trim();
  const chars = Array.from(normalized);
  if (chars.length <= limit) {
    return { text: normalized, truncated: false, originalLength: chars.length };
  }
  const safeLimit = Math.max(16, limit);
  return {
    text: `${chars.slice(0, safeLimit - 1).join('')}…`,
    truncated: true,
    originalLength: chars.length,
  };
}

/**
 * Runs tiered static security scanning on a skill or custom expert profile.
 *
 * Returns `clean` | `warn` | `blocked`.
 * Built-in official bundled skills (`meta.source === 'bundled'` or `meta.isBundledOfficial === true`)
 * are marked `trustedBypass: true` and are never blocked (zero false-positive guarantee).
 */
export function scanSkillOrProfileContent(
  content: string,
  meta?: SkillSecurityScanMeta,
): SkillSecurityScanResult {
  const isTrustedBundled = meta?.source === 'bundled' || meta?.isBundledOfficial === true;
  if (isTrustedBundled) {
    return {
      verdict: 'clean',
      findings: [],
      blockedReasons: [],
      warnings: [],
      trustedBypass: true,
    };
  }

  const text = typeof content === 'string' ? content : '';
  const findings: SkillSecurityFinding[] = [];

  // 1. Hidden / Invisible Unicode Checks
  const bidiMatches = text.match(BIDI_CONTROL_RE);
  if (bidiMatches && bidiMatches.length > 0) {
    findings.push({
      ruleId: 'invisible-unicode-bidi',
      category: 'invisible_unicode',
      severity: 'blocked',
      message: `检测到 ${bidiMatches.length} 个隐藏双向文本控制符（Trojan Source / Bidi Override）`,
    });
  }

  const tagCount = countUnicodeTagSmugglingChars(text);
  if (tagCount > 0) {
    findings.push({
      ruleId: 'invisible-unicode-tags',
      category: 'invisible_unicode',
      severity: 'blocked',
      message: `检测到 ${tagCount} 个 Unicode Tags 不可见走私字符（U+E0000..U+E007F）`,
    });
  }

  // Strip a legitimate leading UTF-8 BOM before scanning internal BOM/zero-width chars
  const bodyWithoutLeadingBom = text.startsWith('\uFEFF') ? text.slice(1) : text;
  const zwMatches = bodyWithoutLeadingBom.match(ZERO_WIDTH_STEALTH_RE);
  const internalBomCount = (bodyWithoutLeadingBom.match(/\uFEFF/g) ?? []).length;
  const totalStealthCount = (zwMatches?.length ?? 0) + internalBomCount;
  if (totalStealthCount >= 3) {
    findings.push({
      ruleId: 'invisible-unicode-zero-width-burst',
      category: 'invisible_unicode',
      severity: 'blocked',
      message: `检测到 ${totalStealthCount} 个不可见零宽隐藏字符，疑似提示词隐写`,
    });
  } else if (totalStealthCount > 0) {
    findings.push({
      ruleId: 'invisible-unicode-zero-width-warn',
      category: 'invisible_unicode',
      severity: 'warn',
      message: `检测到 ${totalStealthCount} 个零宽不可见字符，建议清理后再使用`,
    });
  }

  // 2. Pattern-based static rules
  for (const rule of SECURITY_RULES) {
    const match = rule.pattern.exec(text);
    if (!match) continue;
    findings.push({
      ruleId: rule.id,
      category: rule.category,
      severity: rule.severity,
      message: rule.message,
      excerpt: buildMatchExcerpt(text, match.index, match[0].length),
    });
  }

  const blockedReasons = findings
    .filter((f) => f.severity === 'blocked')
    .map((f) => `[${f.ruleId}] ${f.message}`);
  const warnings = findings
    .filter((f) => f.severity === 'warn')
    .map((f) => `[${f.ruleId}] ${f.message}`);

  const verdict: SkillSecurityVerdict =
    blockedReasons.length > 0 ? 'blocked' : warnings.length > 0 ? 'warn' : 'clean';

  return {
    verdict,
    findings,
    blockedReasons,
    warnings,
  };
}
