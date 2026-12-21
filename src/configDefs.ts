import { z } from 'zod';

const LOGS_TRANSPORT_MODES = ['auto', 'proxy', 'plugin', 'ds-query'] as const;
export type LogsTransportMode = (typeof LOGS_TRANSPORT_MODES)[number];
const MAX_TIMEOUT_SECONDS = 2_147_483_647 / 1000;
export const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const reserved = new Set(['kind', 'login', 'password', 'token']);
const text = z.string('должно быть строкой');
const optionalText = text.optional().transform((value) => value ?? null);
const datasourceUid = text
  .refine((value) => !['', '.', '..'].includes(value), 'должно быть непустым идентификатором')
  .refine((value) => !/\p{Surrogate}/u.test(value), 'содержит некорректный суррогат Unicode')
  .optional()
  .transform((value) => value ?? null);
const timeout = z
  .number('должно быть числом')
  .gt(0, 'должно быть больше нуля')
  .lte(MAX_TIMEOUT_SECONDS, `должно быть не больше ${MAX_TIMEOUT_SECONDS} секунды`);

export const rootConfigSchema = z.looseObject({ defaultProfile: text.optional() });
const grafanaSectionSchema = z.looseObject(
  {
    baseUrl: optionalText,
    credentialsFile: text.optional(),
    timeoutSeconds: timeout.optional().transform((value) => value ?? null),
    datasourceUid,
    metricsDatasourceUid: datasourceUid,
    logsTransport: z
      .enum(LOGS_TRANSPORT_MODES, `должно быть одним из ${LOGS_TRANSPORT_MODES.join(', ')}`)
      .default('auto'),
  },
  'должно быть объектом',
);
const kubernetesSectionSchema = z.looseObject(
  { kubeconfig: optionalText, context: optionalText },
  'должно быть объектом',
);
const journalSectionSchema = z.looseObject({ directory: text.optional() }, 'должно быть объектом');

const portError = 'должно быть целым числом от 1 до 65535';
const pathText = text.regex(/^[^\u0000\r\n]*$/u, 'должно содержать путь');
const requiredText = text.regex(/\S/u, 'не должно быть пустым');
const sshSchema = z.strictObject(
  {
    host: requiredText,
    username: requiredText,
    privateKeyPath: pathText.regex(/\S/u, 'не должно быть пустым'),
    port: z.int(portError).min(1, portError).max(65535, portError).default(22),
    knownHostsPath: pathText.regex(/\S/u, 'не должно быть пустым').default('~/.ssh/known_hosts'),
    timeoutSeconds: timeout.default(30),
  },
  'должно быть объектом',
);
export type SshAccess = z.infer<typeof sshSchema>;
const mongoFields = {
  kind: z.literal('mongodb'),
  uri: optionalText,
  defaultDatabase: optionalText,
  timeoutSeconds: timeout.default(30),
};
const ssh = sshSchema.optional();
const connectionMeta = { description: optionalText, ssh };
const connectionSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('grafana'), ...grafanaSectionSchema.shape, ...connectionMeta }),
  z.strictObject({ kind: z.literal('kubernetes'), ...kubernetesSectionSchema.shape, ...connectionMeta }),
  z.strictObject({ ...mongoFields, ...connectionMeta }),
]);
const serverSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('ssh'),
    ...sshSchema.shape,
    host: optionalText,
    username: optionalText,
    privateKeyPath: pathText.optional().transform((value) => value ?? null),
    knownHostsPath: pathText.default('~/.ssh/known_hosts'),
  }),
  z.strictObject({ ...mongoFields, sshServer: optionalText }),
]);
export type Server = z.infer<typeof serverSchema>;
export type Connection = z.infer<typeof connectionSchema>;
export type ConnectionKind = Connection['kind'] | Server['kind'];

export const CONNECTION_NAME_PATTERN = /^[\p{L}\p{N}_.-]+$/u;

function dictionary<T extends z.ZodType>(entry: T, label: string) {
  const key = text.regex(CONNECTION_NAME_PATTERN).refine((name) => !['.', '..'].includes(name));
  return z
    .unknown()
    .superRefine((value, ctx) => {
      for (const name of Object.keys(value ?? {})) {
        if (FORBIDDEN_OBJECT_KEYS.has(name))
          ctx.addIssue({ code: 'custom', message: `содержит запрещённое имя ${label}` });
        if (reserved.has(name))
          ctx.addIssue({ code: 'custom', message: `содержит зарезервированное имя ${label} ${name}` });
      }
    })
    .pipe(z.record(key, entry, 'должно быть словарём'));
}
export const serversSchema = dictionary(serverSchema, 'сервера').default({});
const connections = dictionary(connectionSchema, 'подключения').superRefine((records, ctx) => {
  for (const kind of ['grafana', 'kubernetes']) {
    if (Object.values(records).filter((item) => item.kind === kind).length > 1) {
      ctx.addIssue({ code: 'custom', message: `допускает не более одного подключения вида ${kind}` });
    }
  }
});
const shared = {
  namespaceScope: z.unknown().optional(),
  repositoryRoots: z.array(text, 'должно быть списком строк').default([]),
  journal: journalSectionSchema.optional(),
};
const legacy = z.looseObject({
  ...shared,
  schemaVersion: z.literal(1).optional(),
  connections: z.never('требует явного schemaVersion: 2 без разделов grafana, kubernetes и servers').optional(),
  grafana: grafanaSectionSchema.optional(),
  kubernetes: kubernetesSectionSchema.optional(),
  servers: z.unknown().optional(),
});
const incompatible = z.never('нельзя смешивать с connections в версии 2').optional();
const rootDescriptionV2 = z
  .never('недопустимо в корне версии 2. Задайте description внутри подключений в connections')
  .optional();
