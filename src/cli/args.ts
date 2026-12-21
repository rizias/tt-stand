import { parseArgs } from 'node:util';
import { ArgumentError } from '../errors.ts';

export const USAGE = `tt-stand — чтение логов и состояния тестовых окружений. Только чтение.

  tt-stand logs query  (--query <LogsQL> | --query-file <путь>) --start <время> --end <время> [--limit N]
  tt-stand logs search --value <значение> [--value ...] --start <время> --end <время> [--limit N]
  tt-stand logs http [--query <LogsQL> | --query-file <путь> | --value <значение> [--value ...]] --start <время> --end <время> [--limit N]
  tt-stand logs fields --field <имя поля> --start <время> --end <время> [--query <LogsQL> | --query-file <путь>] [--limit N]
  tt-stand metrics query   (--query <PromQL> | --query-file <путь>) --start <время> --end <время> [--step <шаг>]
  tt-stand metrics instant (--query <PromQL> | --query-file <путь>) [--time <время>]
  tt-stand metrics labels  [--label <имя>] [--match <селектор> ...] [--start <время>] [--end <время>]
  tt-stand metrics series  --match <селектор> [--match ...] [--start <время>] [--end <время>]
  tt-stand batch --file <пакет.json> --out <каталог> [--start <время>] [--end <время>] [--view <вид.json>] [--baseline <manifest.json>]
  tt-stand token [--value <токен>]
  tt-stand k8s get <ресурс> [--namespace <ns>] [--name <имя>]
  tt-stand k8s log <под> [--namespace <ns>] [--container <имя>] [--previous]
  tt-stand k8s events [--namespace <ns>]
  tt-stand k8s pods [--namespace <ns>]
  tt-stand k8s history <рабочая нагрузка> [--namespace <ns>]
  tt-stand image <образ или тег>
  tt-stand mongo (--query <JSON> | --query-file <путь>) [--server <имя>] [--database <база>]
  tt-stand env [--datasource-uid <uid>]
  tt-stand datasources
  tt-stand config [--json]
  tt-stand config init [--profile <имя>] [--force]
  tt-stand config profiles
  tt-stand init [путь к проекту] [--for <назначение>]
  tt-stand update
  tt-stand (--version | -v | --v)

Общие флаги:
  --human            человекочитаемый вывод (по умолчанию JSON)
  --config <путь>    файл конфигурации (иначе TT_STAND_CONFIG, иначе ~/.tt-stand/config.json)
  --profile <имя>           профиль доступа (затем TT_STAND_PROFILE, defaultProfile — профиль по умолчанию)
  --datasource-uid <uid>    явный UID источника Grafana на один вызов (logs, metrics, env)
  --json                    машиночитаемый вывод, в том числе для ошибок аргументов
  --help             эта справка

Данные отдаются как есть. Выражение запроса уходит в хранилище как дано;
границы периода уходят дословно в прокси/метрики/field_values, а для export/logs
и /api/ds/query приводятся к миллисекундам. Инструмент не подставляет лимитов
и не порождает вариантов написания искомого значения. Рекомендации — в скилле.`;

export const OPTIONS = {
  file: { type: 'string' },
  out: { type: 'string' },
  view: { type: 'string' },
  baseline: { type: 'string' },
  query: { type: 'string' },
  'query-file': { type: 'string' },
  value: { type: 'string', multiple: true },
  field: { type: 'string' },
  start: { type: 'string' },
  end: { type: 'string' },
  step: { type: 'string' },
  time: { type: 'string' },
  match: { type: 'string', multiple: true },
  label: { type: 'string' },
  limit: { type: 'string' },
  'datasource-uid': { type: 'string' },
  config: { type: 'string' },
  profile: { type: 'string' },
  server: { type: 'string' },
  database: { type: 'string' },
  human: { type: 'boolean' },
  json: { type: 'boolean' },
  force: { type: 'boolean' },
  for: { type: 'string' },
  namespace: { type: 'string' },
  name: { type: 'string' },
  container: { type: 'string' },
  previous: { type: 'boolean' },
  help: { type: 'boolean' },
} as const;

