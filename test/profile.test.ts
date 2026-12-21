import assert from 'node:assert/strict';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { test } from 'vitest';
import { buildProfileTemplate, parseProfile, requireGrafana, requireKubernetes } from '../src/profile.ts';
import { normalizePath } from '../src/paths.ts';

const PATH = 'C:/fictional/profiles/broken/profile.json';
const CREDENTIALS_DEFAULT = 'C:/fictional/profiles/broken/credentials.json';

test('пустая строка каталога журнала сохраняет прежнее разрешение относительно cwd', () => {
  const profile = parseProfile({ journal: { directory: '' } }, 'full', PATH, CREDENTIALS_DEFAULT);
  assert.equal(profile.journalDirectory, normalizePath(''));
});

test('шаблон профиля использует схему v2 и сохраняет пути домашнего каталога через тильду', () => {
  const template = JSON.parse(buildProfileTemplate(join(homedir(), '.tt-stand', 'profiles', 'default')));
  assert.equal(template.schemaVersion, 2);
  assert.equal(Object.hasOwn(template, 'description'), false);
  assert.equal(template.connections.grafana.kind, 'grafana');
  assert.equal(template.connections.grafana.description, '');
  assert.equal(Object.hasOwn(template.connections.grafana, 'credentialsFile'), false);
  assert.equal(template.connections.grafana.logsTransport, 'auto');
  assert.equal(template.connections.kubernetes.kind, 'kubernetes');
  assert.equal(template.connections.kubernetes.description, '');
  assert.equal(template.connections.kubernetes.kubeconfig, '~/.kube/config');
  assert.equal(template.journal.directory, '~/.tt-stand/profiles/default/journal');
});

test('неверный тип grafana.timeoutSeconds называет профиль и поле', () => {
  assert.throws(
    () => parseProfile({ grafana: { timeoutSeconds: 'быстро' } }, 'broken', PATH, CREDENTIALS_DEFAULT),
    (error: Error & { errorClass?: string }) =>
      error.errorClass === 'config_invalid' &&
      /broken/.test(error.message) &&
      /grafana\.timeoutSeconds/.test(error.message),
  );
});

test('нулевой и отрицательный таймаут отвергаются', () => {
  assert.throws(
    () => parseProfile({ grafana: { timeoutSeconds: 0 } }, 'broken', PATH, CREDENTIALS_DEFAULT),
    (error: Error & { errorClass?: string }) => error.errorClass === 'config_invalid',
  );
});

test('repositoryRoots не списком строк называет профиль и поле', () => {
  assert.throws(
    () => parseProfile({ repositoryRoots: 'не список' }, 'broken', PATH, CREDENTIALS_DEFAULT),
    (error: Error & { errorClass?: string }) =>
      error.errorClass === 'config_invalid' && /broken/.test(error.message) && /repositoryRoots/.test(error.message),
  );
});

test('kubernetes.context не строкой называет профиль и поле', () => {
  assert.throws(
    () => parseProfile({ kubernetes: { context: 7 } }, 'broken', PATH, CREDENTIALS_DEFAULT),
    (error: Error & { errorClass?: string }) =>
      error.errorClass === 'config_invalid' &&
      /broken/.test(error.message) &&
      /kubernetes\.context/.test(error.message),
  );
});

test('без раздела grafana профиль пригоден, но requireGrafana отказывает', () => {
  const profile = parseProfile({ kubernetes: { kubeconfig: 'k' } }, 'k8s-only', PATH, CREDENTIALS_DEFAULT);
  assert.equal(profile.grafana, null);
  assert.throws(
    () => requireGrafana(profile),
    (error: Error & { errorClass?: string }) =>
      error.errorClass === 'profile_incomplete' && /k8s-only/.test(error.message),
  );
});

test('без раздела kubernetes профиль пригоден, но requireKubernetes отказывает', () => {
  const profile = parseProfile(
    { grafana: { baseUrl: 'https://g.example.invalid' } },
    'grafana-only',
    PATH,
    CREDENTIALS_DEFAULT,
  );
  assert.equal(profile.kubernetes, null);
  assert.throws(
    () => requireKubernetes(profile),
    (error: Error & { errorClass?: string }) =>
      error.errorClass === 'profile_incomplete' && /grafana-only/.test(error.message),
  );
});

