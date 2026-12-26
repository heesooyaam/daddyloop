import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { publishContentKey } from '../src/core/broker.js';
import { Engine } from '../src/core/engine.js';
import { Store } from '../src/core/store.js';
import { Worker } from '../src/runtime/worker.js';
import { healthy } from './planning-fixture.js';
import { InstructionPresets } from '../src/core/instruction-presets.js';
import { AppError, type PullRequest, type Task } from '../src/core/types.js';
import { ClaudeRuntime } from '../src/modules/agents/claude/runtime.js';
import { CodexRuntime } from '../src/modules/agents/codex/runtime.js';
import { DemoProvider } from '../src/providers/demo.js';
import { GitHubRetryError } from '../src/providers/github-quota.js';
import { taskRequestKey } from '../src/integrations/telegram-reminders.js';
import { taskSession } from '../src/runtime/agent.js';
import { buildContext } from '../src/runtime/context.js';
import { daddyFixture } from './daddy-fixture.js';

const instructions = (locale: 'en' | 'ru') =>
  readFileSync(new URL(`../docs/instructions/${locale}.md`, import.meta.url), 'utf8');

function queueVersions(directory: string) {
  const repository = join(directory, 'versions.git');
  execFileSync('git', ['init', '--quiet', '--bare', repository]);
  const git = (args: string[], input?: string) =>
    execFileSync(
      'git',
      [
        '--git-dir',
        repository,
        '-c',
        'user.name=Test',
        '-c',
        'user.email=test@localhost',
        '-c',
        'commit.gpgSign=false',
        ...args,
      ],
      {
        encoding: 'utf8',
        input,
        env: {
          ...process.env,
          GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z',
          GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z',
        },
      },
    ).trim();
  const good = readFileSync(resolve('src/core/store.ts'), 'utf8');
  // Seed a source regression that forgets queued retry positions when SQLite is reopened.
  const broken = good.replace(
    'this.db = new DatabaseSync(path);',
    `this.db = new DatabaseSync(path);
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='jobs'").get()) {
      this.db.exec("UPDATE jobs SET data=json_remove(data,'$.firstAttemptId') WHERE status='queued'");
    }`,
  );
  expect(broken).not.toBe(good);
  const commit = (subject: string, source: string, ...parents: string[]) => {
    const blob = git(['hash-object', '-w', '--stdin'], source);
    const tree = git(['mktree'], `100644 blob ${blob}\tstore.ts\n`);
    return git([
      'commit-tree',
      tree,
      ...parents.flatMap((parent) => ['-p', parent]),
      '-m',
      subject,
    ]);
  };
  const base = commit('Base', good);
  const faulty = commit('Lose queue position after restart', broken, base);
  const fixed = commit('Preserve queue position', good, faulty);
  const upstream = commit('Advance main', good, base);
  const newerUpstream = commit('Advance main again', good, upstream);
  const checkpoint = commit('Preserve the unfinished first fix', broken, faulty);
  const repreparedMerge = commit('Fix FIFO and merge the new target', good, faulty, newerUpstream);
  const checkpointMerge = commit('Finish the saved fix and merge main', good, checkpoint, upstream);
  const external = commit('External change', good, fixed);
  const merged = commit('Merge main and keep the fix', good, fixed, upstream);
  const mergedDirect = commit('Fix FIFO and merge main', good, faulty, upstream);
  const mergedExternal = commit('Merge main after external change', good, external, upstream);
  const ciFixed = commit('Repair the checks and keep the fix', good, fixed);
  const ciExternal = commit('Repair the checks after external change', good, external);
  const command = 'node --import <tsx-loader> <repo>/tests/fixtures/check-retry-fifo.ts';
  const script = resolve('tests/fixtures/check-retry-fifo.ts');
  function observe(head: string, continuous: boolean) {
    const cwd = join(directory, head);
    if (!existsSync(cwd)) {
      mkdirSync(cwd);
      writeFileSync(join(cwd, 'store.ts'), git(['show', `${head}:store.ts`]));
      for (const module of [
        'task-activity.ts',
        'instructions.ts',
        'types.ts',
        'review-decisions.ts',
      ])
        symlinkSync(resolve('src/core', module), join(cwd, module));
    }
    const result = spawnSync(
      process.execPath,
      ['--import', import.meta.resolve('tsx'), script, ...(continuous ? ['continuous'] : [])],
      { cwd, encoding: 'utf8', timeout: 8000 },
    );
    if (result.error) throw result.error;
    return Object.freeze({
      status: result.status,
      observed: result.stdout.trim(),
      stderr: result.stderr,
    });
  }
  // Only this standalone FIFO probe has identical inputs across scenarios.
  // Each test still runs its own scheduler and selects the two commits to check.
  const observations = new Map<string, ReturnType<typeof observe>>();
  function run(head: string, continuous = false) {
    const key = `${head}:${continuous}`;
    const existing = observations.get(key);
    if (existing) return existing;
    const result = observe(head, continuous);
    observations.set(key, result);
    return result;
  }
  return {
    base,
    faulty,
    fixed,
    upstream,
    newerUpstream,
    checkpoint,
    repreparedMerge,
    checkpointMerge,
    external,
    merged,
    mergedExternal,
    mergedDirect,
    ciFixed,
    ciExternal,
    command,
    run,
  };
}

let versions: ReturnType<typeof queueVersions>;
let versionsDirectory: string;
beforeAll(() => {
  versionsDirectory = mkdtempSync(join(tmpdir(), 'daddyloop-pilot-versions-'));
  versions = queueVersions(versionsDirectory);
});
afterAll(() => {
  if (versionsDirectory) rmSync(versionsDirectory, { recursive: true, force: true });
});

