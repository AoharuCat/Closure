/**
 * SearchBoost X official route (10-11 search-boost-x child).
 *
 * Faithful TS port of the PURE parts of vendored `upstream/x/xsearch.js`
 * (prompt building, JSON salvage, final-message parsing, entitlement
 * detection) plus a Closure-owned request orchestration. Host boundary
 * differences vs upstream (audited in the vendor README):
 *
 *   - NO env/fs/home reads: credentials, model and client version are all
 *     INJECTED (Closure config; upstream resolved XAI_API_KEY/~/.grok).
 *   - Transport is the injected bounded research HTTP seam (shared run
 *     bounds); the Authorization/session headers are marked
 *     credential-bearing so the transport refuses cross-origin redirects.
 *   - `store:false` is EXPLICIT (official Responses defaults to storing).
 *   - usage is projected RAW (missing values stay missing, never 0) incl.
 *     `server_side_tool_usage_details`; `status: incomplete` is surfaced,
 *     never reported as a complete result.
 *   - at most ONE hosted request + ONE auth retry (401 → refresh → retry).
 *   - HTTP error bodies are NEVER read (a provider error may echo
 *     credentials); only status codes classify.
 */
import type { XGrokSessionEntry, XAuthMode } from './searchBoostXAuth';
import { xIdentity } from './searchBoostFusion';
import { xSourceIdentity, xUserCitationId } from './searchBoostXPipeline';

// ── Fixed origins (never derived from stored data) ──

export const X_PUBLIC_BASE = 'https://api.x.ai/v1';
export const X_GROK_PROXY_BASE = 'https://cli-chat-proxy.grok.com/v1';

// ── Prompt / tool config (pure ports) ──

const POST_SCHEMA =
  '{"id":str,"author":str,"username":str,"text":str,"url":str,"likes":num,"reposts":num,"replies":num,"views":num,"created_at":str,"lang":str,"media":[str]}';

export type XSearchKind = 'keyword' | 'semantic' | 'user' | 'thread';

export interface XSearchParams {
  type: XSearchKind;
  query?: string;
  username?: string;
  post_id?: string;
  max_results?: number;
  from_date?: string;
  to_date?: string;
  allowed_x_handles?: readonly string[];
  excluded_x_handles?: readonly string[];
}

/** Drive the model toward one X sub-tool + structured JSON (Grok Build prompt style). */
export function buildXSearchPrompt(
  kind: XSearchKind,
  params: XSearchParams,
  maxResults: number,
): string {
  const n = Math.max(1, Math.min(Math.floor(maxResults ?? 5), 20));
  const isUser = kind === 'user';
  const dateNote = [
    params.from_date && `from_date=${params.from_date}`,
    params.to_date && `to_date=${params.to_date}`,
  ]
    .filter(Boolean)
    .join(', ');
  let task: string;
  switch (kind) {
    case 'keyword':
      task = `Search X posts with the keyword query: ${JSON.stringify(params.query ?? params.username ?? '')}`;
      break;
    case 'semantic':
      task = `Search X posts semantically related to: ${JSON.stringify(params.query ?? '')}`;
      break;
    case 'user':
      task = `Search X USER ACCOUNTS (not posts) matching: ${JSON.stringify(params.username ?? params.query ?? '')}`;
      break;
    case 'thread': {
      const id = xIdentity(params.post_id ?? '').id || params.post_id;
      task = `Fetch the full X conversation (root post, parent, replies) for post id: ${id}`;
      break;
    }
    default:
      throw new Error(`x_search: unknown type "${kind}"`);
  }
  return [
    'You have the x_search tool. Use it now for this task:',
    task,
    params.username && !isUser ? `Only consider posts authored by @${params.username}.` : '',
    dateNote ? `Restrict the search range to: ${dateNote}.` : '',
    params.allowed_x_handles?.length
      ? `Only consider posts from these handles: ${params.allowed_x_handles.join(', ')}.`
      : '',
    params.excluded_x_handles?.length
      ? `Exclude posts from these handles: ${params.excluded_x_handles.join(', ')}.`
      : '',
    '',
    isUser
      ? 'After the tool returns, your ENTIRE reply must be ONLY one valid JSON object (no prose, no fences) with keys: id, name, username, followers, following, verified, bio, created_at, url, recent_posts (array of posts).'
      : `After the tool returns, your ENTIRE reply must be ONLY a valid JSON array (no prose, no fences) of up to ${n} items, each shaped like:`,
    isUser ? `Each recent_posts item uses this post schema: ${POST_SCHEMA}` : POST_SCHEMA,
    'Include created_at (ISO8601) and lang when known. Omit unknown fields, especially dates and engagement counts; never substitute zero.',
    isUser
      ? ''
      : 'Return most relevant first. If the tool found nothing, reply []. Never fabricate posts.',
  ]
    .filter(Boolean)
    .join('\n');
}

