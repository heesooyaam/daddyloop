import { expect, test } from '@playwright/test';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startServer } from './server.js';

test('parallel hosts serve their own HTTP, HTTPS and data', async ({ playwright }) => {
  const dir = await mkdtemp(join(tmpdir(), 'daddyloop-e2e-'));
  const api = await playwright.request.newContext({ ignoreHTTPSErrors: true });
  const servers: Awaited<ReturnType<typeof startServer>>[] = [];

  async function expectHealth(server: (typeof servers)[number]) {
    for (const origin of [server.baseURL, server.publicOrigin]) {
      const response = await api.get(new URL('/api/health', origin).href);
      expect(response.ok()).toBe(true);
      expect(await response.json()).toMatchObject({ pid: server.pid });
    }
  }

  try {
    const first = await startServer(join(dir, 'first'));
    servers.push(first);
    const second = await startServer(join(dir, 'second'));
    servers.push(second);
    const addresses = [first.baseURL, first.publicOrigin, second.baseURL, second.publicOrigin];
    expect(new Set(addresses.map((address) => new URL(address).port)).size).toBe(4);
    await expectHealth(first);
    await expectHealth(second);

    const token = (await readFile(join(dir, 'first/access-token'), 'utf8')).trim();
    const headers = { Authorization: `Bearer ${token}` };
    expect((await api.get(first.baseURL + '/api/tasks', { headers })).status()).toBe(200);
    expect((await api.get(second.baseURL + '/api/tasks', { headers })).status()).toBe(401);

    await first.stop();
    await expectHealth(second);
  } finally {
    await Promise.all(servers.map((server) => server.stop()));
    await api.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

for (const occupied of [false, true]) {
  test(`an overlapping start preserves the active data directory (${occupied ? 'occupied' : 'dynamic'} HTTP port)`, async ({
    request,
  }) => {
    const dir = await mkdtemp(join(tmpdir(), 'daddyloop-e2e-'));
    const servers: Awaited<ReturnType<typeof startServer>>[] = [];

    function savedPreferences() {
      const db = new DatabaseSync(join(dir, 'daddyloop.sqlite'), { readOnly: true });
      try {
        const row = db.prepare("SELECT value FROM settings WHERE key = 'preferences'").get();
        return JSON.parse(String(row?.value));
      } finally {
        db.close();
      }
    }

    try {
      const first = await startServer(dir);
      servers.push(first);
      const token = (await readFile(join(dir, 'access-token'), 'utf8')).trim();
      const setLocale = (locale: string) =>
        request.post(first.baseURL + '/api/preferences', {
          headers: { Authorization: `Bearer ${token}` },
          data: { locale },
        });
      const initial = await setLocale('ru');
      expect(initial.ok()).toBe(true);
      const saved = await initial.json();
      expect(savedPreferences()).toEqual(saved);

      const http = occupied ? Number(new URL(first.baseURL).port) : 0;
      const attempt = startServer(dir, { http }).then(async (second) => {
        await second.stop();
      });
      await expect.soft(attempt).rejects.toThrow('Browser test host exited during startup (1)');
      expect.soft(savedPreferences()).toEqual(saved);

      const updated = await setLocale('en');
      expect(updated.ok()).toBe(true);
      expect(await updated.json()).toEqual({ locale: 'en', version: saved.version + 1 });
      expect(savedPreferences()).toEqual({ locale: 'en', version: saved.version + 1 });

      await first.stop();
      servers.push(await startServer(dir));
    } finally {
      await Promise.all(servers.map((server) => server.stop()));
      await rm(dir, { recursive: true, force: true });
    }
  });
}

for (const protocol of ['http', 'https'] as const) {
  test(`an occupied ${protocol.toUpperCase()} port leaves its listener running`, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'daddyloop-e2e-'));
    const listener = createServer((_request, response) => response.end('neighbor'));
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const { port } = listener.address() as AddressInfo;
    try {
      const attempt = startServer(dir, { [protocol]: port }).then((server) => server.stop());
      await expect(attempt).rejects.toThrow('Browser test host exited during startup (1)');

      const server = await startServer(dir);
      try {
        const origin = protocol === 'http' ? server.baseURL : server.publicOrigin;
        expect(new URL(origin).port).not.toBe(String(port));
        const response = await fetch(`http://127.0.0.1:${port}/api/health`);
        expect(await response.text()).toBe('neighbor');
      } finally {
        await server.stop();
      }
    } finally {
      listener.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
}