it.each([
  { pilot: false, repair: undefined, pause: 'task', alreadyPassing: false },
  { pilot: true, repair: 'merge', pause: 'task', alreadyPassing: false },
  { pilot: true, repair: 'ci', pause: 'task', alreadyPassing: false },
  { pilot: true, repair: 'ci-unchanged', pause: 'task', alreadyPassing: false },
  { pilot: true, repair: 'ci-unchanged', pause: 'task-unlinked', alreadyPassing: false },
  { pilot: true, repair: 'ci-after-push', pause: 'task', alreadyPassing: false },
  { pilot: true, repair: 'merge-after-push', pause: 'task', alreadyPassing: false },
  { pilot: true, repair: 'legacy-ci', pause: 'task', alreadyPassing: false },
  { pilot: true, repair: 'legacy-ci-after-push', pause: 'task', alreadyPassing: false },
  { pilot: true, repair: 'legacy-merge-after-push', pause: 'task', alreadyPassing: false },
  { pilot: true, repair: 'legacy-direct-merge', pause: 'task', alreadyPassing: false },
  { pilot: true, repair: 'legacy-standalone-merge', pause: 'task', alreadyPassing: false },
  { pilot: true, repair: 'legacy-reprepared-merge', pause: 'task', alreadyPassing: false },
  { pilot: true, repair: 'legacy-checkpoint-merge', pause: 'task', alreadyPassing: false },
  { pilot: true, repair: 'legacy-partial-merge', pause: 'task', alreadyPassing: false },
  { pilot: true, repair: 'legacy-partial-count-only', pause: 'task', alreadyPassing: false },
  { pilot: true, repair: 'legacy-partial-mismatch', pause: 'task', alreadyPassing: false },
  { pilot: true, repair: 'external', pause: 'task', alreadyPassing: false },
  { pilot: true, repair: undefined, pause: 'task', alreadyPassing: true },
  { pilot: true, repair: 'legacy-direct-merge', pause: 'session', alreadyPassing: false },
  {
    pilot: true,
    repair: 'legacy-direct-merge',
    pause: 'session-running-fix',
    alreadyPassing: false,
  },
  { pilot: true, repair: 'legacy-direct-merge', pause: 'task-with-chat', alreadyPassing: false },
  { pilot: true, repair: 'legacy-partial-merge', pause: 'session', alreadyPassing: false },
  { pilot: true, repair: 'legacy-partial-merge', pause: 'task-with-chat', alreadyPassing: false },
  {
    pilot: true,
    repair: 'legacy-direct-merge',
    pause: 'session-profile-before',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-direct-merge',
    pause: 'session-profile-during',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-partial-merge',
    pause: 'session-profile-before',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-partial-merge',
    pause: 'session-profile-during',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-direct-merge',
    pause: 'session-profile-unproved',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-direct-merge',
    pause: 'session-profile-detached',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-direct-merge',
    pause: 'session-profile-worker-before',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-direct-merge',
    pause: 'session-profile-worker-during',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-direct-merge',
    pause: 'session-profile-twice',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-direct-merge',
    pause: 'session-profile-twice-unproved',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-partial-merge',
    pause: 'session-profile-worker-before',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-partial-merge',
    pause: 'session-profile-worker-during',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-partial-merge',
    pause: 'session-profile-twice',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-partial-merge',
    pause: 'session-profile-twice-unproved',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-direct-merge',
    pause: 'session-fix-then-chat',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-direct-merge',
    pause: 'session-fix-then-chat-before',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-direct-merge',
    pause: 'session-two-chats-queued',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-direct-merge',
    pause: 'session-two-chats-finished',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-direct-merge',
    pause: 'session-profile-task-pause',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-direct-merge',
    pause: 'session-profile-task-pause-unproved',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-direct-merge',
    pause: 'session-profile-repin',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-direct-merge',
    pause: 'session-profile-repin-unproved',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-partial-merge',
    pause: 'session-fix-then-chat',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-partial-merge',
    pause: 'session-fix-then-chat-before',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-partial-merge',
    pause: 'session-two-chats-queued',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-partial-merge',
    pause: 'session-two-chats-finished',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-partial-merge',
    pause: 'session-profile-task-pause',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-partial-merge',
    pause: 'session-profile-task-pause-unproved',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-partial-merge',
    pause: 'session-profile-repin',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-partial-merge',
    pause: 'session-profile-repin-unproved',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-direct-merge',
    pause: 'session-fix-then-chat-unproved',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-partial-merge',
    pause: 'session-two-chats-queued-unproved',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-direct-merge',
    pause: 'session-profile-timeout',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-direct-merge',
    pause: 'session-profile-timeout-unproved',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-direct-merge',
    pause: 'session-profile-timeout-no-link',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-direct-merge',
    pause: 'session-profile-timeout-wrong-run',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-direct-merge',
    pause: 'session-profile-chat-incomplete',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-direct-merge',
    pause: 'session-profile-worker-chat-incomplete',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-partial-merge',
    pause: 'session-profile-timeout',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-partial-merge',
    pause: 'session-profile-timeout-unproved',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-partial-merge',
    pause: 'session-profile-timeout-no-link',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-partial-merge',
    pause: 'session-profile-timeout-wrong-run',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-partial-merge',
    pause: 'session-profile-chat-incomplete',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-partial-merge',
    pause: 'session-profile-worker-chat-incomplete',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-direct-merge',
    pause: 'session-profile-timeout-repeat',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-partial-merge',
    pause: 'session-profile-timeout-pause-unproved',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-direct-merge',
    pause: 'session-profile-chat-incomplete-unproved',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-direct-merge',
    pause: 'session-profile-timeout-pause',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-direct-merge',
    pause: 'session-profile-timeout-task-pause',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-direct-merge',
    pause: 'session-profile-timeout-task-pause-unproved',
    alreadyPassing: false,
  },
  { pilot: true, repair: 'legacy-direct-merge', pause: 'restore-pending', alreadyPassing: false },
  {
    pilot: true,
    repair: 'legacy-direct-merge',
    pause: 'restore-pending-wrong-run',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-direct-merge',
    pause: 'session-profile-chat-again-completed',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-direct-merge',
    pause: 'session-profile-chat-again-incomplete',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-direct-merge',
    pause: 'session-profile-chat-failed',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-direct-merge',
    pause: 'session-profile-worker-chat-failed',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-direct-merge',
    pause: 'session-profile-chat-switch-before',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-direct-merge',
    pause: 'session-profile-chat-switch-during',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-direct-merge',
    pause: 'session-profile-chat-switch-unproved',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-partial-merge',
    pause: 'session-profile-timeout-pause',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-partial-merge',
    pause: 'session-profile-timeout-task-pause',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-partial-merge',
    pause: 'session-profile-timeout-task-pause-unproved',
    alreadyPassing: false,
  },
  { pilot: true, repair: 'legacy-partial-merge', pause: 'restore-pending', alreadyPassing: false },
  {
    pilot: true,
    repair: 'legacy-partial-merge',
    pause: 'restore-pending-wrong-run',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-partial-merge',
    pause: 'session-profile-chat-again-completed',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-partial-merge',
    pause: 'session-profile-chat-again-incomplete',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-partial-merge',
    pause: 'session-profile-chat-failed',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-partial-merge',
    pause: 'session-profile-worker-chat-failed',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-partial-merge',
    pause: 'session-profile-chat-switch-before',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-partial-merge',
    pause: 'session-profile-chat-switch-during',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-partial-merge',
    pause: 'session-profile-chat-switch-unproved',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-direct-merge',
    pause: 'restore-pending-unproved-base',
    alreadyPassing: false,
  },
  {
    pilot: true,
    repair: 'legacy-partial-merge',
    pause: 'restore-pending-unproved-base',
    alreadyPassing: false,
  },
  ...(['legacy-direct-merge', 'legacy-partial-merge'] as const).flatMap((repair) =>
    (
      [
        'session-chat-pause-lineage-completed',
        'session-chat-pause-lineage-incomplete',
        'session-chat-pause-lineage-failed',
        'session-chat-pause-lineage-detached',
        'session-profile-chat-order-before',
        'session-profile-chat-order-after',
        'session-profile-chat-order-wrong-receipt',
        'session-profile-chat-failure-early',
        'session-profile-chat-failure-late',
        'session-profile-worker-chat-failure-early',
        'session-profile-worker-chat-failure-late',
        'restore-pending-timeout-committed',
        'restore-pending-timeout-with-event',
        'restore-pending-timeout-no-link',
      ] as const
    ).map((pause) => ({ pilot: true, repair, pause, alreadyPassing: false })),
  ),
  ...(['legacy-direct-merge', 'legacy-partial-merge'] as const).flatMap((repair) =>
    [
      'session-profile-chat-completion-receipt',
      'session-profile-chat-completion-committed',
      'session-profile-chat-completion-unfinished',
      'session-profile-chat-completion-wrong-result',
      'session-profile-chat-question-saved',
      'session-profile-chat-question-recovered',
      ...(['reviewer', 'worker'] as const).flatMap(
        (role) =>
          [
            `session-profile-${role}-chat-error-original`,
            `session-profile-${role}-chat-error-swapped`,
            `session-profile-${role}-chat-error-missing`,
            `session-chat-pause-lineage-${role}-switch-before`,
            `session-chat-pause-lineage-${role}-switch-during`,
            `session-chat-pause-lineage-${role}-switch-unproved`,
          ] as const,
      ),
    ].map((pause) => ({ pilot: true, repair, pause, alreadyPassing: false })),
  ),
  ...(['legacy-direct-merge', 'legacy-partial-merge'] as const).flatMap((repair) =>
    [
      'session-profile-chat-completion-null-receipt',
      'session-profile-chat-completion-null-committed',
      'session-profile-chat-completion-commentary-committed',
      'session-profile-chat-completion-redacted-receipt',
      'session-profile-chat-completion-redacted-committed',
      'session-profile-chat-question-redacted-saved',
      'session-profile-chat-question-redacted-recovered',
      'session-profile-chat-question-requeue-saved',
      'session-profile-chat-question-requeue-recovered',
      ...(['reviewer', 'worker'] as const).flatMap(
        (role) =>
          [
            `session-profile-${role}-chat-error-tied-original`,
            `session-profile-${role}-chat-error-tied-swapped`,
            `session-profile-${role}-chat-error-tied-missing`,
            `session-chat-pause-lineage-${role}-receipt-after`,
            `session-chat-pause-lineage-${role}-receipt-before`,
            `session-chat-pause-lineage-${role}-receipt-detached`,
          ] as const,
      ),
    ].map((pause) => ({ pilot: true, repair, pause, alreadyPassing: false })),
  ),
  ...(['legacy-direct-merge', 'legacy-partial-merge'] as const).flatMap((repair) =>
    [
      'session-profile-chat-completion-multiline-receipt',
      'session-profile-chat-completion-multiline-committed',
      'session-profile-chat-question-multiline-saved',
      'session-profile-chat-question-multiline-recovered',
      ...(['reviewer', 'worker'] as const).flatMap(
        (role) =>
          [
            `session-profile-${role}-chat-error-tied-exchanged`,
            `session-profile-${role}-chat-error-tied-unattached`,
            `session-chat-pause-lineage-${role}-receipt-completed`,
            `session-chat-pause-lineage-${role}-receipt-failed`,
            `session-chat-pause-lineage-${role}-receipt-late-error`,
            `session-chat-pause-lineage-${role}-receipt-twice-before`,
            `session-chat-pause-lineage-${role}-receipt-twice-after`,
            `session-chat-pause-lineage-${role}-receipt-twice-detached`,
            `session-chat-pause-lineage-${role}-receipt-profile-before`,
            `session-chat-pause-lineage-${role}-receipt-profile-during`,
            `session-chat-pause-lineage-${role}-receipt-profile-unproved`,
          ] as const,
      ),
    ].map((pause) => ({ pilot: true, repair, pause, alreadyPassing: false })),
  ),
  ...(['legacy-direct-merge', 'legacy-partial-merge'] as const).flatMap((repair) =>
    [
      'session-profile-chat-completion-unicode-literal',
      'session-profile-chat-completion-unicode-escaped',
      'session-profile-chat-completion-unicode-receipt',
      'session-profile-chat-completion-unicode-wrong-text',
      'session-profile-chat-question-unicode-literal-recovered',
      'session-profile-chat-question-unicode-escaped-recovered',
      ...(['reviewer', 'worker'] as const).flatMap(
        (role) =>
          [
            `session-profile-${role}-chat-error-tied-diagnostic`,
            `session-chat-pause-lineage-${role}-receipt-durable`,
            `session-chat-pause-lineage-${role}-receipt-neighbor-first`,
            `session-chat-pause-lineage-${role}-receipt-neighbor-last`,
            `session-chat-pause-lineage-${role}-receipt-neighbor-failed-first`,
            `session-chat-pause-lineage-${role}-receipt-neighbor-failed-last`,
            `session-chat-pause-lineage-${role}-receipt-neighbor-switch-first`,
            `session-chat-pause-lineage-${role}-receipt-neighbor-switch-before`,
            `session-chat-pause-lineage-${role}-receipt-neighbor-switch-unproved`,
            `session-chat-pause-lineage-${role}-receipt-neighbor-late-original`,
            `session-chat-pause-lineage-${role}-receipt-neighbor-late-exchanged`,
          ] as const,
      ),
    ].map((pause) => ({ pilot: true, repair, pause, alreadyPassing: false })),
  ),
  ...(['legacy-direct-merge', 'legacy-partial-merge'] as const).flatMap((repair) =>
    [
      'session-profile-chat-completion-marker-literal',
      'session-profile-chat-completion-marker-escaped',
      'session-profile-chat-completion-marker-receipt',
      'session-profile-chat-completion-marker-wrong-text',
      'session-profile-chat-question-marker-literal-recovered',
      'session-profile-chat-question-marker-escaped-recovered',
      'session-chat-pause-lineage-reviewer-receipt-round17-late-pause',
      'session-chat-pause-lineage-reviewer-receipt-round17-early-pause',
      'session-chat-pause-lineage-reviewer-receipt-round17-late-failure',
      'session-chat-pause-lineage-reviewer-receipt-round17-early-failure',
      'session-chat-pause-lineage-reviewer-receipt-round17-late-missing',
      'session-chat-pause-lineage-reviewer-receipt-round17-early-missing',
      'session-chat-pause-lineage-reviewer-receipt-round17-claude',
      'session-chat-pause-lineage-reviewer-receipt-round17-codex',
      'session-chat-pause-lineage-reviewer-receipt-neighbor-pause-after',
      'session-chat-pause-lineage-reviewer-receipt-neighbor-pause-first',
      'session-chat-pause-lineage-reviewer-receipt-neighbor-failed-pause-first',
      'session-chat-pause-lineage-reviewer-receipt-neighbor-fix-before',
      'session-chat-pause-lineage-reviewer-receipt-neighbor-fix-during',
      'session-chat-pause-lineage-reviewer-receipt-neighbor-fix-unproved',
      ...(['reviewer', 'worker'] as const).flatMap(
        (role) =>
          [
            `session-profile-${role}-chat-error-tied-retry-original`,
            `session-profile-${role}-chat-error-tied-retry-exchanged`,
            `session-profile-${role}-chat-error-tied-deferred-original`,
            `session-profile-${role}-chat-error-tied-deferred-exchanged`,
          ] as const,
      ),
    ].map((pause) => ({ pilot: true, repair, pause, alreadyPassing: false })),
  ),
  ...(['legacy-direct-merge', 'legacy-partial-merge'] as const).flatMap((repair) =>
    [
      'session-profile-chat-completion-adjacent-markers-literal',
      'session-profile-chat-completion-adjacent-markers-escaped',
      'session-profile-chat-completion-adjacent-markers-receipt',
      'session-profile-chat-completion-adjacent-markers-separated',
      'session-profile-chat-completion-adjacent-markers-wrong-text',
      'session-profile-chat-question-adjacent-markers-literal-recovered',
      'session-profile-chat-question-adjacent-markers-escaped-recovered',
      'session-profile-chat-question-adjacent-markers-escaped-saved',
      'session-chat-pause-lineage-reviewer-receipt-round17-claude-accepted-other',
      'session-chat-pause-lineage-reviewer-receipt-round17-claude-assistant-other',
      'session-chat-pause-lineage-reviewer-receipt-round17-claude-no-result',
      'session-chat-pause-lineage-reviewer-receipt-round17-claude-setup-error',
      ...(['reviewer', 'worker'] as const).flatMap(
        (role) =>
          [
            `session-profile-${role}-chat-error-tied-deferred-once-original`,
            `session-profile-${role}-chat-error-tied-deferred-once-exchanged`,
            `session-profile-${role}-chat-error-tied-usage`,
            `session-profile-${role}-chat-error-tied-usage-exchanged`,
          ] as const,
      ),
    ].map((pause) => ({ pilot: true, repair, pause, alreadyPassing: false })),
  ),
  ...(['legacy-direct-merge', 'legacy-partial-merge'] as const).flatMap((repair) =>
    [
      'session-profile-chat-completion-format-codex-original',
      'session-profile-chat-completion-format-codex-altered',
      'session-profile-chat-question-format-codex-original-recovered',
      'session-profile-chat-question-format-codex-altered-recovered',
      ...(['reviewer', 'worker'] as const).flatMap((role) => [
        ...(['original', 'exchanged'] as const).flatMap(
          (variant) =>
            [
              `session-profile-${role}-chat-error-tied-retry-cut-before-${variant}`,
              `session-profile-${role}-chat-error-tied-retry-cut-after-${variant}`,
              `session-profile-${role}-chat-error-tied-retry-cut-before-legacy-${variant}`,
              `session-profile-${role}-chat-error-tied-deferred-once-tool-${variant}`,
              `session-profile-${role}-chat-error-tied-deferred-once-diagnostic-${variant}`,
            ] as const,
        ),
      ]),
      ...(['claude', 'codex'] as const).flatMap(
        (engine) =>
          [
            ...(['early', 'late'] as const).flatMap(
              (cut) =>
                [
                  `session-chat-pause-lineage-reviewer-receipt-round19-${engine}-incomplete-${cut}-valid`,
                  `session-chat-pause-lineage-reviewer-receipt-round19-${engine}-incomplete-${cut}-wrong-head`,
                  `session-chat-pause-lineage-reviewer-receipt-round19-${engine}-incomplete-${cut}-missing`,
                  `session-chat-pause-lineage-reviewer-receipt-round19-${engine}-completed-${cut}-wrong-head`,
                ] as const,
            ),
            `session-chat-pause-lineage-reviewer-receipt-round19-${engine}-carry-before`,
            `session-chat-pause-lineage-reviewer-receipt-round19-${engine}-carry-after`,
            `session-chat-pause-lineage-reviewer-receipt-round19-${engine}-carry-detached`,
          ] as const,
      ),
      'session-chat-pause-lineage-reviewer-receipt-round19-claude-format-valid',
      'session-chat-pause-lineage-reviewer-receipt-round19-claude-format-altered',
    ].map((pause) => ({ pilot: true, repair, pause, alreadyPassing: false })),
  ),
  ...(['legacy-direct-merge', 'legacy-partial-merge'] as const).flatMap((repair) =>
    [
      'session-chat-pause-lineage-reviewer-receipt-round20-codex-quote-literal-early',
      'session-chat-pause-lineage-reviewer-receipt-round20-codex-quote-escaped-early',
      'session-chat-pause-lineage-reviewer-receipt-round20-codex-quote-literal-late',
      'session-chat-pause-lineage-reviewer-receipt-round20-codex-quote-escaped-late',
      'session-chat-pause-lineage-reviewer-receipt-round20-codex-quote-literal-missing',
      'session-chat-pause-lineage-reviewer-receipt-round20-codex-quote-literal-incomplete-early',
      'session-chat-pause-lineage-reviewer-receipt-round20-codex-quote-escaped-incomplete-late',
      ...(['reviewer', 'worker'] as const).flatMap((role) => [
        ...(['original', 'exchanged'] as const).flatMap(
          (variant) =>
            [
              `session-profile-${role}-chat-error-tied-retry-cut-before-legacy-stale-${variant}`,
              `session-profile-${role}-chat-error-tied-retry-cut-after-legacy-stale-${variant}`,
              `session-profile-${role}-chat-error-tied-deferred-once-tool-completed-${variant}`,
              `session-profile-${role}-chat-error-tied-deferred-once-tool-failed-${variant}`,
            ] as const,
        ),
        ...(['claude', 'codex'] as const).flatMap(
          (engine) =>
            [
              `session-chat-pause-lineage-${role}-receipt-round20-${engine}-carry-valid`,
              `session-chat-pause-lineage-${role}-receipt-round20-${engine}-carry-tampered`,
              `session-chat-pause-lineage-${role}-receipt-round20-${engine}-carry-profile-before`,
              `session-chat-pause-lineage-${role}-receipt-round20-${engine}-carry-profile-after-claim`,
              `session-chat-pause-lineage-${role}-receipt-round20-${engine}-carry-profile-unproved`,
            ] as const,
        ),
      ]),
    ].map((pause) => ({ pilot: true, repair, pause, alreadyPassing: false })),
  ),
  ...(['legacy-direct-merge', 'legacy-partial-merge'] as const).flatMap((repair) =>
    [
      'session-chat-pause-lineage-reviewer-receipt-round21-codex-carry-format-same-valid',
      'session-chat-pause-lineage-reviewer-receipt-round21-codex-carry-format-paused-valid',
      ...(['reviewer', 'worker'] as const).map(
        (role) => `session-chat-pause-lineage-${role}-receipt-same-millisecond` as const,
      ),
      'session-chat-pause-lineage-reviewer-receipt-round21-codex-carry-format-same-altered',
      ...[
        'before-queue',
        'after-queue',
        'confirmed',
        'fresh',
        'tied-before-queue',
        'tied-after-queue',
      ].map(
        (side) =>
          `session-chat-pause-lineage-reviewer-receipt-round21-codex-carry-same-legacy-same-id-deferred-delivery-${side}` as const,
      ),
      ...['before', 'after'].flatMap((side) =>
        ['original', 'exchanged'].flatMap((ids) => [
          `session-profile-reviewer-chat-error-tied-retry-cut-${side}-legacy-stale-silent-old-tool-${ids}` as const,
          `session-profile-reviewer-chat-error-tied-retry-cut-${side}-legacy-stale-silent-old-tool-twice-${ids}` as const,
          `session-profile-reviewer-chat-error-tied-deferred-once-retry-cut-${side}-claim-cursor-${ids}` as const,
          `session-profile-reviewer-chat-error-tied-deferred-once-tool-retry-cut-${side}-tool-then-attach-${ids}` as const,
          `session-profile-reviewer-chat-error-tied-deferred-once-tool-retry-cut-${side}-attach-then-tool-${ids}` as const,
        ]),
      ),
      ...(['same', 'paused'] as const).flatMap(
        (path) =>
          [
            `session-chat-pause-lineage-reviewer-receipt-round21-codex-carry-${path}-tampered`,
            `session-chat-pause-lineage-reviewer-receipt-round21-codex-carry-${path}-tampered-no-receipt`,
          ] as const,
      ),
      ...(['reviewer', 'worker'] as const).flatMap(
        (role) =>
          [
            `session-profile-${role}-chat-error-tied-retry-cut-before-legacy-stale-silent-original`,
            `session-profile-${role}-chat-error-tied-retry-cut-before-legacy-stale-silent-exchanged`,
            `session-profile-${role}-chat-error-tied-retry-cut-after-legacy-stale-silent-original`,
            `session-profile-${role}-chat-error-tied-retry-cut-after-legacy-stale-silent-exchanged`,
            `session-profile-${role}-chat-error-tied-deferred-once-permission-original`,
            `session-profile-${role}-chat-error-tied-deferred-once-permission-exchanged`,
            `session-profile-${role}-chat-question-reminder-saved`,
            `session-profile-${role}-chat-question-reminder-recovered`,
          ] as const,
      ),
    ].map((pause) => ({ pilot: true, repair, pause, alreadyPassing: false })),
  ),
] as const)(
  'checks the selected finding at worker admission with pilot=$pilot, repair=$repair, pause=$pause, alreadyPassing=$alreadyPassing',
  async ({ pilot, repair, pause, alreadyPassing }) => {
    const f = daddyFixture(true);
    let reopened: Store | undefined;
    let retryStore: Store | undefined;
    let retryWorker: Worker | undefined;
    let restarted: Worker | undefined;
    try {
      const reviewedHead = alreadyPassing ? versions.fixed : versions.faulty;
      const fixedHead = alreadyPassing ? versions.merged : versions.fixed;
      const workerPrompt = 'Run the usual regression checks.';
      const reviewerPrompt =
        'Independently verify the full original scope on the submitted fix SHA, even if prior coverage can be reused.';
      const group = f.daddy.create({
        workspaceId: f.workspace.id,
        instructions: { worker: { prompt: workerPrompt }, daddy: { prompt: reviewerPrompt } },
      });
      const ref = {
        provider: 'github',
        host: 'github.com',
        repo: 'test/repo',
        number: 12,
        url: 'https://github.com/test/repo/pull/12',
      };
      const provider = new DemoProvider(f.store);
      let remote: PullRequest = {
        ...(await provider.getPR(ref)),
        head: reviewedHead,
        base: versions.base,
        start: versions.base,
        draft: false,
        mergeable: true,
      };
      const setRemote = (patch: Partial<PullRequest>) => {
        remote = { ...remote, ...patch };
        f.store.setSetting('demo-pr:' + ref.number, remote);
      };
      setRemote(remote);
      vi.spyOn(f.engine, 'provider').mockReturnValue(
        Object.assign(provider, {
          targetAdvanced: async (_ref: unknown, from: string, to: string) =>
            (from === versions.base &&
              (to === versions.upstream || to === versions.newerUpstream)) ||
            (from === versions.fixed && to === versions.external) ||
            (from === versions.upstream && to === versions.newerUpstream),
        }),
      );
      vi.spyOn(f.checkouts, 'prepare').mockResolvedValue(f.dir);
      vi.spyOn(f.checkouts, 'prepareConflict').mockResolvedValue(undefined);
      const pushed = repair?.endsWith('-after-push') ?? false;
      const legacy = repair?.startsWith('legacy-') ?? false;
      const standaloneMerge = repair === 'legacy-standalone-merge';
      const reprepared =
        repair === 'legacy-reprepared-merge' || pause.startsWith('session-profile-repin');
      const checkpointed = repair === 'legacy-checkpoint-merge';
      const partial = repair?.startsWith('legacy-partial-') ?? false;
      const directMerge =
        repair === 'legacy-direct-merge' || standaloneMerge || reprepared || partial;
      const firstMerged = checkpointed
        ? versions.checkpointMerge
        : reprepared
          ? versions.repreparedMerge
          : versions.mergedDirect;
      const sessionPause = pause.startsWith('session');
      const restoringPending = pause.startsWith('restore-pending');
      const unlinkedRepair = pause === 'task-unlinked';
      const noReport =
        unlinkedRepair ||
        pause.endsWith('-unproved') ||
        pause.endsWith('-no-link') ||
        pause.endsWith('-wrong-run') ||
        pause.endsWith('-unproved-base') ||
        pause.endsWith('-wrong-receipt') ||
        (pause.includes('-chat-error-') &&
          /-(swapped|missing|exchanged|unattached)$/.test(pause)) ||
        pause.endsWith('-commentary-committed') ||
        pause.endsWith('-receipt-detached') ||
        pause.endsWith('-receipt-twice-detached') ||
        pause.endsWith('-unicode-wrong-text') ||
        pause.endsWith('-marker-wrong-text') ||
        pause.endsWith('-markers-wrong-text') ||
        pause.endsWith('-claude-accepted-other') ||
        pause.endsWith('-claude-no-result') ||
        (pause.includes('-format-') && pause.includes('-altered')) ||
        (pause.includes('-round19-') && /-(wrong-head|missing|carry-detached)$/.test(pause)) ||
        (pause.includes('-round20-') && /-(tampered|missing)$/.test(pause)) ||
        (pause.includes('-round21-') && /-(tampered|altered)(-no-receipt)?$/.test(pause)) ||
        pause.includes('-legacy-stale-silent-') ||
        /legacy-same-id-deferred-delivery-(tied-)?(before|after)-queue$/.test(pause) ||
        /(?:tool-then-attach|attach-then-tool)-exchanged$/.test(pause) ||
        /-round17-.*-missing$/.test(pause) ||
        pause.includes('-neighbor-late-') ||
        pause.endsWith('-completion-unfinished') ||
        pause.endsWith('-completion-wrong-result') ||
        pause.endsWith('-lineage-detached') ||
        pause === 'session-profile-detached' ||
        standaloneMerge ||
        repair === 'external' ||
        repair === 'legacy-partial-count-only' ||
        repair === 'legacy-partial-mismatch';
      const merge =
        repair === 'merge' || repair === 'merge-after-push' || repair === 'legacy-merge-after-push';
      const fixedVersion = (task: Task) => {
        if (task.fixingMergeConflict) {
          if (directMerge || checkpointed) return firstMerged;
          return pushed ? versions.mergedExternal : versions.merged;
        }
        if (task.ciRepairRevision) {
          if (repair === 'ci-unchanged') return fixedHead;
          return pushed ? versions.ciExternal : versions.ciFixed;
        }
        return checkpointed ? versions.checkpoint : fixedHead;
      };
      vi.spyOn(f.checkouts, 'commitFix').mockImplementation(async (task) => fixedVersion(task));

      const task = await f.engine.create({
        ref,
        requirements: 'Preserve FIFO and error handling.',
        repoPath: f.dir,
        groupId: group.id,
      });
      const prerequisite = await f.engine.create({
        ref: { ...ref, number: 13, url: 'https://github.com/test/repo/pull/13' },
        requirements: 'Prepare the paired comparison.',
        repoPath: f.dir,
        groupId: group.id,
      });
      await f.engine.action(prerequisite.id, 'pause');
      f.store.saveTask({ ...task, dependsOn: [prerequisite.id] });
      if (partial || standaloneMerge) {
        const createReview = DemoProvider.prototype.createReview;
        vi.spyOn(DemoProvider.prototype, 'createReview').mockImplementationOnce(async function (
          this: DemoProvider,
          ref,
          revision,
          marker,
        ) {
          const created = await createReview.call(this, ref, revision, marker);
          const handle = {
            ...created,
            id: standaloneMerge ? '123' : created.id,
            authorId: 'native-reviewer',
          };
          const snapshot = await this.getReview(ref, created);
          if (standaloneMerge) f.store.setSetting('demo-handle:' + marker, handle);
          f.store.setSetting('demo-review:' + handle.id, {
            ...snapshot,
            authorId: handle.authorId,
            ...(standaloneMerge && { url: ref.url + '#pullrequestreview-' + handle.id }),
          });
          return handle;
        });
      }
      await f.engine.review(task.id);
      const review = f.store.claim()!;
      const other = (await f.engine.broker.call(review, 'add_comment', {
        key: 'queue-errors',
        body: 'Preserve queue error handling.',
      })) as { id: string };
      const selected = (await f.engine.broker.call(review, 'add_comment', {
        key: 'retry-order',
        body: 'Preserve FIFO after reopening the queue.',
      })) as { id: string };
      if (partial)
        await f.engine.broker.call(review, 'set_summary', { body: 'Verified two findings' });
      const result = (summary: string, checkedHead = reviewedHead) => ({
        status: 'completed' as const,
        summary,
        checkedHead,
      });
      const handle = f.store.getTask(task.id).review!;
      await f.engine.completeJob(review, {
        ...result('Checked FIFO and error handling'),
        status: partial ? 'incomplete' : 'completed',
      });
      f.store.saveJob({ ...review, status: 'completed' });
      const pilotPrompt = instructions('en')
        .split('\n')
        .find((line) => line.startsWith('> For a selected published behavioral finding'))!
        .slice(2);
      const preset = new InstructionPresets(f.store).save({
        name: 'Published finding reproduction pilot',
        instructions: { daddy: {}, worker: { prompt: pilotPrompt } },
      });
      const selection = `Finding selected for the before/after comparison: ${selected.id}`;
      const applyPilot = () =>
        f.daddy.settings(group.id, {
          instructions: {
            daddy: { prompt: reviewerPrompt },
            worker: { prompt: workerPrompt + '\n' + selection },
            presets: [{ preset, enabled: true, omit: [] }],
          },
        });
      // Session resume preserves the instructions on the original queue entry.
      if (sessionPause || restoringPending) await applyPilot();
      if (directMerge) {
        await f.daddy.settings(group.id, { autoMerge: true });
        if (standaloneMerge) {
          await f.engine.publish(task.id);
          setRemote({ head: versions.external });
          await f.engine.reconcile(task.id);
        } else if (!partial) {
          await provider.publish(ref, handle);
        }
        setRemote({
          head: reviewedHead,
          base: versions.upstream,
          start: versions.upstream,
          mergeable: false,
          mergeConflict: true,
        });
        if (partial) await f.engine.publish(task.id);
        else await f.engine.reconcile(task.id);
        expect(f.store.getTask(task.id).fixingMergeConflict).toBe(true);
      } else {
        await f.engine.publish(task.id);
      }
      const firstFix = f.store.activeJobs(task.id)[0]!;
      expect(firstFix).toMatchObject({ kind: 'fix', status: 'queued' });
      await f.worker.tick();
      expect(f.agentRuntime.run).not.toHaveBeenCalled();

      if (sessionPause) {
        await f.daddy.pause(group.id);
        await f.daddy.resume(group.id);
      } else if (!restoringPending) {
        const chat = pause === 'task-with-chat' ? 'Unrelated queued message' : undefined;
        if (chat) await f.engine.chat(task.id, 'author', chat);
        await f.engine.action(task.id, 'pause');
        if (chat)
          expect(f.store.jobs(task.id)).toContainEqual(
            expect.objectContaining({ kind: 'chat', input: chat, status: 'cancelled' }),
          );
        if (pilot) await applyPilot();
        await f.engine.action(task.id, 'resume');
      }
      const resumed = f.store.activeJobs(task.id)[0]!;
      let finalFix = resumed;
      if (!restoringPending) expect(resumed.id).not.toBe(firstFix.id);
      if (sessionPause) {
        expect(resumed.firstAttemptId).toBe(firstFix.id);
        const events = f.store.events(task.id);
        const queued = events.find(
          (event) => event.type === 'job.queued' && event.runId === resumed.id,
        )!;
        const restored = events.find(
          (event) => event.type === 'task.state' && event.id > queued.id,
        );
        expect(restored?.data).toMatchObject({ state: 'fixing', generation: resumed.generation });
      }

      const needsDependency = pause.startsWith('session-fix-then-chat');
      if (needsDependency) await f.daddy.settings(group.id, { workerLimit: 2 });
      async function setDependency(dependsOn: string[], key: string) {
        const coordinator = f.store
          .daddyJobs(group.id)
          .findLast(({ status }) => status === 'queued')!;
        await f.daddy.call(
          coordinator,
          'set_dependencies',
          { taskId: task.id, dependsOn },
          key,
          new AbortController().signal,
        );
      }
      if (pause === 'session-running-fix' || needsDependency) {
        f.store.saveTask({ ...f.store.getTask(task.id), dependsOn: [] });
        let finishFix!: () => void;
        const held = new Promise<void>((resolve) => {
          finishFix = resolve;
        });
        f.agentRuntime.run.mockImplementationOnce(async () => {
          await held;
          return result('Interrupted fix');
        });
        try {
          await f.worker.tick();
          await vi.waitFor(() =>
            expect(f.agentRuntime.run.mock.calls.at(-1)?.[0].job.id).toBe(resumed.id),
          );
          const profile = { engine: 'claude', model: 'sonnet', effort: 'high' };
          expect(await f.daddy.configureWorker(group.id, 1, profile, { force: true })).toEqual({
            restarted: true,
            profile,
          });
          finalFix = f.store.activeJobs(task.id).find(({ kind }) => kind === 'fix')!;
          expect(finalFix).toMatchObject({
            firstAttemptId: firstFix.id,
            generation: resumed.generation + 1,
          });
          expect(finalFix.id).not.toBe(resumed.id);
        } finally {
          finishFix();
        }
        await f.worker.waitForGroup(group.id);
      }

      async function runChat(
        chatRole: 'author' | 'reviewer',
        beforeChat: boolean,
        model = 'sonnet',
      ) {
        const profile = { engine: 'claude', model, effort: 'high' };
        const changeProfile = () =>
          chatRole === 'author'
            ? f.daddy.configureWorker(group.id, 1, profile, { force: true })
            : f.daddy.settings(group.id, {
                profiles: { daddy: profile },
                forceDaddy: true,
              });
        await f.engine.chat(task.id, chatRole, 'Explain the published findings');
        const chat = f.store
          .activeJobs(task.id)
          .find(({ kind, role }) => kind === 'chat' && role === chatRole)!;
        if (beforeChat) await changeProfile();
        let finishChat!: () => void;
        const held = new Promise<void>((resolve) => {
          finishChat = resolve;
        });
        let replacementId: string | undefined;
        f.agentRuntime.run.mockImplementationOnce(async (input) => {
          expect(input.job.id).toBe(chat.id);
          expect(input.job.role).toBe(chatRole);
          await held;
          return result('Explained the published findings');
        });
        try {
          await f.worker.tick();
          await vi.waitFor(() =>
            expect(f.agentRuntime.run.mock.calls.at(-1)?.[0].job.id).toBe(chat.id),
          );
          if (!beforeChat) {
            await changeProfile();
            const replacement = f.store
              .activeJobs(task.id)
              .find(({ kind, role }) => kind === 'chat' && role === chatRole)!;
            expect(replacement).toMatchObject({
              firstAttemptId: chat.id,
              generation: chat.generation + 1,
            });
            replacementId = replacement.id;
            expect(f.store.events(task.id)).toContainEqual(
              expect.objectContaining({
                type: 'job.queued',
                runId: replacement.id,
                data: expect.objectContaining({ replaces: chat.id }),
              }),
            );
          }
          expect(f.store.activeJobs(task.id)).toContainEqual(
            expect.objectContaining({
              id: finalFix.id,
              firstAttemptId: firstFix.id,
              generation: chat.generation + Number(!beforeChat),
              status: 'queued',
            }),
          );
        } finally {
          finishChat();
        }
        await f.worker.waitForGroup(group.id);
        return replacementId;
      }

      let nextChat: Promise<unknown> | undefined;
      let firstChatId: string | undefined;
      const tiedRetry = /-chat-error-tied-(retry|deferred)-/.test(pause);
      const deferredRetry = pause.includes('-tied-deferred-');
      const singleDeferral = pause.includes('-deferred-once-');
      const usageOnly = pause.includes('-tied-usage');
      const adjacentMarkers = pause.includes('-adjacent-markers-');
      const fakeToken = 'ghp_' + 'a'.repeat(20);
      const round21 = pause.includes('-round21-');
      const round20 = pause.includes('-round20-') || round21;
      const silentRetry = pause.includes('-legacy-stale-silent-');
      const permission = pause.includes('-once-permission-');
      const reminder = pause.includes('-chat-question-reminder-');
      const question = reminder ? 'Review authorization\npending' : 'Which queue?';
      const round17 = pause.includes('-round17-') || pause.includes('-round19-') || round20;
      const round19 = pause.includes('-round19-');
      const cutRetry = pause.includes('-retry-cut-');
      const legacyDelivery = pause.includes('-legacy-same-id-deferred-delivery-');
      const staleAttachment = pause.includes('-legacy-stale-');
      const toolOrDiagnostic = /-deferred-once-(tool|diagnostic)-/.test(pause);
      let deferReply = false;
      let resumedOutcomeId: string | undefined;
      let lateChat: { restored: string; neighbor: string } | undefined;
      const earlyPause =
        (/-lineage-.*-receipt-/.test(pause) &&
          (!pause.endsWith('-after') || pause.endsWith('-neighbor-pause-after'))) ||
        pause.endsWith('-receipt-twice-after');
      async function finishChat(
        id: string,
        outcome: 'completed' | 'incomplete' | 'failed' | 'failed-after-reply' = 'completed',
      ) {
        f.agentRuntime.run.mockImplementationOnce(async (input) => {
          expect(input.job.id).toBe(id);
          const error = new AppError('agent_failed', 'The chat agent stopped');
          if (staleAttachment && firstChatId) {
            if (!silentRetry) input.onEvent('tool.started', { tool: 'read_review' });
          } else if (permission && outcome === 'failed') {
            const runtime = new CodexRuntime({
              executable: process.execPath,
              args: [resolve('tests/fixtures/fake-codex.mjs'), 'permission-error'],
              timeoutMs: 5000,
            });
            await expect(
              runtime.runSession({
                ...taskSession(input),
                threadId: undefined,
                tools: [],
                onSession: () => {},
              }),
            ).rejects.toMatchObject({ code: 'incomplete_turn' });
            const event = f.store
              .events(task.id)
              .find(({ runId, type }) => runId === id && type === 'runtime.permission_requested');
            expect(event?.data).toMatchObject({ method: 'item/tool/requestUserInput' });
          } else if (toolOrDiagnostic && outcome === 'failed') {
            if (pause.includes('-once-tool-')) {
              const type = pause.includes('-tool-completed-')
                ? 'tool.completed'
                : pause.includes('-tool-failed-')
                  ? 'tool.failed'
                  : 'tool.started';
              if (pause.includes('-attach-then-tool-'))
                input.onSession('pilot-thread', 'turn-' + id);
              input.onEvent(type, { tool: 'read_review' });
              if (pause.includes('-tool-then-attach-'))
                input.onSession('pilot-thread', 'turn-' + id);
            } else input.onEvent('runtime.diagnostic', { text: 'Started' });
          } else if (
            pause.includes('-chat-error-tied-') &&
            !pause.endsWith('-unattached') &&
            !(cutRetry && !firstChatId)
          ) {
            if (!((pause.endsWith('-diagnostic') || usageOnly) && firstChatId))
              input.onSession('pilot-thread', 'turn-' + id);
            if (usageOnly) input.onEvent('runtime.usage', { engine: 'claude', costUSD: 0 });
            if (pause.endsWith('-diagnostic'))
              input.onEvent('runtime.diagnostic', { text: 'Started' });
          }
          if (outcome === 'failed') {
            if (pause.includes('-chat-error-') && !firstChatId) {
              firstChatId = id;
              if (!tiedRetry)
                await f.engine.chat(task.id, input.job.role, 'Explain a second point');
            }
            throw error;
          }
          if (outcome === 'failed-after-reply') {
            const saveTask = f.store.saveTask.bind(f.store);
            const spy = vi.spyOn(f.store, 'saveTask').mockImplementation((task) => {
              if (task.state === 'needs_input' && f.store.messageById(task.id, id)) {
                spy.mockRestore();
                throw error;
              }
              return saveTask(task);
            });
          }
          if (pause.includes('-chat-order-') && !firstChatId) {
            firstChatId = id;
            if (!pause.endsWith('-after')) {
              vi.spyOn(provider, 'getPR').mockImplementationOnce(async () => {
                nextChat = f.engine.chat(task.id, 'author', 'Explain a second point');
                return remote;
              });
            }
          }
          const summary =
            pause.includes('-carry-format-') && id === resumedOutcomeId
              ? 'Check authorization: pending\nbefore retrying'
              : pause.includes('-quote-') && id === resumedOutcomeId
                ? 'Check authorization: pending" before retrying'
                : pause.includes('-claude-format-') && id === resumedOutcomeId
                  ? 'Check authorization: pending\u00a0before retrying'
                  : pause.includes('-format-codex-')
                    ? 'Check authorization: pending\nbefore retrying'
                    : pause.includes('-claude-format-')
                      ? 'Check authorization: pending\u00a0before retrying'
                      : adjacentMarkers
                        ? fakeToken +
                          (pause.endsWith('-separated') ? ' ' : '') +
                          '[REDACTED]. Check authorization: pending\u00a0before retrying'
                        : pause.includes('-marker-')
                          ? 'Already [REDACTED]. Check authorization: pending\u00a0before retrying'
                          : (pause.includes('-neighbor-pause-') ||
                                pause.includes('-failed-pause-')) &&
                              input.job.input === 'Explain a separate question'
                            ? 'Reply about the separate question'
                            : pause.includes('-unicode-')
                              ? 'Check authorization: pending\u00a0before retrying'
                              : pause.includes('-multiline-')
                                ? 'Check authorization: pending\nbefore retrying'
                                : pause.includes('-redacted-')
                                  ? 'Check authorization: pending before retrying'
                                  : 'Explained the published findings after the restart';
          const reply = {
            ...result(
              summary,
              id === resumedOutcomeId && pause.endsWith('-wrong-head')
                ? versions.base
                : reviewedHead,
            ),
            status: outcome === 'failed-after-reply' ? ('incomplete' as const) : outcome,
          };
          const answer = pause.includes('-chat-question-')
            ? { ...reply, status: 'needs_input' as const, question }
            : reply;
          if (deferReply && id === resumedOutcomeId)
            vi.spyOn(provider, 'getPR').mockRejectedValueOnce(
              new GitHubRetryError(
                'github_read_unavailable',
                'GitHub read failed (HTTP 503)',
                Date.now() + 30_000,
                false,
                503,
              ),
            );
          if (round17 && id === resumedOutcomeId && pause.includes('-claude')) {
            const final = {
              question: null,
              ...answer,
              verifiedCommentIds: [],
              disputedCommentIds: [],
            };
            const assistant = pause.endsWith('-assistant-other')
              ? { ...final, checkedHead: versions.base }
              : final;
            const accepted = pause.endsWith('-accepted-other')
              ? { ...final, checkedHead: versions.base }
              : final;
            const connect = vi.fn(() =>
              Object.assign(
                (async function* () {
                  yield {
                    type: 'assistant',
                    uuid: 'structured-result',
                    message: { content: [{ type: 'text', text: JSON.stringify(assistant) }] },
                  };
                  yield {
                    type: 'result',
                    subtype: 'success',
                    is_error: false,
                    structured_output: accepted,
                    session_id: 'native-session',
                    total_cost_usd: 0,
                    modelUsage: {},
                  };
                })(),
                { close() {} },
              ),
            );
            const runtime = new ClaudeRuntime({ connect: connect as never });
            const setupError = pause.endsWith('-setup-error');
            try {
              const actual = await runtime.run({
                ...input,
                tools: [],
                readPaths: [],
                task: {
                  ...input.task,
                  reviewerWorktree: setupError ? join(f.dir, 'missing') : f.dir,
                  authorWorktree: f.dir,
                },
                job: {
                  ...input.job,
                  profile: { engine: 'claude', model: 'sonnet', effort: 'high' },
                },
              });
              expect(connect).toHaveBeenCalledOnce();
              expect(actual).toMatchObject({
                status: accepted.status,
                checkedHead: accepted.checkedHead,
              });
              return actual;
            } catch (error) {
              if (setupError) {
                expect(connect).not.toHaveBeenCalled();
                expect(error).toMatchObject({ code: 'ENOENT' });
              }
              throw error;
            }
          }
          if (
            pause.includes('-unicode-') ||
            pause.includes('-marker-') ||
            adjacentMarkers ||
            reminder ||
            pause.includes('-format-codex-') ||
            (round17 && id === resumedOutcomeId && pause.includes('-codex'))
          ) {
            const raw = JSON.stringify({
              question: null,
              ...answer,
              verifiedCommentIds: [],
              disputedCommentIds: [],
            });
            const wire = pause.includes('-quote-escaped-')
              ? raw.replace('\\"', '\\u0022')
              : pause.includes('-literal')
                ? raw
                : raw.replace('\u00a0', '\\u00a0');
            const runtime = new CodexRuntime({
              executable: process.execPath,
              args: [resolve('tests/fixtures/fake-codex.mjs'), 'reply-json', wire],
              timeoutMs: 5000,
            });
            const accepted = await runtime.run({ ...input, tools: [] });
            expect(accepted).toMatchObject(answer);
            if ((!round20 && !reminder) || pause.includes('-carry-format-') || legacyDelivery)
              f.store.db
                .prepare("DELETE FROM events WHERE run_id=? AND type='runtime.result'")
                .run(id);
            return accepted;
          }
          if (/chat-(question|completion)-|-lineage-.*-receipt-/.test(pause)) {
            const phase = pause.includes('-null-')
              ? null
              : pause.includes('-commentary-')
                ? 'commentary'
                : 'final_answer';
            input.onEvent('runtime.item', {
              type: 'agentMessage',
              phase,
              text: JSON.stringify(answer),
            });
          }
          return answer;
        });
        const worker = retryWorker ?? f.worker;
        const sameMillisecond =
          pause.endsWith('-receipt-same-millisecond') && id !== replacementChatId;
        if (sameMillisecond) vi.useFakeTimers({ toFake: ['Date'] });
        try {
          await worker.tick();
          await worker.waitForGroup(group.id);
          if (sameMillisecond) {
            const job = f.store.jobs(task.id).find((candidate) => candidate.id === id)!;
            const reply = f.store.recordedAgentReply(task.id, id, Number.MAX_SAFE_INTEGER)!;
            expect(job.id).not.toBe(job.firstAttemptId);
            expect(job.firstStartedAt! < job.startedAt!).toBe(true);
            expect(reply.at).toBe(job.startedAt);
          }
        } finally {
          if (sameMillisecond) vi.useRealTimers();
        }
      }

      let replacementChatId: string | undefined;
      const pauseAfterChat = pause.startsWith('session-chat-pause-lineage-');
      if (pause.startsWith('session-profile-') || needsDependency || pauseAfterChat) {
        if (needsDependency) await setDependency([prerequisite.id], 'hold-replacement-fix');
        const chatRole = pause.includes('-worker-') ? 'author' : 'reviewer';
        replacementChatId = await runChat(
          chatRole,
          pause.endsWith('-before') && !/chat-(switch|order)-|-lineage-/.test(pause),
        );
        const incomplete =
          pause.includes('-chat-incomplete') ||
          pause.includes('-chat-again-') ||
          pause.includes('-chat-switch-') ||
          pause.includes('-chat-order-') ||
          /chat-(question|completion)-/.test(pause) ||
          (pauseAfterChat && (!pause.endsWith('-completed') || earlyPause));
        const outcome = pause.endsWith('-failure-late')
          ? 'failed-after-reply'
          : /(-chat-failed|-lineage-failed|-failure-early)$/.test(pause) ||
              pause.includes('-chat-error-')
            ? 'failed'
            : incomplete
              ? 'incomplete'
              : 'completed';
        if (replacementChatId) {
          if (earlyPause) {
            const complete = f.engine.completeJob.bind(f.engine);
            vi.spyOn(f.engine, 'completeJob').mockImplementationOnce(async (...args) => {
              await complete(...args);
              expect(f.store.getTask(task.id).state).toBe('needs_input');
              expect(f.store.jobs(task.id).find(({ id }) => id === replacementChatId)?.status).toBe(
                'running',
              );
              await f.daddy.pause(group.id);
            });
          }
          if (pause.includes('-chat-error-tied-')) {
            vi.useFakeTimers({ toFake: ['Date'] });
            vi.setSystemTime(new Date());
          }
          if (tiedRetry) {
            const first = f.store.jobs(task.id).find(({ id }) => id === replacementChatId)!;
            const delayed = new Date(Date.now() + 30_000).toISOString();
            f.store.saveJob({ ...first, notBefore: delayed });
            await f.engine.chat(
              task.id,
              first.role as 'author' | 'reviewer',
              'Explain a second point',
            );
            const second = f.store
              .activeJobs(task.id)
              .find(({ kind, id }) => kind === 'chat' && id !== first.id)!;
            const rateLimited = async (input: Parameters<typeof f.agentRuntime.run>[0]) => {
              expect(input.job.id).toBe(second.id);
              input.onSession('pilot-thread', 'initial-' + second.id);
              if (pause.includes('-silent-old-tool-'))
                input.onEvent('tool.started', { tool: 'read_review' });
              const error = new GitHubRetryError(
                'github_read_unavailable',
                'GitHub read failed (HTTP 503)',
                Date.parse(delayed),
                false,
                503,
              );
              if (!deferredRetry) throw error;
              vi.spyOn(provider, 'getPR').mockRejectedValueOnce(error);
              return result('The deferred answer');
            };
            f.agentRuntime.run.mockImplementationOnce(rateLimited);
            await f.worker.tick();
            await f.worker.waitForGroup(group.id);
            expect(f.store.jobs(task.id).find(({ id }) => id === second.id)).toMatchObject({
              status: 'queued',
              errorCode: 'github_read_unavailable',
            });
            if (pause.includes('-old-tool-twice-')) {
              const retry = f.store.activeJobs(task.id).find(({ id }) => id === second.id)!;
              f.store.saveJob({ ...retry, notBefore: undefined });
              f.agentRuntime.run.mockImplementationOnce(rateLimited);
              await f.worker.tick();
              await f.worker.waitForGroup(group.id);
            }
            if (cutRetry) {
              const retry = f.store
                .events(task.id)
                .findLast(({ type, runId }) => type === 'job.queued' && runId === second.id)!;
              expect(retry.data).toMatchObject({ error: expect.stringContaining('503') });
              if (pause.includes('-cut-before-'))
                f.store.db.prepare('DELETE FROM events WHERE id=?').run(retry.id);
              retryStore = new Store(join(f.dir, 'state.sqlite'));
              retryWorker = new Worker(
                new Engine(retryStore, () => provider),
                f.checkouts,
                f.agentRuntime,
                f.agentRuntime,
                healthy,
              );
              expect(
                retryStore.activeJobs(task.id).find(({ id }) => id === second.id)?.status,
              ).toBe('queued');
            }
            if (pause.includes('-old-tool-twice-')) vi.setSystemTime(Date.now() + 10);
            f.store.saveJob({ ...first, notBefore: undefined });
          }
          await finishChat(replacementChatId, outcome);
        }
        if (outcome !== 'completed' && f.store.getTask(task.id).state !== 'paused') {
          expect(f.store.getTask(task.id).state).toBe('needs_input');
          expect(f.store.activeJobs(task.id)).toContainEqual(
            expect.objectContaining({ id: finalFix.id, kind: 'fix', status: 'queued' }),
          );
        }
      }
      if (pause.includes('-chat-error-')) {
        const second = f.store.activeJobs(task.id).find(({ kind }) => kind === 'chat')!;
        const failure = f.store
          .events(task.id)
          .filter(({ type, runId }) => type === 'job.failed' && runId === firstChatId);
        expect(failure).toHaveLength(2);
        if (permission) {
          const events = f.store.events(task.id).filter(({ runId }) => runId === firstChatId);
          expect(events.some(({ type }) => type === 'session.attached')).toBe(false);
          expect(
            events.find(({ type }) => type === 'runtime.permission_requested')!.id,
          ).toBeLessThan(failure[0].id);
        }
        // Keep the timestamps on opposite sides of the first failure even on fast hosts.
        const tied = pause.includes('-chat-error-tied-');
        if (!tied)
          await vi.waitFor(() => expect(new Date().toISOString() > failure[1].at).toBe(true));
        try {
          if (tiedRetry) f.store.saveJob({ ...second, notBefore: undefined });
          if (deferredRetry) {
            expect(second.deferredResult?.summary).toBe('The deferred answer');
            if (!singleDeferral) {
              vi.spyOn(provider, 'getPR').mockRejectedValueOnce(
                new GitHubRetryError(
                  'github_read_unavailable',
                  'GitHub read failed (HTTP 503)',
                  Date.now() + 30_000,
                  false,
                  503,
                ),
              );
              await f.worker.tick();
              await f.worker.waitForGroup(group.id);
              const next = f.store.jobs(task.id).find(({ id }) => id === second.id)!;
              expect(next).toMatchObject({
                status: 'queued',
                deferredResult: { summary: 'The deferred answer' },
              });
              f.store.saveJob({ ...next, notBefore: undefined });
            }
            vi.spyOn(provider, 'getPR').mockRejectedValueOnce(
              new AppError('agent_failed', 'The chat agent stopped'),
            );
            await f.worker.tick();
            await f.worker.waitForGroup(group.id);
          } else await finishChat(second.id, 'failed');
        } finally {
          if (tied) vi.useRealTimers();
        }
        const jobs = f.store.jobs(task.id);
        const firstJob = jobs.find(({ id }) => id === firstChatId)!;
        const secondJob = jobs.find(({ id }) => id === second.id)!;
        expect(firstJob.error).toBe(secondJob.error);
        if (tied) expect(secondJob.startedAt).toBe(failure[1].at);
        else expect(secondJob.startedAt! > failure[1].at).toBe(true);
        const secondFailure = f.store
          .events(task.id)
          .find(({ type, runId }) => type === 'job.failed' && runId === second.id)!;
        expect(secondFailure.id).toBeGreaterThan(failure[1].id);
        if (tiedRetry) {
          const events = f.store.events(task.id);
          const initial = events.find(
            ({ type, runId }) => type === 'session.attached' && runId === second.id,
          )!;
          const queued = events.filter(
            ({ type, runId }) => type === 'job.queued' && runId === second.id,
          );
          expect(queued.length).toBe(
            (pause.includes('-cut-before-') ? 1 : deferredRetry && !singleDeferral ? 3 : 2) +
              Number(pause.includes('-old-tool-twice-')),
          );
          if (queued[1]) expect(initial.id).toBeLessThan(queued[1].id);
          const retryStart =
            singleDeferral || silentRetry
              ? secondFailure
              : deferredRetry
                ? queued[2]
                : events.find(
                    ({ type, runId, id }) =>
                      type === (staleAttachment ? 'tool.started' : 'session.attached') &&
                      runId === second.id &&
                      id > initial.id,
                  )!;
          expect(retryStart.id).toBeGreaterThan(failure[1].id);
          if (!singleDeferral && !silentRetry) expect(retryStart.id).toBeLessThan(secondFailure.id);
        } else if (tied && !pause.endsWith('-unattached')) {
          const attached = f.store
            .events(task.id)
            .filter(({ type }) => type === 'session.attached');
          expect(attached).toHaveLength(pause.endsWith('-diagnostic') || usageOnly ? 1 : 2);
          expect(attached[0].runId).toBe(firstJob.id);
          expect(attached[0].id).toBeLessThan(failure[0].id);
          const secondStart =
            pause.endsWith('-diagnostic') || usageOnly
              ? f.store
                  .events(task.id)
                  .find(
                    ({ type, runId }) =>
                      type === (usageOnly ? 'runtime.usage' : 'runtime.diagnostic') &&
                      runId === second.id,
                  )!
              : attached[1];
          expect(secondStart.runId).toBe(secondJob.id);
          expect(secondStart.id).toBeGreaterThan(failure[1].id);
          expect(secondStart.id).toBeLessThan(secondFailure.id);
        }
        if (pause.includes('-claim-cursor-')) {
          const transition = f.store
            .events(task.id)
            .findLast(
              ({ id, type, data }) =>
                id < failure[0].id &&
                type === 'task.state' &&
                (data as { state: string }).state === 'needs_input',
            )!;
          expect(firstJob.chatClaimEventId).toBeLessThan(transition.id);
          expect(secondJob.chatClaimEventId).toBeGreaterThan(failure[1].id);
          const claims = f.store.events(task.id).filter(({ type }) => type === 'job.chat_claimed');
          for (const job of [firstJob, secondJob])
            expect(claims).toContainEqual(
              expect.objectContaining({ id: job.chatClaimEventId, runId: job.id }),
            );
        }
        if (pause.endsWith('-exchanged'))
          f.store.db
            .prepare(
              "UPDATE events SET run_id=CASE run_id WHEN ? THEN ? ELSE ? END WHERE task_id=? AND type='job.failed' AND run_id IN (?,?)",
            )
            .run(firstJob.id, secondJob.id, firstJob.id, task.id, firstJob.id, secondJob.id);
        expect(f.store.messageById(task.id, firstJob.id)).toBeUndefined();
        expect(f.store.messageById(task.id, secondJob.id)).toBeUndefined();
        for (const { id } of failure) {
          if (pause.endsWith('-swapped'))
            f.store.db.prepare('UPDATE events SET run_id=? WHERE id=?').run(second.id, id);
          if (pause.endsWith('-missing'))
            f.store.db.prepare('DELETE FROM events WHERE id=?').run(id);
        }
      }
      if (adjacentMarkers) {
        const chat = f.store.jobs(task.id).find(({ id }) => id === replacementChatId)!;
        expect(chat).toMatchObject({ status: 'completed', finishedAt: expect.any(String) });
        expect(f.store.messageById(task.id, chat.id)?.text).toContain(fakeToken);
        const item = f.store
          .events(task.id)
          .find(({ type, runId }) => type === 'runtime.item' && runId === chat.id)!;
        const journal = JSON.stringify(item.data);
        expect(journal).not.toContain(fakeToken);
        expect(journal).toContain(
          pause.endsWith('-separated') ? '[REDACTED] [REDACTED]' : '[REDACTED][REDACTED]',
        );
      }
      if (pause.includes('-chat-completion-')) {
        const chat = f.store.jobs(task.id).find(({ id }) => id === replacementChatId)!;
        expect(chat).toMatchObject({ status: 'completed', finishedAt: expect.any(String) });
        expect(f.store.messageById(task.id, chat.id)?.text).toBe(f.store.getTask(task.id).reason);
        if (/-(redacted|multiline)-/.test(pause)) {
          const answer = f.store
            .events(task.id)
            .find(({ type, runId }) => type === 'runtime.item' && runId === chat.id)!;
          expect(JSON.stringify(answer.data)).toContain('authorization: [REDACTED]');
          expect(f.store.messageById(task.id, chat.id)?.text).toContain('authorization: pending');
        }
        if (!pause.endsWith('-receipt'))
          f.store.db
            .prepare("DELETE FROM events WHERE run_id=? AND type='job.completed'")
            .run(chat.id);
        if (/-(unicode|marker|markers)-wrong-text$/.test(pause))
          f.store.db
            .prepare(
              "UPDATE events SET data=replace(data,'retrying','waiting') WHERE run_id=? AND type='runtime.item'",
            )
            .run(chat.id);
        if (pause.endsWith('-unfinished')) f.store.saveJob({ ...chat, finishedAt: undefined });
        if (pause.endsWith('-wrong-result'))
          f.store.db
            .prepare("UPDATE events SET run_id=? WHERE run_id=? AND type='runtime.item'")
            .run('other-conversation', chat.id);
      }
      if (pause.includes('-format-codex-altered')) {
        const item = f.store
          .events(task.id)
          .find(({ type, runId }) => type === 'runtime.item' && runId === replacementChatId)!;
        const data = item.data as { text: string };
        f.store.db.prepare('UPDATE events SET data=? WHERE id=?').run(
          JSON.stringify({
            ...data,
            text: JSON.stringify({
              ...JSON.parse(data.text),
              summary: 'Check authorization: [REDACTED]\nbefore retrying',
            }),
          }),
          item.id,
        );
      }
      if (pause.includes('-chat-question-')) {
        if (pause.includes('-requeue-')) {
          f.store.saveTask({ ...f.store.getTask(task.id), dependsOn: [] });
          vi.mocked(f.checkouts.prepareConflict).mockRejectedValueOnce(
            new GitHubRetryError(
              'github_read_unavailable',
              'GitHub read failed (HTTP 503)',
              Date.now() + 30_000,
              false,
              503,
            ),
          );
          await f.worker.tick();
          await f.worker.waitForGroup(group.id);
          const retry = f.store.activeJobs(task.id).find(({ kind }) => kind === 'fix')!;
          expect(retry).toMatchObject({ id: finalFix.id, errorCode: 'github_read_unavailable' });
          expect(
            f.store
              .events(task.id)
              .filter(({ type, runId }) => type === 'job.queued' && runId === retry.id),
          ).toHaveLength(2);
          f.store.saveJob({ ...retry, notBefore: undefined });
        }
        const waiting = f.store.getTask(task.id);
        const request = waiting.inputRequest;
        expect(request).toMatchObject({ runId: replacementChatId });
        const recover = pause.endsWith('-recovered');
        const requestKey = reminder ? taskRequestKey(f.store, waiting) : undefined;
        if (reminder) {
          expect(requestKey).toBeDefined();
          const reply = f.store
            .events(task.id)
            .find(({ runId, type }) => runId === replacementChatId && type === 'runtime.result')!;
          expect(reply.data).toMatchObject({
            checkedHead: reviewedHead,
            question: 'Review authorization\n[REDACTED]',
          });
          expect(waiting.reason).toBe(question);
        }
        if (recover) f.store.saveTask({ ...waiting, inputRequest: undefined });
        const recoveryStore = new Store(join(f.dir, 'state.sqlite'));
        try {
          const before = recoveryStore
            .events(task.id)
            .filter(({ type }) => type === 'task.state').length;
          new Engine(recoveryStore, f.engine.provider).recoverInterruptedJobs();
          const restored = recoveryStore.getTask(task.id);
          expect(restored.inputRequest).toEqual(request);
          if (reminder) expect(taskRequestKey(recoveryStore, restored)).toBe(requestKey);
          const states = recoveryStore.events(task.id).filter(({ type }) => type === 'task.state');
          expect(states).toHaveLength(before + Number(recover));
          expect(states.at(-1)?.data).toMatchObject({
            state: 'needs_input',
            reason: question,
          });
        } finally {
          recoveryStore.close();
        }
      }
      if (pause.includes('-chat-failure-')) {
        const failed = f.store.jobs(task.id).find(({ id }) => id === replacementChatId)!;
        expect(failed).toMatchObject({ status: 'failed', errorCode: 'agent_failed' });
        expect(!!f.store.messageById(task.id, failed.id)).toBe(pause.endsWith('-late'));
      }
      if (pause.includes('-chat-order-')) {
        const after = pause.endsWith('-after');
        if (after) await f.engine.chat(task.id, 'author', 'Explain a second point');
        await nextChat;
        const second = f.store.activeJobs(task.id).find(({ kind }) => kind === 'chat')!;
        const events = f.store.events(task.id);
        const firstCompleted = events.find(
          (event) => event.type === 'job.completed' && event.runId === firstChatId,
        )!;
        const secondQueued = events.find(
          (event) => event.type === 'job.queued' && event.runId === second.id,
        )!;
        if (!after) {
          const needsInput = events.findLast((event) => event.type === 'task.state')!;
          expect(needsInput.data).toMatchObject({ state: 'needs_input' });
          expect(needsInput.id).toBeLessThan(secondQueued.id);
        }
        expect(firstCompleted.id < secondQueued.id).toBe(after);
        await finishChat(second.id);
        if (pause.endsWith('-wrong-receipt'))
          f.store.db
            .prepare('UPDATE events SET run_id=? WHERE id=?')
            .run(second.id, firstCompleted.id);
      }
      if (pauseAfterChat) {
        const previous = f.store.jobs(task.id).find(({ id }) => id === finalFix.id)!;
        const alreadyPaused = f.store.getTask(task.id).state === 'paused';
        const beforePause = alreadyPaused ? 'needs_input' : f.store.getTask(task.id).state;
        if (!alreadyPaused) await f.daddy.pause(group.id);
        await f.daddy.resume(group.id);
        finalFix = f.store.activeJobs(task.id).find(({ kind }) => kind === 'fix')!;
        expect(finalFix.id).not.toBe(previous.id);
        expect(finalFix).toMatchObject({
          firstAttemptId: previous.firstAttemptId,
          generation: previous.generation + 1,
        });
        expect(f.store.getTask(task.id).state).toBe(beforePause);
        if (pause.endsWith('-lineage-detached'))
          f.store.saveJob({ ...finalFix, firstAttemptId: 'unrelated-fix' });
        if (alreadyPaused) {
          let chat = f.store.activeJobs(task.id).find(({ kind }) => kind === 'chat')!;
          const cancelled = f.store.jobs(task.id).find(({ id }) => id === replacementChatId)!;
          expect(cancelled.status).toBe('cancelled');
          expect(chat).toMatchObject({
            firstAttemptId: cancelled.firstAttemptId,
            generation: finalFix.generation,
          });
          const pauseAgain = async () => {
            await f.daddy.pause(group.id);
            await f.daddy.resume(group.id);
            finalFix = f.store.activeJobs(task.id).find(({ kind }) => kind === 'fix')!;
          };
          if (pause.includes('-twice-') && !pause.endsWith('-after')) {
            await pauseAgain();
            chat = f.store.activeJobs(task.id).find(({ kind }) => kind === 'chat')!;
            expect(chat).toMatchObject({
              firstAttemptId: cancelled.firstAttemptId,
              generation: finalFix.generation,
            });
          }
          if (/-receipt-(twice-)?detached$/.test(pause))
            f.store.saveJob({ ...chat, firstAttemptId: 'unrelated-chat' });

          if (pause.includes('-profile-') && !pause.includes('-carry-')) {
            const role = chat.role as 'author' | 'reviewer';
            const profile = { engine: 'claude', model: 'opus', effort: 'high' };
            const switchProfile = () =>
              role === 'author'
                ? f.daddy.configureWorker(group.id, 1, profile, { force: true })
                : f.daddy.settings(group.id, { profiles: { daddy: profile }, forceDaddy: true });
            if (pause.endsWith('-before')) {
              await switchProfile();
            } else {
              f.agentRuntime.run.mockImplementationOnce(async ({ job }) => {
                expect(job.id).toBe(chat.id);
                await switchProfile();
                return result('Explained the published findings after the restart');
              });
              await f.worker.tick();
              await f.worker.waitForGroup(group.id);
              replacementChatId = f.store
                .activeJobs(task.id)
                .find(({ kind }) => kind === 'chat')!.id;
              expect(replacementChatId).not.toBe(chat.id);
              expect(f.store.events(task.id)).toContainEqual(
                expect.objectContaining({
                  type: 'job.queued',
                  runId: replacementChatId,
                  data: expect.objectContaining({ replaces: chat.id }),
                }),
              );
              chat = f.store.activeJobs(task.id).find(({ id }) => id === replacementChatId)!;
            }
          }
          // Ensure completion is checked against the restored attempt's own start.
          const interrupted = f.store
            .events(task.id)
            .findLast(({ type }) => type === 'task.state')!;
          await vi.waitFor(() => expect(new Date().toISOString() > interrupted.at).toBe(true));
          const outcome = pause.endsWith('-completed')
            ? 'completed'
            : pause.endsWith('-failed')
              ? 'failed'
              : pause.endsWith('-late-error')
                ? 'failed-after-reply'
                : 'incomplete';
          if (pause.includes('-neighbor-')) {
            const later = new Date(Date.now() + 30_000).toISOString();
            vi.spyOn(provider, 'getPR').mockRejectedValueOnce(
              new GitHubRetryError(
                'github_read_unavailable',
                'GitHub read failed (HTTP 503)',
                Date.parse(later),
                false,
                503,
              ),
            );
            await f.worker.tick();
            await f.worker.waitForGroup(group.id);
            const deferred = f.store.jobs(task.id).find(({ id }) => id === chat.id)!;
            expect(deferred).toMatchObject({
              status: 'queued',
              errorCode: 'github_read_unavailable',
            });
            const neighborRole = chat.role === 'author' ? 'reviewer' : 'author';
            const finishNeighbor = async () => {
              if (pause.includes('-switch-')) {
                const replacement = await runChat(neighborRole, pause.endsWith('-before'), 'opus');
                if (replacement) {
                  replacementChatId = replacement;
                  await finishChat(replacement);
                }
                return;
              }
              await f.engine.chat(task.id, neighborRole, 'Explain a separate question');
              const neighbor = f.store
                .activeJobs(task.id)
                .find(({ id, kind }) => kind === 'chat' && id !== chat.id)!;
              await finishChat(
                neighbor.id,
                pause.includes('-late-')
                  ? 'completed'
                  : pause.includes('-failed-')
                    ? 'failed'
                    : 'incomplete',
              );
              if (pause.includes('-late-')) lateChat = { restored: chat.id, neighbor: neighbor.id };
            };
            if (pause.includes('-neighbor-fix-')) {
              f.store.saveTask({ ...f.store.getTask(task.id), dependsOn: [] });
              const profile = { engine: 'claude', model: 'opus', effort: 'high' };
              const switchProfile = () =>
                f.daddy.configureWorker(group.id, 1, profile, { force: true });
              if (pause.endsWith('-before')) {
                await switchProfile();
              } else {
                const previous = finalFix;
                f.agentRuntime.run.mockImplementationOnce(async ({ job }) => {
                  expect(job.id).toBe(previous.id);
                  await switchProfile();
                  return result('Replaced fix');
                });
                await f.worker.tick();
                await f.worker.waitForGroup(group.id);
                finalFix = f.store.activeJobs(task.id).find(({ kind }) => kind === 'fix')!;
                expect(finalFix.id).not.toBe(previous.id);
                replacementChatId = finalFix.id;
              }
              f.store.saveTask({ ...f.store.getTask(task.id), dependsOn: [prerequisite.id] });
            } else if (!pause.endsWith('-last')) await finishNeighbor();
            if (pause.endsWith('-pause-first')) {
              await pauseAgain();
              chat = f.store.activeJobs(task.id).find(({ kind }) => kind === 'chat')!;
            }
            if (!lateChat) {
              const retry = f.store.jobs(task.id).find(({ id }) => id === chat.id)!;
              f.store.saveJob({ ...retry, notBefore: undefined });
              await finishChat(chat.id, 'incomplete');
              if (pause.endsWith('-last')) await finishNeighbor();
              if (pause.endsWith('-neighbor-pause-after')) await pauseAgain();
            }
          } else if (round17) {
            resumedOutcomeId = chat.id;
            deferReply = pause.includes('-carry-');
            const tiedDelivery = pause.includes('-delivery-tied-');
            if (tiedDelivery) {
              f.store.saveJob({ ...chat, firstStartedAt: undefined });
              vi.useFakeTimers({ toFake: ['Date'] });
            }
            try {
              await finishChat(
                chat.id,
                pause.includes('-incomplete-') ? 'incomplete' : 'completed',
              );
            } finally {
              if (tiedDelivery) vi.useRealTimers();
            }
            if (deferReply) {
              let deferred = f.store.activeJobs(task.id).find(({ id }) => id === chat.id)!;
              expect(deferred).toMatchObject({
                status: 'queued',
                deferredResult: { checkedHead: reviewedHead },
              });
              if (pause.includes('-carry-profile-')) {
                f.store.saveJob({ ...deferred, notBefore: undefined });
                if (!pause.endsWith('-profile-before'))
                  expect(f.store.claim(({ id }) => id === deferred.id)?.id).toBe(deferred.id);
                const profile = { engine: 'claude', model: 'opus', effort: 'high' };
                if (chat.role === 'author')
                  await f.daddy.configureWorker(group.id, 1, profile, { force: true });
                else
                  await f.daddy.settings(group.id, {
                    profiles: { daddy: profile },
                    forceDaddy: true,
                  });
                deferred = f.store.activeJobs(task.id).find(({ kind }) => kind === 'chat')!;
                expect(deferred.id === chat.id).toBe(pause.endsWith('-profile-before'));
                if (deferred.id !== chat.id) {
                  expect(f.store.events(task.id)).toContainEqual(
                    expect.objectContaining({
                      type: 'job.queued',
                      runId: deferred.id,
                      data: expect.objectContaining({ replaces: chat.id }),
                    }),
                  );
                  replacementChatId = deferred.id;
                }
              } else if (!pause.endsWith('-after') && !/-carry-(format-)?same-/.test(pause)) {
                await pauseAgain();
                deferred = f.store.activeJobs(task.id).find(({ kind }) => kind === 'chat')!;
                expect(deferred.id).not.toBe(chat.id);
                expect(deferred).toMatchObject({
                  firstAttemptId: chat.firstAttemptId,
                  deferredResult: { checkedHead: reviewedHead },
                });
              }
              const unconfirmedLegacy = legacyDelivery && /-(before|after)-queue$/.test(pause);
              const fresh = legacyDelivery && pause.endsWith('-fresh');
              const deliveredHead =
                pause.includes('-tampered') || unconfirmedLegacy ? versions.base : reviewedHead;
              let replyTime: string | undefined;
              if (legacyDelivery) {
                const old = f.store
                  .events(task.id)
                  .findLast(({ runId, type }) => runId === deferred.id && type === 'runtime.item')!;
                replyTime = old.at;
                if (!tiedDelivery)
                  await vi.waitFor(() => expect(new Date().toISOString() > old.at).toBe(true));
                if (pause.endsWith('-before-queue')) {
                  f.store.db
                    .prepare(
                      "DELETE FROM events WHERE task_id=? AND run_id=? AND type='job.queued' AND id>?",
                    )
                    .run(task.id, deferred.id, old.id);
                }
                if (fresh) {
                  f.agentRuntime.run.mockImplementationOnce(async (input) => {
                    input.onEvent(
                      'runtime.result',
                      result('Explained the published findings after the restart', reviewedHead),
                    );
                    return result(
                      'Explained the published findings after the restart',
                      reviewedHead,
                    );
                  });
                }
              }
              f.store.saveJob({
                ...deferred,
                ...(pause.endsWith('-detached') ? { firstAttemptId: 'unrelated' } : {}),
                deferredResult: fresh
                  ? undefined
                  : { ...deferred.deferredResult!, checkedHead: deliveredHead },
                notBefore: undefined,
              });
              let deliveryEngine = f.engine;
              if (legacyDelivery) {
                retryStore = new Store(join(f.dir, 'state.sqlite'));
                deliveryEngine = new Engine(retryStore, () => provider);
                retryWorker = new Worker(
                  deliveryEngine,
                  f.checkouts,
                  f.agentRuntime,
                  f.agentRuntime,
                  healthy,
                );
                expect(retryStore.activeJobs(task.id)).toContainEqual(
                  expect.objectContaining({ id: deferred.id, status: 'queued' }),
                );
              }
              const worker = retryWorker ?? f.worker;
              const deliver = vi.spyOn(deliveryEngine, 'completeJob');
              const calls = f.agentRuntime.run.mock.calls.length;
              if (tiedDelivery) {
                vi.useFakeTimers({ toFake: ['Date'] });
                vi.setSystemTime(new Date(replyTime!));
              }
              try {
                await worker.tick();
                await worker.waitForGroup(group.id);
              } finally {
                if (tiedDelivery) vi.useRealTimers();
              }
              expect(f.agentRuntime.run.mock.calls).toHaveLength(calls + Number(fresh));
              expect(
                deliver.mock.calls.findLast(([job]) => job.id === deferred.id)?.[1].checkedHead,
              ).toBe(deliveredHead);
              deliver.mockRestore();
              chat = f.store.jobs(task.id).find(({ id }) => id === deferred.id)!;
              expect(chat.status).toBe('completed');
              if (unconfirmedLegacy) {
                // Recreate a job row from before claims had a durable event ID.
                f.store.saveJob({ ...chat, chatClaimEventId: undefined });
                if (tiedDelivery) expect(chat.firstStartedAt).toBe(chat.startedAt);
                else expect(chat.firstStartedAt! < chat.startedAt!).toBe(true);
                const accepted = f.store
                  .events(task.id)
                  .findLast(({ runId, type }) => runId === chat.id && type === 'runtime.item')!;
                expect(accepted.id).toBeGreaterThan(0);
                if (tiedDelivery) expect(accepted.at).toBe(chat.startedAt);
                else expect(accepted.at < chat.startedAt!).toBe(true);
              }
              if (unconfirmedLegacy || pause.endsWith('-no-receipt'))
                f.store.db
                  .prepare("DELETE FROM events WHERE run_id=? AND type='chat.deferred_delivered'")
                  .run(chat.id);
              if (pause.endsWith('-format-same-altered'))
                f.store.db
                  .prepare(
                    "UPDATE events SET data=json_set(data,'$.result.summary',?) WHERE run_id=? AND type='chat.deferred_delivered'",
                  )
                  .run('Check authorization: [REDACTED]\nbefore waiting', chat.id);
              if (!legacyDelivery && pause.endsWith('-after')) await pauseAgain();
            }
            if (pause.includes('-quote-')) {
              expect(f.store.jobs(task.id).find(({ id }) => id === chat.id)?.status).toBe(
                'completed',
              );
              expect(f.store.messageById(task.id, chat.id)?.text).toBe(
                'Check authorization: pending" before retrying',
              );
              const raw = f.store
                .events(task.id)
                .find(({ type, runId }) => type === 'runtime.item' && runId === chat.id)!;
              expect(JSON.stringify(raw.data)).toContain('[REDACTED]');
              expect(JSON.stringify(raw.data)).not.toContain('pending');
              if (pause.endsWith('-missing'))
                f.store.db
                  .prepare("DELETE FROM events WHERE run_id=? AND type='runtime.result'")
                  .run(chat.id);
            }
            if (round19 && !deferReply) {
              expect(f.store.jobs(task.id).find(({ id }) => id === chat.id)?.status).toBe(
                'completed',
              );
              const proof = pause.includes('-claude') ? 'runtime.result' : 'runtime.item';
              if (/-incomplete-.*-missing$/.test(pause))
                f.store.db
                  .prepare('DELETE FROM events WHERE run_id=? AND type=?')
                  .run(chat.id, proof);
              if (pause.endsWith('-claude-format-altered'))
                f.store.db
                  .prepare(
                    "UPDATE events SET data=json_set(data,'$.summary',?) WHERE run_id=? AND type='runtime.result'",
                  )
                  .run('Check authorization: [REDACTED] retrying', chat.id);
            }

            if (pause.includes('-claude') && !deferReply) {
              const stored = f.store.jobs(task.id).find(({ id }) => id === chat.id)!;
              const events = f.store.events(task.id).filter(({ runId }) => runId === chat.id);
              if (pause.endsWith('-setup-error')) {
                expect(stored.status).toBe('failed');
                expect(stored.error).toContain('ENOENT');
                expect(events.some(({ type }) => type === 'runtime.text')).toBe(false);
              } else {
                expect(stored).toMatchObject({
                  status: 'completed',
                  finishedAt: expect.any(String),
                });
                expect(events.some(({ type }) => type === 'runtime.text')).toBe(true);
                expect(f.store.messageById(task.id, chat.id)?.text).toBe(
                  pause.includes('-claude-format-')
                    ? 'Check authorization: pending\u00a0before retrying'
                    : 'Explained the published findings after the restart',
                );
                if (pause.endsWith('-claude-no-result'))
                  f.store.db
                    .prepare("DELETE FROM events WHERE run_id=? AND type='runtime.result'")
                    .run(chat.id);
              }
            }
            const earlyCut = /-early(?:-|$)/.test(pause);
            if (earlyCut)
              f.store.db
                .prepare("DELETE FROM events WHERE run_id=? AND type='job.completed'")
                .run(chat.id);
            if (pause.includes('-quote-')) {
              const events = f.store.events(task.id).filter(({ runId }) => runId === chat.id);
              expect(events.some(({ type }) => type === 'job.completed')).toBe(!earlyCut);
              if (!pause.endsWith('-missing'))
                expect(events.find(({ type }) => type === 'runtime.result')?.data).toMatchObject({
                  checkedHead: reviewedHead,
                  summary: 'Check authorization: [REDACTED]" before retrying',
                });
            }
            if (pause.endsWith('-pause')) await pauseAgain();
            if (/-round17-.*-(failure|missing)$/.test(pause)) {
              await f.engine.chat(task.id, 'author', 'Explain a separate question');
              const neighbor = f.store.activeJobs(task.id).find(({ kind }) => kind === 'chat')!;
              await finishChat(neighbor.id, 'failed');
              if (pause.endsWith('-missing'))
                f.store.db
                  .prepare("DELETE FROM events WHERE run_id=? AND type='job.failed'")
                  .run(neighbor.id);
            }
          } else {
            await finishChat(chat.id, pause.endsWith('-receipt-durable') ? 'completed' : outcome);
            if (pause.endsWith('-receipt-durable'))
              f.store.db
                .prepare("DELETE FROM events WHERE run_id=? AND type='job.completed'")
                .run(chat.id);
          }
          if (pause.endsWith('-receipt-twice-after')) await pauseAgain();
        }
      }

      if (pauseAfterChat && pause.includes('-switch-')) {
        const role = pause.includes('-worker-') ? 'author' : 'reviewer';
        const second = await runChat(role, pause.endsWith('-before'), 'opus');
        if (second) {
          replacementChatId = second;
          await finishChat(second);
        }
      }

      if (pause.includes('-chat-again-')) {
        await f.engine.chat(task.id, 'author', 'Explain a second point');
        await finishChat(
          f.store.activeJobs(task.id).find(({ kind }) => kind === 'chat')!.id,
          pause.endsWith('-incomplete') ? 'incomplete' : 'completed',
        );
      }
      if (pause.includes('-chat-switch-')) {
        const second = await runChat('author', pause.endsWith('switch-before'));
        if (second) {
          replacementChatId = second;
          await finishChat(second);
        }
      }

      if (pause.startsWith('session-two-chats')) {
        const first = (await runChat('author', false))!;
        if (pause === 'session-two-chats-finished') {
          await finishChat(first);
        } else {
          const queued = f.store.jobs(task.id).find(({ id }) => id === first)!;
          f.store.saveJob({ ...queued, notBefore: '2999-01-01T00:00:00Z' });
        }
        const second = (await runChat('reviewer', false))!;
        replacementChatId = second;
        await finishChat(second);
        if (pause.startsWith('session-two-chats-queued')) {
          const queued = f.store.jobs(task.id).find(({ id }) => id === first)!;
          expect(queued.generation).toBe(resumed.generation + 2);
          f.store.saveJob({ ...queued, notBefore: undefined });
          await finishChat(first);
        }
      }
      if (
        pause.startsWith('session-profile-twice') ||
        pause.startsWith('session-profile-task-pause')
      ) {
        const previous = f.store.activeJobs(task.id).find(({ kind }) => kind === 'fix')!;
        expect(previous).toMatchObject({ id: resumed.id, generation: resumed.generation + 1 });
        if (pause.startsWith('session-profile-twice')) {
          await f.daddy.pause(group.id);
          await f.daddy.resume(group.id);
        } else {
          await f.engine.action(task.id, 'pause');
          await f.engine.action(task.id, 'resume');
        }
        finalFix = f.store.activeJobs(task.id).find(({ kind }) => kind === 'fix')!;
        expect(finalFix.id).not.toBe(resumed.id);
        expect(finalFix.generation).toBe(previous.generation + 1);
      }
      if (needsDependency) await setDependency([], 'release-replacement-fix');
      else f.store.saveTask({ ...f.store.getTask(task.id), dependsOn: [] });

      let timedRetryId: string | undefined;
      if (pause.startsWith('session-profile-timeout')) {
        f.store.saveTask({ ...f.store.getTask(task.id), authorWorktree: f.dir });
        for (let attempt = 0; attempt < (pause.endsWith('-repeat') ? 2 : 1); attempt++) {
          const previousId = finalFix.id;
          f.agentRuntime.run.mockImplementationOnce(async (input) => {
            expect(input.job.id).toBe(previousId);
            throw new AppError('run_timeout', 'Stopped the running fix');
          });
          await f.worker.tick();
          await f.worker.waitForGroup(group.id);
          const retry = f.store.activeJobs(task.id).find(({ kind }) => kind === 'fix')!;
          expect(retry).toMatchObject({ timeoutRetry: true, status: 'queued' });
          expect(retry.id).not.toBe(previousId);
          expect(f.store.events(task.id)).toContainEqual(
            expect.objectContaining({
              type: 'conflict.timeout_retry',
              runId: retry.id,
              data: expect.objectContaining({ previousRun: previousId }),
            }),
          );
          timedRetryId = retry.id;
          finalFix = retry;
          f.store.saveJob({ ...retry, notBefore: undefined });
        }
        if (pause.startsWith('session-profile-timeout-pause')) {
          await f.daddy.pause(group.id);
          await f.daddy.resume(group.id);
          finalFix = f.store.activeJobs(task.id).find(({ kind }) => kind === 'fix')!;
          expect(finalFix.firstAttemptId).toBe(timedRetryId);
        } else if (pause.startsWith('session-profile-timeout-task-pause')) {
          await f.engine.action(task.id, 'pause');
          await f.engine.action(task.id, 'resume');
          finalFix = f.store.activeJobs(task.id).find(({ kind }) => kind === 'fix')!;
          expect(finalFix.id).not.toBe(timedRetryId);
        }
      }
      if (restoringPending) {
        f.store.saveTask({ ...f.store.getTask(task.id), authorWorktree: f.dir });
        const autoRetry = pause.startsWith('restore-pending-timeout-');
        f.agentRuntime.run.mockImplementationOnce(async () => {
          if (!autoRetry) f.daddy.taskAutoMerge(group.id, task.id, 'off');
          throw new AppError('run_timeout', 'Stopped the running fix on the original base');
        });
        await f.worker.tick();
        await f.worker.waitForGroup(group.id);
        expect(f.store.jobs(task.id).find(({ id }) => id === firstFix.id)?.errorCode).toBe(
          'run_timeout',
        );
        if (autoRetry) {
          const retry = f.store.activeJobs(task.id).find(({ kind }) => kind === 'fix')!;
          expect(retry).toMatchObject({ timeoutRetry: true, status: 'queued' });
          const events = f.store.events(task.id);
          const continuation = events.find(
            ({ type, runId }) => type === 'conflict.timeout_retry' && runId === retry.id,
          )!;
          expect(continuation.data).toMatchObject({ previousRun: firstFix.id });
          const failed = events.find(
            ({ type, runId }) => type === 'job.failed' && runId === firstFix.id,
          )!;
          expect(continuation.id).toBeLessThan(failed.id);
          // Keep the durable state at the earlier cutoff, before Worker journals the failure.
          if (!pause.endsWith('-with-event'))
            f.store.db.prepare('DELETE FROM events WHERE id=?').run(failed.id);
          if (pause.endsWith('-no-link'))
            f.store.db.prepare('DELETE FROM events WHERE id=?').run(continuation.id);
          f.store.saveJob({ ...retry, notBefore: undefined });
        } else {
          f.daddy.taskAutoMerge(group.id, task.id, 'on');
          await f.engine.action(task.id, 'resume');
          // On the old writer this queued fix had no binding to advance automatically.
          f.store.saveTask({ ...f.store.getTask(task.id), conflictFeedback: undefined });
        }
        setRemote({ base: versions.newerUpstream, start: versions.newerUpstream });
        if (autoRetry)
          vi.mocked(f.checkouts.prepareConflict).mockRejectedValueOnce(
            new AppError(
              'workspace_diverged',
              'The worker copy has no pending merge of the expected target commit.',
            ),
          );
        await f.worker.tick();
        await f.worker.waitForGroup(group.id);
        expect(f.store.jobs(task.id).at(-1)?.errorCode).toBe(
          autoRetry ? 'workspace_diverged' : 'stale_revision',
        );
        await f.engine.reconcile(task.id);
        vi.mocked(f.checkouts.prepareConflict).mockRejectedValueOnce(
          new AppError('workspace_diverged', 'The saved merge was prepared on the original base'),
        );
        await f.worker.tick();
        await f.worker.waitForGroup(group.id);
        const failed = f.store.jobs(task.id).at(-1)!;
        expect(failed.errorCode).toBe('workspace_diverged');
        await f.engine.restorePendingConflict(task.id, async () => versions.upstream);
        expect(f.store.getTask(task.id).revision?.base).toBe(versions.upstream);
        finalFix = f.store.activeJobs(task.id).find(({ kind }) => kind === 'fix')!;
        expect(f.store.events(task.id)).toContainEqual(
          expect.objectContaining({
            type: 'conflict.timeout_retry',
            runId: finalFix.id,
            data: expect.objectContaining({ previousRun: failed.id }),
          }),
        );
        timedRetryId = finalFix.id;
        f.store.saveJob({ ...finalFix, notBefore: undefined });
      }

      const evidence = new Map<string, string>();
      f.agentRuntime.run.mockImplementation(async (input) => {
        const session = taskSession(input);
        if (input.job.role === 'reviewer') {
          return {
            ...result('Independently checked the full change', input.task.revision!.head),
            verifiedCommentIds: input.task.feedback?.comments.map(({ id }) => id),
          };
        }
        expect(input.job.kind).toBe('fix');
        const repairing = input.task.ciRepairRevision || input.task.fixingMergeConflict;
        if (unlinkedRepair && repairing) {
          expect(input.task.feedback).toBeUndefined();
          expect(input.prompt).not.toContain('Use it as a regression reference');
          expect(session.instructions).not.toContain('rerun affected previously passing cases');
          return result('CI rerun succeeded without source changes', input.task.revision!.head);
        }
        const feedback = input.task.feedback!;
        if (repairing && feedback.revision.head !== input.task.revision!.head)
          expect(input.prompt).toContain('Use it as a regression reference');
        expect(feedback.status).toBe('published');
        expect(feedback.comments.map(({ id }) => id)).toEqual([other.id, selected.id]);
        expect(input.prompt).toContain(other.id);
        expect(input.prompt).toContain(selected.id);
        expect(session.instructions).toContain(workerPrompt);
        expect(session.instructions.includes(selection)).toBe(pilot);
        expect(session.instructions).not.toContain(reviewerPrompt);
        expect(session.instructions).toContain('rerun affected previously passing cases');
        if (checkpointed && !input.task.fixingMergeConflict) {
          setRemote({
            base: versions.upstream,
            start: versions.upstream,
            mergeable: false,
            mergeConflict: true,
          });
          return { ...result('Preserve the half-finished FIFO fix'), status: 'incomplete' };
        }
        const sameCheck =
          /run the same focused test with the same command, inputs and expected result against that commit and the proposed fix/i;
        const refine = /if both pass, refine the test and run both again before handoff/i;
        expect(sameCheck.test(session.instructions)).toBe(pilot);
        expect(refine.test(session.instructions)).toBe(pilot);
        if (pilot)
          expect(session.instructions).toMatch(
            /if no suitable comparison is available, state why and follow the usual fix workflow/i,
          );

        if (repair === 'ci-unchanged' && input.task.ciRepairRevision)
          return result('CI rerun succeeded without source changes', input.task.revision!.head);

        const beforeHead = feedback.revision.head;
        const afterHead = fixedVersion(input.task);
        const before = versions.run(beforeHead);
        const after = versions.run(afterHead);
        expect(after, after.stderr).toMatchObject({ status: 0, observed: 'A, B, C' });
        let summary;
        if (before.status === 0) {
          expect(before.observed).toBe('A, B, C');
          summary = `${selected.id} — ${versions.command}\nBoth versions passed. No suitable reproduction for this published scenario. Continued with the usual checks.`;
        } else {
          expect(before).toMatchObject({ status: 1, observed: 'A, C, B' });
          expect(before.stderr).toContain('FIFO at the queue consumer');
          summary = [
            `${selected.id} — ${versions.command}`,
            'Input: A, B and C, reopen SQLite after B is requeued. Expected: A, B, C',
            `Before ${beforeHead}: ${before.observed}`,
            `After ${afterHead}: ${after.observed}`,
          ].join('\n');
        }
        evidence.set(afterHead, summary);
        return result(summary, input.task.revision!.head);
      });

      async function runFix(head: string) {
        await f.worker.tick();
        await f.worker.waitForGroup(group.id);
        const savedTask = f.store.getTask(task.id);
        expect(savedTask, savedTask.reason).toMatchObject({
          state: 'awaiting_push',
          pendingAuthorHead: head,
        });
        expect(evidence.get(head)).toBeDefined();
        await f.engine.submitSavedFix(task.id, async (_task, saved) => {
          expect(saved).toBe(head);
          setRemote({ head: saved, mergeable: true, mergeConflict: false });
        });
      }

      let reviewEngine = f.engine;
      let reviewWorker = f.worker;

      async function recoverLegacyFix(head: string) {
        vi.mocked(f.checkouts.commitFix).mockImplementationOnce(async () => {
          vi.spyOn(provider, 'getPR').mockRejectedValueOnce(new Error('Stopped after save'));
          return head;
        });
        await f.worker.tick();
        await f.worker.waitForGroup(group.id);
        const savedTask = f.store.getTask(task.id);
        expect(savedTask, savedTask.reason).toMatchObject({
          state: 'needs_input',
          pendingAuthorHead: head,
        });
        // Reopen the event format from before the writer stored feedback fingerprints.
        const saved = f.store
          .events(task.id)
          .filter((event) => event.type === 'author.fixes_saved');
        expect(saved).toHaveLength(directMerge || checkpointed ? 1 : 2);
        const lastSave = saved.at(-1)!;
        if (pause !== 'task') expect(lastSave.runId).toBe(finalFix.id);
        if (directMerge || checkpointed) expect(lastSave.data).toMatchObject({ conflict: true });
        if (pushed) {
          expect(f.store.events(task.id)).toContainEqual(
            expect.objectContaining({
              type: 'author.confirmed_fix_included',
              data: { saved: fixedHead, head: versions.external, receipt: saved[0].id },
            }),
          );
        }
        expect(f.store.messageById(task.id, lastSave.runId!)?.text).toBe(evidence.get(head));
        f.store.db
          .prepare(
            "UPDATE events SET data=json_remove(data,'$.feedbackHead','$.feedbackFingerprint') WHERE task_id=? AND type='author.fixes_saved'",
          )
          .run(task.id);
        // The legacy merge or CI receipt had no explicit review binding.
        f.store.db
          .prepare(
            "UPDATE events SET data=json_remove(data,'$.reviewId','$.feedbackRevision','$.target') WHERE id=?",
          )
          .run(lastSave.id);
        if (partial) {
          const key = publishContentKey(handle);
          expect(f.store.setting(key)).toEqual(expect.any(String));
          if (repair === 'legacy-partial-count-only') {
            f.store.db.prepare('DELETE FROM settings WHERE key=?').run(key);
            f.store.db
              .prepare('DELETE FROM operations WHERE task_id=? AND id GLOB ?')
              .run(task.id, handle.marker + ':comment:*');
          }
          if (repair === 'legacy-partial-mismatch')
            f.store.setSetting(key, 'different fingerprint');
        }
        if (pause.endsWith('-unproved'))
          f.store.db
            .prepare(
              "UPDATE events SET data=json_remove(data,'$.replaces') WHERE task_id=? AND run_id=? AND type='job.queued'",
            )
            .run(task.id, replacementChatId!);
        if (pause === 'session-profile-detached')
          f.store.saveJob({
            ...f.store.jobs(task.id).find(({ id }) => id === resumed.id)!,
            firstAttemptId: 'unrelated-fix',
          });
        if (pause.endsWith('-no-link'))
          f.store.db
            .prepare(
              "DELETE FROM events WHERE task_id=? AND run_id=? AND type='conflict.timeout_retry'",
            )
            .run(task.id, timedRetryId!);
        if (pause.endsWith('-wrong-run'))
          f.store.db
            .prepare(
              "UPDATE events SET data=json_set(data,'$.previousRun',?) WHERE task_id=? AND run_id=? AND type='conflict.timeout_retry'",
            )
            .run(firstFix.id, task.id, timedRetryId!);
        if (pause.endsWith('-unproved-base'))
          f.store.db
            .prepare("DELETE FROM events WHERE task_id=? AND run_id=? AND type='job.failed'")
            .run(task.id, firstFix.id);
        if (lateChat) {
          const chat = f.store.jobs(task.id).find(({ id }) => id === lateChat!.restored)!;
          f.store.saveJob({ ...chat, notBefore: undefined });
          await finishChat(chat.id, 'completed');
          const completed = f.store
            .events(task.id)
            .find(({ type, runId }) => type === 'job.completed' && runId === chat.id)!;
          expect(completed.id).toBeGreaterThan(lastSave.id);
          expect(
            f.store
              .events(task.id)
              .find(({ type, runId }) => type === 'message.created' && runId === chat.id)!.id,
          ).toBeGreaterThan(lastSave.id);
          expect(
            f.store
              .events(task.id)
              .find(({ type, runId }) => type === 'job.completed' && runId === lateChat!.neighbor)!
              .id,
          ).toBeLessThan(lastSave.id);
          if (pause.endsWith('-exchanged'))
            f.store.db
              .prepare(
                "UPDATE events SET run_id=CASE run_id WHEN ? THEN ? ELSE ? END WHERE task_id=? AND type='job.completed' AND run_id IN (?,?)",
              )
              .run(chat.id, lateChat.neighbor, chat.id, task.id, chat.id, lateChat.neighbor);
        }
        if (
          (!cutRetry && (!legacyDelivery || /-(before|after)-queue$/.test(pause))) ||
          pause.includes('-legacy-stale-') ||
          (pause.includes('-claim-cursor-') && pause.includes('-cut-before-')) ||
          /-cut-(before|after)-(tool-then-attach|attach-then-tool)-/.test(pause) ||
          pause.includes('-cut-before-legacy-')
        )
          f.store.db
            .prepare("DELETE FROM events WHERE type='job.chat_claimed' AND task_id=?")
            .run(task.id);
        if (pause.includes('-legacy-stale-silent-') || pause.endsWith('-unattached')) {
          for (const chat of f.store.jobs(task.id).filter(({ kind }) => kind === 'chat'))
            f.store.saveJob({ ...chat, chatClaimEventId: undefined });
        }
        reopened = new Store(join(f.dir, 'state.sqlite'));
        reviewEngine = new Engine(reopened, () =>
          Object.assign(new DemoProvider(reopened!), {
            targetAdvanced: async (_ref: unknown, from: string, to: string) =>
              restoringPending &&
              (from === versions.base || from === versions.upstream) &&
              to === versions.newerUpstream,
          }),
        );
        restarted = new Worker(reviewEngine, f.checkouts, f.agentRuntime, f.agentRuntime, healthy);
        reviewWorker = restarted;
        await reviewEngine.action(task.id, 'resume');
        await reviewEngine.submitSavedFix(task.id, async (_task, savedHead) => {
          expect(savedHead).toBe(head);
          setRemote({ head: savedHead, mergeable: true, mergeConflict: false });
        });
      }

      if (reprepared) {
        setRemote({ base: versions.newerUpstream, start: versions.newerUpstream });
        await f.worker.tick();
        await f.worker.waitForGroup(group.id);
        const repin = f.store.getTask(task.id);
        if (repin.state === 'needs_input') await f.engine.reconcile(task.id);
        else expect(repin.state).toBe('fixing');
        expect(f.store.getTask(task.id).revision?.base).toBe(versions.newerUpstream);
        expect(f.store.activeJobs(task.id)).toMatchObject([{ kind: 'fix', status: 'queued' }]);
      }
      if (reprepared) finalFix = f.store.activeJobs(task.id).find(({ kind }) => kind === 'fix')!;
      if (checkpointed) {
        await f.daddy.settings(group.id, { autoMerge: true });
        vi.mocked(f.checkouts.prepare).mockImplementationOnce(async (task) => {
          task.authorWorktree = f.dir;
          return f.dir;
        });
        await f.worker.tick();
        await f.worker.waitForGroup(group.id);
        expect(f.store.getTask(task.id)).toMatchObject({
          fixingMergeConflict: true,
          conflictCheckpoint: versions.checkpoint,
        });
        expect(f.store.events(task.id).map(({ type }) => type)).toContain(
          'author.feedback_snapshot',
        );
        expect(f.store.events(task.id).map(({ type }) => type)).toContain(
          'author.conflict_checkpoint',
        );
      }
      if (directMerge || checkpointed) {
        await recoverLegacyFix(firstMerged);
      } else {
        await runFix(fixedHead);
        const directReport = evidence.get(fixedHead)!;
        if (alreadyPassing) {
          expect(directReport).toContain('Both versions passed');
          expect(directReport).not.toContain('Before ');
        } else {
          expect(directReport).toContain(`Before ${reviewedHead}: A, C, B`);
          expect(directReport).toContain(`After ${fixedHead}: A, B, C`);
        }
      }
      if (merge) {
        expect(versions.run(reviewedHead, true)).toMatchObject({ status: 0, observed: 'A, B, C' });
        expect(versions.run(fixedHead, true)).toMatchObject({ status: 0, observed: 'A, B, C' });
        await f.daddy.settings(group.id, { autoMerge: true });
        setRemote({ checks: 'pending' });
        await f.engine.review(task.id);
        expect(f.store.getTask(task.id).state).toBe('awaiting_review_checks');
        if (pushed) {
          setRemote({ head: versions.external });
          await f.engine.reconcile(task.id);
        }
        setRemote({
          base: versions.upstream,
          start: versions.upstream,
          mergeable: false,
          mergeConflict: true,
        });
        await f.engine.review(task.id);
        const merged = pushed ? versions.mergedExternal : versions.merged;
        if (legacy) await recoverLegacyFix(merged);
        else await runFix(merged);
        setRemote({ checks: 'passing' });
        expect(evidence.get(merged)).toContain(`Before ${reviewedHead}: A, C, B`);
        expect(evidence.get(merged)).toContain(`After ${merged}: A, B, C`);
      }
      if (repair && !merge && !directMerge && !checkpointed) {
        if (pushed) {
          setRemote({ checks: 'pending' });
          await f.engine.review(task.id);
          setRemote({ head: versions.external });
          await f.engine.reconcile(task.id);
        }
        setRemote({
          checks: 'failing',
          checkDetails: [{ name: 'Queue checks', status: 'failure' }],
        });
        await f.engine.review(task.id);
        expect(f.store.getTask(task.id).ciRepairRevision?.head).toBe(remote.head);
        if (repair === 'external') {
          setRemote({ head: versions.ciFixed, checks: 'passing' });
          await f.engine.reconcile(task.id);
        } else if (repair === 'ci-unchanged') {
          if (unlinkedRepair)
            f.store.db
              .prepare(
                "UPDATE events SET data=json_set(data,'$.feedbackFingerprint','unlinked') WHERE task_id=? AND type='author.fixes_saved'",
              )
              .run(task.id);
          await f.worker.tick();
          await f.worker.waitForGroup(group.id);
          expect(f.store.getTask(task.id).state).toBe('awaiting_review_checks');
          setRemote({ checks: 'passing' });
        } else {
          const ciHead = pushed ? versions.ciExternal : versions.ciFixed;
          if (legacy) {
            await recoverLegacyFix(ciHead);
          } else {
            await runFix(ciHead);
          }
          setRemote({ checks: 'pending' });
          await reviewEngine.review(task.id);
          expect(reviewEngine.store.getTask(task.id).state).toBe('awaiting_review_checks');
          setRemote({ checks: 'passing' });
          expect(evidence.get(ciHead)).toContain(`Before ${reviewedHead}: A, C, B`);
          expect(evidence.get(ciHead)).toContain(`After ${ciHead}: A, B, C`);
        }
      }
      const head = remote.head;
      await reviewEngine.review(task.id);
      await reviewWorker.tick();
      await reviewWorker.waitForGroup(group.id);
      const input = f.agentRuntime.run.mock.calls.at(-1)![0];
      expect(input.job.role).toBe('reviewer');
      expect(input.task.review?.revision.head).toBe(head);
      expect(taskSession(input).instructions).toContain(reviewerPrompt);
      expect(taskSession(input).instructions).not.toContain(workerPrompt);
      expect(taskSession(input).instructions).not.toContain(pilotPrompt);
      expect(input.prompt).not.toContain(selection);
      expect(input.prompt).not.toContain(preset.name);
      expect(input.prompt).toContain(other.id);
      if (noReport) {
        expect(input.task.feedback?.revision.head).toBe(reviewedHead);
        expect(input.prompt, pause).not.toContain('"correctionReport"');
      } else {
        expect(input.prompt).toContain(`"correctionReport": ${JSON.stringify(evidence.get(head))}`);
      }
      expect(
        buildContext(
          f.store,
          { ...input.task, revision: { ...input.task.revision!, head: remote.base } },
          input.job,
        ),
      ).not.toContain('"correctionReport"');
      if (repair && repair !== 'ci-unchanged') {
        expect(input.prompt).not.toContain(`After ${fixedHead}: A, B, C`);
        const feedback = input.task.feedback!;
        expect(
          buildContext(
            f.store,
            { ...input.task, feedback: { ...feedback, body: 'A different published review' } },
            input.job,
          ),
        ).not.toContain('"correctionReport"');
      }
      if (!pilot || legacy) {
        // A later review at H1 publishes a different finding before the branch returns to the saved commit.
        await reviewEngine.publish(task.id);
        setRemote({ head: reviewedHead });
        await reviewEngine.reconcile(task.id);
        await reviewEngine.review(task.id);
        let newFindingId: string | undefined;
        f.agentRuntime.run.mockImplementationOnce(async ({ job }) => {
          const finding = (await reviewEngine.broker.call(job, 'add_comment', {
            key: 'another-finding',
            body: 'Check the return value when the queue is empty.',
          })) as { id: string };
          newFindingId = finding.id;
          return result('Checked a different finding');
        });
        await reviewWorker.tick();
        await reviewWorker.waitForGroup(group.id);
        expect(newFindingId).toBeDefined();
        expect(newFindingId).not.toBe(selected.id);
        await reviewEngine.publish(task.id);
        expect(reviewEngine.store.activeJobs(task.id)[0]).toMatchObject({
          kind: 'fix',
          status: 'queued',
        });
        setRemote({ head });
        await reviewEngine.reconcile(task.id);
        await reviewEngine.review(task.id);
        await reviewWorker.tick();
        await reviewWorker.waitForGroup(group.id);
        const newInput = f.agentRuntime.run.mock.calls.at(-1)![0];
        expect(newInput.job.role).toBe('reviewer');
        expect(newInput.task.review?.revision.head).toBe(head);
        expect(newInput.task.feedback?.revision.head).toBe(reviewedHead);
        expect(newInput.task.feedback?.comments.map(({ id }) => id)).toEqual([newFindingId]);
        expect(newInput.prompt).not.toContain('"correctionReport"');
      }
    } finally {
      if (vi.isFakeTimers()) vi.useRealTimers();
      await restarted?.stop();
      reopened?.close();
      await retryWorker?.stop();
      retryStore?.close();
      await f.close();
    }
  },
  30000,
);

it.each(['en', 'ru'] as const)(
  'links the observer to the round counting section in %s',
  (locale) => {
    const anchor = instructions(locale).match(
      new RegExp(`\\.\\./contributing/${locale}\\.md#([^)]*)\\)`),
    )?.[1];
    const headings = readFileSync(
      new URL(`../docs/contributing/${locale}.md`, import.meta.url),
      'utf8',
    )
      .split('\n')
      .filter((line) => line.startsWith('## '))
      .map((line) => line.slice(3).toLowerCase().replaceAll(' ', '-'));
    expect(headings).toContain(anchor);
  },
);
