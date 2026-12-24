import { z } from 'zod';
import { redact } from '../core/security.js';
import type { PRRef, PullRequest } from '../core/types.js';
import { git } from '../runtime/git.js';
import type { ProviderHttp } from './http.js';
import type { ReviewSteps } from './provider.js';

const label = z.string().regex(/^[A-Za-z0-9._:/@-]{1,140}$/);
const installation = z.strictObject({
  uses: z.string().regex(/^actions\/setup-node@v\d+$/),
  with: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
});
const command = z.strictObject({
  run: z.string().regex(/^npm (ci|test|run (check|build|test|test:e2e|typecheck|docs:check))$/),
  'timeout-minutes': z.number().positive().optional(),
});
const workflow = z.object({
  defaults: z.never().optional(),
  jobs: z.record(z.string(), z.unknown()),
});
const jobSpec = z.object({
  'runs-on': label,
  container: z.union([label, z.object({ image: label })]).optional(),
  steps: z.array(z.unknown()).min(3).max(64),
  name: z.never().optional(),
  uses: z.never().optional(),
  if: z.never().optional(),
  defaults: z.never().optional(),
  strategy: z.never().optional(),
  'continue-on-error': z.never().optional(),
});

interface Run {
  id: number;
  head_sha: string;
  head_branch: string;
  head_repository: { full_name: string };
  repository: { full_name: string };
  run_attempt: number;
  event: string;
  path: string;
  status: string;
  conclusion: string;
}

interface JobStep {
  name: string;
  number: number;
  status: string;
  conclusion: string;
  started_at?: unknown;
  completed_at?: unknown;
}

interface Job {
  id: number;
  name: string;
  run_attempt: number;
  run_id: number;
  head_sha: string;
  status: string;
  conclusion: string;
  html_url: string;
  steps: JobStep[];
}

const succeeded = (value: { status: string; conclusion: string }) =>
  value.status === 'completed' && value.conclusion === 'success';

function stepTime(value: unknown) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(value)) return;
  const time = Date.parse(value);
  // Date.parse can normalize invalid calendar dates.
  if (Number.isFinite(time) && new Date(time).toISOString() === value.replace('Z', '.000Z'))
    return time;
}

function stepDurationSeconds(step: JobStep) {
  const start = stepTime(step.started_at);
  const end = stepTime(step.completed_at);
  return start !== undefined && end !== undefined && end >= start ? (end - start) / 1000 : null;
}

// Match only simple, literal npm workflows. A step can give itself an arbitrary
// display name, so verify its command in the Git blob and its outcome in Actions.
async function commandsAtHead(text: string, job: Job) {
  if (text.length > 64 * 1024) return;
  const { parseDocument } = await import('yaml');
  const doc = parseDocument(text);
  if (doc.errors.length || doc.warnings.length) return;
  const spec = workflow.parse(doc.toJS({ maxAliasCount: 0 }));
  if (Object.keys(spec.jobs).length !== 1 || !Object.hasOwn(spec.jobs, job.name)) return;
  const selected = jobSpec.parse(spec.jobs[job.name]);
  const [first, ...others] = selected.steps;
  const checkout = z
    .strictObject({ uses: z.string().regex(/^actions\/checkout@v\d+$/) })
    .parse(first);
  const names = [checkout.uses];
  const commands: string[] = [];
  for (const step of others) {
    const setup = installation.safeParse(step);
    if (setup.success && !commands.length) {
      names.push(setup.data.uses);
      continue;
    }
    if (
      z
        .object({
          uses: z.string().startsWith('actions/upload-artifact@'),
          if: z.literal('failure()'),
        })
        .safeParse(step).success
    )
      continue;
    const { run } = command.parse(step);
    commands.push(run);
    names.push(run);
  }
  if (commands[0] !== 'npm ci' || commands.length < 2) return;
  let previous = 0;
  const commandDurationsSeconds: (number | null)[] = [];
  for (const name of names) {
    const matches = job.steps.filter((s) => s.name === 'Run ' + name);
    if (
      matches.length !== 1 ||
      !succeeded(matches[0]) ||
      !Number.isSafeInteger(matches[0].number) ||
      matches[0].number <= previous
    )
      return;
    previous = matches[0].number;
    if (name.startsWith('npm ')) commandDurationsSeconds.push(stepDurationSeconds(matches[0]));
  }
  const image = selected.container;
  return {
    runner: selected['runs-on'],
    container: typeof image === 'string' ? image : image?.image,
    commands,
    ...(commandDurationsSeconds.some((seconds) => seconds !== null) && {
      commandDurationsSeconds,
    }),
  };
}

