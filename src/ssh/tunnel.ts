import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { channel } from 'node:diagnostics_channel';
import { Socket } from 'node:net';
import socks, { type SocksServer } from '@mongodb-js/socksv5';
import ssh2, { Client, type ClientChannel, type ParsedKey } from 'ssh2';
import { ToolError } from '../errors.ts';
import type { SshAccess } from '../configDefs.ts';
import { abortable } from '../cancellation.ts';
import { knownHostVerifier } from './knownHosts.ts';

const { auth, createServer } = socks;

export interface SshConfig extends SshAccess {
  field: string;
  passphrase?: string;
  onForwardError?: (error: ToolError) => void;
}

export interface SshTunnel {
  readonly proxyHost: string;
  readonly proxyPort: number;
  readonly proxyUsername: string;
  readonly proxyPassword: string;
  readonly signal: AbortSignal;
  close(): Promise<void>;
}

async function sshFile(path: string, field: string, signal: AbortSignal): Promise<Buffer> {
  try {
    signal.throwIfAborted();
    const contents = readFile(path, { signal }).then((buffer) => {
      if (signal.aborted) {
        buffer.fill(0);
        signal.throwIfAborted();
      }
      return buffer;
    });
    return await abortable(contents, signal);
  } catch {
    signal.throwIfAborted();
    throw new ToolError(
      'config_invalid',
      `Не удалось прочитать файл SSH в поле ${field}. Проверьте путь и доступ к файлу.`,
    );
  }
}

function connectionError(cause: unknown, hostRejected: boolean): ToolError {
  if (hostRejected) return new ToolError('ssh_host_key_invalid', 'SSH-сервер не прошёл проверку known_hosts.');
  const level = cause instanceof Error && 'level' in cause ? cause.level : undefined;
  if (level === 'client-authentication') return new ToolError('ssh_auth_failed', 'SSH-сервер отклонил аутентификацию.');
  return new ToolError('ssh_connection_failed', 'Не удалось установить или сохранить SSH-подключение.');
}

function verifyPrivateKey(key: Buffer, passphrase?: string) {
  const parsed: ParsedKey | ParsedKey[] | Error = ssh2.utils.parseKey(key, passphrase);
  const first = Array.isArray(parsed) ? parsed[0] : parsed;
  if (parsed instanceof Error || !first || first instanceof Error || !first.isPrivateKey()) {
    throw new ToolError('ssh_auth_failed', 'Проверьте приватный ключ SSH и пароль к нему.');
  }
}

async function connectSsh(client: Client, config: SshConfig, signal: AbortSignal) {
  const { host, port, username, passphrase, field } = config;
  const hosts = await sshFile(config.knownHostsPath, `${field}.knownHostsPath`, signal);
  const verify = knownHostVerifier(hosts.toString('utf8'), host, port);
  const key = await sshFile(config.privateKeyPath, `${field}.privateKeyPath`, signal);
  try {
    signal.throwIfAborted();
    verifyPrivateKey(key, passphrase);
    let hostRejected = false;
    const pending = new Promise<void>((resolve, reject) => {
      client.once('ready', resolve);
      client.once('error', (cause) => reject(connectionError(cause, hostRejected)));
      client.once('close', () => reject(connectionError(undefined, hostRejected)));
      client.connect({
        host,
        port,
        username,
        privateKey: key,
        passphrase,
        readyTimeout: config.timeoutSeconds * 1000,
        keepaliveInterval: 10000,
        keepaliveCountMax: 3,
        hostVerifier: (hostKey: Buffer) => {
          hostRejected = !verify(hostKey);
          return !hostRejected;
        },
      });
    });
    await abortable(pending, signal);
  } finally {
    key.fill(0);
  }
}

interface TunnelResources {
  readonly sockets: Set<Socket>;
  readonly channels: Set<ClientChannel>;
  readonly failure: AbortController;
  closing: boolean;
  onForwardError?: SshConfig['onForwardError'];
}

