import assert from 'node:assert/strict';
import { test } from 'vitest';
import { LOGS_DATASOURCE_TYPES, METRICS_DATASOURCE_TYPES, resolveDatasource } from '../src/datasource.ts';
import { GrafanaTransport } from '../src/grafanaTransport.ts';

const credentials = {
  kind: 'basic' as const,
  login: 'user',
  password: 'pass',
  baseUrl: 'https://grafana.example.invalid',
};

function transport(): GrafanaTransport {
  return new GrafanaTransport({ credentials, timeoutSeconds: 5 });
}

function stubJson(body: unknown, status = 200): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => Response.json(body, { status })) as unknown as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

function stubStatus(status: number, statusText: string, body = 'отказ'): () => void {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response(body, { status, statusText })) as unknown as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

test('явный uid не запрашивает список источников', async () => {
  const original = globalThis.fetch;
  let called = false;
  globalThis.fetch = (async () => {
    called = true;
    return Response.json([]);
  }) as unknown as typeof fetch;
  try {
    const resolved = await resolveDatasource(
      transport(),
      'explicit-uid',
      LOGS_DATASOURCE_TYPES,
      'grafana.datasourceUid',
    );
    assert.equal(resolved.uid, 'explicit-uid');
    assert.equal(resolved.type, null);
    assert.equal(called, false, 'список источников не должен запрашиваться');
  } finally {
    globalThis.fetch = original;
  }
});

test('некорректный список источников не отражает загруженный пароль', async () => {
  const restore = stubJson({ error: 'synthetic-secret' });
  try {
    const secured = new GrafanaTransport({
      credentials: { ...credentials, password: 'synthetic-secret' },
      timeoutSeconds: 5,
    });
    await assert.rejects(
      () => resolveDatasource(secured, null, LOGS_DATASOURCE_TYPES, 'grafana.datasourceUid'),
      (error: Error) => !error.message.includes('synthetic-secret'),
    );
  } finally {
    restore();
  }
});

test('несколько источников метрик: единственный isDefault выбирается независимо от порядка', async () => {
  const restore = stubJson([
    { uid: 'a', name: 'первый', type: 'prometheus', isDefault: false },
    { uid: 'b', name: 'второй', type: 'victoriametrics-metrics-datasource', isDefault: true },
    { uid: 'c', name: 'третий', type: 'victoriametrics-logs-datasource', isDefault: false },
  ]);
  try {
    const resolved = await resolveDatasource(
      transport(),
      null,
      METRICS_DATASOURCE_TYPES,
      'grafana.metricsDatasourceUid',
    );
    assert.equal(resolved.uid, 'b');
    assert.equal(resolved.type, 'victoriametrics-metrics-datasource');
    assert.equal(resolved.selectedByDefault, true);
    assert.deepEqual(resolved.candidates, [
      { uid: 'a', name: 'первый', type: 'prometheus', isDefault: false },
      { uid: 'b', name: 'второй', type: 'victoriametrics-metrics-datasource', isDefault: true },
    ]);
  } finally {
    restore();
  }
});

test('несколько источников метрик без единственного isDefault дают datasource_ambiguous', async () => {
  for (const list of [
    [
      { uid: 'a', name: 'первый', type: 'prometheus', isDefault: false },
      { uid: 'b', name: 'второй', type: 'victoriametrics-metrics-datasource', isDefault: false },
    ],
    [
      { uid: 'a', name: 'первый', type: 'prometheus', isDefault: true },
      { uid: 'b', name: 'второй', type: 'victoriametrics-metrics-datasource', isDefault: true },
    ],
  ]) {
    const restore = stubJson(list);
    try {
      await assert.rejects(
        () => resolveDatasource(transport(), null, METRICS_DATASOURCE_TYPES, 'grafana.metricsDatasourceUid'),
        (error: Error & { errorClass?: string; message: string; echo?: Record<string, unknown> }) =>
          error.errorClass === 'datasource_ambiguous' &&
          error.message.includes('grafana.metricsDatasourceUid') &&
          Array.isArray(error.echo?.datasourceCandidates) &&
          error.echo.datasourceCandidates.length === 2,
      );
    } finally {
      restore();
    }
  }
});

test('подходящего источника нет — текст называет перечень типов', async () => {
  const restore = stubJson([{ uid: 'x', name: 'чужой', type: 'loki' }]);
  try {
    await assert.rejects(
      () => resolveDatasource(transport(), null, METRICS_DATASOURCE_TYPES, 'grafana.metricsDatasourceUid'),
      (error: Error & { errorClass?: string; message: string }) =>
        error.errorClass === 'datasource_not_found' &&
        METRICS_DATASOURCE_TYPES.every((type) => error.message.includes(type)) &&
        error.message.includes('grafana.metricsDatasourceUid'),
    );
  } finally {
    restore();
  }
});

