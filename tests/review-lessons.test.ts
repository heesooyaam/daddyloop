import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { daddyFixture } from './daddy-fixture.js';
import { DemoProvider } from '../src/providers/demo.js';
import { prRef, type Job, type Task } from '../src/core/types.js';
import {
  matchingReviewLessons,
  savePublishedLesson,
  appendReviewLessons,
} from '../src/core/review-lessons.js';
import { buildContext } from '../src/runtime/context.js';
import { taskSession } from '../src/runtime/agent.js';
import { Store } from '../src/core/store.js';
import { git } from '../src/runtime/git.js';

const note =
  'A delayed acknowledgement must retain the original payload across restart. The regression test checks both consumers.';
const meta = { key: 'retry-payload', component: 'src/queue.ts', test: 'tests/queue.test.ts' };
const annotated = (text = note, m = meta) =>
  'Reviewed the delivery behavior.\n\n' +
  text +
  '\n<!-- daddyloop:lesson ' +
  JSON.stringify(m) +
  ' -->';

function lessonKeys(prompt: string) {
  const json = prompt
    .split('Published lessons from other tasks in this repository')[1]
    ?.split('\n')[1];
  return json ? (JSON.parse(json) as { key: string }[]).map(({ key }) => key) : [];
}

function promptFor(store: Store, task: Task, job: Job) {
  return taskSession({
    task,
    job,
    cwd: task.repoPath,
    prompt: buildContext(store, task, job),
    signal: new AbortController().signal,
    onSession: () => {},
    onEvent: () => {},
    onTool: async () => undefined,
  }).prompt;
}

async function lessonFixture() {
  const f = daddyFixture(true),
    group = f.daddy.create({ workspaceId: f.workspace.id });
  const root = mkdtempSync(join(tmpdir(), 'daddy-lesson-git-'));
  mkdirSync(join(root, 'src'));
  mkdirSync(join(root, 'tests'));
  writeFileSync(join(root, meta.component), 'export const queue=1;\n');
  writeFileSync(join(root, meta.test), '// regression case for both consumers\n');
  writeFileSync(join(root, 'package.json'), '{}\n');
  writeFileSync(join(root, 'reviewer.config.ts'), 'export {};\n');
  writeFileSync(join(root, 'LICENSE'), 'Fixture license\n');
  writeFileSync(join(root, 'tests/queue behavior.ts'), '// fixture\n');
  await git(['init', '-q'], root);
  await git(['add', '.'], root);
  await git(
    [
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.test',
      'commit',
      '-qm',
      'Verified checkout',
    ],
    root,
  );
  const head = await git(['rev-parse', 'HEAD'], root);
  const ref = {
    provider: 'fixture',
    host: 'fixture.local',
    repo: 'acme/code',
    number: 169,
    url: 'https://fixture.local/acme/code/pull/169',
  };
  const provider = new DemoProvider(f.store);
  const remote = await provider.getPR(ref);
  remote.head = head;
  f.store.setSetting('demo-pr:' + ref.number, remote);
  const source = await f.engine.create({
    ref,
    repoPath: root,
    groupId: group.id,
    workspaceId: f.workspace.id,
    requirements: 'Correct the queue',
  });
  source.reviewerWorktree = root;
  f.store.saveTask(source);
  const target: Task = {
    ...source,
    id: 'next-task',
    title: 'Resume src/queue.ts after a network retry',
    requirements: 'Inspect src/queue.ts and the payload.',
  };
  f.store.saveTask(target);
  const job: Job = {
    id: 'planning',
    kind: 'plan',
    role: 'author',
    status: 'running',
    generation: target.generation,
    taskId: target.id,
    createdAt: target.createdAt,
    input: 'Plan the correction',
  };
  const lookup = (q = target, s = f.store) => matchingReviewLessons(s, q, job) ?? [];
  const stage = async (body: string, taskId = source.id) => {
    await f.engine.review(taskId);
    const review = f.store.claim((j) => j.taskId === taskId)!;
    await f.engine.broker.call(review, 'set_summary', { body });
    await f.engine.completeJob(review, {
      status: 'completed',
      checkedHead: head,
      summary: 'Verified the committed tests independently.',
    });
    f.store.saveJob({ ...review, status: 'completed' });
    return f.store.getTask(taskId);
  };
  const close = async (keepDatabase = false) => {
    await f.close(keepDatabase);
    rmSync(root, { recursive: true, force: true });
  };
  return { f, source, target, job, root, head, provider, lookup, stage, close };
}

it('reuses only independently reviewed, published lessons on completed revisions, including after restart', async () => {
  const { f, source, target, job, head, provider, lookup, stage, close } = await lessonFixture();
  try {
    const pending = await stage(annotated());
    expect(pending.reviewLessonProof?.revision.head).toBe(head);
    expect(lookup()).toEqual([]);
    const pr = await provider.getPR(prRef(source));
    pr.checks = 'pending';
    f.store.setSetting('demo-pr:' + prRef(source).number, pr);
    await f.engine.publish(source.id);
    expect(f.store.getTask(source.id).state).toBe('awaiting_checks');
    expect(lookup()).toEqual([]);
    pr.checks = 'passing';
    f.store.setSetting('demo-pr:' + prRef(source).number, pr);
    await f.engine.reconcile(source.id);
    const checked = f.store.getTask(source.id);
    expect(checked.state).toBe('complete');
    expect(lookup()).toMatchObject([
      { text: note, component: meta.component, test: meta.test, head, review: source.ref.url },
    ]);
    savePublishedLesson(f.store, checked);
    expect(f.store.events(source.id).filter((e) => e.type === 'review.lesson_saved')).toHaveLength(
      1,
    );
    expect(lookup(source)).toEqual([]);
    expect(lookup({ ...target, workspaceId: 'other-workspace' })).toEqual([]);
    expect(lookup({ ...target, ref: { ...target.ref, repo: 'other/repo' } })).toEqual([]);
    expect(lookup({ ...target, scope: 'another/scope' })).toEqual([]);
    expect(
      lookup({ ...target, title: 'Billing receipts', requirements: 'Calculate sales tax' }),
    ).toEqual([]);
    const previous = f.store.jobs().length;
    const ticket = { ...target, ref: { ...prRef(target), kind: 'ticket' as const, key: 'T-1' } };
    for (const [task, kind, role] of [
      [ticket, 'plan', 'author'],
      [ticket, 'implement', 'author'],
      [target, 'fix', 'author'],
      [target, 'review', 'reviewer'],
    ] as const) {
      expect(buildContext(f.store, task, { ...job, kind, role })).toContain(note);
    }
    expect(buildContext(f.store, { ...ticket, reportOnly: true }, job)).not.toContain(note);
    expect(buildContext(f.store, target, { ...job, kind: 'chat' })).not.toContain(note);
    expect(f.store.jobs()).toHaveLength(previous);
    const reopened = new Store(join(f.dir, 'state.sqlite'));
    try {
      expect(lookup(target, reopened)).toHaveLength(1);
    } finally {
      reopened.close();
    }
    f.store.saveTask({ ...checked, revision: { ...checked.revision!, head: 'b'.repeat(40) } });
    expect(lookup()).toEqual([]);
  } finally {
    await close();
  }
});

// A one-slot worker scans the queue on every tick. Split deliveries across
// independent databases instead of making a single test drain every example.
const deliveryBatches = 3;
function batchDeliveryProfiles<T extends object>(profiles: readonly T[]) {
  return profiles.flatMap((profile) =>
    Array.from({ length: deliveryBatches }, (_, batch) => ({ ...profile, batch })),
  );
}

function deliveryCases<T>(cases: readonly T[], batch: number) {
  return cases.filter((_, i) => i % deliveryBatches === batch);
}

const lessonProfiles = batchDeliveryProfiles([
  { key: 'reviewer-timeout', legacy: true },
  { key: 'signOut', legacy: false },
  { key: 'signOut', legacy: true },
  { key: 'reviewerTimeout', legacy: true },
]);

const deliveryTitle =
  'matches published lesson keys and content ($key, legacy=$legacy, batch=$batch)';
