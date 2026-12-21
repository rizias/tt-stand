const SECRET_PARAM_NAMES = new Set([
  'token',
  'access_token',
  'api_key',
  'apikey',
  'password',
  'passwd',
  'pwd',
  'secret',
  'passphrase',
  'key',
  'pfx',
  'auth',
  'authorization',
  'tlscertificatekeyfilepassword',
  'authmechanismproperties',
  'proxyusername',
  'proxypassword',
]);

const SECRET_PARAM_REGEX = new RegExp(`(?:^|[?&#])[^=#&]*?(?:${[...SECRET_PARAM_NAMES].join('|')})\\s*=`, 'iu');

export function hasSecretUrlParams(rawPart: string): boolean {
  const cleaned = rawPart.replace(/^[?#]/u, '').replace(/[\t\r\n]/gu, '');
  if (cleaned.length === 0) return false;
  for (const key of new URLSearchParams(cleaned).keys()) {
    if (SECRET_PARAM_NAMES.has(key.toLowerCase())) return true;
  }
  const nestedQuery = cleaned.indexOf('?');
  if (nestedQuery !== -1) {
    for (const key of new URLSearchParams(cleaned.slice(nestedQuery + 1)).keys()) {
      if (SECRET_PARAM_NAMES.has(key.toLowerCase())) return true;
    }
  }
  return false;
}

function redactQueryString(rawSearch: string): string {
  const cleaned = rawSearch.replace(/^\?/u, '').replace(/[\t\r\n]/gu, '');
  if (cleaned.includes('?')) return '?redacted';
  const params = new URLSearchParams(cleaned);
  for (const key of [...params.keys()]) {
    if (SECRET_PARAM_NAMES.has(key.toLowerCase())) {
      params.set(key, 'redacted');
    }
  }
  const text = params.toString();
  return text.length > 0 ? `?${text}` : '';
}

export function publicUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    const cleaned = value.replace(/[\t\r\n]/gu, '');
    if (value.includes('@') || SECRET_PARAM_REGEX.test(cleaned)) {
      return '[некорректный адрес скрыт]';
    }
    return value;
  }
  const secretQuery = hasSecretUrlParams(url.search);
  const secretHash = hasSecretUrlParams(url.hash);
  if (!['http:', 'https:', 'mongodb:', 'mongodb+srv:'].includes(url.protocol)) {
    return value.includes('@') || secretQuery || secretHash ? '[адрес с учётными данными скрыт]' : value;
  }
  const hasUserinfo = url.username.length > 0 || url.password.length > 0;
  if (!hasUserinfo && !secretQuery && !secretHash) {
    return value;
  }
  url.username = '';
  url.password = '';
  if (secretQuery) url.search = redactQueryString(url.search);
  if (secretHash) url.hash = '';
  return url.href;
}
