import { fork } from 'node:child_process';
import { once } from 'node:events';
import { join, resolve } from 'node:path';

interface Endpoints {
  baseURL: string;
  publicOrigin: string;
}

export async function startServer(
  dataDir = resolve('.daddyloop/e2e'),
  ports: { http?: number; https?: number } = {},
) {
  const child = fork(
    new URL('./host.mjs', import.meta.url),
    [dataDir, String(ports.http ?? 0), String(ports.https ?? 0)],
    {
      env: { ...process.env, DADDYLOOP_CONFIG: join(dataDir, 'config.json') },
    },
  );
  const closed = new Promise<string>((resolve) => {
    child.once('close', (code, signal) => resolve(signal ?? String(code)));
  });
  const stop = async () => {
    child.kill('SIGTERM');
    const force = setTimeout(() => child.kill('SIGKILL'), 5000).unref();
    try {
      await closed;
    } finally {
      clearTimeout(force);
    }
  };

  const timeout = AbortSignal.timeout(20000);
  try {
    const [addresses] = await Promise.race([
      once(child, 'message', { signal: timeout }),
      closed.then((status) => {
        throw new Error(`Browser test host exited during startup (${status})`);
      }),
    ]);
    const { baseURL, publicOrigin } = addresses as Endpoints;
    const response = await fetch(new URL('/api/health', baseURL), { signal: timeout });
    if (!response.ok || (await response.json()).pid !== child.pid)
      throw new Error('Browser test health check did not reach the launched host');
    return { baseURL, publicOrigin, pid: child.pid, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