it.each(lessonProfiles)(deliveryTitle, async ({ key, legacy, batch }) => {
  const { f, target, job, source, stage, close, provider, head } = await lessonFixture();
  const text =
    'Автор письма получил замечание и ответил. Ревьюер оставил комментарий. Она оставила комментарий. The reviewer left a comment. Verification code remained valid. Access code expired. при проверке ревьюером выяснилось, что доставка публикации уже работает без отдельной очереди. Ревью касалось только того сбоя. В этом случае есть смысл проверить все переходы. При повторном ревью и исправлении замечаний видно, когда будет виден статус. При повторных ревью в исправлениях виден статус. Между сохранением и отправкой потерялся статус. Через минуту в задаче с тестами и в задачах с тестом виден статус. Сбой повторялся, пока обработчик ждал подтверждения, хотя доставка публикации уже прошла. A retry for expired sessions did not send the payload twice. A schema change now invalidates the cache for the active tenant. Those buffers preserve these records. После исправления мне не пришлось объяснять ему порядок. In the previous pull request a stale session survived logout. Автор исправил замечания ревьюера. В комментарии к коду указал пропуск отзыва токенов. A new commit arrived. В новом коммите воркер изменил код. Пожалуйста, проверь изменения. Изменения проверены. A request timeout interrupted delivery. In the previous merge request a stale session survived logout. A failed docker pull left an image. Код подтверждения оставался действительным.';
  const lesson = { ...meta, key };
  const references = (count: number) =>
    Array.from({ length: count }, (_, i) => 'T-' + (i + 1)).join(' ');
  let stopped = false;
  try {
    await stage(annotated(text, lesson));
    await f.engine.publish(source.id);
    const wording = [
      ['Скрой кнопку, пока корзина пуста, хотя каталог доступен', false],
      ['Скрой кнопку, пока корзина пуста', false],
      ['Корзина пуста, хотя каталог доступен', false],
      ['Do not include totals for refunds', false],
      ['Do not include totals', false],
      ['Include totals for refunds', false],
      ['Can these invoices use those prices?', false],
      ['Ему и мне нравится музыка', false],
      ['доставка публикации', true],
    ] as const;
    const reviewVocabulary = [
      ['Review this pull request', false],
      ['previous pull request', false],
      ['A new commit', false],
      ['в новом коммите', false],
      ['воркер изменил код', false],
      ['пожалуйста проверь изменения', false],
      ['изменения проверены', false],
      ['request timeout', true],
      ['Review this pull', false],
      ['Review this request', false],
      ['Автор исправил замечания ревьюера', false],
      ['Автор проверил замечания ревьюера', false],
      ['Исправил замечания ревьюера', false],
      ['В комментарии к коду', false],
      ['В комментарии', false],
      ['К коду', false],
      ['Автора попросили исправить комментарий к коду', false],
      ['отзыва токенов', true],
      ['доставка публикации', true],
    ] as const;
    const mixedVocabulary = [
      ['проверь изменения', false],
      ['проверь изменения в новом коммите', false],
      ['изменения в коммите', false],
      ['Review this merge', false],
      ['Review this merge request', false],
      ['docker', false],
      ['docker pull', true],
      ['`docker pull`', true],
      ['подтверждения', false],
      ['код подтверждения', true],
      ['request timeout', true],
      ['timeout request', true],
    ] as const;
    const subjectPairs = [
      ['автор', 'получил замечание', false],
      ['ревьюер оставил', 'комментарий', false],
      ['автор', 'ответил', false],
      ['оставила', 'комментарий', false],
      ['The reviewer left', 'a comment', false],
      ['автор', 'письма', true],
      ['получил', 'письма', true],
      ['verification', 'code', true],
      ['access', 'code', true],
      ['expired', 'sessions', true],
    ] as const;
    const subjectCases = subjectPairs.flatMap(([first, second, expected]) => [
      { requirements: first + ' ' + second, expected },
      { requirements: '', body: second + ' ' + first, expected },
      { requirements: first, body: second, expected },
      { requirements: second, body: first, expected },
    ]);
    const coordinates = [
      [':8', true],
      [':8:2', true],
      ['#L8-L12', true],
      [':8-12', true],
      [':8:2-12:4', true],
      [':8-12:4', true],
      ['.bak:8-12', false],
      ['-draft:8-12', false],
    ] as const;
    const boundaries = [meta.test, meta.test + ':8:2', meta.test + '.bak'].flatMap((path, i) =>
      ['**', '*', '_', '~~'].flatMap(
        (mark) =>
          [
            [mark + 'Проверь ' + path + '.' + mark, i !== 2],
            [mark + 'Проверь ' + path + mark + '.', i !== 2],
          ] as const,
      ),
    );
    const quotes = ['«»', '“”'].flatMap(
      ([open, end]) =>
        [
          [open + 'Проверь ' + meta.test + ':8:2.' + end, true],
          [open + 'Проверь ' + meta.test + '.bak.' + end, false],
        ] as const,
    );
    const criteria = [
      ['schema-cache', true],
      [lesson.key, true],
      ['signIn', false],
      ['sign', false],
      ['out', false],
      ['schema', false],
      ['cache', false],
      ['timeout', false],
      ['worker-timeout', false],
    ] as const;
    const cases: CorrectionCase[] = [
      { requirements: references(120), key: lesson.key, expected: true },
      { requirements: 'переключение между тарифами через приложение', expected: false },
      { requirements: 'доставка публикации', expected: true },
      {
        requirements:
          Array.from({ length: 96 }, (_, i) => 'маркер' + i).join(' ') + ' ' + lesson.key,
        expected: true,
      },
      { requirements: '', body: 'npm test -- tests/queue.test.ts', expected: true },
      { requirements: '', body: '`npm test -- tests/queue.test.ts`', expected: true },
      { requirements: '', body: '**Проверь ' + meta.test + '.**', expected: true },
      { requirements: '', body: '**Проверь ' + meta.test + '**.', expected: true },
      { requirements: '', body: '**Проверь ' + meta.test + '.bak.**', expected: false },
      ...[wording[0], wording[3]].map(([body, expected]) => ({
        requirements: '',
        body,
        expected,
      })),
      ...[
        reviewVocabulary[0],
        reviewVocabulary[3],
        reviewVocabulary[6],
        ...mixedVocabulary,
      ].flatMap(([phrase, expected]) => [
        { requirements: phrase, expected },
        { requirements: '', body: phrase, expected },
      ]),
      ...[coordinates[0], coordinates[3], coordinates[4], coordinates[6]].flatMap(
        ([suffix, expected]) => {
          const phrase = 'Проверь ' + meta.test + suffix;
          return [
            { requirements: phrase, expected },
            { requirements: '', body: phrase, expected },
          ];
        },
      ),
      { requirements: lesson.key, expected: true },
      { requirements: '', body: 'Проверь `' + lesson.key + '`', expected: true },
      { requirements: 'Review this pull', body: 'Review this request', expected: false },
      { requirements: 'доставка', body: 'публикации', expected: true },
      { requirements: 'проверь изменения', body: 'в новом коммите', expected: false },
      { requirements: 'в новом коммите', body: 'проверь изменения', expected: false },
      { requirements: 'docker', body: 'pull', expected: true },
      { requirements: 'pull', body: 'docker', expected: true },
      ...subjectCases.filter(
        ({ requirements, body }) =>
          ['verification code', 'автор получил замечание', 'автор письма'].includes(requirements) ||
          (requirements === 'ревьюер оставил' && body === 'комментарий') ||
          (requirements === 'комментарий' && body === 'ревьюер оставил') ||
          body === 'code verification',
      ),
      { requirements: 'verification', expected: false },
      { requirements: '', body: 'code', expected: false },
      ...criteria
        .filter(([criterion]) => ['schema-cache', lesson.key, 'schema'].includes(criterion))
        .flatMap(([key, expected]) => [
          { requirements: '', key, expected },
          { requirements: '', body: 'Inspect ' + key, expected },
        ]),
    ];
    const { queued, queueCorrection } = lessonCorrections({ f, provider, source, head });
    const inputs = deliveryCases(cases, batch);
    const { correction, fix } = await queueCorrection(inputs[0], 0);
    for (const [i, row] of inputs.slice(1).entries()) await queueCorrection(row, i + 1);
    const published = f.store.getTask(correction.id).feedback!;
    expect(published.status).toBe('published');
    const ticket: Task = {
      ...target,
      ref: { ...prRef(target), kind: 'ticket', key: 'T-1' },
      title: 'Новая задача',
      requirements: '',
    };
    const check = (store: Store) => {
      for (const [requirements, expected] of [
        ['без отдельной', false],
        ['ревью уже', false],
        ['только того', false],
        ['проверить все тарифы', false],
        ['есть ли в этом списке скидки', false],
        ['при проверке ревьюером', false],
        ['при первом ревью и исправлении замечаний', false],
        ['при повторном ревью и исправлении замечаний', false],
        ['когда будет готов отчёт', false],
        ['будет готов отчёт', false],
        ['при повторных ревью и исправлениях замечаний', false],
        ['переключение между тарифами', false],
        ['вход через приложение', false],
        ['переключение между тарифами через приложение', false],
        ['в задаче', false],
        ['с тестами', false],
        ['в задаче с тестами', false],
        ['в задачах с тестом', false],
        ['доставка уже', false],
        ['доставка доставка', false],
        ['доставка публикации', true],
        [lesson.key, true],
        ['worker-timeout', false],
      ] as const) {
        for (const [kind, role] of [
          ['plan', 'author'],
          ['implement', 'author'],
          ['fix', 'author'],
          ['review', 'reviewer'],
        ] as const) {
          const task =
            kind === 'plan' || kind === 'implement' ? ticket : { ...ticket, ref: target.ref };
          expect
            .soft(
              promptFor(store, { ...task, requirements }, { ...job, kind, role }).includes(text),
              kind + ' ' + requirements,
            )
            .toBe(expected);
        }
      }
      const recovery = {
        reviewId: 'earlier-review',
        revision: ticket.revision!,
        branch: 'work',
        targetBranch: 'main',
        fingerprint: 'earlier-feedback',
        attempts: [],
        runId: job.id,
      };
      const current = store.getTask(correction.id);
      for (const [prefix, path, boundary, expected] of [
        ['', meta.component, 94, true],
        ['обнови ' + meta.component, 'src/order.ts', 93, true],
        ['доставка публикации', 'src/order.ts', 91, true],
        ['', 'src/order.ts', 95, false],
      ] as const) {
        const feedback = {
          ...published,
          comments: published.comments.map((comment) => ({
            ...comment,
            body: comment.body.replace(lesson.key, 'widgets'),
            marker: comment.marker?.replace(lesson.key, 'widgets'),
            location: { path, line: 1, side: 'RIGHT' as const },
          })),
        };
        for (const count of [boundary, boundary + 1, 120]) {
          const requirements = [prefix, references(count)].join(' ');
          const prompt = promptFor(store, { ...current, requirements, feedback }, fix);
          expect(prompt).toContain('Очередь зависает');
          expect(prompt).toContain('T-' + count);
          expect.soft(prompt.includes(text), `${path} / ${prefix} / ${count}`).toBe(expected);
        }
      }
      const prose = Array.from({ length: 100 }, (_, i) => 'маркер' + i).join(' ');
      for (const [requirements, expected] of [
        ['доставка публикации ' + prose, true],
        [prose + ' доставка публикации', false],
        [prose + '\n' + meta.component, true],
      ] as const) {
        expect
          .soft(promptFor(store, { ...ticket, requirements }, job).includes(text))
          .toBe(expected);
      }
      for (const count of [94, 95, 96]) {
        const words = Array.from({ length: count }, (_, i) => 'маркер' + i).join(' ');
        for (const key of [lesson.key, 'worker-timeout', 'signIn', '']) {
          for (const requirements of [key + ' ' + words, words + ' ' + key]) {
            expect
              .soft(promptFor(store, { ...ticket, requirements }, job).includes(text), requirements)
              .toBe(key === lesson.key);
          }
        }
      }
      const unrelatedFeedback = {
        ...published,
        comments: published.comments.map((comment) => ({
          ...comment,
          marker: comment.marker?.replace(lesson.key, 'widgets'),
          body: comment.body.replace(lesson.key, 'widgets'),
        })),
      };
      const withFinding = (body: string, key = 'widgets') => ({
        ...unrelatedFeedback,
        comments: unrelatedFeedback.comments.map((comment) => ({
          ...comment,
          marker: comment.marker?.replace('widgets', key),
          body:
            body +
            '\n\n' +
            comment.body.slice(comment.body.indexOf('<!--')).replace('widgets', key),
        })),
      });
      const checkPrompt = (task: Task, expected: boolean, variant: string) => {
        expect
          .soft(lessonKeys(promptFor(store, task, fix)), variant)
          .toEqual(expected ? [lesson.key] : []);
      };
      const ranges = coordinates.flatMap(([suffix, expected]) =>
        ['Проверь ', '**Проверь '].map(
          (prefix) =>
            [
              prefix + meta.test + suffix + (prefix.startsWith('*') ? '.**' : ''),
              expected,
            ] as const,
        ),
      );
      for (const [phrase, expected] of [
        ...boundaries,
        ...quotes,
        ...wording,
        ...reviewVocabulary,
        ...mixedVocabulary,
        ...ranges,
      ]) {
        checkPrompt(
          { ...current, requirements: phrase, feedback: unrelatedFeedback },
          expected,
          'requirements: ' + phrase,
        );
        checkPrompt(
          { ...current, requirements: '', feedback: withFinding(phrase) },
          expected,
          'finding text: ' + phrase,
        );
      }
      for (const { requirements, body, expected } of subjectCases) {
        checkPrompt(
          { ...current, requirements, feedback: body ? withFinding(body) : unrelatedFeedback },
          expected,
          [requirements, body].filter(Boolean).join(' / '),
        );
      }
      for (const [key, expected] of criteria) {
        const input = { ...current, requirements: '' };
        checkPrompt(
          { ...input, feedback: withFinding('Виджет не появился', key) },
          expected,
          'finding key: ' + key,
        );
        checkPrompt(
          { ...input, feedback: withFinding('Inspect ' + key) },
          expected,
          'finding text: ' + key,
        );
        checkPrompt(
          {
            ...input,
            feedback: unrelatedFeedback,
            reviewRecovery: { ...recovery, criteria: [key] },
          },
          expected,
          'recovery criterion: ' + key,
        );
      }
      for (const [operand, expected] of [
        [meta.test, true],
        [meta.test + ':8:2', true],
        [meta.test + '.bak', false],
        ['other/' + meta.test, false],
      ] as const) {
        for (const command of [
          'npm test -- ' + operand,
          'npm test -- `' + operand + '`',
          '`npm test -- ' + operand + '`',
        ]) {
          for (const inFinding of [false, true]) {
            const feedback = {
              ...unrelatedFeedback,
              comments: unrelatedFeedback.comments.map((comment) => ({
                ...comment,
                body: inFinding ? command + '\n\n' + comment.body : comment.body,
              })),
            };
            const task = { ...current, requirements: inFinding ? '' : command, feedback };
            const prompt = promptFor(store, task, fix);
            expect(prompt).toContain(command);
            expect.soft(prompt.includes(text), command + ' in finding=' + inFinding).toBe(expected);
          }
        }
      }
      for (const key of [lesson.key, 'worker-timeout']) {
        for (const requirements of ['--key ' + key, '--key `' + key + '`', '`--key ' + key + '`']) {
          expect
            .soft(promptFor(store, { ...ticket, requirements }, job).includes(text), requirements)
            .toBe(key === lesson.key);
        }
      }
      for (const [key, expected] of [
        [lesson.key, true],
        ['timeout', false],
        ['worker-timeout', false],
      ] as const) {
        const fromRecovery = promptFor(
          store,
          {
            ...target,
            title: ticket.title,
            requirements: '',
            reviewRecovery: { ...recovery, criteria: [key] },
          },
          job,
        );
        expect.soft(fromRecovery.includes(text), 'recovery ' + key).toBe(expected);
        const feedback =
          key === lesson.key
            ? current.feedback!
            : {
                ...published,
                comments: published.comments.map((comment) => ({
                  ...comment,
                  body: comment.body.replace(lesson.key, key),
                  marker: comment.marker?.replace(lesson.key, key),
                })),
              };
        const task = { ...current, feedback };
        const fromFeedback = promptFor(store, task, fix);
        expect(fromFeedback).toContain('Очередь зависает');
        expect.soft(fromFeedback.includes(text), 'published ' + key).toBe(expected);
        expect(
          promptFor(store, { ...task, feedback: { ...feedback, status: 'draft' } }, fix),
        ).not.toContain(text);
        const conflict = {
          ...current,
          fixingMergeConflict: true,
          conflictFeedback: { reviewId: current.review!.id, snapshot: feedback },
        };
        expect
          .soft(promptFor(store, conflict, fix).includes(text), 'conflict ' + key)
          .toBe(expected);
      }
    };
    // The full context checks use the first case as their reference, once per profile.
    if (batch === 0) check(f.store);
    // The base writer kept these words but omitted English "code" from the index.
    // Leave the published data intact before reopening SQLite.
    if (legacy)
      f.store.db.prepare('UPDATE review_lessons SET terms=json_patch(terms,?) WHERE task_id=?').run(
        JSON.stringify({
          без: 1,
          отдельной: 1,
          ревью: 1,
          уже: 1,
          только: 1,
          того: 1,
          проверить: 1,
          все: 1,
          есть: 1,
          этом: 1,
          проверке: 1,
          ревьюером: 1,
          повторном: 1,
          повторных: 1,
          исправлении: 1,
          исправлениях: 1,
          когда: 1,
          будет: 1,
          пока: 1,
          хотя: 1,
          for: 1,
          not: 1,
          между: 1,
          через: 1,
          задаче: 1,
          тестами: 1,
          задачах: 1,
          тестом: 1,
          reviewer: 4,
          ...(key === 'signOut' ? { out: 4 } : {}),
          pull: 1,
          new: 1,
          commit: 1,
          новом: 1,
          коммите: 1,
          воркер: 1,
          изменил: 1,
          код: 1,
          пожалуйста: 1,
          проверь: 1,
          изменения: 1,
          проверены: 1,
          request: 1,
          автор: 1,
          исправил: 1,
          комментарии: 1,
          коду: 1,
          these: 1,
          those: 1,
          мне: 1,
          ему: 1,
          'path:src/queue.ts': 12,
          'path:tests/queue.test.ts': 12,
        }),
        source.id,
      );
    if (legacy)
      f.store.db
        .prepare("UPDATE review_lessons SET terms=json_remove(terms,'$.code') WHERE task_id=?")
        .run(source.id);
    const indexedCode = f.store.db.prepare(
      "SELECT weight FROM review_lesson_terms WHERE term='code'",
    );
    expect(indexedCode.get()?.weight).toBe(legacy ? undefined : 1);
    const readIndex = (store: Store) => store.db.prepare('SELECT * FROM review_lesson_terms').all();
    const before = readIndex(f.store);
    const jobs = f.store.jobs().length;
    await close(true);
    stopped = true;
    const reopened = daddyFixture(true, 1, f.dir);
    try {
      if (batch === 0) check(reopened.store);
      expect(readIndex(reopened.store)).toEqual(before);
      expect(reopened.store.jobs()).toHaveLength(jobs);
      expect(f.agentRuntime.run).not.toHaveBeenCalled();
      expect(reopened.agentRuntime.run).not.toHaveBeenCalled();
      await checkDeliveredLessons(reopened, f.dir, head, queued, lesson.key);
      expect(readIndex(reopened.store)).toEqual(before);
      expect(
        reopened.store.events(source.id).filter((e) => e.type === 'review.lesson_saved'),
      ).toHaveLength(1);
    } finally {
      await reopened.close(true);
    }
  } finally {
    if (stopped) rmSync(f.dir, { recursive: true, force: true });
    else await close();
  }
});

interface CorrectionCase {
  requirements: string;
  key?: string;
  body?: string;
  expected: boolean;
  expectedKeys?: string[];
}
type DeliveredLessonCase = Required<Pick<CorrectionCase, 'requirements' | 'body' | 'expected'>> &
  Pick<CorrectionCase, 'expectedKeys'>;

