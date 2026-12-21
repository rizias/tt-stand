import { type z } from 'zod';
import {
  connectionCredentialsSchemas,
  legacyConnectionCredentialsSchemas,
  serverCredentialsSchemas,
  sshSecrets,
} from './configDefs.ts';
import { readJsonSnapshot, type JsonFileSnapshot } from './configJson.ts';
import { parseCredentialsDocument } from './credentialsDoc.ts';
import { ToolError } from './errors.ts';

type ServerKind = keyof typeof serverCredentialsSchemas;
type ConnectionSecretKind = keyof typeof connectionCredentialsSchemas;

function credentialError(path: string, profile: string, server: string, rule: string): ToolError {
  return new ToolError(
    'credentials_incomplete',
    `Учётные данные сервера ${server} профиля ${profile} в ${path} ${rule}. ` +
      'Исправьте запись сервера в файле учётных данных.',
    null,
    { profile },
  );
}

function entriesFromSnapshot(
  snapshot: JsonFileSnapshot,
  path: string,
  profile: string,
  server: string,
  profileSchemaVersion: 1 | 2,
): { schemaVersion: 1 | 2; entries: Record<string, unknown> } {
  if (snapshot.status === 'missing' || snapshot.status === 'empty' || snapshot.status === 'blank') {
    return { schemaVersion: profileSchemaVersion, entries: {} };
  }
  if (snapshot.status === 'not_object') {
    throw credentialError(path, profile, server, 'должны быть словарём записей по имени сервера');
  }
  if (snapshot.status !== 'ok') {
    throw credentialError(path, profile, server, 'должны содержать корректный JSON в UTF-8');
  }
  const doc = parseCredentialsDocument(snapshot.value);
  if (!doc.ok) {
    const rule =
      doc.problem === 'unsupported_schema_version'
        ? 'содержат неподдерживаемую версию схемы schemaVersion (допустимы 1 или 2)'
        : 'не соответствуют схеме версии 2 (в корне допустимы только schemaVersion: 2 и connections)';
    throw credentialError(path, profile, server, rule);
  }
  if (doc.schemaVersion === 2 && profileSchemaVersion === 1) {
    throw credentialError(path, profile, server, 'используют схему версии 2 и требуют профиль версии 2');
  }
  return { schemaVersion: doc.schemaVersion, entries: doc.entries };
}

function parseEntry<T extends z.ZodObject>(
  entry: unknown,
  path: string,
  serverName: string,
  profileName: string,
  schema: T,
): z.infer<T> {
  const parsed = schema.safeParse(entry);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0]!;
  if (issue.code === 'unrecognized_keys') {
    const fields = Object.keys(issue.path[0] === 'ssh' ? sshSecrets.shape : schema.shape);
    throw credentialError(
      path,
      profileName,
      serverName,
      `содержат неизвестное поле. Допустимые поля: ${fields.join(', ')}`,
    );
  }
  if (!issue.path.length)
    throw credentialError(path, profileName, serverName, 'должны содержать объект секретных полей');
  throw credentialError(path, profileName, serverName, `содержат некорректное поле ${issue.path.join('.')}`);
}

export function selectedSecrets<T extends z.ZodObject>(
  snapshot: JsonFileSnapshot,
  path: string,
  serverName: string,
  profileName: string,
  schema: T,
  profileSchemaVersion: 1 | 2 = 1,
): z.infer<T> {
  const { entries } = entriesFromSnapshot(snapshot, path, profileName, serverName, profileSchemaVersion);
  const entry = Object.hasOwn(entries, serverName) ? entries[serverName] : {};
  return parseEntry(entry, path, serverName, profileName, schema);
}

export function selectConnectionSecrets<K extends ConnectionSecretKind>(
  snapshot: JsonFileSnapshot,
  path: string,
  connectionName: string,
  profileName: string,
  kind: K,
): { schemaVersion: 1 | 2; record: z.infer<(typeof connectionCredentialsSchemas)[K]> } {
  const { schemaVersion, entries } = entriesFromSnapshot(snapshot, path, profileName, connectionName, 2);
  const entry = Object.hasOwn(entries, connectionName) ? entries[connectionName] : {};
  const schema = schemaVersion === 2 ? connectionCredentialsSchemas[kind] : legacyConnectionCredentialsSchemas[kind];
  const record = parseEntry(entry, path, connectionName, profileName, schema) as z.infer<
    (typeof connectionCredentialsSchemas)[K]
  >;
  return { schemaVersion, record };
}

export function assertMongoUsernameForPassword(
  record: { username?: string; password?: string },
  path: string,
  serverName: string,
  profileName: string,
  schemaVersion: 1 | 2,
): void {
  const prefix = schemaVersion === 2 ? `connections.${serverName}` : serverName;
  if (record.password && !record.username) {
    throw new ToolError(
      'credentials_incomplete',
      `В файле ${path} укажите ${prefix}.username для пароля MongoDB.`,
      null,
      {
        profile: profileName,
      },
    );
  }
  if (schemaVersion === 2 && record.username && !record.password) {
    throw new ToolError(
      'credentials_incomplete',
      `В файле ${path} укажите ${prefix}.password для пользователя MongoDB.`,
      null,
      { profile: profileName },
    );
  }
}

export function readServerCredentials(path: string, serverName: string, profileName: string, kind: ServerKind) {
  return selectedSecrets(readJsonSnapshot(path), path, serverName, profileName, serverCredentialsSchemas[kind], 1);
}

export function secretState(value: string | undefined) {
  return { set: value !== undefined, source: value === undefined ? 'default' : 'file' };
}

export function describeServerCredentialsFromSnapshot(
  snapshot: JsonFileSnapshot,
  path: string,
  serverName: string,
  profileName: string,
  kind: ServerKind,
) {
  const schema = serverCredentialsSchemas[kind];
  const record: Record<string, string | undefined> = selectedSecrets(
    snapshot,
    path,
    serverName,
    profileName,
    schema,
    1,
  );
  return Object.fromEntries(Object.keys(schema.shape).map((field) => [field, secretState(record[field])]));
}

export function describeServerCredentials(path: string, serverName: string, profileName: string, kind: ServerKind) {
  return describeServerCredentialsFromSnapshot(readJsonSnapshot(path), path, serverName, profileName, kind);
}
