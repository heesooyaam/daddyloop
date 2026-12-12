import type { Store } from './store.js';
import type { AgentUsage } from './usage.js';
import type { AgentProfile, DaddyJob, Job, ReviewGroup } from './types.js';

export const quotaExhausted = 'agent_quota_exhausted';
export const quotaWaitReason = 'Waiting for Codex quota to recover';

// Older services recorded the structured turn error inside the generic AppError.
export function codexQuotaFailure(job: Job | DaddyJob) {
  if (job.profile?.engine !== 'codex' || job.status !== 'failed') return false;
  if (job.errorCode === quotaExhausted) return true;
  if (job.errorCode && job.errorCode !== 'incomplete_turn') return false;
  const prefix = 'AppError: Codex turn failed: ';
  if (!job.error?.startsWith(prefix)) return false;
  try {
    return JSON.parse(job.error.slice(prefix.length))?.codexErrorInfo === 'usageLimitExceeded';
  } catch {
    return false;
  }
}

export function quotaStoppedTurn(group: ReviewGroup, jobs: DaddyJob[]) {
  if (group.daddyState !== 'needs_input' || group.deletion) return;
  const pinned = jobs.find((job) => job.id === group.quotaResumeRunId);
  if (pinned && codexQuotaFailure(pinned)) return pinned;
  const job = jobs
    .filter(({ status, generation }) => status !== 'queued' && generation === group.generation)
    .sort((a, b) => (a.finishedAt ?? a.createdAt).localeCompare(b.finishedAt ?? b.createdAt))
    .at(-1);
  if (job && codexQuotaFailure(job)) return job;
}

/** One read-only account probe shared by the task and session schedulers. */
export class CodexQuota {
  private checking = false;
  private nextCheck = 0;
  private confirmedAt = -1;
  private epoch = 0;

  constructor(
    private store: Store,
    private usage: Pick<AgentUsage, 'read'>,
  ) {
    // A restart between queueing and starting a retry loses the in-memory proof.
    if ([...store.activeJobs(), ...store.activeDaddyJobs()].some((job) => job.quotaStoppedAt))
      this.hold();
  }

  hold() {
    this.epoch++;
    this.confirmedAt = -1;
    this.store.setSetting('usage.codexQuotaWait', true);
  }

  waiting(profile?: AgentProfile, stoppedAt?: string) {
    if (profile?.engine !== 'codex') return false;
    const unconfirmed = !!stoppedAt && this.confirmedAt < Date.parse(stoppedAt);
    if (unconfirmed && !this.store.setting('usage.codexQuotaWait')) this.hold();
    if (!this.store.setting('usage.codexQuotaWait')) return false;
    if (!this.checking && Date.now() >= this.nextCheck) void this.probe();
    return true;
  }

  private async probe() {
    this.checking = true;
    const started = Date.now(),
      epoch = this.epoch;
    this.nextCheck = started + 60_000;
    try {
      const reading = await this.usage.read(true);
      const measured = Date.parse(reading.retrievedAt ?? '');
      if (
        epoch === this.epoch &&
        reading.engine === 'codex' &&
        reading.available &&
        !reading.stale &&
        reading.ordinaryUsageAllowed === true &&
        measured >= started &&
        measured <= Date.now()
      ) {
        this.confirmedAt = measured;
        this.store.setSetting('usage.codexQuotaWait', false);
      }
    } catch {
      // A transport failure cannot lift the hold. Try another account read later.
    } finally {
      this.checking = false;
    }
  }
}
