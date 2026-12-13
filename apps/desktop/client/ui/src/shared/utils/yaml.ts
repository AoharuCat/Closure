import { parse, parseAllDocuments } from 'yaml';

function isEmptyOrCommentOnlyYaml(source: string): boolean {
  return source.split(/\r?\n/).every((line) => /^[ \t]*(?:#.*)?$/.test(line));
}

/** Keep empty optional YAML valid while rejecting multi-document or malformed directive input. */
export function loadYamlDocument(source: string): unknown {
  if (isEmptyOrCommentOnlyYaml(source)) return undefined;
  const documents = parseAllDocuments(source);
  if (documents.length > 1) throw new Error('expected a single YAML document');
  const doc = documents[0];
  if (!doc) {
    parse(source);
    throw new Error('invalid or directive-only YAML stream');
  }
  if (doc.errors.length > 0) throw doc.errors[0];
  return doc.contents === null ? undefined : doc.toJS();
}
