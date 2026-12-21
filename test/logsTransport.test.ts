import assert from 'node:assert/strict';
import { test } from 'vitest';
import { dispatchLogs } from '../src/cli/dispatch.ts';
import { dispatchMetrics } from '../src/cli/dispatchMetrics.ts';
import { runFieldValues, runLogsQuery } from '../src/commands/logs.ts';
import { LOGS_DATASOURCE_TYPES, METRICS_DATASOURCE_TYPES, resolveDatasource } from '../src/datasource.ts';
import { ArgumentError, ToolError } from '../src/errors.ts';
import { GrafanaClient, type GrafanaClientOptions } from '../src/grafana.ts';
import { decodeDsQueryResponse } from '../src/logsDsQueryFrame.ts';
import { formatRfc3339Nano, isGoZeroTime, parseLogsTimestampMs } from '../src/logsTime.ts';
import { GrafanaTransport } from '../src/grafanaTransport.ts';
import { callWithEcho } from '../src/commands/metricsEcho.ts';
import { renderHuman, type ToolResponse } from '../src/response.ts';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ParsedValues } from '../src/cli/args.ts';

const datasource = {
  uid: 'logs-uid',
  publicUid: 'logs-uid',
  name: 'Logs Main',
  type: 'victoriametrics-logs-datasource',
  candidates: [],
};

function makeClient(
  logsTransport: 'auto' | 'proxy' | 'plugin' | 'ds-query' = 'auto',
  password = 'p',
  observer?: GrafanaClientOptions['observer'],
): GrafanaClient {
  return new GrafanaClient({
    credentials: { kind: 'basic', login: 'u', password, baseUrl: 'https://grafana.example.invalid' },
    timeoutSeconds: 5,
    logsTransport,
    observer,
  });
}

test('parseLogsTimestampMs и formatRfc3339Nano корректно обрабатывают относительное, ISO и нулевое время', () => {
  const now = 1_760_000_000_000;
  assert.equal(parseLogsTimestampMs('now', now), now);
  assert.equal(parseLogsTimestampMs('-5m', now), now - 300_000);
  assert.equal(parseLogsTimestampMs('-1d2h', now), now - (24 + 2) * 3_600_000);
  assert.equal(parseLogsTimestampMs('1760000000', now), 1_760_000_000_000);
  assert.equal(parseLogsTimestampMs('2026-01-15T00:00:00.123456789Z', now), Date.parse('2026-01-15T00:00:00.123Z'));
  assert.equal(parseLogsTimestampMs('', now), null);
  assert.equal(parseLogsTimestampMs('not-a-time', now), null);

  assert.equal(isGoZeroTime(-6795364578872, 654848), true);
  assert.equal(isGoZeroTime(1_760_000_000_123, 456_789), false);
  assert.equal(formatRfc3339Nano(Date.parse('2026-01-15T00:00:00.123Z'), 456_789), '2026-01-15T00:00:00.123456789Z');
});

test('decodeDsQueryResponse сохраняет наносекунды, ключи __proto__/constructor и агрегации без _time', () => {
  const rows = decodeDsQueryResponse(
    {
      results: {
        A: {
          status: 200,
          frames: [
            {
              schema: { fields: [{ name: 'Time' }, { name: 'Line' }, { name: 'labels' }] },
              data: {
                values: [
                  [Date.parse('2026-01-15T00:00:01.000Z'), -6795364578872],
                  ['hello log', ''],
                  [
                    { 'kubernetes.pod_namespace': 'fictional-a', ['__proto__']: 'proto-v', constructor: 'ctor-v' },
                    { 'kubernetes.pod_namespace': 'fictional-a', requests: '42' },
                  ],
                ],
                nanos: [[123456, 654848], null, null],
              },
            },
          ],
        },
      },
    },
    'raw',
  );
  assert.equal(rows.length, 2);
  assert.equal(rows[0]?._time, '2026-01-15T00:00:01.000123456Z');
  assert.equal(rows[0]?._msg, 'hello log');
  assert.equal(Object.getOwnPropertyDescriptor(rows[0], '__proto__')?.value, 'proto-v');
  assert.equal(Object.getOwnPropertyDescriptor(rows[0], 'constructor')?.value, 'ctor-v');
  assert.equal(Object.hasOwn(rows[1]!, '_time'), false);
  assert.equal(Object.hasOwn(rows[1]!, '_msg'), false);
  assert.equal(rows[1]?.requests, '42');
});

