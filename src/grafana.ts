import type { Credentials } from './credentials.ts';
import type { Datasource } from './datasource.ts';
import { ArgumentError, ToolError } from './errors.ts';
import {
  GrafanaTransport,
  isPluginProxyRouteDenied,
  type RequestBody,
  type HttpResponse,
  type RequestObserver,
} from './grafanaTransport.ts';
import { decodeDsQueryResponse } from './logsDsQueryFrame.ts';
import { parseLogsTimestampMs } from './logsTime.ts';
import type { LogsTransportMode } from './profile.ts';

export type { Datasource } from './datasource.ts';

export type EffectiveLogsTransport = 'proxy' | 'resource' | 'export' | 'ds-query';

export interface TransportEchoMeta {
  request: string;
  logsTransport: EffectiveLogsTransport;
  logsTransportDeclared: LogsTransportMode;
  logsTransportNote: string | null;
  effectiveStartMs?: number | null;
  effectiveEndMs?: number | null;
}

const STREAM_MIME_TYPES = new Set(['application/stream+json', 'application/x-ndjson', 'application/ndjson']);
const ROOT_HANDLER_TEXT = 'Hello from VM data source!';

function isPlainObject(item: unknown): item is Record<string, unknown> {
  return item !== null && typeof item === 'object' && !Array.isArray(item);
}

function isHtmlSnippet(trimmed: string): boolean {
  return /^<(?:!doctype|html|head|body|title|meta|\?xml)\b/iu.test(trimmed);
}

function isErrorEnvelopeObject(record: Record<string, unknown>): boolean {
  if ('_time' in record || '_msg' in record || '_stream' in record || '_stream_id' in record) return false;
  if (
    record.status === 'error' &&
    (typeof record.error === 'string' || typeof record.errorType === 'string' || typeof record.message === 'string')
  ) {
    return true;
  }
  if (typeof record.error === 'string' && typeof record.status === 'string') return true;
  return typeof record.message === 'string' && Object.keys(record).length <= 3;
}

function fieldValue(item: unknown): unknown {
  if (!isPlainObject(item)) return item;
  return {
    value: String(item.value ?? ''),
    hits: Number(item.hits ?? 0),
  };
}

export function fieldValueNames(values: unknown[]): string[] {
  return values.flatMap((item) => {
    if (typeof item === 'string') return [item];
    return isPlainObject(item) ? [String(item.value)] : [];
  });
}

function mediaTypeOf(response: HttpResponse): string | null {
  const raw = response.headers.get('content-type');
  if (raw === null) return null;
  const media = raw.split(';')[0]?.trim().toLowerCase() ?? '';
  return media.length > 0 ? media : null;
}

function fieldValuesPayload(params: URLSearchParams): Record<string, string> {
  const payload: Record<string, string> = {};
  for (const key of ['field', 'query', 'start', 'end', 'limit', 'extra_filters']) {
    const value = params.get(key);
    if (value !== null) payload[key] = value;
  }
  return payload;
}

function withTransportEcho(cause: unknown, meta: TransportEchoMeta): never {
  if (cause instanceof ToolError) {
    throw cause.withEcho({
      request: meta.request,
      logsTransport: meta.logsTransport,
      logsTransportDeclared: meta.logsTransportDeclared,
      logsTransportNote: meta.logsTransportNote,
      ...(meta.effectiveStartMs !== undefined ? { effectiveStartMs: meta.effectiveStartMs } : {}),
      ...(meta.effectiveEndMs !== undefined ? { effectiveEndMs: meta.effectiveEndMs } : {}),
      ...cause.echo,
    });
  }
  throw cause;
}

function proxyDisabledError(meta: TransportEchoMeta, bodyDescription: string): ToolError {
  return new ToolError(
    'logs_transport_unavailable',
    'Маршрут посредника Grafana (/api/datasources/proxy/...) закрыт политикой плагина ' +
      '(403 plugin proxy route access denied), а в профиле задан logsTransport = "proxy" ' +
      '(connections.grafana.logsTransport в v2 / grafana.logsTransport в v1). ' +
      `Укажите "auto", "plugin" или "ds-query". Тело ответа: ${bodyDescription}`,
    null,
    { ...meta },
  );
}

