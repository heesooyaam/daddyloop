import { GitHubRetryError } from '../providers/github-quota.js';
import { createHash } from 'node:crypto';
import { AppError } from './types.js';
import type { Store } from './store.js';
import { redact } from './security.js';

/** External writes are never blindly retried after an ambiguous outcome. */
export class Outbox {
  private active = new Set<string>();
  constructor(private store: Store) {}
  isActive(id: string) {
    return this.active.has(id);
  }
  writeEvidence(taskId: string, id: string): 'not_started' | 'refused' | 'unknown' {
    const evidence = this.store.db
      .prepare(
        `SELECT EXISTS (SELECT 1 FROM operations WHERE id=?) AS receipt,
              (SELECT type FROM events WHERE task_id=?
               AND type IN ('operation.started', 'operation.refused', 'operation.completed',
                            'operation.uncertain', 'operation.recovered')
               AND json_extract(data, '$.operationId')=?
               ORDER BY id DESC LIMIT 1) AS lastEvent`,
      )
      .get(id, taskId, id);
    if (evidence?.receipt) return 'unknown';
    if (evidence?.lastEvent === 'operation.refused') return 'refused';
    return evidence?.lastEvent ? 'unknown' : 'not_started';
  }
  async perform<T>(
    taskId: string,
    id: string,
    input: unknown,
    write: (() => Promise<T>) | { prepare: () => Promise<() => Promise<T>> },
    recover: () => Promise<{ found: true; value: T } | { found: false }>,
    refused?: (error: unknown) => boolean,
    confirm?: (value: T, newlyConfirmed: boolean) => void,
    draftWrite?: { element: string; before?: string; after: string },
  ): Promise<T> {
    if (this.active.has(id))
      throw new AppError('operation_busy', 'This operation is already running');
    this.active.add(id);
    try {
      const request = createHash('sha256').update(JSON.stringify(input)).digest('hex');
      const existing = this.store.db.prepare('SELECT * FROM operations WHERE id=?').get(id);
      if (existing && existing.request !== request)
        throw new AppError(
          'idempotency_conflict',
          'This operation key was already used with different arguments',
        );
      if (existing?.status === 'done') {
        const value = JSON.parse(existing.result as string) as T;
        if (confirm) this.store.transaction(() => confirm(value, false));
        return value;
      }
      if (existing) {
        const result = await recover();
        if (!result.found)
          throw new AppError(
            'ambiguous_write',
            'The previous provider write has an uncertain result. Inspect the native review; automatic retry is stopped.',
          );
        this.complete(id, result.value, confirm);
        this.store.event(taskId, 'operation.recovered', { operationId: id });
        return result.value;
      }
      // A prepared write has only side-effect-free checks before this point.
      // An interrupted check must not leave a pending provider write.
      const send = typeof write === 'function' ? write : await write.prepare();
      const start = () =>
        this.store.db
          .prepare('INSERT INTO operations VALUES(?,?,?,?,NULL)')
          .run(id, taskId, 'pending', request);
      if (draftWrite) {
        this.store.transaction(() => {
          start();
          this.store.event(taskId, 'operation.started', { operationId: id, draftWrite });
        });
      } else {
        start();
        this.store.event(taskId, 'operation.started', { operationId: id });
      }
      try {
        const result = await send();
        this.complete(id, result, confirm);
        this.store.event(taskId, 'operation.completed', { operationId: id });
        return result;
      } catch (error) {
        const definitive =
          (error instanceof GitHubRetryError && error.refusedWrite) || refused?.(error) === true;
        this.store.transaction(() => {
          if (definitive)
            this.store.db.prepare("DELETE FROM operations WHERE id=? AND status='pending'").run(id);
          this.store.event(taskId, definitive ? 'operation.refused' : 'operation.uncertain', {
            operationId: id,
            error: redact(String(error)),
          });
        });
        throw error;
      }
    } finally {
      this.active.delete(id);
    }
  }
  private complete<T>(id: string, value: T, confirm?: (value: T, newlyConfirmed: boolean) => void) {
    this.store.transaction(() => {
      this.store.db
        .prepare("UPDATE operations SET status='done',result=? WHERE id=?")
        .run(JSON.stringify(value ?? null), id);
      confirm?.(value, true);
    });
  }
}
