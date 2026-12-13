import { logger } from '../logger';

const warned = new Set<string>();

export function warnSkillDiagnosticOnce(
  key: string,
  payload: Record<string, unknown>,
  message: string,
): void {
  if (warned.has(key)) return;
  warned.add(key);
  logger.warn(payload, message);
}
