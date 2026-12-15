import { isAbsolute, relative, resolve } from 'node:path';
import { workspaceScope } from '../core/workspace-registry.js';
import { locales, translator } from '../i18n/index.js';
import { isGitAddress, parseGitSource } from '../modules/repositories/git-source.js';
import { AppError } from '../core/types.js';
import { notificationPreferences } from './notifications.js';
import { reminderOpen, type OwnerQuestion } from './telegram-reminders.js';
import { createHash, randomUUID } from 'node:crypto';
import type { Store } from '../core/store.js';
import { redact } from '../core/security.js';
import { splitTelegramText, type TelegramCard, type FormattedText } from './telegram-text.js';

export type TelegramDestination = { chatId: number; threadId?: number };
export interface DeliveryOptions {
  question?: OwnerQuestion;
  requestedMenu?: boolean;
  menuTopicGroupId?: string;
  reminder?: OwnerQuestion;
  groupId?: string;
  operation?: 'renameTopic' | 'reaction' | 'pin';
  reactionMessageId?: number;
  pinMessageId?: number;
  pin?: boolean;
  key?: string;
  replace?: boolean;
  order?: string;
  final?: boolean;
  notificationId?: string;
  deletePrevious?: { chatId: number; messageId: number };
  workspacePicker?: 'creation' | 'view';
}
type Delivery = {
  id: string;
  bot: string;
  ownerId?: number;
  destination: TelegramDestination;
  content: TelegramCard | FormattedText;
  options: DeliveryOptions;
  revision: number;
  createdAt: number;
  firstAttemptAt?: number;
  sentAt?: number;
  status: 'queued' | 'sending' | 'sent' | 'cancelled';
  attempts: number;
  nextAttemptAt: number;
  error?: string;
  messages: { id: number; fingerprint: string }[];
};
type Transport = {
  call<T>(method: string, body?: unknown, signal?: AbortSignal): Promise<T>;
  onCleanupError?: (error: unknown) => void;
};
type Lane = 'ordered' | 'menu';
const laneFor = (options: DeliveryOptions): Lane => (options.requestedMenu ? 'menu' : 'ordered');
const waitForTelegram = Symbol('wait for the shared Telegram retry deadline');
const prefix = 'telegram.delivery:';
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const isIndependent = ({ options }: Delivery) =>
  options.operation === 'reaction' || options.operation === 'pin';
function repositoryAddress(path: string) {
  if (isGitAddress(path)) {
    try {
      return parseGitSource(path).url;
    } catch {
      return undefined;
    }
  }
  return isAbsolute(path) ? resolve(path) : path;
}

function storedScope(scope: unknown) {
  try {
    return typeof scope === 'string' ? workspaceScope(scope) : undefined;
  } catch {
    return undefined;
  }
}

function selectedRepositoryMatches(
  path: string,
  scope: string | undefined,
  root: string,
  selectedScope: string,
) {
  const canonical = repositoryAddress(root);
  if (canonical && repositoryAddress(path) === canonical) return (scope ?? '') === selectedScope;
  if (!isAbsolute(path) || !isAbsolute(root)) return false;
  const directory = relative(resolve(root), resolve(path));
  return (
    !!directory &&
    !isAbsolute(directory) &&
    directory !== '..' &&
    !directory.startsWith('../') &&
    (scope ?? directory) === selectedScope
  );
}

function repositoryCardMatches(
  text: unknown,
  entities: unknown,
  path: string,
  scope: string,
  resolveDirectory?: (path: string) => string,
  historicalCompetition = false,
) {
  const repository = repositoryAddress(path);
  if (!repository || typeof text !== 'string' || typeof entities !== 'string') return false;
  const formatting = JSON.parse(entities) as { type: string; offset: number; length: number }[];
  return formatting.some(({ type, offset, length }) => {
    if (type !== 'code') return false;
    let displayedPath = text.slice(offset, offset + length).trim();
    // A delivered local path may have resolved to a different root when clicked.
    if (
      historicalCompetition &&
      isAbsolute(path) &&
      (isAbsolute(displayedPath) || displayedPath.startsWith('~/'))
    )
      return true;
    if (resolveDirectory && isAbsolute(path)) {
      try {
        displayedPath = resolveDirectory(displayedPath);
      } catch {
        return false;
      }
    }
    // Old override cards showed input.path alone, even for an explicit scope.
    return (
      repositoryAddress(displayedPath) === repository ||
      (!!scope &&
        (selectedRepositoryMatches(displayedPath, undefined, path, scope) ||
          repositoryAddress(displayedPath) === repositoryAddress(path + '/' + scope)))
    );
  });
}

export function sessionCreationResultKey(
  bot: string | number,
  owner: number | undefined,
  destination: TelegramDestination,
  choiceId: string,
) {
  return (
    'telegram.sessionCreate:' +
    JSON.stringify([bot, owner, destination.chatId, destination.threadId, choiceId])
  );
}

export function legacyCreationGoalKey(
  bot: string | number,
  owner: number,
  destination: TelegramDestination,
  workspaceId: string,
  deadline: string,
) {
  return (
    'telegram.legacyCreationGoal:' +
    JSON.stringify([bot, owner, destination.chatId, destination.threadId, workspaceId, deadline])
  );
}

export function deliveryStatus(result: unknown) {
  return (result as { status?: string })?.status ?? 'sent';
}