function lessonCorrections({
  f,
  provider,
  source,
  head,
}: Pick<Awaited<ReturnType<typeof lessonFixture>>, 'f' | 'provider' | 'source' | 'head'>) {
  const queued = new Map<string, DeliveredLessonCase>();
  const queueCorrection = async (row: CorrectionCase, i: number) => {
    const { requirements, key, body = 'Очередь зависает', expected } = row;
    const number = 170 + i;
    const ref = { ...prRef(source), number, url: source.ref.url.replace(/169$/, String(number)) };
    const pr = await provider.getPR(ref);
    f.store.setSetting('demo-pr:' + number, { ...pr, head });
    const next = await f.engine.create({
      ref,
      repoPath: source.repoPath,
      groupId: f.daddy.create({ workspaceId: f.workspace.id }).id,
      workspaceId: source.workspaceId,
      requirements,
    });
    f.store.saveTask({ ...next, title: 'Новая задача' });
    await f.engine.review(next.id);
    const review = f.store.claim((j) => j.taskId === next.id)!;
    await f.engine.broker.call(review, 'add_comment', {
      key: key ?? 'widgets',
      body,
      path: 'src/order.ts',
      line: 1,
    });
    await f.engine.completeJob(review, {
      status: 'completed',
      checkedHead: head,
      summary: 'Checked',
    });
    f.store.saveJob({ ...review, status: 'completed' });
    await f.engine.publish(next.id);
    const job = f.store.jobs().find((j) => j.taskId === next.id && j.kind === 'fix')!;
    queued.set(job.id, { body, requirements, expected, expectedKeys: row.expectedKeys });
    return { correction: next, fix: job };
  };
  return { queued, queueCorrection };
}

async function checkDeliveredLessons(
  reopened: ReturnType<typeof daddyFixture>,
  dir: string,
  head: string,
  queued: Map<string, DeliveredLessonCase>,
  key: string,
) {
  vi.spyOn(reopened.checkouts, 'prepare').mockResolvedValue(dir);
  reopened.agentRuntime.run.mockResolvedValue({
    status: 'incomplete',
    checkedHead: head,
    summary: 'Stopped after prompt delivery',
  });
  // One slot, one job per tick. Wait for its own group instead of spending
  // the entire batch's time budget on fixed polling intervals.
  const jobIds = [...queued.keys()];
  for (let i = 0; i < jobIds.length; i++) {
    await reopened.worker.tick();
    const active = reopened.store.jobs().find((job) => job.status === 'running');
    if (active?.groupId) await reopened.worker.waitForGroup(active.groupId);
    expect(reopened.agentRuntime.run).toHaveBeenCalledTimes(i + 1);
  }
  for (const [input] of reopened.agentRuntime.run.mock.calls) {
    const row = queued.get(input.job.id);
    if (!row) throw new Error('Unexpected correction job: ' + input.job.id);
    const prompt = taskSession(input).prompt;
    for (const text of [row.body, row.requirements]) {
      const serialized = JSON.stringify(text).slice(1, -1);
      expect(prompt.includes(text) || prompt.includes(serialized), text).toBe(true);
    }
    expect
      .soft(lessonKeys(prompt), row.body + ' ' + row.requirements)
      .toEqual(row.expectedKeys ?? (row.expected ? [key] : []));
    queued.delete(input.job.id);
  }
  expect(queued.size).toBe(0);
  await vi.waitFor(() => {
    const jobs = reopened.store.jobs();
    for (const id of jobIds) expect(jobs.find((job) => job.id === id)?.status).toBe('completed');
  });
  const jobs = reopened.store.jobs().length;
  await reopened.worker.tick();
  expect(reopened.agentRuntime.run).toHaveBeenCalledTimes(jobIds.length);
  expect(reopened.store.jobs()).toHaveLength(jobs);
}

const indexDeliveryProfiles = batchDeliveryProfiles([{ legacy: false }, { legacy: true }]);

it.each(indexDeliveryProfiles)(
  'preserves HTTP method pairs and excludes review actions (legacy=$legacy, batch=$batch)',
  async ({ legacy, batch }) => {
    const fixture = await lessonFixture();
    const { f, source, target, job, stage, close, head } = fixture;
    const text =
      'Повторный GET-запрос возвращал устаревшие данные. POST-запрос очищал кеш. A GET request exposed stale data. A POST request cleared the cache. A HEAD request returned the headers. The authors get a request for changes. The author added a comment. Ревьюер оставил комментарий. Они оставят комментарий. Ревьюер оставит комментарий. Автор добавил комментарий и получит ответ. С опубликованным отзывом. Автор письма. Доставка публикации.';
    const words = [
      ['Кешировать', 'GET-запрос', true],
      ['Кешировать', 'POST-запрос', true],
      ['GET', 'request', true],
      ['POST', 'request', true],
      ['HEAD', 'request', true],
      ['get', 'request', false],
      ['GET', 'GET', false],
      ['get', 'GET', false],
      ['ревьюер оставил', 'комментарий', false],
      ['ревьюер оставит', 'комментарий', false],
      ['оставят', 'комментарий', false],
      ['автор добавил', 'комментарий', false],
      ['The author added', 'a comment', false],
      ['автор получит', 'ответ', false],
      ['с опубликованным', 'отзывом', false],
      ['автор', 'письма', true],
      ['доставка', 'публикации', true],
    ] as const;
    const cases: CorrectionCase[] = words.flatMap(([first, second, expected]) => [
      { requirements: first + ' ' + second, expected },
      { requirements: '', body: first + ' ' + second, expected },
      { requirements: first, body: second, expected },
      { requirements: second, body: first, expected },
    ]);
    for (const [phrase, expected] of [
      ['GET', false],
      ['request', false],
      ['запрос', false],
      ['Кешировать GET-запрос кеш', true],
    ] as const) {
      cases.push({ requirements: phrase, expected }, { requirements: '', body: phrase, expected });
    }
    let stopped = false;
    try {
      await stage(annotated(text));
      await f.engine.publish(source.id);
      if (legacy) {
        // Snapshot of the terms written by 390dd54d for this published paragraph.
        const legacyTerms = {
          ...Object.fromEntries(
            'added author authors cache changes cleared comment data exposed for get head headers post request returned stale автор возвращал данные добавил доставка запрос кеш комментарий они опубликованным оставил оставит оставят ответ отзывом очищал письма повторный получит публикации ревьюер устаревшие'
              .split(' ')
              .map((term) => [term, 1]),
          ),
          'path:src/queue.ts': 12,
          'path:tests/queue.test.ts': 12,
          retry: 4,
          payload: 4,
          queue: 4,
        };
        f.store.db
          .prepare('UPDATE review_lessons SET terms=? WHERE task_id=?')
          .run(JSON.stringify(legacyTerms), source.id);
      }
      const { queued, queueCorrection } = lessonCorrections(fixture);
      const isConflictCase = (row: CorrectionCase) =>
        (row.body === 'request' && row.requirements === 'GET') ||
        (row.body === 'комментарий' && row.requirements === 'ревьюер оставит');
      expect(cases.filter(isConflictCase)).toHaveLength(2);
      const conflictCases: { taskId: string; fix: Job; expected: boolean }[] = [];
      for (const [i, row] of deliveryCases(cases, batch).entries()) {
        const { correction, fix } = await queueCorrection(row, i);
        if (isConflictCase(row))
          conflictCases.push({ taskId: correction.id, fix, expected: row.expected });
      }
      const index = 'SELECT * FROM review_lesson_terms ORDER BY lesson_id,term';
      const before = f.store.db.prepare(index).all();
      await close(true);
      stopped = true;
      const reopened = daddyFixture(true, 1, f.dir);
      try {
        await checkDeliveredLessons(reopened, f.dir, head, queued, meta.key);
        const jobs = reopened.store.jobs().length;
        if (batch === 0) {
          for (const kind of ['plan', 'implement', 'fix', 'review'] as const) {
            for (const [first, second, expected] of words) {
              const requirements = first + ' ' + second;
              const prompt = promptFor(
                reopened.store,
                { ...target, title: '', requirements },
                { ...job, kind },
              );
              expect.soft(prompt.includes(text), kind + ' ' + requirements).toBe(expected);
            }
          }
        }
        for (const { taskId, fix, expected } of conflictCases) {
          const task = reopened.store.getTask(taskId);
          const conflict = {
            ...task,
            feedback: undefined,
            fixingMergeConflict: true,
            conflictFeedback: { reviewId: task.review!.id, snapshot: task.feedback! },
          };
          expect(lessonKeys(promptFor(reopened.store, conflict, fix))).toEqual(
            expected ? [meta.key] : [],
          );
        }
        expect(reopened.store.db.prepare(index).all()).toEqual(before);
        expect(reopened.store.jobs()).toHaveLength(jobs);
        expect(
          reopened.store.events(source.id).filter((e) => e.type === 'review.lesson_saved'),
        ).toHaveLength(1);
      } finally {
        await reopened.close(true);
      }
    } finally {
      if (stopped) rmSync(f.dir, { recursive: true, force: true });
      else await close();
    }
  },
);

it.each(indexDeliveryProfiles)(
  'matches a technical word pair only in the lesson that binds its terms after restart (legacy=$legacy, batch=$batch)',
  async ({ legacy, batch }) => {
    const fixture = await lessonFixture();
    const { f, source, target, job, provider, stage, close, head } = fixture;
    const key = 't5-cache';
    const reviewKey = 't6-delay';
    const technical =
      'Код ответа сервера терялся. The HTTP response code was lost. Коды запросов сохранялись. RequestCodes are retained. Доставка публикации. Verification code remained valid. A DELETE request failed.';
    const ordinary =
      'Автор проверял изменения. Авторы проверяли изменения. Автор проверяет изменения. Автор проверит изменения. Автор удалил комментарий. Они удаляют комментарий. The author edited a comment. The author edits a comment. The author deleted a comment. Автор получил ответ. Код менялся до ответа автора. The response. Code was edited.';
    let stopped = false;
    try {
      await stage(annotated(technical, { ...meta, key }));
      await f.engine.publish(source.id);
      const ref = { ...prRef(source), number: 350, url: source.ref.url.replace(/169$/, '350') };
      f.store.setSetting('demo-pr:350', { ...(await provider.getPR(ref)), head });
      const other = await f.engine.create({
        ref,
        repoPath: source.repoPath,
        groupId: f.daddy.create({ workspaceId: f.workspace.id }).id,
        workspaceId: source.workspaceId,
        requirements: 'Correct the delay',
      });
      f.store.saveTask({ ...other, reviewerWorktree: source.repoPath });
      await stage(annotated(ordinary, { ...meta, key: reviewKey }), other.id);
      await f.engine.publish(other.id);
      if (legacy) {
        // Terms saved by 390dd54d for the two published lessons. In particular,
        // neither index row contains the English word "code".
        for (const [taskId, words, stem] of [
          [
            source.id,
            'are codes delete failed http lost remained request response retained valid verification was доставка запросов код коды ответа публикации сервера сохранялись терялся',
            'cache',
          ],
          [
            other.id,
            'author comment deleted edited edits response was автор автора авторы изменения код комментарий менялся они ответ ответа получил проверит проверяет проверял проверяли удалил удаляют',
            'delay',
          ],
        ]) {
          const terms = {
            ...Object.fromEntries(words.split(' ').map((word) => [word, 1])),
            [stem]: 4,
            queue: 4,
            ['path:' + meta.component]: 12,
            ['path:' + meta.test]: 12,
          };
          f.store.db
            .prepare('UPDATE review_lessons SET terms=? WHERE task_id=?')
            .run(JSON.stringify(terms), taskId);
        }
      }
      const pairs = [
        ['код', 'ответа', true],
        ['response', 'code', true],
        ['коды', 'запросов', true],
        ['request', 'codes', true],
        ['проверял', 'изменения', false],
        ['проверяли', 'изменения', false],
        ['проверяет', 'изменения', false],
        ['проверит', 'изменения', false],
        ['автор удалил', 'комментарий', false],
        ['удаляют', 'комментарий', false],
        ['The author edited', 'a comment', false],
        ['author edits', 'comment', false],
        ['deleted', 'comment', false],
        ['автор получил', 'ответ', false],
        ['DELETE', 'request', true],
        ['delete', 'request', false],
        ['verification', 'code', true],
        ['доставка', 'публикации', true],
        ['request', 'code', false],
        ['response', 'response', false],
      ] as const;
      const cases: CorrectionCase[] = pairs.flatMap(([first, second, expected]) => [
        { requirements: first + ' ' + second, expected },
        { requirements: '', body: first + ' ' + second, expected },
        { requirements: first, body: second, expected },
        { requirements: second, body: first, expected },
      ]);
      for (const [requirements, expected] of [
        ['responseCode', true],
        ['код ответа сервера', true],
        ['HTTP response code', true],
        [key, true],
        ['код', false],
        ['ответа', false],
        ['code', false],
        ['response', false],
      ] as const) {
        cases.push({ requirements, expected }, { requirements: '', body: requirements, expected });
      }
      cases.push({ requirements: '', key: 'response-code', expected: true });

      const { queued, queueCorrection } = lessonCorrections(fixture);
      const isConflictCase = (row: CorrectionCase) =>
        (row.requirements === 'code' && row.body === 'response') ||
        (row.requirements === 'изменения' && row.body === 'проверял');
      expect(cases.filter(isConflictCase)).toHaveLength(2);
      const conflictCases = [];
      for (const [i, row] of deliveryCases(cases, batch).entries()) {
        const { correction, fix } = await queueCorrection(row, i);
        if (isConflictCase(row))
          conflictCases.push({ taskId: correction.id, fix, expected: row.expected });
      }
      const index = 'SELECT * FROM review_lesson_terms ORDER BY lesson_id,term';
      const before = f.store.db.prepare(index).all();
      await close(true);
      stopped = true;
      const reopened = daddyFixture(true, 1, f.dir);
      try {
        await checkDeliveredLessons(reopened, f.dir, head, queued, key);
        const jobCount = reopened.store.jobs().length;
        const input = { ...target, title: '', feedback: undefined };
        if (batch === 0) {
          for (const [count, expected] of [
            [94, [key]],
            [95, []],
          ] as const) {
            const filler = Array.from({ length: count }, (_, i) => 'filler' + i).join(' ');
            const requirements = filler + ' response code';
            expect
              .soft(lessonKeys(promptFor(reopened.store, { ...input, requirements }, job)))
              .toEqual(expected);
          }
          for (const kind of ['plan', 'implement', 'fix', 'review'] as const) {
            for (const [first, second, expected] of pairs) {
              const requirements = first + ' ' + second;
              expect
                .soft(
                  lessonKeys(
                    promptFor(
                      reopened.store,
                      { ...input, requirements },
                      {
                        ...job,
                        kind,
                        role: kind === 'review' ? 'reviewer' : 'author',
                      },
                    ),
                  ),
                  kind + ' ' + requirements,
                )
                .toEqual(expected ? [key] : []);
            }
          }
        }
        for (const { taskId, fix, expected } of conflictCases) {
          const task = reopened.store.getTask(taskId);
          const conflict = {
            ...task,
            feedback: undefined,
            fixingMergeConflict: true,
            conflictFeedback: { reviewId: task.review!.id, snapshot: task.feedback! },
          };
          expect
            .soft(lessonKeys(promptFor(reopened.store, conflict, fix)))
            .toEqual(expected ? [key] : []);
        }
        if (batch === 0) {
          for (const [criteria, expected] of [
            [['response-code'], [key]],
            [['проверял-изменения'], []],
            [[reviewKey], [reviewKey]],
          ] as const) {
            const recovered: Task = {
              ...input,
              requirements: '',
              reviewRecovery: {
                reviewId: 'earlier-review',
                revision: input.revision!,
                branch: 'work',
                targetBranch: 'main',
                fingerprint: 'earlier-feedback',
                attempts: [],
                runId: job.id,
                criteria: [...criteria],
              },
            };
            expect.soft(lessonKeys(promptFor(reopened.store, recovered, job))).toEqual(expected);
          }
        }
        expect(reopened.store.db.prepare(index).all()).toEqual(before);
        expect(reopened.store.jobs()).toHaveLength(jobCount);
        for (const taskId of [source.id, other.id])
          expect(
            reopened.store.events(taskId).filter((e) => e.type === 'review.lesson_saved'),
          ).toHaveLength(1);
      } finally {
        await reopened.close(true);
      }
    } finally {
      if (stopped) rmSync(f.dir, { recursive: true, force: true });
      else await close();
    }
  },
);

