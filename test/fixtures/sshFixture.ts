import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect, isIPv6, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ssh2, { type Connection } from 'ssh2';
import { expect } from 'vitest';

export const passphrase = 'synthetic-key-secret';
export const token = 'synthetic-token-value';

export async function listen(server: Server, host = '127.0.0.1') {
  server.listen(0, host);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Нет адреса');
  return address.port;
}

function rsaKey(passphrase?: string) {
  const pair = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem', ...(passphrase ? { cipher: 'aes-256-cbc', passphrase } : {}) },
    publicKeyEncoding: { type: 'pkcs1', format: 'pem' },
  });
  const parsed = ssh2.utils.parseKey(pair.privateKey, passphrase);
  if (parsed instanceof Error) throw parsed;
  return {
    private: pair.privateKey,
    public: `ssh-rsa ${parsed.getPublicSSH().toString('base64')}`,
    parsed,
  };
}

export async function sshFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'tt-ssh-'));
  const host = rsaKey();
  const user = rsaKey(passphrase);
  const pub = user.parsed;
  const sockets = new Set<Socket>();
  const clients = new Set<Connection>();
  const forwarded: string[] = [];
  let opened = 0;
  const policy = { deny: false, stall: false };
  const sshServer = new ssh2.Server({ hostKeys: [host.private] }, (connection) => {
    opened++;
    clients.add(connection);
    connection.on('error', () => undefined);
    connection.on('close', () => clients.delete(connection));
    connection.on('authentication', (ctx) => {
      if (
        ctx.method === 'publickey' &&
        ctx.key.data.equals(pub.getPublicSSH()) &&
        (!ctx.signature || (ctx.blob && pub.verify(ctx.blob, ctx.signature, ctx.hashAlgo) === true))
      )
        ctx.accept();
      else ctx.reject();
    });
    connection.on('tcpip', (accept, reject, info) => {
      forwarded.push(info.destIP);
      if (policy.deny) {
        reject();
        return;
      }
      if (policy.stall) return;
      const socket = connect(info.destPort, isIPv6(info.destIP) ? '::1' : '127.0.0.1');
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
      socket.once('error', () => reject());
      socket.once('connect', () => {
        const channel = accept();
        channel.on('error', () => socket.destroy());
        socket.once('close', () => channel.destroy());
        channel.once('close', () => socket.destroy());
        channel.pipe(socket).pipe(channel);
      });
    });
  });
  await new Promise<void>((resolve) => sshServer.listen(0, '127.0.0.1', resolve));
  const address = sshServer.address();
  if (!address || typeof address === 'string') throw new Error('Нет адреса SSH');
  const privateKeyPath = join(dir, 'key');
  const knownHostsPath = join(dir, 'known_hosts');
  const publicKeyPath = join(dir, 'public');
  writeFileSync(privateKeyPath, user.private);
  writeFileSync(publicKeyPath, user.public);
  writeFileSync(knownHostsPath, `[127.0.0.1]:${address.port} ${host.public}\n`);
  const ssh = {
    host: '127.0.0.1',
    port: address.port,
    privateKeyPath,
    knownHostsPath,
    username: 'reader',
    timeoutSeconds: 4,
  };
  const config = { ...ssh, field: 'connections.test.ssh', passphrase };
  return {
    dir,
    ssh,
    config,
    publicKeyPath,
    forwarded,
    policy,
    opened: () => opened,
    idle: async () => {
      await expect.poll(() => clients.size + sockets.size, { timeout: 2500 }).toBe(0);
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      for (const client of clients) client.end();
      await new Promise<void>((resolve) => sshServer.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