/** Durable, ordered delivery. Text for a running turn is replaced, not appended to a backlog. */
export class TelegramDelivery {
  private pending = new Map<string, Delivery>();
  private running = new Map<Lane, Promise<void>>();
  private wake = new Set<Lane>();
  private controllers = new Set<AbortController>();
  private timer?: NodeJS.Timeout;
  private stopped = false;
  private rateLimitUntil = 0;
  constructor(
    private store: Store,
    private api: Transport,
    private bot: string,
    private clock = Date.now,
  ) {
    for (const row of store.db
      .prepare("SELECT key,value FROM settings WHERE key LIKE 'telegram.delivery:%'")
      .all()) {
      const value = JSON.parse(String(row.value)) as Delivery;
      if (!value || value.bot !== bot || !['queued', 'sending'].includes(value.status)) continue;
      value.status = 'queued';
      if (this.promoteSessionChoice(value)) this.save(String(row.key), value);
      else this.pending.set(String(row.key), value);
    }
    this.rateLimitUntil = store.setting<number>(`telegram.deliveryLimit:${bot}`) ?? 0;
  }
  start() {
    if (this.timer) return;
    this.stopped = false;
    this.timer = setInterval(() => {
      void this.flush();
    }, 1000);
    this.timer.unref();
    void this.flush();
  }
  private save(key: string, value: Delivery) {
    this.store.setSetting(key, value);
    if (['queued', 'sending'].includes(value.status)) this.pending.set(key, value);
    else this.pending.delete(key);
  }
  private valid(value: Delivery) {
    if (value.options.reminder && !reminderOpen(this.store, value.options.reminder)) return false;
    // Older queued first mentions have only their notification key. Check it again on delivery or replay.
    const taskQuestion = value.options.key?.match(
      /^telegram:question:(\d+):([^:]+):(.+?)(?::reminder:\d+)?$/,
    );
    if (taskQuestion && !value.options.reminder) {
      const [, ownerId, taskId, request] = taskQuestion;
      const groupId =
        value.options.groupId ?? this.store.tasks().find((task) => task.id === taskId)?.groupId;
      if (
        Number(ownerId) !== value.ownerId ||
        !groupId ||
        !reminderOpen(this.store, { groupId, taskId, request })
      )
        return false;
    }
    const pair = this.store.setting<{ chatId: number; userId: number }>('telegram.pairing');
    const room = this.store.setting<{ chatId: number; ownerId: number }>('telegram.group');
    if (value.ownerId !== pair?.userId) return false;
    if (
      value.options.menuTopicGroupId &&
      !this.store.db
        .prepare(
          `SELECT 1 FROM telegram_topics
      WHERE group_id=? AND json_extract(data,'$.ownerId')=? AND json_extract(data,'$.chatId')=?
        AND json_extract(data,'$.threadId')=? LIMIT 1`,
        )
        .get(
          value.options.menuTopicGroupId,
          value.ownerId!,
          value.destination.chatId,
          value.destination.threadId ?? null,
        )
    )
      return false;
    return (
      !pair ||
      value.destination.chatId === pair.chatId ||
      (value.destination.chatId === room?.chatId && room.ownerId === pair.userId)
    );
  }
  replyReceipt(chatId: number, messageId: number, ownerId: number) {
    // Telegram message IDs are scoped to a chat. Only trust our own delivery receipt.
    return this.store.db
      .prepare(
        `SELECT json_extract(value,'$.options.groupId') AS groupId,
      json_extract(value,'$.options.key') AS deliveryKey, json_extract(value,'$.options.notificationId') AS notificationId, json_extract(value,'$.options.question') AS question, json_extract(value,'$.destination.threadId') AS threadId FROM settings
      WHERE key GLOB 'telegram.delivery:*' AND json_extract(value,'$.bot')=? AND json_extract(value,'$.ownerId')=?
        AND json_extract(value,'$.destination.chatId')=?
        AND EXISTS(SELECT 1 FROM json_each(settings.value,'$.messages') m WHERE json_extract(m.value,'$.id')=?) LIMIT 1`,
      )
      .get(this.bot, ownerId, chatId, messageId);
  }
  replySession(chatId: number, messageId: number, ownerId: number): string | undefined {
    const row = this.replyReceipt(chatId, messageId, ownerId);
    if (typeof row?.groupId === 'string') return row.groupId;
    // Receipts from older installs identify the task or turn in the delivery key.
    const key = String(row?.deliveryKey ?? '');
    const task = key.startsWith('telegram:question:' + ownerId + ':')
      ? key.split(':')[3]
      : undefined;
    if (task) return this.store.tasks().find((t) => t.id === task)?.groupId;
    if (key.startsWith('turn:')) {
      const job = this.store.db
        .prepare('SELECT group_id FROM daddy_jobs WHERE id=?')
        .get(key.slice(5));
      if (typeof job?.group_id === 'string') return job.group_id;
    }
  }
  private createDelivery(
    destination: TelegramDestination,
    content: Delivery['content'],
    options: DeliveryOptions,
  ): Delivery {
    return {
      id: randomUUID(),
      bot: this.bot,
      ownerId: this.store.setting<{ userId: number }>('telegram.pairing')?.userId,
      destination,
      content: structuredClone(content),
      options,
      revision: 1,
      createdAt: this.clock(),
      status: 'queued',
      attempts: 0,
      nextAttemptAt: this.clock(),
      messages: [],
    };
  }
  enqueueReaction(destination: TelegramDestination, messageId: number) {
    const key = prefix + digest([this.bot, 'reaction', destination.chatId, messageId]);
    if (this.pending.has(key) || this.store.setting<Delivery>(key)) return;
    this.save(
      key,
      this.createDelivery(
        destination,
        { text: '', entities: [] },
        {
          operation: 'reaction',
          reactionMessageId: messageId,
        },
      ),
    );
  }
  private enqueuePin(destination: TelegramDestination, messageId: number) {
    const key = prefix + digest([this.bot, 'pin', destination.chatId, messageId]);
    if (this.pending.has(key) || this.store.setting<Delivery>(key)) return;
    this.save(
      key,
      this.createDelivery(
        destination,
        { text: '', entities: [] },
        { operation: 'pin', pinMessageId: messageId },
      ),
    );
  }
  // Older task and job action IDs carry the chat and message but no bot or owner.
  // Use a receipt for this request first. Without one, require a single known identity.
  legacyTaskOwner(requestId: string): 'current' | 'other' | 'unknown' | 'conflict' {
    const owner = this.store.setting<{ userId: number }>('telegram.pairing')?.userId;
    if (owner === undefined) return 'unknown';
    const botId = this.store.setting<number>('telegram.botId');
    const identities = (key?: string) =>
      this.store.db
        .prepare(
          `SELECT DISTINCT
      json_extract(value,'$.bot') AS bot, json_extract(value,'$.ownerId') AS owner
      FROM settings WHERE key GLOB 'telegram.delivery:*' AND json_extract(value,'$.ownerId') IS NOT NULL
      AND (? IS NULL OR json_extract(value,'$.options.key')=?)`,
        )
        .all(key ?? null, key ?? null);
    const sameBot = (row: { bot?: unknown }) =>
      row.bot === this.bot ||
      (botId !== undefined && typeof row.bot === 'string' && row.bot.endsWith(':' + botId));
    const ours = (row: { bot?: unknown; owner?: unknown }) => sameBot(row) && row.owner === owner;
    const specific = identities(requestId);
    if (specific.length) {
      if (specific.every(ours)) return 'current';
      return specific.some(sameBot) ? 'conflict' : 'other';
    }
    const original = this.store.setting<{ bot: number; owner: number }>(
      'telegram.legacyQueueOwner',
    );
    if (original) {
      if (original.bot !== botId) return 'other';
      return original.owner === owner ? 'current' : 'conflict';
    }
    const known = identities();
    return known.length && known.every(ours) ? 'current' : 'unknown';
  }
  queuedTaskReceipts(destination: TelegramDestination, requestId: string) {
    const ownerId = this.store.setting<{ userId: number }>('telegram.pairing')?.userId;
    if (ownerId === undefined) return { current: undefined, other: [] };
    const botId = this.store.setting<number>('telegram.botId');
    const rows = this.store.db
      .prepare(
        `SELECT DISTINCT substr(button.value, 10) AS taskId,
         (json_extract(settings.value, '$.bot') = ?
           OR json_extract(settings.value, '$.bot') LIKE '%:' || ?) AS currentBot
       FROM settings, json_tree(settings.value, '$.content.buttons') AS button
       WHERE settings.key GLOB 'telegram.delivery:*'
         AND json_extract(settings.value, '$.ownerId') = ?
         AND json_extract(settings.value, '$.destination.chatId') = ?
         AND (COALESCE(json_extract(settings.value, '$.destination.threadId'), 0) = ?
           OR EXISTS (SELECT 1 FROM tasks JOIN telegram_topics
             ON telegram_topics.group_id=json_extract(tasks.data,'$.groupId')
             WHERE tasks.id=substr(button.value,10)
               AND json_extract(telegram_topics.data,'$.ownerId')=?
               AND json_extract(telegram_topics.data,'$.chatId')=json_extract(settings.value,'$.destination.chatId')
               AND json_extract(telegram_topics.data,'$.threadId')=json_extract(settings.value,'$.destination.threadId')))
         AND json_extract(settings.value, '$.options.key') = ?
         AND button.key = 'callback_data' AND button.value GLOB 'dad:task:*'`,
      )
      .all(
        this.bot,
        botId ?? null,
        ownerId,
        destination.chatId,
        destination.threadId ?? 0,
        ownerId,
        requestId,
      );
    const current = rows.filter((row) => row.currentBot);
    if (current.length > 1)
      throw new AppError(
        'ambiguous_queue_result',
        'Telegram receipts identify multiple tasks for the same command.',
      );
    return {
      current: current[0] && String(current[0].taskId),
      other: rows.filter((row) => row.currentBot === 0).map((row) => String(row.taskId)),
    };
  }

  hasCreationResetAfter(
    key: string,
    destination: TelegramDestination,
    created = Number.MAX_SAFE_INTEGER,
    existingGroupId?: string,
    beforeDelivery?: number,
  ) {
    // Older wizards cleared their input without a receipt when the user exited
    // to the session list. Its delivered menu can rule out a later group.
    return !!this.store.db
      .prepare(
        `SELECT 1 FROM settings AS delivery
      WHERE delivery.key GLOB 'telegram.delivery:*'
        AND delivery.rowid > (SELECT rowid FROM settings WHERE key=?)
        AND delivery.rowid < coalesce(?, 9223372036854775807)
        AND json_extract(delivery.value,'$.createdAt')<=?
        AND coalesce(json_extract(delivery.value,'$.options.workspacePicker'),'')<>'view'
        AND json_extract(delivery.value,'$.bot')=?
        AND json_extract(delivery.value,'$.ownerId')=?
        AND json_extract(delivery.value,'$.destination.chatId')=?
        AND coalesce(json_extract(delivery.value,'$.destination.threadId'),0)=?
        AND NOT EXISTS(SELECT 1 FROM json_each(delivery.value,'$.content.buttons') r,json_each(r.value) b
          WHERE json_extract(b.value,'$.callback_data')=?)
        AND EXISTS(SELECT 1 FROM json_each(delivery.value,'$.content.buttons') row,
          json_each(row.value) button
          WHERE json_extract(button.value,'$.callback_data')='dad:new'
             OR (json_extract(button.value,'$.callback_data') GLOB 'dad:new:*'
                 AND (json_extract(delivery.value,'$.options.workspacePicker')='creation'
                 OR (coalesce(json_extract(delivery.value,'$.options.requestedMenu'),0)=0
                 AND (EXISTS(SELECT 1 FROM settings AS choice
                   WHERE choice.key GLOB 'telegram.repo:*' AND choice.rowid>delivery.rowid
                     AND json_extract(choice.value,'$.creationExpiresAt') IS NOT NULL
                     AND unixepoch(json_extract(choice.value,'$.expiresAt'),'subsec')*1000-600000<=?
                     AND json_extract(choice.value,'$.ownerId')=json_extract(delivery.value,'$.ownerId')
                     AND json_extract(choice.value,'$.destination')=json_extract(delivery.value,'$.destination')
                     AND NOT EXISTS(SELECT 1 FROM settings AS preview,
                         json_each(preview.value,'$.content.buttons') pr,json_each(pr.value) pb
                       WHERE preview.key GLOB 'telegram.delivery:*'
                         AND preview.rowid>choice.rowid
                         AND json_extract(preview.value,'$.bot')=json_extract(delivery.value,'$.bot')
                         AND json_extract(preview.value,'$.ownerId')=json_extract(delivery.value,'$.ownerId')
                         AND json_extract(preview.value,'$.destination')=json_extract(delivery.value,'$.destination')
                         AND json_extract(preview.value,'$.options.requestedMenu')=1
                         AND json_extract(pb.value,'$.callback_data')=
                           'dad:repo:'||substr(choice.key,length('telegram.repo:')+1)||':use')
                     AND NOT EXISTS(SELECT 1 FROM settings AS next
                        WHERE next.key GLOB 'telegram.delivery:*' AND next.rowid BETWEEN delivery.rowid+1 AND choice.rowid-1
                          AND json_extract(next.value,'$.bot')=json_extract(delivery.value,'$.bot')
                          AND json_extract(next.value,'$.ownerId')=json_extract(delivery.value,'$.ownerId')
                          AND json_extract(next.value,'$.destination')=json_extract(delivery.value,'$.destination')
                          AND EXISTS(SELECT 1 FROM json_each(next.value,'$.content.buttons') r,json_each(r.value) b
                            WHERE json_extract(b.value,'$.callback_data') GLOB 'dad:new:*')))
                 OR NOT EXISTS(SELECT 1 FROM settings AS previous
                    WHERE previous.rowid=(
                      SELECT max(before.rowid) FROM settings AS before
                      WHERE before.key GLOB 'telegram.delivery:*' AND before.rowid<delivery.rowid
                        AND json_extract(before.value,'$.bot')=json_extract(delivery.value,'$.bot')
                        AND json_extract(before.value,'$.ownerId')=json_extract(delivery.value,'$.ownerId')
                        AND json_extract(before.value,'$.destination')=json_extract(delivery.value,'$.destination')
                        AND EXISTS(SELECT 1 FROM json_each(before.value,'$.content.buttons') br,
                          json_each(br.value) bb WHERE json_extract(bb.value,'$.callback_data') GLOB 'dad:new*'
                            OR json_extract(bb.value,'$.callback_data')='dad:workspaces'
                            OR json_extract(bb.value,'$.callback_data') GLOB 'dad:repo:*:use'))
                    AND EXISTS(SELECT 1 FROM json_each(previous.value,'$.content.buttons') r,json_each(r.value) b
                      WHERE json_extract(b.value,'$.callback_data')='dad:workspaces'
                        AND json_extract(b.value,'$.text') IN (?,?))))))))
      LIMIT 1`,
      )
      .get(
        key,
        beforeDelivery ?? null,
        created,
        this.bot,
        this.store.setting<{ userId: number }>('telegram.pairing')?.userId ?? 0,
        destination.chatId,
        destination.threadId ?? 0,
        existingGroupId ? 'dad:open:' + existingGroupId : null,
        created,
        translator('en')('Cancel'),
        translator('ru')('Cancel'),
      );
  }

