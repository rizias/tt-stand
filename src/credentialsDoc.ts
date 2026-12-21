import {
  CONNECTION_NAME_PATTERN,
  credentialsV2RootSchema,
  FORBIDDEN_OBJECT_KEYS,
  type ConfigWarning,
} from './configDefs.ts';
import { snapshotFileState, type CredentialsFileState, type JsonFileSnapshot } from './configJson.ts';
import { isPlainObject } from './configValues.ts';

export type CredentialsDocProblem = 'invalid_schema' | 'unsupported_schema_version';

export type ParsedCredentialsDocument =
  | { ok: true; schemaVersion: 1; entries: Record<string, unknown> }
  | { ok: true; schemaVersion: 2; entries: Record<string, unknown> }
  | { ok: false; schemaVersion: 2 | null; problem: CredentialsDocProblem };

function validConnectionNames(entries: Record<string, unknown>): boolean {
  for (const name of Object.keys(entries)) {
    if (FORBIDDEN_OBJECT_KEYS.has(name) || name === '.' || name === '..' || !CONNECTION_NAME_PATTERN.test(name)) {
      return false;
    }
  }
  return true;
}

export function parseCredentialsDocument(root: Record<string, unknown>): ParsedCredentialsDocument {
  if (!Object.hasOwn(root, 'schemaVersion') || isPlainObject(root.schemaVersion)) {
    return { ok: true, schemaVersion: 1, entries: root };
  }
  const version = root.schemaVersion;
  if (version === 1) {
    return { ok: true, schemaVersion: 1, entries: root };
  }
  if (version !== 2) {
    return { ok: false, schemaVersion: null, problem: 'unsupported_schema_version' };
  }
  const parsed = credentialsV2RootSchema.safeParse(root);
  if (!parsed.success || !isPlainObject(parsed.data.connections) || !validConnectionNames(parsed.data.connections)) {
    return { ok: false, schemaVersion: 2, problem: 'invalid_schema' };
  }
  return { ok: true, schemaVersion: 2, entries: parsed.data.connections };
}

function entryHasSecret(entry: unknown): boolean {
  if (!isPlainObject(entry)) return true;
  for (const [key, value] of Object.entries(entry)) {
    if (key === 'kind') continue;
    if (key === 'ssh' && isPlainObject(value)) {
      if (entryHasSecret(value)) return true;
      continue;
    }
    if (typeof value === 'string' && value.length > 0) return true;
    if (typeof value !== 'string' && value !== undefined) return true;
  }
  return false;
}

export function credentialsFileState(snapshot: JsonFileSnapshot): CredentialsFileState | null {
  if (snapshot.status === 'missing') return 'missing';
  if (snapshot.status === 'empty' || snapshot.status === 'blank') return 'empty';
  if (snapshot.status === 'ok') {
    const doc = parseCredentialsDocument(snapshot.value);
    if (doc.ok && doc.schemaVersion === 2) {
      return Object.values(doc.entries).some(entryHasSecret) ? 'filled' : 'empty';
    }
    return 'filled';
  }
  return snapshotFileState(snapshot);
}

export function credentialsFileWarning(snapshot: JsonFileSnapshot, profileSchemaVersion: 1 | 2): ConfigWarning | null {
  if (snapshot.status === 'missing' || snapshot.status === 'empty' || snapshot.status === 'blank') return null;
  if (snapshot.status !== 'ok') {
    return { code: 'credentials_invalid', location: 'credentials', field: null, suggestion: null };
  }
  const doc = parseCredentialsDocument(snapshot.value);
  if (!doc.ok) {
    return { code: 'credentials_invalid', location: 'credentials', field: null, suggestion: null };
  }
  if (doc.schemaVersion === 2 && profileSchemaVersion === 1) {
    return { code: 'credentials_invalid', location: 'credentials', field: null, suggestion: 'schemaVersion: 2' };
  }
  if (doc.schemaVersion === 1 && profileSchemaVersion === 2) {
    return { code: 'legacy_credentials_format', location: 'credentials', field: null, suggestion: 'schemaVersion: 2' };
  }
  return null;
}

export function buildCredentialsTemplate(): string {
  return `${JSON.stringify({ schemaVersion: 2, connections: {} }, null, 2)}\n`;
}
