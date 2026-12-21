import { parseArgs } from 'node:util';
import { dirname, resolve } from 'node:path';
import { joinNegativeValues, OPTIONS, type ParsedValues } from '../cli/args.ts';
import { prepareLogs, type PreparedLogs } from '../cli/dispatch.ts';
import { prepareMetrics, type PreparedMetrics } from '../cli/dispatchMetrics.ts';
import { asToolError } from '../cli/failure.ts';
import { ArgumentError, ToolError } from '../errors.ts';
import { normalizePath, normalizePathFrom } from '../paths.ts';
import { readQueryFile } from '../queryFile.ts';
import { batchPlanRootSchema, batchRequestItemSchema } from './schemas.ts';

interface Description {
  id: string;
  why: string;
  originalArgv: string[];
  invocation: string[];
  datasourceUid: string | null;
}

export type PreparedRequest = Description &
  ({ kind: 'metrics'; operation: PreparedMetrics } | { kind: 'logs'; operation: PreparedLogs });

export interface PreparedBatch {
  goal: string;
  file: string;
  requests: PreparedRequest[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseJsonStrict(absolute: string, label: string): unknown {
  const text = readQueryFile(absolute);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new ArgumentError(`${label} ${absolute}: файл должен содержать корректный JSON.`);
  }
}

function childValues(
  argv: string[],
  id: string,
): {
  values: ParsedValues;
  group: string;
  action: string | undefined;
} {
  const parsed = parseArgs({
    args: joinNegativeValues(argv),
    options: OPTIONS,
    allowPositionals: true,
    strict: true,
  });
  const [group, action] = parsed.positionals;
  if ((group !== 'metrics' && group !== 'logs') || parsed.positionals.length !== 2) {
    throw new ArgumentError(`Пункт ${id}: допустимы только команды metrics и logs.`);
  }
  for (const flag of ['config', 'profile', 'human', 'help', 'file', 'out', 'view', 'baseline'] as const) {
    if (parsed.values[flag] !== undefined) {
      throw new ArgumentError(`Пункт ${id}: --${flag} задаётся только для пакета.`);
    }
  }
  return { values: parsed.values, group, action };
}

function inheritedValues(
  values: ParsedValues,
  group: string,
  action: string | undefined,
  defaults: ParsedValues,
  base: string,
): ParsedValues {
  const result = { ...values, config: defaults.config, profile: defaults.profile };
  if (group === 'logs' || action !== 'instant') {
    result.start ??= defaults.start;
    result.end ??= defaults.end;
  }
  if (result['query-file'] !== undefined) {
    result['query-file'] = normalizePathFrom(base, result['query-file']);
  }
  return result;
}

function invocationOf(group: string, action: string | undefined, values: ParsedValues): string[] {
  const argv = [group, action as string];
  for (const [key, raw] of Object.entries(values)) {
    if (raw === undefined || raw === false) continue;
    if (raw === true) {
      argv.push(`--${key}`);
      continue;
    }
    const items = Array.isArray(raw) ? raw : [raw];
    for (const value of items) argv.push(`--${key}=${value}`);
  }
  return argv;
}

function itemValidationError(raw: Record<string, unknown>, field: string | null): never {
  const idLabel = typeof raw.id === 'string' && raw.id.trim().length > 0 ? `Пункт ${raw.id}` : 'Пункт пакета';
  if (field === 'argv') {
    throw new ArgumentError(`${idLabel}: argv должен быть массивом строк.`);
  }
  if (field === 'why') {
    throw new ArgumentError(`${idLabel}.why: требуется непустая строка.`);
  }
  throw new ArgumentError('id: требуется непустая строка.');
}

function prepareItem(raw: unknown, defaults: ParsedValues, base: string): PreparedRequest {
  if (!isRecord(raw)) {
    throw new ArgumentError('Пункт пакета: требуется объект JSON.');
  }
  const parsed = batchRequestItemSchema.safeParse(raw);
  if (!parsed.success) {
    const unrecognized = parsed.error.issues.find((i) => i.code === 'unrecognized_keys');
    if (unrecognized?.code === 'unrecognized_keys') {
      throw new ArgumentError(`Пункт пакета: неизвестные поля ${unrecognized.keys.join(', ')}.`);
    }
    const issue = parsed.error.issues[0];
    const field = typeof issue?.path[0] === 'string' ? issue.path[0] : null;
    itemValidationError(raw, field);
  }
  const { id, why, argv: originalArgv } = parsed.data;
  try {
    const { values, group, action } = childValues(originalArgv, id);
    const effective = inheritedValues(values, group, action, defaults, base);
    const common = {
      id,
      why,
      originalArgv,
      invocation: invocationOf(group, action, effective),
      datasourceUid: effective['datasource-uid'] ?? null,
    };
    if (group === 'metrics') {
      return { ...common, kind: 'metrics', operation: prepareMetrics(action, effective) };
    }
    return { ...common, kind: 'logs', operation: prepareLogs(action, effective) };
  } catch (cause) {
    if (cause instanceof ToolError) {
      const prefix = `Пункт ${id}: `;
      const msg = cause.message.startsWith(prefix) ? cause.message : `${prefix}${cause.message}`;
      throw new ArgumentError(msg, cause.errorClass, cause.echo);
    }
    const error = asToolError(cause);
    throw new ArgumentError(`Пункт ${id}: ${error.message}`);
  }
}

function rootValidationError(field: string | null): never {
  if (field === 'version') throw new ArgumentError('Пакет должен иметь version: 1.');
  if (field === 'goal') throw new ArgumentError('goal: требуется непустая строка.');
  throw new ArgumentError('Пакет должен содержать непустой requests.');
}

export function loadBatch(file: string, defaults: ParsedValues): PreparedBatch {
  const absolute = resolve(normalizePath(file));
  const raw = parseJsonStrict(absolute, 'Пакет');
  if (!isRecord(raw)) {
    throw new ArgumentError('Пакет: требуется объект JSON.');
  }
  const parsed = batchPlanRootSchema.safeParse(raw);
  if (!parsed.success) {
    const unrecognized = parsed.error.issues.find((i) => i.code === 'unrecognized_keys');
    if (unrecognized?.code === 'unrecognized_keys') {
      throw new ArgumentError(`Пакет: неизвестные поля ${unrecognized.keys.join(', ')}.`);
    }
    const issue = parsed.error.issues[0];
    const field = typeof issue?.path[0] === 'string' ? issue.path[0] : null;
    rootValidationError(field);
  }
  const requests = parsed.data.requests.map((item) => prepareItem(item, defaults, dirname(absolute)));
  if (new Set(requests.map((item) => item.id)).size !== requests.length) {
    throw new ArgumentError('id пунктов пакета должны быть уникальными.');
  }
  return { goal: parsed.data.goal, file: absolute, requests };
}