  hasRenameChoiceAfter(
    key: string,
    destination: TelegramDestination,
    groupId: string,
    commandPrefix: string,
  ) {
    const owner = this.store.setting<{ userId: number }>('telegram.pairing')?.userId ?? 0;
    const committed = this.store.db
      .prepare(
        `SELECT 1 FROM settings AS invitation
      JOIN settings AS receipt ON receipt.rowid>invitation.rowid AND (
        receipt.key GLOB 'telegram.operationResult:*' OR (
          receipt.key GLOB 'telegram.delivery:*'
          AND json_extract(receipt.value,'$.bot')=json_extract(invitation.value,'$.bot')
          AND json_extract(receipt.value,'$.options.key') GLOB 'telegram.operationResult:*'))
      JOIN bot_receipts AS updateReceipt
        ON coalesce(json_extract(receipt.value,'$.options.key'),receipt.key)='telegram.operationResult:'||updateReceipt.id
      JOIN events AS rename ON rename.task_id=? AND rename.type='daddy.renamed'
        AND julianday(rename.at) BETWEEN julianday(json_extract(invitation.value,'$.createdAt')/1000.0,'unixepoch')
          AND julianday(updateReceipt.at)
      WHERE invitation.key GLOB 'telegram.delivery:*'
        AND invitation.rowid>(SELECT rowid FROM settings WHERE key=?)
        AND json_extract(invitation.value,'$.options.key') GLOB 'session-choice:*'
        AND json_extract(invitation.value,'$.bot')=?
        AND json_extract(invitation.value,'$.ownerId')=?
        AND json_extract(invitation.value,'$.destination.chatId')=?
        AND coalesce(json_extract(invitation.value,'$.destination.threadId'),0)=?
        AND json_extract(receipt.value,'$.ownerId')=json_extract(invitation.value,'$.ownerId')
        AND coalesce(json_extract(receipt.value,'$.destination.chatId'),json_extract(receipt.value,'$.chatId'))=json_extract(invitation.value,'$.destination.chatId')
        AND coalesce(json_extract(receipt.value,'$.destination.threadId'),json_extract(receipt.value,'$.threadId'),0)=coalesce(json_extract(invitation.value,'$.destination.threadId'),0)
        AND NOT EXISTS(SELECT 1 FROM settings AS command
          WHERE command.key GLOB ? AND json_extract(command.value,'$.groupId')=?
            AND command.rowid BETWEEN invitation.rowid+1 AND receipt.rowid-1)
      LIMIT 1`,
      )
      .get(
        groupId,
        key,
        this.bot,
        owner,
        destination.chatId,
        destination.threadId ?? 0,
        commandPrefix + '*',
        groupId,
      );
    if (committed) return true;
    const replies = this.store.db
      .prepare(
        `SELECT DISTINCT
        json_extract(reply.value,'$.content.text') AS text,
        json_extract(rename.data,'$.title') AS title
      FROM settings AS reply
      JOIN settings AS invitation
        ON invitation.key GLOB 'telegram.delivery:*'
        AND invitation.rowid < reply.rowid
        AND json_extract(invitation.value,'$.options.key') GLOB 'session-choice:*'
        AND json_extract(invitation.value,'$.destination')=json_extract(reply.value,'$.destination')
        AND json_extract(invitation.value,'$.bot')=json_extract(reply.value,'$.bot')
        AND json_extract(invitation.value,'$.ownerId')=json_extract(reply.value,'$.ownerId')
      JOIN events AS rename ON rename.task_id=? AND rename.type='daddy.renamed'
        AND julianday(rename.at) BETWEEN
          julianday(json_extract(invitation.value,'$.createdAt')/1000.0,'unixepoch')
          AND julianday(json_extract(reply.value,'$.createdAt')/1000.0,'unixepoch')

      WHERE reply.key GLOB 'telegram.delivery:*'
        AND reply.rowid > (SELECT rowid FROM settings WHERE key=?)
        AND json_extract(reply.value,'$.bot')=?
        AND json_extract(reply.value,'$.ownerId')=?
        AND json_extract(reply.value,'$.destination.chatId')=?
        AND coalesce(json_extract(reply.value,'$.destination.threadId'),0)=?
        AND NOT EXISTS(SELECT 1 FROM settings AS command
          WHERE command.key GLOB ? AND json_extract(command.value,'$.groupId')=?
            AND command.rowid BETWEEN invitation.rowid+1 AND reply.rowid-1)
      `,
      )
      .all(
        groupId,
        key,
        this.bot,
        this.store.setting<{ userId: number }>('telegram.pairing')?.userId ?? 0,
        destination.chatId,
        destination.threadId ?? 0,
        commandPrefix + '*',
        groupId,
      );
    return replies.some(
      ({ text, title }) =>
        typeof title === 'string' &&
        locales.some(
          (locale) => text === translator(locale)('Session renamed: {title}', { title }),
        ),
    );
  }

  private legacyCreationCards(destination: TelegramDestination, messageId: number) {
    return this.store.db
      .prepare(
        `SELECT DISTINCT delivery.key,
        json_extract(button.value,'$.callback_data') AS action,
        json_extract(message.value,'$.id') AS messageId,
        json_extract(delivery.value,'$.createdAt') AS createdAt,
        json_extract(delivery.value,'$.content.text') AS text,
        json_extract(delivery.value,'$.content.entities') AS entities
      FROM settings AS delivery, json_each(delivery.value,'$.messages') message,
        json_each(delivery.value,'$.content.buttons') row,
        json_each(row.value) button
      WHERE delivery.key GLOB 'telegram.delivery:*'
        AND json_extract(delivery.value,'$.bot')=?
        AND json_extract(delivery.value,'$.ownerId')=?
        AND json_extract(delivery.value,'$.destination.chatId')=?
        AND coalesce(json_extract(delivery.value,'$.destination.threadId'),0)=?
        AND json_extract(message.value,'$.id')>?
        AND json_extract(button.value,'$.callback_data') GLOB 'dad:repo:*:use'
        AND json_extract(button.value,'$.text') IN (?, ?)
      `,
      )
      .all(
        this.bot,
        this.store.setting<{ userId: number }>('telegram.pairing')?.userId ?? 0,
        destination.chatId,
        destination.threadId ?? 0,
        messageId,
        translator('en')('Start session'),
        translator('ru')('Start session'),
      );
  }

