import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { rootConfigSchema } from './configDefs.ts';
import { readConfigDocument } from './configValues.ts';
import { ToolError } from './errors.ts';
import { normalizePath } from './paths.ts';

export interface RootConfig {
  defaultProfile: string | null;
}

export function configHome(): string {
  return join(homedir(), '.tt-stand');
}

export function fallbackJournalDirectory(): string {
  return join(configHome(), 'journal');
}

export const DEFAULT_ROOT_CONFIG: RootConfig = { defaultProfile: null };

export function defaultConfigPath(): string {
  return join(configHome(), 'config.json');
}

export function resolveConfigPath(fromArgument?: string): string {
  if (fromArgument !== undefined) {
    if (fromArgument.trim().length === 0) {
      throw new ToolError('config_invalid', 'Аргумент --config не может быть пустой строкой.');
    }
    return normalizePath(fromArgument);
  }
  const envPath = process.env.TT_STAND_CONFIG;
  return envPath ? normalizePath(envPath) : defaultConfigPath();
}

export interface LoadedRootConfig {
  config: RootConfig;
  path: string;
  exists: boolean;
  raw: Record<string, unknown> | null;
}

export function loadRootConfig(fromArgument?: string): LoadedRootConfig {
  const path = resolveConfigPath(fromArgument);
  if (!existsSync(path)) {
    const source = fromArgument !== undefined ? '--config' : process.env.TT_STAND_CONFIG ? 'TT_STAND_CONFIG' : null;
    if (source !== null) {
      throw new ToolError('config_invalid', `Файл конфигурации, заданный ${source}, отсутствует по пути ${path}.`);
    }
    return { config: { ...DEFAULT_ROOT_CONFIG }, path, exists: false, raw: null };
  }
  const raw = readConfigDocument(path);
  const parsed = rootConfigSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ToolError('config_invalid', `Поле defaultProfile в ${path} должно быть строкой`);
  }
  return {
    config: { defaultProfile: parsed.data.defaultProfile ?? null },
    path,
    exists: true,
    raw,
  };
}