export async function githubReviewSteps(
  http: ProviderHttp,
  ref: PRRef,
  pr: PullRequest,
  root: string,
  signal: AbortSignal,
): Promise<ReviewSteps | undefined> {
  const prefix = `https://${ref.host}/${ref.repo}/actions/runs/`;
  if (
    signal.aborted ||
    pr.state !== 'open' ||
    pr.checks !== 'passing' ||
    !/^[a-f0-9]{40}$/.test(pr.head) ||
    !pr.checkDetails.some((check) => typeof check.url === 'string' && check.url.startsWith(prefix))
  )
    return;
  const timeout = AbortSignal.any([signal, AbortSignal.timeout(6000)]);
  const get = <T>(path: string) =>
    http.request<T>('GET', `/repos/${ref.repo}/actions/${path}`, undefined, timeout);
  const matchesRun = (run: Run) =>
    run.head_sha === pr.head &&
    run.head_branch === pr.branch &&
    run.event === 'push' &&
    run.repository?.full_name === ref.repo &&
    run.head_repository?.full_name === ref.repo &&
    succeeded(run);
  try {
    const list = await get<{ workflow_runs: Run[] }>(
      `runs?event=push&head_sha=${pr.head}&per_page=20`,
    );
    const jobs = pr.checkDetails.flatMap((check) => {
      if (!check.url?.startsWith(prefix) || check.status !== 'success') return [];
      const ids = /^([1-9]\d*)\/job\/([1-9]\d*)$/.exec(check.url.slice(prefix.length));
      if (!ids) return [];
      const run = list.workflow_runs.find((r) => r.id === Number(ids[1]) && matchesRun(r));
      return run ? [{ run, jobId: Number(ids[2]), check }] : [];
    });
    if (jobs.length !== 1) return;
    const { run, jobId, check } = jobs[0];
    if (
      !Number.isSafeInteger(run.id) ||
      !Number.isSafeInteger(jobId) ||
      !Number.isSafeInteger(run.run_attempt) ||
      run.run_attempt < 1 ||
      !/^\.github\/workflows\/[a-zA-Z0-9_.-]{1,100}\.ya?ml$/.test(run.path)
    )
      return;
    const [job, yaml] = await Promise.all([
      get<Job>('jobs/' + jobId),
      git(
        ['--no-replace-objects', 'cat-file', 'blob', pr.head + ':' + run.path],
        root,
        {},
        timeout,
      ),
    ]);
    if (
      !succeeded(job) ||
      job.head_sha !== pr.head ||
      job.id !== jobId ||
      job.run_id !== run.id ||
      job.run_attempt !== run.run_attempt ||
      job.html_url !== check.url ||
      job.name !== check.name
    )
      return;
    const coverage = await commandsAtHead(yaml, job);
    if (!coverage) return;
    // A rerun keeps the run ID. Recheck its current attempt after reading the steps.
    const current = await get<Run>('runs/' + run.id);
    if (
      !matchesRun(current) ||
      current.id !== run.id ||
      current.path !== run.path ||
      current.run_attempt !== job.run_attempt
    )
      return;
    const result = {
      head: pr.head,
      workflow: run.path,
      runId: run.id,
      jobId,
      attempt: job.run_attempt,
      ...coverage,
    };
    if (!timeout.aborted && redact(result) === JSON.stringify(result)) return result;
  } catch {
    // This optional read must never waive a check or prevent independent review.
    return;
  }
}