  legacyCreationCompleted(key: string, destination: TelegramDestination, competingFor: string) {
    // Match the whole wizard to an existing result. This can rule out a rival
    // wizard, but cannot establish which of its confirmation buttons was used.
    const owner = this.store.setting<{ userId: number }>('telegram.pairing')?.userId;
    if (owner === undefined) return false;
    const offer = this.store.db
      .prepare(
        `SELECT delivery.key, delivery.rowid, json_extract(delivery.value,'$.createdAt') AS createdAt
        FROM settings AS delivery
        WHERE delivery.key GLOB 'telegram.delivery:*'
          AND json_extract(delivery.value,'$.bot')=?
          AND json_extract(delivery.value,'$.ownerId')=?
          AND json_extract(delivery.value,'$.destination.chatId')=?
          AND coalesce(json_extract(delivery.value,'$.destination.threadId'),0)=?
          AND (delivery.key=? OR EXISTS (
            SELECT 1 FROM json_each(delivery.value,'$.content.buttons') row, json_each(row.value) button
            WHERE json_extract(button.value,'$.callback_data') GLOB 'dad:repo:*'
              AND 'telegram.repo:' || substr(json_extract(button.value,'$.callback_data'),10,
                instr(substr(json_extract(button.value,'$.callback_data'),10),':')-1)=?
          ))
        ORDER BY delivery.rowid LIMIT 1`,
      )
      .get(this.bot, owner, destination.chatId, destination.threadId ?? 0, key, key);
    if (!offer) return false;
    const results = this.store.db
      .prepare(
        `SELECT rowid, value FROM settings
        WHERE key GLOB 'telegram.delivery:*' AND rowid>?
          AND json_extract(value,'$.bot')=?
          AND json_extract(value,'$.ownerId')=?
          AND json_extract(value,'$.destination.chatId')=?
          AND coalesce(json_extract(value,'$.destination.threadId'),0)=?
          AND json_extract(value,'$.createdAt') BETWEEN ? AND ?
          AND (json_extract(value,'$.options.key') GLOB 'telegram:daddy-intro:*'
            OR EXISTS (SELECT 1 FROM json_each(settings.value,'$.content.buttons') row, json_each(row.value) button
              WHERE json_extract(button.value,'$.url') GLOB 'https://t.me/c/*'))`,
      )
      .all(
        Number(offer.rowid),
        this.bot,
        owner,
        destination.chatId,
        destination.threadId ?? 0,
        Number(offer.createdAt),
        Number(offer.createdAt) + 600000,
      );
    return results.some((row) => {
      const result = JSON.parse(String(row.value)) as Delivery;
      const intro = `telegram:daddy-intro:${destination.chatId}:`;
      let id: string | undefined;
      if (result.options.key?.startsWith(intro)) {
        id = result.options.key.slice(intro.length);
      } else if ('buttons' in result.content) {
        const link = result.content.buttons
          ?.flat()
          .find(
            ({ text, url }) =>
              url && locales.some((locale) => text === translator(locale)('Open session topic')),
          )?.url;
        const topic = link?.match(/^https:\/\/t\.me\/c\/(\d+)\/(\d+)$/);
        if (!topic || '-100' + topic[1] !== String(destination.chatId)) return false;
        id = this.store.db
          .prepare(
            `SELECT group_id FROM telegram_topics WHERE json_extract(data,'$.chatId')=?
            AND json_extract(data,'$.threadId')=? AND json_extract(data,'$.ownerId')=?`,
          )
          .get(destination.chatId, Number(topic[2]), owner)?.group_id as string | undefined;
      }
      if (!id || id === competingFor) return false;
      const group = this.store.db.prepare(`SELECT data FROM review_groups WHERE id=?`).get(id);
      if (!group) return false;
      const { createdAt, requirements } = JSON.parse(String(group.data)) as {
        createdAt: string;
        requirements: string;
      };
      const created = Date.parse(createdAt);
      if (created < Number(offer.createdAt) || created > result.createdAt) return false;
      if (
        !result.options.key?.startsWith(intro) &&
        !locales.some((locale) =>
          result.content.text.startsWith(
            translator(locale)('New session created: {title}', { title: '' }),
          ),
        )
      )
        return false;
      if (
        this.hasCreationResetAfter(
          String(offer.key),
          destination,
          result.createdAt,
          id,
          Number(row.rowid),
        )
      )
        return false;
      const first = this.store.messages(id).find(({ sender }) => sender === 'user');
      return (
        first?.text === requirements &&
        first?.origin?.channel === 'telegram' &&
        first.origin.chatId === destination.chatId &&
        first.origin.threadId === destination.threadId
      );
    });
  }

  hasLegacyCompetingCreation(
    destination: TelegramDestination,
    workspace: { id: string; path: string; scope: string },
    groupId: string,
    createdAt: number,
    goal: string,
    botIdentity: string | number,
  ) {
    const cards = this.store.db
      .prepare(
        `SELECT DISTINCT delivery.key,
        json_extract(delivery.value,'$.destination.chatId') AS chatId,
        json_extract(delivery.value,'$.destination.threadId') AS threadId,
        json_extract(delivery.value,'$.content.text') AS text,
        json_extract(delivery.value,'$.content.entities') AS entities,
        json_extract(delivery.value,'$.createdAt') AS offeredAt,
        json_extract(choice.value,'$.creationExpiresAt') AS deadline,
        json_extract(choice.value,'$.workspace.id') AS workspaceId,
        (SELECT json_extract(sibling.value,'$.workspace.id')
          FROM json_each(delivery.value,'$.content.buttons') siblingRow,
            json_each(siblingRow.value) siblingButton
          JOIN settings AS sibling ON sibling.key='telegram.repo:'||
            substr(json_extract(siblingButton.value,'$.callback_data'),10,
              length(json_extract(siblingButton.value,'$.callback_data'))-16)
          WHERE json_extract(siblingButton.value,'$.callback_data') GLOB 'dad:repo:*:browse'
            AND json_extract(sibling.value,'$.destination.chatId')=json_extract(delivery.value,'$.destination.chatId')
            AND coalesce(json_extract(sibling.value,'$.destination.threadId'),0)=
                coalesce(json_extract(delivery.value,'$.destination.threadId'),0)
            AND json_extract(sibling.value,'$.ownerId')=json_extract(delivery.value,'$.ownerId')
            AND json_extract(sibling.value,'$.creationExpiresAt') IS NOT NULL
          LIMIT 1) AS siblingWorkspaceId,
        json_extract(choice.value,'$.input.path') AS inputPath,
        substr(json_extract(button.value,'$.callback_data'),10,length(json_extract(button.value,'$.callback_data'))-13) AS choiceId,
        CASE WHEN choice.value<>'null' THEN coalesce(json_extract(choice.value,'$.input.scope'),
          CASE
            WHEN json_extract(choice.value,'$.input.path') IS NULL THEN json_extract(choice.value,'$.workspace.scope')
            WHEN json_extract(choice.value,'$.input.path') NOT GLOB '/*'
              AND json_extract(choice.value,'$.input.path') NOT GLOB '~/*' THEN ''
          END)
        END AS selectedScope
      FROM settings AS delivery, json_each(delivery.value,'$.content.buttons') row,
        json_each(row.value) button
        LEFT JOIN settings AS choice ON choice.key='telegram.repo:'||
          substr(json_extract(button.value,'$.callback_data'),10,length(json_extract(button.value,'$.callback_data'))-13)
      WHERE delivery.key GLOB 'telegram.delivery:*'
        AND json_extract(delivery.value,'$.bot')=?
        AND json_extract(delivery.value,'$.ownerId')=?
        AND (json_extract(delivery.value,'$.destination.chatId')<>?
          OR coalesce(json_extract(delivery.value,'$.destination.threadId'),0)<>?)
        AND json_extract(delivery.value,'$.createdAt') BETWEEN ? AND ?
        AND json_extract(button.value,'$.callback_data') GLOB 'dad:repo:*:use'
        AND json_extract(button.value,'$.text') IN (?, ?)
      `,
      )
      .all(
        this.bot,
        this.store.setting<{ userId: number }>('telegram.pairing')?.userId ?? 0,
        destination.chatId,
        destination.threadId ?? 0,
        createdAt - 600000,
        createdAt,
        translator('en')('Start session'),
        translator('ru')('Start session'),
      );
    const owner = this.store.setting<{ userId: number }>('telegram.pairing')?.userId;
    if (owner === undefined) return false;
    return cards.some(
      ({
        key,
        chatId,
        threadId,
        text,
        entities,
        selectedScope,
        offeredAt,
        deadline,
        workspaceId,
        siblingWorkspaceId,
        inputPath,
        choiceId,
      }) => {
        const competing = {
          chatId: Number(chatId),
          threadId: typeof threadId === 'number' ? threadId : undefined,
        };
        // Main clears the accepted button but other actions from that same
        // card still identify its workspace. They do not prove acceptance.
        const offeredWorkspaceId = workspaceId ?? siblingWorkspaceId;
        if (typeof offeredWorkspaceId === 'string' && offeredWorkspaceId !== workspace.id)
          return false;
        if (this.legacyCreationCompleted(String(key), competing, groupId)) return false;
        if (
          this.store.setting(
            sessionCreationResultKey(botIdentity, owner, competing, String(choiceId)),
          )
        )
          return false;
        if (typeof workspaceId === 'string' && typeof deadline === 'string') {
          const acceptedGoal = this.store.setting<string>(
            legacyCreationGoalKey(botIdentity, owner, competing, workspaceId, deadline),
          );
          if (acceptedGoal !== undefined && acceptedGoal !== goal) return false;
        }
        const pending = this.store.setting<{ id?: string; expiresAt: string; text?: string }>(
          'telegram.newSession:' + owner + ':' + competing.chatId + ':' + (competing.threadId ?? 0),
        );
        // Only a wizard that was active when the card was offered and the group
        // was created can explain the historical goal of this choice.
        const expires = Date.parse(pending?.expiresAt ?? '');
        if (
          pending &&
          !pending.id &&
          (deadline == null || deadline === pending.expiresAt) &&
          expires >= createdAt &&
          expires - 600000 <= Number(offeredAt) &&
          (pending.text?.trim() ?? '') !== goal
        )
          return false;
        return (
          (selectedScope == null || storedScope(selectedScope) === workspace.scope) &&
          repositoryCardMatches(
            text,
            entities,
            workspace.path,
            workspace.scope,
            undefined,
            workspaceId == null || typeof inputPath === 'string',
          ) &&
          !this.hasCreationResetAfter(String(key), competing, createdAt, groupId)
        );
      },
    );
  }