async function publishTechnicalLessons(
  { f, source, provider, stage, head }: Awaited<ReturnType<typeof lessonFixture>>,
  lessons: readonly (readonly [key: string, text: string, legacyWords: string])[],
  legacy: boolean,
) {
  const taskIds: string[] = [];
  for (const [i, [key, text, words]] of lessons.entries()) {
    let task = source;
    if (i) {
      const number = 350 + i;
      const ref = {
        ...prRef(source),
        number,
        url: source.ref.url.replace(/169$/, String(number)),
      };
      f.store.setSetting('demo-pr:' + number, { ...(await provider.getPR(ref)), head });
      task = await f.engine.create({
        ref,
        repoPath: source.repoPath,
        workspaceId: source.workspaceId,
        groupId: f.daddy.create({ workspaceId: f.workspace.id }).id,
        requirements: 'Correct the behavior',
      });
      f.store.saveTask({ ...task, reviewerWorktree: source.repoPath });
    }
    await stage(annotated(text, { ...meta, key }), task.id);
    await f.engine.publish(task.id);
    taskIds.push(task.id);
    if (legacy) {
      // Terms written by ff36d5b4 for the published paragraph.
      const terms = {
        ...Object.fromEntries(words.split(' ').map((word) => [word, 1])),
        [key.split('-')[1]]: 4,
        queue: 4,
        ['path:' + meta.component]: 12,
        ['path:' + meta.test]: 12,
      };
      f.store.db
        .prepare('UPDATE review_lessons SET terms=? WHERE task_id=?')
        .run(JSON.stringify(terms), task.id);
    }
  }
  return taskIds;
}

it.each(indexDeliveryProfiles)(
  'uses visible technical compounds and excludes review requests after restart (legacy=$legacy, batch=$batch)',
  async ({ legacy, batch }) => {
    const fixture = await lessonFixture();
    const { f, target, job, close, head } = fixture;
    const lessons = [
      [
        't5-cache',
        '**Код ответа** сервера терялся. The HTTP **response code** was lost. RequestCodes are retained. The server accepted the request code despite an expired session.',
        'accepted are codes despite expired http lost request response retained server session was код ответа сервера терялся',
      ],
      [
        't8-format',
        'Код **ответа** сервера терялся. The HTTP **response** code was lost. The response. Code was edited.',
        'edited http lost response was код ответа сервера терялся',
      ],
      [
        't6-token',
        'The reviewer requests code changes. The reviewer requested code changes. The reviewer requests **code** for review. A stale token remained valid after logout.',
        'changes for logout remained requested requests reviewer stale token valid',
      ],
      [
        't7-tree',
        'Pull request code review missed a stale tree after checkout. The response. Code was edited.',
        'checkout edited missed pull request response stale tree was',
      ],
      [
        't9-invalid',
        'The server accepted the invalid request code despite an expired session.',
        'accepted despite expired invalid request server session',
      ],
      ['t10-retry', 'Request code disappeared on retry.', 'disappeared request retry'],
    ] as const;
    let stopped = false;
    try {
      const taskIds = await publishTechnicalLessons(fixture, lessons, legacy);
      const responseKeys = f.store.db
        .prepare(
          "SELECT json_extract(data,'$.key') AS key FROM review_lessons WHERE task_id IN (?,?) ORDER BY confirmed_at DESC,id",
        )
        .all(...taskIds.slice(0, 2))
        .map((row) => String(row.key));
      expect(responseKeys).toHaveLength(2);
      const requestKeys = f.store.db
        .prepare(
          "SELECT json_extract(data,'$.key') AS key FROM review_lessons WHERE task_id IN (?,?,?) ORDER BY confirmed_at DESC,id",
        )
        .all(taskIds[0], ...taskIds.slice(4))
        .map((row) => String(row.key));
      expect(requestKeys).toHaveLength(3);
      const pairs = [
        ['код', 'ответа', responseKeys],
        ['response', 'code', responseKeys],
        ['The reviewer requested', 'code changes', []],
        ['The reviewer requests', 'code changes', []],
        ['requests', 'code', []],
        ['Please request', 'code changes', []],
        ['Please, request', 'code changes', []],
        ['Reviewers request', 'code changes', []],
        ['Reviewers, request', 'code changes', []],
        ['Authors, request', 'code edits', []],
        ['Could you request', 'code changes?', []],
        ['Review the code', 'in this pull request', []],
        ['code', 'merge **request**', []],
        ['stale', 'token', ['t6-token']],
        ['request', 'codes', ['t5-cache']],
        ['request', 'code', requestKeys],
      ] as const;
      const cases: CorrectionCase[] = pairs.flatMap(([first, second, keys]) =>
        [
          [first + ' ' + second, 'Виджет не появился'],
          ['', first + ' ' + second],
          [first, second],
          [second, first],
        ].map(([requirements, body]) => ({
          requirements,
          body,
          expected: false,
          expectedKeys: [...keys],
        })),
      );
      for (const [requirements, keys] of [
        ['responseCode', responseKeys],
        ['requestCode', requestKeys],
        ['Request code changes.', []],
        ['Request code review.', []],
        ['Reviewers. Request code disappeared.', requestKeys],
        ['The request code changes.', requestKeys],
        ['код ответа сервера', responseKeys],
        ['t8-format', ['t8-format']],
        ['response', []],
        ['request', []],
        ['code', []],
      ] as const)
        cases.push({ requirements, expected: false, expectedKeys: [...keys] });
      cases.push({
        requirements: '',
        key: 'response-code',
        expected: false,
        expectedKeys: responseKeys,
      });
      cases.push({
        requirements: '',
        key: 'request-code',
        expected: false,
        expectedKeys: requestKeys,
      });
      const { queued, queueCorrection } = lessonCorrections(fixture);
      const isConflictCase = (row: CorrectionCase) =>
        row.requirements === 'code' && ['response', 'requests'].includes(row.body ?? '');
      expect(cases.filter(isConflictCase)).toHaveLength(2);
      const conflictCases = [];
      for (const [i, row] of deliveryCases(cases, batch).entries()) {
        const { correction, fix } = await queueCorrection(row, i);
        if (isConflictCase(row))
          conflictCases.push({ taskId: correction.id, fix, keys: row.expectedKeys });
      }
      const index = 'SELECT * FROM review_lesson_terms ORDER BY lesson_id,term';
      const before = f.store.db.prepare(index).all();
      await close(true);
      stopped = true;
      const reopened = daddyFixture(true, 1, f.dir);
      try {
        await checkDeliveredLessons(reopened, f.dir, head, queued, '');
        for (const { taskId, fix, keys } of conflictCases) {
          const task = reopened.store.getTask(taskId);
          const conflict = {
            ...task,
            feedback: undefined,
            fixingMergeConflict: true,
            conflictFeedback: { reviewId: task.review!.id, snapshot: task.feedback! },
          };
          expect.soft(lessonKeys(promptFor(reopened.store, conflict, fix))).toEqual(keys);
        }
        if (batch === 0) {
          const recovered: Task = {
            ...target,
            title: '',
            requirements: '',
            feedback: undefined,
            reviewRecovery: {
              reviewId: 'earlier-review',
              revision: target.revision!,
              branch: 'work',
              targetBranch: 'main',
              fingerprint: 'earlier-feedback',
              attempts: [],
              runId: job.id,
              criteria: ['response-code'],
            },
          };
          expect.soft(lessonKeys(promptFor(reopened.store, recovered, job))).toEqual(responseKeys);
          recovered.reviewRecovery!.criteria = ['request-code'];
          expect.soft(lessonKeys(promptFor(reopened.store, recovered, job))).toEqual(requestKeys);
        }
        expect(reopened.store.db.prepare(index).all()).toEqual(before);
        for (const taskId of taskIds)
          expect(
            reopened.store.events(taskId).filter((e) => e.type === 'review.lesson_saved'),
          ).toHaveLength(1);
      } finally {
        await reopened.close(true);
      }
    } finally {
      if (stopped) rmSync(f.dir, { recursive: true, force: true });
      else await close();
    }
  },
);

const requestDeliveryProfiles = batchDeliveryProfiles(
  [false, true].flatMap((legacy) =>
    [false, true].flatMap((qualified) =>
      [false, true].map((article) => ({ legacy, qualified, article })),
    ),
  ),
);

it.each(requestDeliveryProfiles)(
  'distinguishes review requests from field identifiers after restart (legacy=$legacy, qualified=$qualified, article=$article, batch=$batch)',
  async ({ legacy, qualified, article, batch }) => {
    const fixture = await lessonFixture();
    const { f, target, job, close, head } = fixture;
    const reviewRequest = qualified
      ? 'Request code review from the author.'
      : 'Request code review.';
    const savedQuestion = article ? 'Can the requestCode expire?' : 'Can requestCode expire?';
    let stopped = false;
    try {
      const taskIds = await publishTechnicalLessons(
        fixture,
        [
          [
            't5-cache',
            'The server accepted the request code despite an expired session.',
            'accepted despite expired request server session',
          ],
          [
            't6-token',
            reviewRequest + ' A stale token remained valid after logout.',
            (qualified ? 'author ' : '') + 'logout remained request stale token valid',
          ],
          [
            't7-clock',
            savedQuestion + ' The timestamp incorrectly allowed replay.',
            'allowed can expire incorrectly replay request timestamp',
          ],
        ],
        legacy,
      );
      const technicalKeys = f.store.db
        .prepare(
          "SELECT json_extract(data,'$.key') AS key FROM review_lessons WHERE task_id IN (?,?) ORDER BY confirmed_at DESC,id",
        )
        .all(taskIds[0], taskIds[2])
        .map((row) => String(row.key));
      expect(technicalKeys).toHaveLength(2);
      const short = 'Request code review.';
      const extended = 'Request code review from the author.';
      const question = 'Should requestCode be optional?';
      const cases: CorrectionCase[] = (
        [
          [short, []],
          [extended, []],
          ['Request a code review from the author.', []],
          ['Request changes to the code.', []],
          ['Request a review of the code.', []],
          ['Request review of code changes.', []],
          ['Request code review before merge.', []],
          ['Request code review, please.', []],
          ['Could you request code changes?', []],
          ['Request code changes are delayed.', technicalKeys],
          ['The code of the request was lost.', technicalKeys],
          ['requestCode', technicalKeys],
          [question, technicalKeys],
          ['Should the requestCode be optional?', technicalKeys],
          ['Should `requestCode` be optional?', technicalKeys],
          ['Should request_code be optional?', technicalKeys],
          ['Should request-code be optional?', technicalKeys],
          [extended + ' ' + question, technicalKeys],
          [question + ' ' + extended, technicalKeys],
          ['stale token', ['t6-token']],
          ['timestamp replay', ['t7-clock']],
          ['request', []],
          ['code', []],
        ] as const
      ).flatMap(([phrase, keys]) =>
        [{ requirements: phrase }, { requirements: '', body: phrase }].map((fields) => ({
          ...fields,
          expected: false,
          expectedKeys: [...keys],
        })),
      );
      cases.push(
        { requirements: 'request', body: 'code', expected: false, expectedKeys: technicalKeys },
        { requirements: 'code', body: 'request', expected: false, expectedKeys: technicalKeys },
        { requirements: '', key: 'request-code', expected: false, expectedKeys: technicalKeys },
        { requirements: '', key: 't6-token', expected: false, expectedKeys: ['t6-token'] },
      );

      const { queued, queueCorrection } = lessonCorrections(fixture);
      const isSplit = (row: CorrectionCase) => Boolean(row.requirements && row.body);
      expect(cases.filter(isSplit)).toHaveLength(2);
      const split = [];
      for (const [i, row] of deliveryCases(cases, batch).entries()) {
        const correction = await queueCorrection(row, i);
        if (isSplit(row)) split.push(correction);
      }
      const index = 'SELECT * FROM review_lesson_terms ORDER BY lesson_id,term';
      const before = f.store.db.prepare(index).all();
      await close(true);
      stopped = true;
      const reopened = daddyFixture(true, 1, f.dir);
      try {
        await checkDeliveredLessons(reopened, f.dir, head, queued, '');
        for (const { correction, fix } of split) {
          const task = reopened.store.getTask(correction.id);
          const conflict = {
            ...task,
            feedback: undefined,
            fixingMergeConflict: true,
            conflictFeedback: { reviewId: task.review!.id, snapshot: task.feedback! },
          };
          expect.soft(lessonKeys(promptFor(reopened.store, conflict, fix))).toEqual(technicalKeys);
        }
        if (batch === 0) {
          const recovered: Task = {
            ...target,
            title: '',
            requirements: '',
            feedback: undefined,
            reviewRecovery: {
              reviewId: 'earlier-review',
              revision: target.revision!,
              branch: 'work',
              targetBranch: 'main',
              fingerprint: 'earlier-feedback',
              attempts: [],
              runId: job.id,
              criteria: ['request-code'],
            },
          };
          expect.soft(lessonKeys(promptFor(reopened.store, recovered, job))).toEqual(technicalKeys);
          for (const kind of ['plan', 'implement', 'fix', 'review'] as const) {
            for (const [requirements, keys] of [
              [extended, []],
              [question, technicalKeys],
            ] as const) {
              expect
                .soft(
                  lessonKeys(
                    promptFor(
                      reopened.store,
                      { ...recovered, reviewRecovery: undefined, requirements },
                      { ...job, kind },
                    ),
                  ),
                )
                .toEqual(keys);
            }
          }
        }
        expect(reopened.store.db.prepare(index).all()).toEqual(before);
        for (const taskId of taskIds)
          expect(
            reopened.store.events(taskId).filter((e) => e.type === 'review.lesson_saved'),
          ).toHaveLength(1);
      } finally {
        await reopened.close(true);
      }
    } finally {
      if (stopped) rmSync(f.dir, { recursive: true, force: true });
      else await close();
    }
  },
);

