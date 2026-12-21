import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import {
  collectProfileWarnings,
  profileRootSchema,
  type ConfigWarning,
  type ConnectionKind,
  type LogsTransportMode,
  type SshAccess,
} from './configDefs.ts';
import { type FieldValue } from './configSchemas.ts';
import { isPlainObject } from './configValues.ts';
import { ToolError } from './errors.ts';
import { normalizePath } from './paths.ts';
import { parseConnections, type GrafanaAccess, type KubernetesAccess } from './profileConnections.ts';
import { profileIssue } from './profileServers.ts';
import { type NamespaceScope, parseScope } from './scope.ts';
export type { ConfigWarning, ConnectionKind, LogsTransportMode, GrafanaAccess, KubernetesAccess };

export interface MongoAccess {
  profileName: string;
  serverName: string;
  database: string;
  uri: string;
  credentialsFile: string;
  sshServerName?: string;
  timeoutSeconds: number;
  ssh?: SshAccess;
}

export interface Profile extends ReturnType<typeof parseConnections> {
  schemaVersion: 1 | 2;
  name: string;
  path: string;
  fieldSources: Record<string, FieldValue>;
  credentialsFile: string;
  namespaceScope: NamespaceScope;
  repositoryRoots: string[];
  journalDirectory: string;
  warnings: ConfigWarning[];
}

export interface ParseProfileOptions {
  documentMissing?: boolean;
  isLegacy?: boolean;
}

export function defaultJournalDirectory(profilePath: string): string {
  return join(dirname(profilePath), 'journal');
}

function ownSource(raw: unknown, key: string): 'file' | 'default' {
  return isPlainObject(raw) && Object.hasOwn(raw, key) && raw[key] !== undefined ? 'file' : 'default';
}

export function parseProfile(
  raw: Record<string, unknown>,
  name: string,
  path: string,
  credentialsFile: string,
  options: ParseProfileOptions = {},
): Profile {
  const location = `профиле ${name} (${path})`;
  const rootDefaults = options.isLegacy && raw.schemaVersion !== 2;
  const parsed = profileRootSchema.safeParse(rootDefaults ? { grafana: {}, kubernetes: {}, ...raw } : raw);
  if (!parsed.success) profileIssue(parsed.error.issues[0]!, location);
  const data = parsed.data;
  const schemaVersion = data.schemaVersion ?? 1;
  const grafanaFile = rootDefaults ? join(homedir(), '.tt-stand', '.grafana-ro') : credentialsFile;
  const access = parseConnections(data, raw, path, grafanaFile);
  const namespaceScope =
    data.namespaceScope === undefined ? null : parseScope(data.namespaceScope, 'namespaceScope', location);
  const repositoryRoots = data.repositoryRoots.map(normalizePath);
  const journalDirectory = normalizePath(data.journal?.directory ?? defaultJournalDirectory(path));
  const fieldSources: Record<string, FieldValue> = {
    namespaceScope: { value: namespaceScope, source: ownSource(raw, 'namespaceScope') },
    repositoryRoots: { value: repositoryRoots, source: ownSource(raw, 'repositoryRoots') },
    'journal.directory': { value: journalDirectory, source: ownSource(raw.journal, 'directory') },
  };
  for (const { kind, fields } of Object.values(access.connections)) {
    if (kind !== 'grafana' && kind !== 'kubernetes') continue;
    for (const [key, value] of Object.entries(fields)) {
      if (key !== 'kind') fieldSources[`${kind}.${key}`] = value;
    }
  }
  return {
    ...access,
    schemaVersion,
    name,
    path,
    credentialsFile,
    namespaceScope,
    repositoryRoots,
    journalDirectory,
    fieldSources,
    warnings: collectProfileWarnings(raw, options.documentMissing === true, options.isLegacy === true, schemaVersion),
  };
}

function selectMongo(profile: Profile, name: string | null) {
  const candidates = Object.entries(profile.mongodb).filter(([serverName]) => name === null || name === serverName);
  if (candidates.length === 0) {
    const container = profile.schemaVersion === 2 ? 'connections' : 'servers';
    throw new ToolError(
      'profile_incomplete',
      `В профиле ${profile.name} (${profile.path}) отсутствует требуемый сервер вида mongodb. ` +
        `Укажите сервер этого вида через --server или добавьте его в ${container}.`,
      null,
      { profile: profile.name },
    );
  }
  if (candidates.length > 1) {
    throw new ToolError(
      'profile_ambiguous',
      `В профиле ${profile.name} несколько серверов вида mongodb. Укажите --server. ` +
        `Доступные имена ${candidates.map(([serverName]) => serverName).join(', ')}.`,
      null,
      { profile: profile.name },
    );
  }
  const [serverName, server] = candidates[0]!;
  return { name: serverName, server };
}