export interface XToolConfig {
  type: 'x_search';
  allowed_x_handles?: string[];
  excluded_x_handles?: string[];
  from_date?: string;
  to_date?: string;
}

/** Hosted x_search tool config — filters on the tool object (Grok Build wire format). */
export function buildXToolConfig(params: XSearchParams): XToolConfig {
  if (params.allowed_x_handles?.length && params.excluded_x_handles?.length) {
    throw new Error('allowed_x_handles and excluded_x_handles are mutually exclusive');
  }
  const cfg: XToolConfig = { type: 'x_search' };
  if (params.type === 'thread' || params.type === 'user') return cfg;
  if (params.allowed_x_handles?.length)
    cfg.allowed_x_handles = params.allowed_x_handles.slice(0, 20);
  if (params.excluded_x_handles?.length)
    cfg.excluded_x_handles = params.excluded_x_handles.slice(0, 20);
  if (params.from_date) cfg.from_date = params.from_date;
  if (params.to_date) cfg.to_date = params.to_date;
  return cfg;
}

// ── JSON salvage (pure ports) ──

/** Strip optional markdown fences the model may wrap around JSON output. */
export function extractJsonPayload(raw: unknown): string {
  const trimmed = String(raw ?? '').trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)```\s*$/i.exec(trimmed);
  if (fenced) return fenced[1]!.trim();
  const inline = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (inline) return inline[1]!.trim();
  return trimmed;
}

/** Balanced top-level JSON spans — tracks both {}/[] pairs, string-literal aware. */
function topLevelJsonSpans(text: string): string[] {
  const spans: string[] = [];
  const stack: string[] = [];
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{' || ch === '[') {
      if (stack.length === 0) start = i;
      stack.push(ch);
    } else if (ch === '}' || ch === ']') {
      const open = stack[stack.length - 1];
      const match = (ch === '}' && open === '{') || (ch === ']' && open === '[');
      if (match) {
        stack.pop();
        if (stack.length === 0 && start >= 0) {
          spans.push(text.slice(start, i + 1));
          start = -1;
        }
      }
    }
  }
  return spans;
}

function looksLikeUserProfile(obj: unknown): boolean {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  const o = obj as Record<string, unknown>;
  const hasIdentity = Boolean(o.username || o.name || o.id);
  const looksLikePost =
    Boolean(o.text || o.url) &&
    o.recent_posts == null &&
    o.followers == null &&
    o.following == null &&
    o.bio == null;
  return hasIdentity && !looksLikePost;
}

function acceptDirectParse(val: unknown, kind: XSearchKind): unknown {
  if (val === null) return undefined;
  if (kind === 'user') {
    if (Array.isArray(val)) {
      if (val.length === 0) return null;
      return val.find(looksLikeUserProfile) ?? null;
    }
    if (val && typeof val === 'object') return looksLikeUserProfile(val) ? val : null;
    return null;
  }
  return val;
}

/** Kind-aware JSON salvage: posts kinds prefer arrays; user prefers profile objects. */
export function salvageJsonForKind(text: unknown, kind: XSearchKind): unknown {
  const clean = extractJsonPayload(
    String(text ?? '')
      .replace(/```json|```/g, '')
      .trim(),
  );
  const tryParse = (t: string): unknown => {
    try {
      return JSON.parse(t);
    } catch {
      return null;
    }
  };
  const direct = tryParse(clean);
  const directAccepted = acceptDirectParse(direct, kind);
  if (directAccepted !== undefined) return directAccepted;

  const spans = topLevelJsonSpans(clean);
  if (kind === 'user') {
    for (const span of spans) {
      if (!span.startsWith('{')) continue;
      const parsed = tryParse(span);
      if (parsed && looksLikeUserProfile(parsed)) return parsed;
    }
    return null;
  }
  const arrays = spans.filter((s) => s.startsWith('['));
  for (const span of arrays) {
    const parsed = tryParse(span);
    if (parsed !== null) return parsed;
  }
  for (const span of spans) {
    const parsed = tryParse(span);
    if (parsed !== null) return parsed;
  }
  return null;
}

export function salvageJson(text: unknown): unknown {
  return salvageJsonForKind(text, 'keyword');
}

/** Last assistant message with text content → { raw, data } (data parsed when possible). */
export function parseFinalMessage(json: unknown): { raw: string; data: unknown } {
  const rawOutput = (json as { output?: unknown[] } | null)?.output;
  const output = Array.isArray(rawOutput) ? rawOutput : [];
  let text = '';
  for (let i = output.length - 1; i >= 0; i--) {
    const o = output[i] as
      | { type?: string; content?: { type?: string; text?: string }[] }
      | undefined;
    if (o?.type !== 'message') continue;
    let msgText = '';
    for (const c of Array.isArray(o.content) ? o.content : []) {
      if ((c?.type === 'output_text' || c?.type === 'text') && typeof c.text === 'string')
        msgText += c.text;
    }
    if (msgText.trim()) {
      text = msgText;
      break;
    }
  }
  const raw = text.trim();
  const salvaged = salvageJson(raw);
  if (salvaged !== null) return { raw, data: salvaged };
  try {
    return { raw, data: JSON.parse(extractJsonPayload(raw)) };
  } catch {
    return { raw, data: raw };
  }
}

/** Server-side entitlement rejection surfaces as prose in the final message. */
function entitlementRejected(raw: string, data: unknown): boolean {
  if (Array.isArray(data) || (data && typeof data === 'object')) return false;
  const lower = String(raw ?? '').toLowerCase();
  return (
    lower.includes('subscription required') ||
    lower.includes('not entitled') ||
    lower.includes('x tools are not available') ||
    lower.includes('no access to x')
  );
}

// ── Request orchestration (Closure-owned) ──

export interface XUsageProjection {
  input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
  /** Raw hosted-tool usage (x_search_calls / x_posts_fetched / x_users_fetched); missing stays missing. */
  server_side_tool_usage_details?: Record<string, unknown>;
}

export interface XOfficialResult {
  type: XSearchKind;
  data: unknown[];
  tookMs: number;
  credential: 'api-key' | 'grok-session';
  model: string;
  /** Provider generation state; unreported/unsupported values remain unknown. */
  status?: XOfficialAttempt['status'];
  usage?: XUsageProjection;
  warnings?: string[];
}

/** Provider-reported attempt evidence; absent fields stay unknown, even on failure. */
export interface XOfficialAttempt {
  credential: 'api-key' | 'grok-session';
  route: string;
  model: string;
  status?: 'completed' | 'incomplete' | 'in_progress' | 'failed' | 'cancelled';
  httpStatus?: number;
  usage?: XUsageProjection;
}

function projectUsage(value: unknown): XUsageProjection | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const validCount = (v: unknown): v is number =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0;
  const usage: XUsageProjection = {};
  for (const key of ['input_tokens', 'output_tokens', 'total_tokens'] as const)
    if (validCount(raw[key])) usage[key] = raw[key];
  if (
    raw.server_side_tool_usage_details &&
    typeof raw.server_side_tool_usage_details === 'object' &&
    !Array.isArray(raw.server_side_tool_usage_details)
  ) {
    usage.server_side_tool_usage_details = Object.fromEntries(
      Object.entries(raw.server_side_tool_usage_details).filter(([, v]) => validCount(v)),
    );
  }
  return usage;
}

export type XOfficialFailure =
  | { kind: 'auth-retryable' } // 401 → caller may refresh once and retry
  | { kind: 'entitlement'; detail: string }
  | { kind: 'http'; status: number }
  | { kind: 'non-json' }
  | { kind: 'no-structured-result' }
  | { kind: 'empty' }
  | { kind: 'network'; detail: string };

export interface XOfficialHttp {
  (
    url: string,
    init: {
      method: 'POST';
      headers: Record<string, string>;
      body: string;
      signal?: AbortSignal;
      carriesSecretBody?: boolean;
    },
  ): Promise<{
    ok: boolean;
    status: number;
    text: () => Promise<string>;
    cancelBody: () => Promise<void>;
  }>;
}

export interface XOfficialRouteDeps {
  http: XOfficialHttp;
  /** xai: the stored API key. grok: the stored session entry. */
  credential:
    | { mode: 'xai'; apiKey: string }
    | { mode: 'grok'; session: XGrokSessionEntry; clientVersion: string };
  /** EXPLICIT configured model id (never a home-cache default). */
  model: string;
  signal?: AbortSignal;
}

function grokSessionHeaders(clientVersion: string): Record<string, string> {
  const arch = process.arch === 'arm64' ? 'aarch64' : process.arch;
  return {
    'user-agent': `grok-shell/${clientVersion} (${process.platform}; ${arch})`,
    'x-grok-client-version': clientVersion,
    'x-grok-client-identifier': 'grok-shell',
  };
}

/** Allowed transport diagnostic codes — never arbitrary messages or causes. */
const ALLOWED_NET_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
]);

/**
 * ONE hosted x_search request. The 401-auth-retry loop lives in the RUNNER
 * (it owns the credential store/refresh); this function reports
 * `auth-retryable` instead of refreshing itself.
 */
export async function runOfficialXSearchOnce(
  params: XSearchParams,
  deps: XOfficialRouteDeps,
): Promise<
  | { ok: true; result: XOfficialResult; attempt: XOfficialAttempt }
  | { ok: false; failure: XOfficialFailure; attempt: XOfficialAttempt }
> {
  const started = Date.now();
  const kind = params.type;
  const prompt = buildXSearchPrompt(kind, params, params.max_results ?? 5);
  const body = {
    model: deps.model,
    reasoning: { effort: 'low' },
    input: [{ role: 'user', content: [{ type: 'input_text', text: prompt }] }],
    tools: [buildXToolConfig(params)],
    stream: false,
    store: false,
    max_turns: 2,
    include: ['no_inline_citations'],
  } as Record<string, unknown>;

  const baseUrl = deps.credential.mode === 'xai' ? X_PUBLIC_BASE : X_GROK_PROXY_BASE;
  const credential = deps.credential.mode === 'xai' ? 'api-key' : 'grok-session';
  const attempt: XOfficialAttempt = {
    credential,
    route: xOfficialRouteLabel(credential),
    model: deps.model,
  };
  const authHeaders: Record<string, string> =
    deps.credential.mode === 'xai'
      ? { authorization: `Bearer ${deps.credential.apiKey}` }
      : {
          authorization: `Bearer ${deps.credential.session.key}`,
          ...grokSessionHeaders(deps.credential.clientVersion),
        };

  let res: Awaited<ReturnType<XOfficialHttp>>;
  try {
    res = await deps.http(`${baseUrl}/responses`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...authHeaders },
      body: JSON.stringify(body),
      signal: deps.signal,
      // The Authorization header (and grok session headers) ride this POST —
      // the bounded transport refuses cross-origin redirects for it.
      carriesSecretBody: true,
    });
  } catch (err) {
    const code =
      (err as { cause?: { code?: string }; code?: string })?.cause?.code ??
      (err as { code?: string })?.code;
    return {
      ok: false,
      attempt,
      failure: {
        kind: 'network',
        detail: `xAI API request failed${ALLOWED_NET_CODES.has(String(code)) ? ` (${code})` : ''}`,
      },
    };
  }
  attempt.httpStatus = res.status;
  if (!res.ok) {
    try {
      await res.cancelBody();
    } catch {
      /* release errors are best-effort */
    }
    if (res.status === 401) return { ok: false, failure: { kind: 'auth-retryable' }, attempt };
    return { ok: false, failure: { kind: 'http', status: res.status }, attempt };
  }
  let text: string;
  try {
    text = await res.text();
  } catch {
    return { ok: false, failure: { kind: 'network', detail: 'xAI API body read failed' }, attempt };
  }
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, failure: { kind: 'non-json' }, attempt };
  }
  if (!json || typeof json !== 'object' || Array.isArray(json))
    return { ok: false, failure: { kind: 'no-structured-result' }, attempt };
  attempt.usage = projectUsage(json.usage);
  if (
    typeof json.status === 'string' &&
    ['completed', 'incomplete', 'in_progress', 'failed', 'cancelled'].includes(json.status)
  )
    attempt.status = json.status as XOfficialAttempt['status'];
  const { raw: finalText, data: parsed0 } = parseFinalMessage(json);
  let parsed = salvageJsonForKind(finalText, kind);
  if (parsed === null) {
    if (kind === 'user') {
      if (parsed0 && typeof parsed0 === 'object' && !Array.isArray(parsed0)) parsed = parsed0;
    } else {
      parsed = parsed0;
    }
  }
  if (entitlementRejected(finalText, parsed)) {
    return {
      ok: false,
      failure: {
        kind: 'entitlement',
        detail: 'hosted X access is unavailable for this credential',
      },
      attempt,
    };
  }
  if (parsed === null || parsed === undefined || (typeof parsed === 'string' && !parsed.trim())) {
    return { ok: false, failure: { kind: 'no-structured-result' }, attempt };
  }
  // Provider decoding only — the shared pipeline normalizes/filters once,
  // AFTER combining hosted and credential-free candidates.
  // These URLs are provider-collected tool citations, not URLs typed by the
  // model inside its JSON. A citation establishes a retrieved identity, not
  // independent author, metrics or exact text verification.
  const citations: string[] = Array.isArray(json.citations)
    ? json.citations.filter((v): v is string => typeof v === 'string')
    : [];
  if (Array.isArray(json.output))
    for (const item of json.output) {
      const content = (item as { content?: unknown[] })?.content;
      if (!Array.isArray(content)) continue;
      for (const block of content) {
        const annotations = (block as { annotations?: unknown[] })?.annotations;
        if (!Array.isArray(annotations)) continue;
        for (const annotation of annotations) {
          if (!annotation || typeof annotation !== 'object') continue;
          const a = annotation as { type?: string; url?: string; url_citation?: { url?: string } };
          if (a.type === 'url_citation') {
            const url = a.url ?? a.url_citation?.url;
            if (typeof url === 'string') citations.push(url);
          }
        }
      }
    }
  const citedPosts = new Map(
    citations.flatMap((url) => {
      const id = xSourceIdentity(url).id;
      return id ? [[id, url] as const] : [];
    }),
  );
  const citedProfiles = new Map(
    citations.flatMap((url) => {
      const identity = xSourceIdentity(url);
      return !identity.id && identity.username ? [[identity.username, url] as const] : [];
    }),
  );
  const citedUsers = new Map(
    citations.flatMap((url) => {
      const id = xUserCitationId(url);
      return id ? [[id, url] as const] : [];
    }),
  );
  const candidates = (Array.isArray(parsed) ? parsed : [parsed]).filter(
    (item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'),
  );
  const data: Record<string, unknown>[] = candidates
    .slice(0, 30)
    .flatMap<Record<string, unknown>>((item) => {
      const identity = xSourceIdentity(String(item.url ?? ''));
      if (kind === 'user') {
        const userCitation = citedUsers.get(String(item.id ?? ''));
        if (userCitation)
          return [
            {
              id: String(item.id),
              url: userCitation,
              username: '',
              name: 'X 用户',
              bio: String(item.bio ?? ''),
              recent_posts: [],
              metadataTrust: { text: 'model-summary' },
            },
          ];
        if (identity.id || !identity.username || !citedProfiles.has(identity.username)) return [];
        return [
          {
            name: identity.username,
            username: identity.username,
            url: citedProfiles.get(identity.username),
            bio: String(item.bio ?? ''),
            recent_posts: [],
            metadataTrust: { profile: 'provider-citation', text: 'model-summary' },
          },
        ];
      }
      const url = identity.id ? citedPosts.get(identity.id) : undefined;
      if (!url) return [];
      return [
        {
          url,
          id: identity.id,
          text: String(item.text ?? item.snippet ?? ''),
          metadataTrust: { text: 'model-summary' },
        },
      ];
    });
  // Some valid Responses answers are prose with citations instead of JSON.
  // Keep the retrieved URLs, without pretending the prose is a scraped post.
  if (kind !== 'user' && data.length === 0)
    for (const [id, url] of [...citedPosts].slice(0, 30)) {
      data.push({
        id,
        url,
        text: '官方工具引用的 X 帖子；未取得独立核验的帖子正文。',
        metadataTrust: { text: 'model-summary' },
      });
    }

  const usage = attempt.usage;
  const status = attempt.status;

  return {
    ok: true,
    attempt,
    result: {
      type: kind,
      data,
      tookMs: Date.now() - started,
      credential: deps.credential.mode === 'xai' ? 'api-key' : 'grok-session',
      model: typeof json.model === 'string' ? json.model : deps.model,
      status,
      warnings: [
        '官方生成内容仅作为检索摘要；作者、互动数据和非 Snowflake 日期须由平台读取核验，缺失时保持未知。',
        ...(candidates.length > data.length ? ['部分模型候选缺少工具引用，已省略。'] : []),
      ],
      ...(usage ? { usage } : {}),
    },
  };
}

/** Route descriptor for provenance output (which fixed origin served a request). */
export function xOfficialRouteLabel(credential: 'api-key' | 'grok-session'): string {
  return credential === 'api-key' ? 'xai:api.x.ai' : 'grok:cli-chat-proxy.grok.com';
}

export type { XAuthMode };