export const profileRootSchema = z.discriminatedUnion('schemaVersion', [
  legacy,
  z.looseObject({
    ...shared,
    schemaVersion: z.literal(2),
    connections,
    description: rootDescriptionV2,
    grafana: incompatible,
    kubernetes: incompatible,
    servers: incompatible,
  }),
]);

const optionalSecret = text.optional().transform((value) => (value === '' ? undefined : value));
export const sshSecrets = z.strictObject({ passphrase: text.optional() });
const sshSecretsV2 = z.strictObject({ passphrase: optionalSecret });
const mongoSecrets = z.strictObject({ username: text.optional(), password: text.optional() });
export const serverCredentialsSchemas = { ssh: sshSecrets, mongodb: mongoSecrets };
export const legacyConnectionCredentialsSchemas = {
  kubernetes: z.strictObject({ ssh: sshSecrets.optional() }),
  mongodb: mongoSecrets.extend({ ssh: sshSecrets.optional() }),
};
export const connectionCredentialsSchemas = {
  kubernetes: z.strictObject({ ssh: sshSecretsV2.optional() }),
  mongodb: z.strictObject({ username: optionalSecret, password: optionalSecret, ssh: sshSecretsV2.optional() }),
};
export const credentialsV2RootSchema = z.strictObject({
  schemaVersion: z.literal(2),
  connections: z.unknown(),
});
export const secretText = text.min(1);
const basic = { kind: z.literal('basic'), login: secretText, password: secretText };
const token = { kind: z.literal('token'), token: secretText };
export const grafanaCredentialsSchema = z.discriminatedUnion('kind', [z.object(basic), z.object(token)]);
export const legacyNamedGrafanaSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...basic, ssh: sshSecrets.optional() }),
  z.strictObject({ ...token, ssh: sshSecrets.optional() }),
]);
export const namedGrafanaSchema = z.discriminatedUnion('kind', [
  z.strictObject({ ...basic, ssh: sshSecretsV2.optional() }),
  z.strictObject({ ...token, ssh: sshSecretsV2.optional() }),
]);

export type ConfigWarningCode =
  'unknown_field' | 'ignored_field' | 'profile_document_missing' | 'legacy_credentials_format' | 'credentials_invalid';
export type ConfigWarningLocation = 'root' | 'profile' | 'grafana' | 'kubernetes' | 'journal' | 'credentials';

export interface ConfigWarning {
  code: ConfigWarningCode;
  location: ConfigWarningLocation;
  field: string | null;
  suggestion: string | null;
}

const LOCATION_ORDER: Record<ConfigWarningLocation, number> = {
  root: 0,
  profile: 1,
  grafana: 2,
  kubernetes: 3,
  journal: 4,
  credentials: 5,
};

const ROOT_ALLOWED_KEYS = new Set(['defaultProfile', 'profile', 'bindings', 'extra']);
const PROFILE_ALLOWED_KEYS_V1 = new Set([...Object.keys(legacy.shape), 'description']);
const PROFILE_ALLOWED_KEYS_V2 = new Set(['schemaVersion', 'connections', ...Object.keys(shared)]);
const LEGACY_ROOT_ALLOWED_KEYS = new Set([...ROOT_ALLOWED_KEYS, ...PROFILE_ALLOWED_KEYS_V1]);
const GRAFANA_ALLOWED_KEYS = new Set(Object.keys(grafanaSectionSchema.shape));
const KUBERNETES_ALLOWED_KEYS = new Set(Object.keys(kubernetesSectionSchema.shape));
const JOURNAL_ALLOWED_KEYS = new Set(Object.keys(journalSectionSchema.shape));

