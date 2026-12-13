import { Ajv, addFormats } from '@modelcontextprotocol/client/validators/ajv';

/** Existing mature draft-07 validator, with no data repair or unknown keyword stripping. */
export function claudeStructuredOutput(schema: Readonly<Record<string, unknown>>): {
  schema: Record<string, unknown>;
  instruction: string;
  validate(text: string): void;
  validateValue(value: unknown): void;
} {
  let encoded: string;
  let validate: ReturnType<InstanceType<typeof Ajv>['compile']>;
  try {
    encoded = JSON.stringify(schema, (_key, value: unknown) => {
      if (
        value === undefined ||
        typeof value === 'function' ||
        typeof value === 'symbol' ||
        typeof value === 'bigint' ||
        (typeof value === 'number' && !Number.isFinite(value))
      )
        throw new Error('non-json-schema');
      return value;
    });
    if (!encoded || encoded.length > 65_536) throw new Error('schema-size');
    // Fresh engine and wire copy prevent $id collisions and caller mutation across invocations.
    const ajv = new Ajv({
      strict: true,
      strictTypes: false,
      strictRequired: false,
      strictTuples: false,
      allowUnionTypes: true,
      validateSchema: true,
      validateFormats: true,
      coerceTypes: false,
      useDefaults: false,
      removeAdditional: false,
      ownProperties: true,
      logger: false,
    });
    addFormats(ajv);
    validate = ajv.compile(JSON.parse(encoded));
    if ('$async' in validate && validate.$async) throw new Error('async-schema');
  } catch {
    throw new Error('claude-cli-output-schema-unsupported');
  }
  return {
    schema: JSON.parse(encoded),
    instruction:
      '\nReturn exactly one JSON value matching this JSON Schema, with no Markdown fences or extra prose:\n' +
      encoded,
    validateValue: (value) => {
      if (!validate(value)) throw new Error('claude-cli-json-output-schema-invalid');
    },
    validate: (text) => {
      let value: unknown;
      try {
        value = JSON.parse(text);
      } catch {
        throw new Error('claude-cli-json-output-invalid');
      }
      if (!validate(value)) throw new Error('claude-cli-json-output-schema-invalid');
    },
  };
}
