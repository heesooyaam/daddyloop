import { it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { git, Workspaces } from '../src/runtime/workspaces.js';
import { fixture } from './helpers.js';
import { prRef } from '../src/core/types.js';
it('keeps source, author and reviewer checkouts separate and preserves unpushed author work', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'daddyloop-workspace-test-'));
  const f = await fixture();
  try {
    const repo = join(dir, 'source'),
      data = join(dir, 'state');
    mkdirSync(repo);
    mkdirSync(data);
    await git(['init'], repo);
    writeFileSync(join(repo, 'session.ts'), 'const generation = 1;\n');
    await git(['add', '.'], repo);
    await git(
      ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@localhost', 'commit', '-m', 'Initial'],
      repo,
    );
    const sha = await git(['rev-parse', 'HEAD'], repo);
    const task = f.store.getTask(f.task.id);
    task.repoPath = repo;
    task.revision = { head: sha, base: sha, start: sha };
    task.pr = { ...task.pr!, ...task.revision };
    const ws = new Workspaces(data);
    const author = await ws.prepare(task, 'author');
    const reviewer = await ws.prepare(task, 'reviewer');
    expect(author).not.toBe(reviewer);
    expect(await git(['rev-parse', 'HEAD'], reviewer)).toBe(sha);
    writeFileSync(join(author, 'session.ts'), 'const generation = 2;\n');
    const saved = await ws.commitFix(task, 'Fix');
    expect(saved).not.toBe(sha);
    writeFileSync(join(author, 'notes.txt'), 'keep this uncommitted work');
    expect(await ws.prepare(task, 'author')).toBe(author);
    expect(readFileSync(join(author, 'notes.txt'), 'utf8')).toContain('keep this');
    expect(readFileSync(join(repo, 'session.ts'), 'utf8')).toContain('= 1');
    expect(readFileSync(join(reviewer, 'session.ts'), 'utf8')).toContain('= 1');
    expect(await git(['status', '--porcelain'], repo)).toBe('');
    await git(
      [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@localhost',
        'commit',
        '--allow-empty',
        '-m',
        'Integrated result',
      ],
      repo,
    );
    const mergeCommit = await git(['rev-parse', 'HEAD'], repo);
    task.pr = { ...task.pr!, state: 'merged', mergeCommit };
    await ws.prepare(task, 'reviewer');
    expect(await git(['rev-parse', 'HEAD'], reviewer)).toBe(sha);
    expect(await git(['cat-file', '-t', mergeCommit], reviewer)).toBe('commit');
  } finally {
    f.store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('continues a confirmed ticket fix without replacing the attached branch or other edits', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'daddyloop-ticket-fix-'));
  const f = await fixture();
  try {
    const repo = join(dir, 'source');
    const data = join(dir, 'state');
    mkdirSync(repo);
    await git(['init', '-b', 'main'], repo);
    await git(
      [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@localhost',
        'commit',
        '--allow-empty',
        '-m',
        'Initial',
      ],
      repo,
    );
    const base = await git(['rev-parse', 'HEAD'], repo);
    const task = f.store.getTask(f.task.id);
    const branch = 'daddyloop/' + task.id;
    task.repoPath = repo;
    task.revision = { head: base, base, start: base };
    task.ticketRepository = { branch, baseHead: base, baseBranch: 'main' };
    const ws = new Workspaces(data);
    const author = await ws.prepareTicket(task, 'author');
    const file = join(author, 'file.txt');
    writeFileSync(file, 'first version');
    const parent = await ws.commitTicket(task, 'Submit ticket');
    task.revision = { ...task.revision, head: parent };
    task.pr = { ...task.pr!, ...task.revision, branch };
    await ws.prepare(task, 'author');
    writeFileSync(file, 'first fix');
    const save = {
      runId: 'first-fix',
      generation: task.generation,
      revision: task.revision,
      pr: task.pr,
      ref: prRef(task),
      summary: 'First fix',
    };
    const head = await ws.commitFix(task, save.summary, undefined, save);
    expect(await ws.recoverFix(task, save)).toBe(head);
    task.revision = { ...task.revision, head };
    task.pr = { ...task.pr, head };
    const next = new Workspaces(data);
    const prepare = () => next.prepare(task, 'author');
    await expect(prepare()).rejects.toMatchObject({ code: 'workspace_dirty' });
    task.pendingAuthorHead = head;
    const savedRef = 'refs/daddyloop/fixes/' + save.runId;
    await git(['update-ref', '-d', savedRef, head], author);
    await expect(prepare()).rejects.toMatchObject({ code: 'workspace_dirty' });
    await git(['update-ref', savedRef, head], author);
    const note = join(author, 'note.txt');
    writeFileSync(note, 'local note');
    await expect(prepare()).rejects.toMatchObject({ code: 'workspace_dirty' });
    expect(readFileSync(note, 'utf8')).toBe('local note');
    rmSync(note);
    writeFileSync(file, 'unrelated edit');
    await expect(prepare()).rejects.toMatchObject({ code: 'workspace_dirty' });
    await git(['add', 'file.txt'], author);
    await expect(prepare()).rejects.toMatchObject({ code: 'workspace_dirty' });
    expect(readFileSync(file, 'utf8')).toBe('unrelated edit');
    writeFileSync(file, 'first fix');
    await git(['add', 'file.txt'], author);
    await git(['update-ref', 'MERGE_HEAD', base], author);
    await expect(prepare()).rejects.toMatchObject({ code: 'workspace_dirty' });
    await git(['update-ref', '-d', 'MERGE_HEAD', base], author);
    await git(['switch', '-c', 'other'], author);
    await expect(prepare()).rejects.toMatchObject({ code: 'workspace_dirty' });
    await git(['switch', branch], author);
    expect(await prepare()).toBe(author);
    expect(await git(['rev-parse', 'HEAD'], author)).toBe(head);
    expect(await git(['rev-parse', 'refs/heads/' + branch], author)).toBe(parent);
    expect(await git(['status', '--porcelain'], author)).toBe('');
    writeFileSync(file, 'second fix');
    const second = await next.commitFix(task, 'Second fix', undefined, {
      ...save,
      runId: 'second-fix',
      revision: task.revision,
      pr: task.pr,
    });
    expect(await git(['rev-parse', second + '^'], author)).toBe(head);
    expect(await git(['status', '--porcelain'], author)).toBe('');
  } finally {
    f.store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
