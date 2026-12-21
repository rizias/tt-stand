import { ToolError } from './errors.ts';
import { type BodyRead, type GrafanaTransport, type SentRequest } from './grafanaTransport.ts';

export const LOGS_DATASOURCE_TYPES = ['victoriametrics-logs-datasource'] as const;
export const METRICS_DATASOURCE_TYPES = [
  'prometheus',
  'victoriametrics-metrics-datasource',
  'victoriametrics-datasource',
] as const;

export interface DatasourceCandidate {
  uid: string;
  name: string;
  type: string;
  isDefault?: boolean;
}

export type DatasourceAmbiguityMode = 'strict' | 'unique-default';
export type ExplicitUidSource = 'flag' | 'profile';

export interface ResolveDatasourceOptions {
  ambiguity?: DatasourceAmbiguityMode;
  explicitSource?: ExplicitUidSource;
}

export interface Datasource {
  uid: string;
  publicUid: string;
  name: string;
  type: string | null;
  candidates: DatasourceCandidate[];
  selectedByDefault?: boolean;
}

export type DatasourceRole = 'logs' | 'metrics' | 'other';

export interface ListedDatasource {
  uid: string | null;
  usable: boolean;
  name: string;
  type: string;
  isDefault: boolean;
  role: DatasourceRole;
}

function typesText(types: readonly string[]): string {
  return types.length === 1 ? `с типом ${types[0]}` : `с типом из перечня: ${types.join(', ')}`;
}

async function requestDatasourceList(transport: GrafanaTransport, settingName: string): Promise<SentRequest> {
  try {
    return await transport.sendOk('GET', `${transport.baseUrl}/api/datasources`, null);
  } catch (cause) {
    if (cause instanceof ToolError && cause.errorClass === 'datasource_list_forbidden') {
      throw new ToolError(
        cause.errorClass,
        `${cause.message} Укажите источник явно флагом --datasource-uid <uid> ` +
          `или настройкой ${settingName} в файле конфигурации.`,
      );
    }
    throw cause;
  }
}

function parseDatasourceList(
  sent: SentRequest,
  transport: GrafanaTransport,
): Promise<{ value: unknown; body: BodyRead }> {
  return transport.readJsonBody(sent.response, sent.signal, 'Список источников данных');
}

function safeItemLabel(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return '(нечитаемое значение)';
  }
}

function uidProblem(uid: unknown): string | null {
  if (uid === undefined) return 'поле uid отсутствует';
  if (typeof uid !== 'string') return `поле uid не строка: ${safeItemLabel(uid)}`;
  if (uid.length === 0) return 'поле uid — пустая строка';
  if (uid === '.' || uid === '..') return `поле uid равно «${uid}»`;
  try {
    encodeURIComponent(uid);
  } catch {
    return 'поле uid содержит некорректный суррогат Unicode';
  }
  return null;
}

interface RawCandidate {
  uid?: unknown;
  name?: unknown;
  type?: unknown;
  isDefault?: unknown;
}

function validateCandidates(
  rawList: unknown[],
  types: readonly string[],
  transport: GrafanaTransport,
  settingName: string,
  rawBody: string,
): { candidates: DatasourceCandidate[]; rawUids: string[] } {
  const matching = rawList.filter(
    (item): item is RawCandidate =>
      item !== null &&
      typeof item === 'object' &&
      typeof (item as RawCandidate).type === 'string' &&
      types.includes((item as RawCandidate).type as string),
  );
  for (const item of matching) {
    const problem = uidProblem(item.uid);
    if (problem === null) continue;
    const itemName = safeItemLabel(item.name);
    const itemType = safeItemLabel(item.type);
    throw new ToolError(
      'upstream_error',
      transport.safeDiagnostic(
        `Grafana вернула источник данных ${itemName} (${itemType}), у которого ${problem}: ` +
          `такое значение нельзя передать сегментом пути /api/datasources/proxy/uid/<uid>/. ` +
          `Задайте источник явно: ${settingName} в файле конфигурации. Тело ответа: ${rawBody}`,
      ),
    );
  }
  const rawUids = matching.map((item) => item.uid as string);
  const candidates = matching.map((item) => {
    const rawUid = item.uid as string;
    const rawName = typeof item.name === 'string' && item.name.length > 0 ? item.name : rawUid;
    return {
      uid: transport.redactMetadata(rawUid),
      name: transport.redactMetadata(rawName),
      type: item.type as string,
      isDefault: item.isDefault === true,
    };
  });
  return { candidates, rawUids };
}

function roleOfType(type: string): DatasourceRole {
  if ((LOGS_DATASOURCE_TYPES as readonly string[]).includes(type)) return 'logs';
  if ((METRICS_DATASOURCE_TYPES as readonly string[]).includes(type)) return 'metrics';
  return 'other';
}