export type ParsedValues = ReturnType<typeof parseArgs<{ options: typeof OPTIONS }>>['values'];

const VALUE_FLAGS = new Set([
  '--file',
  '--out',
  '--view',
  '--baseline',
  '--start',
  '--end',
  '--value',
  '--query',
  '--query-file',
  '--field',
  '--limit',
  '--datasource-uid',
  '--config',
  '--profile',
  '--server',
  '--database',
  '--namespace',
  '--name',
  '--container',
  '--step',
  '--time',
  '--match',
  '--label',
]);

const KNOWN_FLAGS = new Set(Object.keys(OPTIONS).map((name) => `--${name}`));

const STRING_FLAGS = new Set(
  Object.entries(OPTIONS)
    .filter(([, option]) => option.type === 'string')
    .map(([name]) => `--${name}`),
);

function isKnownFlag(token: string): boolean {
  if (KNOWN_FLAGS.has(token)) return true;
  const eq = token.indexOf('=');
  return eq !== -1 && STRING_FLAGS.has(token.slice(0, eq));
}

export function joinNegativeValues(argv: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i] as string;
    if (token === '--') return out.concat(argv.slice(i));
    const next = argv[i + 1];
    if (VALUE_FLAGS.has(token) && next?.startsWith('-') && !next.startsWith('--')) {
      out.push(`${token}=${next}`);
      i += 1;
      continue;
    }
    out.push(token);
  }
  return out;
}

export function optionValue(argv: string[], flag: string): string | undefined {
  const prefix = `${flag}=`;
  const normalized = joinNegativeValues(argv);
  let found: string | undefined;
  for (let i = 0; i < normalized.length; i += 1) {
    const token = normalized[i] as string;
    if (token === '--') break;
    if (token.startsWith(prefix)) {
      found = token.slice(prefix.length);
      continue;
    }
    if (STRING_FLAGS.has(token)) {
      const next = normalized[i + 1];
      if (next === undefined || next === '--') break;
      if (next.startsWith('-') && next.length > 1) continue;
      if (token === flag) found = next;
      i += 1;
    }
  }
  return found;
}

export function isUpdateInvocation(argv: string[]): boolean {
  const normalized = joinNegativeValues(argv);
  for (let i = 0; i < normalized.length; i += 1) {
    const token = normalized[i] as string;
    if (token === '--') return normalized[i + 1] === 'update';
    if (STRING_FLAGS.has(token)) {
      const next = normalized[i + 1];
      if (next === undefined || next === '--' || (next.startsWith('-') && next.length > 1)) return false;
      i += 1;
      continue;
    }
    if (isKnownFlag(token)) continue;
    if (token.startsWith('-')) return false;
    return token === 'update';
  }
  return false;
}

export function publicInvocation(argv: string[]): string[] {
  try {
    parseArgs({ args: joinNegativeValues(argv), options: OPTIONS, allowPositionals: true, strict: true });
    return argv;
  } catch {
    return ['[некорректные аргументы скрыты]'];
  }
}

export function required(value: string | undefined, name: string): string {
  if (value === undefined) {
    throw new ArgumentError(`Не задан обязательный параметр --${name}.`);
  }
  return value;
}

export function requiredPositional(value: string | undefined, name: string): string {
  if (value === undefined || value.length === 0) {
    throw new ArgumentError(`Не задан обязательный позиционный аргумент <${name}>.`);
  }
  return value;
}

export function parseLimit(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new ArgumentError(`Значение --limit должно быть целым числом больше нуля, получено «${raw}».`);
  }
  return value;
}

function canEncodeUriSegment(value: string): boolean {
  try {
    encodeURIComponent(value);
    return true;
  } catch {
    return false;
  }
}

export function parseDatasourceUid(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  if (raw === '' || raw === '.' || raw === '..' || !canEncodeUriSegment(raw)) {
    throw new ArgumentError(
      'Флаг --datasource-uid должен задавать непустой корректный идентификатор источника, отличный от «.» и «..».',
    );
  }
  return raw;
}
