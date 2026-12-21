const UNIT_MS: Record<string, number> = {
  ns: 1e-6,
  us: 1e-3,
  µs: 1e-3,
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
  w: 604_800_000,
  y: 31_536_000_000,
};

const RELATIVE_PATTERN = /^([+-])((?:\d+(?:\.\d+)?(?:ns|us|µs|ms|s|m|h|d|w|y))+)$/u;
const TOKEN_PATTERN = /(\d+(?:\.\d+)?)(ns|us|µs|ms|s|m|h|d|w|y)/gu;
const NUMERIC_PATTERN = /^\d+(?:\.\d+)?$/u;
const ISO_PATTERN = /^(\d{4})-(\d{2})-(\d{2})(?:([T ])(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})?)?$/iu;

const MIN_ISO_SEC = -62_167_219_200n;
const MAX_ISO_SEC = 253_402_300_799n;
const MIN_ISO_MS = Number(MIN_ISO_SEC) * 1000;
const MAX_ISO_MS = Number(MAX_ISO_SEC) * 1000 + 999;

function inIsoMsRange(ms: number): number | null {
  return Number.isSafeInteger(ms) && ms >= MIN_ISO_MS && ms <= MAX_ISO_MS ? ms : null;
}

function parseNumericTimestampMs(trimmed: string): number | null {
  const [intPart = '', fracPart = ''] = trimmed.split('.');
  if (intPart.length > 25) return null;
  let intVal: bigint;
  try {
    intVal = BigInt(intPart);
  } catch {
    return null;
  }
  if (intPart.length <= 10 || (intPart.length === 11 && intVal < 100_000_000_000n)) {
    const msFrac = Number(fracPart.slice(0, 3).padEnd(3, '0'));
    return inIsoMsRange(Number(intVal) * 1000 + msFrac);
  }
  if (intPart.length <= 13 || (intPart.length === 14 && intVal < 100_000_000_000_000n)) {
    return inIsoMsRange(Number(intVal));
  }
  if (intPart.length <= 16 || (intPart.length === 17 && intVal < 100_000_000_000_000_000n)) {
    return inIsoMsRange(Number(intVal / 1000n));
  }
  return inIsoMsRange(Number(intVal / 1_000_000n));
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  return check.getUTCFullYear() === year && check.getUTCMonth() + 1 === month && check.getUTCDate() === day;
}

function parseIsoTimestampMs(trimmed: string): number | null {
  const match = ISO_PATTERN.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!isValidCalendarDate(year, month, day)) return null;

  const hasTime = match[4] !== undefined;
  let normalized = `${match[1]}-${match[2]}-${match[3]}`;
  if (hasTime) {
    const msPart = match[8] ? `.${match[8].slice(0, 3).padEnd(3, '0')}` : '';
    const tz = match[9] ?? 'Z';
    normalized += `T${match[5]}:${match[6]}:${match[7]}${msPart}${tz}`;
  }
  const parsed = Date.parse(normalized);
  return inIsoMsRange(parsed);
}

export function parseLogsTimestampMs(raw: string, referenceNowMs: number): number | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (trimmed === 'now') return inIsoMsRange(referenceNowMs);

  const relMatch = RELATIVE_PATTERN.exec(trimmed);
  if (relMatch) {
    const sign = relMatch[1] === '-' ? -1 : 1;
    let deltaMs = 0;
    for (const token of relMatch[2]!.matchAll(TOKEN_PATTERN)) {
      const unitMs = UNIT_MS[token[2]!];
      if (unitMs === undefined) return null;
      deltaMs += Number(token[1]) * unitMs;
    }
    if (!Number.isFinite(deltaMs)) return null;
    return inIsoMsRange(Math.trunc(referenceNowMs + sign * deltaMs));
  }

  if (NUMERIC_PATTERN.test(trimmed)) {
    return parseNumericTimestampMs(trimmed);
  }

  return parseIsoTimestampMs(trimmed);
}

export function isGoZeroTime(ms: number, nanos: number | null | undefined): boolean {
  return (ms === -6795364578872 && nanos === 654848) || (ms === -62135596800000 && (nanos ?? 0) === 0);
}

function splitSecondsAndRemainder(ms: number, nanos: number | null | undefined): { sec: bigint; rem: bigint } {
  const totalNs = BigInt(Math.trunc(ms)) * 1_000_000n + BigInt(Math.trunc(nanos ?? 0));
  let sec = totalNs / 1_000_000_000n;
  let rem = totalNs % 1_000_000_000n;
  if (rem < 0n) {
    sec -= 1n;
    rem += 1_000_000_000n;
  }
  return { sec, rem };
}

export function isRepresentableTimestamp(ms: number, nanos: number | null | undefined): boolean {
  if (!Number.isSafeInteger(ms)) return false;
  if (nanos !== null && nanos !== undefined && !Number.isSafeInteger(nanos)) return false;
  const { sec } = splitSecondsAndRemainder(ms, nanos);
  return sec >= MIN_ISO_SEC && sec <= MAX_ISO_SEC;
}

export function formatRfc3339Nano(ms: number, nanos: number | null | undefined): string {
  const { sec, rem } = splitSecondsAndRemainder(ms, nanos);
  const isoSec = new Date(Number(sec) * 1000).toISOString().slice(0, 19);
  if (rem === 0n) return `${isoSec}Z`;
  const frac = String(rem).padStart(9, '0').replace(/0+$/u, '');
  return `${isoSec}.${frac}Z`;
}
