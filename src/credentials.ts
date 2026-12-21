import type { z } from 'zod';
import { isPlainObject } from './configValues.ts';
import { grafanaCredentialsSchema, legacyNamedGrafanaSchema, namedGrafanaSchema, secretText } from './configDefs.ts';
import { readJsonSnapshot, type CredentialsFileState, type JsonFileSnapshot } from './configJson.ts';
import { credentialsFileState, parseCredentialsDocument } from './credentialsDoc.ts';
import { ToolError } from './errors.ts';

export type { CredentialsFileState };
export { readServerCredentials, describeServerCredentials } from './profileCredentials.ts';

export type Credentials = GrafanaAuth & { baseUrl: string };

export type GrafanaCredentialsKind = 'basic' | 'token';

export type GrafanaCredentialsState =
  'missing' | 'empty' | 'not_configured' | 'invalid' | 'incomplete' | 'unreadable' | 'valid';

export type GrafanaCredentialsProblem =
  | 'file_missing'
  | 'file_empty'
  | 'file_blank'
  | 'not_regular_file'
  | 'read_failed'
  | 'invalid_utf8'
  | 'invalid_json'
  | 'not_object'
  | 'invalid_schema'
  | 'unsupported_schema_version'
  | 'v2_requires_v2_profile'
  | 'missing_entry'
  | 'missing_kind'
  | 'unknown_kind'
  | 'missing_login'
  | 'missing_password'
  | 'missing_login_and_password'
  | 'invalid_fields'
  | 'missing_token';

export interface GrafanaCredentialsInfo {
  state: GrafanaCredentialsState;
  kind: GrafanaCredentialsKind | null;
  loginSet: boolean;
  passwordSet: boolean;
  tokenSet: boolean;
  problem: GrafanaCredentialsProblem | null;
}

export type GrafanaAuth = z.infer<typeof namedGrafanaSchema>;

export type GrafanaInspection =
  | {
      ok: true;
      fileState: CredentialsFileState;
      info: GrafanaCredentialsInfo;
      auth: GrafanaAuth;
      sshPassphrase?: string;
    }
  | { ok: false; fileState: CredentialsFileState | null; info: GrafanaCredentialsInfo; sshPassphrase?: string };

function emptyInfo(state: GrafanaCredentialsState, problem: GrafanaCredentialsProblem): GrafanaCredentialsInfo {
  return { state, kind: null, loginSet: false, passwordSet: false, tokenSet: false, problem };
}

function inspectSnapshotFailure(snapshot: Exclude<JsonFileSnapshot, { status: 'ok' }>): GrafanaInspection {
  const fileState = credentialsFileState(snapshot);
  const map: Record<Exclude<JsonFileSnapshot['status'], 'ok'>, [GrafanaCredentialsState, GrafanaCredentialsProblem]> = {
    missing: ['missing', 'file_missing'],
    empty: ['empty', 'file_empty'],
    blank: ['empty', 'file_blank'],
    not_regular_file: ['unreadable', 'not_regular_file'],
    read_failed: ['unreadable', 'read_failed'],
    invalid_utf8: ['invalid', 'invalid_utf8'],
    invalid_json: ['invalid', 'invalid_json'],
    not_object: ['invalid', 'not_object'],
  };
  const [state, problem] = map[snapshot.status];
  return { ok: false, fileState, info: emptyInfo(state, problem) };
}

function readSshPassphrase(fields: Record<string, unknown>, named: boolean, isV2: boolean): string | undefined {
  if (!named || !isPlainObject(fields.ssh)) return undefined;
  const value = fields.ssh.passphrase;
  if (typeof value !== 'string') return undefined;
  return isV2 && value.length === 0 ? undefined : value;
}

function kindValue(value: unknown): GrafanaCredentialsKind | null {
  return value === 'basic' || value === 'token' ? value : null;
}

function missingKindFailure(
  fields: Record<string, unknown>,
  named: boolean,
  fileState: CredentialsFileState,
  flags: { loginSet: boolean; passwordSet: boolean; tokenSet: boolean },
  sshPassphrase?: string,
): GrafanaInspection {
  const unknownNamedKey = named && Object.keys(fields).some((key) => key !== 'ssh');
  if (unknownNamedKey) {
    return {
      ok: false,
      fileState,
      sshPassphrase,
      info: { state: 'invalid', kind: null, ...flags, problem: 'invalid_fields' },
    };
  }
  return {
    ok: false,
    fileState,
    sshPassphrase,
    info: { state: 'not_configured', kind: null, ...flags, problem: 'missing_kind' },
  };
}