export async function listDatasources(transport: GrafanaTransport): Promise<ListedDatasource[]> {
  const sent = await requestDatasourceList(transport, 'grafana.datasourceUid');
  let parsed: { value: unknown; body: BodyRead };
  try {
    parsed = await parseDatasourceList(sent, transport);
  } finally {
    sent.done();
  }
  const list = parsed.value;
  if (!Array.isArray(list)) {
    throw new ToolError(
      'upstream_error',
      `Список источников данных пришёл не массивом: ${transport.describeBody(parsed.body)}`,
    );
  }
  const items: ListedDatasource[] = [];
  for (const raw of list) {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const item = raw as RawCandidate;
    if (typeof item.type !== 'string') continue;
    const usable = uidProblem(item.uid) === null;
    const rawUid = usable ? (item.uid as string) : null;
    const rawName = typeof item.name === 'string' && item.name.length > 0 ? item.name : (rawUid ?? item.type);
    items.push({
      uid: rawUid === null ? null : transport.redactMetadata(rawUid),
      usable,
      name: transport.redactMetadata(rawName),
      type: item.type,
      isDefault: item.isDefault === true,
      role: roleOfType(item.type),
    });
  }
  return items;
}

function ambiguousError(
  transport: GrafanaTransport,
  types: readonly string[],
  settingName: string,
  candidates: DatasourceCandidate[],
  reason: string,
): ToolError {
  const listed = candidates.map((item) => `${item.name} (uid: ${item.uid})`).join(', ');
  return new ToolError(
    'datasource_ambiguous',
    transport.safeDiagnostic(
      `${reason} ${typesText(types)}: ${listed}. ` +
        `Выберите один явно флагом --datasource-uid <uid> или закрепите ${settingName} в файле профиля.`,
    ),
    null,
    {
      datasource: null,
      datasourceType: null,
      datasourceUid: null,
      datasourceNote: null,
      datasourceCandidates: candidates,
    },
  );
}

export async function resolveDatasource(
  transport: GrafanaTransport,
  explicitUid: string | null,
  types: readonly string[],
  settingName: string,
  options: ResolveDatasourceOptions = {},
): Promise<Datasource> {
  if (explicitUid) {
    const name = options.explicitSource === 'flag' ? 'задан флагом --datasource-uid' : 'задан в конфигурации';
    return { uid: explicitUid, publicUid: transport.redactMetadata(explicitUid), name, type: null, candidates: [] };
  }

  const sent = await requestDatasourceList(transport, settingName);
  let parsed: { value: unknown; body: BodyRead };
  try {
    parsed = await parseDatasourceList(sent, transport);
  } finally {
    sent.done();
  }

  const list = parsed.value;
  if (!Array.isArray(list)) {
    throw new ToolError(
      'upstream_error',
      `Список источников данных пришёл не массивом: ${transport.describeBody(parsed.body)}`,
    );
  }

  const rawBody = transport.describeBody(parsed.body);
  const { candidates, rawUids } = validateCandidates(list, types, transport, settingName, rawBody);

  if (candidates.length === 0) {
    throw new ToolError(
      'datasource_not_found',
      `Среди источников данных Grafana нет ни одного ${typesText(types)}. ` +
        `Укажите источник явно: --datasource-uid или ${settingName} в файле конфигурации.`,
    );
  }

  const ambiguity = options.ambiguity ?? (settingName === 'grafana.datasourceUid' ? 'strict' : 'unique-default');
  if (candidates.length > 1) {
    if (ambiguity === 'unique-default') {
      const defaults = candidates
        .map((candidate, index) => ({ candidate, rawUid: rawUids[index] as string }))
        .filter((entry) => entry.candidate.isDefault === true);
      if (defaults.length === 1) {
        const picked = defaults[0]!;
        return {
          uid: picked.rawUid,
          publicUid: picked.candidate.uid,
          name: picked.candidate.name,
          type: picked.candidate.type,
          candidates,
          selectedByDefault: true,
        };
      }
      const reason =
        defaults.length === 0
          ? 'Найдено несколько источников данных Grafana без единственного источника по умолчанию'
          : 'Найдено несколько источников данных Grafana с отметкой по умолчанию';
      throw ambiguousError(transport, types, settingName, candidates, reason);
    }
    throw ambiguousError(transport, types, settingName, candidates, 'Найдено несколько источников данных Grafana');
  }

  const chosen = candidates[0] as DatasourceCandidate;
  return { uid: rawUids[0] as string, publicUid: chosen.uid, name: chosen.name, type: chosen.type, candidates };
}
