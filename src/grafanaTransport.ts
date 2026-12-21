import { readCredentials, type Credentials } from './credentials.ts';
import { ToolError } from './errors.ts';
import { hasSecretUrlParams } from './urlRedaction.ts';

import { requireGrafana, type Profile } from './profile.ts';
import { SshHttpSession } from './ssh/http.ts';
import type { SshConfig } from './ssh/tunnel.ts';

export type HttpResponse = Pick<Response, 'ok' | 'status' | 'statusText' | 'redirected' | 'body' | 'text'> & {
  headers: Pick<Headers, 'get'>;
};

export function profileTransport(profile: Profile, observer?: RequestObserver) {
  const grafana = requireGrafana(profile);
  const credentials = readCredentials(
    grafana.credentialsFile,
    grafana.baseUrl,
    profile.name,
    grafana.credentialsKey,
    profile.schemaVersion,
  );
  const ssh = grafana.ssh && {
    ...grafana.ssh,
    field: `connections.${grafana.credentialsKey}.ssh`,
    passphrase: credentials.ssh?.passphrase,
  };
  return new GrafanaTransport({ credentials, timeoutSeconds: grafana.timeoutSeconds, observer, ssh });
}

export async function withGrafana<T>(
  profile: Profile,
  use: (get: () => GrafanaTransport) => Promise<T>,
  observer?: RequestObserver,
): Promise<T> {
  let transport: GrafanaTransport | undefined;
  try {
    return await use(() => (transport ??= profileTransport(profile, observer)));
  } finally {
    await transport?.close();
  }
}

export interface GrafanaTransportOptions {
  ssh?: SshConfig;
  credentials: Credentials;
  timeoutSeconds: number | null;
  observer?: RequestObserver;
}

export interface RequestStart {
  at: string;
  method: 'GET' | 'POST';
  path: string;
  phase?: 'setup' | 'operation';
}

export interface RequestEnd {
  durationMs: number;
  status: number | null;
  redirected: boolean;
  aborted: boolean;
  error: string | null;
}

export type RequestObserver = (start: RequestStart) => (end: RequestEnd) => void;

export type RequestBody = URLSearchParams | { json: unknown } | null;

export interface SentRequest {
  response: HttpResponse;
  signal: AbortSignal;
  done: () => void;
}

export interface BodyRead {
  text: string | null;
  readError: string | null;
}

export function isPluginProxyRouteDenied(status: number, rawText: string | null): boolean {
  if (status !== 403 || rawText === null) return false;
  try {
    const parsed = JSON.parse(rawText) as { message?: unknown } | null;
    return parsed !== null && typeof parsed === 'object' && parsed.message === 'plugin proxy route access denied';
  } catch {
    return false;
  }
}

export function bodyDescription(body: BodyRead): string {
  if (body.readError !== null) return `тело ответа не прочитано: ${body.readError}`;
  if (body.text === null || body.text.length === 0) return 'тело ответа пустое';
  return body.text;
}

export class GrafanaTransport {
  private readonly lifetime = new AbortController();
  private readonly session?: SshHttpSession;
  private readonly credentials: Credentials;
  private readonly timeoutMs: number | null;
  private readonly observer: RequestObserver | undefined;

  constructor(options: GrafanaTransportOptions) {
    this.credentials = options.credentials;
    if (options.ssh) this.session = new SshHttpSession(options.ssh);
    this.observer = options.observer;
    this.timeoutMs = options.timeoutSeconds === null ? null : Math.round(options.timeoutSeconds * 1000);
  }

  async close() {
    this.lifetime.abort(new ToolError('stream_aborted', 'Запрос Grafana отменён.'));
    await this.session?.close();
  }

  get baseUrl(): string {
    return this.credentials.baseUrl;
  }

  get timeoutSeconds(): number | null {
    return this.timeoutMs === null ? null : this.timeoutMs / 1000;
  }

  private authHeader(): string {
    if (this.credentials.kind === 'basic') {
      const raw = `${this.credentials.login}:${this.credentials.password}`;
      return `Basic ${Buffer.from(raw, 'utf8').toString('base64')}`;
    }
    return `Bearer ${this.credentials.token}`;
  }

