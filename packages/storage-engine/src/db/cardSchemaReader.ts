import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import * as yaml from 'yaml';
import {
  CARD_SCHEMA_RELATIVE_PATH,
  cardSchemaSpecSchema,
  type CardSchemaSpec,
} from '@closure/shared-contracts';
import { assertWithinProject } from '@closure/shell-core/core/pathGuard';

/** Read `<project>/.closure/setting/card-schema.yaml` if present; absent/blank yields an empty valid spec. */
export function readCardSchemaOptionalSync(projectDir: string): CardSchemaSpec {
  if (!projectDir || !projectDir.trim()) {
    return cardSchemaSpecSchema.parse({});
  }
  const schemaPath = path.resolve(projectDir, CARD_SCHEMA_RELATIVE_PATH);
  assertWithinProject(projectDir, schemaPath);
  if (!existsSync(schemaPath)) {
    return cardSchemaSpecSchema.parse({});
  }
  const raw = readFileSync(schemaPath, 'utf-8');
  if (!raw.trim()) {
    return cardSchemaSpecSchema.parse({});
  }
  const parsed = yaml.parse(raw);
  return cardSchemaSpecSchema.parse(parsed ?? {});
}
