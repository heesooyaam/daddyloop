import type { Store } from '../core/store.js';
import type { Message, ReviewGroup, Task } from '../core/types.js';
import {
  draftInspectionRequired,
  heldAtReviewLimit,
  repeatedArchitectureReason,
} from '../core/task-activity.js';
import { notificationPreferences } from './notifications.js';

export type OwnerQuestion =
  { groupId: string; taskId: string; request: string } | { groupId: string; messageId: string };
export function taskRequestKey(store: Store, task: Task) {
  if (task.state === 'paused' && task.reason === repeatedArchitectureReason && task.reviewRecovery)
    return `architecture-stop:${task.reviewRecovery.reviewId}:${task.reviewRecovery.fingerprint}`;
  if (heldAtReviewLimit(task))
    return `review-limit:${task.reviewRoundLimit}:${task.round}:${task.revision?.head}`;
  const version = JSON.stringify([
    task.generation,
    task.revision?.head,
    task.revision?.base,
    task.revision?.start,
    task.revision?.revisionId,
  ]);
  if (task.state === 'awaiting_plan_approval')
    return `plan:${task.generation}:${task.contextVersion}:${task.revision?.head}:${task.revision?.base}:${task.revision?.start}:${task.revision?.revisionId ?? ''}:${task.review?.id ?? ''}`;
  if (
    task.state === 'needs_input' &&
    task.reason === draftInspectionRequired &&
    task.review &&
    !store.pendingReviewWrites(task.id, task.review.marker).length
  )
    return 'inspect-draft:' + task.review.id + ':' + version;
  const request = task.inputRequest;
  if (
    task.state === 'needs_input' &&
    request?.generation === task.generation &&
    request.reviewDispute !== 'daddy'
  ) {
    const kind = request.reviewDispute === 'owner' ? 'dispute:' : '';
    return kind + request.runId + ':' + version;
  }
}

// A reservation records which phase the Telegram handler observed. Only
// delivery acknowledgements elsewhere can prove that Telegram received it.
const legacyProgressStatuses = ['pending', 'queued', 'sent', 'superseded'];
export const observedLegacyProgress = (status: unknown) =>
  typeof status === 'string' && legacyProgressStatuses.includes(status);

// The terminal job and its event both follow finishDaddyReply in the released coordinator.
// Identify its last conversation event in the same run, even if Telegram
// never observed the progress or the final. Aborted attempts can be retried.
export const legacyRunFinalEvent = (group: string, message: string) => `COALESCE((
  SELECT e.id FROM events f JOIN events e ON e.id=(
    SELECT last.id FROM events last
    WHERE last.task_id=f.task_id AND last.run_id=f.run_id
      AND last.type='daddy.message' AND last.id<f.id
    ORDER BY last.id DESC LIMIT 1
  )
  WHERE f.task_id=${group} AND f.type='daddy.finished'
    AND f.run_id=(SELECT json_extract(stored.data,'$.runId') FROM messages stored WHERE stored.id=${message})
    AND json_extract(f.data,'$.status') IN ('completed','failed')
    AND json_extract(e.data,'$.messageId')=${message}
  ORDER BY f.id LIMIT 1
), (
  SELECT e.id FROM messages run_message
  JOIN daddy_jobs j ON j.group_id=run_message.task_id AND j.id=json_extract(run_message.data,'$.runId')
  JOIN events e ON e.id=(
    SELECT last.id FROM events last
    WHERE last.task_id=j.group_id AND last.run_id=j.id AND last.type='daddy.message'
    ORDER BY last.id DESC LIMIT 1
  )
  WHERE run_message.task_id=${group} AND run_message.id=${message}
    AND json_extract(run_message.data,'$.phase')='final'
    AND j.status IN ('completed','failed') AND json_extract(j.data,'$.finishedAt') IS NOT NULL
    AND json_extract(e.data,'$.messageId')=run_message.id
))`;

