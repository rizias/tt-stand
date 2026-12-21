import { ToolError } from './errors.ts';
import { formatRfc3339Nano, isGoZeroTime, isRepresentableTimestamp } from './logsTime.ts';

export interface DecodedLogRecord {
  [field: string]: unknown;
}

interface DataFrameField {
  name?: unknown;
}

interface RawDataFrame {
  schema?: { fields?: DataFrameField[] };
  data?: { values?: unknown[]; nanos?: unknown };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function setOwn(target: DecodedLogRecord, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function parseLabelsCell(cell: unknown, rawBodyDescription: string): Record<string, unknown> {
  if (cell === null || cell === undefined) return {};
  if (typeof cell === 'string') {
    if (cell.trim().length === 0) return {};
    try {
      const parsed = JSON.parse(cell) as unknown;
      if (isPlainObject(parsed)) return parsed;
    } catch {
      throw new ToolError('upstream_error', `Некорректная JSON-колонка labels в /api/ds/query: ${rawBodyDescription}`);
    }
  }
  if (isPlainObject(cell)) return cell;
  throw new ToolError('upstream_error', `Некорректное значение labels в /api/ds/query: ${rawBodyDescription}`);
}

interface FrameColumns {
  timeCol: unknown[];
  nanosCol: unknown[] | null;
  lineCol: unknown[] | null;
  labelsCol: unknown[];
  rowCount: number;
}

function uniqueFieldIndex(fields: DataFrameField[], name: string, rawBodyDescription: string): number {
  let found = -1;
  for (let i = 0; i < fields.length; i += 1) {
    if (fields[i]?.name !== name) continue;
    if (found !== -1) {
      throw new ToolError(
        'upstream_error',
        `Дублирующаяся колонка ${name} в DataFrame /api/ds/query: ${rawBodyDescription}`,
      );
    }
    found = i;
  }
  return found;
}

function verifiedRowCount(
  fields: DataFrameField[],
  values: unknown[],
  timeIdx: number,
  rawBodyDescription: string,
): number {
  if (fields.length !== values.length) {
    throw new ToolError('upstream_error', `Число полей и колонок в /api/ds/query не совпадает: ${rawBodyDescription}`);
  }
  const rowCount = Array.isArray(values[timeIdx]) ? values[timeIdx].length : -1;
  if (rowCount < 0 || values.some((col) => !Array.isArray(col) || col.length !== rowCount)) {
    throw new ToolError('upstream_error', `Несогласованные длины колонок в /api/ds/query: ${rawBodyDescription}`);
  }
  return rowCount;
}

function extractNanosCol(
  frame: RawDataFrame,
  timeIdx: number,
  rowCount: number,
  rawBodyDescription: string,
): unknown[] | null {
  const nanos = frame.data?.nanos;
  if (nanos === undefined || nanos === null) return null;
  if (!Array.isArray(nanos)) {
    throw new ToolError('upstream_error', `Поле data.nanos в /api/ds/query не массив: ${rawBodyDescription}`);
  }
  const col = nanos[timeIdx];
  if (col === undefined || col === null) return null;
  if (!Array.isArray(col) || col.length !== rowCount) {
    throw new ToolError('upstream_error', `Несогласованная длина data.nanos в /api/ds/query: ${rawBodyDescription}`);
  }
  return col as unknown[];
}

function extractColumns(frame: RawDataFrame, rawBodyDescription: string): FrameColumns | null {
  const fields = frame.schema?.fields;
  const values = frame.data?.values;
  if (!Array.isArray(fields) || !Array.isArray(values)) {
    throw new ToolError('upstream_error', `Некорректная структура DataFrame в /api/ds/query: ${rawBodyDescription}`);
  }
  if (fields.length === 0 && values.length === 0) return null;

  const timeIdx = uniqueFieldIndex(fields, 'Time', rawBodyDescription);
  const lineIdx = uniqueFieldIndex(fields, 'Line', rawBodyDescription);
  const labelsIdx = uniqueFieldIndex(fields, 'labels', rawBodyDescription);
  if (fields.length !== values.length || timeIdx === -1 || labelsIdx === -1) {
    throw new ToolError(
      'upstream_error',
      `В DataFrame /api/ds/query нарушена схема колонок Time/labels: ${rawBodyDescription}`,
    );
  }

  const rowCount = verifiedRowCount(fields, values, timeIdx, rawBodyDescription);
  if (rowCount === 0) return null;

  return {
    timeCol: values[timeIdx] as unknown[],
    nanosCol: extractNanosCol(frame, timeIdx, rowCount, rawBodyDescription),
    lineCol: lineIdx === -1 ? null : (values[lineIdx] as unknown[]),
    labelsCol: values[labelsIdx] as unknown[],
    rowCount,
  };
}

function decodeRowTimestamp(
  cols: FrameColumns,
  rowIndex: number,
  rawBodyDescription: string,
): { ms: number; nanos: number | null; zeroTime: boolean } {
  const ms = cols.timeCol[rowIndex];
  if (typeof ms !== 'number' || !Number.isSafeInteger(ms)) {
    throw new ToolError('upstream_error', `Некорректное значение Time в /api/ds/query: ${rawBodyDescription}`);
  }
  let nanos: number | null = null;
  if (cols.nanosCol !== null) {
    const nanoRaw = cols.nanosCol[rowIndex];
    if (typeof nanoRaw !== 'number' || !Number.isSafeInteger(nanoRaw)) {
      throw new ToolError('upstream_error', `Некорректное значение nanos в /api/ds/query: ${rawBodyDescription}`);
    }
    nanos = nanoRaw;
  }
  const zeroTime = isGoZeroTime(ms, nanos);
  if (!zeroTime && !isRepresentableTimestamp(ms, nanos)) {
    throw new ToolError('upstream_error', `Внедиапазонное значение Time в /api/ds/query: ${rawBodyDescription}`);
  }
  return { ms, nanos, zeroTime };
}

function decodeRow(cols: FrameColumns, rowIndex: number, rawBodyDescription: string): DecodedLogRecord {
  const { ms, nanos, zeroTime } = decodeRowTimestamp(cols, rowIndex, rawBodyDescription);
  const line = cols.lineCol?.[rowIndex];
  if (line !== undefined && line !== null && typeof line !== 'string') {
    throw new ToolError('upstream_error', `Некорректное значение Line в /api/ds/query: ${rawBodyDescription}`);
  }
  const labels = parseLabelsCell(cols.labelsCol[rowIndex], rawBodyDescription);
  const record: DecodedLogRecord = {};
  for (const [key, value] of Object.entries(labels)) {
    setOwn(record, key, value);
  }
  if (!zeroTime) setOwn(record, '_time', formatRfc3339Nano(ms, nanos));
  if (typeof line === 'string' && (!zeroTime || line.length > 0)) setOwn(record, '_msg', line);
  return record;
}

function validateResultA(resultA: Record<string, unknown>, rawBodyDescription: string): void {
  const hasError = resultA.error !== undefined && resultA.error !== null && resultA.error !== '';
  const hasMessage = typeof resultA.message === 'string' && resultA.message.length > 0;
  const statusNum = resultA.status === undefined || resultA.status === null ? null : Number(resultA.status);
  const failedStatus = statusNum !== null && (!Number.isFinite(statusNum) || statusNum >= 400);
  if (hasError || hasMessage || failedStatus) {
    throw new ToolError('upstream_error', `Запрос /api/ds/query отклонён сервером: ${rawBodyDescription}`);
  }
}

export function decodeDsQueryResponse(value: unknown, rawBodyDescription: string): DecodedLogRecord[] {
  if (!isPlainObject(value) || !isPlainObject(value.results) || !isPlainObject(value.results.A)) {
    throw new ToolError('upstream_error', `Ответ /api/ds/query имеет неожиданную форму: ${rawBodyDescription}`);
  }
  const resultA = value.results.A;
  validateResultA(resultA, rawBodyDescription);
  if (resultA.frames === undefined || resultA.frames === null) return [];
  if (!Array.isArray(resultA.frames)) {
    throw new ToolError('upstream_error', `Поле frames ответа /api/ds/query не массив: ${rawBodyDescription}`);
  }

  const records: DecodedLogRecord[] = [];
  for (const frame of resultA.frames) {
    if (!isPlainObject(frame)) {
      throw new ToolError('upstream_error', `Элемент frames /api/ds/query не объект: ${rawBodyDescription}`);
    }
    const cols = extractColumns(frame as RawDataFrame, rawBodyDescription);
    if (cols === null) continue;
    for (let i = 0; i < cols.rowCount; i += 1) {
      records.push(decodeRow(cols, i, rawBodyDescription));
    }
  }
  return records;
}
