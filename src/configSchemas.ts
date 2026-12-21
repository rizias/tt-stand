type Scalar = string | number | null;

export interface FieldValue {
  value: Scalar | readonly string[];
  source: 'file' | 'default';
}

export function fieldsOf(values: Record<string, Scalar>, raw: unknown): Record<string, FieldValue> {
  const keys = new Set(Object.keys(raw ?? {}));
  return Object.fromEntries(
    Object.entries(values).map(([field, value]) => [
      field,
      { value, source: field === 'kind' || keys.has(field) ? 'file' : 'default' },
    ]),
  );
}