const legacyFinalEvent = (group: string, message: string) => `COALESCE(
  (SELECT e.id FROM events e WHERE e.task_id=${group} AND e.type='daddy.message'
     AND json_extract(e.data,'$.messageId')=${message}
     AND json_extract(e.data,'$.finalized')=1 ORDER BY e.id LIMIT 1),
  ${legacyRunFinalEvent(group, message)},
  (SELECT e.id FROM events e WHERE e.task_id=${group} AND e.type='daddy.message'
     AND json_extract(e.data,'$.messageId')=${message}
     AND EXISTS (
       SELECT 1 FROM notifications n WHERE n.id GLOB 'telegram:dialog:*:'||${message}||':progress'
         AND n.status IN (${legacyProgressStatuses.map((status) => `'${status}'`).join(',')})
     )
     ORDER BY e.id LIMIT 1 OFFSET 1),
  (SELECT MIN(e.id) FROM events e WHERE e.task_id=${group} AND e.type='daddy.message'
     AND json_extract(e.data,'$.messageId')=${message})
)`;

function questionEvent(store: Store, message: Message) {
  if (message.questionStartedEvent !== undefined) return message.questionStartedEvent;
  const row = store.db
    .prepare(
      `SELECT ${legacyFinalEvent('m.task_id', 'm.id')} AS id
       FROM messages m WHERE m.task_id=? AND m.id=?`,
    )
    .get(message.taskId, message.id);
  return row?.id == null ? undefined : Number(row.id);
}

export function latestDialogQuestionId(store: Store, groupId: string) {
  const questions = store.db
    .prepare(
      `SELECT m.id, json_extract(m.data,'$.questionStartedEvent') AS started FROM messages m
       WHERE m.task_id=? AND json_extract(m.data,'$.sender')='agent'
         AND json_extract(m.data,'$.phase')='final' AND json_extract(m.data,'$.needsReply')=1
       ORDER BY m.rowid DESC`,
    )
    .all(groupId);
  if (questions.length <= 1) return questions[0]?.id as string | undefined;
  const events = new Map(
    store.db
      .prepare(
        `SELECT json_extract(data,'$.messageId') AS messageId, MIN(id) AS first,
           MIN(CASE WHEN json_extract(data,'$.finalized')=1 THEN id END) AS finalized,
           COUNT(*) AS count
         FROM events WHERE task_id=? AND type='daddy.message'
         GROUP BY json_extract(data,'$.messageId')`,
      )
      .all(groupId)
      .map((row) => [row.messageId, row]),
  );
  const legacyStart = store.db.prepare(`SELECT ${legacyFinalEvent('$group', '$message')} AS id`);
  let latest = questions[0];
  let latestEvent = -Infinity;
  for (const question of questions) {
    const history = events.get(question.id);
    const event =
      question.started ??
      history?.finalized ??
      (Number(history?.count) > 1
        ? legacyStart.get({ $group: groupId, $message: String(question.id) })?.id
        : history?.first);
    if (event != null && Number(event) > latestEvent) {
      latest = question;
      latestEvent = Number(event);
    }
  }
  return String(latest.id);
}

export function hasReplyAfterQuestion(store: Store, message: Message) {
  const started = questionEvent(store, message);
  if (started !== undefined)
    return !!store.db
      .prepare(
        `SELECT 1 FROM events e CROSS JOIN messages m
         WHERE e.task_id=? AND e.id>? AND e.type='daddy.message'
           AND m.id=json_extract(e.data,'$.messageId') AND m.task_id=e.task_id AND m.id<>?
           AND (
             json_extract(m.data,'$.sender')='user'
             OR json_extract(m.data,'$.questionStartedEvent')>?
             OR CASE json_extract(m.data,'$.phase') WHEN 'final' THEN
                 COALESCE(json_extract(e.data,'$.finalized'),
                   e.id=${legacyFinalEvent('m.task_id', 'm.id')})
               ELSE 0 END
           ) LIMIT 1`,
      )
      .get(message.taskId, started, message.id, started);
  return !!store.db
    .prepare(
      `SELECT 1 FROM messages WHERE task_id=? AND rowid>(SELECT rowid FROM messages WHERE id=?) AND
    (json_extract(data,'$.sender')='user' OR json_extract(data,'$.phase')='final') LIMIT 1`,
    )
    .get(message.taskId, message.id);
}