test('подходящего источника логов нет — текст называет единственный тип', async () => {
  const restore = stubJson([]);
  try {
    await assert.rejects(
      () => resolveDatasource(transport(), null, LOGS_DATASOURCE_TYPES, 'grafana.datasourceUid'),
      (error: Error & { errorClass?: string; message: string }) =>
        error.errorClass === 'datasource_not_found' &&
        error.message.includes('victoriametrics-logs-datasource') &&
        error.message.includes('grafana.datasourceUid'),
    );
  } finally {
    restore();
  }
});

test('несколько источников логов без явного выбора дают datasource_ambiguous независимо от isDefault', async () => {
  const restore = stubJson([
    { uid: 'short', name: 'Краткий', type: 'victoriametrics-logs-datasource', isDefault: true },
    { uid: 'main', name: 'Основной', type: 'victoriametrics-logs-datasource', isDefault: false },
  ]);
  try {
    await assert.rejects(
      () => resolveDatasource(transport(), null, LOGS_DATASOURCE_TYPES, 'grafana.datasourceUid'),
      (error: Error & { errorClass?: string; message: string; echo?: Record<string, unknown> }) => {
        assert.equal(error.errorClass, 'datasource_ambiguous');
        assert.match(error.message, /--datasource-uid/);
        assert.match(error.message, /grafana\.datasourceUid/);
        assert.deepEqual(error.echo?.datasourceCandidates, [
          { uid: 'short', name: 'Краткий', type: 'victoriametrics-logs-datasource', isDefault: true },
          { uid: 'main', name: 'Основной', type: 'victoriametrics-logs-datasource', isDefault: false },
        ]);
        return true;
      },
    );
  } finally {
    restore();
  }
});

test('некорректный uid у второго кандидата логов даёт upstream_error вместо выбора', async () => {
  const restore = stubJson([
    { uid: 'ok', name: 'Нормальный', type: 'victoriametrics-logs-datasource', isDefault: false },
    { uid: '.', name: 'Битый', type: 'victoriametrics-logs-datasource', isDefault: false },
  ]);
  try {
    await assert.rejects(
      () => resolveDatasource(transport(), null, LOGS_DATASOURCE_TYPES, 'grafana.datasourceUid'),
      (error: Error & { errorClass?: string; message: string }) =>
        error.errorClass === 'upstream_error' && error.message.includes('Битый'),
    );
  } finally {
    restore();
  }
});

test('403 на списке источников называет нужную настройку профиля', async () => {
  const restore = stubStatus(403, 'Forbidden');
  try {
    await assert.rejects(
      () => resolveDatasource(transport(), null, METRICS_DATASOURCE_TYPES, 'grafana.metricsDatasourceUid'),
      (error: Error & { errorClass?: string; message: string }) =>
        error.errorClass === 'datasource_list_forbidden' &&
        error.message.includes('grafana.metricsDatasourceUid') &&
        error.message.includes('отказ'),
    );
  } finally {
    restore();
  }
});

test('список источников не массивом даёт upstream_error с телом ответа целиком', async () => {
  const restore = stubJson({ не: 'массив' });
  try {
    await assert.rejects(
      () => resolveDatasource(transport(), null, LOGS_DATASOURCE_TYPES, 'grafana.datasourceUid'),
      (error: Error & { errorClass?: string; message: string }) =>
        error.errorClass === 'upstream_error' && error.message.includes('{"не":"массив"}'),
    );
  } finally {
    restore();
  }
});

test('код 200 с телом не JSON — upstream_error с телом ответа целиком', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = (async () => new Response('<html>не JSON</html>', { status: 200 })) as unknown as typeof fetch;
  try {
    await assert.rejects(
      () => resolveDatasource(transport(), null, LOGS_DATASOURCE_TYPES, 'grafana.datasourceUid'),
      (error: Error & { errorClass?: string; message: string }) =>
        error.errorClass === 'upstream_error' && error.message.includes('<html>не JSON</html>'),
    );
  } finally {
    globalThis.fetch = original;
  }
});

test('идентификатор источника из списка Grafana — «.» — upstream_error', async () => {
  const restore = stubJson([{ uid: '.', name: 'странный', type: 'prometheus' }]);
  try {
    await assert.rejects(
      () => resolveDatasource(transport(), null, METRICS_DATASOURCE_TYPES, 'grafana.metricsDatasourceUid'),
      (error: Error & { errorClass?: string; message: string }) =>
        error.errorClass === 'upstream_error' &&
        error.message.includes('странный') &&
        error.message.includes('/api/datasources/proxy/uid/'),
    );
  } finally {
    restore();
  }
});

