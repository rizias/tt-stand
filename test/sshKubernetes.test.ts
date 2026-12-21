import { generate } from 'selfsigned';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as secureServer } from 'node:https';
import { isIPv6 } from 'node:net';
import { join } from 'node:path';
import { beforeEach, expect, test } from 'vitest';
import { runK8sCommand } from '../src/commands/k8s.ts';
import { K8sSession } from '../src/k8s/session.ts';
import { parseProfile } from '../src/profile.ts';
import { listen, passphrase, sshFixture, token } from './fixtures/sshFixture.ts';

let bridge: Awaited<ReturnType<typeof sshFixture>>;
beforeEach(async () => {
  bridge = await sshFixture();
  return bridge.close;
});

function kubeconfig(cluster: Record<string, unknown>, user: Record<string, unknown>) {
  const path = join(bridge.dir, 'kube.json');
  writeFileSync(
    path,
    JSON.stringify({
      apiVersion: 'v1',
      kind: 'Config',
      clusters: [{ name: 'mock', cluster }],
      users: [{ name: 'reader', user }],
      contexts: [{ name: 'test', context: { cluster: 'mock', user: 'reader' } }],
      'current-context': 'test',
    }),
  );
  return path;
}

async function log(cluster: Record<string, unknown>, user: Record<string, unknown>) {
  const path = join(bridge.dir, 'credentials.json');
  writeFileSync(path, JSON.stringify({ cluster: { ssh: { passphrase } } }));
  const profile = parseProfile(
    {
      schemaVersion: 2,
      connections: {
        cluster: {
          kind: 'kubernetes',
          kubeconfig: kubeconfig(cluster, user),
          ssh: bridge.ssh,
        },
      },
    },
    'fixture',
    join(bridge.dir, 'profile.json'),
    path,
  );
  return runK8sCommand(profile, { action: 'log', pod: 'example', namespace: null, container: null, previous: false });
}

test('HTTP требует skipTLSVerify, proxy-url несовместим с SSH, Basic уступает токену', async () => {
  const auth: string[] = [];
  const server = createServer((req, res) => {
    auth.push(req.headers.authorization ?? '');
    res.end('received');
  });
  try {
    const port = await listen(server);
    const url = `http://cluster.invalid:${port}`;
    const cluster = { server: url, 'insecure-skip-tls-verify': true };
    const user = { username: 'reader', password: 'example' };
    expect(await log({ server: url }, user)).toMatchObject({ ok: false, errorClass: 'k8s_upstream_error' });
    expect(await log({ ...cluster, 'proxy-url': 'http://proxy.invalid' }, user)).toMatchObject({
      ok: false,
      errorClass: 'config_invalid',
    });
    expect(bridge.opened()).toBe(0);
    expect(await log(cluster, user)).toMatchObject({ ok: true, data: { log: 'received' } });
    expect(await log(cluster, { ...user, token })).toMatchObject({ ok: true });
    expect(auth).toEqual(['Basic ' + Buffer.from('reader:example').toString('base64'), 'Bearer ' + token]);
    await bridge.idle();
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('SOCKS передаёт IPv6 без скобок', async () => {
  const server = createServer((_req, res) => res.end('ipv6'));
  try {
    const port = await listen(server, '::1');
    const cluster = { server: `http://[::1]:${port}`, 'insecure-skip-tls-verify': true };
    expect(await log(cluster, { token })).toMatchObject({ ok: true, data: { log: 'ipv6' } });
    expect(isIPv6(bridge.forwarded[0]!)).toBe(true);
    await bridge.idle();
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test('mTLS проверяет CA и tls-server-name, при 302 запрос на второй сервер не уходит', async () => {
  const opts = { algorithm: 'sha256', keyType: 'ec' } as const;
  const root = await generate([{ name: 'commonName', value: 'root.invalid' }], {
    ...opts,
    extensions: [
      { name: 'basicConstraints', cA: true },
      { name: 'keyUsage', keyCertSign: true },
    ],
  });
  const ca = { key: root.private, cert: root.cert };
  const identity = await generate([{ name: 'commonName', value: 'api.invalid' }], { ...opts, ca });
  const serverKey = { key: identity.private, cert: identity.cert };
  const client = await generate([{ name: 'commonName', value: 'reader.invalid' }], { ...opts, ca });
  let redirected = 0;
  const second = secureServer({ ...serverKey, requestCert: true, ca: ca.cert }, (_req, res) => {
    redirected++;
    res.end('redirect');
  });
  const port2 = await listen(second);
  const requests: string[] = [];
  let redirect = false;
  const first = secureServer({ ...serverKey, requestCert: true, ca: ca.cert, rejectUnauthorized: true }, (req, res) => {
    requests.push(String(req.headers['impersonate-user']));
    if (redirect) res.writeHead(302, { Location: `https://other.invalid:${port2}/leak` });
    res.end('ok');
  });
  try {
    const port = await listen(first);
    const cluster = {
      server: `https://remote.invalid:${port}`,
      'tls-server-name': 'api.invalid',
      'certificate-authority-data': Buffer.from(ca.cert).toString('base64'),
    };
    const user = {
      'client-key-data': Buffer.from(client.private).toString('base64'),
      'client-certificate-data': Buffer.from(client.cert).toString('base64'),
      as: 'actor',
    };
    expect(await log(cluster, user)).toMatchObject({ ok: true, data: { log: 'ok' } });
    expect(await log({ ...cluster, 'tls-server-name': 'wrong.invalid' }, user)).toMatchObject({ ok: false });
    expect(
      await log({ ...cluster, 'certificate-authority-data': Buffer.from(client.cert).toString('base64') }, user),
    ).toMatchObject({ ok: false });
    redirect = true;
    const result = await log(cluster, user);
    expect(result).toMatchObject({ ok: false, errorClass: 'k8s_upstream_error' });
    expect(result.error).toContain('302');
    expect(requests).toEqual(['actor', 'actor']);
    expect(redirected).toBe(0);
    expect(bridge.forwarded).toEqual(Array(4).fill('remote.invalid'));
    await bridge.idle();
  } finally {
    first.closeAllConnections();
    second.closeAllConnections();
    first.close();
    second.close();
  }
}, 15000);

test('applyToHTTPSOptions обновляет доступ на каждом запросе одной сессии', async () => {
  const auth: string[] = [];
  const server = createServer((req, res) => {
    auth.push(req.headers.authorization!);
    res.end('ok');
  });
  try {
    const port = await listen(server);
    const path = kubeconfig(
      { server: `http://remote.invalid:${port}`, 'insecure-skip-tls-verify': true },
      {
        exec: {
          apiVersion: 'client.authentication.k8s.io/v1beta1',
          command: process.execPath,
          args: [
            '-e',
            'console.log(JSON.stringify({status:{token:String(process.pid),' +
              "expirationTimestamp:'2000-01-01T00:00:00Z'}}))",
          ],
        },
      },
    );
    const session = new K8sSession(path, null, bridge.config);
    try {
      await session.getText('/first');
      await session.getText('/second');
    } finally {
      await Promise.all([session.close(), session.close()]);
    }
    expect(auth[0]).toMatch(/^Bearer \d+$/u);
    expect(auth[1]).toMatch(/^Bearer \d+$/u);
    expect(auth[0]).not.toBe(auth[1]);
    expect(bridge.opened()).toBe(1);
    await bridge.idle();
  } finally {
    server.closeAllConnections();
    server.close();
  }
}, 10000);
