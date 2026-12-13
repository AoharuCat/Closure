import type {
  CliCapabilities,
  CliDiscoveryResult,
  ThinkingControl,
} from '@closure/shared-contracts';
import { CodexCliError, record, string, type CodexRpcConnection } from './protocol';

export interface CodexCatalogModel {
  id: string;
  model: string;
  name: string;
  inputModalities: readonly string[];
  reasoningEfforts: readonly string[];
}
export async function readCodexCatalog(
  rpc: CodexRpcConnection,
  signal?: AbortSignal,
): Promise<CodexCatalogModel[]> {
  const models: CodexCatalogModel[] = [];
  const ids = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 100; page++) {
    const response = record(
      await rpc.request(
        'model/list',
        { includeHidden: false, limit: 100, ...(cursor === undefined ? {} : { cursor }) },
        signal,
      ),
    );
    if (!Array.isArray(response.data)) throw new CodexCliError('codex-model-catalog-invalid');
    for (const raw of response.data) {
      const model = record(raw);
      const id = string(model.id, 'codex-model-id-invalid');
      if (ids.has(id)) throw new CodexCliError('codex-model-catalog-duplicate');
      ids.add(id);
      models.push({
        id,
        model: string(model.model, 'codex-model-id-invalid'),
        name: string(model.displayName, 'codex-model-name-invalid'),
        inputModalities: Array.isArray(model.inputModalities)
          ? model.inputModalities.map((v) => string(v))
          : [],
        reasoningEfforts: Array.isArray(model.supportedReasoningEfforts)
          ? model.supportedReasoningEfforts.map((entry) => string(record(entry).reasoningEffort))
          : [],
      });
    }
    if (response.nextCursor == null) return models;
    cursor = string(response.nextCursor, 'codex-model-cursor-invalid');
    if (cursors.has(cursor)) throw new CodexCliError('codex-model-cursor-cycle');
    cursors.add(cursor);
  }
  throw new CodexCliError('codex-model-catalog-page-limit');
}
export async function codexAccountMetadata(
  rpc: CodexRpcConnection,
  signal?: AbortSignal,
): Promise<Pick<CliDiscoveryResult, 'configurationSource' | 'authenticationMethod'> | undefined> {
  const response = record(await rpc.request('account/read', { refreshToken: false }, signal));
  if (response.account == null) return undefined;
  const account = record(response.account);
  const type = string(account.type);
  if (!['apiKey', 'chatgpt'].includes(type)) throw new CodexCliError('codex-auth-mode-unsupported');
  return {
    configurationSource: 'cli-login',
    authenticationMethod: type === 'chatgpt' ? 'cli-session' : 'api-key',
  };
}
export async function codexAccountPresent(
  rpc: CodexRpcConnection,
  signal?: AbortSignal,
): Promise<boolean> {
  return (await codexAccountMetadata(rpc, signal)) !== undefined;
}
const effortRank = ['ultra', 'max', 'xhigh', 'high', 'medium', 'low', 'minimal', 'none'];
function highestEffort(model: CodexCatalogModel): string | undefined {
  return effortRank.find((entry) => model.reasoningEfforts.includes(entry));
}
/** Only enumerate unified controls whose selected-model mapping is known. */
export function codexThinkingLevels(
  model: CodexCatalogModel,
): NonNullable<CliCapabilities['thinkingLevels']> {
  const levels: NonNullable<CliCapabilities['thinkingLevels']> = [];
  if (model.reasoningEfforts.includes('none')) levels.push('off');
  for (const level of ['low', 'medium', 'high'] as const)
    if (model.reasoningEfforts.includes(level)) levels.push(level);
  if (highestEffort(model) !== undefined) levels.push('max');
  // Free-form custom has no UI enumeration/range contract. Exact explicit
  // values remain checked by codexEffort, never advertised as an arbitrary domain.
  return levels;
}
export function codexEffort(
  control: ThinkingControl | undefined,
  model: CodexCatalogModel,
): string | undefined {
  if (!control || control.level === 'auto') return undefined;
  let effort: string;
  if (control.level === 'max') {
    effort = highestEffort(model) ?? '';
  } else
    effort =
      control.level === 'custom'
        ? (control.custom ?? '')
        : control.level === 'off'
          ? 'none'
          : control.level;
  if (!model.reasoningEfforts.includes(effort))
    throw new CodexCliError('codex-thinking-control-unsupported');
  return effort;
}
