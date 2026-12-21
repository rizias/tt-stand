import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { beforeEach, expect, test, vi } from 'vitest';
import { BatchFiles } from '../src/batch/files.ts';
import { runBatchCommand } from '../src/batch/run.ts';
import { dispatchLogs } from '../src/cli/dispatch.ts';
import { runConfigShow } from '../src/commands/config.ts';
import { runDatasourcesCommand } from '../src/commands/datasources.ts';
import { profileTransport } from '../src/grafanaTransport.ts';
import { resolveActiveProfile } from '../src/profiles.ts';
import { listen, passphrase, sshFixture, token } from './fixtures/sshFixture.ts';
import { homeEnv, tt } from './ttRunner.ts';

let bridge: Awaited<ReturnType<typeof sshFixture>>;
let config: string;
let baseUrl: string;
let hits: string[];
let fail: boolean;
let hang: boolean;
let empty: boolean;

function profile(overrides: Record<string, unknown> = {}, secret = passphrase) {
  const dir = join(bridge.dir, 'profiles', 'main');
  const credentialsFile = join(dir, 'access.json');
  mkdirSync(dir, { recursive: true });
  writeFileSync(config, '{}');
  writeFileSync(credentialsFile, JSON.stringify({ monitor: { kind: 'token', token, ssh: { passphrase: secret } } }));
  writeFileSync(
    join(dir, 'profile.json'),
    JSON.stringify({
      schemaVersion: 2,
      connections: {
        monitor: {
          kind: 'grafana',
          baseUrl,
          credentialsFile,
          ssh: bridge.ssh,
          ...overrides,
        },
      },
    }),
  );
  return resolveActiveProfile(config, null);
}

beforeEach(async () => {
  bridge = await sshFixture();
  config = join(bridge.dir, 'config.json');
  hits = [];
  fail = false;
  hang = false;
  empty = false;
  const server = createServer((req, res) => {
    const path = req.url!;
    hits.push(path);
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401).end();
      return;
    }
    if (fail) {
      res.writeHead(500).end(`${passphrase} ${token}`);
      return;
    }
    if (path === '/api/datasources') {
      res.writeHead(302, { Location: '/catalog' }).end();
      return;
    }
    if (path === '/catalog') {
      res.setHeader('Content-Encoding', 'gzip');
      res.end(
        gzipSync(
          JSON.stringify(
            empty
              ? []
              : [
                  { type: 'victoriametrics-logs-datasource', uid: 'logs' },
                  { type: 'prometheus', uid: 'metrics' },
                ],
          ),
        ),
      );
      return;
    }
    if (path.includes('logsql') || path.endsWith('/export/logs')) {
      res.setHeader('Content-Type', 'application/x-ndjson');
      res.write('{"_msg":"first"}\n{"_msg":"sec');
      if (!hang) res.end('ond"}\n');
      return;
    }
    res.setHeader('Content-Encoding', 'br');
    res.end(brotliCompressSync(JSON.stringify({ status: 'success', data: { resultType: 'matrix', result: [] } })));
  });
  const port = await listen(server);
  baseUrl = `http://remote.invalid:${port}`;
  return async () => {
    vi.restoreAllMocks();
    server.closeAllConnections();
    server.close();
    await bridge.close();
  };
});

const period = { start: '-1h', end: 'now' };
test('Grafana через SSH разрешает имя на сервере и читает 302 и gzip с секретами из credentialsFile', async () => {
  const response = await runDatasourcesCommand(profile());
  expect(response.summary).toMatchObject({ totalCount: 2 });
  expect(bridge.forwarded.every((host) => host === 'remote.invalid')).toBe(true);
  expect(hits).toEqual(['/api/datasources', '/catalog']);
  const shown = runConfigShow(config);
  expect(shown.data).toMatchObject({
    connections: { monitor: { ssh: { secrets: { passphrase: { set: true, source: 'file' } } } } },
  });
  expect(JSON.stringify(shown)).not.toContain(passphrase);
  await bridge.idle();
});

test.each(['proxy', 'plugin'])('logs query читает NDJSON по частям через %s', async (logsTransport) => {
  const response = await dispatchLogs('query', { ...period, query: '*' }, () => profile({ logsTransport }));
  expect(response.data).toMatchObject([{ record: { _msg: 'first' } }, { record: { _msg: 'second' } }]);
  expect(hits.at(-1)).toContain(logsTransport === 'plugin' ? '/resources/export/logs' : '/select/logsql/query');
  await bridge.idle();
});