function rootHandlerPluginError(meta: TransportEchoMeta): ToolError {
  return new ToolError(
    'logs_transport_unavailable',
    'Маршрут /resources/export/logs не поддерживается установленным плагином (вернул RootHandler), ' +
      'а в профиле задан logsTransport = "plugin" (connections.grafana.logsTransport в v2 / ' +
      'grafana.logsTransport в v1). Укажите "auto" или "ds-query".',
    null,
    { ...meta },
  );
}

export interface GrafanaClientOptions {
  credentials: Credentials;
  timeoutSeconds: number | null;
  observer?: RequestObserver;
  logsTransport?: LogsTransportMode;
}

export interface LogRecord {
  [field: string]: unknown;
}

export interface StreamResult {
  records: LogRecord[];
  unparsableLines: number;
  hitLimit: boolean;
  aborted: boolean;
  abortReason: string | null;
  bodyMissing: boolean;
  dsQueryCapped?: boolean;
  meta?: TransportEchoMeta;
}

export interface FieldValuesResult {
  values: unknown[];
  raw: unknown;
  meta?: TransportEchoMeta;
}

export class GrafanaClient {
  private readonly transport: GrafanaTransport;
  private readonly baseUrl: string;
  private readonly logsTransportMode: LogsTransportMode;
  private proxyBlocked = false;

  constructor(options: GrafanaClientOptions | { transport: GrafanaTransport; logsTransport: LogsTransportMode }) {
    this.transport = 'transport' in options ? options.transport : new GrafanaTransport(options);
    this.baseUrl = this.transport.baseUrl;
    this.logsTransportMode = options.logsTransport ?? 'auto';
  }

  get httpTransport(): GrafanaTransport {
    return this.transport;
  }

  private proxyEndpoint(datasource: Datasource, path: string): string {
    return `${this.baseUrl}/api/datasources/proxy/uid/${encodeURIComponent(datasource.uid)}/${path}`;
  }

  private resourceEndpoint(datasource: Datasource, path: string): string {
    return `${this.baseUrl}/api/datasources/uid/${encodeURIComponent(datasource.uid)}/resources/${path}`;
  }

  static describeRequest(path: string, params: URLSearchParams): string {
    return `POST /${path} ${params.toString()}`;
  }

  private makeMeta(
    request: string,
    logsTransport: EffectiveLogsTransport,
    logsTransportNote: string | null = null,
    bounds?: { startMs: number; endMs: number },
  ): TransportEchoMeta {
    return {
      request,
      logsTransport,
      logsTransportDeclared: this.logsTransportMode,
      logsTransportNote,
      ...(bounds ? { effectiveStartMs: bounds.startMs, effectiveEndMs: bounds.endMs } : {}),
    };
  }

  private requirePluginBounds(
    params: URLSearchParams,
    referenceNowMs: number,
    logsTransport: 'export' | 'ds-query',
    note: string | null,
  ): { startMs: number; endMs: number } {
    const startMs = parseLogsTimestampMs(params.get('start') ?? '', referenceNowMs);
    const endMs = parseLogsTimestampMs(params.get('end') ?? '', referenceNowMs);
    if (startMs === null || endMs === null) {
      const route = logsTransport === 'export' ? '/resources/export/logs' : '/api/ds/query';
      throw new ArgumentError(
        `Маршрут ${route} требует корректных границ периода (--start и --end), приводимых к миллисекундам.`,
        'bad_request',
        {
          request: null,
          logsTransport,
          logsTransportDeclared: this.logsTransportMode,
          logsTransportNote: note,
        },
      );
    }
    return { startMs, endMs };
  }