function sectionLabel(profile: Profile, kind: ConnectionKind): string {
  return profile.schemaVersion === 2 ? `connections.<имя> (kind: ${kind})` : kind;
}

export function requireGrafana(profile: Profile): GrafanaAccess {
  if (profile.grafana === null) {
    throw new ToolError(
      'profile_incomplete',
      `В профиле ${profile.name} нет доступа к Grafana. Раздел ${sectionLabel(profile, 'grafana')} отсутствует ` +
        `в ${profile.path}. Допишите раздел или выберите другой профиль.`,
      null,
      { profile: profile.name },
    );
  }
  return profile.grafana;
}

export function requireKubernetes(profile: Profile): KubernetesAccess {
  if (profile.kubernetes === null) {
    throw new ToolError(
      'profile_incomplete',
      `В профиле ${profile.name} нет доступа к кластеру. Раздел ${sectionLabel(profile, 'kubernetes')} отсутствует ` +
        `в ${profile.path}. Допишите раздел или выберите другой профиль.`,
      null,
      { profile: profile.name },
    );
  }
  return profile.kubernetes;
}

function requiredString(value: string | null, serverName: string, field: string, profile: Profile): string {
  if (value !== null && value.length > 0) return value;
  const flag = field === 'defaultDatabase' ? ' либо --database' : '';
  const container = profile.schemaVersion === 2 ? 'connections' : 'servers';
  throw new ToolError(
    'profile_incomplete',
    `Заполните ${container}.${serverName}.${field} в профиле ${profile.name} (${profile.path})${flag}.`,
    null,
    { profile: profile.name },
  );
}

function legacySsh(profile: Profile, name: string, reference: string | null) {
  const sshServerName = requiredString(reference, name, 'sshServer', profile);
  const ssh = profile.servers[sshServerName];
  if (ssh?.kind !== 'ssh') throw new ToolError('config_invalid', 'Укажите сервер SSH из этого профиля.');
  return {
    sshServerName,
    ssh: {
      host: requiredString(ssh.host, sshServerName, 'host', profile),
      port: ssh.port,
      username: requiredString(ssh.username, sshServerName, 'username', profile),
      privateKeyPath: requiredString(ssh.privateKeyPath, sshServerName, 'privateKeyPath', profile),
      knownHostsPath: requiredString(ssh.knownHostsPath, sshServerName, 'knownHostsPath', profile),
      timeoutSeconds: ssh.timeoutSeconds,
    },
  };
}

export function requireMongo(
  profile: Profile,
  serverName: string | null = null,
  database: string | null = null,
  fallbackDatabase: string | null = null,
): MongoAccess {
  const { name, server } = selectMongo(profile, serverName);
  return {
    ...('sshServer' in server ? legacySsh(profile, name, server.sshServer) : { ssh: server.ssh }),
    profileName: profile.name,
    serverName: name,
    database: requiredString(database ?? server.defaultDatabase ?? fallbackDatabase, name, 'defaultDatabase', profile),
    uri: requiredString(server.uri, name, 'uri', profile),
    credentialsFile: profile.credentialsFile,
    timeoutSeconds: server.timeoutSeconds,
  };
}

export function defaultCredentialsFilePath(profileDirectory: string): string {
  return join(profileDirectory, 'credentials.json');
}

function toDisplayPath(path: string): string {
  const home = homedir();
  const rel = relative(home, path);
  if (rel === '') return '~';
  if (!rel.startsWith('..') && !isAbsolute(rel)) {
    return `~/${rel.replaceAll('\\', '/')}`;
  }
  return path;
}

export function buildProfileTemplate(profileDirectory: string): string {
  const template = {
    schemaVersion: 2,
    connections: {
      grafana: {
        kind: 'grafana',
        description: '',
        logsTransport: 'auto',
      },
      kubernetes: {
        kind: 'kubernetes',
        description: '',
        kubeconfig: '~/.kube/config',
      },
    },
    repositoryRoots: [],
    journal: { directory: toDisplayPath(join(profileDirectory, 'journal')) },
  };
  return `${JSON.stringify(template, null, 2)}\n`;
}
