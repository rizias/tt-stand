import type { z } from 'zod';
import type { Connection, ConnectionKind, profileRootSchema, Server, SshAccess } from './configDefs.ts';
import { fieldsOf, type FieldValue } from './configSchemas.ts';
import { isPlainObject } from './configValues.ts';
import { normalizePath } from './paths.ts';
import { parseServers, sshPaths, validateUri } from './profileServers.ts';

type Grafana = Extract<Connection, { kind: 'grafana' }>;
export type GrafanaAccess = Omit<Grafana, 'kind' | 'credentialsFile'> & {
  credentialsFile: string;
  credentialsKey: string | null;
};
export type KubernetesAccess = Omit<Extract<Connection, { kind: 'kubernetes' }>, 'kind'> & { credentialsKey?: string };
type MongoSettings = Extract<Connection | Server, { kind: 'mongodb' }>;
interface CanonicalConnection {
  kind: ConnectionKind;
  fields: Record<string, FieldValue>;
  ssh?: Record<string, FieldValue>;
}
interface ParsedConnections {
  grafana: GrafanaAccess | null;
  kubernetes: KubernetesAccess | null;
  mongodb: Record<string, MongoSettings>;
  servers: Record<string, Server>;
  serverSources: Record<string, Record<string, FieldValue>>;
  connections: Record<string, CanonicalConnection>;
}

function connectionFields(
  kind: Connection['kind'],
  description: string | null,
  values: Record<string, string | number | null>,
  raw: unknown,
  legacy: boolean,
): Record<string, FieldValue> {
  return fieldsOf(legacy ? { kind, ...values } : { kind, description, ...values }, raw);
}

function addConnection(
  result: ParsedConnections,
  name: string,
  entry: Connection,
  raw: unknown,
  path: string,
  credentialsFile: string,
  legacy = false,
): void {
  const ssh: SshAccess | undefined = entry.ssh && sshPaths(entry.ssh, path);
  const { kind, description } = entry;
  let fields: Record<string, FieldValue>;
  if (entry.kind === 'grafana') {
    const { baseUrl, datasourceUid, metricsDatasourceUid, timeoutSeconds, logsTransport } = entry;
    const values = {
      baseUrl,
      datasourceUid,
      metricsDatasourceUid,
      timeoutSeconds,
      logsTransport,
      credentialsFile: entry.credentialsFile === undefined ? credentialsFile : normalizePath(entry.credentialsFile),
    };
    result.grafana = { ...values, description, credentialsKey: legacy ? null : name, ssh };
    fields = connectionFields(kind, description, values, raw, legacy);
  } else if (entry.kind === 'kubernetes') {
    const values = {
      kubeconfig: entry.kubeconfig === null ? null : normalizePath(entry.kubeconfig),
      context: entry.context,
    };
    result.kubernetes = { ...values, description, ...(legacy ? {} : { credentialsKey: name, ssh }) };
    fields = connectionFields(kind, description, values, raw, legacy);
  } else {
    const { uri, defaultDatabase, timeoutSeconds } = entry;
    if (uri !== null) validateUri(uri, `connections.${name}.uri`, path, !ssh);
    result.mongodb[name] = { ...entry, ssh };
    fields = connectionFields(kind, description, { uri, defaultDatabase, timeoutSeconds }, raw, false);
  }
  result.connections[name] = {
    kind,
    fields,
    ...(ssh ? { ssh: fieldsOf(ssh, isPlainObject(raw) ? raw.ssh : undefined) } : {}),
  };
}

export function parseConnections(
  data: z.infer<typeof profileRootSchema>,
  raw: Record<string, unknown>,
  path: string,
  credentialsFile: string,
): ParsedConnections {
  const result: ParsedConnections = {
    grafana: null,
    kubernetes: null,
    mongodb: {},
    servers: {},
    serverSources: {},
    connections: {},
  };
  if (data.schemaVersion === 2) {
    const records = raw.connections;
    for (const [name, entry] of Object.entries(data.connections)) {
      addConnection(result, name, entry, isPlainObject(records) ? records[name] : undefined, path, credentialsFile);
    }
    return result;
  }
  const { servers, sources } = parseServers(data.servers, path);
  result.servers = servers;
  result.serverSources = sources;
  for (const [name, server] of Object.entries(servers)) {
    if (server.kind === 'mongodb') result.mongodb[name] = server;
    result.connections[name] = { kind: server.kind, fields: sources[name]! };
  }
  if (data.grafana)
    addConnection(
      result,
      'grafana',
      { ...data.grafana, kind: 'grafana', description: null, ssh: undefined },
      raw.grafana,
      path,
      credentialsFile,
      true,
    );
  if (data.kubernetes)
    addConnection(
      result,
      'kubernetes',
      { ...data.kubernetes, kind: 'kubernetes', description: null, ssh: undefined },
      raw.kubernetes,
      path,
      credentialsFile,
      true,
    );
  return result;
}