const clauseProfiles = [false, true].flatMap((legacy) =>
  (['review', 'value'] as const).map((usage) => ({ legacy, usage })),
);

it.each(clauseProfiles)(
  'distinguishes introductory review clauses from value changes after restart (legacy=$legacy, usage=$usage)',
  async ({ legacy, usage }) => {
    const fixture = await lessonFixture();
    const { f, close, head } = fixture;
    const prefix = 'Before merge, request code review.';
    const suffix = 'Request code review before merge.';
    const change = 'Request code changes from ABC to XYZ on retry.';
    const withArticle = 'The request code changes from ABC to XYZ on retry.';
    const token = ' A stale token remained valid after logout.';
    const replay = ' The timestamp incorrectly allowed replay.';
    const baseKey = 't5-cache';
    let stopped = false;
    try {
      const taskIds = await publishTechnicalLessons(
        fixture,
        [
          [
            baseKey,
            'The server accepted the request code despite an expired session.',
            'accepted despite expired request server session',
          ],
          ...(usage === 'review'
            ? ([
                ['t6-token', prefix + token, 'merge request logout remained stale token valid'],
                ['t8-format', suffix + token, 'merge request logout remained stale token valid'],
              ] as const)
            : ([
                [
                  't7-clock',
                  change + replay,
                  'abc allowed changes incorrectly replay request retry timestamp xyz',
                ],
                [
                  't8-format',
                  withArticle + replay,
                  'abc allowed changes incorrectly replay request retry timestamp xyz',
                ],
              ] as const)),
        ],
        legacy,
      );
      const orderedKeys = f.store.db
        .prepare(
          "SELECT json_extract(data,'$.key') AS key FROM review_lessons WHERE task_id IN (?,?,?) ORDER BY confirmed_at DESC,id",
        )
        .all(...taskIds)
        .map((row) => String(row.key));
      expect(orderedKeys).toHaveLength(3);
      const others = orderedKeys.filter((key) => key !== baseKey);
      const matches = usage === 'review' ? [baseKey] : orderedKeys;
      const examples: [string, string[]][] = [
        [prefix, []],
        [suffix, []],
        ['Before merge, request a review of the code.', []],
        ['After checkout, request code review from the author.', []],
        ['Request code changes.', []],
        ['Request code changes from the author.', []],
        ['Could you request code changes?', []],
        ['Should requestCode be optional?', matches],
        ['requestCode', matches],
        usage === 'review'
          ? ['stale token', ['t6-token', 't8-format']]
          : ['timestamp replay', others],
      ];
      if (usage === 'review') {
        // Keep the published technical lesson fixed while varying the query.
        examples.push(
          [change, [baseKey]],
          [withArticle, [baseKey]],
          ['On retry, request code changes from queued to ready.', [baseKey]],
          ['Request code changes are delayed.', [baseKey]],
        );
      }
      const cases: CorrectionCase[] = examples.flatMap(([phrase, expectedKeys]) => [
        { requirements: phrase, expected: false, expectedKeys },
        { requirements: '', body: phrase, expected: false, expectedKeys },
      ]);
      cases.push(
        { requirements: 'request', body: 'code', expected: false, expectedKeys: matches },
        { requirements: 'code', body: 'request', expected: false, expectedKeys: matches },
        { requirements: '', key: 'request-code', expected: false, expectedKeys: matches },
      );
      const { queued, queueCorrection } = lessonCorrections(fixture);
      for (const [i, row] of cases.entries()) await queueCorrection(row, i);
      const index = 'SELECT * FROM review_lesson_terms ORDER BY lesson_id,term';
      const before = f.store.db.prepare(index).all();
      await close(true);
      stopped = true;
      const reopened = daddyFixture(true, 1, f.dir);
      try {
        await checkDeliveredLessons(reopened, f.dir, head, queued, '');
        expect(reopened.store.db.prepare(index).all()).toEqual(before);
        for (const taskId of taskIds)
          expect(
            reopened.store.events(taskId).filter((e) => e.type === 'review.lesson_saved'),
          ).toHaveLength(1);
      } finally {
        await reopened.close(true);
      }
    } finally {
      if (stopped) rmSync(f.dir, { recursive: true, force: true });
      else await close();
    }
  },
);

const purposeProfiles = [false, true].flatMap((legacy) => [
  ...batchDeliveryProfiles([{ legacy, usage: 'query' as const }]),
  ...batchDeliveryProfiles([{ legacy, usage: 'clause' as const }]),
  ...batchDeliveryProfiles([{ legacy, usage: 'transition-roles' as const }]),
  ...(
    [
      'review',
      'values',
      'mixed',
      'activity',
      'numbers',
      'symbols',
      'addresses',
      'protocol',
      'roles',
      'members',
      'stored-transition-roles',
      'stored-mixed-roles',
      'stored-mixed-state-roles',
      'combined-transition-roles',
      'alternate-purpose',
      'alternate-state',
      'alternate-purpose-and-state',
      'archive-pending',
      'archive-Pending',
      'backup-pending',
      'backup-Pending',
      'mixed-timed-state',
      'predicate-boundaries',
      'rejected-requests',
      'noun-heads',
      'wrapped-operators',
    ] as const
  ).map((usage) => ({
    legacy,
    usage,
    batch: undefined,
  })),
]);

