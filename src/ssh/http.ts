import { isIP, type Socket } from 'node:net';
import type { ConnectionOptions } from 'node:tls';
import { SocksClient } from 'socks';
import { Agent, buildConnector, fetch, type RequestInit } from 'undici';
import { abortable } from '../cancellation.ts';
import { ToolError } from '../errors.ts';
import { openSshTunnel, type SshConfig, type SshTunnel } from './tunnel.ts';

function failed() {
  return new ToolError('ssh_connection_failed', 'Не удалось установить соединение через SSH.');
}

function bareHost(value: string) {
  return value.replace(/^\[([^\]]+)\]$/u, '$1');
}

async function connectSocket(
  proxy: SshTunnel,
  options: buildConnector.Options,
  tls: ConnectionOptions,
  timeout: number,
  signal: AbortSignal,
): Promise<Socket> {
  signal.throwIfAborted();
  const hostname = bareHost(options.hostname);
  const secure = options.protocol === 'https:';
  const port = Number(options.port || (secure ? 443 : 80));
  const info = await SocksClient.createConnection({
    command: 'connect',
    timeout,
    proxy: {
      host: proxy.proxyHost,
      port: proxy.proxyPort,
      type: 5,
      userId: proxy.proxyUsername,
      password: proxy.proxyPassword,
    },
    destination: { host: hostname, port },
  });
  const socket = info.socket;
  if (signal.aborted) {
    socket.destroy();
    throw failed();
  }
  if (!secure) return socket;
  const name = bareHost(tls.servername || options.servername || hostname);
  const servername = isIP(name) ? undefined : name;
  const destroy = () => socket.destroy(failed());
  signal.addEventListener('abort', destroy, { once: true });
  try {
    return await new Promise<Socket>((resolve, reject) => {
      const connector = buildConnector({ ...tls, servername, timeout, allowH2: false });
      connector(
        { protocol: 'https:', hostname: name, servername, port: String(port), httpSocket: socket },
        (error, connected) => {
          if (error || signal.aborted) {
            connected?.destroy();
            reject(failed());
          } else resolve(connected);
        },
      );
    });
  } catch {
    socket.destroy();
    throw failed();
  } finally {
    signal.removeEventListener('abort', destroy);
  }
}

function createAgent(proxy: SshTunnel, timeout: number, lifetime: AbortSignal, tls: ConnectionOptions = {}) {
  const connect: buildConnector.connector = (options, callback) => {
    const signal = AbortSignal.any([lifetime, proxy.signal, AbortSignal.timeout(timeout)]);
    const pending = connectSocket(proxy, options, tls, timeout, signal);
    void abortable(pending, signal).then(
      (socket) => {
        if (signal.aborted) {
          socket.destroy();
          callback(failed(), null);
        } else callback(null, socket);
      },
      () => callback(failed(), null),
    );
  };
  return new Agent({ connect, headersTimeout: 0, bodyTimeout: 0 });
}

export class SshHttpSession {
  private readonly lifetime = new AbortController();
  private readonly config: SshConfig;
  private opening?: Promise<SshTunnel>;
  private shared?: Agent;
  private readonly agents = new Set<Agent>();
  private closing?: Promise<void>;

  constructor(config: SshConfig) {
    this.config = config;
  }

  private tunnel() {
    this.opening ??= openSshTunnel(this.config, this.lifetime.signal).catch((cause: unknown) => {
      this.opening = undefined;
      throw cause;
    });
    return this.opening;
  }

  private async dispose(agent: Agent) {
    this.agents.delete(agent);
    await agent.destroy();
  }

  async send(url: string | URL, init: RequestInit & { signal: AbortSignal }, tls?: ConnectionOptions) {
    const lifetime = this.lifetime.signal;
    const request = AbortSignal.any([lifetime, init.signal]);
    request.throwIfAborted();
    const proxy = await abortable(this.tunnel(), request);
    const signal = AbortSignal.any([request, proxy.signal]);
    signal.throwIfAborted();
    const make = (scope: AbortSignal) => createAgent(proxy, Math.ceil(this.config.timeoutSeconds * 1000), scope, tls);
    const dispatcher = tls ? make(request) : (this.shared ??= make(lifetime));
    this.agents.add(dispatcher);
    const release = async () => {
      if (tls && this.agents.has(dispatcher)) await this.dispose(dispatcher);
    };
    try {
      const response = await fetch(url, { ...init, signal, dispatcher });
      return { response, signal, release };
    } catch {
      await release();
      signal.throwIfAborted();
      throw failed();
    }
  }

  close() {
    this.closing ??= Promise.resolve().then(async () => {
      this.lifetime.abort(new ToolError('stream_aborted', 'Запрос отменён.'));
      const tunnel = this.opening?.then(
        (proxy) => proxy.close(),
        () => undefined,
      );
      await Promise.all([tunnel, ...Array.from(this.agents, (agent) => this.dispose(agent))]);
    });
    return this.closing;
  }
}