export function reminderOpen(store: Store, question: OwnerQuestion, requireNotifications = true) {
  if (requireNotifications && !notificationPreferences(store).enabled) return false;
  const group = store.groups().find((g) => g.id === question.groupId);
  if (!group) return false;
  if (
    group.deletedAt ||
    group.deletion ||
    group.daddyState === 'paused' ||
    group.daddyState === 'archived'
  )
    return false;
  if ('taskId' in question) {
    const task = store.tasks(group.id).find((t) => t.id === question.taskId);
    if (!task || taskRequestKey(store, task) !== question.request) return false;
    const owner = store.setting<{ userId: number }>('telegram.pairing')?.userId;
    if (!owner) return false;
    const original = `telegram:question:${owner}:${task.id}:${question.request}`;
    // An explicit reply acknowledges this occurrence even while daddy is still processing it.
    // Match the trusted outgoing receipt and the native chat/message IDs, never the quoted text.
    return !store.db
      .prepare(
        `SELECT 1 FROM messages m WHERE m.task_id=?
      AND json_extract(m.data,'$.sender')='user' AND json_extract(m.data,'$.origin.replyTo.messageId') IS NOT NULL
      AND EXISTS (SELECT 1 FROM settings s WHERE s.key GLOB 'telegram.delivery:*'
        AND (json_extract(s.value,'$.options.key')=? OR instr(json_extract(s.value,'$.options.key'), ?) = 1)
        AND json_extract(s.value,'$.destination.chatId')=json_extract(m.data,'$.origin.chatId')
        AND json_extract(s.value,'$.destination.threadId') IS json_extract(m.data,'$.origin.threadId')
        AND EXISTS(SELECT 1 FROM json_each(s.value,'$.messages') delivered
          WHERE json_extract(delivered.value,'$.id')=json_extract(m.data,'$.origin.replyTo.messageId'))) LIMIT 1`,
      )
      .get(group.id, original, original + ':reminder:');
  }
  const message = store.messageById(group.id, question.messageId);
  if (!message?.needsReply || message.phase !== 'final' || message.sender !== 'agent') return false;
  if (hasReplyAfterQuestion(store, message)) return false;
  if (group.daddyState === 'needs_input') return true;
  const job = store.daddyJobs(group.id).find((j) => j.id === message.runId);
  if (!job?.waitingTaskId) return false;
  const task = store.tasks(group.id).find((t) => t.id === job.waitingTaskId);
  return task?.state === 'needs_input' && !taskRequestKey(store, task);
}

export function privateAgentReplyAllowed(store: Store, group: ReviewGroup, message: Message) {
  const job = message.runId && store.daddyJobs(group.id).find((job) => job.id === message.runId);
  if (job && job.trigger === 'user') return true;
  const prefs = notificationPreferences(store);
  if (!prefs.enabled) return false;
  if (
    prefs.mode !== 'attention' ||
    group.daddyState === 'needs_input' ||
    (message.needsReply && reminderOpen(store, { groupId: group.id, messageId: message.id }))
  )
    return true;
  const tasks = store.tasks(group.id);
  return tasks.length > 0 && tasks.every((task) => task.state === 'complete');
}

export function nextReminderId(store: Store, originalId: string, time: number) {
  const prior = store.db
    .prepare(
      'SELECT id,status,at FROM notifications WHERE id=? OR instr(id, ?) = 1 ORDER BY rowid DESC LIMIT 1',
    )
    .get(originalId, originalId + ':reminder:');
  if (!prior) return;
  if (prior.status === 'pending' && prior.id !== originalId) return String(prior.id);
  if (prior.status !== 'sent' && !(prior.status === 'superseded' && prior.id !== originalId))
    return;
  const sent = Date.parse(String(prior.at));
  if (Number.isFinite(sent) && time - sent >= 30 * 60000) return originalId + ':reminder:' + sent;
}
