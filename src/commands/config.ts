import type { ConfigWarning } from '../configDefs.ts';
import type { Profile } from '../profile.ts';
import { readJsonSnapshot, type JsonFileSnapshot } from '../configJson.ts';
import type { FieldValue } from '../configSchemas.ts';
import { inspectGrafanaCredentialsFromSnapshot } from '../credentials.ts';
import { credentialsFileWarning } from '../credentialsDoc.ts';
import { ToolError } from '../errors.ts';
import {
  assertMongoUsernameForPassword,
  describeServerCredentialsFromSnapshot,
  secretState,
  selectConnectionSecrets,
} from '../profileCredentials.ts';
import { loadSelectedProfile, resolveProfileSelection, summarizeProfiles } from '../profiles.ts';
import { localEcho, type ToolResponse } from '../response.ts';
import { publicUrl } from '../urlRedaction.ts';

function response(command: string, data: unknown, profile: string, summary: unknown = null): ToolResponse {
  return {
    ok: true,
    command,
    data,
    summary,
    echo: { ...localEcho(command), profile },
    incomplete: false,
    incompleteReasons: [],
    errorClass: null,
    error: null,
  };
}

function publicFields(
  fields: Record<string, FieldValue>,
  urlFieldNames: ReadonlySet<string>,
): Record<string, FieldValue> {
  return Object.fromEntries(
    Object.entries(fields).map(([name, field]) => [
      name,
      {
        ...field,
        value: typeof field.value === 'string' && urlFieldNames.has(name) ? publicUrl(field.value) : field.value,
      },
    ]),
  );
}

interface ConnectionSecretOutcome {
  secrets: unknown;
  passphrase: string | undefined;
  invalid: boolean;
}

function connectionSecrets(
  profile: Profile,
  name: string,
  kind: 'kubernetes' | 'mongodb',
  hasSsh: boolean,
  snapshot: JsonFileSnapshot,
): ConnectionSecretOutcome {
  if (kind === 'kubernetes' && !hasSsh) return { secrets: {}, passphrase: undefined, invalid: false };
  try {
    if (kind === 'kubernetes') {
      const { record } = selectConnectionSecrets(snapshot, profile.credentialsFile, name, profile.name, 'kubernetes');
      return { secrets: {}, passphrase: record.ssh?.passphrase, invalid: false };
    }
    const { schemaVersion, record } = selectConnectionSecrets(
      snapshot,
      profile.credentialsFile,
      name,
      profile.name,
      'mongodb',
    );
    if (schemaVersion === 2) {
      assertMongoUsernameForPassword(record, profile.credentialsFile, name, profile.name, schemaVersion);
    }
    return {
      secrets: { username: secretState(record.username), password: secretState(record.password) },
      passphrase: record.ssh?.passphrase,
      invalid: false,
    };
  } catch (error) {
    if (error instanceof ToolError && error.errorClass === 'credentials_incomplete') {
      const fallback = kind === 'mongodb' ? { username: secretState(undefined), password: secretState(undefined) } : {};
      return { secrets: fallback, passphrase: undefined, invalid: true };
    }
    throw error;
  }
}

function credentialPaths(profile: Profile): string[] {
  const paths = new Set<string>();
  if (profile.grafana !== null) paths.add(profile.grafana.credentialsFile);
  if (Object.keys(profile.mongodb).length > 0 || profile.kubernetes?.ssh || Object.keys(profile.servers).length > 0) {
    paths.add(profile.credentialsFile);
  }
  return [...paths];
}