for (const [title, entry] of [
  ['пустой строкой', { uid: '', name: 'пустой', type: 'prometheus' }],
  ['без поля uid', { name: 'пустой', type: 'prometheus' }],
  ['со значением null', { uid: null, name: 'пустой', type: 'prometheus' }],
] as const) {
  test(`идентификатор источника из списка Grafana ${title} — upstream_error`, async () => {
    const restore = stubJson([entry]);
    try {
      await assert.rejects(
        () => resolveDatasource(transport(), null, METRICS_DATASOURCE_TYPES, 'grafana.metricsDatasourceUid'),
        (error: Error & { errorClass?: string; message: string }) =>
          error.errorClass === 'upstream_error' &&
          error.message.includes('пустой') &&
          error.message.includes('grafana.metricsDatasourceUid'),
      );
    } finally {
      restore();
    }
  });
}

test('список источников JSON не того вида — тело в тексте в исходной записи', async () => {
  const original = globalThis.fetch;
  const raw = '{\n  "error": "plugin failed"\n}';
  globalThis.fetch = (async () => new Response(raw, { status: 200 })) as unknown as typeof fetch;
  try {
    await assert.rejects(
      () => resolveDatasource(transport(), null, LOGS_DATASOURCE_TYPES, 'grafana.datasourceUid'),
      (error: Error & { errorClass?: string; message: string }) =>
        error.errorClass === 'upstream_error' && error.message.includes(raw),
    );
  } finally {
    globalThis.fetch = original;
  }
});

test('маскирование секрета в publicUid не искажает рабочий транспортный uid', async () => {
  const restore = stubJson([{ uid: 'devops', name: 'Ops Logs', type: 'victoriametrics-logs-datasource' }]);
  try {
    const secured = new GrafanaTransport({
      credentials: { kind: 'basic', login: 'ops', password: 'synthetic-password', baseUrl: credentials.baseUrl },
      timeoutSeconds: 5,
    });
    const resolved = await resolveDatasource(secured, null, LOGS_DATASOURCE_TYPES, 'grafana.datasourceUid');
    assert.equal(resolved.uid, 'devops');
    assert.equal(resolved.publicUid, 'dev[скрыто]');
    assert.ok(!resolved.publicUid.includes('ops'));
  } finally {
    restore();
  }
});

test('safeDiagnostic скрывает JSON-экранированные секреты в теле ошибки', () => {
  const secret = 'pass"word\\tail';
  const secured = new GrafanaTransport({
    credentials: { kind: 'basic', login: 'user', password: secret, baseUrl: credentials.baseUrl },
    timeoutSeconds: 5,
  });
  const escaped = JSON.stringify({ error: secret });
  const diag = secured.safeDiagnostic(escaped);
  assert.ok(!diag.includes('word'));
  assert.ok(!diag.includes(JSON.stringify(secret).slice(1, -1)));
});

test('safeDiagnostic скрывает секретные query-параметры в baseUrl и сохраняет фазу setup в observe', async () => {
  const secret = 'synthetic-query-token';
  const secured = new GrafanaTransport({
    credentials: {
      kind: 'basic',
      login: 'datasources',
      password: 'synthetic-password',
      baseUrl: `https://grafana.example.invalid/?token=${secret}`,
    },
    timeoutSeconds: 5,
  });
  const diag = secured.safeDiagnostic(`fetch failed for https://grafana.example.invalid/?token=${secret}`);
  assert.ok(!diag.includes(secret));

  const seen: Array<{ path: string; phase?: string }> = [];
  const original = globalThis.fetch;
  globalThis.fetch = (async () => Response.json([])) as unknown as typeof fetch;
  try {
    const traced = new GrafanaTransport({
      credentials: {
        kind: 'basic',
        login: 'datasources',
        password: 'synthetic-password',
        baseUrl: credentials.baseUrl,
      },
      timeoutSeconds: 5,
      observer: (start) => {
        seen.push({ path: start.path, phase: start.phase });
        return () => undefined;
      },
    });
    const sent = await traced.sendOk('GET', `${credentials.baseUrl}/api/datasources`, null);
    sent.done();
    assert.equal(seen[0]?.phase, 'setup');
    assert.ok(!seen[0]?.path.includes('datasources'));
  } finally {
    globalThis.fetch = original;
  }
});
