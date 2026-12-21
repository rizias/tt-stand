import { closeSync, fstatSync, openSync, readFileSync, statSync } from 'node:fs';

export type CredentialsFileState = 'missing' | 'empty' | 'filled';

export type JsonFileSnapshot =
  | { status: 'missing' }
  | { status: 'not_regular_file'; byteLength: number | null }
  | { status: 'read_failed'; code: string | null; byteLength: number | null }
  | { status: 'empty'; byteLength: 0 }
  | { status: 'blank'; byteLength: number }
  | { status: 'invalid_utf8'; byteLength: number }
  | { status: 'invalid_json'; byteLength: number }
  | { status: 'not_object'; byteLength: number }
  | { status: 'ok'; byteLength: number; value: Record<string, unknown> };

function safeByteLength(path: string): number | null {
  try {
    return statSync(path).size;
  } catch {
    return null;
  }
}

function hasDuplicateKeys(text: string): boolean {
  const objects: Set<string>[] = [];
  for (const match of text.matchAll(/[{}]|"(?:\\.|[^"\\])*"(\s*:)?/gu)) {
    if (match[0] === '{') objects.push(new Set());
    else if (match[0] === '}') objects.pop();
    else if (match[1]) {
      const key: string = JSON.parse(match[0].slice(0, -match[1].length));
      const keys = objects.at(-1)!;
      if (keys.has(key)) return true;
      keys.add(key);
    }
  }
  return false;
}

function decodeSnapshot(bytes: Buffer): JsonFileSnapshot {
  if (bytes.length === 0) return { status: 'empty', byteLength: 0 };
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return { status: 'invalid_utf8', byteLength: bytes.length };
  }
  const normalized = text.replace(/^\uFEFF/u, '');
  if (normalized.trim().length === 0) return { status: 'blank', byteLength: bytes.length };
  let parsed: unknown;
  try {
    parsed = JSON.parse(normalized) as unknown;
  } catch {
    return { status: 'invalid_json', byteLength: bytes.length };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { status: 'not_object', byteLength: bytes.length };
  }
  if (hasDuplicateKeys(normalized)) return { status: 'invalid_json', byteLength: bytes.length };
  return { status: 'ok', byteLength: bytes.length, value: parsed as Record<string, unknown> };
}

export function readJsonSnapshot(path: string): JsonFileSnapshot {
  let descriptor: number | null = null;
  let knownSize: number | null = null;
  try {
    descriptor = openSync(path, 'r');
    const stat = fstatSync(descriptor);
    knownSize = stat.size;
    if (!stat.isFile()) return { status: 'not_regular_file', byteLength: knownSize };
    const bytes = readFileSync(descriptor);
    return decodeSnapshot(bytes);
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException)?.code ?? null;
    if (code === 'ENOENT') return { status: 'missing' };
    if (code === 'EISDIR') return { status: 'not_regular_file', byteLength: knownSize ?? safeByteLength(path) };
    return { status: 'read_failed', code, byteLength: knownSize ?? safeByteLength(path) };
  } finally {
    if (descriptor !== null) {
      try {
        closeSync(descriptor);
      } catch {
        descriptor = null;
      }
    }
  }
}

export function snapshotFileState(snapshot: JsonFileSnapshot): CredentialsFileState | null {
  if (snapshot.status === 'missing') return 'missing';
  if (snapshot.status === 'empty') return 'empty';
  if (snapshot.byteLength === null) return null;
  return snapshot.byteLength === 0 ? 'empty' : 'filled';
}
