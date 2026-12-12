import { mkdirSync, readFileSync, chmodSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { resolve, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import https from 'node:https';
import http from 'node:http';
import { buildApp } from '../../dist/server/server/app.js';
import { TicketReader } from '../../dist/server/modules/repositories/tickets.js';
import { Workspaces } from '../../dist/server/runtime/workspaces.js';
import { Store } from '../../dist/server/core/store.js';
import { RuntimeUpdater, RuntimeUpdaters } from '../../dist/server/core/runtime-updater.js';
import { AgentRegistry } from '../../dist/server/modules/agents/registry.js';
import { UpdateMonitor } from '../../dist/server/core/updates.js';
import { configSchema } from '../../dist/server/ops/config.js';
import { WorkspaceRegistry } from '../../dist/server/core/workspace-registry.js';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { writeFileSync, existsSync } from 'node:fs';
import { usageFixture } from './usage-fixture.mjs';
const [dataDir = '.daddyloop/e2e', httpPort = '0', httpsPort = '0'] = process.argv.slice(2);
const dir = resolve(dataDir);
const host = '127.0.0.1';
mkdirSync(dir, { recursive: true, mode: 0o700 });
// Keep a separate SQLite lock while the fixture can write. The OS releases it on process exit.
const runLock = new DatabaseSync(join(dir, 'run-lock.sqlite'), { timeout: 0 });
try {
  runLock.exec('BEGIN IMMEDIATE');
} catch (cause) {
  throw new Error(`Cannot lock browser test data directory ${dir}`, { cause });
}
const key = join(dir, 'test-key.pem'),
  cert = join(dir, 'test-cert.pem');
execFileSync(
  'openssl',
  [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-days',
    '1',
    '-subj',
    '/CN=localhost',
    '-addext',
    'subjectAltName=DNS:localhost,IP:127.0.0.1',
    '-keyout',
    key,
    '-out',
    cert,
  ],
  { stdio: 'ignore' },
);
chmodSync(key, 0o600);
let upstreamPort;
const proxy = https.createServer(
  { key: readFileSync(key), cert: readFileSync(cert) },
  (req, res) => {
    if (upstreamPort === undefined) {
      res.writeHead(503).end();
      return;
    }
    const upstream = http.request(
      {
        hostname: host,
        port: upstreamPort,
        path: req.url,
        method: req.method,
        headers: req.headers,
      },
      (reply) => {
        res.writeHead(reply.statusCode ?? 502, reply.headers);
        reply.pipe(res);
      },
    );
    upstream.on('error', () => {
      res.writeHead(502);
      res.end();
    });
    req.pipe(upstream);
    res.on('close', () => upstream.destroy());
  },
);
proxy.listen(Number(httpsPort), host);
await once(proxy, 'listening');
const publicOrigin = `https://${host}:${proxy.address().port}`;
const fixtureProfiles = {
  worker: { engine: 'codex', model: 'gpt-5.6-sol', effort: 'max' },
  daddy: { engine: 'codex', model: 'gpt-6-astra', effort: 'max' },
};
const reader = new TicketReader();
reader.read = async (source) => {
  const number = Number(new URL(source).pathname.split('/').at(-1));
  if (
    !source.startsWith('https://github.com/fixture/planning/issues/') ||
    !Number.isSafeInteger(number)
  )
    throw new Error('Use the browser test fixture issue');
  return {
    source: {
      kind: 'github_issue',
      key: `fixture/planning#${number}`,
      title: `Ticket fixture ${number}`,
      body: 'Preserve the session generation invariant.',
      state: 'open',
      url: source,
      fetchedAt: new Date().toISOString(),
      comments: [],
    },
    ref: {
      kind: 'ticket',
      provider: 'github',
      host: 'github.com',
      repo: 'fixture/planning',
      number,
      key: `fixture/planning#${number}`,
      url: source,
    },
  };
};
const checkouts = new Workspaces(dir);
checkouts.describeTicket = async (repoPath, ref) => ({
  repoPath,
  ref,
  repository: {
    baseHead: 'a'.repeat(40),
    baseBranch: 'main',
    cloneUrl: 'https://github.com/fixture/planning.git',
    branch: '',
  },
});
checkouts.prepareTicket = async () => dir;
// This fixed directory belongs exclusively to the offline browser fixture.
// Do not let previous test sessions make selectors ambiguous on a repeated run.
for (const suffix of ['', '-wal', '-shm'])
  rmSync(join(dir, 'daddyloop.sqlite' + suffix), { force: true });
const store = new Store(join(dir, 'daddyloop.sqlite'));
const projectRoot = join(dir, 'fixture-repository');
mkdirSync(join(projectRoot, 'src'), { recursive: true });
if (!existsSync(join(projectRoot, '.git'))) {
  const run = (args) => execFileSync('git', args, { cwd: projectRoot, stdio: 'ignore' });
  run(['init']);
  run(['config', 'user.name', 'Browser fixture']);
  run(['config', 'user.email', 'fixture@example.test']);
  writeFileSync(join(projectRoot, 'src', 'index.txt'), 'Fixture source\n');
  run(['add', '.']);
  run(['commit', '-m', 'fixture']);
  run(['remote', 'add', 'origin', 'https://github.com/fixture/planning.git']);
}
const alternateRoot = join(dir, 'fixture-repository-alternate');
if (!existsSync(join(alternateRoot, '.git'))) {
  execFileSync('git', ['clone', '--shared', projectRoot, alternateRoot], { stdio: 'ignore' });
  execFileSync('git', ['remote', 'set-url', 'origin', 'https://github.com/fixture/planning.git'], {
    cwd: alternateRoot,
    stdio: 'ignore',
  });
}
const workspaces = new WorkspaceRegistry(store, [dir], { mounts: async () => [] });
await workspaces.register({ name: 'Fixture workspace', path: projectRoot });
checkouts.commitTicket = async () => 'b'.repeat(40);
store.setSetting('preferences', {
  locale: 'en',
  version: (store.setting('preferences')?.version ?? 0) + 1,
});
// Every updater is an offline adapter; browser tests never fetch or install native CLIs.
const cliModules = ['codex', 'claude', 'atlas'].map((id) => {
  let version = '1.0.0',
    selected = `/fixture/${id}/1.0.0`;
  const cli = {
    name: { codex: 'Codex CLI', claude: 'Claude Code', atlas: 'Atlas' }[id],
    executable: () => selected,
    releaseUrl: 'https://example.test/releases',
    probe: async (path) => ({ executable: path, version: path.split('/').at(-1) }),
    latestVersion: async () => '2.0.0',
    validate: async (path) => ({
      version: path.split('/').at(-1),
      models: [
        {
          engine: id,
          id: 'fixture',
          name: 'Fixture',
          efforts: [],
          defaultEffort: '',
          isDefault: true,
        },
      ],
    }),
    updates: {
      latest: async () => ({
        version: '2.0.0',
        platform: 'fixture',
        url: 'fixture',
        integrity: 'fixture',
      }),
      install: async () => {
        await delay(600);
        return `/fixture/${id}/2.0.0`;
      },
    },
  };
  const updater = new RuntimeUpdater(store, {
    engine: id,
    cli,
    dataDir: dir,
    executable: () => selected,
    resourceCheck: () => {},
    activate: (expected, next) => {
      if (selected !== expected) throw new Error('selection changed');
      selected = next;
      version = next.split('/').at(-1);
    },
  });
  return { id, cli, updater };
});
const updates = new UpdateMonitor(store, {
  agents: cliModules.map(({ id, cli }) => ({ id, cli, managedUpdates: true })),
});
await updates.check(true);
const { app, worker } = await buildApp({
  usage: usageFixture(),
  updaters: new RuntimeUpdaters(cliModules.map((module) => module.updater)),
  agents: new AgentRegistry(
    cliModules.map(({ id, cli }) => ({
      id,
      name: cli.name,
      cli,
      catalogue: { list: async () => [], validate: async () => {} },
      runtime: {
        run: async () => {
          throw new Error('Use fixture runtime');
        },
        runSession: async () => {
          throw new Error('Use fixture runtime');
        },
      },
    })),
  ),
  startUpdateCheck: false,
  store,
  workspaces,
  updateMonitor: updates,
  ticketReader: reader,
  checkouts,
  catalogue: {
    list: async () =>
      Object.values(fixtureProfiles).map((profile) => ({
        engine: profile.engine,
        id: profile.model,
        name: profile.model,
        efforts: ['medium', 'max'],
        defaultEffort: 'medium',
        isDefault: false,
      })),
    validate: async () => {},
    metadata: () => ({
      source: 'codex-app-server:model/list',
      executable: '/fixture/codex',
      cliVersion: '0.153.4',
      retrievedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 300000).toISOString(),
    }),
  },
  liveRuntime: {
    run: async (input) => {
      if (input.job.kind === 'implement') await delay(500);
      input.onSession(`fixture-${input.job.role}-${input.task.id}`);
      return {
        status: 'completed',
        summary: 'I have read the ticket. Discuss the requirements or start implementation.',
        checkedHead: input.task.revision.head,
      };
    },
  },
  daddyWorkspace: { prepare: async () => ({ cwd: dir, context: {} }), release: async () => {} },
  daddyRuntime: {
    runSession: async (input) => {
      input.onSession(input.threadId ?? `fixture-daddy-${randomUUID()}`);
      const context = JSON.parse(input.prompt),
        sources = [
          ...new Set(
            context.currentInstruction.match(
              /https:\/\/github\.com\/fixture\/planning\/issues\/\d+/g,
            ) ?? [],
          ),
        ];
      let index = 0;
      for (const source of sources) {
        const result = await input.onTool('import_ticket', { source }, `import-${index}`);
        const task = store.getTask(result.taskId);
        if (task.state === 'discussing' && !store.busy(task.id))
          await input.onTool('dispatch', { taskId: task.id }, `dispatch-${index}`);
        index++;
      }
      return {
        status: 'completed',
        summary: sources.length
          ? `I added ${sources.length} ticket(s) to this session and assigned the work. Your workers share one daddy.`
          : 'I have checked the current task board. The work and conversation remain in this session.',
        checkedHead: '',
      };
    },
  },
  dataDir: dir,
  demo: true,
  resourceCheck: () => ({
    memoryAvailableGiB: 6,
    memoryTotalGiB: 8,
    diskAvailableGiB: 64,
    diskUsedPercent: 45,
    ok: true,
    reasons: [],
  }),
  config: configSchema.parse({ publicOrigin, agents: fixtureProfiles }),
});
// The browser fixture keeps completed implementations local, with no native writes.
worker.autoSubmit = undefined;
const baseURL = await app.listen({ host, port: Number(httpPort) });
upstreamPort = app.server.address().port;
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  proxy.closeAllConnections();
  await new Promise((resolve) => proxy.close(resolve));
  await app.close();
  store.close();
  runLock.close();
  process.exit(0);
}
process.on('SIGTERM', () => void stop());
process.on('SIGINT', () => void stop());
if (process.send) {
  process.on('disconnect', () => void stop());
  if (process.connected) process.send({ baseURL, publicOrigin });
  else await stop();
}