  legacyCommittedCreation(
    destination: TelegramDestination,
    choiceId: string,
    cardMessageId: number,
    acceptedPrivateConfirmation: boolean,
    botIdentity: string | number,
    resolveDirectory: (path: string) => string,
  ) {
    // A delivery describes the choice offered to the owner. The first message
    // describes the session created, but carries no ID of the old confirmation.
    if (!acceptedPrivateConfirmation) return;
    const cards = this.legacyCreationCards(destination, cardMessageId - 1).filter(
      ({ action, messageId }) =>
        action === 'dad:repo:' + choiceId + ':use' && messageId === cardMessageId,
    );
    if (!cards.length) return;
    const candidates = this.store.db
      .prepare(
        `SELECT groups.id, first.rowid IS NULL AS unfinished,
      json_extract(groups.data,'$.workspaceId') AS workspaceId,
      json_extract(groups.data,'$.workspace.repoPath') AS path,
      json_extract(groups.data,'$.workspace.scope') AS scope,
      json_extract(groups.data,'$.createdAt') AS createdAt,
      json_extract(groups.data,'$.requirements') AS goal
      FROM review_groups AS groups
      LEFT JOIN messages AS first ON first.rowid=(
        SELECT min(message.rowid) FROM messages AS message
        WHERE message.task_id=groups.id AND json_extract(message.data,'$.sender')='user')
      WHERE NOT EXISTS(SELECT 1 FROM settings AS result
        WHERE (result.key GLOB 'telegram.sessionCreate:*' AND result.value=json_quote(groups.id))
           OR (result.key GLOB 'daddy.create:*' AND json_extract(result.value,'$.groupId')=groups.id))
        AND ((first.rowid IS NULL AND json_extract(groups.data,'$.requirements')<>'')
        OR (json_extract(first.data,'$.text')=json_extract(groups.data,'$.requirements')
        AND json_extract(first.data,'$.origin.channel')='telegram'
        AND json_extract(first.data,'$.origin.chatId')=?
        AND coalesce(json_extract(first.data,'$.origin.threadId'),0)=?))
      `,
      )
      .all(destination.chatId, destination.threadId ?? 0)
      .filter(
        ({ id, path, scope, createdAt }) =>
          typeof path === 'string' &&
          typeof createdAt === 'string' &&
          cards.some(
            (card) =>
              Date.parse(createdAt) >= Number(card.createdAt) &&
              Date.parse(createdAt) <= Number(card.createdAt) + 600000 &&
              repositoryCardMatches(
                card.text,
                card.entities,
                path,
                String(scope ?? ''),
                resolveDirectory,
              ) &&
              !this.hasCreationResetAfter(
                String(card.key),
                destination,
                Date.parse(createdAt),
                String(id),
              ),
          ),
      );
    if (candidates.length !== 1) return;
    const candidate = candidates[0];
    if (
      candidate.unfinished &&
      this.hasLegacyCompetingCreation(
        destination,
        {
          id: String(candidate.workspaceId),
          path: String(candidate.path),
          scope: String(candidate.scope ?? ''),
        },
        String(candidate.id),
        Date.parse(String(candidate.createdAt)),
        String(candidate.goal ?? ''),
        botIdentity,
      )
    )
      return;
    return String(candidate.id);
  }

  legacyCreationInputSeen(
    destination: TelegramDestination,
    messageId: number,
    text: string,
    resultPrefix: string,
    botIdentity: string | number,
  ) {
    // Look up confirmation cards in this route first. A current message ID is
    // above their message IDs, so regular chat never reads other histories.
    const cards = this.legacyCreationCards(destination, messageId);
    if (!cards.length) return false;
    const owner = this.store.setting<{ userId: number }>('telegram.pairing')?.userId;
    const route =
      'telegram.newSession:' + owner + ':' + destination.chatId + ':' + (destination.threadId ?? 0);
    const interrupted = this.store.setting(route) === null;
    const origin = this.store.db
      .prepare(
        `SELECT groups.id,
        json_extract(groups.data,'$.workspace.repoPath') AS path,
        json_extract(groups.data,'$.workspace.scope') AS scope,
        json_extract(groups.data,'$.createdAt') AS createdAt, first.rowid IS NULL AS unfinished
      FROM review_groups AS groups
      LEFT JOIN messages AS first ON first.rowid=(SELECT min(message.rowid) FROM messages AS message
        WHERE message.task_id=groups.id AND json_extract(message.data,'$.sender')='user')
      WHERE json_extract(groups.data,'$.requirements')=?
        AND ((first.rowid IS NULL AND ?=1) OR (
          json_extract(first.data,'$.text')=?
          AND json_extract(first.data,'$.origin.channel')='telegram'
          AND json_extract(first.data,'$.origin.chatId')=?
          AND coalesce(json_extract(first.data,'$.origin.threadId'),0)=?))
      `,
      )
      .all(text, interrupted ? 1 : 0, text, destination.chatId, destination.threadId ?? 0);
    return cards.some(({ key, action, createdAt, text: cardText, entities, messageId: cardId }) => {
      const choiceId = String(action).slice('dad:repo:'.length, -':use'.length);
      const recorded = this.store.setting<string>(
        resultPrefix + JSON.stringify(choiceId).slice(1) + ']',
      );
      if (recorded) return origin.some(({ id }) => id === recorded);
      // A legacy confirmation stays in SQLite until its result is sent. The
      // first committed message can identify the result before that delivery.
      const legacyChoice = this.store.setting<{
        creationId?: string;
        input?: { path?: string; scope?: string };
        workspace?: { scope?: string };
        groupId?: string;
        creationExpiresAt?: string;
        ownerId: number;
        destination: TelegramDestination;
      }>('telegram.repo:' + choiceId);
      const acceptedBeforeDelivery =
        legacyChoice &&
        !legacyChoice.groupId &&
        !legacyChoice.creationId &&
        !!legacyChoice.creationExpiresAt &&
        legacyChoice.ownerId ===
          this.store.setting<{ userId: number }>('telegram.pairing')?.userId &&
        legacyChoice.destination.chatId === destination.chatId &&
        legacyChoice.destination.threadId === destination.threadId;
      if (legacyChoice && !acceptedBeforeDelivery) return false;
      const pair = this.store.setting<{ chatId: number }>('telegram.pairing');
      const legacyInterrupted = interrupted && !legacyChoice;
      const selectionPrefix =
        'telegram.selectionCallback:' +
        JSON.stringify([
          botIdentity,
          owner,
          destination.chatId,
          destination.threadId,
          cardId,
        ]).slice(0, -1) +
        ',';
      const selectedBeforeCleanup =
        legacyInterrupted &&
        pair?.chatId === destination.chatId &&
        this.store.db
          .prepare("SELECT 1 FROM settings WHERE substr(key,1,?)=? AND value='true' LIMIT 1")
          .get(selectionPrefix.length, selectionPrefix);
      const candidates = origin.filter(({ id, path, scope, createdAt: groupTime, unfinished }) => {
        if (typeof path !== 'string' || typeof groupTime !== 'string') return false;
        if (legacyChoice) {
          const selectedScope =
            legacyChoice.input?.scope ??
            (legacyChoice.input?.path ? '' : (legacyChoice.workspace?.scope ?? ''));
          if (storedScope(selectedScope) !== scope) return false;
        }
        const created = Date.parse(groupTime);
        return (
          created >= Number(createdAt) &&
          created <= Number(createdAt) + 600000 &&
          repositoryCardMatches(cardText, entities, path, String(scope ?? '')) &&
          typeof id === 'string' &&
          (acceptedBeforeDelivery ||
            (unfinished &&
              legacyInterrupted &&
              (pair?.chatId !== destination.chatId || selectedBeforeCleanup)) ||
            (!unfinished && !this.hasCreationResetAfter(String(key), destination, created, id)))
        );
      });
      // A repeat may wait for its confirmation without claiming an unfinished
      // group. Only the confirmation path may resolve an ambiguous group ID.
      return candidates.some(({ unfinished }) => unfinished === 1) || candidates.length === 1;
    });
  }

