import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test, vi } from 'vitest';
import { runConfigProfiles, runConfigShow } from '../src/commands/config.ts';
import { runConfigInit } from '../src/commands/configInit.ts';
import { resolveConfigPath } from '../src/config.ts';
import { inspectGrafanaCredentials, readCredentials, readServerCredentials } from '../src/credentials.ts';
import { ToolError } from '../src/errors.ts';
import { buildProfileTemplate, parseProfile } from '../src/profile.ts';
import { parseServers } from '../src/profileServers.ts';
import { renderHuman } from '../src/response.ts';

const dirs: string[] = [];

function sandbox(): string {
  const dir = mkdtempSync(join(tmpdir(), 'tt-stand-cfgdiag-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setupProfile(
  profileJson: Record<string, unknown>,
  credentialsContent?: string | Buffer,
  rootJson: Record<string, unknown> = { defaultProfile: 'main' },
) {
  const dir = sandbox();
  const rootPath = join(dir, 'config.json');
  const profileDir = join(dir, 'profiles', 'main');
  mkdirSync(profileDir, { recursive: true });
  writeFileSync(rootPath, JSON.stringify(rootJson));
  const profilePath = join(profileDir, 'profile.json');
  writeFileSync(profilePath, JSON.stringify(profileJson));
  const credentialsPath = join(profileDir, 'credentials.json');
  if (credentialsContent !== undefined) writeFileSync(credentialsPath, credentialsContent);
  return { dir, rootPath, profileDir, profilePath, credentialsPath };
}

test('матрица состояний grafanaCredentials различает все 16 случаев без утечки секретов', () => {
  const dir = sandbox();
  const file = (name: string, content: string | Buffer): string => {
    const target = join(dir, name);
    writeFileSync(target, content);
    return target;
  };

  assert.deepEqual(inspectGrafanaCredentials(join(dir, 'missing.json')), {
    ok: false,
    fileState: 'missing',
    info: {
      state: 'missing',
      kind: null,
      loginSet: false,
      passwordSet: false,
      tokenSet: false,
      problem: 'file_missing',
    },
  });

  const directoryTarget = join(dir, 'dir-as-creds');
  mkdirSync(directoryTarget);
  const dirCheck = inspectGrafanaCredentials(directoryTarget);
  assert.equal(dirCheck.ok, false);
  assert.equal(dirCheck.info.state, 'unreadable');
  assert.equal(dirCheck.info.problem, 'not_regular_file');

  const cases: Array<[string, string | Buffer, string, string | null, string | null, boolean, boolean, boolean]> = [
    ['empty.json', '', 'empty', null, 'file_empty', false, false, false],
    ['lf.json', '\n', 'empty', null, 'file_blank', false, false, false],
    ['crlf.json', '  \r\n\t ', 'empty', null, 'file_blank', false, false, false],
    ['bom.json', '\uFEFF', 'empty', null, 'file_blank', false, false, false],
    [
      'bad-utf8.json',
      Buffer.from([0x7b, 0x22, 0x6b, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]),
      'invalid',
      null,
      'invalid_utf8',
      false,
      false,
      false,
    ],
    [
      'bad-json.json',
      '{"kind":"basic","password":"synthetic-secret"',
      'invalid',
      null,
      'invalid_json',
      false,
      false,
      false,
    ],
    ['array.json', '[]', 'invalid', null, 'not_object', false, false, false],
    ['null.json', 'null', 'invalid', null, 'not_object', false, false, false],
    ['empty-obj.json', '{}', 'not_configured', null, 'missing_kind', false, false, false],
    [
      'mongo-only.json',
      JSON.stringify({ db: { username: 'u', password: 'synthetic-password' } }),
      'not_configured',
      null,
      'missing_kind',
      false,
      false,
      false,
    ],
    [
      'unknown-kind.json',
      JSON.stringify({ kind: 'synthetic-secret-kind' }),
      'invalid',
      null,
      'unknown_kind',
      false,
      false,
      false,
    ],
    [
      'basic-empty.json',
      JSON.stringify({ kind: 'basic' }),
      'incomplete',
      'basic',
      'missing_login_and_password',
      false,
      false,
      false,
    ],
    [
      'basic-no-pass.json',
      JSON.stringify({ kind: 'basic', login: 'ro' }),
      'incomplete',
      'basic',
      'missing_password',
      true,
      false,
      false,
    ],
    [
      'basic-no-login.json',
      JSON.stringify({ kind: 'basic', password: 'p' }),
      'incomplete',
      'basic',
      'missing_login',
      false,
      true,
      false,
    ],
    [
      'token-empty.json',
      JSON.stringify({ kind: 'token', token: '' }),
      'incomplete',
      'token',
      'missing_token',
      false,
      false,
      false,
    ],
    [
      'basic-extra.json',
      JSON.stringify({ kind: 'basic', login: 'ro', password: 'p', extra: 1 }),
      'valid',
      'basic',
      null,
      true,
      true,
      false,
    ],
    [
      'token-hybrid.json',
      JSON.stringify({ kind: 'token', token: 't', db: { password: 'p' } }),
      'valid',
      'token',
      null,
      false,
      false,
      true,
    ],
  ];

  for (const [name, content, state, kind, problem, loginSet, passwordSet, tokenSet] of cases) {
    const target = file(name, content);
    const inspection = inspectGrafanaCredentials(target);
    assert.deepEqual(inspection.info, { state, kind, loginSet, passwordSet, tokenSet, problem }, name);
    const serialized = JSON.stringify(inspection.info);
    assert.ok(!serialized.includes('synthetic-secret'), name);
    assert.ok(!serialized.includes('synthetic-password'), name);
  }
});

test('config --json сохраняет legacy credentials и добавляет честный grafanaCredentials и полный fieldSources', () => {
  const s = setupProfile(
    {
      description: 'synthetic-description',
      grafana: { baseUrl: 'https://grafana.example.invalid', logsTransport: 'auto' },
      kubernetes: { context: 'ctx-a' },
      servers: {
        ssh: { kind: 'ssh', host: 'ssh.example.invalid', username: 'ops@example.invalid', privateKeyPath: './id' },
        db: { kind: 'mongodb', uri: 'mongodb://db.example.invalid:27017/app', sshServer: 'ssh' },
      },
    },
    JSON.stringify({ db: { password: 'synthetic-mongo-password' } }),
  );
  const res = runConfigShow(s.rootPath);
  assert.equal(res.ok, true);
  assert.equal(res.incomplete, false);
  const data = res.data as {
    grafana: { credentials: string; logsTransport: string };
    grafanaCredentials: { state: string; problem: string };
    fields: Record<string, { value: unknown; source: string }>;
    servers: { ssh: { fields: { username: { value: string } } } };
    warnings: unknown[];
  };
  assert.equal(data.grafana.credentials, 'filled');
  assert.deepEqual(data.grafanaCredentials, {
    state: 'not_configured',
    kind: null,
    loginSet: false,
    passwordSet: false,
    tokenSet: false,
    problem: 'missing_kind',
  });
  assert.deepEqual(data.fields['grafana.baseUrl'], { value: 'https://grafana.example.invalid', source: 'file' });
  assert.deepEqual(data.fields['grafana.logsTransport'], { value: 'auto', source: 'file' });
  assert.deepEqual(data.fields['grafana.timeoutSeconds'], { value: null, source: 'default' });
  assert.deepEqual(data.fields['grafana.datasourceUid'], { value: null, source: 'default' });
  assert.deepEqual(data.fields['grafana.metricsDatasourceUid'], { value: null, source: 'default' });
  assert.deepEqual(data.fields['grafana.credentialsFile'], { value: s.credentialsPath, source: 'default' });
  assert.deepEqual(data.fields['kubernetes.kubeconfig'], { value: null, source: 'default' });
  assert.deepEqual(data.fields['kubernetes.context'], { value: 'ctx-a', source: 'file' });
  assert.equal(Object.hasOwn(data.fields, 'description'), false);
  assert.equal(data.servers.ssh.fields.username.value, 'ops@example.invalid');
  assert.deepEqual(data.warnings, []);
  assert.ok(!JSON.stringify(res).includes('synthetic-mongo-password'));
});

test('legacy root пересчитывает fieldSources после подстановки .grafana-ro', () => {
  const dir = sandbox();
  vi.stubEnv('HOME', dir);
  vi.stubEnv('USERPROFILE', dir);
  const rootPath = join(dir, 'config.json');
  writeFileSync(rootPath, JSON.stringify({ grafana: { baseUrl: 'https://g.example.invalid' } }));
  const res = runConfigShow(rootPath);
  const data = res.data as { fields: Record<string, { value: unknown; source: string }>; warnings: unknown[] };
  assert.equal(data.fields['grafana.credentialsFile']?.value, join(dir, '.tt-stand', '.grafana-ro'));
  assert.equal(data.fields['grafana.credentialsFile']?.source, 'default');
  assert.deepEqual(data.fields['grafana.logsTransport'], { value: 'auto', source: 'default' });
  assert.deepEqual(data.fields['kubernetes.kubeconfig'], { value: null, source: 'default' });
  assert.deepEqual(data.warnings, []);
});

test('Shape B warnings подсказывают опечатки, скрывают произвольные ключи и не меняют incomplete', () => {
  const s = setupProfile(
    {
      description: 'silent-description',
      mongodb: { uri: 'ignored-secret' },
      secretCustomKey: 'secret-value',
      grafana: { datasourceUID: 'ds-a', url: 'https://g.example.invalid', custom_secret_token: 'val' },
      kubernetes: { kubeConfig: '~/.kube/config' },
      journal: { dir: './j' },
    },
    JSON.stringify({ kind: 'token', token: 'synthetic-token' }),
    { defaultProfile: 'main', profile: 'ignored', bindings: {}, extra: 1, badRootKey: 'x', default_profile: 'main' },
  );
  mkdirSync(join(s.dir, 'profiles', 'empty-dir'));
  const shown = runConfigShow(s.rootPath);
  assert.equal(shown.incomplete, false);
  const shownData = shown.data as {
    warnings: Array<{ code: string; location: string; field: string | null; suggestion: string | null }>;
  };
  const serialized = JSON.stringify(shownData.warnings);
  assert.ok(!serialized.includes('secretCustomKey'));
  assert.ok(!serialized.includes('custom_secret_token'));
  assert.ok(!serialized.includes('badRootKey'));
  assert.ok(!serialized.includes('ignored-secret'));
  assert.deepEqual(shownData.warnings, [
    { code: 'unknown_field', location: 'root', field: 'default_profile', suggestion: 'defaultProfile' },
    { code: 'unknown_field', location: 'root', field: null, suggestion: null },
    { code: 'unknown_field', location: 'profile', field: 'mongodb', suggestion: 'servers' },
    { code: 'unknown_field', location: 'profile', field: null, suggestion: null },
    { code: 'unknown_field', location: 'grafana', field: 'datasourceUID', suggestion: 'grafana.datasourceUid' },
    { code: 'unknown_field', location: 'grafana', field: 'url', suggestion: 'grafana.baseUrl' },
    { code: 'unknown_field', location: 'grafana', field: null, suggestion: null },
    { code: 'unknown_field', location: 'kubernetes', field: 'kubeConfig', suggestion: 'kubernetes.kubeconfig' },
    { code: 'unknown_field', location: 'journal', field: 'dir', suggestion: 'journal.directory' },
  ]);
  assert.deepEqual(shown.summary, { warningCount: 9 });

  const listed = runConfigProfiles(s.rootPath);
  assert.equal(listed.incomplete, false);
  const listSummary = listed.summary as { profileCount: number; warningCount: number };
  assert.equal(listSummary.profileCount, 2);
  assert.equal(listSummary.warningCount, 10);
  const listData = listed.data as {
    profiles: Array<{ name: string; warningCount: number; warnings: Array<{ code: string }> }>;
  };
  const emptyProfile = listData.profiles.find((item) => item.name === 'empty-dir');
  assert.equal(emptyProfile?.warningCount, 1);
  assert.equal(emptyProfile?.warnings[0]?.code, 'profile_document_missing');
});

test('publicUrl скрывает userinfo и секретные query/fragment во всех обходных формах', () => {
  const secret = 'synthetic-url-secret';
  const badUrls = [
    `//synthetic-user:${secret}@grafana.example.invalid/`,
    `synthetic-user:${secret}@grafana.example.invalid`,
    `ht\ttps://synthetic-user:${secret}@grafana.example.invalid/`,
    `https://grafana.example.invalid/?token=${secret}`,
    `https://grafana.example.invalid/?t\token=${secret}`,
    `https://grafana.example.invalid/?appName=ok?x&token=${secret}`,
    `https://grafana.example.invalid/#?password=${secret}`,
    `bad?authorization=${secret}`,
    `bad?proxypass\tword=${secret}`,
    `bad?pwd=${secret}`,
  ];
  for (const baseUrl of badUrls) {
    const s = setupProfile({ grafana: { baseUrl } });
    const result = runConfigShow(s.rootPath);
    const json = JSON.stringify(result);
    assert.ok(!json.includes(secret), baseUrl);
    assert.ok(!json.includes('synthetic-user'), baseUrl);
  }
});

test('profileCredentials не раскрывает имя произвольного неизвестного ключа', () => {
  const dir = sandbox();
  const path = join(dir, 'credentials.json');
  writeFileSync(path, JSON.stringify({ db: { 'synthetic-secret-key': 'value' } }));
  assert.throws(
    () => readServerCredentials(path, 'db', 'main', 'mongodb'),
    (error: ToolError) =>
      error.errorClass === 'credentials_incomplete' &&
      !error.message.includes('synthetic-secret-key') &&
      error.message.includes('username') &&
      error.message.includes('password'),
  );
});

test('servers отклоняет собственные ключи __proto__, constructor и prototype', () => {
  const path = join(sandbox(), 'profile.json');
  for (const name of ['__proto__', 'constructor', 'prototype']) {
    const raw = JSON.parse(`{"${name}":{"kind":"ssh"}}`);
    assert.throws(() => parseServers(raw, path), { errorClass: 'config_invalid' });
  }
});

test('grafana.timeoutSeconds и UID валидируют верхний предел и суррогаты Unicode', () => {
  const path = join(sandbox(), 'profile.json');
  const creds = join(sandbox(), 'credentials.json');
  assert.throws(
    () => parseProfile({ grafana: { timeoutSeconds: 2_147_483.648 } }, 'broken', path, creds),
    (error: ToolError) => error.errorClass === 'config_invalid' && /grafana\.timeoutSeconds/.test(error.message),
  );
  assert.throws(
    () => parseProfile({ grafana: { datasourceUid: '\uD800' } }, 'broken', path, creds),
    (error: ToolError) => error.errorClass === 'config_invalid' && /grafana\.datasourceUid/.test(error.message),
  );
  assert.throws(
    () => parseProfile({ grafana: { metricsDatasourceUid: '\uDC00' } }, 'broken', path, creds),
    (error: ToolError) => error.errorClass === 'config_invalid' && /grafana\.metricsDatasourceUid/.test(error.message),
  );
});

test('явный пустой --config "" отклоняется классом config_invalid', () => {
  assert.throws(() => resolveConfigPath(''), { errorClass: 'config_invalid' });
  assert.throws(() => resolveConfigPath('   '), { errorClass: 'config_invalid' });
});

test('config init пишет v2 с logsTransport: auto, бережёт соседний каталог и выводит hint в --human', async () => {
  const sibling = `${homedir()}-other`;
  const template = JSON.parse(buildProfileTemplate(sibling)) as {
    schemaVersion: number;
    connections: { grafana: { logsTransport: string } };
    journal: { directory: string };
  };
  assert.equal(template.schemaVersion, 2);
  assert.equal(template.connections.grafana.logsTransport, 'auto');
  assert.ok(!template.journal.directory.startsWith('~-other'));

  const dir = sandbox();
  const rootPath = join(dir, 'config.json');
  const response = await runConfigInit(rootPath, false);
  const written = JSON.parse(readFileSync(join(dir, 'profiles', 'default', 'profile.json'), 'utf8')) as {
    schemaVersion: number;
    connections: { grafana: { logsTransport: string } };
  };
  assert.equal(written.schemaVersion, 2);
  assert.equal(written.connections.grafana.logsTransport, 'auto');
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'profiles', 'default', 'credentials.json'), 'utf8')), {
    schemaVersion: 2,
    connections: {},
  });
  const human = renderHuman(response);
  assert.match(human, /Подсказка: .*connections\.grafana\.baseUrl.*config --json.*datasources/u);
});

test('валидный credentials.json без baseUrl по-прежнему даёт profile_incomplete', () => {
  const dir = sandbox();
  const credsPath = join(dir, 'credentials.json');
  writeFileSync(credsPath, JSON.stringify({ kind: 'token', token: 'synthetic-token' }));
  assert.equal(inspectGrafanaCredentials(credsPath).info.state, 'valid');
  assert.throws(() => readCredentials(credsPath, null, 'main'), { errorClass: 'profile_incomplete' });
});

test('knownHostsPath по умолчанию раскрывается от тильды как и явно заданный путь', () => {
  const path = join(sandbox(), 'profile.json');
  const parsed = parseServers({ ssh: { kind: 'ssh' } }, path);
  const server = parsed.servers.ssh;
  assert.ok(server?.kind === 'ssh');
  assert.equal(server.knownHostsPath, join(homedir(), '.ssh', 'known_hosts'));
  assert.equal(parsed.sources.ssh?.knownHostsPath?.source, 'default');
});