it.each(purposeProfiles)(
  'distinguishes review purposes from value transitions after restart (legacy=$legacy, usage=$usage, batch=$batch)',
  async ({ legacy, usage, batch }) => {
    const fixture = await lessonFixture();
    const { f, target, job, close, head } = fixture;
    const base = 't5-cache';
    const token = 't6-token';
    const clock = 't7-clock';
    const format = 't8-format';
    const address = 't9-network';
    const short = 'Request code changes from the author.';
    const purpose = 'Request code changes from the author to address review comments.';
    const question = 'Should requestCode be optional?';
    const transition = (from: string, to: string, article = '') =>
      `On retry, ${article}request code changes from ${from} to ${to}.`;
    const numeric = 'On retry, request code changes from 503 to 200';
    const symbolic = 'On retry, request code changes from ABC-1 to XYZ-2';
    const sequenced = 'Please review and then request code changes.';
    const qualifiedAddress = 'Please address all changes requested by the reviewer.';
    const suggestedAddress = 'Please address the suggested changes.';
    const stale = ' A stale token remained valid after logout.';
    const replay = ' The timestamp incorrectly allowed replay.';
    const technical: [string, string, string] = [
      base,
      'The server accepted the request code despite an expired session.',
      'accepted despite expired request server session',
    ];
    const withPurpose: [string, string, string] = [
      token,
      purpose + ' ' + sequenced + stale,
      'request changes author address comments please stale token remained valid logout',
    ];
    const withValue: [string, string, string] = [
      clock,
      transition('ABC-1', 'XYZ-2') + replay,
      'retry request changes abc xyz timestamp incorrectly allowed replay',
    ];
    const personPurpose = (person: string, action: string, object: string) =>
      `Request code changes from ${person} to ${action} ${object}.`;
    const purposeVariants = [
      ...['Anne', 'Anne-Marie'].flatMap((person) =>
        ['enable', 're-enable'].map((action) => personPurpose(person, action, 'the tests')),
      ),
      personPurpose('QA', 're-enable', 'the tests'),
      personPurpose('dev1', 're-enable', 'the tests'),
      personPurpose('ops2', 're-run', 'checks'),
      personPurpose('ops2', 're-run', 'every check'),
    ];
    const reviewVariants = [
      'Please review and then request a full code review.',
      'Request another code review.',
      'Please review and also request code changes.',
      'Please promptly request code changes.',
      'Please check the patch and immediately request code changes.',
    ];
    const reviewWithModifiers = [
      'Please resolve the outstanding review comments.',
      'Please address the remaining review comments.',
      'Please review all changes.',
    ];
    const reportedChange = 'Request code change from 503 to 200 was ignored.';
    const states = (tail: string) => `Request code changes from pending to ready ${tail}.`;
    const alicePurpose = 'Request code changes from Alice to merge without conflicts.';
    const aliceWithObject = 'Request code changes from Alice to merge the patch without conflicts.';
    const timedTransition = symbolic + ' for ten seconds.';
    const requestPurpose = (action: string, person = 'Alice') =>
      `Request code changes from ${person} to ${action}.`;
    const compilePurpose = requestPurpose('compile cleanly');
    const returningState = (to: string, from = 'pending', article = '') =>
      `On retry, ${article}request code changes from ${from} to ${to} and back.`;
    const archivePurpose = requestPurpose('test and archive the database');
    const backupPurpose = requestPurpose('test and back up the database');
    const stateInterval = (from: string, tail = 'every ten seconds', to = 'ready', article = '') =>
      `On retry, ${article}request code changes from ${from} to ${to} ${tail}.`;
    const blockingCalls = [
      'Blocking calls delayed responses.',
      'Blocking calls delayed comments.',
      'Blocking calls delayed review comments.',
    ];
    const balanceReview = 'The remaining balance appears below the review comments.';
    const rejectedRussian = 'GitHub отклонил запрос автослияния (HTTP 403).';
    const rejectedEnglish = 'The server rejected the request due to an invalid signature.';
    const matrix = {
      'archive-pending': [archivePurpose, stateInterval('pending')],
      'archive-Pending': [archivePurpose, stateInterval('Pending')],
      'backup-pending': [backupPurpose, stateInterval('pending')],
      'backup-Pending': [backupPurpose, stateInterval('Pending')],
    } as const;
    const combinedLessons = (purposeText: string, transitionText: string) =>
      [
        technical,
        [
          token,
          purposeText + stale,
          'request changes alice merge conflicts compile cleanly stale token remained valid logout',
        ],
        [
          clock,
          transitionText + replay,
          'retry request changes abc xyz seconds pending ready back timestamp incorrectly allowed replay',
        ],
      ] satisfies [string, string, string][];
    const reviewActions = [
      ['принял', 'правки'],
      ['отклонил', 'правки'],
      ['запросил', 'изменения'],
      ['одобрил', 'изменения'],
      ['accepted', 'changes'],
      ['rejected', 'changes'],
      ['author', 'dismissed'],
      ['отклонит', 'правки'],
      ['запросит', 'изменения'],
      ['одобрит', 'изменения'],
      ['примет', 'правки'],
      ['запрашивает', 'изменения'],
    ];
    const addressDelegation = (verb: string, person: string) =>
      `Please ${verb} ${person} address the changes requested by the reviewer.`;
    const withAndWithoutPlease = (verb: string, person: string) => {
      const phrase = addressDelegation(verb, person);
      return [phrase, phrase.replace(/^Please ([a-z])/, (_, initial) => initial.toUpperCase())];
    };
    const reviewerCommands = [
      ...['have', 'let', 'help'].flatMap((verb) => withAndWithoutPlease(verb, 'Anne')),
      ...[
        'Anne Smith',
        'Anne van Dyke',
        'Anne M. Smith',
        'Anne and Bob',
        'Alice or Bob',
        'Anne, Bob and Carol',
        'Anne, Bob, or Carol',
        'Alice or Bob and Carol',
        'QA Team',
        '@alice',
      ].flatMap((person) => withAndWithoutPlease('have', person)),
    ];
    const annotatedReview = (qualifier: string, modifier: string, object: string) =>
      `Please address the ${qualifier} ${modifier} review ${object}.`;
    const annePurpose = purposeVariants[3];
    const findings = 'Please address the remaining review findings.';
    const threads = 'Please resolve the outstanding review threads.';
    const sql = (separator: string) =>
      '```sql\nSELECT x FROM a UNION' + separator + 'ALL SELECT x FROM b\n```';
    const idioms = [
      ['Promise.all', 'Promise.all rejected before the second upload finished.', base],
      ['Promise.any', 'Promise.any resolved while other uploads were pending.', base],
      ['jobs.every', 'jobs.every() skipped missing entries.', token],
      ['UNION ALL', 'UNION ALL duplicated rows after the schema migration.', clock],
      ['Promise.race', 'Promise.race returned a timeout.', token],
    ] as const;
    const lessons = {
      query: [technical],
      clause: [technical],
      roles: [
        technical,
        [
          token,
          [...purposeVariants, ...reviewVariants].join(' ') + stale,
          'request changes anne marie enable tests stale token remained valid logout',
        ],
        [
          clock,
          reportedChange + replay,
          'request change ignored timestamp incorrectly allowed replay',
        ],
      ],
      'transition-roles': [technical],
      'stored-transition-roles': [
        technical,
        [
          token,
          alicePurpose + stale,
          'request changes alice merge conflicts stale token remained valid logout',
        ],
        [
          clock,
          timedTransition + replay,
          'retry request changes abc xyz seconds timestamp incorrectly allowed replay',
        ],
      ],
      'combined-transition-roles': combinedLessons(alicePurpose, timedTransition),
      'alternate-purpose': combinedLessons(compilePurpose, timedTransition),
      'alternate-state': combinedLessons(alicePurpose, returningState('review')),
      'alternate-purpose-and-state': combinedLessons(compilePurpose, returningState('review')),
      'stored-mixed-roles': [
        technical,
        [
          clock,
          timedTransition + ' ' + annePurpose + replay,
          'retry request changes abc xyz seconds anne marie enable timestamp incorrectly allowed replay',
        ],
        [
          format,
          annePurpose + ' ' + timedTransition + replay,
          'retry request changes abc xyz seconds anne marie enable timestamp incorrectly allowed replay',
        ],
      ],
      'stored-mixed-state-roles': [
        technical,
        [
          clock,
          returningState('review') + ' ' + annePurpose + replay,
          'retry request changes pending back anne marie enable timestamp incorrectly allowed replay',
        ],
        [
          format,
          annePurpose + ' ' + returningState('review') + replay,
          'retry request changes pending back anne marie enable timestamp incorrectly allowed replay',
        ],
      ],
      'archive-pending': combinedLessons(...matrix['archive-pending']),
      'archive-Pending': combinedLessons(...matrix['archive-Pending']),
      'backup-pending': combinedLessons(...matrix['backup-pending']),
      'backup-Pending': combinedLessons(...matrix['backup-Pending']),
      'mixed-timed-state': [
        technical,
        [
          clock,
          stateInterval('Pending') + ' ' + archivePurpose + replay,
          'request changes pending ready seconds timestamp replay',
        ],
        [
          format,
          archivePurpose + ' ' + stateInterval('Pending') + replay,
          'request changes pending ready seconds timestamp replay',
        ],
      ],
      'predicate-boundaries': [
        [
          base,
          blockingCalls[0] + ' The remaining balance appears below the feedback.',
          'blocking calls delayed responses remaining balance appears feedback',
        ],
        [clock, blockingCalls[1], 'blocking calls delayed comments'],
        [
          format,
          blockingCalls[2] + ' ' + balanceReview,
          'blocking calls delayed review comments remaining balance appears',
        ],
      ],
      'rejected-requests': [
        [base, rejectedRussian, 'github отклонил запрос автослияния'],
        [token, rejectedEnglish + stale, 'server rejected request invalid signature stale token'],
        [
          format,
          'Автор отклонил правки. The author rejected changes.',
          'автор отклонил правки author rejected changes',
        ],
      ],
      'noun-heads': [
        [
          base,
          'The remaining balance decreases when a refund is issued. A blocking queue cannot accept work.',
          'remaining balance decreases refund issued blocking queue accept work',
        ],
        [
          clock,
          'The remaining balance changes when the purchase is refunded. The outstanding balance changes after each payment.',
          'remaining outstanding balance changes purchase refunded payment',
        ],
        [
          token,
          findings +
            ' ' +
            threads +
            ' ' +
            ['comments', 'findings', 'threads']
              .map(
                (object) =>
                  annotatedReview('remaining', 'minor', object) +
                  ' ' +
                  annotatedReview('outstanding', 'minor', object),
              )
              .join(' ') +
            stale,
          'address resolve remaining outstanding minor findings threads comments stale token remained valid logout',
        ],
      ],
      'wrapped-operators': [[clock, idioms[3][1], 'union all duplicated rows schema migration']],
      members: [
        [
          base,
          idioms[0][1] + ' ' + idioms[1][1] + ' Check seen.has() and previous.latest.',
          'promise all any rejected upload resolved pending seen has previous latest',
        ],
        [
          token,
          idioms[2][1] +
            ' ' +
            idioms[4][1] +
            ' jobs.all timed out. cachedPromise.all settled late. Promise.allSettled was missed.' +
            ' Check buttons.some() and task.previousPublishedReview.',
          'jobs every skipped entries promise race timeout all timed out buttons some previous published',
        ],
        [
          clock,
          idioms[3][1] + ' ' + reviewWithModifiers.join(' ') + replay,
          'union all duplicated rows schema migration outstanding remaining timestamp replay',
        ],
      ],
      review: [
        technical,
        withPurpose,
        [format, short + stale, 'request changes author stale token remained valid logout'],
      ],
      values: [
        technical,
        withValue,
        [
          format,
          transition('ABC', 'XYZ') + replay,
          'retry request changes abc xyz timestamp incorrectly allowed replay',
        ],
      ],
      mixed: [technical, withPurpose, withValue],
      symbols: [
        technical,
        withPurpose,
        [
          clock,
          symbolic + ' within seconds.' + replay,
          'retry request changes abc xyz seconds timestamp incorrectly allowed replay',
        ],
      ],
      numbers: [
        technical,
        [
          clock,
          numeric + ' within seconds.' + replay,
          'retry request changes seconds timestamp incorrectly allowed replay',
        ],
        [
          format,
          numeric + '.' + replay,
          'retry request changes timestamp incorrectly allowed replay',
        ],
      ],
      addresses: [
        [
          clock,
          'The address changes when DHCP renews the lease.' + replay,
          'address changes dhcp renews lease timestamp incorrectly allowed replay',
        ],
        [
          token,
          qualifiedAddress +
            ' ' +
            suggestedAddress +
            ' Please have Dana address the changes requested by the reviewer.' +
            ' ' +
            addressDelegation('have', 'Jean-Luc') +
            ' ' +
            withAndWithoutPlease('have', 'Anne M. Smith').join(' ') +
            ' ' +
            withAndWithoutPlease('let', '@alice').join(' ') +
            ' ' +
            addressDelegation('have', 'Alice or Bob') +
            ' ' +
            addressDelegation('have', 'Anne, Bob and Carol') +
            stale,
          'address all changes requested reviewer suggested dana jean luc anne smith stale token remained valid logout',
        ],
        [
          address,
          'IP address changes invalidate the session.',
          'address changes invalidate session',
        ],
      ],
      protocol: [
        [
          token,
          'The client lost the closeCode during the handshake.' + stale,
          'client lost close during handshake stale token remained valid logout',
        ],
        [
          clock,
          'The server returned a 202 Accepted response.' + replay,
          'server returned accepted response timestamp incorrectly allowed replay',
        ],
        [
          format,
          'The author accepted all changes and closed all comments.' + stale,
          'author accepted all changes closed comments stale token remained valid logout',
        ],
      ],
      activity: [
        [
          token,
          'Доставка публикации. Автор принял правки. Автор отклонил правки. Автор запросил изменения. Автор одобрил изменения. Автор отклонит правки. Автор запросит изменения. Автор одобрит изменения. Автор примет правки. Автор запрашивает изменения. The author rejected changes. The author dismissed the review. ' +
            'The author accepted the changes and resolved the review comments. The reviewer closed comments. Please resolve all review comments. The author accepted all changes and closed all comments. Автор принял все правки и ответил на комментарий.' +
            stale,
          'author accepted changes resolved comments reviewer closed please resolve all автор принял все правки ответил комментарий отклонил запросил одобрил изменения отклонит запросит одобрит примет запрашивает rejected dismissed доставка публикации stale token remained valid logout',
        ],
        [
          format,
          purpose + stale,
          'request changes author address comments stale token remained valid logout',
        ],
        [
          address,
          'IP address changes invalidate the session.',
          'address changes invalidate session',
        ],
      ],
    } satisfies Record<string, [string, string, string][]>;
    let stopped = false;
    try {
      const taskIds = await publishTechnicalLessons(fixture, lessons[usage], legacy);
      const ordered = f.store.db
        .prepare(
          "SELECT json_extract(data,'$.key') AS key FROM review_lessons WHERE task_id IN (SELECT value FROM json_each(?)) ORDER BY confirmed_at DESC,id",
        )
        .all(JSON.stringify(taskIds))
        .map((row) => String(row.key));
      expect(ordered).toHaveLength(taskIds.length);
      const keys = (...selected: string[]) => ordered.filter((key) => selected.includes(key));
      const requestKeys = {
        query: [base],
        clause: [base],
        roles: keys(clock, base),
        'transition-roles': [base],
        'stored-transition-roles': keys(clock, base),
        'combined-transition-roles': keys(clock, base),
        'alternate-purpose': keys(clock, base),
        'alternate-state': keys(clock, base),
        'alternate-purpose-and-state': keys(clock, base),
        'stored-mixed-roles': ordered,
        'stored-mixed-state-roles': ordered,
        'archive-pending': keys(clock, base),
        'archive-Pending': keys(clock, base),
        'backup-pending': keys(clock, base),
        'backup-Pending': keys(clock, base),
        'mixed-timed-state': ordered,
        'predicate-boundaries': [],
        'rejected-requests': [],
        'noun-heads': [],
        'wrapped-operators': [],
        members: [],
        review: [base],
        values: ordered,
        numbers: ordered,
        symbols: keys(clock, base),
        addresses: [],
        protocol: [],
        mixed: keys(clock, base),
        activity: [],
      }[usage];
      const examples: [string, string[]][] = [
        ['requestCode', requestKeys],
        [question, requestKeys],
        ['Request code changes.', []],
      ];
      if (usage === 'clause')
        examples.push(
          ...[...purposeVariants, ...reviewVariants].map((phrase): [string, string[]] => [
            phrase,
            [],
          ]),
          [`${purposeVariants[3]} ${question}`, requestKeys],
          [`${question} ${purposeVariants[3]}`, requestKeys],
          ['request', []],
          ['code', []],
        );
      if (usage === 'clause')
        examples.push(
          [reportedChange, [base]],
          ['The ' + reportedChange.replace(/^Request/, 'request'), [base]],
          ['Request code change from 200 to 503 was ignored.', [base]],
          ['Request code change from 503 to 200.', [base]],
          ['Request code changes from 503 to 200.', [base]],
          ['Request code records changes in the queue.', [base]],
          ...['in seconds', 'within seconds', 'and back', 'after a timeout'].map(
            (tail): [string, string[]] => [states(tail), [base]],
          ),
        );
      if (usage === 'roles') examples.push(['stale token', [token]], ['timestamp replay', [clock]]);
      if (usage === 'transition-roles')
        examples.push(
          [aliceWithObject, []],
          [archivePurpose, []],
          [backupPurpose, []],
          ...['Alice', 'Anne-Marie', 'QA', 'dev1'].flatMap((actor): [string, string[]][] =>
            [
              'compile cleanly',
              'compile the patch cleanly',
              'build and back up the artifacts',
              'test and then back up the database',
            ].map((action) => [requestPurpose(action, actor), []]),
          ),
          ...['pending', 'Pending'].flatMap((from): [string, string[]][] =>
            ['every ten seconds', 'within seconds'].map((tail) => [
              stateInterval(from, tail),
              [base],
            ]),
          ),
          [stateInterval('Pending', 'every ten seconds', 'Ready'), [base]],
          [stateInterval('Pending', 'every ten seconds', 'ready', 'the '), [base]],
          [stateInterval('pending', 'and back to pending', 'review'), [base]],
          [stateInterval('pending', 'and then back to pending', 'review'), [base]],
          [stateInterval('Queued', 'and then back to Queued', 'review'), [base]],
          ...[
            'build cleanly',
            'compile cleanly',
            'recompile cleanly',
            'ship cleanly',
            'compile without warnings',
            'compile the patch cleanly',
          ].map((action): [string, string[]] => [requestPurpose(action), []]),
          [requestPurpose('refactor safely', 'Morgan'), []],
          ...['ready', 'review', 'REVIEW', 'build', 'test', 'merge', 'deploy'].flatMap(
            (state): [string, string[]][] => [
              [returningState(state), [base]],
              [returningState(state, 'pending', 'the '), [base]],
            ],
          ),
          [returningState('pending', 'review'), [base]],
          [returningState('verify', 'queued'), [base]],
          [compilePurpose + ' ' + returningState('review'), [base]],
          [returningState('review') + ' ' + compilePurpose, [base]],
          [compilePurpose + ' ' + alicePurpose, []],
          [alicePurpose, []],
          ...[
            'build without warnings',
            'merge within a day',
            'merge by Friday',
            'rerun after lunch',
          ].map((action): [string, string[]] => [
            `Request code changes from Alice to ${action}.`,
            [],
          ]),
          ...[
            'every 10 seconds',
            'every ten seconds',
            'within ten seconds',
            'for ten seconds',
            'twice',
            'immediately',
            'each retry',
          ].map((tail): [string, string[]] => [symbolic + ' ' + tail + '.', [base]]),
          ['On retry, request code changes from XYZ-2 to ABC-1 every twenty seconds.', [base]],
          ['On retry, request code changes from abc-1 to xyz-2 each retry.', [base]],
          [`${alicePurpose} ${timedTransition}`, [base]],
          [`${timedTransition} ${alicePurpose}`, [base]],
        );
      if (
        [
          'combined-transition-roles',
          'alternate-purpose',
          'alternate-state',
          'alternate-purpose-and-state',
        ].includes(usage)
      )
        examples.push(['stale token', [token]], ['timestamp replay', [clock]]);
      if (usage === 'stored-transition-roles')
        examples.push(['stale token', [token]], ['timestamp replay', [clock]]);
      if (usage === 'stored-mixed-roles' || usage === 'stored-mixed-state-roles')
        examples.push(['timestamp replay', keys(clock, format)]);
      if (Object.hasOwn(matrix, usage))
        examples.push(['stale token', [token]], ['timestamp replay', [clock]]);
      if (usage === 'mixed-timed-state') examples.push(['timestamp replay', keys(clock, format)]);
      if (usage === 'predicate-boundaries')
        examples.push(
          ['blocking calls', ordered],
          [blockingCalls[2], keys(format, clock, base)],
          ['remaining balance', keys(base, format)],
          [balanceReview, keys(base, format)],
          ['Please address the blocking review comments.', []],
        );
      if (usage === 'rejected-requests')
        examples.push(
          ['Сервер отклонил запрос', [base]],
          ['запрос автослияния', [base]],
          ['HTTP request rejected', [token]],
          ['stale token', [token]],
          ['отклонил правки', []],
          ['rejected changes', []],
        );
      if (usage === 'noun-heads')
        examples.push(
          ...['comments', 'findings', 'threads'].flatMap((object) =>
            ['remaining', 'outstanding'].flatMap((qualifier) =>
              ['minor', 'inline', 'blocking', 'new'].map((modifier): [string, string[]] => [
                annotatedReview(qualifier, modifier, object),
                [],
              ]),
            ),
          ),
          ['remaining balance', keys(base, clock)],
          ['outstanding balance', [clock]],
          ['balance', []],
          ['blocking queue', [base]],
          [findings, []],
          [threads, []],
          ['Please address the review findings.', []],
          ['Please resolve the review threads.', []],
          ['IP address changes', []],
          ['stale token', [token]],
        );
      if (usage === 'wrapped-operators')
        examples.push(
          [sql(' '), [clock]],
          [sql('\n'), [clock]],
          ['UNION ALL', [clock]],
          ['UNION', []],
          ['UNION\n\nALL', []],
          ['```sql\nUNION\n```\n\n```sql\nALL\n```', []],
        );
      if (usage === 'members')
        examples.push(
          ...idioms.map(([phrase, , key]): [string, string[]] => [phrase, [key]]),
          ...reviewWithModifiers.map((phrase): [string, string[]] => [phrase, []]),
          ['Promise all', []],
          ['cachedPromise.all', [token]],
          ['seen.has', [base]],
          ['previous.latest', [base]],
          ['buttons.some', [token]],
          ['task.previousPublishedReview', [token]],
          ['seen.some', []],
          ['previous latest', []],
          ['xseen.has', []],
          ['buttons.someOther', []],
          ['every', []],
          ['timestamp replay', [clock]],
        );
      if (usage === 'query' || usage === 'review')
        examples.push(
          [short, []],
          [purpose, []],
          ['Request code changes from the author to fix the tests.', []],
          ['Request code changes from reviewers to fix the tests.', []],
          ['Before merge: request code review.', []],
          ['Please review and request code changes.', []],
          [sequenced, []],
          ['Please review, then request code changes.', []],
          ['stale token', usage === 'query' ? [] : [token, format]],
          [purpose + ' ' + question, [base]],
          [question + ' ' + purpose, [base]],
        );
      if (usage === 'query')
        examples.push(
          ['Request code changes from Alice to address review comments.', []],
          ['Please review the patch and request code changes.', []],
          ['Please review the patch, and then request a code change.', []],
          [transition('ABC', 'XYZ-2'), [base]],
          [transition('ABC-1', 'XYZ-2'), [base]],
          [transition('ABC_1', 'XYZ-2'), [base]],
          [transition('“ABC-1”', '“XYZ-2”'), [base]],
          [transition('pendingState', 'readyState'), [base]],
          [transition('XYZ-2', 'ABC-1'), [base]],
          [transition('ABC-1', 'XYZ-2', 'the '), [base]],
          [symbolic + ' within seconds.', [base]],
          ['Request code changes from ABC to XYZ and back.', [base]],
          ['Request code changes from pendingState to readyState without a restart.', [base]],
          ...[
            'again',
            'in seconds',
            'within seconds',
            'without a restart',
            'every minute',
            'and back',
          ].map((tail): [string, string[]] => [numeric + ' ' + tail + '.', [base]]),
          ['On retry, request code changes from ABC-1 to XYZ-2\n\nRetest.', [base]],
          ['On retry, request code changes from ABC-1. To XYZ-2.', []],
          ['The report lists response codes and request code changes.', [base]],
        );
      if (usage === 'values' || usage === 'numbers')
        examples.push(['timestamp replay', keys(clock, format)]);
      if (usage === 'addresses')
        examples.push(
          ['Please address changes requested by the reviewer.', []],
          [qualifiedAddress, []],
          ['Please address the changes.', []],
          [suggestedAddress, []],
          ...reviewerCommands.map((phrase): [string, string[]] => [phrase, []]),
          ['Please promptly address the remaining changes.', []],
          ['Please help address the requested changes.', []],
          ['Please have Alice address the changes requested by the reviewer.', []],
          ...['have', 'let', 'help'].flatMap((verb) =>
            ['Anne', 'Anne-Marie', 'Anne Smith', 'Anne O’Neill'].map(
              (person): [string, string[]] => [addressDelegation(verb, person), []],
            ),
          ),
          ['Please have the address changes inspected.', keys(address, clock)],
          ['IP address changes', keys(address, clock)],
          ['server address changes', keys(address, clock)],
          ['stale token', [token]],
          ['timestamp replay', [clock]],
        );
      if (usage === 'protocol')
        examples.push(
          ['closeCode', [token]],
          ['close_code', [token]],
          ['202 Accepted response', [clock]],
          ['The author accepted all changes.', []],
          ['The author closed all comments.', []],
        );
      if (usage === 'mixed')
        examples.push(
          ['stale token', [token]],
          ['timestamp replay', [clock]],
          ['Before merge, request code review.', []],
        );
      if (usage === 'activity')
        examples.push(
          ...reviewActions.map((words): [string, string[]] => [words.join(' '), []]),
          ['The author dismissed the review.', []],
          ['доставка публикации', [token]],
          ['accepted changes', []],
          ['resolved comments', []],
          ['closed comments', []],
          ['Please resolve all review comments.', []],
          ['The author accepted all changes.', []],
          ['The author closed all comments.', []],
          ['Автор принял все правки.', []],
          ['address review comments', []],
          ['Please ' + purpose.toLowerCase(), []],
          ['We address changes.', []],
          ['IP address changes', [address]],
          ['Address review comments. IP address changes.', [address]],
          ['IP address changes. Address review comments.', [address]],
          ['stale token', [token, format]],
        );
      const cases: CorrectionCase[] = examples.flatMap(([phrase, expectedKeys]) => [
        { requirements: phrase, expected: false, expectedKeys },
        { requirements: '', body: phrase, expected: false, expectedKeys },
      ]);
      if (usage === 'activity') {
        for (const [first, second] of [...reviewActions, ['resolved', 'comments']]) {
          cases.push({ requirements: first, body: second, expected: false, expectedKeys: [] });
          cases.push({ requirements: second, body: first, expected: false, expectedKeys: [] });
        }
      } else {
        cases.push({
          requirements: 'request',
          body: 'code',
          expected: false,
          expectedKeys: requestKeys,
        });
        cases.push({
          requirements: 'code',
          body: 'request',
          expected: false,
          expectedKeys: requestKeys,
        });
        cases.push({
          requirements: '',
          key: 'request-code',
          expected: false,
          expectedKeys: requestKeys,
        });
      }
      const { queued, queueCorrection } = lessonCorrections(fixture);
      const deliveries = batch === undefined ? cases : deliveryCases(cases, batch);
      const conflictCases = [];
      for (const [i, row] of deliveries.entries()) {
        const { correction, fix } = await queueCorrection(row, i);
        if (
          !row.requirements &&
          [
            purpose,
            purposeVariants[3],
            reportedChange,
            sequenced,
            qualifiedAddress,
            numeric + ' within seconds.',
            transition('ABC-1', 'XYZ-2'),
            alicePurpose,
            compilePurpose,
            backupPurpose,
            stateInterval('Pending'),
            returningState('review'),
            timedTransition,
            findings,
            sql('\n'),
          ].includes(row.body ?? '')
        )
          conflictCases.push({ taskId: correction.id, fix, expectedKeys: row.expectedKeys });
      }
      const index = 'SELECT * FROM review_lesson_terms ORDER BY lesson_id,term';
      const before = f.store.db.prepare(index).all();
      await close(true);
      stopped = true;
      const reopened = daddyFixture(true, 1, f.dir);
      try {
        await checkDeliveredLessons(reopened, f.dir, head, queued, '');
        for (const { taskId, fix, expectedKeys } of conflictCases) {
          const task = reopened.store.getTask(taskId);
          const conflict = {
            ...task,
            feedback: undefined,
            fixingMergeConflict: true,
            conflictFeedback: { reviewId: task.review!.id, snapshot: task.feedback! },
          };
          expect.soft(lessonKeys(promptFor(reopened.store, conflict, fix))).toEqual(expectedKeys);
        }
        const recovered: Task = {
          ...target,
          title: '',
          requirements: '',
          feedback: undefined,
          reviewRecovery: {
            reviewId: 'earlier-review',
            revision: target.revision!,
            branch: 'work',
            targetBranch: 'main',
            fingerprint: 'earlier-feedback',
            attempts: [],
            runId: job.id,
            criteria: ['request-code'],
          },
        };
        expect.soft(lessonKeys(promptFor(reopened.store, recovered, job))).toEqual(requestKeys);
        expect(reopened.store.db.prepare(index).all()).toEqual(before);
        for (const taskId of taskIds)
          expect(
            reopened.store.events(taskId).filter((e) => e.type === 'review.lesson_saved'),
          ).toHaveLength(1);
      } finally {
        await reopened.close(true);
      }
    } finally {
      if (stopped) rmSync(f.dir, { recursive: true, force: true });
      else await close();
    }
  },
);