  legacyCreationInputBounds(
    destination: TelegramDestination,
    request: string | undefined,
    deadline: string,
    inputPrefix: string,
  ) {
    // Pre-3b21299b cards have no request ID. Their input deadline and
    // the scoped choice saved by /repo identify the last picker for the request.
    const row = this.store.db
      .prepare(
        `WITH pickers AS (
      SELECT delivery.rowid, delivery.value, max(json_extract(part.value,'$.id')) AS id
      FROM settings AS delivery, json_each(delivery.value,'$.messages') part
      WHERE delivery.key GLOB 'telegram.delivery:*'
        AND json_extract(delivery.value,'$.bot')=?
        AND json_extract(delivery.value,'$.ownerId')=?
        AND json_extract(delivery.value,'$.destination.chatId')=?
        AND coalesce(json_extract(delivery.value,'$.destination.threadId'),0)=?
        AND coalesce(json_extract(delivery.value,'$.options.requestedMenu'),0)=0
        AND coalesce(json_extract(delivery.value,'$.options.workspacePicker'),'')<>'view'
        AND EXISTS(SELECT 1 FROM json_each(delivery.value,'$.content.buttons') r,json_each(r.value) b
          WHERE json_extract(b.value,'$.callback_data') GLOB 'dad:new:*')
      GROUP BY delivery.rowid
    ), current_picker AS (
      SELECT pickers.rowid, pickers.id, pickers.value FROM pickers
      WHERE (? IS NOT NULL AND EXISTS(
          SELECT 1 FROM json_each(pickers.value,'$.content.buttons') r,json_each(r.value) b
          WHERE json_extract(b.value,'$.callback_data') GLOB ?))
         OR (? IS NULL
          AND json_extract(pickers.value,'$.createdAt')>=?
          AND pickers.rowid<(
            SELECT max(choice.rowid) FROM settings AS choice
            WHERE choice.key GLOB 'telegram.repo:*'
              AND json_extract(choice.value,'$.creationExpiresAt')=?
              AND json_extract(choice.value,'$.ownerId')=json_extract(pickers.value,'$.ownerId')
              AND json_extract(choice.value,'$.destination')=json_extract(pickers.value,'$.destination')))
      ORDER BY CASE WHEN ? IS NULL THEN -pickers.rowid ELSE pickers.rowid END LIMIT 1
    ), command_picker AS (
      SELECT pickers.rowid, pickers.id, pickers.value FROM pickers JOIN current_picker
        ON pickers.rowid<current_picker.rowid
      WHERE json_extract(pickers.value,'$.options.key') GLOB 'session-creation-picker:*'
      ORDER BY pickers.rowid DESC LIMIT 1
    )
    , button_home AS (
      SELECT home.rowid, max(json_extract(part.value,'$.id')) AS id
      FROM settings AS home, json_each(home.value,'$.messages') part
      JOIN current_picker ON home.rowid<current_picker.rowid
      WHERE NOT EXISTS(SELECT 1 FROM command_picker)
        AND home.key GLOB 'telegram.delivery:*'
        AND json_extract(home.value,'$.bot')=json_extract(current_picker.value,'$.bot')
        AND json_extract(home.value,'$.ownerId')=json_extract(current_picker.value,'$.ownerId')
        AND json_extract(home.value,'$.destination')=json_extract(current_picker.value,'$.destination')
        AND EXISTS(SELECT 1 FROM json_each(home.value,'$.content.buttons') r,json_each(r.value) b
          WHERE json_extract(b.value,'$.callback_data')='dad:new')
      GROUP BY home.rowid ORDER BY home.rowid DESC LIMIT 1
    )
    SELECT current_picker.id AS ceiling,
      (SELECT max(pickers.id) FROM pickers WHERE pickers.rowid<current_picker.rowid) AS floor,
      (SELECT count(*) FROM pickers
        WHERE pickers.rowid BETWEEN command_picker.rowid+1 AND current_picker.rowid) AS count,
      command_picker.id AS commandCard,
      button_home.id AS buttonCard,
      (SELECT count(*)-1 FROM pickers WHERE pickers.rowid BETWEEN button_home.rowid+1 AND current_picker.rowid) AS buttonCount,
      (SELECT CAST(substr(input.key,length(?)+1) AS INTEGER) FROM settings AS input
        WHERE substr(input.key,1,length(?))=?
          AND input.value=json_quote(substr(json_extract(command_picker.value,'$.options.key'),25))
        LIMIT 1) AS commandInput
    FROM current_picker LEFT JOIN command_picker ON true LEFT JOIN button_home ON true`,
      )
      .get(
        this.bot,
        this.store.setting<{ userId: number }>('telegram.pairing')?.userId ?? 0,
        destination.chatId,
        destination.threadId ?? 0,
        request ?? null,
        'dad:new:*:' + request,
        request ?? null,
        Date.parse(deadline) - 600000,
        deadline,
        request ?? null,
        inputPrefix,
        inputPrefix,
        inputPrefix,
      );
    let inferredFloor = 0;
    if (typeof row?.commandCard === 'number' || typeof row?.buttonCard === 'number') {
      const first =
        typeof row.commandInput === 'number' && row.commandInput > 0
          ? row.commandInput
          : Number(row.commandCard ?? row.buttonCard);
      const accepted = Number(row.commandCard ? row.count : row.buttonCount);
      const outgoing = new Set(
        this.store.db
          .prepare(
            `SELECT DISTINCT json_extract(part.value,'$.id') AS id
        FROM settings AS delivery,json_each(delivery.value,'$.messages') part
        WHERE delivery.key GLOB 'telegram.delivery:*'
          AND json_extract(delivery.value,'$.bot')=?
          AND json_extract(delivery.value,'$.ownerId')=?
          AND json_extract(delivery.value,'$.destination.chatId')=?
          AND json_extract(part.value,'$.id') BETWEEN ? AND ?`,
          )
          .all(
            this.bot,
            this.store.setting<{ userId: number }>('telegram.pairing')?.userId ?? 0,
            destination.chatId,
            first + 1,
            Number(row.ceiling),
          )
          .map(({ id }) => Number(id)),
      );
      inferredFloor = first;
      for (let remaining = accepted; remaining > 0; remaining--) {
        do {
          inferredFloor++;
        } while (outgoing.has(inferredFloor));
      }
    }
    return {
      floor:
        inferredFloor ||
        (typeof row?.floor === 'number' &&
        typeof row.ceiling === 'number' &&
        row.ceiling > row.floor + 1
          ? row.floor
          : 0),
      ceiling: typeof row?.ceiling === 'number' ? row.ceiling : 0,
    };
  }

