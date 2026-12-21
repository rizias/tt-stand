import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'vitest';
import { computeIgnoredFlags } from '../src/cli/ignoredFlags.ts';
import { runConfigProfiles, runConfigShow } from '../src/commands/config.ts';
import { runDatasourcesCommand } from '../src/commands/datasources.ts';
import { inspectGrafanaCredentials, readCredentials } from '../src/credentials.ts';
import { ToolError } from '../src/errors.ts';
import { parseProfile, requireGrafana, requireKubernetes, requireMongo } from '../src/profile.ts';
import { assertMongoUsernameForPassword, selectConnectionSecrets } from '../src/profileCredentials.ts';
import { readJsonSnapshot } from '../src/configJson.ts';
import { resolveActiveProfile } from '../src/profiles.ts';

const directories: string[] = [];

function sandbox(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tt-stand-v2-'));
  directories.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setupProfile(profileJson: Record<string, unknown>, credentialsJson?: Record<string, unknown>, name = 'main') {
  const dir = sandbox();
  const rootPath = join(dir, 'config.json');
  const profileDir = join(dir, 'profiles', name);
  mkdirSync(profileDir, { recursive: true });
  writeFileSync(rootPath, JSON.stringify({ defaultProfile: name }));
  const profilePath = join(profileDir, 'profile.json');
  const credentialsPath = join(profileDir, 'credentials.json');
  writeFileSync(profilePath, JSON.stringify(profileJson));
  if (credentialsJson !== undefined) writeFileSync(credentialsPath, JSON.stringify(credentialsJson));
  return { dir, rootPath, profileDir, profilePath, credentialsPath };
}

test('схема v2 объединяет grafana, kubernetes и mongodb через ssh с именованными секретами', () => {
  const setup = setupProfile(
    {
      schemaVersion: 2,
      connections: {
        grafana: {
          kind: 'grafana',
          description: 'Графана стенда',
          baseUrl: 'https://grafana.example.invalid/',
          datasourceUid: 'logs-uid',
          metricsDatasourceUid: 'metrics-uid',
          logsTransport: 'plugin',
        },
        kubernetes: {
          kind: 'kubernetes',
          description: 'Кластер стенда',
          kubeconfig: './kube.yaml',
          context: 'stand-ctx',
        },
        db: {
          kind: 'mongodb',
          description: 'База заказов',
          uri: 'mongodb://db.example.invalid:27017',
          ssh: { host: 'ssh.example.invalid', username: 'ops', privateKeyPath: './id_ed25519' },
          defaultDatabase: 'shop',
        },
      },
    },
    {
      schemaVersion: 2,
      connections: {
        grafana: { kind: 'basic', login: 'ro', password: 'synthetic-grafana-password' },
        db: {
          ssh: { passphrase: 'synthetic-ssh-passphrase' },
          username: 'mongo-ro',
          password: 'synthetic-mongo-password',
        },
      },
    },
  );
  const profile = resolveActiveProfile(setup.rootPath, null);
  assert.equal(profile.schemaVersion, 2);
  assert.equal(requireGrafana(profile).datasourceUid, 'logs-uid');
  assert.equal(requireGrafana(profile).metricsDatasourceUid, 'metrics-uid');
  assert.equal(requireGrafana(profile).logsTransport, 'plugin');
  assert.equal(requireGrafana(profile).credentialsKey, 'grafana');
  assert.equal(requireKubernetes(profile).context, 'stand-ctx');
  assert.equal(requireMongo(profile).database, 'shop');
  assert.equal(requireMongo(profile).ssh?.host, 'ssh.example.invalid');
  assert.equal(requireMongo(profile).ssh?.privateKeyPath, join(setup.profileDir, 'id_ed25519'));

  const creds = readCredentials(
    requireGrafana(profile).credentialsFile,
    requireGrafana(profile).baseUrl,
    profile.name,
    requireGrafana(profile).credentialsKey,
  );
  assert.equal(creds.kind, 'basic');
  assert.equal(creds.baseUrl, 'https://grafana.example.invalid');

  const shown = runConfigShow(setup.rootPath);
  const serialized = JSON.stringify(shown);
  assert.ok(!serialized.includes('synthetic-grafana-password'));
  assert.ok(!serialized.includes('synthetic-ssh-passphrase'));
  assert.ok(!serialized.includes('synthetic-mongo-password'));
  const data = shown.data as {
    schemaVersion: number;
    connections: Record<string, { kind: string; fields: Record<string, { value: unknown; source: string }> }>;
    fields: Record<string, { value: unknown; source: string }>;
  };
  assert.equal(data.schemaVersion, 2);
  assert.ok(!Object.hasOwn(data, 'servers'));
  assert.partialDeepStrictEqual(data.connections.db, {
    ssh: {
      fields: { port: { value: 22, source: 'default' }, host: { value: 'ssh.example.invalid', source: 'file' } },
      secrets: { passphrase: { set: true, source: 'file' } },
    },
  });
  assert.deepEqual(Object.keys(data.connections).sort(), ['db', 'grafana', 'kubernetes']);
  const { grafana: grafanaConn, kubernetes: kubeConn, db: dbConn } = data.connections;
  assert.deepEqual(grafanaConn?.fields.description, { value: 'Графана стенда', source: 'file' });
  assert.deepEqual(kubeConn?.fields.description, { value: 'Кластер стенда', source: 'file' });
  assert.deepEqual(dbConn?.fields.description, { value: 'База заказов', source: 'file' });
  assert.deepEqual(grafanaConn?.fields.logsTransport, { value: 'plugin', source: 'file' });
  assert.deepEqual(data.fields['grafana.description'], { value: 'Графана стенда', source: 'file' });
  assert.deepEqual(data.fields['kubernetes.description'], { value: 'Кластер стенда', source: 'file' });
  assert.deepEqual(data.fields['grafana.logsTransport'], { value: 'plugin', source: 'file' });
  assert.deepEqual(data.fields['kubernetes.context'], { value: 'stand-ctx', source: 'file' });

  const listed = runConfigProfiles(setup.rootPath);
  const listData = listed.data as {
    profiles: Array<{
      schemaVersion: number;
      connections: Record<string, string>;
      grafanaCredentials: { state: string };
    }>;
  };
  assert.equal(listData.profiles[0]?.schemaVersion, 2);
  assert.deepEqual(listData.profiles[0]?.connections, {
    grafana: 'grafana',
    kubernetes: 'kubernetes',

    db: 'mongodb',
  });
  assert.equal(listData.profiles[0]?.grafanaCredentials.state, 'valid');
});

test('схема v2 поддерживает прежний плоский формат Grafana в credentials.json', () => {
  const setup = setupProfile(
    {
      schemaVersion: 2,
      connections: {
        mainGrafana: { kind: 'grafana', baseUrl: 'https://grafana.example.invalid' },
      },
    },
    { kind: 'token', token: 'synthetic-legacy-token' },
  );
  const profile = resolveActiveProfile(setup.rootPath, null);
  const creds = readCredentials(
    setup.credentialsPath,
    requireGrafana(profile).baseUrl,
    profile.name,
    requireGrafana(profile).credentialsKey,
  );
  assert.equal(creds.kind, 'token');
  assert.equal(inspectGrafanaCredentials(setup.credentialsPath, 'mainGrafana').info.state, 'valid');
  const shown = runConfigShow(setup.rootPath);
  const shownData = shown.data as { warnings: Array<{ code: string; location: string }> };
  assert.equal(shownData.warnings[0]?.code, 'legacy_credentials_format');
  assert.equal(shownData.warnings[0]?.location, 'credentials');
  const listed = runConfigProfiles(setup.rootPath);
  const listedData = listed.data as { profiles: Array<{ warnings: Array<{ code: string }> }> };
  assert.equal(listedData.profiles[0]?.warnings[0]?.code, 'legacy_credentials_format');
});

test('схема v2 отклоняет смешение разделов, дубли grafana/kubernetes, неизвестные ключи и __proto__', () => {
  const path = join(sandbox(), 'profile.json');
  const creds = join(sandbox(), 'credentials.json');
  assert.throws(() => parseProfile({ schemaVersion: 2, connections: {}, grafana: {} }, 'mix', path, creds), {
    errorClass: 'config_invalid',
  });
  assert.throws(() => parseProfile({ schemaVersion: 1, connections: {} }, 'mix1', path, creds), {
    errorClass: 'config_invalid',
  });
  assert.throws(() => parseProfile({ schemaVersion: 3 }, 'badver', path, creds), { errorClass: 'config_invalid' });
  assert.throws(
    () =>
      parseProfile(
        {
          schemaVersion: 2,
          connections: { g1: { kind: 'grafana' }, g2: { kind: 'grafana' } },
        },
        'dup-g',
        path,
        creds,
      ),
    { errorClass: 'config_invalid' },
  );
  assert.throws(
    () =>
      parseProfile(
        {
          schemaVersion: 2,
          connections: { k1: { kind: 'kubernetes' }, k2: { kind: 'kubernetes' } },
        },
        'dup-k',
        path,
        creds,
      ),
    { errorClass: 'config_invalid' },
  );
  assert.throws(
    () =>
      parseProfile(
        {
          schemaVersion: 2,
          connections: { g: { kind: 'grafana', 'synthetic-unknown-key': 'secret' } },
        },
        'unknown-field',
        path,
        creds,
      ),
    (error: ToolError) => error.errorClass === 'config_invalid' && !error.message.includes('synthetic-unknown-key'),
  );
  const protoRaw = JSON.parse('{"schemaVersion":2,"connections":{"__proto__":{"kind":"ssh"}}}');
  assert.throws(() => parseProfile(protoRaw, 'proto', path, creds), { errorClass: 'config_invalid' });
  for (const reserved of ['kind', 'login', 'password', 'token']) {
    assert.throws(
      () => parseProfile({ schemaVersion: 2, connections: { [reserved]: { kind: 'grafana' } } }, 'res', path, creds),
      { errorClass: 'config_invalid' },
    );
  }
});

test('v2 принимает description внутри подключений и отклоняет в корне, v1 сохраняет корневой', () => {
  const path = join(sandbox(), 'profile.json');
  const creds = join(sandbox(), 'credentials.json');
  for (const value of ['корневое описание', null]) {
    assert.throws(
      () => parseProfile({ schemaVersion: 2, description: value, connections: {} }, 'root-desc', path, creds),
      (error: ToolError) =>
        error.errorClass === 'config_invalid' && /description/.test(error.message) && /connections/.test(error.message),
    );
  }
  for (const [name, entry] of [
    ['g', { kind: 'grafana', description: 42 }],
    ['k', { kind: 'kubernetes', description: ['x'] }],
    ['m', { kind: 'mongodb', description: null }],
  ] as const) {
    assert.throws(
      () => parseProfile({ schemaVersion: 2, connections: { [name]: entry } }, 'bad-desc', path, creds),
      (error: ToolError) =>
        error.errorClass === 'config_invalid' && error.message.includes(`connections.${name}.description`),
    );
  }
  const omitted = setupProfile({
    schemaVersion: 2,
    connections: {
      g: { kind: 'grafana', baseUrl: 'https://grafana.example.invalid' },
      k: { kind: 'kubernetes' },
      m: { kind: 'mongodb', uri: 'mongodb://db.example.invalid:27017', defaultDatabase: 'app' },
    },
  });
  const shown = runConfigShow(omitted.rootPath);
  const data = shown.data as {
    connections: Record<string, { fields: { description: { value: unknown; source: string } } }>;
    warnings: unknown[];
  };
  assert.deepEqual(data.connections.g?.fields.description, { value: null, source: 'default' });
  assert.deepEqual(data.connections.k?.fields.description, { value: null, source: 'default' });
  assert.deepEqual(data.connections.m?.fields.description, { value: null, source: 'default' });
  assert.deepEqual(data.warnings, []);

  const v1 = setupProfile({
    description: 'Старый профиль v1',
    grafana: { baseUrl: 'https://grafana.example.invalid' },
  });
  const v1Shown = runConfigShow(v1.rootPath);
  const v1Data = v1Shown.data as { schemaVersion: number; warnings: unknown[] };
  assert.equal(v1Data.schemaVersion, 1);
  assert.deepEqual(v1Data.warnings, []);
});

test('корневой v2 config.json с repositoryRoots не перезаписывает имя подключения', () => {
  const dir = sandbox();
  const rootPath = join(dir, 'config.json');
  writeFileSync(
    rootPath,
    JSON.stringify({
      schemaVersion: 2,
      connections: {
        mainGrafana: { kind: 'grafana', baseUrl: 'https://grafana.example.invalid' },
      },
      repositoryRoots: [],
    }),
  );
  const profile = resolveActiveProfile(rootPath, null);
  assert.equal(profile.schemaVersion, 2);
  assert.equal(Object.hasOwn(profile.connections, 'mainGrafana'), true);
  assert.equal(Object.hasOwn(profile.connections, 'grafana'), false);
  assert.equal(profile.fieldSources['grafana.baseUrl']?.source, 'file');
});

test('в v1 оба сервера остаются в servers, а grafana и kubernetes доступны в connections', () => {
  const setup = setupProfile(
    {
      grafana: { baseUrl: 'https://grafana.example.invalid' },
      kubernetes: { context: 'synthetic' },
      servers: {
        kubernetes: { kind: 'ssh', host: 'other.invalid', username: 'user', privateKeyPath: 'key' },
        grafana: { kind: 'ssh', host: 'ssh.example.invalid', username: 'ops', privateKeyPath: './id' },
      },
    },
    { kind: 'token', token: 'synthetic-token', grafana: { passphrase: 'synthetic-passphrase' } },
  );
  const profile = resolveActiveProfile(setup.rootPath, null);
  assert.equal(profile.schemaVersion, 1);
  assert.equal(profile.connections.grafana?.kind, 'grafana');
  assert.equal(profile.connections.kubernetes?.kind, 'kubernetes');
  assert.equal(profile.servers.grafana?.kind, 'ssh');
  assert.equal(profile.servers.kubernetes?.kind, 'ssh');
  assert.equal(requireGrafana(profile).credentialsKey, null);
  const shown = runConfigShow(setup.rootPath);
  const data = shown.data as {
    connections: Record<string, { kind: string }>;
    grafanaCredentials: { state: string };
  };
  assert.equal(data.connections.grafana?.kind, 'grafana');
  assert.equal(data.connections.kubernetes?.kind, 'kubernetes');
  assert.equal(data.grafanaCredentials.state, 'valid');
});

test('команда datasources группирует источники, помечает битый UID и скрывает секреты', async () => {
  const setup = setupProfile(
    {
      schemaVersion: 2,
      connections: {
        grafana: {
          kind: 'grafana',
          baseUrl: 'https://grafana.example.invalid',
          datasourceUid: 'logs-ops-main',
          metricsDatasourceUid: 'metrics-ops',
          logsTransport: 'plugin',
        },
      },
    },
    {
      schemaVersion: 2,
      connections: { grafana: { kind: 'basic', login: 'ops', password: 'synthetic-secret-password' } },
    },
  );
  const profile = resolveActiveProfile(setup.rootPath, null);
  const original = globalThis.fetch;
  globalThis.fetch = (async () =>
    Response.json([
      { uid: 'logs-short', name: 'Short', type: 'victoriametrics-logs-datasource', isDefault: false },
      { uid: 'metrics-def', name: 'VM Metrics', type: 'victoriametrics-metrics-datasource', isDefault: true },
      { uid: 'logs-ops', name: 'Ops Logs', type: 'victoriametrics-logs-datasource', isDefault: true },
      { uid: '.', name: 'Broken Plugin', type: 'loki', isDefault: false },
    ])) as unknown as typeof fetch;
  try {
    const response = await runDatasourcesCommand(profile);
    assert.equal(response.ok, true);
    assert.equal(response.command, 'datasources');
    assert.deepEqual(computeIgnoredFlags(['datasources', '--limit', '5']), ['--limit']);
    const data = response.data as {
      configured: { datasourceUid: string; metricsDatasourceUid: string | null; logsTransport: string };
      logs: Array<{ uid: string | null; name: string; usable: boolean; isDefault: boolean }>;
      metrics: Array<{ uid: string | null; isDefault: boolean }>;
      other: Array<{ uid: string | null; usable: boolean }>;
    };
    assert.deepEqual(data.configured, {
      datasourceUid: 'logs-[скрыто]-main',
      metricsDatasourceUid: 'metrics-[скрыто]',
      logsTransport: 'plugin',
    });
    assert.equal(data.logs.length, 2);
    assert.equal(data.logs[0]?.uid, 'logs-short');
    assert.equal(data.logs[1]?.uid, 'logs-[скрыто]');
    assert.equal(data.metrics.length, 1);
    assert.equal(data.metrics[0]?.isDefault, true);
    assert.equal(data.other.length, 1);
    assert.equal(data.other[0]?.uid, null);
    assert.equal(data.other[0]?.usable, false);
    assert.deepEqual(response.summary, { totalCount: 4, logsCount: 2, metricsCount: 1, otherCount: 1 });
    assert.ok(!JSON.stringify(response).includes('synthetic-secret-password'));
  } finally {
    globalThis.fetch = original;
  }
});

test('v2 требует версию и словарь, отвергает черновую схему, пустой SSH и прямой прокси MongoDB', () => {
  for (const raw of [
    { connections: {} },
    { schemaVersion: 2 },
    ...[
      { kind: 'ssh' },
      { kind: 'mongodb', sshServer: 'old' },
      { kind: 'grafana', ssh: {} },
      { kind: 'mongodb', uri: 'mongodb://db.invalid/?%70roxyHost=proxy.invalid' },
      { kind: 'mongodb', uri: 'mongodb://db.invalid/?PROXYPORT=1080' },
    ].map((db) => ({ schemaVersion: 2, connections: { db } })),
  ])
    assert.throws(() => parseProfile(raw, 'main', 'p', 'c'), { errorClass: 'config_invalid' });
});

test('дубликаты JSON учитывают вложенность и Unicode без раскрытия ключей', () => {
  const setup = setupProfile({ grafana: {} });
  for (const text of [
    '{"hidden":1,"hidden":2}',
    '{"a":[{"hidden":1,"\\u0068idden":2}]}',
    '{"b":{"hidden":"{\\"other\\"}","x":{},"hidden":3}}',
  ]) {
    writeFileSync(setup.credentialsPath, text);
    assert.equal(inspectGrafanaCredentials(setup.credentialsPath).info.problem, 'invalid_json');
    writeFileSync(setup.profilePath, text);
    assert.throws(
      () => runConfigShow(setup.rootPath),
      (e: ToolError) => e.errorClass === 'config_invalid' && !e.message.includes('hidden'),
    );
  }
  writeFileSync(setup.credentialsPath, '[{"x":1,"x":2}]');
  assert.equal(inspectGrafanaCredentials(setup.credentialsPath).info.problem, 'not_object');
  writeFileSync(setup.credentialsPath, '{"kind":"token","token":"ok","a":{"x":1},"b":{"x":2}}');
  assert.equal(inspectGrafanaCredentials(setup.credentialsPath).info.state, 'valid');
});

test('плоская Grafana не подменяет другое имя и повреждённую запись', () => {
  const setup = setupProfile({});
  for (const entry of [{ other: { kind: 'token', token: 'hidden' } }, { main: null }, { main: {} }]) {
    writeFileSync(
      setup.credentialsPath,
      JSON.stringify({ kind: 'basic', login: 'user', password: 'hidden', ...entry }),
    );
    assert.throws(() => readCredentials(setup.credentialsPath, 'http://example.invalid', 'fixture', 'main'), {
      errorClass: 'credentials_incomplete',
    });
  }
});

test('credentials v2 строго проверяет корень и версию без отката к v1 и утечки ключей', () => {
  const setup = setupProfile({
    schemaVersion: 2,
    connections: {
      grafana: { kind: 'grafana', baseUrl: 'https://grafana.example.invalid' },
      db: { kind: 'mongodb', uri: 'mongodb://db.example.invalid:27017', defaultDatabase: 'app' },
    },
  });
  const badRoots = [
    { schemaVersion: 2, kind: 'token', token: 'synthetic-secret', connections: {} },
    { schemaVersion: 2, ssh: { passphrase: 'synthetic-secret' }, connections: {} },
    { schemaVersion: 2, connections: {}, 'synthetic-leaked-key': 'synthetic-secret' },
    { schemaVersion: 2 },
    { schemaVersion: 3, connections: {} },
  ];
  for (const raw of badRoots) {
    writeFileSync(setup.credentialsPath, JSON.stringify(raw));
    assert.throws(
      () => readCredentials(setup.credentialsPath, 'https://grafana.example.invalid', 'main', 'grafana', 2),
      (error: ToolError) =>
        error.errorClass === 'credentials_incomplete' &&
        !error.message.includes('synthetic-secret') &&
        !error.message.includes('synthetic-leaked-key'),
    );
    const shown = runConfigShow(setup.rootPath);
    const data = shown.data as {
      connections: { db: { credentialsState?: string } };
      warnings: Array<{ code: string }>;
    };
    assert.equal(data.connections.db.credentialsState, 'invalid');
    assert.ok(data.warnings.some((item) => item.code === 'credentials_invalid'));
  }
  const listed = runConfigProfiles(setup.rootPath);
  const profile = (
    listed.data as { profiles: Array<{ grafanaCredentials: { state: string }; warnings: Array<{ code: string }> }> }
  ).profiles[0];
  assert.equal(profile?.grafanaCredentials.state, 'invalid');
  assert.ok(profile?.warnings.some((item) => item.code === 'credentials_invalid'));
});

test('credentials v2 отклоняет профиль v1, не ломается на чужих записях и распознаёт коллизии v1', () => {
  const v1 = setupProfile(
    { grafana: { baseUrl: 'https://grafana.example.invalid' } },
    { schemaVersion: 2, connections: { grafana: { kind: 'token', token: 't' } } },
  );
  assert.throws(() => readCredentials(v1.credentialsPath, 'https://grafana.example.invalid', 'main', null, 1), {
    errorClass: 'credentials_incomplete',
  });
  const v1Listed = runConfigProfiles(v1.rootPath);
  const v1Info = (v1Listed.data as { profiles: Array<{ grafanaCredentials: { problem: string } }> }).profiles[0];
  assert.equal(v1Info?.grafanaCredentials.problem, 'v2_requires_v2_profile');

  const collision = setupProfile(
    {
      grafana: { baseUrl: 'https://grafana.example.invalid' },
      servers: {
        schemaVersion: { kind: 'ssh', host: 'ssh.example.invalid', username: 'u', privateKeyPath: './id' },
        connections: { kind: 'mongodb', uri: 'mongodb://db.example.invalid:27017', sshServer: 'schemaVersion' },
      },
    },
    {
      kind: 'token',
      token: 'synthetic-token',
      schemaVersion: { passphrase: 'synthetic-pass' },
      connections: { username: 'u', password: 'p' },
    },
  );
  const collShow = runConfigShow(collision.rootPath);
  const collData = collShow.data as {
    grafanaCredentials: { state: string };
    servers: { schemaVersion: { secrets: { passphrase: { set: boolean } } } };
  };
  assert.equal(collData.grafanaCredentials.state, 'valid');
  assert.equal(collData.servers.schemaVersion.secrets.passphrase.set, true);

  const explicitV1Setup = setupProfile(
    {
      grafana: { baseUrl: 'https://grafana.example.invalid' },
      servers: {
        bastion: { kind: 'ssh', host: 'ssh.example.invalid', username: 'u', privateKeyPath: './id' },
        connections: { kind: 'mongodb', uri: 'mongodb://db.example.invalid:27017', sshServer: 'bastion' },
      },
    },
    { schemaVersion: 1, kind: 'token', token: 't', connections: { username: 'u', password: 'p' } },
  );
  const explicitV1 = runConfigShow(explicitV1Setup.rootPath);
  const explicitData = explicitV1.data as {
    servers: { connections: { secrets: { username: { set: boolean } } } };
    warnings: unknown[];
  };
  assert.equal(explicitData.servers.connections.secrets.username.set, true);
  assert.deepEqual(explicitData.warnings, []);

  const shared = setupProfile(
    { schemaVersion: 2, connections: { g: { kind: 'grafana', baseUrl: 'https://grafana.example.invalid' } } },
    {
      schemaVersion: 2,
      connections: {
        g: { kind: 'token', token: 'synthetic-token' },
        otherProfileDb: { username: 'other', password: 'synthetic-other-password' },
      },
    },
  );
  assert.equal(inspectGrafanaCredentials(shared.credentialsPath, 'g', 2).info.state, 'valid');
});

test('credentials v2 трактует пустые строки как незаданные, бережёт пробелы и отклоняет неполную пару MongoDB', () => {
  const emptySetup = setupProfile(
    {
      schemaVersion: 2,
      connections: {
        grafana: { kind: 'grafana', baseUrl: 'https://grafana.example.invalid' },
        db: {
          kind: 'mongodb',
          uri: 'mongodb://db.example.invalid:27017',
          defaultDatabase: 'app',
          ssh: { host: 'ssh.example.invalid', username: 'u', privateKeyPath: './id' },
        },
      },
    },
    { schemaVersion: 2, connections: { db: { username: '', password: '', ssh: { passphrase: '' } } } },
  );
  const shown = runConfigShow(emptySetup.rootPath);
  const data = shown.data as {
    grafana: { credentials: string };
    connections: {
      db: {
        secrets: { username: { set: boolean }; password: { set: boolean } };
        ssh: { secrets: { passphrase: { set: boolean } } };
      };
    };
  };
  assert.equal(data.grafana.credentials, 'empty');
  assert.equal(data.connections.db.secrets.username.set, false);
  assert.equal(data.connections.db.secrets.password.set, false);
  assert.equal(data.connections.db.ssh.secrets.passphrase.set, false);

  writeFileSync(
    emptySetup.credentialsPath,
    JSON.stringify({ schemaVersion: 2, connections: { db: { username: '  ', password: '  ' } } }),
  );
  const spaced = runConfigShow(emptySetup.rootPath);
  const spacedDb = (spaced.data as { connections: { db: { secrets: { username: { set: boolean } } } } }).connections.db;
  assert.equal(spacedDb.secrets.username.set, true);

  for (const partial of [
    { username: '', password: 'secret' },
    { username: 'user', password: '' },
  ]) {
    writeFileSync(emptySetup.credentialsPath, JSON.stringify({ schemaVersion: 2, connections: { db: partial } }));
    const { schemaVersion, record } = selectConnectionSecrets(
      readJsonSnapshot(emptySetup.credentialsPath),
      emptySetup.credentialsPath,
      'db',
      'main',
      'mongodb',
    );
    assert.throws(
      () => assertMongoUsernameForPassword(record, emptySetup.credentialsPath, 'db', 'main', schemaVersion),
      {
        errorClass: 'credentials_incomplete',
      },
    );
    const diag = runConfigShow(emptySetup.rootPath);
    const diagData = diag.data as {
      connections: { db: { credentialsState?: string } };
      warnings: Array<{ code: string }>;
    };
    assert.equal(diagData.connections.db.credentialsState, 'invalid');
    assert.ok(diagData.warnings.some((item) => item.code === 'credentials_invalid'));
  }
});

test('изоляция диагностики: отдельный grafana credentialsFile, профиль без Grafana и k8s без ssh', () => {
  const k8sOnly = setupProfile({ schemaVersion: 2, connections: { k: { kind: 'kubernetes' } } });
  writeFileSync(k8sOnly.credentialsPath, '{broken json');
  assert.equal(runConfigShow(k8sOnly.rootPath).ok, true);

  const mongoOnly = setupProfile({
    schemaVersion: 2,
    connections: { db: { kind: 'mongodb', uri: 'mongodb://db.example.invalid:27017', defaultDatabase: 'app' } },
  });
  writeFileSync(mongoOnly.credentialsPath, '{broken json');
  const mongoListed = runConfigProfiles(mongoOnly.rootPath);
  const mongoWarnings = (mongoListed.data as { profiles: Array<{ warnings: Array<{ code: string }> }> }).profiles[0]
    ?.warnings;
  assert.ok(mongoWarnings?.some((item) => item.code === 'credentials_invalid'));

  const grafanaCredsPath = join(sandbox(), 'grafana-creds.json');
  writeFileSync(
    grafanaCredsPath,
    JSON.stringify({ schemaVersion: 2, connections: { g: { kind: 'token', token: 'synthetic-token' } } }),
  );
  const isolated = setupProfile({
    schemaVersion: 2,
    connections: {
      g: { kind: 'grafana', baseUrl: 'https://grafana.example.invalid', credentialsFile: grafanaCredsPath },
      db: { kind: 'mongodb', uri: 'mongodb://db.example.invalid:27017', defaultDatabase: 'app' },
    },
  });
  writeFileSync(isolated.credentialsPath, '{broken mongo creds');
  const isoShow = runConfigShow(isolated.rootPath);
  const isoData = isoShow.data as {
    grafanaCredentials: { state: string };
    connections: { db: { credentialsState?: string } };
    warnings: Array<{ code: string }>;
  };
  assert.equal(isoData.grafanaCredentials.state, 'valid');
  assert.equal(isoData.connections.db.credentialsState, 'invalid');
  assert.ok(isoData.warnings.some((item) => item.code === 'credentials_invalid'));

  const partialGrafana = setupProfile(
    {
      schemaVersion: 2,
      connections: {
        g: {
          kind: 'grafana',
          baseUrl: 'https://grafana.example.invalid',
          ssh: { host: 'ssh.example.invalid', username: 'u', privateKeyPath: './id' },
        },
      },
    },
    { schemaVersion: 2, connections: { g: { kind: 'basic', login: 'ro', ssh: { passphrase: 'synthetic-pass' } } } },
  );
  const shown = runConfigShow(partialGrafana.rootPath);
  const data = shown.data as {
    grafanaCredentials: { state: string; problem: string };
    connections: { g: { ssh: { secrets: { passphrase: { set: boolean; source: string } } } } };
  };
  assert.equal(data.grafanaCredentials.state, 'incomplete');
  assert.equal(data.grafanaCredentials.problem, 'missing_password');
  assert.deepEqual(data.connections.g.ssh.secrets.passphrase, { set: true, source: 'file' });
});