function bridge(client: Client, resources: TunnelResources): SocksServer {
  const server = createServer((request, accept, deny) => {
    if (resources.closing) {
      deny();
      return;
    }
    try {
      client.forwardOut(request.srcAddr, request.srcPort, request.dstAddr, request.dstPort, (error, channel) => {
        if (error) {
          deny();
          return;
        }
        const socket = resources.closing ? undefined : accept(true);
        if (!socket) {
          channel.destroy();
          deny();
          return;
        }
        resources.channels.add(channel);
        const dispose = (): void => {
          socket.destroy();
          channel.destroy();
          resources.channels.delete(channel);
        };
        socket.once('error', dispose);
        socket.once('close', dispose);
        channel.once('error', dispose);
        channel.once('close', dispose);
        socket.pipe(channel).pipe(socket);
      });
    } catch {
      deny();
      resources.onForwardError?.(connectionError(undefined, false));
    }
  });
  return server;
}

function trackSockets(port: number, resources: TunnelResources) {
  const connections = channel('net.server.socket');
  const track = (event: unknown) => {
    if (!event || typeof event !== 'object' || !('socket' in event)) return;
    const { socket } = event;
    if (!(socket instanceof Socket) || socket.localPort !== port || socket.localAddress !== '127.0.0.1') return;
    if (resources.closing) {
      socket.destroy();
      return;
    }
    resources.sockets.add(socket);
    socket.once('close', () => resources.sockets.delete(socket));
  };
  connections.subscribe(track);
  return () => connections.unsubscribe(track);
}

async function listen(server: SocksServer, resources: TunnelResources) {
  const proxyUsername = randomBytes(24).toString('hex');
  const proxyPassword = randomBytes(24).toString('hex');
  const proxyHost = '127.0.0.1';
  server.useAuth(
    auth.UserPassword((username, password, complete) =>
      complete(!resources.closing && username === proxyUsername && password === proxyPassword),
    ),
  );
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, proxyHost, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw connectionError(undefined, false);
  return { proxyHost, proxyPort: address.port, proxyUsername, proxyPassword };
}

export async function openSshTunnel(config: SshConfig, signal: AbortSignal): Promise<SshTunnel> {
  const client = new Client();
  const resources: TunnelResources = {
    sockets: new Set(),
    channels: new Set(),
    failure: new AbortController(),
    closing: false,
    onForwardError: config.onForwardError,
  };
  let server: SocksServer | undefined;
  let unsubscribe: (() => void) | undefined;
  let closing: Promise<void> | undefined;
  const close = () => {
    resources.closing = true;
    closing ??= Promise.resolve().then(async () => {
      const listener = server;
      const listenerClosed = listener ? new Promise<void>((resolve) => listener.close(() => resolve())) : undefined;
      for (const socket of resources.sockets) socket.destroy();
      for (const channel of resources.channels) channel.destroy();
      client.destroy();
      await listenerClosed;
      unsubscribe?.();
    });
    return closing;
  };
  const failure = resources.failure;
  const fail = () => {
    if (!resources.closing) failure.abort(connectionError(undefined, false));
  };
  const deadline = AbortSignal.timeout(Math.ceil(config.timeoutSeconds * 1000));
  const connecting = AbortSignal.any([signal, deadline, failure.signal]);
  try {
    await connectSsh(client, config, connecting);
    client.on('error', fail);
    client.on('close', fail);
    server = bridge(client, resources);
    server.on('error', fail);
    const proxy = await listen(server, resources);
    unsubscribe = trackSockets(proxy.proxyPort, resources);
    connecting.throwIfAborted();
    return { ...proxy, signal: failure.signal, close };
  } catch (cause) {
    await close();
    signal.throwIfAborted();
    throw cause instanceof ToolError ? cause : connectionError(undefined, false);
  }
}