it('ranks matches from both index generations using the published word weights', async () => {
  const { f, source, target, job, head, provider, stage, close } = await lessonFixture();
  const keys = ['code-login', 'retry-payload', 'decoder-failure'];
  let reopened: Store | undefined;
  try {
    await stage(
      annotated(
        'The verification code remains valid after logout. A GET request exposed stale data.',
        { ...meta, key: keys[0] },
      ),
    );
    await f.engine.publish(source.id);
    for (const [i, text] of [
      'The verification code expires after logout. Authors get a request.',
      'The verification step must decode an expired payload.',
    ].entries()) {
      const number = 170 + i;
      const ref = { ...prRef(source), number, url: source.ref.url.replace(/169$/, String(number)) };
      const pr = await provider.getPR(ref);
      f.store.setSetting('demo-pr:' + number, { ...pr, head });
      const task = await f.engine.create({
        ref,
        repoPath: source.repoPath,
        groupId: f.daddy.create({ workspaceId: f.workspace.id }).id,
        workspaceId: source.workspaceId,
        requirements: 'Correct the verification behavior',
      });
      f.store.saveTask({ ...task, reviewerWorktree: source.repoPath });
      await stage(annotated(text, { ...meta, key: keys[i + 1] }), task.id);
      await f.engine.publish(task.id);
    }
    const selected = (store: Store, requirements = 'verification code') =>
      lessonKeys(promptFor(store, { ...target, title: '', requirements }, job));
    expect(selected(f.store)).toEqual(keys.slice(0, 2));
    f.store.db
      .prepare("UPDATE review_lessons SET terms=json_remove(terms,'$.code') WHERE task_id=?")
      .run(source.id);
    reopened = new Store(join(f.dir, 'state.sqlite'));
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(selected(reopened)).toEqual(keys.slice(0, 2));
      expect(selected(reopened, 'GET request')).toEqual([keys[0]]);
      expect(selected(reopened, 'get request')).toEqual([]);
      expect(selected(reopened, 'GET code')).toEqual([keys[0]]);
      expect(selected(reopened, 'get code')).toEqual([]);
      const filler = Array.from({ length: 94 }, (_, i) => 'filler' + i).join(' ');
      for (const pair of ['get GET request', 'GET get request'])
        expect(selected(reopened, filler + ' ' + pair)).toEqual([keys[0]]);
    }
    expect(
      reopened.db.prepare("SELECT count(*) AS n FROM review_lesson_terms WHERE term='code'").get()
        ?.n,
    ).toBe(1);
  } finally {
    reopened?.close();
    await close();
  }
});

it.each([
  'edited after review',
  'unconfirmed external summary',
  'untracked test',
  'escaped test',
  'marker in a code block',
  'credential in text',
  'ordinary summary',
] as const)('skips unsafe or unconfirmed retention without blocking the task: %s', async (mode) => {
  const { f, source, root, lookup, stage, provider, head, close } = await lessonFixture();
  try {
    let body = annotated();
    if (mode === 'untracked test') {
      writeFileSync(join(root, 'extra.test.ts'), 'unused');
      body = annotated(note, { ...meta, test: 'extra.test.ts' });
    }
    if (mode === 'escaped test') {
      symlinkSync('/etc/passwd', join(root, 'outside'));
      body = annotated(note, { ...meta, test: 'outside' });
    }
    if (mode === 'marker in a code block') body = '```md\n\n' + body + '\n```';
    if (mode === 'credential in text')
      body = annotated(
        'The operation used access_token=fixture_sensitive. Never retain this marker.',
      );
    if (mode === 'ordinary summary') body = 'The behavior and tests have been verified.';
    if (mode === 'unconfirmed external summary') {
      await f.engine.review(source.id);
      const job = f.store.claim((j) => j.taskId === source.id)!;
      const t = f.store.getTask(source.id);
      await provider.updateSummary(prRef(t), t.review!, body);
      await f.engine.completeJob(job, {
        status: 'completed',
        checkedHead: head,
        summary: 'Checked',
      });
      f.store.saveJob({ ...job, status: 'completed' });
    } else await stage(body);
    if (mode === 'edited after review') {
      const t = f.store.getTask(source.id);
      await provider.updateSummary(
        prRef(t),
        t.review!,
        annotated('Another paragraph which was added later.'),
      );
    }
    await f.engine.publish(source.id);
    expect(f.store.getTask(source.id).state).toBe('complete');
    expect(lookup()).toEqual([]);
  } finally {
    await close();
  }
});

it.each([2400, 2401])(
  'bounds a published lesson by the complete UTF-8 entry at %i bytes',
  async (size) => {
    const { f, source, head, lookup, stage, close } = await lessonFixture();
    try {
      const entry = { ...meta, head, review: source.ref.url, text: note };
      const room = size - Buffer.byteLength(JSON.stringify([entry]));
      const text = note + 'я'.repeat(Math.floor(room / 2)) + 'x'.repeat(room % 2);
      const body = annotated(text);
      await stage(body);
      await f.engine.publish(source.id);
      const task = f.store.getTask(source.id);
      expect(task.state).toBe('complete');
      expect(task.snapshot?.body).toContain(body);
      const retained = f.store.db.prepare('SELECT data FROM review_lessons').all();
      if (size === 2400) {
        expect(lookup()).toEqual([{ ...entry, text }]);
        expect(Buffer.byteLength(JSON.stringify(lookup()))).toBe(size);
      } else {
        // Skipping only at lookup would allow this write to replace a usable lesson.
        expect(retained).toHaveLength(0);
      }
    } finally {
      await close();
    }
  },
);

