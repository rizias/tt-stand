import {
  hasIngressUpstream,
  type LabelledRecord,
  labelRecords,
  NAMESPACE_FIELD,
  resolvedNamespace,
  summarizeLabelled,
} from '../environment.ts';
import { ArgumentError, ToolError } from '../errors.ts';
import { type Datasource, fieldValueNames, GrafanaClient } from '../grafana.ts';
import { parseHttpRecord } from '../http.ts';
import { ECHO_CONSTANTS, ResponseBuilder, type ToolResponse } from '../response.ts';
import { matchesScope, type NamespaceScope, scopeExtraFilter } from '../scope.ts';
import { datasourceEcho, fieldValuesWithEcho, transportEcho } from './logsEcho.ts';

export interface LogsContext {
  client: GrafanaClient;
  datasource: Datasource;
  profile: string;
  namespaceScope: NamespaceScope;
}

export function buildSearchQuery(values: string[]): string {
  if (values.length === 0) {
    throw new ArgumentError('Не передано ни одного искомого значения.');
  }
  const terms = values.map((value) => `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`);
  return terms.length === 1 ? (terms[0] as string) : `(${terms.join(' OR ')})`;
}

function applyScope(params: URLSearchParams, scope: NamespaceScope, allowMissing: boolean): void {
  const filter = scopeExtraFilter(scope, NAMESPACE_FIELD, { allowMissing });
  if (filter !== null) params.set('extra_filters', filter);
}

function applyNamespaceScope(
  labelled: LabelledRecord[],
  scope: NamespaceScope,
  namespaces: readonly string[],
): { kept: LabelledRecord[]; droppedCount: number } {
  if (scope === null) return { kept: labelled, droppedCount: 0 };
  const kept = labelled.filter((item) => {
    const namespace = resolvedNamespace(item, namespaces);
    return namespace === null || matchesScope(namespace, scope);
  });
  return { kept, droppedCount: labelled.length - kept.length };
}

interface RunOptions {
  command: string;
  query: string;
  queryFile?: string | null;
  start: string;
  end: string;
  limit: number | null;
  searchValues?: string[];
}

type QueryResult = Awaited<ReturnType<GrafanaClient['queryLogs']>>;

async function queryWithEcho(
  context: LogsContext,
  options: RunOptions,
  params: URLSearchParams,
): Promise<{ result: QueryResult; timeoutError: ToolError | null }> {
  try {
    return { result: await context.client.queryLogs(context.datasource, params, options.limit), timeoutError: null };
  } catch (cause) {
    if (!(cause instanceof ToolError)) throw cause;
    const error = cause.withEcho({
      query: options.query,
      queryFile: options.queryFile ?? null,
      start: options.start,
      end: options.end,
      limit: options.limit,
      request: GrafanaClient.describeRequest('select/logsql/query', params),
      ...datasourceEcho(context.datasource),
      profile: context.profile,
      namespaceScope: context.namespaceScope,
      ...cause.echo,
    });
    const partial = error.partialPayload as { records?: unknown[]; unparsableLines?: number } | undefined;
    if (error.errorClass === 'timeout_client' && Array.isArray(partial?.records)) {
      const partialRecords = partial.records as QueryResult['records'];
      return {
        result: {
          records: partialRecords,
          unparsableLines: partial.unparsableLines ?? 0,
          hitLimit: options.limit !== null && partialRecords.length >= options.limit,
          aborted: true,
          abortReason: error.message,
          bodyMissing: false,
          meta: cause.echo.logsTransport ? (cause.echo as unknown as QueryResult['meta']) : undefined,
        },
        timeoutError: error,
      };
    }
    throw error;
  }
}

function addResultReasons(builder: ResponseBuilder, result: QueryResult): void {
  if (result.hitLimit) builder.addReason('truncatedByLimit');
  if (result.dsQueryCapped) builder.addReason('dsQueryDefaultMaxLines');
  if (result.unparsableLines > 0) builder.addReason('unparsableLines');
  if (result.aborted) builder.addReason('streamAborted');
  if (result.bodyMissing) builder.addReason('bodyMissing');
}

async function resolveIngressNamespaces(
  context: LogsContext,
  result: QueryResult,
  builder: ResponseBuilder,
): Promise<{ namespaces: string[]; unavailableSources: string[] }> {
  const unavailableSources = result.aborted ? ['хранилище логов: поток оборван'] : [];
  if (!hasIngressUpstream(result.records)) return { namespaces: [], unavailableSources };

  try {
    const namespaceParams = new URLSearchParams({ field: NAMESPACE_FIELD, query: '*' });
    const namespaceResult = await context.client.fieldValues(context.datasource, namespaceParams);
    return { namespaces: fieldValueNames(namespaceResult.values), unavailableSources };
  } catch (cause) {
    if (cause instanceof ToolError && cause.errorClass === 'output_write_failed') throw cause;
    builder.addReason('namespaceCatalogUnavailable');
    unavailableSources.push(`каталог namespace: ${(cause as Error).message}`);
    return { namespaces: [], unavailableSources };
  }
}