test('auto переходит после 403 proxy даже при пароле "p", а ingress не бьёт повторно в proxy', async () => {
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (url: string) => {
    calls.push(new URL(url).pathname);
    if (url.includes('/api/datasources/proxy/')) {
      return Response.json({ message: 'plugin proxy route access denied' }, { status: 403 });
    }
    if (url.endsWith('/resources/export/logs')) {
      const sampleRow = {
        _time: '2026-01-15T00:00:00Z',
        _msg: '10.0.0.1 - - "GET / HTTP/1.1" 200 1 "-" "-" 1 0.1 [fictional-app-80] []',
        upstream: 'fictional-ns-app-80',
      };
      return new Response(`${JSON.stringify(sampleRow)}\n`, {
        status: 200,
        headers: { 'content-type': 'application/stream+json' },
      });
    }
    if (url.endsWith('/resources/select/logsql/field_values')) {
      return Response.json({ values: [{ value: 'fictional-ns', hits: 1 }] });
    }
    return new Response('unexpected', { status: 500 });
  }) as unknown as typeof fetch;

  try {
    const client = makeClient('auto', 'p');
    const response = await runLogsQuery(
      { client, datasource, profile: 'default', namespaceScope: null },
      { command: 'logs query', query: '*', start: '-1h', end: 'now', limit: null },
    );
    assert.equal(response.ok, true);
    assert.equal(response.incomplete, false);
    assert.deepEqual(calls, [
      '/api/datasources/proxy/uid/logs-uid/select/logsql/query',
      '/api/datasources/uid/logs-uid/resources/export/logs',
      '/api/datasources/uid/logs-uid/resources/select/logsql/field_values',
    ]);
    const echo = response.echo as unknown as Record<string, unknown>;
    assert.equal(echo.logsTransport, 'export');
    assert.equal(echo.logsTransportDeclared, 'auto');
    assert.equal(typeof echo.effectiveStartMs, 'number');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('обычный RBAC 403 даёт auth_failed без перебора маршрутов', async () => {
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (url: string) => {
    calls.push(new URL(url).pathname);
    return Response.json({ message: 'Forbidden by RBAC' }, { status: 403 });
  }) as unknown as typeof fetch;
  try {
    await assert.rejects(
      () =>
        makeClient('auto').queryLogs(datasource, new URLSearchParams({ query: '*', start: '-1h', end: 'now' }), null),
      (error: Error & { errorClass?: string }) => error.errorClass === 'auth_failed',
    );
    assert.equal(calls.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('режим proxy при plugin proxy 403 возвращает logs_transport_unavailable', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    Response.json({ message: 'plugin proxy route access denied' }, { status: 403 })) as unknown as typeof fetch;
  try {
    await assert.rejects(
      () =>
        makeClient('proxy').queryLogs(datasource, new URLSearchParams({ query: '*', start: '-1h', end: 'now' }), null),
      (error: Error & { errorClass?: string }) => error.errorClass === 'logs_transport_unavailable',
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('RootHandler на export/logs откатывается в auto и отказывает в plugin', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string) => {
    if (url.endsWith('/resources/export/logs')) {
      return new Response('Hello from VM data source!', { status: 200, headers: { 'content-type': 'text/plain' } });
    }
    if (url.endsWith('/api/ds/query')) {
      return Response.json({ results: { A: { status: 200, frames: [] } } });
    }
    return Response.json({ message: 'plugin proxy route access denied' }, { status: 403 });
  }) as unknown as typeof fetch;
  try {
    const response = await runLogsQuery(
      { client: makeClient('auto'), datasource, profile: 'default', namespaceScope: null },
      { command: 'logs query', query: '*', start: '-1h', end: 'now', limit: null },
    );
    assert.equal(response.ok, true);
    assert.equal(response.incomplete, true);
    assert.ok(response.incompleteReasons.some((reason) => reason.includes('/api/ds/query без явного --limit')));
    await assert.rejects(
      () =>
        makeClient('plugin').queryLogs(datasource, new URLSearchParams({ query: '*', start: '-1h', end: 'now' }), null),
      (error: Error & { errorClass?: string }) => error.errorClass === 'logs_transport_unavailable',
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('HTML и одиночный JSON на потоке логов дают upstream_error вместо пустого ok=true', async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () =>
      new Response('<!doctype html><html>SSO</html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      })) as unknown as typeof fetch;
    await assert.rejects(
      () =>
        makeClient('proxy').queryLogs(datasource, new URLSearchParams({ query: '*', start: '-1h', end: 'now' }), null),
      (error: Error & { errorClass?: string }) => error.errorClass === 'upstream_error',
    );

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ status: 'error', error: 'bad query' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch;
    await assert.rejects(
      () =>
        makeClient('proxy').queryLogs(datasource, new URLSearchParams({ query: '*', start: '-1h', end: 'now' }), null),
      (error: Error & { errorClass?: string }) => error.errorClass === 'upstream_error',
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('resolveIngressNamespaces не глушит output_write_failed', async () => {
  const originalFetch = globalThis.fetch;
  let observed = 0;
  const client = makeClient('proxy', 'p', () => {
    observed += 1;
    if (observed === 2) {
      throw new ToolError('output_write_failed', 'disk full');
    }
    return () => {};
  });
  globalThis.fetch = (async () =>
    new Response(`${JSON.stringify({ _time: '2026-01-15T00:00:00Z', upstream: 'fictional-app-80' })}\n`, {
      status: 200,
      headers: { 'content-type': 'application/stream+json' },
    })) as unknown as typeof fetch;
  try {
    await assert.rejects(
      () =>
        runLogsQuery(
          { client, datasource, profile: 'default', namespaceScope: null },
          { command: 'logs query', query: '*', start: '-1h', end: 'now', limit: null },
        ),
      (error: Error & { errorClass?: string }) => error.errorClass === 'output_write_failed',
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('renderHuman печатает кандидатов без [object Object], а --datasource-uid работает в metrics', async () => {
  const human = renderHuman({
    ok: false,
    command: 'env',
    data: null,
    summary: null,
    echo: {
      command: 'env',
      query: '*',
      request: null,
      start: null,
      end: null,
      limit: null,
      limitNote: 'команда не дошла до запроса',
      datasource: null,
      datasourceNote: null,
      datasourceCandidates: [
        { uid: 'short', name: 'Short', type: 'victoriametrics-logs-datasource', isDefault: true },
        { uid: 'main', name: 'Main', type: 'victoriametrics-logs-datasource', isDefault: false },
      ],
      recordsReturned: 0,
      hitLimit: false,
      unparsableLines: 0,
      order: 'не применимо',
      unavailableSources: [],
      valueVariantsGenerated: 'x',
      identifierPivotPerformed: 'y',
    },
    incomplete: true,
    incompleteReasons: ['команда не отработала: данные не получены'],
    errorClass: 'datasource_ambiguous',
    error: 'ambiguous',
  } as ToolResponse);
  assert.ok(!human.includes('[object Object]'));
  assert.ok(human.includes('Short (uid: short, victoriametrics-logs-datasource, default)'));

  const dir = mkdtempSync(join(tmpdir(), 'tt-stand-metrics-flag-'));
  const originalFetch = globalThis.fetch;
  let metricsUrl = '';
  globalThis.fetch = (async (url: string) => {
    metricsUrl = url;
    return Response.json({ status: 'success', data: { resultType: 'vector', result: [] } });
  }) as unknown as typeof fetch;
  try {
    const pDir = join(dir, 'profiles', 'default');
    mkdirSync(pDir, { recursive: true });
    writeFileSync(
      join(pDir, 'profile.json'),
      JSON.stringify({ grafana: { baseUrl: 'https://grafana.example.invalid', metricsDatasourceUid: 'm-prof' } }),
    );
    writeFileSync(join(pDir, 'credentials.json'), JSON.stringify({ kind: 'basic', login: 'u', password: 'p' }));
    const cfg = join(dir, 'config.json');
    writeFileSync(cfg, JSON.stringify({ defaultProfile: 'default' }));

    const res = await dispatchMetrics('instant', {
      config: cfg,
      query: 'up',
      'datasource-uid': 'm-flag',
    } as unknown as ParsedValues);
    assert.equal(res.echo.datasourceUid, 'm-flag');
    assert.ok(metricsUrl.includes('/uid/m-flag/'));

    await assert.rejects(
      () =>
        dispatchLogs('query', {
          config: cfg,
          query: '*',
          start: '-1h',
          end: 'now',
          'datasource-uid': '.',
        } as unknown as ParsedValues),
      (error: Error & { errorClass?: string }) => error.errorClass === 'bad_request',
    );
  } finally {
    globalThis.fetch = originalFetch;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resource field_values передаёт limit строкой и сохраняет исходные границы в ds-query режиме', async () => {
  const originalFetch = globalThis.fetch;
  let capturedUrl = '';
  let capturedBody: Record<string, unknown> = {};
  globalThis.fetch = (async (url: string, init?: { body?: string }) => {
    capturedUrl = url;
    capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    return Response.json({ values: [{ value: 'fictional-ns', hits: 7 }] });
  }) as unknown as typeof fetch;
  try {
    const res = await runFieldValues(
      { client: makeClient('ds-query'), datasource, profile: 'default', namespaceScope: null },
      { field: 'kubernetes.pod_namespace', query: '*', start: '-1h', end: 'now', limit: 7 },
    );
    assert.equal(res.ok, true);
    assert.ok(capturedUrl.endsWith('/resources/select/logsql/field_values'));
    assert.equal(res.echo.logsTransport, 'resource');
    assert.equal(res.echo.logsTransportDeclared, 'ds-query');
    assert.equal(capturedBody.limit, '7');
    assert.equal(capturedBody.start, '-1h');
    assert.equal(capturedBody.end, 'now');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('export/logs отклоняет пустые или некорректные границы до сети и не шлёт поддельный запрос в echo', async () => {
  const originalFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = (async () => {
    fetches += 1;
    return Response.json({});
  }) as unknown as typeof fetch;
  try {
    await assert.rejects(
      () =>
        runLogsQuery(
          { client: makeClient('plugin'), datasource, profile: 'default', namespaceScope: null },
          { command: 'logs query', query: '*', start: '', end: 'broken', limit: null },
        ),
      (cause: unknown) => {
        assert.ok(cause instanceof ArgumentError);
        assert.equal(cause.errorClass, 'bad_request');
        assert.equal(cause.echo.request, null);
        assert.equal(cause.echo.logsTransport, 'export');
        return true;
      },
    );
    assert.equal(fetches, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('dsQueryFrame и time отклоняют ошибки results.A, битые nanos/Time, невалидные даты и дубли колонок', () => {
  const now = 1_760_000_000_000;
  assert.equal(parseLogsTimestampMs('2026-02-29T00:00:00Z', now), null);
  assert.equal(parseLogsTimestampMs('9'.repeat(48), now), null);
  assert.equal(parseLogsTimestampMs('1760000000.999999999', now), parseLogsTimestampMs('1760000000999999999', now));
  assert.equal(parseLogsTimestampMs('2026-01-15T12:00:00', now), Date.parse('2026-01-15T12:00:00Z'));

  for (const badResult of [
    { results: { A: { message: 'denied' } } },
    { results: { A: { error: { message: 'failure' } } } },
    { results: { A: { status: '500', error: '' } } },
    {
      results: {
        A: { frames: [{ schema: { fields: [{ name: 'Time' }, { name: 'labels' }] }, data: { values: [] } }] },
      },
    },
    {
      results: {
        A: {
          frames: [
            {
              schema: { fields: [{ name: 'Time' }, { name: 'Time' }, { name: 'labels' }] },
              data: { values: [[1_760_000_000_000], [1_760_000_000_000], ['{}']] },
            },
          ],
        },
      },
    },
    {
      results: {
        A: {
          frames: [
            {
              schema: { fields: [{ name: 'Time' }, { name: 'labels' }] },
              data: {
                values: [
                  [1_760_000_000_000, 1_760_000_000_000],
                  ['{}', '{}'],
                ],
                nanos: [[123]],
              },
            },
          ],
        },
      },
    },
    {
      results: {
        A: {
          frames: [
            {
              schema: { fields: [{ name: 'Time' }, { name: 'labels' }] },
              data: { values: [[253402300800000], ['{}']] },
            },
          ],
        },
      },
    },
  ]) {
    assert.throws(
      () => decodeDsQueryResponse(badResult, '{}'),
      (error: Error & { errorClass?: string }) => error.errorClass === 'upstream_error',
    );
  }
});

test('HTML/JSON-ошибка в потоке даёт upstream_error, а частичный таймаут хранит meta', async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () =>
      new Response('<html><body>error</body></html>', { status: 200 })) as unknown as typeof fetch;
    await assert.rejects(
      () =>
        makeClient('proxy').queryLogs(datasource, new URLSearchParams({ query: '*', start: '-1h', end: 'now' }), null),
      (error: Error & { errorClass?: string }) => error.errorClass === 'upstream_error',
    );

    globalThis.fetch = (async () =>
      new Response('{"status":"error","error":"query failed"}\n', {
        status: 200,
        headers: { 'content-type': 'application/x-ndjson' },
      })) as unknown as typeof fetch;
    await assert.rejects(
      () =>
        makeClient('proxy').queryLogs(datasource, new URLSearchParams({ query: '*', start: '-1h', end: 'now' }), null),
      (error: Error & { errorClass?: string }) => error.errorClass === 'upstream_error',
    );

    globalThis.fetch = (async (url: string, init?: { signal?: AbortSignal }) => {
      if (url.includes('/proxy/')) {
        return new Response(JSON.stringify({ message: 'plugin proxy route access denied' }), { status: 403 });
      }
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"_time":"2026-01-15T00:00:00Z","_msg":"part"}\n'));
          init?.signal?.addEventListener('abort', () => controller.error(new Error('aborted')));
        },
      });
      return new Response(stream, { status: 200, headers: { 'content-type': 'application/x-ndjson' } });
    }) as unknown as typeof fetch;
    const partialClient = new GrafanaClient({
      credentials: { kind: 'basic', login: 'u', password: 'p', baseUrl: 'https://grafana.example.invalid' },
      timeoutSeconds: 0.05,
      logsTransport: 'auto',
    });
    const partial = await runLogsQuery(
      { client: partialClient, datasource, profile: 'default', namespaceScope: null },
      { command: 'logs query', query: '*', start: '-5m', end: 'now', limit: null },
    );
    assert.equal(partial.ok, false);
    assert.equal(partial.errorClass, 'timeout_client');
    assert.equal(partial.echo.logsTransport, 'export');
    assert.match(String(partial.echo.request), /^POST \/resources\/export\/logs /);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('секреты не утекают через кандидатов источников и Content-Type, а metrics ошибка хранит кандидатов', async () => {
  const secret = 'synthetic-secret-xyz';
  const transport = new GrafanaTransport({
    credentials: {
      kind: 'basic',
      login: 'synthetic-user',
      password: secret,
      baseUrl: 'https://grafana.example.invalid',
    },
    timeoutSeconds: 5,
  });
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () =>
      Response.json([
        { uid: 'l1', name: 'Main Logs', type: LOGS_DATASOURCE_TYPES[0] },
        { uid: 'l2', name: `Logs ${secret}`, type: LOGS_DATASOURCE_TYPES[0] },
      ])) as unknown as typeof fetch;
    await assert.rejects(
      () => resolveDatasource(transport, null, LOGS_DATASOURCE_TYPES, 'grafana.datasourceUid'),
      (cause: unknown) => {
        assert.ok(cause instanceof ToolError);
        assert.equal(cause.errorClass, 'datasource_ambiguous');
        assert.ok(!cause.message.includes(secret));
        assert.ok(!JSON.stringify(cause.echo.datasourceCandidates).includes(secret));
        return true;
      },
    );

    globalThis.fetch = (async () =>
      Response.json([
        { uid: 'm1', name: 'Prom 1', type: METRICS_DATASOURCE_TYPES[0], isDefault: true },
        { uid: 'm2', name: 'Prom 2', type: METRICS_DATASOURCE_TYPES[0], isDefault: false },
      ])) as unknown as typeof fetch;
    const ds = await resolveDatasource(transport, null, METRICS_DATASOURCE_TYPES, 'grafana.metricsDatasourceUid', {
      ambiguity: 'unique-default',
    });
    await assert.rejects(
      () =>
        callWithEcho(
          { transport, baseUrl: transport.baseUrl, datasource: ds, profile: 'default', namespaceScope: null },
          {
            query: 'up',
            queryFile: null,
            match: null,
            label: null,
            start: null,
            end: null,
            step: null,
            time: null,
            serverChosen: [],
          },
          async () => {
            throw new ToolError('auth_failed', 'denied');
          },
        ),
      (cause: unknown) => {
        assert.ok(cause instanceof ToolError);
        assert.equal(Array.isArray(cause.echo.datasourceCandidates), true);
        assert.equal((cause.echo.datasourceCandidates as unknown[]).length, 2);
        return true;
      },
    );

    const htmlClient = new GrafanaClient({
      credentials: { kind: 'basic', login: 'u', password: secret, baseUrl: 'https://grafana.example.invalid' },
      timeoutSeconds: 5,
      logsTransport: 'proxy',
    });
    globalThis.fetch = (async () =>
      new Response('body', { status: 200, headers: { 'content-type': `text/${secret}` } })) as unknown as typeof fetch;
    await assert.rejects(
      () => htmlClient.queryLogs(datasource, new URLSearchParams({ query: '*', start: '-1h', end: 'now' }), null),
      (error: Error) => !error.message.includes(secret),
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('renderHuman не падает на большом количестве записей без стекового переполнения', () => {
  const big = Array.from({ length: 70_000 }, (_, idx) => ({ environment: 'ns', record: { id: idx } }));
  const text = renderHuman({
    ok: true,
    command: 'logs query',
    data: big,
    summary: { total: big.length },
    echo: {
      command: 'logs query',
      query: '*',
      request: 'POST /resources/export/logs',
      start: '-1m',
      end: 'now',
      limit: null,
      limitNote: 'без лимита',
      datasource: 'Main',
      datasourceNote: null,
      recordsReturned: big.length,
      hitLimit: false,
      unparsableLines: 0,
      order: 'server',
      unavailableSources: [],
      valueVariantsGenerated: 'нет',
      identifierPivotPerformed: 'нет',
    },
    incomplete: false,
    incompleteReasons: [],
    errorClass: null,
    error: null,
  });
  assert.ok(text.length > 100_000);
});