const TYPO_SUGGESTIONS: Readonly<Record<ConfigWarningLocation, Readonly<Record<string, string>>>> = {
  root: {
    default_profile: 'defaultProfile',
    defaultprofile: 'defaultProfile',
    profiles: 'defaultProfile',
    mongodb: 'servers',
    ssh: 'servers',
  },
  profile: {
    connection: 'connections',
    mongodb: 'connections',
    ssh: 'connections',
    server: 'connections',
    k8s: 'kubernetes',
    kube: 'kubernetes',
    namespace_scope: 'namespaceScope',
    namespaces: 'namespaceScope',
    repoRoots: 'repositoryRoots',
    repository_roots: 'repositoryRoots',
    repositories: 'repositoryRoots',
    journals: 'journal',
    journalDirectory: 'journal.directory',
    credentials: 'credentials.json',
    credentialsFile: 'grafana.credentialsFile',
    baseUrl: 'grafana.baseUrl',
    datasourceUid: 'grafana.datasourceUid',
    metricsDatasourceUid: 'grafana.metricsDatasourceUid',
    logsTransport: 'grafana.logsTransport',
  },
  grafana: {
    url: 'grafana.baseUrl',
    baseURL: 'grafana.baseUrl',
    base_url: 'grafana.baseUrl',
    endpoint: 'grafana.baseUrl',
    credentials: 'grafana.credentialsFile',
    credentials_file: 'grafana.credentialsFile',
    timeout: 'grafana.timeoutSeconds',
    timeout_seconds: 'grafana.timeoutSeconds',
    datasourceUID: 'grafana.datasourceUid',
    datasource_uid: 'grafana.datasourceUid',
    datasource: 'grafana.datasourceUid',
    metricsDatasourceUID: 'grafana.metricsDatasourceUid',
    metrics_datasource_uid: 'grafana.metricsDatasourceUid',
    logs_transport: 'grafana.logsTransport',
    transport: 'grafana.logsTransport',
  },
  kubernetes: {
    kubeConfig: 'kubernetes.kubeconfig',
    kube_config: 'kubernetes.kubeconfig',
    config: 'kubernetes.kubeconfig',
    kubeContext: 'kubernetes.context',
    currentContext: 'kubernetes.context',
  },
  journal: {
    dir: 'journal.directory',
    path: 'journal.directory',
    folder: 'journal.directory',
  },
  credentials: {},
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function collectUnknownKeyWarnings(
  raw: Record<string, unknown>,
  location: ConfigWarningLocation,
  allowedKeys: ReadonlySet<string>,
  overrides?: Readonly<Record<string, string>>,
): ConfigWarning[] {
  const hints = TYPO_SUGGESTIONS[location];
  const warnings: ConfigWarning[] = [];
  for (const key of Object.keys(raw)) {
    if (allowedKeys.has(key)) continue;
    const suggestion =
      overrides && Object.hasOwn(overrides, key) ? overrides[key] : Object.hasOwn(hints, key) ? hints[key] : undefined;
    if (!FORBIDDEN_OBJECT_KEYS.has(key) && suggestion !== undefined) {
      warnings.push({
        code: 'unknown_field',
        location,
        field: key,
        suggestion,
      });
    } else {
      warnings.push({
        code: 'unknown_field',
        location,
        field: null,
        suggestion: null,
      });
    }
  }
  return warnings;
}

function sortWarnings(warnings: ConfigWarning[]): ConfigWarning[] {
  return [...warnings].sort((left, right) => {
    const byLocation = LOCATION_ORDER[left.location] - LOCATION_ORDER[right.location];
    if (byLocation !== 0) return byLocation;
    const byCode = left.code.localeCompare(right.code);
    if (byCode !== 0) return byCode;
    if (left.field === right.field) return 0;
    if (left.field === null) return 1;
    if (right.field === null) return -1;
    return left.field.localeCompare(right.field);
  });
}

export function collectRootWarnings(raw: Record<string, unknown>, isLegacy: boolean): ConfigWarning[] {
  if (isLegacy) return [];
  return sortWarnings(collectUnknownKeyWarnings(raw, 'root', ROOT_ALLOWED_KEYS));
}

export function collectProfileWarnings(
  raw: Record<string, unknown>,
  documentMissing: boolean,
  isLegacy: boolean,
  schemaVersion: 1 | 2 = 1,
): ConfigWarning[] {
  const warnings: ConfigWarning[] = [];
  if (documentMissing) {
    warnings.push({ code: 'profile_document_missing', location: 'profile', field: null, suggestion: null });
  }
  const topAllowed = isLegacy
    ? LEGACY_ROOT_ALLOWED_KEYS
    : schemaVersion === 2
      ? PROFILE_ALLOWED_KEYS_V2
      : PROFILE_ALLOWED_KEYS_V1;
  const profileOverrides = schemaVersion === 1 ? { mongodb: 'servers', ssh: 'servers', server: 'servers' } : undefined;
  warnings.push(...collectUnknownKeyWarnings(raw, 'profile', topAllowed, profileOverrides));
  if (isPlainRecord(raw.grafana)) {
    warnings.push(...collectUnknownKeyWarnings(raw.grafana, 'grafana', GRAFANA_ALLOWED_KEYS));
  }
  if (isPlainRecord(raw.kubernetes)) {
    warnings.push(...collectUnknownKeyWarnings(raw.kubernetes, 'kubernetes', KUBERNETES_ALLOWED_KEYS));
  }
  if (isPlainRecord(raw.journal)) {
    warnings.push(...collectUnknownKeyWarnings(raw.journal, 'journal', JOURNAL_ALLOWED_KEYS));
  }
  return sortWarnings(warnings);
}
