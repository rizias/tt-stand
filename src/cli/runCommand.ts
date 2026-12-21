import { withGrafana } from '../grafanaTransport.ts';
import { parseArgs } from 'node:util';
import {
  joinNegativeValues,
  OPTIONS,
  parseDatasourceUid,
  type ParsedValues,
  requiredPositional,
  USAGE,
} from './args.ts';
import { buildLogsContext, dispatchK8s, dispatchLogs } from './dispatch.ts';
import { dispatchMetrics } from './dispatchMetrics.ts';
import { runBatchCommand } from '../batch/run.ts';
import { runConfigProfiles, runConfigShow } from '../commands/config.ts';
import { runConfigInit } from '../commands/configInit.ts';
import { runDatasourcesCommand } from '../commands/datasources.ts';
import { runEnv } from '../commands/env.ts';
import { runImage } from '../commands/image.ts';
import { runInitCommand } from '../commands/init.ts';
import { runTokenCommand } from '../commands/token.ts';
import { resolveConfigPath } from '../config.ts';
import { ArgumentError, ToolError } from '../errors.ts';
import { resolveActiveProfile } from '../profiles.ts';
import type { Profile } from '../profile.ts';
import type { ToolResponse } from '../response.ts';

async function dispatchLocal(
  group: string | undefined,
  action: string | undefined,
  positionals: string[],
  values: ParsedValues,
): Promise<ToolResponse | null> {
  if (group === 'update') throw new ArgumentError('update не принимает аргументов. Справка доступна через --help.');
  if (group === 'init') {
    return await runInitCommand(positionals[1] ?? process.cwd(), values.for);
  }
  if (group === 'config' && action === 'init') {
    return await runConfigInit(resolveConfigPath(values.config), values.force === true, values.profile);
  }
  if (group === 'config' && action === 'profiles') {
    return runConfigProfiles(values.config, values.profile ?? null);
  }
  if (group === 'config' && action === undefined) {
    return runConfigShow(values.config, values.profile ?? null);
  }
  return null;
}

async function dispatchEnv(values: ParsedValues, loadProfile: () => Profile): Promise<ToolResponse> {
  try {
    parseDatasourceUid(values['datasource-uid']);
    const profile = loadProfile();
    return await withGrafana(profile, async (get) => runEnv(await buildLogsContext(values, get(), profile)));
  } catch (cause) {
    if (
      cause instanceof ToolError &&
      values['datasource-uid'] !== undefined &&
      cause.echo.datasourceUid === undefined
    ) {
      throw cause.withEcho({ datasourceUid: values['datasource-uid'] });
    }
    throw cause;
  }
}

async function dispatchMongo(
  positionals: string[],
  values: ParsedValues,
  loadProfile: () => Profile,
): Promise<ToolResponse> {
  if (positionals.length !== 1) {
    throw new ArgumentError('Команда mongo принимает запрос через --query или --query-file.');
  }
  const { runMongoCommand } = await import('../commands/mongo.ts');
  return await runMongoCommand(values, loadProfile);
}

function dispatchDatasources(positionals: string[], loadProfile: () => Profile): Promise<ToolResponse> {
  if (positionals.length !== 1) {
    throw new ArgumentError('Команда datasources не принимает позиционных аргументов.');
  }
  return runDatasourcesCommand(loadProfile());
}

export async function runCommand(argv: string[], onProfile?: (profile: Profile) => void): Promise<ToolResponse | null> {
  const { values, positionals } = parseArgs({
    args: joinNegativeValues(argv),
    options: OPTIONS,
    allowPositionals: true,
    strict: true,
  });

  if (values.help || positionals.length === 0) {
    process.stdout.write(`${USAGE}\n`);
    return null;
  }

  if (values.human && values.json) {
    throw new ArgumentError('Выберите один формат вывода, --human или --json.');
  }

  const [group, action] = positionals;
  const loadProfile = (): Profile => {
    const profile = resolveActiveProfile(values.config, values.profile ?? null);
    onProfile?.(profile);
    return profile;
  };

  if (group === 'batch') return await runBatchCommand(values, loadProfile);

  if (group === 'mongo') return await dispatchMongo(positionals, values, loadProfile);

  const local = await dispatchLocal(group, action, positionals, values);
  if (local !== null) return local;

  if (group === 'token') {
    return await runTokenCommand(values.value);
  }

  if (group === 'image') {
    const image = requiredPositional(positionals[1], 'образ или тег');
    const profile = loadProfile();
    return await runImage(profile.name, profile.repositoryRoots, image);
  }

  if (group === 'k8s') {
    return await dispatchK8s(action, positionals, values, loadProfile);
  }

  if (group === 'env') {
    return await dispatchEnv(values, loadProfile);
  }

  if (group === 'datasources') return await dispatchDatasources(positionals, loadProfile);

  if (group === 'logs') {
    return await dispatchLogs(action, values, loadProfile);
  }

  if (group === 'metrics') {
    return await dispatchMetrics(action, values, loadProfile);
  }

  throw new ArgumentError(`Неизвестная команда: ${positionals.join(' ')}. Справка: tt-stand --help`);
}
