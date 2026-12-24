import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { PRRef, PullRequest } from '../src/core/types.js';
import { GitHubProvider } from '../src/providers/github.js';
import { git } from '../src/runtime/git.js';

const ref: PRRef = {
  provider: 'github',
  host: 'github.com',
  repo: 'test/repo',
  number: 7,
  url: 'https://github.com/test/repo/pull/7',
};
const workflow = '.github/workflows/checks.yml';
const source = `name: Checks
on: [push, pull_request]
jobs:
  test:
    runs-on: ubuntu-24.04
    container:
      image: node:24
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version-file: .nvmrc
          cache: npm
      - run: npm ci
      - run: npm run check
      - run: npm run test:e2e
        timeout-minutes: 15
      - uses: actions/upload-artifact@v4
        if: failure()
`;
const root = mkdtempSync(join(tmpdir(), 'daddy-ci-proof-'));
const jobUrl = 'https://github.com/test/repo/actions/runs/50/job/70';
const path = join(root, workflow);
const signal = new AbortController().signal;
let head: string;
async function commit(yaml: string) {
  writeFileSync(path, yaml);
  await git(['add', workflow], root);
  await git(
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '-qm', 'Fixture'],
    root,
  );
  return git(['rev-parse', 'HEAD'], root);
}
beforeAll(async () => {
  await git(['init', '-q'], root);
  mkdirSync(join(root, '.github/workflows'), { recursive: true });
  head = await commit(source);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

function provider(sha = head) {
  const success = { status: 'completed', conclusion: 'success' };
  const run = {
    ...success,
    id: 50,
    event: 'push',
    head_sha: sha,
    head_branch: 'work',
    run_attempt: 2,
    path: workflow,
    head_repository: { full_name: ref.repo },
    repository: { full_name: ref.repo },
  };
  const job = {
    ...success,
    id: 70,
    run_id: 50,
    run_attempt: 2,
    head_sha: sha,
    name: 'test',
    html_url: jobUrl,
    steps: [
      'Set up job',
      'Run actions/checkout@v4',
      'Run actions/setup-node@v4',
      'Run npm ci',
      'Run npm run check',
      'Run npm run test:e2e',
    ].map((name, index) => ({
      ...success,
      name,
      number: index + 1,
      started_at: [
        '2026-12-23T23:59:47Z',
        '2026-12-23T23:59:48Z',
        '2026-12-23T23:59:50Z',
        '2026-12-23T23:59:53Z',
        '2026-12-24T00:00:03Z',
        '2026-12-24T00:21:14Z',
      ][index] as unknown,
      completed_at: [
        '2026-12-23T23:59:48Z',
        '2026-12-23T23:59:50Z',
        '2026-12-23T23:59:53Z',
        '2026-12-24T00:00:03Z',
        '2026-12-24T00:21:14Z',
        '2026-12-24T00:25:44Z',
      ][index] as unknown,
    })),
  };
  const pr: PullRequest = {
    head: sha,
    base: 'b',
    start: 'b',
    branch: 'work',
    targetBranch: 'main',
    state: 'open',
    title: 'Example',
    body: '',
    cloneUrl: '',
    checks: 'passing',
    checkDetails: [
      { name: 'test', status: 'success', url: jobUrl.replace('/50/job/70', '/51/job/71') },
      { name: 'test', status: 'success', url: jobUrl },
    ],
  };
  const request = vi.fn(async (url: string | URL | Request) => {
    const { pathname, searchParams } = new URL(String(url));
    if (
      pathname === '/repos/test/repo/actions/runs' &&
      searchParams.get('head_sha') === sha &&
      searchParams.get('event') === 'push'
    )
      return Response.json({ workflow_runs: [run] });
    if (pathname === '/repos/test/repo/actions/jobs/70') return Response.json(job);
    if (pathname === '/repos/test/repo/actions/runs/50') return Response.json(run);
    return new Response('', { status: 404 });
  });
  const client = new GitHubProvider(ref.host, 'fixture', request);
  return { run, job, pr, request, read: () => client.reviewSteps(ref, pr, root, signal) };
}

it('matches successful push steps to the pinned workflow even with identically named PR jobs', async () => {
  writeFileSync(path, source.replace('npm run check', 'npm run unrelated'));
  const f = provider();
  expect(await f.read()).toEqual({
    head,
    workflow,
    attempt: 2,
    runId: 50,
    jobId: 70,
    runner: 'ubuntu-24.04',
    container: 'node:24',
    commands: ['npm ci', 'npm run check', 'npm run test:e2e'],
    commandDurationsSeconds: [10, 1271, 270],
  });
  expect(f.request).toHaveBeenCalledTimes(3);
  // A later rerun must not use a previous attempt's successful job.
  f.run.run_attempt++;
  expect(await f.read()).toBeUndefined();
});

it.each([
  ['2026-12-24T00:00:03Z', 0],
  ['2026-12-23T23:59:59Z', null],
  ['2027-02-29T00:00:00Z', null],
  ['2026-12-24T00:21:14+00:00', null],
  [42, null],
  [null, null],
  [undefined, null],
])('keeps command order with step completion %s', async (completed, seconds) => {
  const f = provider();
  f.job.steps[4].completed_at = completed;
  expect(await f.read()).toMatchObject({
    commands: ['npm ci', 'npm run check', 'npm run test:e2e'],
    commandDurationsSeconds: [10, seconds, 270],
  });
  expect(f.request).toHaveBeenCalledTimes(3);
});

it('keeps confirmed commands when all step starts are missing', async () => {
  const f = provider();
  for (const step of f.job.steps) step.started_at = undefined;
  const result = await f.read();
  expect(result?.commands).toEqual(['npm ci', 'npm run check', 'npm run test:e2e']);
  expect(result).not.toHaveProperty('commandDurationsSeconds');
});

it('drops successful steps if a rerun starts while the evidence is being read', async () => {
  const f = provider();
  f.request.mockResolvedValueOnce(Response.json({ workflow_runs: [f.run] }));
  f.request.mockResolvedValueOnce(Response.json(f.job));
  f.run.run_attempt++;
  expect(await f.read()).toBeUndefined();
  expect(f.request).toHaveBeenCalledTimes(3);
  f.job.run_attempt = f.run.run_attempt;
  f.job.steps[4].completed_at = '2026-12-24T00:20:03Z';
  expect(await f.read()).toMatchObject({
    attempt: 3,
    commandDurationsSeconds: [10, 1200, 270],
  });
  expect(f.request).toHaveBeenCalledTimes(6);
});

it.each([
  'skip',
  'duplicate',
  'out of order',
  'wrong head',
  'foreign repo',
  'pull request',
  'unavailable',
  'wrong job',
])('leaves coverage unconfirmed for %s', async (kind) => {
  const f = provider();
  if (kind === 'skip') f.job.steps[4].conclusion = 'skipped';
  if (kind === 'duplicate') f.job.steps.push({ ...f.job.steps[4], number: 9 });
  if (kind === 'out of order') f.job.steps[4].number = 7;
  if (kind === 'wrong head') f.job.head_sha = 'another';
  if (kind === 'foreign repo') f.run.head_repository.full_name = 'elsewhere/repo';
  if (kind === 'pull request') f.run.event = 'pull_request';
  if (kind === 'unavailable') f.request.mockRejectedValueOnce(new Error('offline'));
  if (kind === 'wrong job') f.job.id = 77;
  expect(await f.read()).toBeUndefined();
});

it.each([
  'name: Run npm run check\n        run: echo ok',
  'if: false\n        run: npm run check',
  'run: npm run check\n        continue-on-error: true',
])('does not use a step label as proof of the command (%s)', async (step) => {
  const sha = await commit(source.replace('run: npm run check', step));
  expect(await provider(sha).read()).toBeUndefined();
});