test('заданный раздел kubernetes не подменяется отсутствующим grafana', () => {
  const profile = parseProfile({ kubernetes: { kubeconfig: 'k' } }, 'k8s-only', PATH, CREDENTIALS_DEFAULT);
  const kubernetes = requireKubernetes(profile);
  assert.equal(kubernetes.kubeconfig, normalizePath('k'));
  assert.equal(profile.grafana, null, 'доступ другого раздела не должен появляться');
});

test('пустой перечень namespaceScope в профиле даёт config_invalid с именем профиля и поля', () => {
  assert.throws(
    () => parseProfile({ namespaceScope: [] }, 'broken', PATH, CREDENTIALS_DEFAULT),
    (error: Error & { errorClass?: string }) =>
      error.errorClass === 'config_invalid' && /broken/.test(error.message) && /namespaceScope/.test(error.message),
  );
});

test('credentialsFile по умолчанию лежит в каталоге профиля', () => {
  const profile = parseProfile({ grafana: {} }, 'full', PATH, CREDENTIALS_DEFAULT);
  assert.equal(profile.grafana?.credentialsFile, CREDENTIALS_DEFAULT);
});

test('grafana.metricsDatasourceUid неверного типа даёт config_invalid', () => {
  assert.throws(
    () => parseProfile({ grafana: { metricsDatasourceUid: 7 } }, 'broken', PATH, CREDENTIALS_DEFAULT),
    (error: Error & { errorClass?: string }) =>
      error.errorClass === 'config_invalid' &&
      /broken/.test(error.message) &&
      /grafana\.metricsDatasourceUid/.test(error.message),
  );
});

test('grafana.datasourceUid пустой строкой даёт config_invalid, а не «не задано»', () => {
  assert.throws(
    () => parseProfile({ grafana: { datasourceUid: '' } }, 'broken', PATH, CREDENTIALS_DEFAULT),
    (error: Error & { errorClass?: string }) =>
      error.errorClass === 'config_invalid' &&
      /broken/.test(error.message) &&
      /grafana\.datasourceUid/.test(error.message),
  );
});

test('grafana.metricsDatasourceUid пустой строкой даёт config_invalid', () => {
  assert.throws(
    () => parseProfile({ grafana: { metricsDatasourceUid: '' } }, 'broken', PATH, CREDENTIALS_DEFAULT),
    (error: Error & { errorClass?: string }) =>
      error.errorClass === 'config_invalid' &&
      /broken/.test(error.message) &&
      /grafana\.metricsDatasourceUid/.test(error.message),
  );
});

test('grafana.datasourceUid значением "." даёт config_invalid', () => {
  assert.throws(
    () => parseProfile({ grafana: { datasourceUid: '.' } }, 'broken', PATH, CREDENTIALS_DEFAULT),
    (error: Error & { errorClass?: string }) =>
      error.errorClass === 'config_invalid' &&
      /broken/.test(error.message) &&
      /grafana\.datasourceUid/.test(error.message),
  );
});

test('grafana.metricsDatasourceUid значением ".." даёт config_invalid', () => {
  assert.throws(
    () => parseProfile({ grafana: { metricsDatasourceUid: '..' } }, 'broken', PATH, CREDENTIALS_DEFAULT),
    (error: Error & { errorClass?: string }) =>
      error.errorClass === 'config_invalid' &&
      /broken/.test(error.message) &&
      /grafana\.metricsDatasourceUid/.test(error.message),
  );
});

test('grafana.metricsDatasourceUid читается независимо от datasourceUid', () => {
  const profile = parseProfile(
    { grafana: { datasourceUid: 'logs', metricsDatasourceUid: 'metrics' } },
    'full',
    PATH,
    CREDENTIALS_DEFAULT,
  );
  assert.equal(profile.grafana?.datasourceUid, 'logs');
  assert.equal(profile.grafana?.metricsDatasourceUid, 'metrics');
  assert.equal(profile.grafana?.logsTransport, 'auto');
});

test('grafana.logsTransport принимает допустимые значения и отклоняет неверное с config_invalid', () => {
  for (const mode of ['auto', 'proxy', 'plugin', 'ds-query'] as const) {
    const profile = parseProfile({ grafana: { logsTransport: mode } }, 'full', PATH, CREDENTIALS_DEFAULT);
    assert.equal(profile.grafana?.logsTransport, mode);
  }
  assert.throws(
    () => parseProfile({ grafana: { logsTransport: 'custom' } }, 'broken', PATH, CREDENTIALS_DEFAULT),
    (error: Error & { errorClass?: string; message: string }) =>
      error.errorClass === 'config_invalid' &&
      /broken/.test(error.message) &&
      /grafana\.logsTransport/.test(error.message),
  );
});
