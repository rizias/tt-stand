import { once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { connect, createServer as tcpServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { beforeEach, expect, test } from 'vitest';
import { GrafanaTransport } from '../src/grafanaTransport.ts';
import { openSshTunnel } from '../src/ssh/tunnel.ts';
import { listen, sshFixture, token } from './fixtures/sshFixture.ts';

let bridge: Awaited<ReturnType<typeof sshFixture>>;
beforeEach(async () => {
  bridge = await sshFixture();
  return bridge.close;
});

const phases = ['SSH', 'SOCKS', 'TLS', 'body'];
test.each(phases.flatMap((phase) => [true, false].map((abort) => ({ phase, abort }))))(
  'отмена на фазе $phase, внешний сигнал $abort, повторное закрытие',
  async ({ phase, abort }) => {
    const sockets = new Set<Socket>();
    let body = false;
    const server =
      phase === 'body'
        ? createServer((_req, res) => {
            res.write('partial');
            body = true;
          })
        : tcpServer((socket) => {
            socket.resume();
          });
    server.on('connection', (socket: Socket) => {
      sockets.add(socket);
      socket.on('error', () => undefined);
      socket.once('close', () => sockets.delete(socket));
    });
    const port = await listen(server);
    bridge.policy.stall = phase === 'SOCKS';
    const ssh = phase === 'SSH' ? { ...bridge.config, port } : bridge.config;
    const baseUrl = `${phase === 'TLS' ? 'https' : 'http'}://remote.invalid:${port}`;
    const transport = new GrafanaTransport({
      credentials: { kind: 'token', token, baseUrl },
      timeoutSeconds: null,
      ssh,
    });
    const controller = new AbortController();
    const pending = (async () => {
      const sent = await transport.send('GET', baseUrl, null, controller.signal);
      try {
        return await transport.readBody(sent.response, sent.signal);
      } finally {
        sent.done();
      }
    })().catch((error: unknown) => error);
    try {
      await expect
        .poll(() => (phase === 'SOCKS' ? bridge.forwarded.length > 0 : phase === 'body' ? body : sockets.size > 0))
        .toBe(true);
      if (abort) {
        controller.abort();
        expect(await pending).toMatchObject({ errorClass: 'stream_aborted' });
      }
      await Promise.all([transport.close(), transport.close()]);
      await transport.close();
      expect(await pending).toMatchObject({ errorClass: 'stream_aborted' });
      await expect.poll(() => sockets.size).toBe(0);
      await bridge.idle();
    } finally {
      await transport.close();
      for (const socket of sockets) socket.destroy();
      server.close();
    }
  },
  7000,
);

test('незавершённая аутентификация SOCKS не блокирует close', async () => {
  const tunnel = await openSshTunnel(bridge.config, new AbortController().signal);
  const socket = connect(tunnel.proxyPort, tunnel.proxyHost);
  socket.on('error', () => undefined);
  try {
    await once(socket, 'connect');
    socket.write(Buffer.from([5, 1, 0]));
    const [reply] = await once(socket, 'data');
    expect(reply).toEqual(Buffer.from([5, 255]));
    const idle = connect(tunnel.proxyPort, tunnel.proxyHost);
    idle.on('error', () => undefined);
    try {
      await once(idle, 'connect');
      const closed = new Promise<void>((resolve) => idle.once('close', () => resolve()));
      await Promise.all([tunnel.close(), tunnel.close(), closed]);
    } finally {
      idle.destroy();
    }
    await bridge.idle();
  } finally {
    socket.destroy();
    await tunnel.close();
  }
});

test('после ошибки открытия два одновременных запроса делят одну новую сессию', async () => {
  const server = createServer((_req, res) => res.end('ok'));
  const port = await listen(server);
  const baseUrl = `http://remote.invalid:${port}`;
  const knownHostsPath = join(bridge.dir, 'retry');
  const transport = new GrafanaTransport({
    credentials: { kind: 'token', token, baseUrl },
    timeoutSeconds: 2,
    ssh: { ...bridge.config, knownHostsPath },
  });
  const read = async () => {
    const sent = await transport.sendOk('GET', baseUrl, null);
    try {
      return await sent.response.text();
    } finally {
      sent.done();
    }
  };
  try {
    await expect(read()).rejects.toMatchObject({
      errorClass: 'config_invalid',
      message: expect.stringContaining('connections.test.ssh.knownHostsPath'),
    });
    writeFileSync(knownHostsPath, readFileSync(bridge.config.knownHostsPath));
    expect(await Promise.all([read(), read()])).toEqual(['ok', 'ok']);
    expect(bridge.opened()).toBe(1);
  } finally {
    await transport.close();
    server.closeAllConnections();
    server.close();
  }
  await bridge.idle();
});