export async function runLogsQuery(context: LogsContext, options: RunOptions): Promise<ToolResponse> {
  const builder = new ResponseBuilder();
  const params = new URLSearchParams({
    query: options.query,
    start: options.start,
    end: options.end,
  });
  if (options.limit !== null) params.set('limit', String(options.limit));
  applyScope(params, context.namespaceScope, true);

  const { result, timeoutError } = await queryWithEcho(context, options, params);
  addResultReasons(builder, result);

  const { namespaces, unavailableSources } = await resolveIngressNamespaces(context, result, builder);

  const { labelled } = labelRecords(result.records, namespaces);
  const { kept, droppedCount } = applyNamespaceScope(labelled, context.namespaceScope, namespaces);
  if (droppedCount > 0) builder.addReason('outOfScopeDropped');
  const summary = summarizeLabelled(kept, namespaces);
  if (summary.unknownCount > 0) builder.addReason('unknownEnvironment');

  return {
    ok: !result.aborted,
    command: options.command,
    data: kept,
    summary: {
      ...summary,
      searchValues: options.searchValues ?? null,
    },
    echo: {
      command: options.command,
      query: options.query,
      queryFile: options.queryFile ?? null,
      request: result.meta?.request ?? GrafanaClient.describeRequest('select/logsql/query', params),
      start: options.start,
      end: options.end,
      limit: options.limit,
      limitNote: options.limit === null ? ECHO_CONSTANTS.noLimit : 'лимит задан пользователем',
      ...datasourceEcho(context.datasource),
      ...transportEcho(result.meta),
      recordsReturned: kept.length,
      hitLimit: result.hitLimit,
      unparsableLines: result.unparsableLines,
      order: ECHO_CONSTANTS.order,
      unavailableSources,
      valueVariantsGenerated: ECHO_CONSTANTS.valueVariants,
      identifierPivotPerformed: ECHO_CONSTANTS.identifierPivot,
      profile: context.profile,
      namespaceScope: context.namespaceScope,
      recordsOutOfScope: droppedCount,
      field: null,
      value: options.searchValues ?? null,
    },
    incomplete: builder.incomplete,
    incompleteReasons: builder.reasonTexts,
    errorClass: timeoutError ? timeoutError.errorClass : result.aborted ? 'stream_aborted' : null,
    error: result.aborted ? `Получение данных прервано: ${result.abortReason}` : null,
  };
}

export async function runHttpLogs(context: LogsContext, options: Omit<RunOptions, 'command'>): Promise<ToolResponse> {
  const response = await runLogsQuery(context, { ...options, command: 'logs http' });
  const rows = response.data as Array<Record<string, unknown>>;
  let unparsed = 0;
  response.data = rows.map((row) => {
    const record = row.record as Record<string, unknown>;
    const http = parseHttpRecord(record);
    if (http === null) unparsed += 1;
    return { ...row, http };
  });
  response.summary = {
    ...(response.summary as Record<string, unknown>),
    httpParsed: rows.length - unparsed,
    httpUnparsed: unparsed,
  };
  return response;
}

export async function runFieldValues(
  context: LogsContext,
  options: {
    field: string;
    query: string | null;
    queryFile?: string | null;
    start: string;
    end: string;
    limit: number | null;
  },
): Promise<ToolResponse> {
  const builder = new ResponseBuilder();
  const params = new URLSearchParams({
    field: options.field,
    query: options.query ?? '*',
    start: options.start,
    end: options.end,
  });
  if (options.limit !== null) params.set('limit', String(options.limit));
  applyScope(params, context.namespaceScope, false);

  const result = await fieldValuesWithEcho(context, params, {
    field: options.field,
    query: options.query ?? '*',
    queryFile: options.queryFile ?? null,
    start: options.start,
    end: options.end,
    limit: options.limit,
  });
  const hitLimit = options.limit !== null && result.values.length >= options.limit;
  if (hitLimit) builder.addReason('fieldValuesTruncated');

  return {
    ok: true,
    command: 'logs fields',
    data: result.values,
    summary: { valueCount: result.values.length },
    echo: {
      command: 'logs fields',
      query: options.query ?? '*',
      queryFile: options.queryFile ?? null,
      request: result.meta?.request ?? GrafanaClient.describeRequest('select/logsql/field_values', params),
      start: options.start,
      end: options.end,
      limit: options.limit,
      limitNote: options.limit === null ? ECHO_CONSTANTS.noLimit : 'лимит задан пользователем',
      ...datasourceEcho(context.datasource),
      ...transportEcho(result.meta),
      recordsReturned: result.values.length,
      hitLimit,
      unparsableLines: 0,
      order: 'значения поля — в порядке хранилища',
      unavailableSources: [],
      valueVariantsGenerated: ECHO_CONSTANTS.valueVariants,
      identifierPivotPerformed: ECHO_CONSTANTS.identifierPivot,
      profile: context.profile,
      namespaceScope: context.namespaceScope,
      recordsOutOfScope: 0,
      field: options.field,
      value: null,
    },
    incomplete: builder.incomplete,
    incompleteReasons: builder.reasonTexts,
    errorClass: null,
    error: null,
  };
}