  async send(method: 'GET' | 'POST', url: string, body: RequestBody, external?: AbortSignal): Promise<SentRequest> {
    const started = performance.now();
    const notify = this.observe(method, url);
    const controller = new AbortController();
    let signal = AbortSignal.any([this.lifetime.signal, controller.signal, ...(external ? [external] : [])]);
    let response: HttpResponse | null = null;
    let requestError: string | null = null;
    let finished = false;
    const timer =
      this.timeoutMs === null
        ? null
        : setTimeout(
            () =>
              controller.abort(
                new ToolError(
                  'timeout_client',
                  `Ответ не получен целиком за ${this.timeoutSeconds} с. Истёк таймаут tt-stand (grafana.timeoutSeconds).`,
                ),
              ),
            this.timeoutMs,
          );
    const done = (): void => {
      if (timer !== null) clearTimeout(timer);
      if (finished) return;
      finished = true;
      notify?.({
        durationMs: performance.now() - started,
        status: response?.status ?? null,
        redirected: response?.redirected ?? false,
        aborted: signal.aborted,
        error: requestError,
      });
    };

    const { headers, payload } = this.encodeBody(body);

    try {
      const init = { method, headers, body: payload, signal };
      if (this.session) {
        const sent = await this.session.send(url, init);
        response = sent.response;
        signal = sent.signal;
      } else response = await fetch(url, init);
    } catch (cause) {
      const error = this.transportError(cause, signal);
      requestError = error.message;
      done();
      throw error;
    }
    return { response, signal, done };
  }

