import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { InstructionPresets } from '../src/core/instruction-presets.js';
import type { PullRequest, Task } from '../src/core/types.js';
import { DemoProvider } from '../src/providers/demo.js';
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
      { encoding: 'utf8', input },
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
  const merged = commit('Merge main and keep the fix', good, fixed, upstream);
  const ciFixed = commit('Repair the checks and keep the fix', good, fixed);
  const command = 'node --import <tsx-loader> <repo>/tests/fixtures/check-retry-fifo.ts';
  const script = resolve('tests/fixtures/check-retry-fifo.ts');
  function run(head: string, continuous = false) {
    const cwd = join(directory, head);
    if (!existsSync(cwd)) {
      mkdirSync(cwd);
      writeFileSync(join(cwd, 'store.ts'), git(['show', `${head}:store.ts`]));
      for (const module of ['task-activity.ts', 'instructions.ts', 'types.ts'])
        symlinkSync(resolve('src/core', module), join(cwd, module));
    }
    const result = spawnSync(
      process.execPath,
      ['--import', import.meta.resolve('tsx'), script, ...(continuous ? ['continuous'] : [])],
      { cwd, encoding: 'utf8', timeout: 8000 },
    );
    if (result.error) throw result.error;
    return { status: result.status, observed: result.stdout.trim(), stderr: result.stderr };
  }
  return { base, faulty, fixed, upstream, merged, ciFixed, command, run };
}

