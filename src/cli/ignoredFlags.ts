import { parseArgs } from 'node:util';
import { joinNegativeValues, OPTIONS } from './args.ts';

export const IGNORED_FLAGS_NOTE = 'эти флаги команда не применяет: они не повлияли на результат';

const COMMON_FLAGS = new Set(['config', 'profile', 'human', 'json', 'help']);

const TWO_WORD_GROUPS = new Set(['logs', 'metrics', 'k8s', 'config']);

const COMMAND_FLAGS: Record<string, readonly string[]> = {
  batch: ['file', 'out', 'start', 'end', 'view', 'baseline'],
  'logs query': ['query', 'query-file', 'start', 'end', 'limit', 'datasource-uid'],
  'logs search': ['value', 'start', 'end', 'limit', 'datasource-uid'],
  'logs http': ['query', 'query-file', 'value', 'start', 'end', 'limit', 'datasource-uid'],
  'logs fields': ['field', 'query', 'query-file', 'start', 'end', 'limit', 'datasource-uid'],
  'metrics query': ['query', 'query-file', 'start', 'end', 'step', 'datasource-uid'],
  'metrics instant': ['query', 'query-file', 'time', 'datasource-uid'],
  'metrics labels': ['label', 'match', 'start', 'end', 'datasource-uid'],
  'metrics series': ['match', 'start', 'end', 'datasource-uid'],
  'k8s get': ['namespace', 'name'],
  'k8s log': ['namespace', 'container', 'previous'],
  'k8s events': ['namespace'],
  'k8s pods': ['namespace'],
  'k8s history': ['namespace'],
  mongo: ['query', 'query-file', 'server', 'database'],
  config: [],
  'config init': ['force'],
  'config profiles': [],
  token: ['value'],
  image: [],
  env: ['datasource-uid'],
  datasources: [],
  init: ['for'],
};

function commandKey(positionals: string[]): string {
  const group = positionals[0];
  if (group === undefined) return '';
  const action = positionals[1];
  if (TWO_WORD_GROUPS.has(group) && action !== undefined) return `${group} ${action}`;
  return group;
}

function parsedInvocation(argv: string[]): { positionals: string[]; optionNames: string[] } | null {
  try {
    const { positionals, tokens } = parseArgs({
      args: joinNegativeValues(argv),
      options: OPTIONS,
      allowPositionals: true,
      strict: true,
      tokens: true,
    });
    const optionNames: string[] = [];
    const seen = new Set<string>();
    for (const token of tokens) {
      if (token.kind !== 'option' || seen.has(token.name)) continue;
      seen.add(token.name);
      optionNames.push(token.name);
    }
    return { positionals, optionNames };
  } catch {
    return null;
  }
}

export function computeIgnoredFlags(argv: string[]): string[] {
  const parsed = parsedInvocation(argv);
  if (parsed === null) return [];
  const key = commandKey(parsed.positionals);
  if (!Object.hasOwn(COMMAND_FLAGS, key)) return [];
  const applicableSet = new Set(COMMAND_FLAGS[key]);
  const ignored: string[] = [];
  for (const name of parsed.optionNames) {
    if (COMMON_FLAGS.has(name) || applicableSet.has(name)) continue;
    ignored.push(`--${name}`);
  }
  return ignored;
}
