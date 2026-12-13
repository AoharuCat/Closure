import {
  workbenchTargetSchema,
  type WorkbenchTarget,
  type ToolManifest,
} from '@closure/shared-contracts';
import { isExternalToolId, toolManifestSchema } from '@closure/shared-contracts/agent-tools';
import { registry } from '../tool/registry';
import type { ToolClass } from '../runtime/toolPolicy';
import { getGatewayServices } from './seam';
import type { ExternalConfirmationBinding, ExternalConfirmationDecision } from './seam';

/**
 * MR-1 AC-02：工具能力 manifest 单源。
 *
 * builtin 已知集 = agent registry（本地件 + remoteToolProxy 包装件，registerBuiltinTools
 * 单点注册）∪ 装配注入的 shellToolIds（shell handler 独有 id 的防御面）。外部工具
 * （`mcp:` 前缀）必须经 registerExternalToolManifest 显式登记能力，未登记 = 检疫
 * （不展示、不执行）——未知工具不得借 toolPolicy 的默认 read 分类获得任何权限。
 *
 * 检疫门只在 compat/enforce 档生效；legacy 档 manifestQuarantineError 恒 null
 * （零检查，旧行为字节级保持）。未装配服务（库形态/测试）按 legacy 解析。
 *
 * AC-02 follow-up（第三轮）：**已登记** manifest 不再停留在检疫放行——其 effects 经
 * classifyExternalTool 宿主单源映射进 toolPolicy 分类（新增外部名不再获得 read 缺省
 * 特权），登记 binding 的项目 scope 经 externalToolScopeError 把关（fail-closed）。
 */

/**
 * 外部件登记选项（AC-02 follow-up）。登记 = 宿主权威行为，binding 记录授权它的
 * 宿主 scope；不是 manifest 字段（frozen ToolManifest 合同不变）。
 */
export interface ExternalManifestRegistration {
  /** 登记方授权的项目根（canonical project root）。allowedScope='project' 的外部件必需。 */
  projectPath?: string;
  /** 冻结登记：置位后同 id 不可被任何后续登记覆盖（防另一权威静默改写能力声明）。 */
  frozen?: boolean;
  /** Trusted host mapper, outside model/server manifest metadata; exact formal resources only. */
  workbenchTargets?: (params: unknown) => readonly WorkbenchTarget[];
}

interface ExternalManifestBinding {
  manifest: ToolManifest;
  registration: ExternalManifestRegistration;
}

const externalManifests = new Map<string, ExternalManifestBinding>();

/** 路径归一（仅分隔符）：登记与调用两侧可能混用 Win32 反斜杠 / POSIX 正斜杠。 */
function normalizeScopePath(p: string): string {
  return p.replace(/\\/g, '/');
}

/**
 * 登记外部工具 manifest（MR-2 的 MCP 装配 / 未来 CodeMode 叶工具入口）。
 * 校验失败或试图覆盖 builtin 命名空间直接抛错——外部同名工具不能覆盖 builtin
 * 或借名字得到系统豁免。
 *
 * 覆盖保护：既有 binding 已冻结 → 抛错；既有 binding 绑定了某项目而新登记来自
 * 另一 scope（归一化后不同 projectPath，或试图解除/建立绑定）→ 抛错——同一外部
 * id 不得被另一权威静默改写能力/scope 声明。同 scope 重复登记（幂等刷新，含
 * 分隔符变体同项目）允许。
 */