function grafanaSchema(named: boolean, isV2: boolean) {
  if (!named) return grafanaCredentialsSchema;
  return isV2 ? namedGrafanaSchema : legacyNamedGrafanaSchema;
}

function inspectGrafanaObject(
  fields: Record<string, unknown>,
  named = false,
  fileState: CredentialsFileState = 'filled',
  isV2 = false,
): GrafanaInspection {
  const loginSet = secretText.safeParse(fields.login).success;
  const passwordSet = secretText.safeParse(fields.password).success;
  const tokenSet = secretText.safeParse(fields.token).success;
  const flags = { loginSet, passwordSet, tokenSet };
  const sshPassphrase = readSshPassphrase(fields, named, isV2);
  const parsed = grafanaSchema(named, isV2).safeParse(fields);
  if (parsed.success) {
    const auth: GrafanaAuth = parsed.data;
    return {
      ok: true,
      fileState,
      auth,
      sshPassphrase: auth.ssh?.passphrase,
      info: { state: 'valid', kind: auth.kind, ...flags, problem: null },
    };
  }
  if (parsed.error.issues.some((issue) => issue.code === 'unrecognized_keys' || issue.path[0] === 'ssh')) {
    return {
      ok: false,
      fileState,
      sshPassphrase,
      info: { state: 'invalid', kind: kindValue(fields.kind), ...flags, problem: 'invalid_fields' },
    };
  }
  if (!Object.hasOwn(fields, 'kind') || fields.kind === undefined) {
    return missingKindFailure(fields, named, fileState, flags, sshPassphrase);
  }
  if (fields.kind === 'basic') {
    const problem: GrafanaCredentialsProblem =
      !loginSet && !passwordSet ? 'missing_login_and_password' : !loginSet ? 'missing_login' : 'missing_password';
    return { ok: false, fileState, sshPassphrase, info: { state: 'incomplete', kind: 'basic', ...flags, problem } };
  }
  if (fields.kind === 'token') {
    return {
      ok: false,
      fileState,
      sshPassphrase,
      info: { state: 'incomplete', kind: 'token', ...flags, problem: 'missing_token' },
    };
  }
  return {
    ok: false,
    fileState,
    sshPassphrase,
    info: { state: 'invalid', kind: null, ...flags, problem: 'unknown_kind' },
  };
}

function hasOtherNamedGrafana(entries: Record<string, unknown>): boolean {
  return Object.values(entries).some(
    (value) => isPlainObject(value) && (value.kind === 'basic' || value.kind === 'token'),
  );
}

function inspectV2Entry(
  entries: Record<string, unknown>,
  credentialsKey: string,
  fileState: CredentialsFileState,
): GrafanaInspection {
  if (!Object.hasOwn(entries, credentialsKey)) {
    return { ok: false, fileState, info: emptyInfo('not_configured', 'missing_entry') };
  }
  const entry = entries[credentialsKey];
  if (!isPlainObject(entry)) {
    return { ok: false, fileState, info: emptyInfo('invalid', 'not_object') };
  }
  return inspectGrafanaObject(entry, true, fileState, true);
}

function inspectV1Entries(
  entries: Record<string, unknown>,
  credentialsKey: string | null,
  fileState: CredentialsFileState,
): GrafanaInspection {
  if (credentialsKey === null) return inspectGrafanaObject(entries, false, fileState, false);
  if (Object.hasOwn(entries, credentialsKey)) {
    const entry = entries[credentialsKey];
    if (!isPlainObject(entry)) return { ok: false, fileState, info: emptyInfo('invalid', 'not_object') };
    return inspectGrafanaObject(entry, true, fileState, false);
  }
  if (!hasOtherNamedGrafana(entries) && Object.hasOwn(entries, 'kind')) {
    return inspectGrafanaObject(entries, false, fileState, false);
  }
  return { ok: false, fileState, info: emptyInfo('not_configured', 'missing_entry') };
}

export function inspectGrafanaCredentialsFromSnapshot(
  snapshot: JsonFileSnapshot,
  credentialsKey: string | null = null,
  profileSchemaVersion: 1 | 2 = credentialsKey === null ? 1 : 2,
): GrafanaInspection {
  if (snapshot.status !== 'ok') return inspectSnapshotFailure(snapshot);
  const fileState = credentialsFileState(snapshot) ?? 'filled';
  const doc = parseCredentialsDocument(snapshot.value);
  if (!doc.ok) return { ok: false, fileState, info: emptyInfo('invalid', doc.problem) };
  if (doc.schemaVersion === 2 && profileSchemaVersion === 1) {
    return { ok: false, fileState, info: emptyInfo('invalid', 'v2_requires_v2_profile') };
  }
  if (doc.schemaVersion === 2) return inspectV2Entry(doc.entries, credentialsKey!, fileState);
  return inspectV1Entries(doc.entries, credentialsKey, fileState);
}