  hasSessionBoardAfter(
    key: string,
    destination: TelegramDestination,
    groupId: string,
    options?: { commandPrefix: string },
  ) {
    return !!this.store.db
      .prepare(
        `SELECT 1 FROM settings AS delivery
      WHERE delivery.key GLOB 'telegram.delivery:*'
        AND delivery.rowid > (SELECT rowid FROM settings WHERE key=?)
        AND json_extract(delivery.value,'$.bot')=?
        AND json_extract(delivery.value,'$.ownerId')=?
        AND json_extract(delivery.value,'$.destination.chatId')=?
        AND coalesce(json_extract(delivery.value,'$.destination.threadId'),0)=?
        AND json_extract(delivery.value,'$.status') IN ('queued','sending','sent')
        AND EXISTS(SELECT 1 FROM json_each(delivery.value,'$.content.buttons') row,
          json_each(row.value) button WHERE json_extract(button.value,'$.callback_data')=?)
        AND EXISTS(SELECT 1 FROM json_each(delivery.value,'$.content.buttons') row,
          json_each(row.value) button WHERE json_extract(button.value,'$.callback_data')=?)
        AND (?=0 OR EXISTS(SELECT 1 FROM settings AS menu, json_each(menu.value,'$.content.buttons') row,
          json_each(row.value) button
          WHERE menu.key GLOB 'telegram.delivery:*'
            AND menu.rowid < delivery.rowid
            AND json_extract(menu.value,'$.bot')=json_extract(delivery.value,'$.bot')
            AND json_extract(menu.value,'$.ownerId')=json_extract(delivery.value,'$.ownerId')
            AND json_extract(menu.value,'$.destination')=json_extract(delivery.value,'$.destination')
            AND json_extract(menu.value,'$.status')='sent'
            AND json_extract(button.value,'$.callback_data')=?
            AND json_extract(button.value,'$.text') NOT LIKE '✓ %')
          AND NOT EXISTS(SELECT 1 FROM settings AS command
            WHERE command.key GLOB ? AND json_extract(command.value,'$.groupId')=?
              AND command.rowid BETWEEN (SELECT rowid FROM settings WHERE key=?)+1 AND delivery.rowid-1
              AND NOT EXISTS(SELECT 1 FROM settings AS earlier
                WHERE earlier.key GLOB 'telegram.delivery:*'
                  AND earlier.rowid BETWEEN command.rowid+1 AND delivery.rowid-1
                  AND json_extract(earlier.value,'$.bot')=json_extract(delivery.value,'$.bot')
                  AND json_extract(earlier.value,'$.ownerId')=json_extract(delivery.value,'$.ownerId')
                  AND json_extract(earlier.value,'$.destination')=json_extract(delivery.value,'$.destination')
                  AND (EXISTS(SELECT 1 FROM json_each(earlier.value,'$.content.buttons') r,json_each(r.value) b
                    WHERE json_extract(b.value,'$.callback_data')=?)
                    OR instr(json_extract(earlier.value,'$.content.text'),?)=1
                    OR instr(json_extract(earlier.value,'$.content.text'),?)=1)))
          AND NOT EXISTS(SELECT 1 FROM events AS change
            WHERE change.task_id=? AND change.type IN ('daddy.paused','daddy.resumed')
              AND julianday(change.at)<=julianday(json_extract(delivery.value,'$.createdAt')/1000.0,'unixepoch')
              AND EXISTS(SELECT 1 FROM settings AS source,
                json_each(source.value,'$.content.buttons') sourceRow,
                json_each(sourceRow.value) sourceButton
                LEFT JOIN bot_actions AS action ON 'dad:a:'||action.id=json_extract(sourceButton.value,'$.callback_data')
                WHERE source.key GLOB 'telegram.delivery:*' AND source.rowid<delivery.rowid
                  AND json_extract(source.value,'$.bot')=json_extract(delivery.value,'$.bot')
                  AND json_extract(source.value,'$.ownerId')=json_extract(delivery.value,'$.ownerId')
                  AND json_extract(source.value,'$.destination')=json_extract(delivery.value,'$.destination')
                  AND ((action.consumed=1 AND json_extract(action.data,'$.groupId')=change.task_id
                    AND json_extract(action.data,'$.data')=
                      (CASE change.type WHEN 'daddy.paused' THEN 'dad:pause:' ELSE 'dad:resume:' END)||change.task_id)
                    OR (action.id IS NULL AND json_extract(sourceButton.value,'$.callback_data') GLOB 'dad:a:*'
                      AND EXISTS(SELECT 1 FROM json_each(source.value,'$.content.buttons') br,
                        json_each(br.value) bb
                        WHERE json_extract(bb.value,'$.callback_data')='dad:settings:'||change.task_id)
                      AND json_extract(sourceButton.value,'$.text') IN (
                        CASE change.type WHEN 'daddy.paused' THEN 'Pause' ELSE 'Resume' END,
                        CASE change.type WHEN 'daddy.paused' THEN 'Пауза' ELSE 'Продолжить' END)))
                  AND julianday(json_extract(source.value,'$.createdAt')/1000.0,'unixepoch')<=julianday(change.at)
                  AND NOT EXISTS(SELECT 1 FROM settings AS middle
                    WHERE middle.key GLOB 'telegram.delivery:*' AND middle.rowid BETWEEN source.rowid+1 AND delivery.rowid-1
                      AND json_extract(middle.value,'$.destination')=json_extract(delivery.value,'$.destination')
                      AND json_extract(middle.value,'$.bot')=json_extract(delivery.value,'$.bot')
                      AND json_extract(middle.value,'$.ownerId')=json_extract(delivery.value,'$.ownerId')
                      AND EXISTS(SELECT 1 FROM json_each(middle.value,'$.content.buttons') r,json_each(r.value) b
                        WHERE json_extract(b.value,'$.callback_data')='dad:settings:'||change.task_id)))))
      LIMIT 1`,
      )
      .get(
        key,
        this.bot,
        this.store.setting<{ userId: number }>('telegram.pairing')?.userId ?? 0,
        destination.chatId,
        destination.threadId ?? 0,
        'dad:settings:' + groupId,
        'dad:home',
        options ? 1 : 0,
        'dad:open:' + groupId,
        (options?.commandPrefix ?? '') + '*',
        groupId,
        key,
        'dad:settings:' + groupId,
        translator('en')('Session renamed: {title}', { title: '' }).trimEnd(),
        translator('ru')('Session renamed: {title}', { title: '' }).trimEnd(),
        groupId,
      );
  }

  private promoteSessionChoice(value: Delivery) {
    if (!value.options.key?.startsWith('session-choice:') || value.options.requestedMenu)
      return false;
    value.options.requestedMenu = true;
    return true;
  }
  resumeMenu(destination: TelegramDestination, key: string) {
    const id = this.deliveryKey(destination, key);
    const pending = this.pending.get(id);
    if (pending?.status === 'queued') {
      if (this.promoteSessionChoice(pending)) this.save(id, pending);
      const lane = laneFor(pending.options);
      if (this.running.has(lane)) this.wake.add(lane);
      else void this.flushLane(lane, 10);
    }
    const stored = this.store.setting<Delivery>(id);
    return !!stored && stored.status !== 'cancelled';
  }

  private deliveryKey({ chatId, threadId }: TelegramDestination, key: string) {
    return prefix + digest([this.bot, { chatId, threadId }, key]);
  }