it('points to the original GitHub lines for a recurring published finding without sharing draft text', async () => {
  const { f, target, job, head, close } = await lessonFixture();
  try {
    const ref = { ...prRef(target), provider: 'github' };
    const task = { ...target, ref, round: 1 };
    const publish = (round: number, sha: string, path: string) => {
      const marker = `daddyloop:${task.id}:1:${round}:comment:retry`;
      const id = String(71000 + round);
      const comment = {
        id,
        nodeId: 'native-' + id,
        body: `Published ${round}\n\n<!-- ${marker} -->`,
        url: ref.url + '#discussion_r' + id,
      };
      const receipt = {
        ...comment,
        marker,
        body: 'Private draft wording',
        location: { path, line: 42, side: 'RIGHT' },
      };
      f.store.db
        .prepare("INSERT INTO operations VALUES(?,?,'done','hash',?)")
        .run(marker, task.id, JSON.stringify(receipt));
      const snapshot = {
        status: 'published' as const,
        revision: { ...target.revision!, head: sha },
        body: '',
        url: ref.url + '#pullrequestreview-' + round,
        comments: [comment],
      };
      f.store.event(task.id, 'review.published', { snapshot });
      task.feedback = snapshot;
      task.round = round;
      return marker;
    };
    const fix = { ...job, kind: 'fix' as const };
    const render = () => buildContext(f.store, task, fix);
    publish(1, 'a'.repeat(40), 'src/earlier.ts');
    expect(render()).toContain('src/earlier.ts:42');
    const latest = publish(2, head, 'src/latest.ts');
    const before = structuredClone(task.feedback);
    for (const turn of [fix, job, { ...job, role: 'reviewer', kind: 'review' } as const]) {
      const prompt = buildContext(f.store, task, turn);
      expect(prompt).toContain('src/latest.ts:42');
      expect(prompt).toContain('src/earlier.ts:42');
      expect(prompt).not.toMatch(/Private draft wording|Published 1|discussion_r71001/);
    }
    expect(task.feedback).toEqual(before);
    expect(appendReviewLessons(f.store, task, fix, 'required', 10)).toBe('required');
    expect(
      appendReviewLessons(
        f.store,
        task,
        { ...fix, generation: fix.generation + 1 },
        'required',
        4096,
      ),
    ).toBe('required');
    task.feedback!.url = ref.url + '#different-review';
    expect(render()).not.toContain('src/latest.ts');
    task.feedback = structuredClone(before);
    task.feedback!.comments[0].body = 'Edited ' + task.feedback!.comments[0].body;
    expect(render()).not.toContain('src/latest.ts');
    task.feedback = before;
    f.store.db
      .prepare("UPDATE operations SET result=json_set(result, '$.nodeId', 'other') WHERE id=?")
      .run(latest);
    expect(render()).not.toContain('src/latest.ts');
    f.store.db.exec("UPDATE operations SET status='pending'");
    expect(render()).not.toContain('src/earlier.ts');
  } finally {
    await close();
  }
});

it.each(
  [
    meta,
    { ...meta, component: 'package.json', test: 'reviewer.config.ts' },
    { ...meta, component: 'LICENSE', test: 'tests/queue behavior.ts' },
  ].flatMap((paths) => [false, true].map((legacy) => ({ ...paths, legacy }))),
)(
  'ranks the exact component $component and test $test ahead of higher word scores (legacy=$legacy)',
  async (paths) => {
    const { f, source, target, job, lookup, stage, close } = await lessonFixture();
    let reopened: Store | undefined;
    try {
      await stage(annotated(note, paths));
      await f.engine.publish(source.id);
      if (paths.legacy) {
        const oldTerms = {
          ...(paths.component.includes('/')
            ? {
                ['path:' + paths.component.toLowerCase()]: 12,
                ['path:' + paths.test.toLowerCase()]: 12,
              }
            : { reviewer: 4 }),
        };
        f.store.db
          .prepare('UPDATE review_lessons SET terms=json_patch(terms,?) WHERE task_id=?')
          .run(JSON.stringify(oldTerms), source.id);
      }
      const saved = f.store.db.prepare('SELECT * FROM review_lessons').get()!;
      const sourceData = f.store.getTask(source.id);
      for (let i = 0; i < 5; i++) {
        const next = { ...sourceData, id: 'completed-' + i };
        f.store.saveTask(next);
        const data = {
          ...JSON.parse(String(saved.data)),
          key: 'session-branch-status-history-storage-' + i,
          component: paths.component === 'LICENSE' ? 'behavior.ts' : 'src/Queue.ts',
          test: 'tests/Queue.test.ts',
          text: 'Long but relevant receipt observation. '.repeat(8),
        };
        f.store.db.prepare('INSERT INTO review_lessons VALUES(?,?,?,?,?,?,?,?)').run(
          saved.repository,
          'other-' + i,
          next.id,
          saved.review_id,
          saved.head,
          saved.confirmed_at,
          JSON.stringify(data),
          JSON.stringify({
            session: 4,
            branch: 4,
            status: 4,
            history: 4,
            storage: 4,
            ...(paths.legacy ? { 'path:src/queue.ts': 12, 'path:tests/queue.test.ts': 12 } : {}),
          }),
        );
      }
      const competing = {
        ...target,
        title: 'session branch status history storage',
        requirements: '',
      };
      if (paths.legacy) reopened = new Store(join(f.dir, 'state.sqlite'));
      const reader = reopened ?? f.store;
      const ranked = (task = target) => lookup(task, reader);
      expect(ranked(competing).map((l) => l.key)).toEqual([
        'session-branch-status-history-storage-0',
        'session-branch-status-history-storage-1',
        'session-branch-status-history-storage-2',
      ]);
      for (const path of [
        paths.component,
        paths.test,
        paths.component + ':32',
        paths.test + ':7:1',
        paths.test + ':7-12',
        paths.test + ':7:1-12:4',
      ]) {
        const prompt = promptFor(reader, { ...competing, requirements: path }, job);
        const matches = ranked({ ...competing, requirements: path });
        expect(matches).toHaveLength(3);
        expect.soft(matches[0]?.component, path).toBe(paths.component);
        const excerpt = JSON.stringify(matches);
        expect(Buffer.byteLength(excerpt)).toBeLessThanOrEqual(2400);
        expect(prompt).toContain(excerpt);
      }
      if (paths.component === 'LICENSE') {
        const body = 'Виджет не появился';
        const feedback: Task['feedback'] = {
          status: 'published',
          revision: target.revision!,
          url: target.ref.url,
          body: '',
          comments: [
            {
              id: '1',
              url: target.ref.url + '#comment-1',
              body,
              location: { path: paths.test, line: 1, side: 'RIGHT' },
            },
          ],
        };
        for (const task of [
          { ...competing, requirements: 'проверь LICENSE:32' },
          { ...competing, requirements: 'проверь `' + paths.test + '`' },
          { ...competing, requirements: 'проверь файл\n' + paths.test },
          { ...competing, feedback },
          {
            ...competing,
            feedback: {
              ...feedback,
              comments: feedback.comments.map((comment) => ({
                ...comment,
                body: body + '\n' + paths.test,
                location: undefined,
              })),
            },
          },
        ]) {
          expect
            .soft(ranked(task)[0]?.component, task.requirements || 'published path')
            .toBe('LICENSE');
          expect.soft(promptFor(reader, task, job)).toContain(note);
        }
        for (const format of [
          (path: string) => 'проверь "' + path + '"',
          (path: string) => "проверь '" + path + "'",
          (path: string) => '`npm test -- "' + path + '"`',
        ]) {
          const mention = format(paths.test);
          for (const inFinding of [false, true]) {
            const task = {
              ...competing,
              requirements: inFinding ? '' : mention,
              ...(inFinding && {
                feedback: {
                  ...feedback,
                  comments: [{ ...feedback.comments[0], location: undefined, body: mention }],
                },
              }),
            };
            const matches = ranked(task);
            expect
              .soft(matches[0]?.component, mention + ' in finding=' + inFinding)
              .toBe('LICENSE');
            expect(promptFor(reader, task, job)).toContain(JSON.stringify(matches));
          }
          for (const requirements of [
            mention,
            mention + ' behavior.ts',
            'behavior.ts ' + mention,
          ]) {
            const prompt = promptFor(
              reader,
              { ...target, title: 'Новая задача', requirements },
              job,
            );
            expect.soft(prompt).toContain(note);
            expect
              .soft(prompt.includes('Long but relevant receipt observation.'))
              .toBe(requirements !== mention);
          }
        }
        expect(ranked({ ...competing, requirements: 'behavior.ts' })[0]?.component).toBe(
          'behavior.ts',
        );
        for (const task of [
          { ...competing, title: 'Новая задача', requirements: paths.test },
          { ...competing, title: 'Новая задача', feedback },
        ]) {
          expect(ranked(task).map((l) => l.component)).toEqual(['LICENSE']);
        }
        const markerOnly = {
          ...target,
          title: 'Новая задача',
          requirements: '',
          feedback: {
            ...feedback,
            comments: [
              {
                ...feedback.comments[0],
                location: undefined,
                body: body + '\n\n<!-- daddyloop:' + target.id + ':1:1:comment:LICENSE -->',
              },
            ],
          },
        };
        expect.soft(promptFor(reader, markerOnly, job)).not.toContain(note);
        expect(ranked({ ...competing, requirements: 'license' })[0]?.component).not.toBe('LICENSE');
        expect(ranked({ ...competing, requirements: 'LICENSES' })[0]?.component).not.toBe(
          'LICENSE',
        );
      }
      const text = 'The user’s complete acceptance criteria.';
      target.requirements = paths.component;
      expect(appendReviewLessons(reader, target, job, text, text.length + 3)).toBe(text);
      expect(appendReviewLessons(reader, target, job, text, 5000)).toContain(note);
      f.store.db.prepare('DELETE FROM tasks WHERE id=?').run(source.id);
      expect(ranked().some((l) => l.key === meta.key)).toBe(false);
    } finally {
      reopened?.close();
      await close();
    }
  },
);

it.each(['open123', 'signout'])(
  'uses exact lesson key %s without inferring criteria from plain prose',
  async (key) => {
    const { f, target, job, source, stage, close } = await lessonFixture();
    try {
      await stage(annotated(note, { ...meta, key }));
      await f.engine.publish(source.id);
      const task = { ...target, title: '', requirements: '' };
      const fix = { ...job, kind: 'fix' as const };
      const prompt = (input: Task) => promptFor(f.store, input, fix);
      for (const [phrase, expected] of [
        ['Inspect `' + key + '`', true],
        ['Inspect ' + key, key === 'open123'],
        ['Inspect `' + key + '2`', false],
      ] as const) {
        expect
          .soft(prompt({ ...task, requirements: phrase }).includes(note), phrase)
          .toBe(expected);
        expect
          .soft(
            prompt({
              ...task,
              feedback: {
                status: 'published',
                body: '',
                url: task.ref.url,
                revision: task.revision!,
                comments: [{ id: '4', body: phrase, url: task.ref.url }],
              },
            }).includes(note),
            phrase,
          )
          .toBe(expected);
      }
    } finally {
      await close();
    }
  },
);

it('requires a subject alongside ambiguous review words in task and finding text', async () => {
  const { f, target, job, source, stage, close } = await lessonFixture();
  const text = [
    'The author made a commit, pushed changes and opened a pull request.',
    'The author email was missing from a notification comment after an approved merge request.',
    'Воркер внёс правки, сделал коммит и отправил изменения.',
    'Автор письма не видит комментарий пользователя. Профиль воркера пропадал.',
  ].join(' ');
  try {
    await stage(annotated(text));
    await f.engine.publish(source.id);
    const fix = { ...job, kind: 'fix' as const };
    for (const [phrase, expected] of [
      ['made a commit', false],
      ['the author opened a pull request', false],
      ['pushed changes', false],
      ['approved merge request', false],
      ['автор внёс правки', false],
      ['отправил изменения', false],
      ['воркер сделал коммит', false],
      ['author email', true],
      ['notification comment', true],
      ['автор письма', true],
      ['комментарий пользователя', true],
      ['профиль воркера', true],
      ['email', false],
      ['письма', false],
    ] as const) {
      const input = { ...target, title: '', requirements: phrase };
      expect.soft(promptFor(f.store, input, job).includes(text), phrase).toBe(expected);
      const feedback = {
        status: 'published' as const,
        body: '',
        url: target.ref.url,
        revision: target.revision!,
        comments: [{ id: '7', body: phrase, url: target.ref.url }],
      };
      expect
        .soft(
          promptFor(f.store, { ...input, requirements: '', feedback }, fix).includes(text),
          phrase,
        )
        .toBe(expected);
    }
  } finally {
    await close();
  }
});

it('distinguishes review activity across tenses from a method or a specific subject', async () => {
  const { f, source, target, job, stage, close } = await lessonFixture();
  const paragraph = [
    'Автор дополнил отзыв. Ревьюер дополнит отзыв. Воркер напишет комментарий.',
    'Воркер вносит правки, сделает коммит и отправит изменения. Автор обновляет комментарий.',
    'Автор публикует отзыв и проверит изменения. Воркер исправляет код.',
    'The reviewer wrote a comment. Authors post a comment. A POST request failed.',
    'The author checked the code changes. Type checking did not handle checked exceptions.',
    'Автор письма отправит уведомление.',
  ].join(' ');
  try {
    await stage(annotated(paragraph));
    await f.engine.publish(source.id);
    for (const [action, subject, expected] of [
      ['дополнил', 'отзыв', false],
      ['дополнит', 'отзыв', false],
      ['напишет', 'комментарий', false],
      ['вносит', 'правки', false],
      ['сделает', 'коммит', false],
      ['отправит', 'изменения', false],
      ['обновляет', 'комментарий', false],
      ['публикует', 'отзыв', false],
      ['проверит', 'изменения', false],
      ['исправляет', 'код', false],
      ['wrote', 'comment', false],
      ['post', 'comment', false],
      ['checked', 'code', false],
      ['checking', 'changes', false],
      ['checked', 'exceptions', true],
      ['type', 'checking', true],
      ['POST', 'request', true],
      ['отправит', 'уведомление', true],
      ['автор', 'письма', true],
    ] as const) {
      const current = { ...target, title: action, requirements: subject };
      expect
        .soft(promptFor(f.store, current, job).includes(paragraph), action + ' ' + subject)
        .toBe(expected);
    }
  } finally {
    await close();
  }
});