  private async sendCheckingProxy(
    url: string,
    body: RequestBody,
    meta: TransportEchoMeta,
    allowAutoFallback: boolean,
  ): Promise<{ blocked: true } | { blocked: false; sent: Awaited<ReturnType<GrafanaTransport['send']>> }> {
    let sent: Awaited<ReturnType<GrafanaTransport['send']>>;
    try {
      sent = await this.transport.send('POST', url, body);
    } catch (cause) {
      return withTransportEcho(cause, meta);
    }
    if (sent.response.ok) return { blocked: false, sent };
    let read: Awaited<ReturnType<GrafanaTransport['readBody']>>;
    try {
      read = await this.transport.readBody(sent.response, sent.signal);
    } catch (cause) {
      sent.done();
      return withTransportEcho(cause, meta);
    }
    sent.done();
    if (isPluginProxyRouteDenied(sent.response.status, read.text)) {
      if (!allowAutoFallback) throw proxyDisabledError(meta, this.transport.describeBody(read));
      this.proxyBlocked = true;
      return { blocked: true };
    }
    return withTransportEcho(this.transport.statusError(sent.response, url, read), meta);
  }

  async queryLogs(datasource: Datasource, params: URLSearchParams, userLimit: number | null): Promise<StreamResult> {
    const referenceNowMs = Date.now();
    let note: string | null = null;
    if (this.logsTransportMode === 'proxy' || (this.logsTransportMode === 'auto' && !this.proxyBlocked)) {
      const attempt = await this.tryProxyQueryLogs(datasource, params, userLimit, this.logsTransportMode === 'auto');
      if (!attempt.blocked) return attempt.result;
      note =
        'посредник /api/datasources/proxy/ закрыт политикой плагина (403); ' +
        'сработало переключение на backend-плагин ' +
        '(для исключения пробного 403 закрепите logsTransport: "plugin" в ' +
        'connections.grafana для v2 или в grafana для v1)';
    } else if (this.logsTransportMode === 'auto' && this.proxyBlocked) {
      note = 'посредник /api/datasources/proxy/ уже отвергнут в этом запуске; используется backend-плагин';
    }
    if (this.logsTransportMode === 'ds-query' || userLimit !== null) {
      return await this.dsQueryLogs(datasource, params, userLimit, referenceNowMs, note);
    }
    return await this.exportOrDsQueryLogs(datasource, params, referenceNowMs, note);
  }

  private async tryProxyQueryLogs(
    datasource: Datasource,
    params: URLSearchParams,
    userLimit: number | null,
    allowAutoFallback: boolean,
  ): Promise<{ blocked: true } | { blocked: false; result: StreamResult }> {
    const meta = this.makeMeta(GrafanaClient.describeRequest('select/logsql/query', params), 'proxy');
    const url = this.proxyEndpoint(datasource, 'select/logsql/query');
    const outcome = await this.sendCheckingProxy(url, params, meta, allowAutoFallback);
    if (outcome.blocked) return { blocked: true };
    const { sent } = outcome;
    try {
      const invalid = await this.checkStreamResponse(sent.response, sent.signal, 'proxy', meta);
      if (invalid !== null) throw invalid;
      const stream = await this.consumeNdjson(sent.response, userLimit, sent.signal);
      return { blocked: false, result: { ...stream, dsQueryCapped: false, meta } };
    } catch (cause) {
      return withTransportEcho(cause, meta);
    } finally {
      sent.done();
    }
  }

