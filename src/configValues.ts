import { readJsonSnapshot } from './configJson.ts';
import { ArgumentError, ToolError } from './errors.ts';

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function readConfigDocument(path: string): Record<string, unknown> {
  const snapshot = readJsonSnapshot(path);
  if (snapshot.status === 'ok') return snapshot.value;
  if (snapshot.status === 'not_object') {
    throw new ToolError('config_invalid', `Поле корень в ${path} должно быть объектом`);
  }
  throw new ToolError(
    'config_invalid',
    `Файл ${path} должен содержать корректный JSON в UTF-8. Исправьте формат файла.`,
  );
}

export function validateProfileName(value: string, location: string): string {
  if (value.length === 0 || value === '.' || value === '..' || /[\\/:\u0000-\u001F]/u.test(value)) {
    throw new ArgumentError(
      `Имя профиля в ${location} должно быть одним именем каталога без разделителей пути.`,
      'config_invalid',
    );
  }
  return value;
}
