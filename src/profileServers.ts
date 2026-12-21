import { dirname } from 'node:path';
import type { z } from 'zod';
import { serversSchema, type Server } from './configDefs.ts';
import { fieldsOf, type FieldValue } from './configSchemas.ts';
import { isPlainObject } from './configValues.ts';
import { ToolError } from './errors.ts';
import { normalizePathFrom } from './paths.ts';

function invalidField(field: string, location: string, rule: string): never {
  throw new ToolError('config_invalid', `Поле ${field} в ${location} ${rule}. Исправьте поле в файле профиля.`);
}

export function profileIssue(issue: z.core.$ZodIssue, location: string, prefix: string[] = []): never {
  const path = [...prefix, ...issue.path];
  if (issue.code === 'invalid_key') invalidField(String(path[0]), location, 'содержит недопустимое имя');
  const field = path.join('.');
  if (issue.code === 'unrecognized_keys') {
    if (path[0] === 'connections' && issue.keys.includes('sshServer')) {
      invalidField(`${field}.sshServer`, location, 'недопустимо в версии 2. Задайте вложенный объект ssh');
    }
    invalidField(field, location, 'содержит неизвестное поле');
  }
  if (issue.code === 'invalid_union') {
    if (field === 'schemaVersion') invalidField(field, location, 'должно быть 1 или 2');
    invalidField(
      field,
      location,
      path[0] === 'servers'
        ? 'должно быть ssh или mongodb'
        : 'должно быть grafana, kubernetes или mongodb. Вместо kind: "ssh" задайте вложенный объект ssh',
    );
  }
  if (issue.code === 'invalid_type' && issue.expected === 'object')
    invalidField(field, location, 'должно быть объектом');
  invalidField(field, location, issue.message);
}

const FORBIDDEN_URI_PARAMS = new Set([
  'tlscertificatekeyfilepassword',
  'passphrase',
  'key',
  'pfx',
  'authmechanismproperties',
  'proxyusername',
  'proxypassword',
  'password',
  'token',
]);

export function validateUri(value: string, field: string, location: string, direct: boolean): void {
  if (value !== value.trim()) invalidField(field, location, 'должно содержать URI без окружающих пробелов');
  const authority = /^mongodb(?:\+srv)?:\/\/([^/?#]+)/u.exec(value)?.[1];
  if (!authority) {
    invalidField(field, location, 'должно содержать URI MongoDB с адресом сервера');
  }
  if (authority.includes('@')) {
    invalidField(field, location, 'должно содержать URI без учётных данных');
  }
  const query = /^[^?#]*\?([^#]*)/u.exec(value.replace(/[\t\r\n]/gu, ''))?.[1] ?? '';
  for (const key of new URLSearchParams(query).keys()) {
    if (direct && ['proxyhost', 'proxyport'].includes(key.toLowerCase())) {
      invalidField(field, location, 'не допускает proxyHost или proxyPort при прямом подключении');
    }
    if (FORBIDDEN_URI_PARAMS.has(key.toLowerCase())) invalidField(field, location, 'содержит секретный параметр URI');
  }
}

export function sshPaths<T extends { privateKeyPath: string | null; knownHostsPath: string }>(ssh: T, path: string): T {
  const resolve = (value: string) => (value ? normalizePathFrom(dirname(path), value) : value);
  return {
    ...ssh,
    privateKeyPath: ssh.privateKeyPath === null ? null : resolve(ssh.privateKeyPath),
    knownHostsPath: resolve(ssh.knownHostsPath),
  };
}

export function parseServers(raw: unknown, path: string) {
  const parsed = serversSchema.safeParse(raw);
  if (!parsed.success) profileIssue(parsed.error.issues[0]!, path, ['servers']);
  const servers: Record<string, Server> = parsed.data;
  const sources: Record<string, Record<string, FieldValue>> = {};
  for (const [name, server] of Object.entries(servers)) {
    if (server.kind === 'ssh') servers[name] = sshPaths(server, path);
    else {
      if (server.uri !== null) validateUri(server.uri, `servers.${name}.uri`, path, false);
      if (server.sshServer && servers[server.sshServer]?.kind !== 'ssh') {
        invalidField(`servers.${name}.sshServer`, path, 'должно ссылаться на SSH-сервер этого профиля');
      }
    }
    sources[name] = fieldsOf(servers[name]!, isPlainObject(raw) ? raw[name] : undefined);
  }
  return { servers, sources };
}
