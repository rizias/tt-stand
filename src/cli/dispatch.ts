import type { ParsedValues } from './args.ts';
import { parseDatasourceUid, parseLimit, required, requiredPositional } from './args.ts';
import { buildSearchQuery, type LogsContext, runFieldValues, runHttpLogs, runLogsQuery } from '../commands/logs.ts';

import { LOGS_DATASOURCE_TYPES, resolveDatasource } from '../datasource.ts';
import { ArgumentError, ToolError } from '../errors.ts';
import { GrafanaClient } from '../grafana.ts';
import type { K8sCommand } from '../k8s/errors.ts';
import { requireGrafana, type Profile } from '../profile.ts';
import { type GrafanaTransport, profileTransport, withGrafana } from '../grafanaTransport.ts';
import { resolveActiveProfile } from '../profiles.ts';
import type { ToolResponse } from '../response.ts';
import { resolveQuery } from '../queryFile.ts';

export async function buildLogsContext(
  values: ParsedValues,
  shared?: GrafanaTransport,
  resolvedProfile?: Profile,
): Promise<LogsContext> {
  const flagUid = parseDatasourceUid(values['datasource-uid']);
  const profile = resolvedProfile ?? resolveActiveProfile(values.config, values.profile ?? null);
  const grafana = requireGrafana(profile);
  const transport = shared ?? profileTransport(profile);
  const client = new GrafanaClient({ transport, logsTransport: grafana.logsTransport });
  try {
    const datasource = await resolveDatasource(
      client.httpTransport,
      flagUid ?? grafana.datasourceUid,
      LOGS_DATASOURCE_TYPES,
      'grafana.datasourceUid',
      { explicitSource: flagUid !== null ? 'flag' : 'profile', ambiguity: 'strict' },
    );
    return { client, datasource, profile: profile.name, namespaceScope: profile.namespaceScope };
  } catch (cause) {
    if (!shared) await transport.close();
    if (cause instanceof ToolError) {
      throw cause.withEcho({ profile: profile.name, namespaceScope: profile.namespaceScope, ...cause.echo });
    }
    throw cause;
  }
}

export async function dispatchK8s(
  action: string | undefined,
  positionals: string[],
  values: ParsedValues,
  loadProfile = (): Profile => resolveActiveProfile(values.config, values.profile ?? null),
): Promise<ToolResponse> {
  const command = prepareK8s(action, positionals, values);
  const { runK8sCommand } = await import('../commands/k8s.ts');
  return runK8sCommand(loadProfile(), command);
}

function prepareK8s(action: string | undefined, positionals: string[], values: ParsedValues): K8sCommand {
  const namespace = values.namespace ?? null;

  if (action === 'get') {
    return {
      action: 'get',
      resource: requiredPositional(positionals[2], 'ресурс'),
      namespace,
      name: values.name ?? null,
    };
  }
  if (action === 'log') {
    return {
      action: 'log',
      pod: requiredPositional(positionals[2], 'под'),
      namespace,
      container: values.container ?? null,
      previous: values.previous === true,
    };
  }
  if (action === 'events' || action === 'pods') return { action, namespace };
  if (action === 'history') {
    return {
      action: 'history',
      workload: requiredPositional(positionals[2], 'рабочая нагрузка'),
      namespace,
    };
  }

  throw new ArgumentError(`Неизвестная команда k8s: ${action ?? '(не задана)'}. Справка: tt-stand --help`);
}

function requiredQuery(values: ParsedValues): { query: string; queryFile: string | null } {
  const resolved = resolveQuery(values.query, values['query-file']);
  if (resolved.query === null) {
    throw new ArgumentError('Не задан обязательный параметр --query или --query-file.');
  }
  return { query: resolved.query, queryFile: resolved.queryFile };
}

function httpQuery(resolved: { query: string | null; queryFile: string | null }, searchValues: string[]): string {
  if (resolved.query !== null && searchValues.length > 0) {
    throw new ArgumentError(
      'Для logs http задайте либо --query/--query-file, либо один или несколько --value, но не оба способа сразу.',
    );
  }
  if (resolved.query !== null) return resolved.query;
  return searchValues.length > 0 ? buildSearchQuery(searchValues) : '*';
}