  private async exportOrDsQueryLogs(
    datasource: Datasource,
    params: URLSearchParams,
    referenceNowMs: number,
    priorNote: string | null,
  ): Promise<StreamResult> {
    const bounds = this.requirePluginBounds(params, referenceNowMs, 'export', priorNote);
    const form = new URLSearchParams();
    form.set('query', params.get('query') ?? '*');
    form.set('start', String(bounds.startMs));
    form.set('end', String(bounds.endMs));
    form.set('format', 'jsonl');
    const extraFilters = params.get('extra_filters');
    if (extraFilters !== null) form.set('extra_filters', extraFilters);

    const meta = this.makeMeta(`POST /resources/export/logs ${form.toString()}`, 'export', priorNote, bounds);
    let sent: Awaited<ReturnType<GrafanaTransport['sendOk']>>;
    try {
      sent = await this.transport.sendOk('POST', this.resourceEndpoint(datasource, 'export/logs'), form);
    } catch (cause) {
      return withTransportEcho(cause, meta);
    }

    let rootHandler = false;
    try {
      const checked = await this.checkStreamResponse(sent.response, sent.signal, 'export', meta);
      if (checked === 'rootHandler') {
        rootHandler = true;
      } else if (checked !== null) {
        throw checked;
      } else {
        const stream = await this.consumeNdjson(sent.response, null, sent.signal);
        return { ...stream, dsQueryCapped: false, meta };
      }
    } catch (cause) {
      return withTransportEcho(cause, meta);
    } finally {
      sent.done();
    }

    if (rootHandler && this.logsTransportMode === 'plugin') {
      throw rootHandlerPluginError(meta);
    }
    const fallbackNote =
      'маршрут /resources/export/logs вернул RootHandler; выполнен откат на /api/ds/query ' +
      '(ответ без --limit неполон из-за серверного потолка плагина)';
    return await this.dsQueryLogs(datasource, params, null, referenceNowMs, fallbackNote);
  }

  private async dsQueryLogs(
    datasource: Datasource,
    params: URLSearchParams,
    userLimit: number | null,
    referenceNowMs: number,
    note: string | null,
  ): Promise<StreamResult> {
    const bounds = this.requirePluginBounds(params, referenceNowMs, 'ds-query', note);
    const extraFilters = params.get('extra_filters');
    const queryItem: Record<string, unknown> = {
      refId: 'A',
      datasource: { uid: datasource.uid, type: 'victoriametrics-logs-datasource' },
      expr: params.get('query') ?? '*',
      queryType: 'instant',
      ...(userLimit !== null ? { maxLines: userLimit } : {}),
      ...(extraFilters !== null ? { extraFilters } : {}),
    };
    const body = { from: String(bounds.startMs), to: String(bounds.endMs), queries: [queryItem] };
    const echoBody = {
      ...body,
      queries: [{ ...queryItem, datasource: { uid: datasource.publicUid, type: 'victoriametrics-logs-datasource' } }],
    };
    const meta = this.makeMeta(`POST /api/ds/query ${JSON.stringify(echoBody)}`, 'ds-query', note, bounds);
    let sent: Awaited<ReturnType<GrafanaTransport['sendOk']>>;
    try {
      sent = await this.transport.sendOk('POST', `${this.baseUrl}/api/ds/query`, { json: body });
    } catch (cause) {
      return withTransportEcho(cause, meta);
    }
    try {
      const media = mediaTypeOf(sent.response);
      if (media !== null && media !== 'application/json') {
        const read = await this.transport.readBody(sent.response, sent.signal);
        throw new ToolError(
          'upstream_error',
          this.transport.safeDiagnostic(
            `Ответ /api/ds/query вернул неожиданный Content-Type (${media}): ${this.transport.describeBody(read)}`,
          ),
        );
      }
      const parsed = await this.transport.readJsonBody(sent.response, sent.signal, 'Ответ /api/ds/query');
      const records = decodeDsQueryResponse(parsed.value, this.transport.describeBody(parsed.body));
      return {
        records,
        unparsableLines: 0,
        hitLimit: userLimit !== null && records.length >= userLimit,
        aborted: false,
        abortReason: null,
        bodyMissing: false,
        dsQueryCapped: userLimit === null,
        meta,
      };
    } catch (cause) {
      return withTransportEcho(cause, meta);
    } finally {
      sent.done();
    }
  }