function collectCredentialWarnings(
  profile: Profile,
  getSnapshot: (path: string) => JsonFileSnapshot,
  hasConnectionError: boolean,
): ConfigWarning[] {
  const warnings: ConfigWarning[] = [];
  const seen = new Set<string>();
  const add = (warning: ConfigWarning | null) => {
    if (!warning) return;
    const key = `${warning.code}:${warning.suggestion ?? ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    warnings.push(warning);
  };
  for (const path of credentialPaths(profile)) {
    add(credentialsFileWarning(getSnapshot(path), profile.schemaVersion));
  }
  if (hasConnectionError && !warnings.some((item) => item.code === 'credentials_invalid')) {
    add({ code: 'credentials_invalid', location: 'credentials', field: null, suggestion: null });
  }
  return warnings;
}

function urlFieldSet(kind: string): ReadonlySet<string> {
  if (kind === 'grafana') return new Set(['baseUrl']);
  if (kind === 'mongodb') return new Set(['uri']);
  return new Set<string>();
}

export function runConfigShow(configArgument?: string, profileArgument: string | null = null): ToolResponse {
  const selection = resolveProfileSelection(configArgument, profileArgument, { allowEmptyDefault: true });
  const profile = loadSelectedProfile(selection);
  const snapshots = new Map<string, JsonFileSnapshot>();
  const getSnapshot = (path: string): JsonFileSnapshot => {
    const cached = snapshots.get(path);
    if (cached !== undefined) return cached;
    const loaded = readJsonSnapshot(path);
    snapshots.set(path, loaded);
    return loaded;
  };

  let hasConnectionError = false;
  const servers = Object.fromEntries(
    Object.entries(profile.servers).map(([name, server]) => {
      try {
        return [
          name,
          {
            fields: publicFields(
              profile.serverSources[name]!,
              server.kind === 'mongodb' ? new Set(['uri']) : new Set<string>(),
            ),
            secrets: describeServerCredentialsFromSnapshot(
              getSnapshot(profile.credentialsFile),
              profile.credentialsFile,
              name,
              profile.name,
              server.kind,
            ),
          },
        ];
      } catch (error) {
        if (!(error instanceof ToolError && error.errorClass === 'credentials_incomplete')) throw error;
        hasConnectionError = true;
        return [
          name,
          {
            fields: publicFields(
              profile.serverSources[name]!,
              server.kind === 'mongodb' ? new Set(['uri']) : new Set<string>(),
            ),
            secrets: {},
            credentialsState: 'invalid',
          },
        ];
      }
    }),
  );

  let grafanaData: Record<string, unknown> | null = null;
  let grafanaCredentials = null;
  let grafanaPassphrase: string | undefined;
  if (profile.grafana !== null) {
    const inspection = inspectGrafanaCredentialsFromSnapshot(
      getSnapshot(profile.grafana.credentialsFile),
      profile.grafana.credentialsKey,
      profile.schemaVersion,
    );
    if (inspection.fileState === null) {
      throw new ToolError(
        'config_invalid',
        `Файл учётных данных ${profile.grafana.credentialsFile} недоступен для проверки состояния.`,
      );
    }
    grafanaCredentials = inspection.info;
    grafanaPassphrase = inspection.ok ? inspection.auth.ssh?.passphrase : inspection.sshPassphrase;
    grafanaData = {
      baseUrl: profile.grafana.baseUrl === null ? null : publicUrl(profile.grafana.baseUrl),
      timeoutSeconds: profile.grafana.timeoutSeconds,
      datasourceUid: profile.grafana.datasourceUid,
      metricsDatasourceUid: profile.grafana.metricsDatasourceUid,
      logsTransport: profile.grafana.logsTransport,
      credentialsFile: profile.grafana.credentialsFile,
      credentials: inspection.fileState,
    };
  }

  const connections = Object.fromEntries(
    Object.entries(profile.connections).map(([name, connection]) => {
      const outcome: ConnectionSecretOutcome =
        connection.kind === 'grafana'
          ? { secrets: grafanaCredentials, passphrase: grafanaPassphrase, invalid: false }
          : profile.schemaVersion === 2 && connection.kind !== 'ssh'
            ? connectionSecrets(
                profile,
                name,
                connection.kind,
                connection.ssh !== undefined,
                getSnapshot(profile.credentialsFile),
              )
            : {
                secrets: connection.kind === 'kubernetes' ? {} : servers[name]?.secrets,
                passphrase: undefined,
                invalid: false,
              };
      if (outcome.invalid) hasConnectionError = true;
      return [
        name,
        {
          kind: connection.kind,
          fields: publicFields(connection.fields, urlFieldSet(connection.kind)),
          secrets: outcome.secrets,
          ...(outcome.invalid ? { credentialsState: 'invalid' } : {}),
          ...(connection.ssh
            ? { ssh: { fields: connection.ssh, secrets: { passphrase: secretState(outcome.passphrase) } } }
            : {}),
        },
      ];
    }),
  );

  const warnings = [
    ...selection.rootWarnings,
    ...profile.warnings,
    ...collectCredentialWarnings(profile, getSnapshot, hasConnectionError),
  ];
  return response(
    'config',
    {
      schemaVersion: profile.schemaVersion,
      configPath: selection.rootPath,
      defaultProfile: selection.defaultProfile,
      profile: profile.name,
      profileSource: selection.source,
      profilePath: profile.path,
      credentialsPath: profile.credentialsFile,
      connections,
      fields: publicFields(profile.fieldSources, new Set(['grafana.baseUrl'])),
      grafana: grafanaData,
      grafanaCredentials,
      kubernetes: profile.kubernetes
        ? { kubeconfig: profile.kubernetes.kubeconfig, context: profile.kubernetes.context }
        : null,
      ...(profile.schemaVersion === 1 ? { servers } : {}),
      warnings,
    },
    profile.name,
    { warningCount: warnings.length },
  );
}

export function runConfigProfiles(configArgument?: string, profileArgument: string | null = null): ToolResponse {
  const summary = summarizeProfiles(configArgument, profileArgument);
  const warningCount = summary.warnings.length + summary.profiles.reduce((sum, item) => sum + item.warningCount, 0);
  return response('config profiles', summary, summary.currentProfile, {
    profileCount: summary.profiles.length,
    warningCount,
  });
}