interface LogsKnownEcho {
  query: string | null;
  queryFile: string | null;
  start: string | null;
  end: string | null;
  limit?: number | null;
  field: string | null;
  value: string[] | null;
  datasourceUid?: string | null;
}

type LogsOperation =
  | { action: 'query' | 'search'; options: Parameters<typeof runLogsQuery>[1] }
  | { action: 'http'; options: Parameters<typeof runHttpLogs>[1] }
  | { action: 'fields'; options: Parameters<typeof runFieldValues>[1] };

export type PreparedLogs = LogsOperation & { known: LogsKnownEcho };

function knownFromValues(values: ParsedValues): LogsKnownEcho {
  const known: LogsKnownEcho = {
    query: values.query ?? null,
    queryFile: values['query-file'] ?? null,
    start: values.start ?? null,
    end: values.end ?? null,
    field: values.field ?? null,
    value: values.value ?? null,
  };
  if (values['datasource-uid'] !== undefined) known.datasourceUid = values['datasource-uid'];
  return known;
}

function operation(
  action: string,
  values: ParsedValues,
  known: LogsKnownEcho,
  common: { start: string; end: string; limit: number | null },
): LogsOperation {
  const searchValues = values.value ?? [];
  if (action === 'query') {
    const { query, queryFile } = requiredQuery(values);
    known.query = query;
    known.queryFile = queryFile;
    return { action, options: { command: 'logs query', query, queryFile, ...common } };
  }
  if (action === 'search') {
    const query = buildSearchQuery(searchValues);
    known.query = query;
    return {
      action,
      options: { command: 'logs search', query, searchValues, ...common },
    };
  }
  if (action === 'http') {
    const resolved = resolveQuery(values.query, values['query-file']);
    known.query = resolved.query;
    known.queryFile = resolved.queryFile;
    const query = httpQuery(resolved, searchValues);
    known.query = query;
    return {
      action,
      options: {
        query,
        queryFile: resolved.queryFile,
        searchValues: searchValues.length > 0 ? searchValues : undefined,
        ...common,
      },
    };
  }
  const field = required(values.field, 'field');
  const resolved = resolveQuery(values.query, values['query-file']);
  known.query = resolved.query;
  known.queryFile = resolved.queryFile;
  return {
    action: 'fields',
    options: { field, query: resolved.query, queryFile: resolved.queryFile, ...common },
  };
}

function rethrowKnown(cause: unknown, known: LogsKnownEcho): never {
  if (cause instanceof ToolError) throw cause.withEcho({ ...known, ...cause.echo });
  throw cause;
}

export function prepareLogs(action: string | undefined, values: ParsedValues): PreparedLogs {
  const known = knownFromValues(values);
  try {
    if (action !== 'query' && action !== 'search' && action !== 'http' && action !== 'fields') {
      throw new ArgumentError(`Неизвестная команда logs: ${action ?? '(не задана)'}. Справка: tt-stand --help`);
    }
    parseDatasourceUid(values['datasource-uid']);
    const limit = parseLimit(values.limit);
    known.limit = limit;
    const common = {
      start: required(values.start, 'start'),
      end: required(values.end, 'end'),
      limit,
    };
    return { ...operation(action, values, known, common), known };
  } catch (cause) {
    return rethrowKnown(cause, known);
  }
}

export async function executeLogs(
  request: PreparedLogs,
  getContext: () => Promise<LogsContext>,
): Promise<ToolResponse> {
  try {
    const context = await getContext();
    if (request.action === 'http') return await runHttpLogs(context, request.options);
    if (request.action === 'fields') return await runFieldValues(context, request.options);
    return await runLogsQuery(context, request.options);
  } catch (cause) {
    return rethrowKnown(cause, request.known);
  }
}

export async function dispatchLogs(
  action: string | undefined,
  values: ParsedValues,
  loadProfile = (): Profile => resolveActiveProfile(values.config, values.profile ?? null),
): Promise<ToolResponse> {
  const prepared = prepareLogs(action, values);
  const profile = loadProfile();
  return withGrafana(profile, (get) => executeLogs(prepared, () => buildLogsContext(values, get(), profile)));
}