  private async checkStreamResponse(
    response: HttpResponse,
    signal: AbortSignal,
    kind: 'proxy' | 'export',
    meta: TransportEchoMeta,
  ): Promise<ToolError | 'rootHandler' | null> {
    const media = mediaTypeOf(response);
    if (media === null || STREAM_MIME_TYPES.has(media)) return null;
    const read = await this.transport.readBody(response, signal);
    if (
      kind === 'export' &&
      response.status === 200 &&
      media === 'text/plain' &&
      (read.text ?? '').trim() === ROOT_HANDLER_TEXT
    ) {
      return 'rootHandler';
    }
    return new ToolError(
      'upstream_error',
      this.transport.safeDiagnostic(
        `Хранилище логов вернуло неожиданный Content-Type (${media}): ${this.transport.describeBody(read)}`,
      ),
      null,
      { ...meta },
    );
  }

  async fieldValues(datasource: Datasource, params: URLSearchParams): Promise<FieldValuesResult> {
    let note: string | null = null;
    if (this.logsTransportMode === 'proxy' || (this.logsTransportMode === 'auto' && !this.proxyBlocked)) {
      const attempt = await this.tryProxyFieldValues(datasource, params, this.logsTransportMode === 'auto');
      if (!attempt.blocked) return attempt.result;
      note =
        'посредник /api/datasources/proxy/ закрыт политикой плагина (403); ' +
        'значения полей читаются через /resources/select/logsql/field_values';
    } else if (this.logsTransportMode === 'auto' && this.proxyBlocked) {
      note =
        'посредник /api/datasources/proxy/ уже отвергнут в этом запуске; ' +
        'значения полей читаются через /resources/select/logsql/field_values';
    } else if (this.logsTransportMode === 'ds-query') {
      note = 'для значений поля при режиме ds-query используется /resources/select/logsql/field_values';
    }
    return await this.resourceFieldValues(datasource, params, note);
  }

  private async tryProxyFieldValues(
    datasource: Datasource,
    params: URLSearchParams,
    allowAutoFallback: boolean,
  ): Promise<{ blocked: true } | { blocked: false; result: FieldValuesResult }> {
    const meta = this.makeMeta(GrafanaClient.describeRequest('select/logsql/field_values', params), 'proxy');
    const url = this.proxyEndpoint(datasource, 'select/logsql/field_values');
    const outcome = await this.sendCheckingProxy(url, params, meta, allowAutoFallback);
    if (outcome.blocked) return { blocked: true };
    const { sent } = outcome;
    try {
      const result = await this.readFieldValuesJson(sent.response, sent.signal, meta, false);
      return { blocked: false, result };
    } catch (cause) {
      return withTransportEcho(cause, meta);
    } finally {
      sent.done();
    }
  }

  private async resourceFieldValues(
    datasource: Datasource,
    params: URLSearchParams,
    note: string | null,
  ): Promise<FieldValuesResult> {
    const payload = fieldValuesPayload(params);
    const meta = this.makeMeta(
      `POST /resources/select/logsql/field_values ${JSON.stringify(payload)}`,
      'resource',
      note,
    );
    const url = this.resourceEndpoint(datasource, 'select/logsql/field_values');
    let sent: Awaited<ReturnType<GrafanaTransport['sendOk']>>;
    try {
      sent = await this.transport.sendOk('POST', url, { json: payload });
    } catch (cause) {
      return withTransportEcho(cause, meta);
    }
    try {
      return await this.readFieldValuesJson(sent.response, sent.signal, meta, true);
    } catch (cause) {
      return withTransportEcho(cause, meta);
    } finally {
      sent.done();
    }
  }