test('таймаут тела сохраняет записи и закрывает туннель, ошибка выбора источника тоже', async () => {
  hang = true;
  const p = profile({ timeoutSeconds: 1, datasourceUid: 'logs' });
  await expect(dispatchLogs('query', { ...period, query: '*' }, () => p)).resolves.toMatchObject({
    ok: false,
    incomplete: true,
    errorClass: 'timeout_client',
    data: [{ record: { _msg: 'first' } }],
  });
  await bridge.idle();
  empty = true;
  await expect(dispatchLogs('query', { ...period, query: '*' }, () => profile())).rejects.toMatchObject({
    errorClass: 'datasource_not_found',
  });
  await bridge.idle();
}, 10000);

test('отказ одного forwardOut не закрывает SSH для следующего запроса', async () => {
  const transport = profileTransport(profile());
  try {
    bridge.policy.deny = true;
    await expect(transport.send('GET', baseUrl + '/catalog', null)).rejects.toMatchObject({
      errorClass: 'ssh_connection_failed',
    });
    bridge.policy.deny = false;
    const sent = await transport.sendOk('GET', baseUrl + '/catalog', null);
    try {
      expect(await sent.response.text()).toContain('prometheus');
    } finally {
      sent.done();
    }
    expect(bridge.opened()).toBe(1);
  } finally {
    await transport.close();
  }
  await bridge.idle();
});

function batch() {
  const file = join(bridge.dir, 'batch.json');
  const out = join(bridge.dir, 'out');
  writeFileSync(
    file,
    JSON.stringify({
      version: 1,
      goal: 'Проверка',
      requests: [
        { id: 'm', why: 'Ряды', argv: ['metrics', 'query', '--query', 'up'] },
        { id: 'l', why: 'Логи', argv: ['logs', 'query', '--query', '*'] },
        { id: 'x', why: 'Другой источник', argv: ['logs', 'query', '--query', '*', '--datasource-uid', 'other'] },
      ],
    }),
  );
  return { file, out, ...period };
}

test('batch читает br, метрики и логи из нескольких источников через одно соединение', async () => {
  const result = await runBatchCommand(batch(), () => profile());
  expect(result.summary).toMatchObject({ successful: 3 });
  expect(hits.some((path) => path.includes('/query_range'))).toBe(true);
  expect(bridge.opened()).toBe(1);
  await bridge.idle();
});

test('ошибка записи batch закрывает туннель', async () => {
  vi.spyOn(BatchFiles.prototype, 'writeResponse').mockImplementationOnce(() => {
    throw new Error('нет места');
  });
  const result = await runBatchCommand(batch(), () => profile());
  expect(result.errorClass).toBe('output_write_failed');
  expect(bridge.opened()).toBe(1);
  await bridge.idle();
});

test('ответ, журнал и след batch не содержат отражённых секретов', async () => {
  fail = true;
  profile();
  const { file, out } = batch();
  const result = await tt(
    ['batch', '--file', file, '--out', out, '--start', '-1h', '--end', 'now', '--config', config],
    homeEnv(bridge.dir),
  );
  const parsed = JSON.parse(result.stdout);
  expect(parsed.errorClass).toBe('upstream_error');
  const artifacts = readdirSync(out, { recursive: true, withFileTypes: true })
    .filter((item) => item.isFile())
    .map((item) => readFileSync(join(item.parentPath, item.name), 'utf8'));
  const all = [...artifacts, readFileSync(parsed.echo.journal, 'utf8'), result.stdout, result.stderr].join('');
  expect(all).not.toContain(passphrase);
  expect(all).not.toContain(token);
  await bridge.idle();
}, 15000);

test('ошибки SSH не переключают Grafana на доступный напрямую сервер', async () => {
  const direct = baseUrl.replace('remote.invalid', '127.0.0.1');
  const wrong = join(bridge.dir, 'wrong');
  writeFileSync(wrong, '');
  for (const [ssh, errorClass, secret] of [
    [{ ...bridge.ssh, knownHostsPath: wrong }, 'ssh_host_key_invalid', passphrase],
    [bridge.ssh, 'ssh_auth_failed', 'wrong-password'],
    [{ ...bridge.ssh, privateKeyPath: bridge.publicKeyPath }, 'ssh_auth_failed', passphrase],
    [{ ...bridge.ssh, port: Number(new URL(direct).port), timeoutSeconds: 0.2 }, 'ssh_connection_failed', passphrase],
  ] as const) {
    const p = profile({ baseUrl: direct, ssh }, secret);
    await expect(runDatasourcesCommand(p)).rejects.toMatchObject({ errorClass });
  }
  expect(hits).toHaveLength(0);
  await bridge.idle();
});