it.each([
  { pilot: false, repair: undefined, alreadyPassing: false },
  { pilot: true, repair: 'merge', alreadyPassing: false },
  { pilot: true, repair: 'ci', alreadyPassing: false },
  { pilot: true, repair: 'external', alreadyPassing: false },
  { pilot: true, repair: undefined, alreadyPassing: true },
] as const)(
  'checks the selected finding at worker admission with pilot=$pilot, repair=$repair, alreadyPassing=$alreadyPassing',
  async ({ pilot, repair, alreadyPassing }) => {
    const f = daddyFixture(true);
    try {
      const versions = queueVersions(f.dir);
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
            from === versions.base && to === versions.upstream,
        }),
      );
      vi.spyOn(f.checkouts, 'prepare').mockResolvedValue(f.dir);
      vi.spyOn(f.checkouts, 'prepareConflict').mockResolvedValue(undefined);
      const fixedVersion = (task: Task) => {
        if (task.fixingMergeConflict) return versions.merged;
        if (task.ciRepairRevision) return versions.ciFixed;
        return fixedHead;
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
      const result = (summary: string, checkedHead = reviewedHead) => ({
        status: 'completed' as const,
        summary,
        checkedHead,
      });
      await f.engine.completeJob(review, result('Checked FIFO and error handling'));
      f.store.saveJob({ ...review, status: 'completed' });
      await f.engine.publish(task.id);
      const firstFix = f.store.activeJobs(task.id)[0]!;
      expect(firstFix).toMatchObject({ kind: 'fix', status: 'queued' });
      await f.worker.tick();
      expect(f.agentRuntime.run).not.toHaveBeenCalled();

      await f.engine.action(task.id, 'pause');
      const pilotPrompt = instructions('en')
        .split('\n')
        .find((line) => line.startsWith('> For a selected published behavioral finding'))!
        .slice(2);
      const preset = new InstructionPresets(f.store).save({
        name: 'Published finding reproduction pilot',
        instructions: { daddy: {}, worker: { prompt: pilotPrompt } },
      });
      const selection = `Finding selected for the before/after comparison: ${selected.id}`;
      if (pilot)
        await f.daddy.settings(group.id, {
          instructions: {
            daddy: { prompt: reviewerPrompt },
            worker: { prompt: workerPrompt + '\n' + selection },
            presets: [{ preset, enabled: true, omit: [] }],
          },
        });
      await f.engine.action(task.id, 'resume');
      expect(f.store.activeJobs(task.id)[0]?.id).not.toBe(firstFix.id);
      f.store.saveTask({ ...f.store.getTask(task.id), dependsOn: [] });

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
        const feedback = input.task.feedback!;
        expect(feedback.status).toBe('published');
        expect(feedback.comments.map(({ id }) => id)).toEqual([other.id, selected.id]);
        expect(input.prompt).toContain(other.id);
        expect(input.prompt).toContain(selected.id);
        expect(session.instructions).toContain(workerPrompt);
        expect(session.instructions.includes(selection)).toBe(pilot);
        expect(session.instructions).not.toContain(reviewerPrompt);
        const sameCheck =
          /run the same focused test with the same command, inputs and expected result against that commit and the proposed fix/i;
        const refine = /if both pass, refine the test and run both again before handoff/i;
        expect(sameCheck.test(session.instructions)).toBe(pilot);
        expect(refine.test(session.instructions)).toBe(pilot);
        if (pilot)
          expect(session.instructions).toMatch(
            /if no suitable comparison is available, state why and follow the usual fix workflow/i,
          );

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

      await runFix(fixedHead);
      const directReport = evidence.get(fixedHead)!;
      if (alreadyPassing) {
        expect(directReport).toContain('Both versions passed');
        expect(directReport).not.toContain('Before ');
      } else {
        expect(directReport).toContain(`Before ${reviewedHead}: A, C, B`);
        expect(directReport).toContain(`After ${fixedHead}: A, B, C`);
      }
      if (repair === 'merge') {
        expect(versions.run(reviewedHead, true)).toMatchObject({ status: 0, observed: 'A, B, C' });
        expect(versions.run(fixedHead, true)).toMatchObject({ status: 0, observed: 'A, B, C' });
        await f.daddy.settings(group.id, { autoMerge: true });
        setRemote({ checks: 'pending' });
        await f.engine.review(task.id);
        expect(f.store.getTask(task.id).state).toBe('awaiting_review_checks');
        setRemote({
          base: versions.upstream,
          start: versions.upstream,
          mergeable: false,
          mergeConflict: true,
        });
        await f.engine.review(task.id);
        await runFix(versions.merged);
        setRemote({ checks: 'passing' });
        expect(evidence.get(versions.merged)).toContain(`Before ${reviewedHead}: A, C, B`);
        expect(evidence.get(versions.merged)).toContain(`After ${versions.merged}: A, B, C`);
      }
      if (repair === 'ci' || repair === 'external') {
        setRemote({
          checks: 'failing',
          checkDetails: [{ name: 'Queue checks', status: 'failure' }],
        });
        await f.engine.review(task.id);
        expect(f.store.getTask(task.id).ciRepairRevision?.head).toBe(fixedHead);
        if (repair === 'ci') {
          await runFix(versions.ciFixed);
          setRemote({ checks: 'pending' });
          await f.engine.review(task.id);
          expect(f.store.getTask(task.id).state).toBe('awaiting_review_checks');
          setRemote({ checks: 'passing' });
          expect(evidence.get(versions.ciFixed)).toContain(`Before ${reviewedHead}: A, C, B`);
          expect(evidence.get(versions.ciFixed)).toContain(`After ${versions.ciFixed}: A, B, C`);
        } else {
          setRemote({ head: versions.ciFixed, checks: 'passing' });
          await f.engine.reconcile(task.id);
        }
      }
      const head = remote.head;
      await f.engine.review(task.id);
      await f.worker.tick();
      await f.worker.waitForGroup(group.id);
      const input = f.agentRuntime.run.mock.calls.at(-1)![0];
      expect(input.job.role).toBe('reviewer');
      expect(input.task.review?.revision.head).toBe(head);
      expect(taskSession(input).instructions).toContain(reviewerPrompt);
      expect(taskSession(input).instructions).not.toContain(workerPrompt);
      expect(taskSession(input).instructions).not.toContain(pilotPrompt);
      expect(input.prompt).not.toContain(selection);
      expect(input.prompt).not.toContain(preset.name);
      expect(input.prompt).toContain(other.id);
      if (repair === 'external') {
        expect(input.task.feedback?.revision.head).toBe(reviewedHead);
        expect(input.prompt).not.toContain('"correctionReport"');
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
      if (repair) {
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
      if (!pilot) {
        // A later review at H1 publishes a different finding before the branch returns to H2.
        await f.engine.publish(task.id);
        setRemote({ head: reviewedHead });
        await f.engine.reconcile(task.id);
        await f.engine.review(task.id);
        const nextReview = f.store.claim()!;
        const newFinding = (await f.engine.broker.call(nextReview, 'add_comment', {
          key: 'another-finding',
          body: 'Check the return value when the queue is empty.',
        })) as { id: string };
        expect(newFinding.id).not.toBe(selected.id);
        await f.engine.completeJob(nextReview, result('Checked a different finding'));
        f.store.saveJob({ ...nextReview, status: 'completed' });
        await f.engine.publish(task.id);
        expect(f.store.activeJobs(task.id)[0]).toMatchObject({ kind: 'fix', status: 'queued' });
        setRemote({ head: fixedHead });
        await f.engine.reconcile(task.id);
        await f.engine.review(task.id);
        await f.worker.tick();
        await f.worker.waitForGroup(group.id);
        const newInput = f.agentRuntime.run.mock.calls.at(-1)![0];
        expect(newInput.job.role).toBe('reviewer');
        expect(newInput.task.review?.revision.head).toBe(fixedHead);
        expect(newInput.task.feedback?.revision.head).toBe(reviewedHead);
        expect(newInput.task.feedback?.comments.map(({ id }) => id)).toEqual([newFinding.id]);
        expect(newInput.prompt).not.toContain('"correctionReport"');
      }
    } finally {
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