  private async readFieldValuesJson(
    response: HttpResponse,
    signal: AbortSignal,
    meta: TransportEchoMeta,
    isResource: boolean,
  ): Promise<FieldValuesResult> {
    const media = mediaTypeOf(response);
    if (media === 'text/plain') {
      const read = await this.transport.readBody(response, signal);
      if (isResource && response.status === 200 && (read.text ?? '').trim() === ROOT_HANDLER_TEXT) {
        throw new ToolError(
          'logs_transport_unavailable',
          'Маршрут /resources/select/logsql/field_values вернул RootHandler и не поддерживается плагином.',
          null,
          { ...meta },
        );
      }
      throw new ToolError(
        'upstream_error',
        this.transport.safeDiagnostic(
          `Ответ field_values вернул неожиданный Content-Type (${media}): ${this.transport.describeBody(read)}`,
        ),
      );
    }
    if (media === 'text/html' || media === 'application/xhtml+xml') {
      const read = await this.transport.readBody(response, signal);
      throw new ToolError(
        'upstream_error',
        this.transport.safeDiagnostic(
          `Ответ field_values вернул неожиданный Content-Type (${media}): ${this.transport.describeBody(read)}`,
        ),
      );
    }
    const parsed = await this.transport.readJsonBody(response, signal, 'Ответ field_values');
    const body = parsed.value as { values?: unknown } | null;
    if (!Array.isArray(body?.values)) {
      throw new ToolError(
        'upstream_error',
        'Ответ field_values не содержит перечня значений: ' +
          `это отказ источника, а не пустой результат. Тело ответа: ${this.transport.describeBody(parsed.body)}`,
      );
    }
    return { values: body.values.map(fieldValue), raw: body, meta };
  }

  private async consumeNdjson(
    response: HttpResponse,
    userLimit: number | null,
    signal: AbortSignal,
  ): Promise<StreamResult> {
    const records: LogRecord[] = [];
    let unparsableLines = 0;
    let nonEmptyLines = 0;
    let firstRawLine = '';
    let aborted = false;
    let abortReason: string | null = null;

    if (!response.body) {
      return {
        records,
        unparsableLines,
        hitLimit: false,
        aborted: false,
        abortReason: null,
        bodyMissing: true,
      };
    }

    const decoder = new TextDecoder('utf8');
    let buffer = '';

    const take = (line: string): void => {
      const trimmed = line.trim();
      if (trimmed.length === 0) return;
      nonEmptyLines += 1;
      if (nonEmptyLines === 1) {
        firstRawLine = trimmed;
        if (isHtmlSnippet(trimmed)) {
          throw new ToolError(
            'upstream_error',
            this.transport.safeDiagnostic(`Хранилище логов вернуло HTML/XML вместо потока NDJSON: ${trimmed}`),
          );
        }
      }
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        if (isPlainObject(parsed)) {
          records.push(parsed);
        } else {
          unparsableLines += 1;
        }
      } catch {
        unparsableLines += 1;
      }
    };

    try {
      for await (const chunk of response.body) {
        buffer += decoder.decode(chunk, { stream: true });
        let newline = buffer.indexOf('\n');
        while (newline !== -1) {
          take(buffer.slice(0, newline));
          buffer = buffer.slice(newline + 1);
          newline = buffer.indexOf('\n');
        }
      }
      buffer += decoder.decode();
      if (buffer.length > 0) take(buffer);
    } catch (cause) {
      if (signal.aborted) {
        const error = this.transport.transportError(cause, signal);
        throw new ToolError(error.errorClass, error.message, { records, unparsableLines });
      }
      if (cause instanceof ToolError) throw cause;
      aborted = true;
      abortReason = this.transport.errorDescription(cause);
    }

    if (!aborted && nonEmptyLines === 1 && records.length === 1 && isErrorEnvelopeObject(records[0]!)) {
      throw new ToolError(
        'upstream_error',
        this.transport.safeDiagnostic(`Хранилище логов вернуло объект ошибки вместо потока записей: ${firstRawLine}`),
      );
    }

    return {
      records,
      unparsableLines,
      hitLimit: userLimit !== null && records.length >= userLimit,
      aborted,
      abortReason,
      bodyMissing: false,
    };
  }
}
