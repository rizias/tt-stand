import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { promisify } from 'node:util';
import { failureResponse } from '../src/cli/failure.ts';
import { ToolError } from '../src/errors.ts';

const run = promisify(execFile);
const cli = join(import.meta.dirname, '..', 'src', 'cli.ts');

interface Outcome {
  code: number;
  stdout: string;
  stderr: string;
}

function isolatedEnv(home: string, configPath = join(home, '.tt-stand', 'config.json')): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    TT_STAND_CONFIG: configPath,
    TT_STAND_PROFILE: '',
    TT_STAND_RUN: '',
  };
}

async function tt(args: string[], env?: NodeJS.ProcessEnv): Promise<Outcome> {
  const scratch = env === undefined ? mkdtempSync(join(tmpdir(), 'tt-stand-cli-env-')) : null;
  const effectiveEnv = env ?? isolatedEnv(scratch!);
  try {
    const { stdout, stderr } = await run(process.execPath, [cli, ...args], { encoding: 'utf8', env: effectiveEnv });
    return { code: 0, stdout, stderr };
  } catch (cause) {
    const error = cause as { code?: number; stdout?: string; stderr?: string };
    return { code: error.code ?? -1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
  } finally {
    if (scratch !== null) rmSync(scratch, { recursive: true, force: true });
  }
}

test('запрещённый MongoDB-запрос отклоняется до чтения конфигурации даже при журналировании', async () => {
  const { dir, path } = emptyConfig();
  try {
    writeFileSync(path, '{ некорректная конфигурация');
    const result = await tt(
      ['mongo', '--query', '{"insert":"orders","documents":[]}', '--config', path, '--json'],
      isolatedEnv(dir, path),
    );
    assert.equal(JSON.parse(result.stdout).errorClass, 'bad_request');
    assert.equal(result.code, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function emptyConfig(): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'tt-stand-cli-'));
  const path = join(dir, 'config.json');
  writeFileSync(path, JSON.stringify({ grafana: { credentialsFile: 'нет-такого-файла' } }));
  return { dir, path };
}

test('справка выводится и завершается нулевым кодом', async () => {
  const result = await tt(['--help']);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /tt-stand logs query/);
  assert.match(result.stdout, /--version/);
});

test.each(['--version', '-v', '--v'])('%s печатает версию пакета без записи в журнал', async (flag) => {
  const { dir, path } = emptyConfig();
  try {
    const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    const result = await tt([flag], isolatedEnv(dir, path));
    assert.equal(result.code, 0);
    assert.equal(result.stdout, `${version}\n`);
    assert.equal(result.stderr, '');
    const files = readdirSync(dir, { recursive: true, encoding: 'utf8' });
    assert.deepEqual(
      files.filter((file) => file.endsWith('.json')),
      ['config.json'],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('вызов без команды выводит справку', async () => {
  const result = await tt([]);
  assert.equal(result.code, 0);
  assert.match(result.stdout, /Общие флаги/);
});

test('пропущенный --query по умолчанию даёт одну строку в stderr', async () => {
  const { dir, path } = emptyConfig();
  try {
    const result = await tt(
      ['logs', 'query', '--start', '-1h', '--end', 'now', '--config', path],
      isolatedEnv(dir, path),
    );
    assert.equal(result.code, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr.trimEnd(), /^[^\r\n]*--query[^\r\n]*$/u);
    const journal = join(dir, 'journal');
    const files = readdirSync(journal);
    assert.equal(files.length, 1);
    const entry = JSON.parse(readFileSync(join(journal, files[0]!), 'utf8'));
    assert.equal(entry.response.errorClass, 'bad_request');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('с --json пропущенный параметр даёт bad_request с эхом в stdout', async () => {
  const { dir, path } = emptyConfig();
  try {
    const result = await tt(
      ['logs', 'query', '--start', '-1h', '--end', 'now', '--config', path, '--json'],
      isolatedEnv(dir, path),
    );
    assert.equal(result.stderr, '');
    const parsed = JSON.parse(result.stdout) as {
      errorClass: string;
      error: string;
      echo: { query: string | null; start: string | null; end: string | null };
    };
    assert.equal(parsed.errorClass, 'bad_request');
    assert.match(parsed.error, /--query/);
    assert.equal(result.code, 1);
    assert.equal(parsed.echo.query, null);
    assert.equal(parsed.echo.start, '-1h');
    assert.equal(parsed.echo.end, 'now');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('неизвестная подкоманда даёт ошибку в stderr', async () => {
  const result = await tt(['logs', 'нетакой', '--start', '-1h', '--end', 'now']);
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /нетакой/);
});

test('неизвестный флаг отвергается как ошибка аргументов', async () => {
  const result = await tt(['logs', 'query', '--нетакогофлага', 'x', '--json']);
  const parsed = JSON.parse(result.stdout) as { errorClass: string };
  assert.equal(parsed.errorClass, 'bad_request');
  assert.equal(result.code, 1);
});

test('флаг вместо значения не склеивается в значение', async () => {
  const result = await tt(['logs', 'query', '--query', '--human', '--start', '-1h', '--end', 'now']);
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /--help/);
});

test('неизвестный длинный флаг после флага со значением не склеивается и скрывает значение', async () => {
  const home = mkdtempSync(join(tmpdir(), 'tt-stand-cli-mask-'));
  try {
    const result = await tt(['config', '--limit', '--password=секретное-значение', '--json'], isolatedEnv(home));
    assert.equal(result.code, 1);
    assert.equal(result.stderr, '');
    assert.ok(!result.stdout.includes('секретное-значение'));
    const parsed = JSON.parse(result.stdout) as { command: string; errorClass: string; echo: { journal: string } };
    assert.equal(parsed.errorClass, 'bad_request');
    assert.equal(parsed.command, '[некорректные аргументы скрыты]');
    const journalContent = readFileSync(parsed.echo.journal, 'utf8');
    assert.ok(!journalContent.includes('секретное-значение'));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('ранние отказы image и k8s сохраняют имя профиля в эхе и журнале', async () => {
  const home = mkdtempSync(join(tmpdir(), 'tt-stand-cli-profile-'));
  const root = join(home, '.tt-stand');
  for (const name of ['default', 'review']) {
    mkdirSync(join(root, 'profiles', name), { recursive: true });
    writeFileSync(join(root, 'profiles', name, 'profile.json'), '{}');
  }
  writeFileSync(join(root, 'config.json'), JSON.stringify({ defaultProfile: 'default' }));
  const env = isolatedEnv(home, join(root, 'config.json'));
  try {
    for (const args of [
      ['image', '--profile', 'review', '--json'],
      ['k8s', 'get', '--profile', 'review', '--json'],
    ]) {
      const result = await tt(args, env);
      assert.equal(result.code, 1);
      assert.equal(result.stderr, '');
      const parsed = JSON.parse(result.stdout) as { errorClass: string; echo: { profile: string; journal: string } };
      assert.equal(parsed.errorClass, 'bad_request');
      assert.equal(parsed.echo.profile, 'review');
      const entry = JSON.parse(readFileSync(parsed.echo.journal, 'utf8')) as { profile: string };
      assert.equal(entry.profile, 'review');
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('короткая диагностика в stderr экранирует управляющие символы и сохраняет двойные пробелы в пути', async () => {
  const home = mkdtempSync(join(tmpdir(), 'tt-stand-cli-stderr-'));
  const batchFile = join(home, 'bad.json');
  writeFileSync(batchFile, JSON.stringify({ version: 1, goal: 'g', requests: [], '\u001b[31mboom': 1 }));
  const env = isolatedEnv(home);
  try {
    const escaped = await tt(['batch', '--file', batchFile, '--out', home], env);
    assert.equal(escaped.code, 1);
    assert.equal(escaped.stdout, '');
    assert.ok(!escaped.stderr.includes('\u001b'));
    assert.match(escaped.stderr, /\\u001b\[31mboom/);

    const missingPath = join(home, 'two  spaces.sql');
    const spaced = await tt(['logs', 'query', '--start', '-1h', '--end', 'now', '--query-file', missingPath], env);
    assert.equal(spaced.code, 1);
    assert.equal(spaced.stdout, '');
    assert.ok(spaced.stderr.includes('two  spaces.sql'));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('разделитель после флага со значением не включает режим JSON', async () => {
  const home = mkdtempSync(join(tmpdir(), 'tt-stand-cli-delim-'));
  try {
    const result = await tt(['logs', 'query', '--limit', '--', '--json'], isolatedEnv(home));
    assert.equal(result.code, 1);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /--help/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('нецелый лимит отвергается', async () => {
  const result = await tt(['logs', 'query', '--query', '*', '--start', '-1h', '--end', 'now', '--limit', 'много']);
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /--limit/);
});

test('нецелый лимит не теряет уже разобранные query, start и end в эхе', async () => {
  const result = await tt([
    'logs',
    'query',
    '--query',
    '*',
    '--start',
    '-1h',
    '--end',
    'now',
    '--limit',
    'abc',
    '--json',
  ]);
  const parsed = JSON.parse(result.stdout) as {
    errorClass: string;
    echo: { query: string | null; start: string | null; end: string | null };
  };
  assert.equal(parsed.errorClass, 'bad_request');
  assert.equal(parsed.echo.query, '*');
  assert.equal(parsed.echo.start, '-1h');
  assert.equal(parsed.echo.end, 'now');
});

test('отсутствующий файл учётных данных доходит до пользователя своим классом', async () => {
  const { dir, path } = emptyConfig();
  try {
    const result = await tt(['logs', 'query', '--query', '*', '--start', '-1h', '--end', 'now', '--config', path]);
    const parsed = JSON.parse(result.stdout) as { errorClass: string };
    assert.equal(parsed.errorClass, 'credentials_missing');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('отказ при чтении учётных данных всё равно называет query, start и end', async () => {
  const { dir, path } = emptyConfig();
  try {
    const result = await tt([
      'logs',
      'query',
      '--query',
      'phone:*',
      '--start',
      '-2d',
      '--end',
      'now',
      '--config',
      path,
    ]);
    const parsed = JSON.parse(result.stdout) as {
      errorClass: string;
      echo: { query: string | null; queryFile: string | null; start: string | null; end: string | null };
    };
    assert.equal(parsed.errorClass, 'credentials_missing');
    assert.equal(parsed.echo.query, 'phone:*');
    assert.equal(parsed.echo.queryFile, null);
    assert.equal(parsed.echo.start, '-2d');
    assert.equal(parsed.echo.end, 'now');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('токен раскрывается целиком и помечен непроверенной подписью', async () => {
  const payload = Buffer.from(JSON.stringify({ sub: 'fictional-user', role: 'agent' })).toString('base64url');
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const result = await tt(['token', '--value', `${header}.${payload}.c2lnbmF0dXJl`]);
  const parsed = JSON.parse(result.stdout) as {
    ok: boolean;
    data: { payload: Record<string, unknown>; signatureVerified: boolean };
  };
  assert.equal(parsed.ok, true);
  assert.equal(parsed.data.payload.sub, 'fictional-user');
  assert.equal(parsed.data.payload.role, 'agent');
  assert.equal(parsed.data.signatureVerified, false);
});

test('нераскрываемое значение даёт token_invalid', async () => {
  const result = await tt(['token', '--value', 'это-не-токен']);
  const parsed = JSON.parse(result.stdout) as { errorClass: string };
  assert.equal(parsed.errorClass, 'token_invalid');
});

test('bad_request при поиске репозитория image сохраняет JSON по умолчанию', async () => {
  const { dir, path } = emptyConfig();
  try {
    const repositoryRoots = [join(dir, 'first'), join(dir, 'second')];
    for (const root of repositoryRoots) mkdirSync(join(root, 'sample', '.git'), { recursive: true });
    writeFileSync(path, JSON.stringify({ repositoryRoots }));
    const result = await tt(['image', `sample:${'a'.repeat(40)}`, '--config', path], isolatedEnv(dir, path));
    assert.equal(result.code, 1);
    assert.equal(result.stderr, '');
    assert.equal(JSON.parse(result.stdout).errorClass, 'bad_request');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('повтор --value у token отвергается', async () => {
  const result = await tt(['token', '--value', 'a.b.c', '--value', 'd.e.f']);
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /--value/);
});

test('составное относительное время передаётся как дано', async () => {
  const { dir, path } = emptyConfig();
  try {
    const result = await tt(['logs', 'query', '--query', '*', '--start', '-1d2h', '--end', 'now', '--config', path]);
    assert.match(result.stdout, /credentials_missing/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('значение, похожее на чужой флаг, склеивается с параметром', async () => {
  const { dir, path } = emptyConfig();
  try {
    const result = await tt(['logs', 'query', '--query', '*', '--start', '-xyz', '--end', 'now', '--config', path]);
    assert.match(result.stdout, /credentials_missing/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--time с отрицательным значением не проглатывается как отдельный флаг', async () => {
  const { dir, path } = emptyConfig();
  try {
    const result = await tt(['metrics', 'instant', '--query', 'up', '--time', '-1h', '--config', path]);
    assert.match(result.stdout, /credentials_missing/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('metrics query без --query и --query-file называет недостающий параметр в stderr', async () => {
  const result = await tt(['metrics', 'query', '--start', '-1h', '--end', 'now']);
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /--query/);
});

test('metrics query: отказ при чтении учётных данных называет query, start, end и step', async () => {
  const { dir, path } = emptyConfig();
  try {
    const result = await tt([
      'metrics',
      'query',
      '--query',
      'up',
      '--start',
      '-1h',
      '--end',
      'now',
      '--step',
      '5m',
      '--config',
      path,
    ]);
    const parsed = JSON.parse(result.stdout) as {
      errorClass: string;
      echo: {
        query: string | null;
        start: string | null;
        end: string | null;
        step: string | null;
      };
    };
    assert.equal(parsed.errorClass, 'credentials_missing');
    assert.equal(parsed.echo.query, 'up');
    assert.equal(parsed.echo.start, '-1h');
    assert.equal(parsed.echo.end, 'now');
    assert.equal(parsed.echo.step, '5m');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('справка содержит команды metrics', async () => {
  const result = await tt(['--help']);
  assert.match(result.stdout, /tt-stand metrics query/);
  assert.match(result.stdout, /tt-stand metrics series/);
});

test('конверт отказа сохраняет то, что фактически выполнялось', () => {
  const cause = new ToolError('timeout_client', 'таймаут', { records: [{ _msg: 'a' }] }).withEcho({
    query: 'phone:*',
    start: '-2d',
    end: 'now',
    request: 'POST /select/logsql/query query=phone%3A*',
    datasource: 'логи',
  });
  const response = failureResponse(cause, 'logs query');
  const echo = response.echo as unknown as Record<string, unknown>;
  assert.equal(echo.query, 'phone:*');
  assert.equal(echo.start, '-2d');
  assert.equal(echo.end, 'now');
  assert.equal(echo.datasource, 'логи');
  assert.equal(echo.recordsReturned, 1);
  assert.equal(response.errorClass, 'timeout_client');
});