export function registerExternalToolManifest(
  manifest: unknown,
  registration: ExternalManifestRegistration = {},
): ToolManifest {
  const parsed = toolManifestSchema.safeParse(manifest);
  if (!parsed.success) {
    throw new Error(
      `external tool manifest invalid: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
    );
  }
  const value = parsed.data as ToolManifest;
  if (!isExternalToolId(value.id)) {
    throw new Error(
      `external tool manifest id "${value.id}" must use the external namespace (mcp:<serverId>:<name>)`,
    );
  }
  const existing = externalManifests.get(value.id);
  if (existing) {
    if (existing.registration.frozen) {
      throw new Error(
        `external tool manifest "${value.id}" is frozen by its registering authority and cannot be overwritten`,
      );
    }
    if (
      normalizeScopePath(existing.registration.projectPath ?? '') !==
      normalizeScopePath(registration.projectPath ?? '')
    ) {
      throw new Error(
        `external tool manifest "${value.id}" is already registered under a different scope binding ` +
          `(${existing.registration.projectPath ?? 'global'} vs ${registration.projectPath ?? 'global'}) — cross-authority overwrite denied`,
      );
    }
  }
  // A6（MR-1 修复轮）：outputSchema 声明即刻生效——登记时审计声明落在受支持的
  // JSON Schema 断言子集内；子集外（$ref/组合子/format 等）= 登记拒绝（fail-closed，
  // 效果执行前最早上游，绝不下载任何远程引用）。深层校验由 validateStructuredContent
  // 在结果结算面执行（子集内 = 全量校验，无「声明了却只查顶层」的假校验）。
  if (value.outputSchema !== undefined) {
    const audit = auditOutputSchemaSupport(value.outputSchema);
    if (!audit.supported) {
      throw new Error(
        `external tool manifest "${value.id}" declares an outputSchema outside the supported JSON Schema subset — ` +
          `registration denied (fail-closed; ${audit.path}: ${audit.reason})`,
      );
    }
  }
  externalManifests.set(value.id, { manifest: value, registration: { ...registration } });
  return value;
}

export function getExternalToolManifest(toolId: string): ToolManifest | undefined {
  return externalManifests.get(toolId)?.manifest;
}

/** Undefined means no local formal mutation. A formal mutation without a trusted mapper refuses. */
export function resolveExternalWorkbenchTargets(
  toolId: string,
  params: unknown,
): readonly WorkbenchTarget[] | undefined {
  const binding = externalManifests.get(toolId);
  if (!binding) {
    if (isExternalToolId(toolId)) throw new Error('workbench-external-manifest-required');
    return undefined;
  }
  if (
    binding.manifest.allowedScope === 'remote-resource' ||
    !binding.manifest.effects.some((effect) =>
      ['write', 'destructive', 'propose-patch', 'external-mutation'].includes(effect),
    )
  )
    return undefined;
  if (!binding.registration.workbenchTargets)
    throw new Error('workbench-external-target-mapper-required');
  return workbenchTargetSchema
    .array()
    .min(1)
    .max(200)
    .parse(binding.registration.workbenchTargets(structuredClone(params)));
}

export function listExternalToolManifests(): readonly ToolManifest[] {
  return [...externalManifests.values()].map((b) => b.manifest);
}

export function __clearExternalManifestsForTest(): void {
  externalManifests.clear();
}

/** builtin 已知集判定。未装配（无 shell 注入）时 fail-open——registry 命中即可信。 */
export function isKnownBuiltinTool(toolId: string): boolean {
  if (isExternalToolId(toolId)) return false;
  if (registry.get(toolId)) return true;
  const services = getGatewayServices();
  if (!services) return false;
  // shellToolIds 未注入 = 无法证伪，维持旧行为（fail-open）；注入后严格成员判定。
  return services.shellToolIds === undefined ? true : services.shellToolIds.includes(toolId);
}

/**
 * manifest 检疫门：返回 null = 放行；返回错误文本 = 拦截（Error: 前缀形态，
 * 与 not-found 同通道进连续错误计数——配置缺口应当响亮可见，非静默跳过）。
 */
export function manifestQuarantineError(toolId: string): string | null {
  const services = getGatewayServices();
  const mode = services?.gatewayMode ?? 'legacy';
  if (mode === 'legacy') return null;
  if (isKnownBuiltinTool(toolId)) return null;
  if (getExternalToolManifest(toolId)) return null;
  return `Error: tool "${toolId}" has no registered capability manifest — execution quarantined (unknown or unregistered tool)`;
}

/**
 * AC-02 follow-up：已登记外部 manifest 的 effects → toolPolicy ToolClass 宿主单源映射。
 * 返回 null = 非外部 id / 未装配服务（legacy 档零检查）/ 未登记（检疫门 own，分类
 * 保持 read 缺省不额外伤 legacy 语义）。已登记 → 取最严效果（manifest.effects 是全部
 * 可能效果的上界，不得只按首个或参数自证降档）：
 *   destructive → dangerous；write | external-mutation → write；propose-patch → diff；
 *   read | network-read | orchestrate → read（orchestrate 外层无隐含子写权限——
 *   每个叶调用各自再过门，gateway 合同语义）。
 *
 * toolPolicy.classifyTool 消费此映射 → assertToolAllowed / filterToolsForPolicy /
 */
export function classifyExternalTool(toolId: string): ToolClass | null {
  if (!isExternalToolId(toolId)) return null;
  const services = getGatewayServices();
  const mode = services?.gatewayMode ?? 'legacy';
  if (mode === 'legacy') return null;
  const manifest = getExternalToolManifest(toolId);
  if (!manifest) return null;
  if (manifest.effects.includes('destructive')) return 'dangerous';
  if (manifest.effects.includes('write') || manifest.effects.includes('external-mutation'))
    return 'write';
  if (manifest.effects.includes('propose-patch')) return 'diff';
  return 'read';
}

/**
 * AC-02 follow-up：外部 manifest scope 门。返回 null = 放行；错误文本 = 拦截
 * （Error: 前缀形态）。
 * - legacy 档 / 非外部 id / 未登记 → null（各自归零检查 / builtin 门 / 检疫门）。
 * - allowedScope='project'：binding 无 projectPath（不可证）或调用上下文无项目 →
 *   fail-closed 拒；binding 项目 ≠ 当前项目 → 跨项目拒。
 * - 任意 scope：binding 显式绑定了某项目而当前调用来自另一项目 → 跨项目拒
 *   （登记权威的授权范围不自动外溢到其他项目）；全局登记（无 binding）不限定。
 */
export function externalToolScopeError(
  toolId: string,
  currentProjectPath: string | undefined,
): string | null {
  if (!isExternalToolId(toolId)) return null;
  const services = getGatewayServices();
  const mode = services?.gatewayMode ?? 'legacy';
  if (mode === 'legacy') return null;
  const binding = externalManifests.get(toolId);
  if (!binding) return null; // 未登记 → 检疫门拦截（单一职责）
  const boundPath = binding.registration.projectPath;
  if (boundPath !== undefined && currentProjectPath !== undefined) {
    if (normalizeScopePath(boundPath) !== normalizeScopePath(currentProjectPath)) {
      return `Error: tool "${toolId}" is registered to another project — cross-project execution denied`;
    }
  }
  if (binding.manifest.allowedScope === 'project') {
    if (boundPath === undefined) {
      return `Error: tool "${toolId}" declares project scope but has no project binding — scope unprovable, execution denied (fail-closed)`;
    }
    if (currentProjectPath === undefined) {
      return `Error: tool "${toolId}" requires project scope but the calling context has no project — execution denied (fail-closed)`;
    }
  }
  return null;
}

/**
 * MR-1 check 第三轮补 + B7/F09 修复轮绑定强化：外部 manifest 确认门（frozen 合同：
 * always/host-grant 的外部写/破坏效果在任何副作用前必须有可信逐调用确认/host grant）。
 * 返回 null = 放行；错误文本 = 拦截（Error: 前缀，与检疫/scope 门同通道）。
 * - legacy 档 / 非外部 id / 未登记 → null（零检查 / 检疫门 own）。
 * - confirmation='legacy-contextual' → null（既有 PermissionService 语境确认路径不变，
 *   不双重确认）。
 * - 'always' | 'host-grant'：宿主确认决定缝（seam.resolveExternalConfirmation）按
 *   **本次调用的 invocation 绑定**（invocationId + occurrenceKey + canonical effective
 *   args hash + manifest revision + session）裁决——B7/F09：未绑定的批准字串不得授权
 *   任意调用，宿主侧决定持久化并在派发前重评（args/revision 不匹配 = 陈旧决定，拒）。
 *   未装缝 / unavailable / denied / 缝抛错 = fail-closed 拒（frozen 合同「无交互通道 →
 *   真实『未开始』拒绝，绝不自动批准/伪造 pending」）。host-grant 的 approved 必须带
 *   approvalRef（grant 身份可指涉，否则不可审计 = 拒）。
 * 门位在所有 lane 的效果执行之前（quarantine/scope/parse/tier 之后、execute 之前）——
 * 等待确认期间不记 effect intent、不占 claim（frozen 合同：confirmation waiting 期间
 * 无副作用 intent / 无写锁）。
 */
export function manifestConfirmationError(
  toolId: string,
  currentProjectPath: string | undefined,
  binding: ExternalConfirmationBinding,
): string | null {
  if (!isExternalToolId(toolId)) return null;
  const services = getGatewayServices();
  const mode = services?.gatewayMode ?? 'legacy';
  if (mode === 'legacy') return null;
  const manifestBinding = externalManifests.get(toolId);
  if (!manifestBinding) return null; // 未登记 → 检疫门拦截（单一职责）
  const confirmation = manifestBinding.manifest.confirmation;
  if (confirmation !== 'always' && confirmation !== 'host-grant') return null;
  const deny = (detail: string): string =>
    `Error: tool "${toolId}" requires explicit confirmation (manifest.confirmation='${confirmation}') — ${detail}, execution denied`;
  const resolver = services?.resolveExternalConfirmation;
  if (!resolver) {
    return deny('no confirmation channel is installed (fail-closed; invocation not started)');
  }
  let decision: ExternalConfirmationDecision;
  try {
    decision = resolver({
      toolId,
      confirmation,
      ...(currentProjectPath !== undefined ? { projectPath: currentProjectPath } : {}),
      binding,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return deny(`confirmation resolution failed (${msg}; fail-closed)`);
  }
  if (decision.status !== 'approved') {
    return deny(`host decision ${decision.status}${decision.reason ? `: ${decision.reason}` : ''}`);
  }
  if (
    confirmation === 'host-grant' &&
    (typeof decision.approvalRef !== 'string' || decision.approvalRef.length === 0)
  ) {
    return deny(
      'host-grant approval carries no approvalRef (grant identity required; fail-closed)',
    );
  }
  return null;
}

/**
 * A6（MR-1 修复轮）：outputSchema 受支持断言子集审计。supported=false → 登记拒绝
 * （fail-closed，效果前最早上游）；supported=true → validateStructuredContent 提供
 * 子集内**全量**校验。白名单外关键字（含一切 $ref 形态）一律 unsupported——
 * 不解析、不下载任何远程/本地引用。
 */
export type OutputSchemaSupport =
  | { supported: true }
  | { supported: false; path: string; reason: string };

const JSON_SCHEMA_TYPE_NAMES = new Set([
  'object',
  'array',
  'string',
  'number',
  'integer',
  'boolean',
  'null',
]);

/** 支持的断言/注记关键字白名单（子集外 = fail-closed 拒）。 */
const SUPPORTED_SCHEMA_KEYS = new Set([
  'type',
  'enum',
  'const',
  'properties',
  'required',
  'items',
  'additionalProperties',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'minItems',
  'maxItems',
  'minProperties',
  'maxProperties',
  // 注记类（不参与校验，登记面接受）
  'title',
  'description',
  'default',
  'examples',
  'deprecated',
]);

/** 子集外关键字的诊断说明（登记拒绝错误文本直出）。 */
const UNSUPPORTED_SCHEMA_KEYS_EXPLAINED: Record<string, string> = {
  $ref: 'JSON reference resolution is unsupported (no remote/local reference download — fail-closed)',
  $id: 'schema identity keywords are unsupported',
  $defs: 'schema definition containers are unsupported',
  definitions: 'schema definition containers are unsupported',
  $dynamicRef: 'JSON reference resolution is unsupported (no reference download — fail-closed)',
  $recursiveRef: 'JSON reference resolution is unsupported (no reference download — fail-closed)',
  oneOf: 'combinator keywords are unsupported',
  anyOf: 'combinator keywords are unsupported',
  allOf: 'combinator keywords are unsupported',
  not: 'combinator keywords are unsupported',
  if: 'conditional schemas are unsupported',
  then: 'conditional schemas are unsupported',
  else: 'conditional schemas are unsupported',
  pattern: 'pattern assertions are unsupported',
  patternProperties: 'pattern-keyed properties are unsupported',
  propertyNames: 'propertyNames schemas are unsupported',
  format: 'format assertions are unsupported (semantics vary — fail-closed)',
  multipleOf: 'multipleOf assertions are unsupported',
  uniqueItems: 'uniqueItems assertions are unsupported',
  contains: 'contains assertions are unsupported',
  dependencies: 'dependencies assertions are unsupported',
  dependentRequired: 'dependencies assertions are unsupported',
  dependentSchemas: 'dependencies assertions are unsupported',
  unevaluatedProperties: 'unevaluated* keywords are unsupported',
  unevaluatedItems: 'unevaluated* keywords are unsupported',
  prefixItems: 'prefixItems (2020-12 tuple form) is unsupported — use draft-07 items array form',
  contentEncoding: 'content keywords are unsupported',
  contentMediaType: 'content keywords are unsupported',
};

const NUMERIC_BOUND_KEYS = [
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'minItems',
  'maxItems',
  'minProperties',
  'maxProperties',
] as const;

export function auditOutputSchemaSupport(schema: unknown, path = '$'): OutputSchemaSupport {
  if (schema === true || schema === false) return { supported: true };
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) {
    return { supported: false, path, reason: 'schema must be a JSON object or boolean' };
  }
  const src = schema as Record<string, unknown>;
  for (const key of Object.keys(src)) {
    if (SUPPORTED_SCHEMA_KEYS.has(key)) continue;
    const why =
      UNSUPPORTED_SCHEMA_KEYS_EXPLAINED[key] ??
      'unsupported schema keyword (supported subset only — fail-closed)';
    return { supported: false, path, reason: `"${key}": ${why}` };
  }
  const typeDecl = src.type;
  if (typeDecl !== undefined) {
    const okType = (t: unknown): t is string =>
      typeof t === 'string' && JSON_SCHEMA_TYPE_NAMES.has(t);
    if (
      !okType(typeDecl) &&
      !(Array.isArray(typeDecl) && typeDecl.length > 0 && typeDecl.every(okType))
    ) {
      return {
        supported: false,
        path: `${path}.type`,
        reason: 'type must be a known JSON Schema type name or a non-empty array of them',
      };
    }
  }
  if (src.enum !== undefined && !Array.isArray(src.enum)) {
    return { supported: false, path: `${path}.enum`, reason: 'enum must be an array' };
  }
  if (
    src.required !== undefined &&
    !(Array.isArray(src.required) && src.required.every((k) => typeof k === 'string'))
  ) {
    return {
      supported: false,
      path: `${path}.required`,
      reason: 'required must be an array of strings',
    };
  }
  for (const key of NUMERIC_BOUND_KEYS) {
    const v = src[key];
    if (v !== undefined && typeof v !== 'number') {
      return { supported: false, path: `${path}.${key}`, reason: `${key} must be a number` };
    }
  }
  if (src.properties !== undefined) {
    if (
      src.properties === null ||
      typeof src.properties !== 'object' ||
      Array.isArray(src.properties)
    ) {
      return {
        supported: false,
        path: `${path}.properties`,
        reason: 'properties must be an object',
      };
    }
    for (const [key, sub] of Object.entries(src.properties as Record<string, unknown>)) {
      const subAudit = auditOutputSchemaSupport(sub, `${path}.properties.${key}`);
      if (!subAudit.supported) return subAudit;
    }
  }
  if (src.items !== undefined) {
    if (Array.isArray(src.items)) {
      for (let i = 0; i < src.items.length; i += 1) {
        const subAudit = auditOutputSchemaSupport(src.items[i], `${path}.items[${i}]`);
        if (!subAudit.supported) return subAudit;
      }
    } else {
      const subAudit = auditOutputSchemaSupport(src.items, `${path}.items`);
      if (!subAudit.supported) return subAudit;
    }
  }
  if (src.additionalProperties !== undefined && typeof src.additionalProperties !== 'boolean') {
    const subAudit = auditOutputSchemaSupport(
      src.additionalProperties,
      `${path}.additionalProperties`,
    );
    if (!subAudit.supported) return subAudit;
  }
  return { supported: true };
}

/** JSON 值的 JSON-Schema type 名（null 独立于 object——JSON Schema 语义）。 */
function jsonTypeName(v: unknown): 'object' | 'array' | 'string' | 'number' | 'boolean' | 'null' {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  const t = typeof v;
  if (t === 'object') return 'object';
  if (t === 'string' || t === 'number' || t === 'boolean') return t;
  return 'object'; // 不可达兜底（structuredContent 已是 JSON 面）
}

/** JSON 深相等（enum/const 判定）。 */
function jsonDeepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  const aArr = Array.isArray(a);
  const bArr = Array.isArray(b);
  if (aArr !== bArr) return false;
  if (aArr && bArr) {
    return (
      a.length === (b as unknown[]).length &&
      a.every((v, i) => jsonDeepEqual(v, (b as unknown[])[i]))
    );
  }
  const aObj = a as Record<string, unknown>;
  const bObj = b as Record<string, unknown>;
  const aKeys = Object.keys(aObj).sort();
  const bKeys = Object.keys(bObj).sort();
  return (
    aKeys.length === bKeys.length &&
    aKeys.every((k, i) => k === bKeys[i] && jsonDeepEqual(aObj[k], bObj[bKeys[i]]))
  );
}

/**
 * A6：子集内 outputSchema 对 structuredContent 的**全量**校验。返回 null = 合约满足；
 * 非 null = 违约细因（RESULT_INVALID 语义：已发生副作用仍落账，但不得采信为 confirmed
 * 应用证据——dispatch 结算面消费）。
 */
export function validateStructuredContent(schema: unknown, value: unknown): string | null {
  if (schema === undefined) return null;
  if (schema === false) return 'schema is false (accepts nothing)';
  if (schema === true) return null;
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema))
    return 'invalid schema (must be object or boolean)';
  const s = schema as Record<string, unknown>;
  const typeDecl = s.type;
  if (typeDecl !== undefined) {
    const actual = jsonTypeName(value);
    const accepts = (t: string): boolean =>
      t === actual ||
      (t === 'integer' && actual === 'number' && Number.isInteger(value)) ||
      (t === 'number' && actual === 'number');
    const ok =
      typeof typeDecl === 'string'
        ? accepts(typeDecl)
        : Array.isArray(typeDecl) && typeDecl.some((t) => typeof t === 'string' && accepts(t));
    if (!ok) return `type mismatch: expected ${JSON.stringify(typeDecl)}, got ${actual}`;
  }
  if (s.enum !== undefined && !(s.enum as unknown[]).some((e) => jsonDeepEqual(e, value))) {
    return 'value not in declared enum';
  }
  if (s.const !== undefined && !jsonDeepEqual(s.const, value)) {
    return 'value does not match declared const';
  }
  if (typeof value === 'string') {
    if (typeof s.minLength === 'number' && value.length < s.minLength)
      return `string shorter than minLength ${s.minLength}`;
    if (typeof s.maxLength === 'number' && value.length > s.maxLength)
      return `string longer than maxLength ${s.maxLength}`;
  }
  if (typeof value === 'number') {
    if (typeof s.minimum === 'number' && value < s.minimum)
      return `number below minimum ${s.minimum}`;
    if (typeof s.maximum === 'number' && value > s.maximum)
      return `number above maximum ${s.maximum}`;
    if (typeof s.exclusiveMinimum === 'number' && value <= s.exclusiveMinimum)
      return `number at/below exclusiveMinimum ${s.exclusiveMinimum}`;
    if (typeof s.exclusiveMaximum === 'number' && value >= s.exclusiveMaximum)
      return `number at/above exclusiveMaximum ${s.exclusiveMaximum}`;
  }
  if (Array.isArray(value)) {
    if (typeof s.minItems === 'number' && value.length < s.minItems)
      return `array shorter than minItems ${s.minItems}`;
    if (typeof s.maxItems === 'number' && value.length > s.maxItems)
      return `array longer than maxItems ${s.maxItems}`;
    const items = s.items;
    if (Array.isArray(items)) {
      for (let i = 0; i < Math.min(items.length, value.length); i += 1) {
        const inner = validateStructuredContent(items[i], value[i]);
        if (inner !== null) return `items[${i}]: ${inner}`;
      }
    } else if (items !== undefined) {
      for (let i = 0; i < value.length; i += 1) {
        const inner = validateStructuredContent(items, value[i]);
        if (inner !== null) return `items[${i}]: ${inner}`;
      }
    }
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj);
    if (typeof s.minProperties === 'number' && keys.length < s.minProperties)
      return `object has fewer than minProperties ${s.minProperties}`;
    if (typeof s.maxProperties === 'number' && keys.length > s.maxProperties)
      return `object has more than maxProperties ${s.maxProperties}`;
    if (Array.isArray(s.required)) {
      for (const key of s.required as string[]) {
        if (!(key in obj)) return `required property "${key}" missing`;
      }
    }
    if (s.properties !== null && typeof s.properties === 'object' && !Array.isArray(s.properties)) {
      for (const [key, sub] of Object.entries(s.properties as Record<string, unknown>)) {
        if (key in obj) {
          const inner = validateStructuredContent(sub, obj[key]);
          if (inner !== null) return `properties.${key}: ${inner}`;
        }
      }
    }
    const declared =
      s.properties !== null && typeof s.properties === 'object' && !Array.isArray(s.properties)
        ? new Set(Object.keys(s.properties as Record<string, unknown>))
        : null;
    const extras = declared === null ? keys : keys.filter((k) => !declared.has(k));
    if (s.additionalProperties === false && extras.length > 0) {
      return `additional property "${extras[0]}" not allowed`;
    }
    if (
      s.additionalProperties !== undefined &&
      s.additionalProperties !== false &&
      s.additionalProperties !== true
    ) {
      for (const key of extras) {
        const inner = validateStructuredContent(s.additionalProperties, obj[key]);
        if (inner !== null) return `additionalProperties.${key}: ${inner}`;
      }
    }
  }
  return null;
}