  async send(
    destination: TelegramDestination,
    content: TelegramCard | FormattedText,
    options: DeliveryOptions = {},
  ) {
    destination = {
      chatId: destination.chatId,
      ...(destination.threadId === undefined ? {} : { threadId: destination.threadId }),
    };
    const key = this.deliveryKey(destination, options.key ?? randomUUID());
    let value = this.pending.get(key) ?? this.store.setting<Delivery>(key);
    if (value) {
      if (
        (value.options.final && !options.final) ||
        (options.order && value.options.order && options.order < value.options.order)
      )
        return { status: 'superseded', deliveryId: value.id };
      if (!options.replace)
        return { status: value.status === 'sent' ? 'sent' : 'queued', deliveryId: value.id };
      if (
        digest([value.content, value.options.final, value.options.pin]) ===
        digest([content, options.final, options.pin])
      )
        return { status: value.status === 'sent' ? 'sent' : 'queued', deliveryId: value.id };
      if (
        value.options.notificationId &&
        value.options.notificationId !== options.notificationId &&
        value.status !== 'sent'
      )
        this.store.db
          .prepare("UPDATE notifications SET status='superseded' WHERE id=?")
          .run(value.options.notificationId);
      value.content = structuredClone(content);
      value.options = {
        ...options,
        requestedMenu: value.options.requestedMenu,
        menuTopicGroupId: value.options.menuTopicGroupId,
        deletePrevious: value.options.deletePrevious ?? options.deletePrevious,
      };
      value.revision++;
      value.status = 'queued';
      value.nextAttemptAt = this.clock();
    } else value = this.createDelivery(destination, content, options);
    this.save(key, value);
    const lane = laneFor(value.options);
    // A new reply can wake earlier entries in its own stream without retrying unrelated agent output.
    for (const [otherKey, other] of this.pending)
      if (
        laneFor(other.options) === lane &&
        !isIndependent(other) &&
        digest(other.destination) === digest(destination) &&
        other.status === 'queued'
      ) {
        other.nextAttemptAt = this.clock();
        this.save(otherKey, other);
      }
    if (!this.stopped) {
      const active = this.running.get(lane);
      if (active) this.wake.add(lane);
      else {
        const sending = this.flushLane(lane, 1);
        // A menu request is acknowledged once its response is durable. Polling can accept the next update.
        if (lane === 'ordered') await sending;
      }
    }
    return {
      status: value.status === 'sent' ? 'sent' : 'queued',
      deliveryId: value.id,
      message_id: value.messages.at(-1)?.id,
    };
  }
  status() {
    const values = [...this.pending.values()];
    return {
      pending: values.length,
      nextAttemptAt: values.length
        ? new Date(
            Math.max(this.rateLimitUntil, Math.min(...values.map((v) => v.nextAttemptAt))),
          ).toISOString()
        : null,
      error: values.find((value) => value.error)?.error ?? null,
    };
  }
  private noticeChunk(value: Delivery, chunk: FormattedText) {
    const id = value.options.notificationId;
    if (!id || !/^telegram:(question|dialog):/.test(id)) return chunk;
    const stopped =
      id.startsWith('telegram:question:') && /:(review-limit|architecture-stop):/.test(id);
    if (!stopped && notificationPreferences(this.store).mentionOwner !== false) return chunk;
    const owner = chunk.entities.find(
      (e) => e.offset === 0 && e.type === 'text_link' && e.url === `tg://user?id=${value.ownerId}`,
    );
    if (!owner || !chunk.text.startsWith(' · ', owner.length)) return chunk;
    // Keep already confirmed chunk boundaries, including after a flood wait or restart.
    const start = owner.length + ' · '.length;
    return {
      text: chunk.text.slice(start),
      entities: chunk.entities
        .filter((e) => e.offset >= start)
        .map((e) => ({ ...e, offset: e.offset - start })),
    };
  }
  async flush(limit = 10) {
    await Promise.all([this.flushLane('ordered', limit), this.flushLane('menu', limit)]);
  }
  private flushLane(lane: Lane, limit: number): Promise<void> {
    const active = this.running.get(lane);
    if (active) return active;
    if (this.stopped || !this.pending.size) return Promise.resolve();
    const sending = Promise.resolve()
      .then(async () => {
        const attempted = new Set<string>();
        for (let i = 0; i < limit && !this.stopped; ++i) {
          if (this.clock() < this.rateLimitUntil) break;
          const seen = new Set<string>();
          const ready = [...this.pending.entries()]
            .filter(([, value]) => laneFor(value.options) === lane)
            .sort(
              (a, b) =>
                Number(a[1].options.operation === 'pin') -
                  Number(b[1].options.operation === 'pin') || a[1].createdAt - b[1].createdAt,
            )
            .find(([key, value]) => {
              const route = isIndependent(value) ? key : digest(value.destination);
              if (seen.has(route)) return false;
              seen.add(route);
              return value.nextAttemptAt <= this.clock() && !attempted.has(key);
            });
          if (!ready) break;
          attempted.add(ready[0]);
          await this.attempt(...ready);
        }
      })
      .catch((error) => this.store.setSetting('telegram.deliveryError', redact(String(error))))
      .finally(() => {
        this.running.delete(lane);
        if (this.wake.delete(lane) && !this.stopped) void this.flushLane(lane, 10);
      });
    this.running.set(lane, sending);
    return sending;
  }
  private async call<T>(method: string, body: unknown, signal: AbortSignal): Promise<T> {
    if (this.clock() < this.rateLimitUntil) throw waitForTelegram;
    signal.throwIfAborted();
    try {
      return await this.api.call<T>(method, body, signal);
    } catch (error) {
      const seconds = Number((error as { retryAfter?: number })?.retryAfter);
      if (Number.isFinite(seconds) && seconds > 0) {
        this.rateLimitUntil = Math.max(
          this.rateLimitUntil,
          Math.min(8.64e15, this.clock() + seconds * 1000),
        );
        this.store.setSetting(`telegram.deliveryLimit:${this.bot}`, this.rateLimitUntil);
      }
      throw error;
    }
  }
  private async attempt(key: string, value: Delivery) {
    if (!this.valid(value)) {
      value.status = 'cancelled';
      if (value.options.reminder && value.options.notificationId)
        this.store.db
          .prepare("UPDATE notifications SET status='superseded',at=? WHERE id=?")
          .run(new Date(this.clock()).toISOString(), value.options.notificationId);

      this.save(key, value);
      return;
    }
    const revision = value.revision,
      content = structuredClone(value.content),
      options = { ...value.options };
    value.status = 'sending';
    if (options.requestedMenu) value.firstAttemptAt ??= this.clock();
    this.save(key, value);
    const controller = new AbortController();
    this.controllers.add(controller);
    try {
      if (options.operation === 'reaction' || options.operation === 'pin') {
        const reaction = options.operation === 'reaction';
        await this.call(
          reaction ? 'setMessageReaction' : 'pinChatMessage',
          reaction
            ? {
                chat_id: value.destination.chatId,
                message_id: options.reactionMessageId,
                reaction: [{ type: 'emoji', emoji: '👀' }],
              }
            : {
                chat_id: value.destination.chatId,
                message_id: options.pinMessageId,
                disable_notification: true,
              },
          AbortSignal.any([controller.signal, AbortSignal.timeout(4000)]),
        );
        value.status = 'sent';
        value.error = undefined;
        value.attempts = 0;
        this.save(key, value);
        return;
      }
      if (options.operation === 'renameTopic') {
        try {
          await this.call(
            'editForumTopic',
            {
              chat_id: value.destination.chatId,
              message_thread_id: value.destination.threadId,
              name: content.text,
            },
            controller.signal,
          );
        } catch (error) {
          if (!/topic[_ ](?:is[_ ])?not[_ ]modified/i.test(String(error))) throw error;
        }
        value.status = value.revision === revision ? 'sent' : 'queued';
        value.error = undefined;
        value.attempts = 0;
        this.save(key, value);
        return;
      }
      const chunks = splitTelegramText(content);
      for (let i = 0; i < chunks.length; i++) {
        if (value.revision !== revision || !this.valid(value)) break;
        const chunk = i === 0 ? this.noticeChunk(value, chunks[i]) : chunks[i];
        const body = {
          chat_id: value.destination.chatId,
          text: chunk.text,
          entities: chunk.entities,
          link_preview_options: { is_disabled: true },
          reply_markup: {
            inline_keyboard:
              i === chunks.length - 1 ? ((content as TelegramCard).buttons ?? []) : [],
          },
        };
        const fingerprint = digest(body);
        let existing: Delivery['messages'][number] | undefined = value.messages[i];
        if (existing?.fingerprint === fingerprint) continue;
        if (existing) {
          try {
            await this.call(
              'editMessageText',
              { ...body, message_id: existing.id },
              controller.signal,
            );
          } catch (error) {
            if (/message to edit not found/i.test(String(error))) existing = undefined;
            else if (!/message is not modified/i.test(String(error))) throw error;
          }
        }
        if (existing) {
          existing.fingerprint = fingerprint;
        } else {
          const result = await this.call<{ message_id: number }>(
            'sendMessage',
            {
              ...body,
              ...(value.destination.threadId === undefined
                ? {}
                : { message_thread_id: value.destination.threadId }),
            },
            controller.signal,
          );
          if (!Number.isSafeInteger(result?.message_id) || result.message_id <= 0)
            throw new Error('Telegram did not return a message ID');
          value.messages[i] = { id: result.message_id, fingerprint };
        }
        this.save(key, value);
      }
      while (value.revision === revision && value.messages.length > chunks.length) {
        const part = value.messages.at(-1)!;
        try {
          await this.call(
            'deleteMessage',
            { chat_id: value.destination.chatId, message_id: part.id },
            controller.signal,
          );
        } catch (error) {
          if (!/message to delete not found/i.test(String(error))) throw error;
        }
        value.messages.pop();
        this.save(key, value);
      }
      if (value.revision === revision && this.valid(value)) {
        if (options.pin && value.messages[0])
          this.enqueuePin(value.destination, value.messages[0].id);
        value.status = 'sent';
        if (options.requestedMenu) value.sentAt ??= this.clock();
        value.error = undefined;
        value.attempts = 0;
        if (options.notificationId)
          this.store.db
            .prepare("UPDATE notifications SET status='sent',at=? WHERE id=?")
            .run(new Date(this.clock()).toISOString(), options.notificationId);
        if (options.deletePrevious) {
          try {
            await this.call(
              'deleteMessage',
              {
                chat_id: options.deletePrevious.chatId,
                message_id: options.deletePrevious.messageId,
              },
              controller.signal,
            );
          } catch (error) {
            if (
              error === waitForTelegram ||
              Number((error as { retryAfter?: number })?.retryAfter) > 0
            )
              throw error;
            this.api.onCleanupError?.(error);
          }
          value.options.deletePrevious = undefined;
        }
      } else value.status = 'queued';
      this.save(key, value);
    } catch (error) {
      if (error === waitForTelegram) {
        value.status = 'queued';
        value.nextAttemptAt = Math.max(value.nextAttemptAt, this.rateLimitUntil);
        this.save(key, value);
        return;
      }
      const status = Number((error as { telegramStatus?: number })?.telegramStatus);
      if (options.operation === 'pin') {
        const description = String(error);
        if (/message.*already.*pinned|chat[_ ]not[_ ]modified/i.test(description)) {
          value.status = 'sent';
          value.error = undefined;
          this.save(key, value);
          return;
        }
        if (/message to pin not found|message[_ ]id[_ ]invalid|chat not found/i.test(description)) {
          value.status = 'cancelled';
          value.error = redact(description);
          this.save(key, value);
          return;
        }
      }
      if (
        options.operation === 'reaction' &&
        status >= 400 &&
        status < 500 &&
        status !== 408 &&
        status !== 429
      ) {
        value.status = 'cancelled';
        value.error = redact(String(error));
        this.save(key, value);
        return;
      }
      value.status = 'queued';
      value.attempts++;
      value.error = redact(String(error));
      value.nextAttemptAt = Math.max(
        this.rateLimitUntil,
        this.clock() + Math.min(300000, 1000 * 2 ** Math.min(value.attempts - 1, 9)),
      );
      this.save(key, value);
      if (options.notificationId)
        this.store.db
          .prepare("UPDATE notifications SET status='queued' WHERE id=?")
          .run(options.notificationId);
    } finally {
      this.controllers.delete(controller);
    }
  }
  async stop() {
    this.stopped = true;
    clearInterval(this.timer);
    this.timer = undefined;
    for (const controller of this.controllers) controller.abort();
    await Promise.all(this.running.values());
  }
}