  private encodeBody(body: RequestBody): { headers: Record<string, string>; payload: string | undefined } {
    const headers: Record<string, string> = {
      Authorization: this.authHeader(),
      Accept: '*/*',
    };
    if (body === null) return { headers, payload: undefined };
    if (body instanceof URLSearchParams) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      return { headers, payload: body.toString() };
    }
    headers['Content-Type'] = 'application/json';
    return { headers, payload: JSON.stringify(body.json) };
  }

  private observe(method: 'GET' | 'POST', url: string): ReturnType<RequestObserver> | undefined {
    if (this.observer === undefined) return undefined;
    let path = url;
    try {
      path = new URL(url).pathname;
    } catch {
      path = 'неверный URL';
    }
    const phase = method === 'GET' && path.endsWith('/api/datasources') ? 'setup' : 'operation';
    return this.observer({ at: new Date().toISOString(), method, path: this.redactMetadata(path), phase });
  }

  async sendOk(method: 'GET' | 'POST', url: string, body: RequestBody): Promise<SentRequest> {
    const sent = await this.send(method, url, body);
    if (sent.response.ok) return sent;
    let read: BodyRead;
    try {
      read = await this.readBody(sent.response, sent.signal);
    } finally {
      sent.done();
    }
    throw this.statusError(sent.response, url, read);
  }

  async readBody(response: HttpResponse, signal: AbortSignal): Promise<BodyRead> {
    try {
      return { text: await response.text(), readError: null };
    } catch (cause) {
      if (signal.aborted) throw this.transportError(cause, signal);
      return { text: null, readError: this.errorDescription(cause) };
    }
  }

  async readJsonBody(
    response: HttpResponse,
    signal: AbortSignal,
    what: string,
  ): Promise<{ value: unknown; body: BodyRead }> {
    const body = await this.readBody(response, signal);
    if (body.readError !== null) {
      throw new ToolError('upstream_error', `${what} не разобран: ${this.describeBody(body)}`);
    }
    try {
      return { value: JSON.parse(body.text as string) as unknown, body };
    } catch {
      throw new ToolError('upstream_error', `${what} не разобран: ${this.describeBody(body)}`);
    }
  }

  transportError(cause: unknown, signal: AbortSignal): ToolError {
    if (signal.aborted)
      return signal.reason instanceof ToolError
        ? signal.reason
        : new ToolError('stream_aborted', 'Запрос Grafana отменён.');
    if (cause instanceof ToolError) return cause;
    return new ToolError('upstream_error', `Запрос не выполнен: ${this.errorDescription(cause)}`);
  }

  errorDescription(cause: unknown): string {
    return this.session ? 'Соединение с Grafana через SSH прервано.' : this.safeDiagnostic(cause);
  }

  describeBody(body: BodyRead): string {
    return this.safeDiagnostic(bodyDescription(body));
  }

  private configuredSecrets(): string[] {
    if (this.credentials.kind === 'basic') {
      const pair = Buffer.from(`${this.credentials.login}:${this.credentials.password}`, 'utf8').toString('base64');
      return [this.credentials.login, this.credentials.password, pair, this.authHeader()];
    }
    return [this.credentials.token, this.authHeader()];
  }

  private secretVariants(secret: string): string[] {
    const variants = [secret];
    const jsonEscaped = JSON.stringify(secret).slice(1, -1);
    if (jsonEscaped.length > 0 && jsonEscaped !== secret) variants.push(jsonEscaped);
    try {
      const encoded = encodeURIComponent(secret);
      if (encoded.length > 0 && !variants.includes(encoded)) variants.push(encoded);
    } catch {
      return variants;
    }
    return variants;
  }

  private expandSecrets(secrets: string[]): string[] {
    if (this.credentials.ssh?.passphrase) secrets.push(this.credentials.ssh.passphrase);
    const expanded: string[] = [];
    for (const secret of secrets) {
      if (secret.length === 0) continue;
      for (const variant of this.secretVariants(secret)) {
        if (!expanded.includes(variant)) expanded.push(variant);
      }
    }
    return expanded;
  }

  redactMetadata(value: string): string {
    const rawSecrets =
      this.credentials.kind === 'basic'
        ? [
            this.credentials.password,
            Buffer.from(`${this.credentials.login}:${this.credentials.password}`, 'utf8').toString('base64'),
            this.authHeader(),
            ...(this.credentials.login.length >= 3 ? [this.credentials.login] : []),
          ]
        : [this.credentials.token, this.authHeader()];
    if (this.credentials.ssh?.passphrase) rawSecrets.push(this.credentials.ssh.passphrase);
    let out = value;
    for (const secret of rawSecrets) {
      if (secret.length === 0) continue;
      for (const variant of this.secretVariants(secret)) {
        if (out === variant) return '[скрыто]';
        if (secret.length >= 3 && out.includes(variant)) {
          out = out.split(variant).join('[скрыто]');
        }
      }
    }
    return out;
  }

  private hasUnsafeBaseUrl(): string | null {
    const baseUrl = this.credentials.baseUrl;
    try {
      const parsed = new URL(baseUrl);
      if (
        parsed.username ||
        parsed.password ||
        hasSecretUrlParams(parsed.search) ||
        hasSecretUrlParams(parsed.hash) ||
        (!['http:', 'https:'].includes(parsed.protocol) && baseUrl.includes('@'))
      ) {
        return 'Адрес Grafana содержит учётные данные или имеет неверный формат.';
      }
    } catch {
      if (baseUrl.includes('@') || hasSecretUrlParams(baseUrl)) return 'Адрес Grafana имеет неверный формат.';
    }
    return null;
  }

  safeDiagnostic(value: unknown): string {
    let message: string;
    try {
      const raw = value instanceof Error ? value.message : value;
      message = typeof raw === 'string' ? raw : String(raw);
    } catch {
      message = 'Неизвестная ошибка подключения.';
    }
    const unsafeBase = this.hasUnsafeBaseUrl();
    if (unsafeBase !== null) return unsafeBase;
    const secrets = this.expandSecrets(this.configuredSecrets());
    if (secrets.some((secret) => message.includes(secret))) {
      return 'Запрос к Grafana завершился ошибкой подключения.';
    }
    return message.replace(/(https?:\/\/)[^/?#\s]*@/giu, '$1');
  }

  statusError(response: HttpResponse, url: string, body: BodyRead): ToolError {
    const description = this.describeBody(body);
    const statusText = this.safeDiagnostic(response.statusText);
    if (response.status === 403 && url.endsWith('/api/datasources')) {
      return new ToolError(
        'datasource_list_forbidden',
        `Список источников данных недоступен этой учётной записи (403): ${description}.`,
      );
    }
    if (response.status === 401 || response.status === 403) {
      return new ToolError('auth_failed', `Сервер ответил кодом ${response.status} ${statusText}: ${description}`);
    }
    return new ToolError('upstream_error', `Сервер ответил кодом ${response.status} ${statusText}: ${description}`);
  }
}