export function inspectGrafanaCredentials(
  path: string,
  credentialsKey: string | null = null,
  profileSchemaVersion: 1 | 2 = credentialsKey === null ? 1 : 2,
): GrafanaInspection {
  return inspectGrafanaCredentialsFromSnapshot(readJsonSnapshot(path), credentialsKey, profileSchemaVersion);
}

function resolveBaseUrl(baseUrl: string | null, profileName: string, credentialsKey: string | null): string {
  if (baseUrl === null) {
    const field = credentialsKey === null ? 'grafana.baseUrl' : `connections.${credentialsKey}.baseUrl`;
    throw new ToolError(
      'profile_incomplete',
      `В профиле ${profileName} не задан базовый адрес Grafana в поле ${field}.`,
      null,
      { profile: profileName },
    );
  }
  return baseUrl.replace(/\/+$/, '');
}

const KNOWN_KINDS = ['basic', 'token'] as const;

function problemMessage(
  problem: GrafanaCredentialsProblem | null,
  path: string,
  profileName: string,
  credentialsKey: string | null,
): string {
  const messages: Partial<Record<GrafanaCredentialsProblem, string>> = {
    not_regular_file: `Файл учётных данных ${path} недоступен для чтения.`,
    read_failed: `Файл учётных данных ${path} недоступен для чтения.`,
    not_object: credentialsKey
      ? `Запись подключения ${credentialsKey} в файле учётных данных ${path} не является объектом JSON.`
      : `Файл учётных данных ${path} не является объектом JSON.`,
    invalid_schema:
      `Файл учётных данных ${path} не соответствует схеме версии 2 ` +
      '(в корне допустимы только schemaVersion: 2 и connections).',
    unsupported_schema_version:
      `Файл учётных данных ${path} содержит неподдерживаемую версию schemaVersion. ` + 'Допустимы 1 или 2.',
    v2_requires_v2_profile: `Файл учётных данных ${path} использует схему версии 2 и требует профиль версии 2.`,
    missing_entry:
      `В файле учётных данных ${path} отсутствует запись Grafana` +
      (credentialsKey ? ` для подключения ${credentialsKey}` : '') +
      '.',
    missing_kind:
      `Файл учётных данных ${path} называет неизвестный способ доступа. ` +
      `Известные способы ${KNOWN_KINDS.join(', ')}.`,
    unknown_kind:
      `Файл учётных данных ${path} называет неизвестный способ доступа. ` +
      `Известные способы ${KNOWN_KINDS.join(', ')}.`,
    invalid_fields: `Проверьте поля записи Grafana и ssh.passphrase в файле ${path}.`,
    missing_login: `В файле учётных данных ${path} для способа basic отсутствует: login`,
    missing_password: `В файле учётных данных ${path} для способа basic отсутствует: password`,
    missing_login_and_password: `В файле учётных данных ${path} для способа basic отсутствует: login, password`,
    missing_token: `В файле учётных данных ${path} для способа token отсутствует значение token.`,
  };
  return (
    (problem ? messages[problem] : undefined) ??
    `Файл учётных данных профиля ${profileName} в ${path} должен содержать корректный JSON.`
  );
}

function inspectionError(
  info: GrafanaCredentialsInfo,
  path: string,
  profileName: string,
  credentialsKey: string | null,
): ToolError {
  const echo = { profile: profileName };
  if (info.problem === 'file_missing') {
    const hint =
      credentialsKey === null
        ? 'Нужен документ JSON с полем kind ("basic" — login и password, "token" — token).'
        : `Нужен JSON v2 с schemaVersion: 2 и записью connections.${credentialsKey} ("basic" или "token").`;
    return new ToolError(
      'credentials_missing',
      `Файл учётных данных профиля ${profileName} не найден: ${path}. ${hint}`,
      null,
      echo,
    );
  }
  return new ToolError(
    'credentials_incomplete',
    problemMessage(info.problem, path, profileName, credentialsKey),
    null,
    echo,
  );
}

export function readCredentials(
  path: string,
  profileBaseUrl: string | null,
  profileName: string,
  credentialsKey: string | null = null,
  profileSchemaVersion: 1 | 2 = credentialsKey === null ? 1 : 2,
): Credentials {
  const inspection = inspectGrafanaCredentials(path, credentialsKey, profileSchemaVersion);
  if (!inspection.ok) throw inspectionError(inspection.info, path, profileName, credentialsKey);
  const baseUrl = resolveBaseUrl(profileBaseUrl, profileName, credentialsKey);
  return { ...inspection.auth, baseUrl };
}
