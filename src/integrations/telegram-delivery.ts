import { isAbsolute, relative, resolve } from 'node:path';
import { workspaceScope } from '../core/workspace-registry.js';
import { locales, translator } from '../i18n/index.js';
import { isGitAddress, parseGitSource } from '../modules/repositories/git-source.js';
import { AppError } from '../core/types.js';
import { notificationPreferences } from './notifications.js';
import {
  legacyRunFinalEvent,
  observedLegacyProgress,
  privateAgentReplyAllowed,
  reminderOpen,
  type OwnerQuestion,
} from './telegram-reminders.js';
import { createHash, randomUUID } from 'node:crypto';
import type { AgentProfile, Message, ReviewGroup } from '../core/types.js';
import type { Store } from '../core/store.js';
import { redact } from '../core/security.js';
import { profileText, statusLabels } from '../core/task-activity.js';
import { clipTitle } from '../core/session-title.js';
import {
  TelegramText,
  splitTelegramText,
  type TelegramCard,
  type FormattedText,
} from './telegram-text.js';

export type TelegramDestination = { chatId: number; threadId?: number };
export const groupSelectionKey = 'telegram.pendingGroupSelection';
type GroupSelectionIdentity = { requestId: number; ownerId: number; updateId?: number };
export function groupSelectionHold(selection: GroupSelectionIdentity) {
  return selection.updateId === undefined
    ? selection.requestId
    : `${selection.requestId}:${selection.updateId}`;
}
export interface DeliveryOptions {
  question?: OwnerQuestion;
  groupSelectionHold?: number | string;
  requestedMenu?: boolean;
  menuTopicGroupId?: string;
  reminder?: OwnerQuestion;
  groupId?: string;
  operation?: 'renameTopic' | 'reaction' | 'pin';
  reactionMessageId?: number;
  pinMessageId?: number;
  pin?: boolean;
  pinWarning?: string;
  sessionRoute?: boolean;
  mention?: { question: OwnerQuestion; text: FormattedText };
  replyMessageId?: number;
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
  mentionOnPromotion?: boolean;
  mentionDelivered?: boolean;
  queuePosition?: number;
  floodRecovery?: boolean;
  queuePositionTie?: number;
  pinPermissionDenied?: boolean;
  nextAttemptAt: number;
  error?: string;
  messages: ({ id: number; fingerprint: string } | null)[];
};
type LegacyMenuEvent = {
  id: number;
  at: string;
  subject: string;
  type: string;
  data: Record<string, unknown>;
};
type LegacyOrder = { earliest: number; latest: number };
type LegacyCard = { slot: number; menu: Delivery };
type LegacyObservation = { subject: string; field: string; value: string | number | boolean };
type LegacyReplySlot = { slot: number; event: number; lastEvent?: number; value: Delivery };
type LegacyQuestionAnchor = { messageId: string; event: number; position: number; notice: number };
type LegacyCardEvidence = {
  card: LegacyCard;
  choices: LegacyOrder[];
  effect?: boolean;
  observations?: { state: LegacyObservation; intervals: LegacyOrder[] }[];
  fixed?: boolean;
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

export const dialogKey = (messageId: string) => `dialog:${messageId}`;
const deliveryKey = (bot: string, route: TelegramDestination, key: string) =>
  prefix + digest([bot, route, key]);

const legacyDialog = /^telegram:dialog:-?\d+:\d+:([^:]+)(?::(?:progress|final))?$/;
const childSession = 'telegram:child-session:';
type Pairing = { chatId: number; userId: number };
type Room = { chatId: number; ownerId: number };
const sameDestination = (a: TelegramDestination, b: TelegramDestination) =>
  a.chatId === b.chatId && a.threadId === b.threadId;
const pinPermissionDenied = (error: unknown) =>
  Number((error as { telegramStatus?: number })?.telegramStatus) === 403 ||
  /not enough rights|CHAT_ADMIN_REQUIRED|not permitted to pin|forbidden|\b403\b/i.test(
    String(error),
  );
const partBody = (
  destination: TelegramDestination,
  content: TelegramCard,
  chunks: FormattedText[],
  index: number,
  chunk = chunks[index],
) => ({
  chat_id: destination.chatId,
  text: chunk.text,
  entities: chunk.entities,
  link_preview_options: { is_disabled: true },
  reply_markup:
    index === chunks.length - 1
      ? (content.replyKeyboard ??
        (content.removeKeyboard
          ? { remove_keyboard: true }
          : { inline_keyboard: content.buttons ?? [] }))
      : { inline_keyboard: [] },
});

export function deliveryStatus(result: unknown) {
  return (result as { status?: string })?.status ?? 'sent';
}

/** Durable, ordered delivery with one receipt per acknowledged message part. */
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
    this.migrateDialogDeliveries();
    this.rateLimitUntil = store.setting<number>(`telegram.deliveryLimit:${bot}`) ?? 0;
    const pending = store.db
      .prepare(
        `SELECT key,value FROM settings WHERE key GLOB 'telegram.delivery:*'
        ORDER BY COALESCE(json_extract(value,'$.queuePosition'),rowid),
          COALESCE(json_extract(value,'$.queuePositionTie'),rowid), rowid`,
      )
      .all()
      .map((row) => ({ key: String(row.key), value: JSON.parse(String(row.value)) as Delivery }))
      .filter(({ value }) => value?.bot === bot && ['queued', 'sending'].includes(value.status));
    const recoveringRoutes = new Set(
      pending
        .filter(({ value }) => value.floodRecovery ?? this.legacyFloodPredecessor(value))
        .map(({ value }) => digest(value.destination)),
    );
    for (const { key: sourceKey, value } of pending) {
      value.status = 'queued';
      this.promoteSessionChoice(value);
      value.floodRecovery ??=
        !isIndependent(value) &&
        (this.clock() < this.rateLimitUntil || recoveringRoutes.has(digest(value.destination)));
      const adopted = this.adoptLegacyRoute(value);
      if (!adopted) value.status = 'cancelled';
      const key = adopted ? this.restoreChildDestination(sourceKey, value) : sourceKey;
      this.save(key, value);
    }
  }
  private legacyFloodPredecessor(value: Delivery) {
    if (isIndependent(value) || !this.rateLimitUntil || value.createdAt > this.rateLimitUntil)
      return false;
    // A confirmed message can be undergoing a new edit after the pause. Its
    // old creation time has no bearing on the edit's retry.
    if (
      value.attempts > 0 &&
      (value.nextAttemptAt === this.rateLimitUntil ||
        /429|flood|too many requests/i.test(value.error ?? ''))
    )
      return true;
    if (value.createdAt >= this.rateLimitUntil) return false;
    const confirmed = value.messages.filter(Boolean).length;
    if (!confirmed || (value.revision > 1 && value.nextAttemptAt < this.rateLimitUntil))
      return true;
    if (value.nextAttemptAt !== this.rateLimitUntil) return false;
    const chunks = splitTelegramText(value.content);
    if (confirmed >= chunks.length) return false;
    if (value.revision === 1) return true;
    // Both a parked tail and a fresh edit can be queued at this deadline.
    // A parked tail already has confirmations for the current text.
    return (
      value.status === 'queued' &&
      value.messages.every(
        (part, index) =>
          !part ||
          (index < chunks.length &&
            part.fingerprint === digest(partBody(value.destination, value.content, chunks, index))),
      )
    );
  }
  private migrateDialogDeliveries() {
    const rows = this.store.db
      .prepare(
        `SELECT key,value,rowid AS position FROM settings WHERE key GLOB 'telegram.delivery:*'
       AND json_extract(value,'$.bot')=?
       AND json_extract(value,'$.options.key') NOT GLOB 'dialog:*'
       AND json_extract(value,'$.options.notificationId') GLOB 'telegram:dialog:*'
       ORDER BY (json_extract(value,'$.options.key') GLOB 'turn:*') DESC, rowid`,
      )
      .all(this.bot);
    if (!rows.length) return;
    this.store.transaction(() => {
      const noticeOrder = new Map(
        this.store.db
          .prepare(
            `SELECT id,rowid FROM notifications WHERE id GLOB 'telegram:dialog:*'
             AND status IN ('queued','sent','superseded')`,
          )
          .all()
          .map(({ id, rowid }) => [String(id), Number(rowid)]),
      );
      const legacyRows = rows.map((row) => ({
        ...row,
        delivery: JSON.parse(String(row.value)) as Delivery,
        position: Number(row.position),
      }));
      const migrated = new Set<string>();
      const replacements = new Set<string>();
      const standalone = new Set<string>();
      const questions = new Map<string, { value: Delivery; position: number }>();
      const ordinaryFinals = new Set<string>();
      for (const { delivery, position } of legacyRows) {
        const { options } = delivery;
        const id = options.notificationId;
        if (!id) continue;
        if (!options.key?.startsWith('turn:')) {
          standalone.add(id);
          if (id.endsWith(':final') && this.legacyReplyHeading(delivery.content) > 0)
            questions.set(id, { value: delivery, position });
        } else if (id.endsWith(':final')) ordinaryFinals.add(id);
      }
      const questionRoutes = new Set(
        Array.from(questions.values(), ({ value }) => this.legacyQuestionRoute(value)),
      );
      const anchors = this.legacyQuestionAnchors(legacyRows, noticeOrder, questionRoutes);
      // A newer reply can replace the run slot before the old question is sent.
      for (const [notice, { value: question, position }] of questions) {
        const id = notice.match(legacyDialog)?.[1];
        const groupId = question.options.groupId;
        if (!id || !groupId) continue;
        const message = this.store.messageById(groupId, id);
        if (message?.needsReply && message.questionStartedEvent === undefined)
          this.adoptLegacyQuestionStart(
            question,
            message,
            position,
            ordinaryFinals.has(notice),
            anchors.get(this.legacyQuestionRoute(question)),
          );
      }
      const slots = this.legacyReplySlots(rows, standalone, ordinaryFinals);
      for (const row of rows) {
        const value = JSON.parse(String(row.value)) as Delivery;
        const { options, destination } = value;
        const match = options.notificationId?.match(legacyDialog);
        if (!match) continue;
        if (!options.groupId && options.key?.startsWith('turn:')) {
          const job = this.store.db
            .prepare('SELECT group_id FROM daddy_jobs WHERE id=?')
            .get(options.key.slice(5));
          if (typeof job?.group_id === 'string') options.groupId = job.group_id;
        }
        if (!options.groupId) continue;
        const message = this.store.messageById(options.groupId, match[1]);
        if (message?.sender !== 'agent') continue;
        const key = dialogKey(message.id);
        const storageKey = deliveryKey(this.bot, destination, key);
        if (options.key?.startsWith('turn:')) {
          if (
            message.needsReply &&
            message.questionStartedEvent === undefined &&
            options.notificationId?.endsWith(':final')
          )
            this.adoptLegacyQuestionStart(value, message);
          this.separateTurnReceipts(
            value,
            message,
            Number(row.position),
            migrated,
            replacements,
            slots,
            standalone,
          );
        }
        const prior = this.store.setting<Delivery>(storageKey);
        let sourceKey = String(row.key);
        if (prior) {
          const openQuestion =
            options.final && message.needsReply && this.legacyReplyHeading(value.content) > 0;
          if (!openQuestion || (!prior.messages.some(Boolean) && value.messages.some(Boolean))) {
            if (value.messages.some(Boolean) && !prior.messages.some(Boolean)) {
              this.store.db.prepare('DELETE FROM settings WHERE key=?').run(storageKey);
            } else {
              value.status = value.status === 'sent' ? 'sent' : 'cancelled';
              this.store.setSetting(sourceKey, value);
              continue;
            }
          } else if (value.messages.some(Boolean)) {
            // The legacy standalone delivery already emitted the mention. Keep
            // its native receipts and finish the single public reply separately.
            const finalNotification = options.notificationId!;
            this.store.setSetting(sourceKey, {
              ...value,
              status: 'sent',
              options: {
                ...options,
                key: `legacy-mention:${message.id}`,
                notificationId: undefined,
              },
            });
            prior.mentionDelivered = true;
            prior.options.final = true;
            prior.options.notificationId = finalNotification;
            if (prior.status === 'sent')
              this.store.db
                .prepare("UPDATE notifications SET status='sent' WHERE id=?")
                .run(finalNotification);
            this.store.setSetting(storageKey, prior);
            continue;
          } else if (value.status !== 'sent') {
            // The standalone mention never obtained a receipt: finish the
            // existing reply and send just the mention as a native reply to it.
            value.messages = prior.messages;
            value.createdAt = prior.createdAt;
            value.queuePosition =
              prior.queuePosition ??
              Number(
                this.store.db.prepare('SELECT rowid FROM settings WHERE key=?').get(storageKey)
                  ?.rowid,
              );
            value.queuePositionTie = prior.queuePositionTie;
            value.mentionOnPromotion = prior.messages.some(Boolean);
            this.store.db.prepare('DELETE FROM settings WHERE key=?').run(sourceKey);
            sourceKey = storageKey;
          } else {
            continue;
          }
        }
        options.key = key;
        options.sessionRoute = true;
        const heading = this.legacyReplyHeading(value.content);
        if (heading > 0 && message.needsReply) {
          options.mention = {
            question: { groupId: options.groupId, messageId: message.id },
            text: {
              text: value.content.text.slice(0, heading),
              entities: value.content.entities.filter((entity) => entity.offset < heading),
            },
          };
          value.content = {
            text: value.content.text.slice(heading),
            entities: value.content.entities
              .filter((entity) => entity.offset >= heading)
              .map((entity) => ({ ...entity, offset: entity.offset - heading })),
          };
        }
        // Change the key in place to preserve FIFO order for equal timestamps.
        this.store.db
          .prepare('UPDATE settings SET key=?,value=? WHERE key=?')
          .run(storageKey, JSON.stringify(value), sourceKey);
        migrated.add(storageKey);
      }
      this.orderMigratedReplies(migrated);
      this.persistMigratedOrder(replacements, noticeOrder);
    });
  }
  private legacyQuestionRoute(value: Delivery) {
    return JSON.stringify([
      value.options.groupId,
      value.ownerId,
      value.destination.chatId,
      value.destination.threadId,
    ]);
  }
  private legacyQuestionAnchors(
    rows: { delivery: Delivery; position: number }[],
    noticeOrder: ReadonlyMap<string, number>,
    questionRoutes: ReadonlySet<string>,
  ) {
    const byRoute = new Map<string, LegacyQuestionAnchor[]>();
    if (!questionRoutes.size) return byRoute;
    const journal = this.store.db.prepare(
      `SELECT id, json_extract(data,'$.messageId') AS messageId,
              json_extract(data,'$.sender') AS sender, json_extract(data,'$.finalized') AS finalized
       FROM events WHERE task_id=? AND type='daddy.message' ORDER BY id`,
    );
    type MessageEvent = { id: number; sender: unknown; finalized: unknown };
    const byGroup = new Map<string, Map<string, MessageEvent[]>>();
    const notified = this.store.db.prepare('SELECT status FROM notifications WHERE id=?');
    const runFinal = this.store.db.prepare(
      `SELECT ${legacyRunFinalEvent('$group', '$message')} AS id`,
    );
    for (const { delivery, position } of rows) {
      const route = this.legacyQuestionRoute(delivery);
      if (!questionRoutes.has(route)) continue;
      const { groupId, notificationId } = delivery.options;
      const messageId = notificationId?.match(legacyDialog)?.[1];
      if (!groupId || !notificationId || !messageId || notificationId.endsWith(':progress'))
        continue;
      const notice = noticeOrder.get(notificationId);
      if (notice === undefined) continue;
      let messages = byGroup.get(groupId);
      if (!messages) {
        messages = new Map();
        for (const { id, messageId, sender, finalized } of journal.all(groupId)) {
          if (typeof messageId !== 'string') continue;
          const events = messages.get(messageId) ?? [];
          events.push({ id: Number(id), sender, finalized });
          messages.set(messageId, events);
        }
        byGroup.set(groupId, messages);
      }
      const events = messages.get(messageId);
      if (!events?.length) continue;
      const final = notificationId.endsWith(':final');
      if (!final && events[0].sender !== 'user') continue;
      // A progress reservation establishes an earlier phase even if the
      // sender stopped before recording the delivery.
      const hadProgress =
        final &&
        observedLegacyProgress(notified.get(notificationId.slice(0, -5) + 'progress')?.status);
      const event = final
        ? (events.find(({ finalized }) => finalized === 1)?.id ??
          runFinal.get({ $group: groupId, $message: messageId })?.id ??
          events[Number(hadProgress)]?.id)
        : events[0].id;
      if (event == null) continue;
      const anchors = byRoute.get(route) ?? [];
      anchors.push({ messageId, event: Number(event), position, notice });
      byRoute.set(route, anchors);
    }
    return byRoute;
  }
  private adoptLegacyQuestionStart(
    value: Delivery,
    message: Message,
    questionPosition?: number,
    ordinaryFinal = false,
    anchors: readonly LegacyQuestionAnchor[] = [],
  ) {
    // The ordinary final occupied the turn slot before the same reply became a question.
    const receipt = this.store.db.prepare(
      'SELECT rowid AS position,status,at FROM notifications WHERE id=?',
    );
    const progressReceipt = receipt.get(this.legacyDialogId(value, message, 'progress'));
    const progress = observedLegacyProgress(progressReceipt?.status);
    const runFinal = this.store.db
      .prepare(`SELECT ${legacyRunFinalEvent('$group', '$message')} AS id`)
      .get({ $group: message.taskId, $message: message.id })?.id;
    const candidates = this.store.db
      .prepare(
        `SELECT id,at FROM events WHERE task_id=? AND type='daddy.message'
         AND json_extract(data,'$.messageId')=? ORDER BY id`,
      )
      .all(message.taskId, message.id);
    // The standalone delivery records the opening, even when later events
    // reuse the same message ID. Prefer the first compatible event at its time.
    const completedIndex = candidates.findIndex(({ id }) => id === runFinal);
    const finalIndex = Math.max(Number(progress), completedIndex);
    const earliest = finalIndex + Number(questionPosition === undefined || ordinaryFinal);
    // The reservation is written on the first attempt, before the row can
    // be enqueued. A successful send can overwrite the notification time.
    const reservation =
      !ordinaryFinal && progressReceipt?.status !== 'superseded'
        ? receipt.get(this.legacyDialogId(value, message, 'final'))
        : undefined;
    const recorded =
      questionPosition === undefined
        ? undefined
        : reservation?.status === 'queued' || reservation?.status === 'pending'
          ? String(reservation.at)
          : new Date(value.createdAt).toISOString();
    const eligible = candidates.slice(finalIndex);
    const bounded = eligible.filter(({ id }) =>
      anchors.every((anchor) => {
        if (anchor.messageId === message.id) return true;
        const before = reservation
          ? anchor.notice < Number(reservation.position)
          : anchor.position < questionPosition!;
        return before ? anchor.event < Number(id) : Number(id) < anchor.event;
      }),
    );
    const matching = recorded ? eligible.filter(({ at }) => at === recorded) : [];
    const matchingBounds = recorded ? bounded.filter(({ at }) => at === recorded) : [];
    // Preserve bounds from the original reservation even when its timestamp
    // now belongs to a successful send or to a different clock period.
    const possible =
      bounded.length && bounded.length < eligible.length ? bounded : candidates.slice(earliest);
    const event =
      matchingBounds.length === 1 ||
      (matchingBounds.length && matchingBounds.length < matching.length)
        ? matchingBounds[0]
        : eligible.length === 1
          ? eligible[0]
          : possible.length === 1
            ? possible[0]
            : recorded
              ? (possible.reduce<(typeof candidates)[number] | undefined>(
                  (best, row) =>
                    String(row.at) <= recorded && (!best || String(row.at) > String(best.at))
                      ? row
                      : best,
                  undefined,
                ) ?? possible[0])
              : possible[0];
    if (event?.id == null) return;
    message.questionStartedEvent = Number(event.id);
    this.store.db
      .prepare('UPDATE messages SET data=? WHERE id=? AND task_id=?')
      .run(JSON.stringify(message), message.id, message.taskId);
  }
  private legacyReplyHeading(content: FormattedText) {
    return (
      content.entities.find(
        ({ offset, length, type }) =>
          type === 'bold' && content.text.slice(offset, offset + length) === '👨‍💻 [daddy]',
      )?.offset ?? -1
    );
  }
  private persistMigratedOrder(
    replacements: ReadonlySet<string>,
    noticeOrder: ReadonlyMap<string, number>,
  ) {
    if (!replacements.size) return;
    const pending = this.store.db
      .prepare(
        `SELECT key,value,rowid AS rowPosition FROM settings WHERE key GLOB 'telegram.delivery:*'
       AND json_extract(value,'$.bot')=?
       AND json_extract(value,'$.status') IN ('queued','sending')
       ORDER BY COALESCE(json_extract(value,'$.queuePosition'),rowid),
         COALESCE(json_extract(value,'$.queuePositionTie'),rowid), rowid`,
      )
      .all(this.bot)
      .map((row) => ({
        key: String(row.key),
        value: JSON.parse(String(row.value)) as Delivery,
        rowPosition: Number(row.rowPosition),
      }));
    const firstEvent = this.store.db.prepare(
      `SELECT id,at FROM events WHERE task_id=? AND type='daddy.message'
       AND json_extract(data,'$.messageId')=? ORDER BY id LIMIT 1`,
    );
    const noticeTime = this.store.db.prepare('SELECT at FROM notifications WHERE id=?');
    const firstDeliveries = new Map(
      pending.flatMap(({ key, value }) => {
        const id = value.options.notificationId?.match(legacyDialog)?.[1];
        const groupId = value.options.groupId;
        if (!id || !groupId) return [];
        const message = this.store.messageById(groupId, id);
        if (!message) return [];
        const firstNotice = (['progress', 'final', undefined] as const)
          .map((phase) => this.legacyDialogId(value, message, phase))
          .reduce<{ id: string; position: number } | undefined>((first, id) => {
            const position = noticeOrder.get(id);
            return position !== undefined && (!first || position < first.position)
              ? { id, position }
              : first;
          }, undefined);
        const event = firstEvent.get(groupId, id);
        return firstNotice && event?.id != null
          ? [
              [
                key,
                {
                  groupId,
                  id,
                  notice: firstNotice.position,
                  queuedAt: noticeTime.get(firstNotice.id)?.at,
                  event: Number(event.id),
                  at: String(event.at),
                },
              ] as const,
            ]
          : [];
      }),
    );
    const latestCreatedAt = pending.reduce(
      (latest, { value }) => Math.max(latest, value.createdAt),
      0,
    );
    const commandEvents = pending.length
      ? this.legacyEvents(new Date(latestCreatedAt).toISOString()).filter(({ type }) =>
          [
            'daddy.renamed',
            'daddy.worker_configured',
            'preferences.changed',
            'daddy.settings',
            'daddy.paused',
            'daddy.resumed',
            'ticket.imported',
            'automerge.setting',
          ].includes(type),
        )
      : [];
    const topics = new Map(
      this.store.db
        .prepare('SELECT group_id,data FROM telegram_topics')
        .all()
        .map((row) => {
          const { chatId, threadId } = JSON.parse(String(row.data)) as TelegramDestination;
          return [digest({ chatId, threadId }), String(row.group_id)];
        }),
    );
    const groups = this.store.groups().filter((group) => group.orchestrated);
    const receipts = this.store.db
      .prepare('SELECT id,at FROM bot_receipts ORDER BY id')
      .all()
      .map(({ id, at }) => ({ id: Number(id), at: String(at) }));
    // The poller handles updates serially, but a receipt may represent a
    // silent input. A reaction also survives a missing or delayed receipt.
    // Bound a response by the surrounding responses in poll order. Gaps
    // can contain receipts for inputs that produced no card.
    const outputsByTime = new Map<number, number>();
    const requests = new Set<string>();
    const stored = [...pending].sort((a, b) => a.rowPosition - b.rowPosition);
    const responses = stored.filter(({ value }) => {
      const { options } = value;
      if (options.requestedMenu && options.key) {
        const request = digest([value.destination, options.key.replace(/:\d+$/, '')]);
        if (requests.has(request)) return false;
        requests.add(request);
      } else if (options.operation !== 'reaction' && (options.key || isIndependent(value))) {
        return false;
      }
      outputsByTime.set(value.createdAt, (outputsByTime.get(value.createdAt) ?? 0) + 1);
      return options.operation !== 'reaction';
    });
    const responseReceipts = new Map<string, (typeof receipts)[number]>();
    let responsesAtTick = 0;
    const precedingAtTick = responses.map(({ value }, index) => {
      responsesAtTick =
        responses[index - 1]?.value.createdAt === value.createdAt ? responsesAtTick + 1 : 0;
      return responsesAtTick;
    });
    let beforeReceipt = Infinity;
    for (let index = responses.length - 1; index >= 0; index--) {
      const { key, value } = responses[index];
      const at = new Date(value.createdAt).toISOString();
      const previous = responses[index - 1]?.value.createdAt;
      const next = responses[index + 1]?.value.createdAt;
      const previousAt = previous === undefined ? '' : new Date(previous).toISOString();
      const nextAt = next === undefined ? undefined : new Date(next).toISOString();
      const taskCard = (value.content as TelegramCard).buttons
        ?.flat()
        .some(({ callback_data }) => callback_data?.startsWith('dad:tm:'));
      const acknowledgedAfterResponse =
        value.options.requestedMenu ||
        taskCard ||
        (['en', 'ru'] as const).some(
          (locale) =>
            value.content.text ===
            translator(locale)(
              'Use /worker NUMBER MODEL [EFFORT] [--force]. See /workers and /models.',
            ),
        );
      const sameTime = receipts.filter(
        ({ id, at: received }) => id < beforeReceipt && received === at,
      );
      const later = acknowledgedAfterResponse
        ? receipts.find(
            ({ id, at: received }) =>
              id < beforeReceipt && received > at && (nextAt === undefined || received <= nextAt),
          )
        : undefined;
      // A late or missing receipt must leave room for earlier responses at
      // this tick. Task cards can also be the result of a pre-acknowledged
      // setting button, so keep that interval open before the card.
      const reserved = acknowledgedAfterResponse ? precedingAtTick[index] : 0;
      const earlier =
        !acknowledgedAfterResponse || taskCard
          ? receipts.findLast(
              ({ id, at: received }) =>
                id < beforeReceipt && received < at && (previousAt > at || received > previousAt),
            )
          : undefined;
      const updateId =
        value.options.requestedMenu && value.options.key?.match(/:update:(\d+):\d+$/)?.[1];
      // Only an explicit update key carries an update ID. Telegram message
      // and callback IDs identify menu parts, but cannot identify a receipt.
      const receipt = updateId
        ? receipts.find(({ id }) => id === Number(updateId) && id < beforeReceipt)
        : ((sameTime.length > reserved ? sameTime.at(-1) : undefined) ?? earlier ?? later);
      if (!receipt) continue;
      responseReceipts.set(key, receipt);
      beforeReceipt = receipt.id;
    }
    const responseStarts = new Map<string, string>();
    let previousReceipt = -Infinity;
    for (const { key, value } of responses) {
      const received = responseReceipts.get(key);
      if (!received) continue;
      const at = new Date(value.createdAt).toISOString();
      // A setting can start before a cluster of same-time outputs, but
      // cannot use the receipt already paired with an earlier card.
      const earlier =
        (outputsByTime.get(value.createdAt) ?? 0) > 1 &&
        received.at === at &&
        receipts.findLast(
          ({ id, at: time }) => previousReceipt < id && id < received.id && time < at,
        );
      responseStarts.set(key, earlier ? earlier.at : received.at);
      previousReceipt = received.id;
    }
    const usedCommands = new Set<number>();
    const commandPositions = new Map(
      stored.flatMap(({ key, value }) => {
        const scope =
          value.options.groupId ??
          (value.destination.threadId === undefined
            ? undefined
            : topics.get(digest(value.destination)));
        const subjectOf = () => scope;
        const choices = this.legacyConfirmationEvents(value, commandEvents, subjectOf);
        if (choices.length === 1) {
          const event = commandEvents.find(({ id }) => id === choices[0].earliest);
          if (event && !usedCommands.has(event.id)) {
            usedCommands.add(event.id);
            return [[key, event] as const];
          }
        }
        const observed = this.legacyObservation(value, scope ?? groups[0]?.id ?? '', subjectOf);
        if (!observed) return [];
        const at = new Date(value.createdAt).toISOString();
        const start = responseStarts.get(key);
        const matches = commandEvents.filter((event) => {
          if (usedCommands.has(event.id) || event.subject !== observed.subject || event.at > at)
            return false;
          // The released poller records an update before handling a setting
          // change. A later update can instead be a view of that setting.
          if (event.at !== at && (!start || event.at < start)) return false;
          if (observed.field === 'locale')
            return event.type === 'preferences.changed' && event.data.locale === observed.value;
          if (observed.field === 'autoMerge')
            return event.type === 'daddy.settings' && event.data.autoMerge === observed.value;
          if (observed.field === 'mode')
            return event.type === 'automerge.setting' && event.data.mode === observed.value;
          if (observed.field === 'pool')
            return (
              event.type === 'daddy.settings' &&
              (event.data.requestedWorkerLimit ?? event.data.workerLimit) === observed.value
            );
          if (observed.field === 'paused')
            return event.type === (observed.value ? 'daddy.paused' : 'daddy.resumed');
          return observed.field.startsWith('instructions:') && event.type === 'daddy.settings';
        });
        const immediate = matches.filter((event) => event.at === at);
        const possible = immediate.length ? immediate : matches;
        if (possible.length !== 1) return [];
        usedCommands.add(possible[0].id);
        return [[key, possible[0]] as const];
      }),
    );
    // The old single queue and the newer menu lane both wake queued rows
    // in the enqueuer's own lane. A rewritten turn keeps its old rowid.
    const enqueue = pending
      .filter(({ value }) => !isIndependent(value))
      .map(({ key, value, rowPosition }) => ({
        key,
        rowPosition,
        route: JSON.stringify([
          value.ownerId,
          value.destination.chatId,
          value.destination.threadId,
          laneFor(value.options),
        ]),
        at: Date.parse(String(firstDeliveries.get(key)?.queuedAt ?? '')) || value.createdAt,
      }));
    const byKey = new Map(enqueue.map((entry) => [entry.key, entry]));
    const atRoute = new Map<string, (typeof enqueue)[number][]>();
    for (const entry of enqueue) {
      const { route, at } = entry;
      const wake = JSON.stringify([route, at]);
      const entries = atRoute.get(wake) ?? [];
      entries.push(entry);
      atRoute.set(wake, entries);
    }
    const positions = pending.map(({ value, rowPosition }) => ({
      position: value.queuePosition ?? rowPosition,
      tie: value.queuePositionTie ?? rowPosition,
    }));
    // A replacement may have lost its original slot. Keep the relative
    // order of deliveries whose separate rows survived a clock change.
    const sorted = pending.filter(({ key }) => !replacements.has(key));
    for (const [position, delivery] of pending.entries()) {
      if (!replacements.has(delivery.key)) continue;
      const next = sorted.findIndex(
        (other) =>
          other.value.createdAt > delivery.value.createdAt ||
          (other.value.createdAt === delivery.value.createdAt && pending.indexOf(other) > position),
      );
      let target = next < 0 ? sorted.length : next;
      const reply = firstDeliveries.get(delivery.key);
      if (reply) {
        let lower = 0;
        let upper = sorted.length;
        let noticeLower = 0;
        let noticeUpper = sorted.length;
        let wakeLower = 0;
        let wakeUpper = sorted.length;
        const enqueueReply = byKey.get(delivery.key)!;
        const wake = delivery.value.nextAttemptAt;
        const waking = atRoute.get(JSON.stringify([enqueueReply.route, wake])) ?? [];
        const lastWake =
          waking.length === 1
            ? waking[0].key
            : waking.length > 1 && waking.every(({ key }) => !replacements.has(key))
              ? waking.reduce((last, entry) =>
                  entry.rowPosition > last.rowPosition ? entry : last,
                ).key
              : undefined;
        for (const [index, other] of sorted.entries()) {
          const neighbor = firstDeliveries.get(other.key);
          if (
            isIndependent(other.value) ||
            other.value.ownerId !== delivery.value.ownerId ||
            !sameDestination(other.value.destination, delivery.value.destination)
          )
            continue;
          if (neighbor?.groupId === reply.groupId && neighbor.id !== reply.id) {
            if (neighbor.notice < reply.notice && neighbor.event < reply.event)
              noticeLower = index + 1;
            if (neighbor.notice > reply.notice && neighbor.event > reply.event)
              noticeUpper = Math.min(noticeUpper, index);
          }
          const enqueueOther = byKey.get(other.key)!;
          if (
            delivery.value.status === 'queued' &&
            other.value.status === 'queued' &&
            !delivery.value.attempts &&
            !other.value.attempts &&
            wake === other.value.nextAttemptAt &&
            enqueueReply.route === enqueueOther.route &&
            enqueueReply.at !== enqueueOther.at
          ) {
            if (lastWake === delivery.key) {
              wakeLower = index + 1;
              continue;
            }
            if (lastWake === other.key) {
              wakeUpper = Math.min(wakeUpper, index);
              continue;
            }
          }
          const command = commandPositions.get(other.key);
          // A visible setting alone can come from either a view or a change.
          // Leave same-time snapshots to the evidence used by legacyReplacementOrder.
          const explicitConfirmation =
            command?.type === 'daddy.renamed' ||
            command?.type === 'daddy.worker_configured' ||
            command?.type === 'ticket.imported';
          if (
            command &&
            (explicitConfirmation || other.value.createdAt !== delivery.value.createdAt)
          ) {
            const sameTick = command.at === new Date(other.value.createdAt).toISOString();
            // When the notification was queued later, the message event
            // only dates its creation. Use the actual enqueue timestamps.
            const rollback =
              reply.queuedAt === reply.at &&
              (command.id < reply.event ? command.at > reply.at : command.at < reply.at);
            const comparableQueueTimes = other.value.createdAt !== delivery.value.createdAt;
            if (
              rollback ||
              (sameTick &&
                (!comparableQueueTimes ||
                  (command.id < reply.event
                    ? other.value.createdAt < delivery.value.createdAt
                    : other.value.createdAt > delivery.value.createdAt)))
            ) {
              if (command.id < reply.event) lower = index + 1;
              if (command.id > reply.event) upper = Math.min(upper, index);
            }
          }
        }
        if (lower <= upper) target = Math.max(lower, Math.min(upper, target));
        if (wakeLower <= wakeUpper) target = Math.max(wakeLower, Math.min(wakeUpper, target));
        if (noticeLower <= noticeUpper)
          target = Math.max(noticeLower, Math.min(noticeUpper, target));
      }
      sorted.splice(target, 0, delivery);
    }
    for (const [index, delivery] of sorted.entries()) {
      if (delivery === pending[index]) continue;
      delivery.value.queuePosition = positions[index].position;
      delivery.value.queuePositionTie = positions[index].tie;
      this.store.setSetting(delivery.key, delivery.value);
    }
  }
  private legacyReplySlots(
    rows: { value?: unknown; position?: unknown }[],
    standalone: ReadonlySet<string>,
    ordinaryFinals: ReadonlySet<string>,
  ) {
    const slots: LegacyReplySlot[] = [];
    const firstEvent = this.store.db.prepare(
      `SELECT MIN(id) AS id FROM events WHERE task_id=? AND type='daddy.message'
       AND json_extract(data,'$.messageId')=?`,
    );
    const laterEvents = this.store.db.prepare(
      `SELECT MIN(id) AS first, MAX(id) AS last FROM events
       WHERE task_id=? AND type='daddy.message' AND json_extract(data,'$.messageId')=?
       AND at<=? AND id>?`,
    );
    const secondLaterEvent = this.store.db.prepare(
      `SELECT id FROM events WHERE task_id=? AND type='daddy.message'
       AND json_extract(data,'$.messageId')=? AND at<=? AND id>?
       ORDER BY id LIMIT 1 OFFSET 1`,
    );
    const notified = this.store.db.prepare('SELECT at,status FROM notifications WHERE id=?');
    const runFinal = this.store.db.prepare(
      `SELECT ${legacyRunFinalEvent('$group', '$message')} AS id`,
    );
    for (const row of rows) {
      const value = JSON.parse(String(row.value)) as Delivery;
      const groupId = value.options.groupId;
      if (!groupId) continue;
      if (!value.options.key?.startsWith('turn:')) {
        const notice = value.options.notificationId;
        const messageId = notice?.match(legacyDialog)?.[1];
        const message = messageId && this.store.messageById(groupId, messageId);
        if (message && (message.sender === 'agent' || message.sender === 'user')) {
          const first = firstEvent.get(groupId, message.id)?.id;
          if (first == null) continue;
          let event = Number(first);
          let lastEvent = event;
          if (notice?.endsWith(':final')) {
            const later = laterEvents.get(
              groupId,
              message.id,
              new Date(value.createdAt).toISOString(),
              first,
            );
            // The first event may already have read the final message. Only
            // a recorded observation of progress or the run's completion
            // identifies a subsequent event as the final.
            const progress = notified.get(this.legacyDialogId(value, message, 'progress'));
            const completed = runFinal.get({ $group: groupId, $message: message.id })?.id;
            lastEvent = Math.max(Number(later?.last ?? first), Number(completed ?? first));
            const hasEarlierPhase =
              observedLegacyProgress(progress?.status) ||
              (completed != null && Number(completed) > Number(first));
            if (hasEarlierPhase || ordinaryFinals.has(notice))
              event = Number(completed ?? later?.first ?? first);
            if (hasEarlierPhase && ordinaryFinals.has(notice))
              event = Number(
                secondLaterEvent.get(
                  groupId,
                  message.id,
                  new Date(value.createdAt).toISOString(),
                  first,
                )?.id ?? event,
              );
          }
          slots.push({ slot: Number(row.position), event, lastEvent, value });
        }
        continue;
      }
      const runId = value.options.key.slice('turn:'.length);
      // A standalone question in this run has its own row. The turn row
      // belongs to the first reply that actually used the replacement key.
      const first = this.store.messages(groupId).find(
        (message) =>
          message.sender === 'agent' &&
          message.runId === runId &&
          (['progress', 'final', undefined] as const).some((phase) => {
            const id = this.legacyDialogId(value, message, phase);
            if (standalone.has(id)) return false;
            const notice = notified.get(id);
            return notice && Date.parse(String(notice.at)) <= value.createdAt;
          }),
      );
      const event = first && firstEvent.get(groupId, first.id)?.id;
      if (event != null) slots.push({ slot: Number(row.position), event: Number(event), value });
    }
    return slots;
  }
  private separateTurnReceipts(
    value: Delivery,
    latest: Message,
    position: number,
    migrated: Set<string>,
    replacements: Set<string>,
    slots: LegacyReplySlot[],
    standalone: ReadonlySet<string>,
  ) {
    const groupId = value.options.groupId!;
    const notification = this.store.db.prepare('SELECT status,at FROM notifications WHERE id=?');
    const records = (message: Message) =>
      (['progress', 'final', undefined] as const).flatMap((phase) => {
        const id = this.legacyDialogId(value, message, phase);
        const row = notification.get(id);
        return row ? [{ id, status: row.status, at: row.at }] : [];
      });
    const firstDelivery = (history: ReturnType<typeof records>) =>
      history.map(({ at }) => String(at)).sort()[0];
    const candidates = this.store
      .messages(groupId)
      .filter((message) => message.sender === 'agent' && message.runId === latest.runId)
      .flatMap((message) => {
        const notices = records(message);
        const history = notices.filter(({ id }) => !standalone.has(id));
        if (message.id !== latest.id && notices.length && !history.length) return [];
        const content =
          message.id === latest.id
            ? value.content
            : new TelegramText().add('👨‍💻 [daddy]', 'bold').add('\n\n').markdown(message.text);
        const chunks = splitTelegramText(content);
        return [
          {
            message,
            history,
            content,
            chunks,
            fingerprints: chunks.map((_, index) =>
              digest(partBody(value.destination, content, chunks, index)),
            ),
          },
        ];
      });
    const latestIndex = candidates.findIndex(({ message }) => message.id === latest.id);
    const represented = candidates.slice(0, latestIndex + 1);
    const latestFingerprint = digest(represented.at(-1)!.fingerprints);
    let end = latestIndex + 1;
    while (end < candidates.length) {
      const candidate = candidates[end];
      if (
        candidate.message.needsReply ||
        !candidate.history.length ||
        digest(candidate.fingerprints) !== latestFingerprint
      )
        break;
      // A trailing duplicate could leave the legacy turn pointing at its predecessor.
      end++;
    }
    const retained = new Map<string, Delivery['messages']>();
    if (value.status !== 'sent')
      value.messages = value.messages.map((part, index) => {
        if (!part) return null;
        const matches = represented.filter(
          (candidate) => candidate.fingerprints[index] === part.fingerprint,
        );
        // A queued edit describes proposed content. An older matching message
        // already recorded as sent is stronger evidence, even for identical text.
        const confirmed = matches.find(
          ({ message, history }) =>
            message.id !== latest.id && history.some(({ status }) => status === 'sent'),
        );
        const owner = confirmed ?? matches[0];
        if (owner?.message.id === latest.id) return part;
        if (owner) {
          const parts = retained.get(owner.message.id) ?? [];
          while (parts.length <= index) parts.push(null);
          parts[index] = part;
          retained.set(owner.message.id, parts);
        } else {
          // An unrecognizable receipt cannot authorize editing the proposed reply.
          this.store.setSetting(
            deliveryKey(this.bot, value.destination, `legacy-receipt:${part.id}`),
            {
              ...value,
              id: randomUUID(),
              status: 'cancelled',
              options: { groupId: value.options.groupId },
              messages: [part],
            },
          );
        }
        return null;
      });
    const previous = candidates.slice(0, latestIndex);
    for (const [index, candidate] of candidates.slice(0, end).entries()) {
      if (index === latestIndex) continue;
      const { message, content, chunks, history } = candidate;
      const parts = retained.get(message.id);
      // When the old turn has settled on its final reply, a queued progress
      // notice with no delivery row would otherwise wait for history replay.
      // Restore it alongside superseded progress before the sender starts.
      const needsRecovery = history.some(
        ({ status }) =>
          status === 'superseded' ||
          (status === 'queued' && value.status === 'sent' && message.phase === 'progress'),
      );
      const prior = candidates[index - 1];
      // The old equality check returned the previous delivery status without
      // saving a new receipt or superseding an identical independent reply.
      const identicalToPrevious =
        prior &&
        history.length > 0 &&
        digest(prior.fingerprints) === digest(candidate.fingerprints);
      if (
        !parts &&
        !identicalToPrevious &&
        (!needsRecovery || history.some(({ status }) => status === 'sent'))
      )
        continue;
      const key = dialogKey(message.id);
      const storageKey = deliveryKey(this.bot, value.destination, key);
      if (this.store.setting<Delivery>(storageKey)) continue;
      const notificationId = this.legacyDialogId(value, message, message.phase);
      const order =
        index === 0
          ? { createdAt: value.createdAt, queuePosition: position }
          : this.legacyReplacementOrder(
              value,
              message,
              position,
              firstDelivery(history),
              index,
              false,
              slots,
            );
      const sent = !!parts && chunks.every((_, index) => parts[index]);
      this.store.setSetting(storageKey, {
        ...value,
        ...order,
        id: randomUUID(),
        content,
        options: {
          key,
          groupId,
          sessionRoute: true,
          replace: true,
          final: message.phase !== 'progress',
          order: message.at,
          notificationId,
        },
        status: sent ? 'sent' : 'queued',
        messages: parts ?? [],
      });
      migrated.add(storageKey);
      if (index > 0) replacements.add(storageKey);
    }
    if (previous.length && value.status !== 'sent') {
      replacements.add(deliveryKey(this.bot, value.destination, dialogKey(latest.id)));
      const proposed = notification.get(value.options.notificationId!);
      const first = firstDelivery(records(latest));
      const firstWasSent = previous.at(-1)?.history.some(({ status }) => status === 'sent');
      Object.assign(
        value,
        this.legacyReplacementOrder(
          value,
          latest,
          position,
          first,
          previous.length,
          !!firstWasSent && first === proposed?.at && value.attempts > 0,
          slots,
        ),
      );
    }
  }
  private orderMigratedReplies(migrated: Set<string>) {
    const groups = new Map<
      string,
      { key: string; value: Delivery; event: number; position: number; tie: number }[]
    >();
    const rows = this.store.db
      .prepare(
        `SELECT key,value,rowid AS position FROM settings WHERE key GLOB 'telegram.delivery:*'
       AND json_extract(value,'$.bot')=? AND json_extract(value,'$.status') IN ('queued','sending')
       ORDER BY COALESCE(json_extract(value,'$.queuePosition'), rowid),
         COALESCE(json_extract(value,'$.queuePositionTie'),rowid), rowid`,
      )
      .all(this.bot);
    const eventId = this.store.db.prepare(
      `SELECT MIN(id) AS id FROM events WHERE task_id=? AND type='daddy.message'
       AND json_extract(data,'$.messageId')=?`,
    );
    for (const row of rows) {
      const key = String(row.key);
      if (!migrated.has(key)) continue;
      const value = JSON.parse(String(row.value)) as Delivery;
      const id = value.options.key?.slice('dialog:'.length);
      const event = eventId.get(value.options.groupId ?? '', id ?? '')?.id;
      if (event == null) continue;
      const group = JSON.stringify([value.ownerId, value.destination, value.createdAt]);
      const replies = groups.get(group) ?? [];
      replies.push({
        key,
        value,
        event: Number(event),
        position: value.queuePosition ?? Number(row.position),
        tie: value.queuePositionTie ?? Number(row.position),
      });
      groups.set(group, replies);
    }
    for (const replies of groups.values()) {
      const chronological = [...replies].sort((a, b) => a.event - b.event);
      if (chronological.every((reply, index) => reply === replies[index])) continue;
      for (const [index, reply] of chronological.entries()) {
        // Keep the existing slots and their tie breakers when moving replies.
        reply.value.queuePosition = replies[index].position;
        reply.value.queuePositionTie = replies[index].tie;
        this.store.setSetting(reply.key, reply.value);
      }
    }
  }
  private legacyReplacementOrder(
    value: Delivery,
    message: Message,
    position: number,
    recordedAt: unknown,
    index: number,
    attempted: boolean,
    slots: LegacyReplySlot[],
  ) {
    const queuedAt = Date.parse(String(recordedAt ?? message.at));
    const createdAt = Number.isFinite(queuedAt)
      ? Math.max(value.createdAt, queuedAt)
      : value.createdAt;
    // The released sender overwrote the turn row. A command's journal event
    // can disambiguate a timestamp tie with a reply.
    const replyEvent = this.store.db
      .prepare(
        `SELECT MIN(id) AS id FROM events WHERE task_id=? AND type='daddy.message'
       AND json_extract(data,'$.messageId')=?`,
      )
      .get(message.taskId, message.id);
    const tied = this.store.db
      .prepare(
        `SELECT rowid AS position,value FROM settings WHERE key GLOB 'telegram.delivery:*'
       AND json_extract(value,'$.bot')=? AND json_extract(value,'$.ownerId') IS ?
       AND json_extract(value,'$.createdAt')<=?
       AND json_extract(value,'$.status') IN ('queued','sending','sent')
       AND json_extract(value,'$.options.operation') IS NULL
       AND COALESCE(json_extract(value,'$.options.notificationId'),'') NOT GLOB 'telegram:dialog:*'
       ORDER BY rowid`,
      )
      .all(this.bot, value.ownerId ?? null, createdAt);
    const recorded = tied.map((row) => ({
      menu: JSON.parse(String(row.value)) as Delivery,
      slot: Number(row.position),
    }));
    const time = new Date(createdAt).toISOString();
    const cards = recorded.filter(({ menu }) => menu.createdAt === createdAt);
    const events = this.legacyEvents(time);
    const scopes = this.store.db
      .prepare('SELECT group_id,data FROM telegram_topics')
      .all()
      .map((row) => ({
        subject: String(row.group_id),
        route: JSON.parse(String(row.data)) as TelegramDestination,
      }));
    const privateChat = this.store.setting<Pairing>('telegram.pairing')?.chatId;
    const subjectOf = (menu: Delivery) => {
      if (menu.options.groupId) return menu.options.groupId;
      const routes = scopes.filter(({ route }) => sameDestination(menu.destination, route));
      if (routes.length === 1) return routes[0].subject;
      if (menu.destination.chatId === privateChat && menu.destination.threadId === undefined)
        return undefined;
      return null;
    };

    const questionAnchors = recorded.flatMap(({ slot, menu }): LegacyReplySlot[] => {
      const match = /^telegram:question:(\d+):([^:]+):([^:]+)$/.exec(
        menu.options.notificationId ?? '',
      );
      if (!match || Number(match[1]) !== menu.ownerId) return [];
      const job = this.store.jobs(match[2]).find(({ id }) => id === match[3]);
      if (!job) return [];
      const result = this.store.db
        .prepare(
          "SELECT id FROM events WHERE task_id=? AND type='message.created' AND run_id=? ORDER BY id LIMIT 1",
        )
        .get(job.taskId, job.id);
      if (!result) return [];
      const transitions = this.store.db
        .prepare(
          `SELECT id, json_extract(data,'$.reason') AS reason FROM events
           WHERE task_id=? AND id>? AND type='task.state'
           AND json_extract(data,'$.state')='needs_input'
           AND json_extract(data,'$.generation')=? ORDER BY id`,
        )
        .all(job.taskId, Number(result.id), job.generation);
      const displayed = menu.content.text.split('\n\n').slice(2).join('\n\n');
      const compatible = transitions.filter(
        ({ reason }) =>
          typeof reason === 'string' &&
          (['en', 'ru'] as const).some(
            (locale) =>
              new TelegramText().markdown(translator(locale)(redact(reason))).text === displayed,
          ),
      );
      const choices = compatible.length ? compatible : transitions;
      return choices.length
        ? [
            {
              slot,
              value: menu,
              event: Number(choices[0].id),
              lastEvent: Number(choices.at(-1)!.id),
            },
          ]
        : [];
    });
    let previousResponse: number | undefined;
    const observationsBySlot = new Map(
      recorded.map(({ slot, menu }) => [
        slot,
        this.legacyObservations(menu, message.taskId, subjectOf),
      ]),
    );
    const confirmations = recorded.flatMap((card): LegacyCardEvidence[] => {
      const { menu, slot } = card;
      // One bot poller awaited command responses across all of the owner's chats.
      // Unsolicited dialog rows are outside this sequence.
      const choices = this.legacyConfirmationEvents(menu, events, subjectOf, previousResponse);
      if (
        choices.length ||
        observationsBySlot.get(slot)!.length ||
        this.legacyUtilityResponse(menu)
      )
        previousResponse = menu.createdAt;
      return choices.length
        ? [
            {
              card,
              choices,
              effect: true,
              fixed: menu.options.key?.startsWith('telegram:task:'),
            },
          ]
        : [];
    });
    const boundedConfirmations = this.legacyBoundedEvidence(confirmations);
    const confirmationBySlot = new Map(boundedConfirmations.map((item) => [item.card.slot, item]));
    const confirmationFloor = this.legacyCardBounds(boundedConfirmations, 1);
    const anchors = [
      ...slots,
      ...questionAnchors,
      ...boundedConfirmations.map(({ card, choices }) => ({
        slot: card.slot,
        event: confirmationFloor?.get(card.slot) ?? choices[0].earliest,
        value: card.menu,
      })),
    ];
    const evidence = recorded.flatMap((card): LegacyCardEvidence[] => {
      const confirmation = confirmationBySlot.get(card.slot);
      if (confirmation) return [confirmation];
      if (card.menu.createdAt !== createdAt) return [];
      const observations = observationsBySlot
        .get(card.slot)!
        .map((state) => ({
          state,
          intervals: this.legacyStateIntervals(
            state,
            recorded,
            events,
            time,
            message.taskId,
            subjectOf,
            anchors,
          ),
        }))
        .filter(({ intervals }) => intervals.length);
      const subject = this.legacyCardGroup(card.menu);
      let floor = -Infinity;
      if (!card.menu.options.key && subject) {
        for (const entity of card.menu.content.entities) {
          if (entity.type !== 'code') continue;
          const id = /^DADDY-([0-9a-f]{8})$/i.exec(
            card.menu.content.text.slice(entity.offset, entity.offset + entity.length),
          )?.[1];
          if (!id) continue;
          const imported = events.filter(
            (event) =>
              event.type === 'ticket.imported' &&
              event.data.groupId === subject &&
              event.subject.startsWith(id),
          );
          if (imported.length === 1) floor = Math.max(floor, imported[0].id);
        }
      }
      if (!observations.length && floor === -Infinity) return [];
      const intervals = observations.reduce(
        (left, { intervals }) =>
          left.flatMap((a) =>
            intervals.flatMap((b) => {
              const earliest = Math.max(a.earliest, b.earliest);
              const latest = Math.min(a.latest, b.latest);
              return earliest <= latest ? [{ earliest, latest }] : [];
            }),
          ),
        [{ earliest: floor, latest: Infinity }],
      );
      return intervals.length ? [{ card, choices: intervals, observations }] : [];
    });
    const viable = this.legacyBoundedEvidence(evidence);
    const earliest = this.legacyCardBounds(viable, 1);
    const latest = this.legacyCardBounds(viable, -1);
    const choicesBySlot = new Map(viable.map(({ card, choices }) => [card.slot, choices]));
    let before = position;
    let after = Infinity;
    for (const card of cards) {
      const { menu, slot } = card;
      if (menu.status === 'sent') continue;
      if (sameDestination(menu.destination, value.destination) && menu.attempts > 0) {
        before = Math.max(before, slot);
        continue;
      }
      if (replyEvent?.id == null) continue;
      const choices = choicesBySlot.get(slot);
      const first = earliest?.get(slot) ?? choices?.[0].earliest;
      const last = latest?.get(slot) ?? choices?.at(-1)?.latest;
      if (first === undefined || last === undefined) continue;
      if (last < Number(replyEvent.id)) before = Math.max(before, slot);
      if (first >= Number(replyEvent.id)) after = Math.min(after, slot);
    }
    if (replyEvent?.id != null)
      for (const anchor of slots) {
        if (
          anchor.value.id === value.id ||
          anchor.value.createdAt !== createdAt ||
          anchor.value.ownerId !== value.ownerId ||
          !sameDestination(anchor.value.destination, value.destination)
        )
          continue;
        if ((anchor.lastEvent ?? anchor.event) < Number(replyEvent.id))
          before = Math.max(before, anchor.slot);
        else if (anchor.event >= Number(replyEvent.id)) after = Math.min(after, anchor.slot);
      }
    if (!attempted)
      for (const { slot, menu } of cards)
        if (
          menu.status !== 'sent' &&
          sameDestination(menu.destination, value.destination) &&
          slot < after
        )
          before = Math.max(before, slot);
    const earlier = Math.min(before, after - 1);
    return { createdAt, queuePosition: earlier + index / (index + 1) };
  }
  private legacyEvents(time: string): LegacyMenuEvent[] {
    return this.store.db
      .prepare(
        `SELECT id,at,task_id,type,data FROM events WHERE at<=? AND type IN (
        'daddy.renamed','daddy.worker_configured','daddy.settings','preferences.changed',
        'automerge.setting','daddy.paused','daddy.resumed','daddy.created','ticket.imported','task.state','job.queued'
      ) ORDER BY id`,
      )
      .all(time)
      .map((row) => ({
        id: Number(row.id),
        at: String(row.at),
        subject: String(row.task_id),
        type: String(row.type),
        data: JSON.parse(String(row.data)) ?? {},
      }));
  }
  private legacyConfirmationEvents(
    menu: Delivery,
    events: LegacyMenuEvent[],
    subjectOf: (menu: Delivery) => string | null | undefined,
    previousResponse?: number,
  ): LegacyOrder[] {
    if (menu.options.key?.startsWith('telegram:task:')) {
      const event = this.store.db
        .prepare(
          `SELECT MIN(e.id) AS id FROM tasks t JOIN events e ON e.task_id=t.id
          WHERE json_extract(t.data,'$.createdByAction')=? AND e.type='ticket.imported'`,
        )
        .get(menu.options.key);
      return event?.id == null ? [] : [{ earliest: Number(event.id), latest: Number(event.id) }];
    }
    const matching = (candidate: Delivery, { type, data, subject }: LegacyMenuEvent) => {
      const scope = subjectOf(candidate);
      if (type !== 'preferences.changed' && scope !== undefined && scope !== subject) return false;
      return (['ru', 'en'] as const).some((locale) => {
        const t = translator(locale);
        const { text } = candidate.content;
        if (candidate.options.key?.startsWith('telegram:worker:'))
          return (
            type === 'daddy.worker_configured' &&
            typeof data.worker === 'number' &&
            !!data.profile &&
            text ===
              t(
                data.restarted
                  ? 'Worker {number} will resume the task · {profile}'
                  : 'Worker {number} model saved · {profile}',
                { number: data.worker, profile: profileText(data.profile as AgentProfile) },
              )
          );
        if (candidate.options.key) return false;
        if (type === 'daddy.renamed')
          return (
            typeof data.title === 'string' &&
            text === t('Session renamed: {title}', { title: data.title })
          );
        if (type === 'daddy.settings')
          return text.startsWith(t('Preset enabled for this session') + '\n');
        return (
          type === 'preferences.changed' &&
          data.locale === locale &&
          !candidate.options.deletePrevious &&
          text === t('Language updated.')
        );
      });
    };
    const time = new Date(menu.createdAt).toISOString();
    const lower = previousResponse === undefined ? '' : new Date(previousResponse).toISOString();
    return events
      .filter((event) => event.at >= lower && event.at <= time && matching(menu, event))
      .map(({ id }) => ({ earliest: id, latest: id }));
  }
  private legacyCardGroup(menu: Delivery) {
    const buttons = (menu.content as TelegramCard).buttons?.flat() ?? [];
    const callbacks = buttons.map(({ callback_data }) => callback_data ?? '');
    return callbacks
      .map((callback) => {
        const session = /^dad:(?:open|status):([^:]+)$/.exec(callback)?.[1];
        if (session) return session;
        const queue = /^dad:queue:([^:]+)(?::\d+)?$/.exec(callback)?.[1];
        if (queue && callbacks.includes(`dad:workers:${queue}`)) return queue;
      })
      .find(Boolean);
  }
  private legacyUtilityResponse(menu: Delivery): { locale?: 'en' | 'ru' } | undefined {
    if (menu.options.key || menu.options.notificationId) return;
    const buttons = (menu.content as TelegramCard).buttons?.flat() ?? [];
    const modules =
      buttons.some((button) => button.callback_data === 'dad:add-workspace') &&
      buttons.some((button) => button.callback_data === 'dad:workspaces');
    const picker =
      buttons.some((button) => button.callback_data === 'dad:discover') &&
      buttons.some((button) => button.callback_data === 'dad:add-workspace') &&
      buttons.some((button) => button.callback_data === 'dad:home');
    const reset =
      buttons.some(({ callback_data }) =>
        /^dad:limits:consume:[a-f0-9-]{36}$/.test(callback_data ?? ''),
      ) && buttons.some(({ callback_data }) => callback_data === 'dad:limits');
    const repository = buttons.some(({ callback_data }) =>
      /^dad:repo:[A-Za-z0-9_-]+:(use|browse|mode|copies|show)$/.test(callback_data ?? ''),
    );
    const { text, entities } = menu.content;
    const locale = (['en', 'ru'] as const).find((locale) => {
      const t = translator(locale);
      const errorHeading = '⚠️ ' + t('Could not complete the action');
      if (
        !buttons.length &&
        text.startsWith(errorHeading + '\n\n') &&
        entities.some(
          ({ offset, length, type }) =>
            offset === 0 && length === errorHeading.length && type === 'bold',
        )
      )
        return true;
      if (modules) return text.startsWith('🧩 ' + t('Modules on this server') + '\n');
      if (picker) return text === t('Choose a repository');
      if (reset) return text.startsWith('↻ ' + t('Use a reset') + '\n\n');
      if (repository)
        return (
          text.startsWith('📁 ' + t('Repository for this request') + '\n\n') ||
          (text.startsWith('⚙️ ' + t('Working copy settings') + '\n\n') &&
            buttons.filter(({ callback_data }) => callback_data?.endsWith(':mode')).length === 2)
        );
      if (buttons.some(({ callback_data }) => callback_data === 'dad:limits:refresh'))
        return (
          text.startsWith('📊 ' + t('Agent usage') + '\n') &&
          buttons.some(
            (button) =>
              button.callback_data === 'dad:limits:refresh' && button.text === t('Refresh limits'),
          )
        );
      return (
        (!buttons.length &&
          ((text.startsWith('📁 ' + t('Repository for next task') + '\n\n') &&
            text.endsWith(
              '\n\n' + t('Send the task now. The following message will use the defaults again.'),
            )) ||
            text ===
              '⚠️ ' +
                t('Could not complete the action') +
                '\n\n' +
                t('Usage controls are unavailable on this server.') ||
            text === t('Using workspace defaults') ||
            text ===
              t(
                'Use /task DESCRIPTION to queue work or /task DADDY-ID to check it. Plan checking is on by default. Use /task --no-plan -- DESCRIPTION to skip it. To choose a worker and model, send /task --worker NUMBER --model MODEL --effort EFFORT -- DESCRIPTION.',
              ) ||
            text === t('Send /group in the private bot chat to connect a Telegram group.') ||
            text ===
              t(
                'Send /rename followed by the new session name. Its Telegram topic will be renamed too.',
              ) ||
            text ===
              t('Use /worker NUMBER MODEL [EFFORT] [--force]. See /workers and /models.'))) ||
        (buttons.length === 1 &&
          buttons[0].text === t('Open private chat') &&
          /^https:\/\/t\.me\/\w+$/.test(buttons[0].url ?? '') &&
          (text === t('Send /cleanup in the private bot chat to manage disk cleanup.') ||
            text === t('Open the private bot chat for CLI updates.')))
      );
    });
    if (modules || picker || locale) return { locale };
  }
  private legacyObservations(
    menu: Delivery,
    groupId: string,
    subjectOf: (menu: Delivery) => string | null | undefined,
  ): LegacyObservation[] {
    const state = this.legacyObservation(menu, groupId, subjectOf);
    const observations = state ? [state] : [];
    if (menu.options.key) return observations;
    const utility = this.legacyUtilityResponse(menu);
    if (utility?.locale)
      observations.push({ subject: '_system', field: 'locale', value: utility.locale });
    const buttons = (menu.content as TelegramCard).buttons?.flat() ?? [];
    const group = this.legacyCardGroup(menu);
    const locales = ['ru', 'en'] as const;
    const { text, entities } = menu.content;
    const first = entities.find(({ offset, type }) => offset === 0 && type === 'bold');
    if (!buttons.length) {
      const language = locales.find((locale) => {
        const t = translator(locale);
        const heading = first && text.slice(0, first.length);
        const detailedHelp = entities.some(
          ({ offset, type, length }) =>
            offset === 0 && type === 'code' && /^\/[a-z]+(?: |$)/.test(text.slice(0, length)),
        );
        const scope =
          locale === 'ru'
            ? [
                'Доступна в личке и в подключённой группе.',
                'Доступна в личке бота.',
                'Доступна в теме подключённой группы.',
              ]
            : [
                'Available in private chat and the connected group.',
                'Available in the private bot chat.',
                'Available in a connected group topic.',
              ];
        return (
          (entities.length === 0 &&
            (text.startsWith(t('Instructions for this session') + '\n') ||
              text ===
                (locale === 'ru'
                  ? 'Неизвестная команда. Открой список через /help.'
                  : 'Unknown command. Use /help to see the list.'))) ||
          (heading === (locale === 'ru' ? 'Команды daddy' : 'daddy commands') &&
            entities.some(({ type }) => type === 'bot_command')) ||
          (detailedHelp && text.split('\n').some((line) => scope.includes(line))) ||
          (heading === '🧩 ' + t('Presets') &&
            text.startsWith(heading + '\n\n' + t('Preset library') + '\n'))
        );
      });
      if (language) observations.push({ subject: '_system', field: 'locale', value: language });
      return observations;
    }
    const sessions =
      first &&
      ['daddyloop', '👨‍💻 daddyloop'].includes(text.slice(0, first.length)) &&
      buttons.some((button) => button.callback_data === 'dad:new');
    if (sessions) {
      const language = locales.find((locale) =>
        buttons.some((button) => {
          const label = translator(locale)('New task');
          return (
            button.callback_data === 'dad:new' &&
            (button.text === label || button.text === '＋ ' + label)
          );
        }),
      );
      if (language) observations.push({ subject: '_system', field: 'locale', value: language });
      return observations;
    }
    const notifications = ['on', 'off', 'all'].every((mode) =>
      buttons.some((button) => button.callback_data === `notifications:${mode}`),
    );
    if (notifications) {
      const language = locales.find((locale) =>
        buttons.some(
          (button) =>
            button.callback_data === 'dad:settings' && button.text === translator(locale)('Back'),
        ),
      );
      if (language) observations.push({ subject: '_system', field: 'locale', value: language });
      return observations;
    }
    if (!group) return observations;
    const detail =
      entities.some(({ offset, type }) => offset === 0 && type === 'code') &&
      buttons.some(({ callback_data }) => /^dad:queue:[^:]+(?::\d+)?$/.test(callback_data ?? '')) &&
      buttons.some(({ callback_data }) => callback_data === `dad:workers:${group}`);
    if (!first && !detail) return observations;
    const heading = first ? text.slice(0, first.length) : '';
    const body = text.slice(heading.length);
    const has = (callback: string) =>
      buttons.some(({ callback_data }) => callback_data === callback);
    const pool =
      buttons.some(({ callback_data }) => callback_data?.startsWith(`dad:pool:${group}:`)) &&
      locales.some((locale) => heading === '⚙️ ' + translator(locale)('Worker pool'));
    const settings =
      has(`dad:models:${group}`) &&
      locales.some((locale) => heading === translator(locale)('Settings for this session'));
    const board = has(`dad:status:${group}`);
    const status =
      ['/task', '/queue', '/workers'].every((command) =>
        entities.some(
          (entity) =>
            entity.type === 'bot_command' &&
            text.slice(entity.offset, entity.offset + entity.length) === command,
        ),
      ) &&
      buttons.length === 1 &&
      has(`dad:open:${group}`) &&
      locales.some((locale) => buttons[0].text === translator(locale)('Back'));
    const language = locales.find((locale) =>
      buttons.some(
        (button) =>
          (button.callback_data === `dad:open:${group}` &&
            button.text === translator(locale)('Back')) ||
          (board &&
            button.callback_data === `dad:status:${group}` &&
            button.text === translator(locale)('Status')) ||
          (detail &&
            button.callback_data?.startsWith(`dad:queue:${group}`) &&
            button.text === translator(locale)('Task queue')),
      ),
    );
    if (language) {
      observations.push({ subject: '_system', field: 'locale', value: language });
      const t = translator(language);
      const queue = !status && heading === t('Task queue') && has(`dad:open:${group}`);
      if (queue || status || board || detail)
        observations.push(
          ...this.legacyTaskStates(menu, group, t, queue ? 'queue' : status ? 'status' : 'details'),
        );
      if (
        heading === t('Workers') &&
        body.endsWith(t('Change a model with /worker NUMBER MODEL [EFFORT].'))
      ) {
        for (const entity of entities) {
          if (entity.type !== 'bold') continue;
          const label = text.slice(entity.offset, entity.offset + entity.length);
          const number = Number(label.match(/\d+$/)?.[0]);
          if (!number || label !== t('Worker {number}', { number })) continue;
          const [profile, state, ...details] = text
            .slice(entity.offset + entity.length)
            .split('\n\n', 1)[0]
            .split('\n');
          const next = t('Next task · {profile}', { profile: '' });
          const configured = details.find((line) => line.startsWith(next))?.slice(next.length);
          const value =
            configured ??
            (profile.startsWith(' · ') && state === t('Free') ? profile.slice(3) : undefined);
          if (value) observations.push({ subject: group, field: `worker:${number}`, value });
        }
      }
    }
    if (!pool && !settings && !board && !status) return observations;
    const title = pool ? body.split('\n\n')[1] : settings ? body.split('\n')[1] : heading;
    if (title) observations.push({ subject: group, field: 'title', value: title });
    return observations;
  }
  private legacyTaskStates(
    menu: Delivery,
    group: string,
    t: ReturnType<typeof translator>,
    layout: 'queue' | 'status' | 'details',
  ): LegacyObservation[] {
    const { text, entities } = menu.content;
    const labels = new Set(
      [
        ...Object.values(statusLabels),
        'Waiting for review',
        'Assigned worker is waiting to start',
        'Task discussion in progress',
        'Waiting for your answer',
      ].map((label) => t(label)),
    );
    return entities.flatMap(({ type, offset, length }) => {
      if (type !== 'code') return [];
      const reference = /^DADDY-([0-9a-f]{8})$/i.exec(text.slice(offset, offset + length))?.[1];
      if (!reference) return [];
      const title =
        layout === 'details'
          ? entities.find(
              (entity) =>
                entity.type === 'bold' &&
                entity.offset >= offset + length &&
                /^ *$/.test(text.slice(offset + length, entity.offset)),
            )
          : undefined;
      const bodyStart = title ? title.offset + title.length : offset + length;
      const [tail, nextLine] = text.slice(bodyStart).split('\n', 2);
      const label =
        layout === 'queue'
          ? tail.split(' · ')[1]
          : layout === 'status'
            ? tail.split(' · ').at(-1)
            : nextLine;
      if (!label || !labels.has(label)) return [];
      const matching = this.store
        .tasks(group)
        .filter(({ id }) => id.toLowerCase().startsWith(reference.toLowerCase()));
      if (matching.length !== 1) return [];
      const subject = matching[0].id;
      const state: LegacyObservation[] = [
        { subject, field: 'taskPaused', value: label === t('Paused') },
      ];
      const waiting = [
        t('Waiting for a worker'),
        t('Assigned worker is waiting to start'),
      ].includes(label);
      if (waiting || label === t('Waiting for assignment'))
        state.push({ subject, field: 'taskQueuedRole', value: waiting ? 'author' : 'unassigned' });
      if (label === t('Waiting for review'))
        state.push({ subject, field: 'taskQueuedRole', value: 'reviewer' });
      if (label === t('Task discussion in progress'))
        state.push({ subject, field: 'taskDiscussion', value: true });
      if (label === t('Implementing the task'))
        state.push({ subject, field: 'taskImplementation', value: true });
      if (label === t('Waiting for your answer')) {
        state.push({ subject, field: 'taskInput', value: true });
        const endOfRow = text.indexOf('\n\n', bodyStart);
        const detail =
          layout === 'queue'
            ? entities.find(
                (entity) =>
                  entity.type === 'italic' &&
                  entity.offset > offset &&
                  (endOfRow < 0 || entity.offset < endOfRow),
              )
            : undefined;
        const autoMerge = (menu.content as TelegramCard).buttons
          ?.flat()
          .some(({ callback_data }) => callback_data?.startsWith('dad:tm:' + subject + ':'));
        const footer = autoMerge
          ? text.lastIndexOf('\n\n' + t('Auto-merge GitHub PRs') + ' · ')
          : -1;
        const endOfBody = footer > endOfRow ? footer : text.length;
        const pr = entities.find(
          ({ type, offset, length }) =>
            type === 'text_link' &&
            offset + length === endOfBody &&
            text.slice(offset, endOfBody) === 'PR' &&
            text.slice(offset - 2, offset) === '\n\n',
        );
        const endOfDetails = pr ? pr.offset - 2 : endOfBody;
        const question = detail
          ? text.slice(detail.offset, detail.offset + detail.length)
          : layout === 'details' && endOfRow !== -1
            ? text.slice(endOfRow + 2, endOfDetails)
            : undefined;
        if (question)
          state.push({
            subject,
            field:
              'taskQuestion:' + layout + ':' + (label === 'Waiting for your answer' ? 'en' : 'ru'),
            value: question,
          });
      }
      return state;
    });
  }
  private legacyObservation(
    menu: Delivery,
    groupId: string,
    subjectOf: (menu: Delivery) => string | null | undefined,
  ): LegacyObservation | undefined {
    if (menu.options.key) return;
    const buttons = (menu.content as TelegramCard).buttons?.flat() ?? [];
    for (const { text, callback_data: callback } of buttons) {
      const [, action, subject, value] = callback?.split(':') ?? [];
      if (callback?.startsWith('language:') && text.startsWith('✓ '))
        return { subject: '_system', field: 'locale', value: action };
      if (!subject) continue;
      if (action === 'pool' && value && text.startsWith('✓ '))
        return { subject, field: 'pool', value: Number(value) };
      if (action === 'sm') return { subject, field: 'autoMerge', value: value === 'off' };
      if (action === 'tm' && text.startsWith('✓ ')) return { subject, field: 'mode', value };
      if (action === 'pause' || action === 'resume')
        return { subject, field: 'paused', value: action === 'resume' };
    }
    const pool = buttons.find(({ callback_data }) =>
      /^dad:pool:[^:]+:[1-8]$/.test(callback_data ?? ''),
    );
    if (pool?.callback_data) {
      const subject = pool.callback_data.split(':')[2];
      const shown = menu.content.text.match(/(?:^|\n)(?:Pool|Пул): [1-8] → ([1-8])\./);
      if (shown) return { subject, field: 'pool', value: Number(shown[1]) };
      const settled = menu.content.text.match(/(?:^|\n)(?:Pool|Пул): ([1-8])\./);
      if (settled) return { subject, field: 'pool', value: Number(settled[1]) };
    }
    for (const locale of ['ru', 'en'] as const) {
      if (
        buttons.length ||
        menu.content.entities.length ||
        !menu.content.text.startsWith(translator(locale)('Instructions for this session') + '\n')
      )
        continue;
      // Private instruction cards lack an ID. Use a session only when the
      // topic identifies it or when it is the sole orchestrated session.
      const scope = subjectOf(menu);
      const known =
        scope === undefined &&
        this.store.groups().filter((group) => group.orchestrated).length === 1
          ? groupId
          : scope;
      if (known)
        return { subject: known, field: 'instructions:' + locale, value: menu.content.text };
    }
  }
  private legacyStateIntervals(
    observation: LegacyObservation,
    cards: LegacyCard[],
    events: LegacyMenuEvent[],
    time: string,
    groupId: string,
    subjectOf: (menu: Delivery) => string | null | undefined,
    anchors: LegacyReplySlot[],
  ): LegacyOrder[] {
    const { field, subject } = observation;
    const taskQuestion = field.startsWith('taskQuestion:');
    const worker = field.startsWith('worker:') ? Number(field.slice('worker:'.length)) : null;
    const types =
      worker !== null
        ? ['daddy.worker_configured', 'daddy.settings']
        : ['taskQueuedRole', 'taskDiscussion', 'taskImplementation'].includes(field)
          ? ['ticket.imported', 'task.state', 'job.queued']
          : field === 'taskInput' || taskQuestion
            ? ['ticket.imported', 'task.state']
            : field === 'taskPaused'
              ? ['task.state']
              : field === 'title'
                ? ['daddy.renamed']
                : field === 'locale'
                  ? ['preferences.changed']
                  : field === 'mode'
                    ? ['automerge.setting']
                    : field === 'paused'
                      ? ['daddy.created', 'daddy.paused', 'daddy.resumed']
                      : ['daddy.settings'];
    const valueOf = (type: string, data: Record<string, unknown>) => {
      if (worker !== null)
        return type === 'daddy.worker_configured' && data.profile
          ? profileText(data.profile as AgentProfile)
          : undefined;
      if (field === 'paused') return type === 'daddy.paused';
      if (field === 'taskPaused') return data.state === 'paused';
      if (field === 'taskInput') return data.state === 'needs_input';
      if (field === 'taskDiscussion') return type === 'job.queued' && data.kind === 'chat';
      if (field === 'taskImplementation') return type === 'job.queued' && data.kind === 'implement';
      if (taskQuestion) {
        if (data.state !== 'needs_input' || typeof data.reason !== 'string') return false;
        const t = translator(field.endsWith(':en') ? 'en' : 'ru');
        const reason = t(redact(data.reason)).trim();
        if (field.startsWith('taskQuestion:queue:')) {
          const line = reason.replace(/\s+/g, ' ');
          return line.length > 140 ? clipTitle(line, 139) + '…' : line;
        }
        return clipTitle(reason, 1000);
      }
      if (field === 'taskQueuedRole') {
        if (type === 'job.queued') return data.role;
        if (type === 'ticket.imported' || data.state === 'discussing') return 'unassigned';
        return undefined;
      }
      if (field === 'pool') return data.requestedWorkerLimit ?? data.workerLimit;
      return data[field];
    };
    const changes = events.filter(
      (event) =>
        event.at === time &&
        event.subject === subject &&
        types.includes(event.type) &&
        (event.type !== 'job.queued' || ['author', 'reviewer'].includes(String(event.data.role))) &&
        (worker === null ||
          event.type !== 'daddy.worker_configured' ||
          event.data.worker === worker),
    );
    if (!changes.length) return [];
    const prior = this.store.db
      .prepare(
        `SELECT id,type,data,at FROM events WHERE task_id=?
       AND type IN (SELECT value FROM json_each(?)) AND at<?
       AND (? IS NULL OR type!='daddy.worker_configured' OR json_extract(data,'$.worker')=?)
       AND (type!='job.queued' OR json_extract(data,'$.role') IN ('author','reviewer'))
       ORDER BY at DESC,id DESC LIMIT 1`,
      )
      .get(subject, JSON.stringify(types), time, worker, worker);
    let initial = prior && valueOf(String(prior.type), JSON.parse(String(prior.data)) ?? {});
    if (field === 'taskPaused' && typeof changes[0].data.previousState === 'string')
      initial = changes[0].data.previousState === 'paused';
    if (field === 'taskQueuedRole' && changes[0].data.previousState === 'discussing')
      initial = 'unassigned';
    // The most recent earlier card is another snapshot. Later journal
    // entries supersede it, including entries without a recorded value.
    const tick = Date.parse(time);
    for (let i = cards.length - 1; i >= 0; i--) {
      const earlier = cards[i].menu;
      if (earlier.createdAt >= tick) continue;
      if (prior && earlier.createdAt < Date.parse(String(prior.at))) break;
      const seen = this.legacyObservations(earlier, groupId, subjectOf).find(
        (item) => item.subject === subject && item.field === field,
      );
      if (!seen) continue;
      // A card at this timestamp may have been formed before any of its
      // events. Carry the final journal value (including unknown) forward.
      if (
        !prior ||
        earlier.createdAt > Date.parse(String(prior.at)) ||
        anchors.some(
          (anchor) =>
            anchor.slot < cards[i].slot &&
            anchor.event >= Number(prior.id) &&
            anchor.value.ownerId === earlier.ownerId,
        )
      )
        initial = seen.value;
      break;
    }
    const values = [initial, ...changes.map(({ type, data }) => valueOf(type, data))];
    return values.flatMap((value, index) =>
      value === undefined || value === observation.value
        ? [
            {
              earliest: changes[index - 1]?.id ?? -Infinity,
              latest: index === changes.length ? Infinity : changes[index].id - 1,
            },
          ]
        : [],
    );
  }
  private legacyBoundedEvidence(evidence: LegacyCardEvidence[]) {
    // A definite command receipt still constrains neighboring cards if
    // another compatible-looking event cannot fit in the persisted order.
    const upper = new Map<number, number>();
    let next = Infinity;
    for (const item of [...evidence].reverse()) {
      upper.set(item.card.slot, next);
      if (item.fixed) next = item.choices[0].latest;
    }
    let previous = -Infinity;
    return evidence.flatMap((item) => {
      if (item.fixed) {
        previous = item.choices[0].earliest;
        return [item];
      }
      const end = upper.get(item.card.slot)!;
      const choices = item.choices.flatMap(({ earliest, latest }) => {
        const start = Math.max(earliest, previous + Number(!!item.effect));
        const finish = Math.min(latest, end - Number(!!item.effect));
        return start <= finish ? [{ earliest: start, latest: finish }] : [];
      });
      return choices.length ? [{ ...item, choices }] : [];
    });
  }
  private legacyCardBounds(evidence: LegacyCardEvidence[], step: 1 | -1) {
    const bounds = new Map<number, number>();
    const observations = new Map<
      string,
      { value: LegacyObservation['value']; interval: LegacyOrder }
    >();
    let previous = step === 1 ? -Infinity : Infinity;
    let effect = previous;
    // The old poller queued command responses sequentially. At each step,
    // the extreme feasible choice leaves the most room for the other cards.
    // This applies across command types and across state observations.
    for (let i = step === 1 ? 0 : evidence.length - 1; evidence[i]; i += step) {
      const { card, choices, effect: consumesEvent, observations: states = [] } = evidence[i];
      let limit = previous;
      if (consumesEvent)
        limit = step === 1 ? Math.max(limit, effect + 1) : Math.min(limit, effect - 1);
      for (const { state } of states) {
        const seen = observations.get(JSON.stringify([state.subject, state.field]));
        if (seen && seen.value !== state.value)
          limit =
            step === 1
              ? Math.max(limit, seen.interval.latest + 1)
              : Math.min(limit, seen.interval.earliest - 1);
      }
      const interval =
        step === 1
          ? choices.find(({ latest }) => latest >= limit)
          : choices.findLast(({ earliest }) => earliest <= limit);
      if (!interval) return;
      previous = step === 1 ? Math.max(limit, interval.earliest) : Math.min(limit, interval.latest);
      if (consumesEvent) effect = previous;
      for (const { state, intervals } of states) {
        const snapshot = intervals.find(
          ({ earliest, latest }) => earliest <= previous && previous <= latest,
        )!;
        observations.set(JSON.stringify([state.subject, state.field]), {
          value: state.value,
          interval: snapshot,
        });
      }
      bounds.set(card.slot, previous);
    }
    return bounds;
  }
  private legacyDialogId(value: Delivery, message: Message, phase: Message['phase']) {
    const { chatId, threadId } = value.destination;
    return `telegram:dialog:${chatId}:${threadId ?? 0}:${message.id}${phase ? ':' + phase : ''}`;
  }
  private adoptLegacyRoute(value: Delivery) {
    const { options, destination } = value;
    const key = options.key ?? '';
    const question = key.match(/^telegram:question:(\d+):([^:]+):(.+?)(?::reminder:\d+)?$/);
    if (question && !options.reminder) {
      const task = this.store.tasks().find((task) => task.id === question[2]);
      const groupId = options.groupId ?? task?.groupId;
      if (!groupId || Number(question[1]) !== value.ownerId) return false;
      options.reminder = { groupId, taskId: question[2], request: question[3] };
    }
    if (options.sessionRoute !== undefined) return true;
    if (key.startsWith(childSession)) {
      const child = this.store
        .groups()
        .find((group) => group.id === key.slice(childSession.length));
      if (!child?.parentGroupId) return false;
      options.groupId = child.parentGroupId;
      options.sessionRoute = true;
      return true;
    }
    const status = key.startsWith('progress:') || options.operation === 'pin';
    const board = key.startsWith('telegram:daddy-intro:');
    const resources = key.startsWith('resources:');
    const rename = options.operation === 'renameTopic';
    const dialog = key.startsWith('telegram:dialog:') || key.startsWith('turn:');
    if (!status && !board && !resources && !rename && !dialog && !options.reminder) return true;
    let groupId = options.groupId ?? options.reminder?.groupId;
    if (!groupId && board) groupId = key.split(':')[3];
    if (!groupId && resources) groupId = key.slice('resources:'.length);
    if (!groupId && status) {
      let progressKey = key;
      if (options.operation === 'pin') {
        const card = this.store.db
          .prepare(
            `SELECT json_extract(value,'$.options.key') AS progressKey FROM settings
           WHERE key GLOB 'telegram.delivery:*' AND json_extract(value,'$.bot')=?
           AND json_extract(value,'$.destination.chatId')=?
           AND json_extract(value,'$.options.key') GLOB 'progress:*'
           AND EXISTS(SELECT 1 FROM json_each(settings.value,'$.messages') m
             WHERE json_extract(m.value,'$.id')=?) LIMIT 1`,
          )
          .get(this.bot, destination.chatId, options.pinMessageId ?? null);
        progressKey = String(card?.progressKey ?? '');
      }
      if (progressKey.startsWith('progress:')) {
        const card = this.store.db
          .prepare(
            "SELECT key FROM settings WHERE key GLOB 'telegram.progress:*' AND json_extract(value,'$.id')=?",
          )
          .get(progressKey.slice('progress:'.length));
        if (card) groupId = String(card.key).split(':')[2];
      }
    }
    if (!groupId && rename) {
      const sources = this.store.db
        .prepare(
          `SELECT DISTINCT task_id FROM operations WHERE id GLOB 'telegram:topic:*' AND status='done'
         AND json_extract(result,'$.chatId')=? AND json_extract(result,'$.threadId')=?
         AND json_extract(result,'$.ownerId')=? AND json_extract(result,'$.groupId')=task_id`,
        )
        .all(destination.chatId, destination.threadId ?? null, value.ownerId ?? null);
      if (sources.length === 1 && options.order) {
        const source = this.store.groups().find((group) => group.id === sources[0].task_id);
        if (source?.updatedAt === options.order && clipTitle(source.title) === value.content.text)
          groupId = source.id;
      }
    }
    if (!groupId) return !rename && destination.threadId === undefined;
    options.groupId = groupId;
    options.sessionRoute = !board || destination.threadId !== undefined;
    return true;
  }
  private sessionDestination(groupId: string, pair: Pairing, room: Room | null | undefined) {
    if (!room || room.ownerId !== pair.userId) return { chatId: pair.chatId };
    const row = this.store.db
      .prepare('SELECT data FROM telegram_topics WHERE id=?')
      .get(`${room.ownerId}:${room.chatId}:${groupId}`);
    if (!row) return;
    const { chatId, threadId } = JSON.parse(String(row.data)) as TelegramDestination;
    return { chatId, threadId };
  }
  private restoreChildDestination(key: string, value: Delivery) {
    const { options } = value;
    if (!options.key?.startsWith(childSession) || !options.groupId || value.messages.some(Boolean))
      return key;
    const acknowledged = this.store.db
      .prepare(
        `SELECT 1 FROM settings WHERE key GLOB 'telegram.delivery:*' AND key<>?
       AND json_extract(value,'$.bot')=? AND json_extract(value,'$.ownerId')=?
       AND json_extract(value,'$.options.key')=?
       AND EXISTS (SELECT 1 FROM json_each(settings.value,'$.messages')
         WHERE json_extract(json_each.value,'$.id') IS NOT NULL) LIMIT 1`,
      )
      .get(key, this.bot, value.ownerId ?? null, options.key);
    if (acknowledged) {
      value.status = 'cancelled';
      return key;
    }
    const pair = this.store.setting<Pairing>('telegram.pairing');
    if (!pair || value.ownerId !== pair.userId) return key;
    const route = this.sessionDestination(
      options.groupId,
      pair,
      this.store.setting<Room>('telegram.group'),
    );
    if (!route || sameDestination(route, value.destination)) return key;
    const replacement = deliveryKey(this.bot, route, options.key);
    const destination = this.store.setting<Delivery>(replacement);
    if (destination) {
      if (destination.status !== 'cancelled' || destination.messages.some(Boolean)) {
        value.status = 'cancelled';
        return key;
      }
      // The earlier route was cancelled before Telegram acknowledged it.
      // Revive its slot with the pending operation and preserve its backoff.
      const revived = { ...value, destination: route };
      this.store.transaction(() => {
        this.store.setSetting(replacement, revived);
        this.store.db.prepare('DELETE FROM settings WHERE key=?').run(key);
      });
      value.destination = route;
      return replacement;
    }
    value.destination = route;
    this.store.db
      .prepare('UPDATE settings SET key=?,value=? WHERE key=?')
      .run(replacement, JSON.stringify(value), key);
    return replacement;
  }
  private currentChildCard(value: Delivery): TelegramCard {
    const content: TelegramCard = structuredClone(value.content);
    const key = value.options.key;
    if (!key?.startsWith(childSession) || value.messages.some(Boolean)) return content;
    const childId = key.slice(childSession.length);
    const pair = this.store.setting<Pairing>('telegram.pairing');
    const route =
      pair && this.sessionDestination(childId, pair, this.store.setting<Room>('telegram.group'));
    content.buttons = content.buttons?.map((row) =>
      row.map(({ text }) =>
        route?.threadId === undefined
          ? { text, callback_data: `dad:open:${childId}` }
          : {
              text,
              url: `https://t.me/c/${String(route.chatId).replace(/^-100/, '')}/${route.threadId}`,
            },
      ),
    );
    return content;
  }
  get drainingInBackground() {
    return this.timer !== undefined;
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
  private save(key: string, value: Delivery, rescheduled = false) {
    if (rescheduled) {
      this.store.transaction(() => {
        this.store.db
          .prepare('UPDATE settings SET rowid=(SELECT MAX(rowid)+1 FROM settings) WHERE key=?')
          .run(key);
        this.store.setSetting(key, value);
      });
      this.pending.delete(key);
    } else this.store.setSetting(key, value);
    if (['queued', 'sending'].includes(value.status)) this.pending.set(key, value);
    else this.pending.delete(key);
  }
  private pickerRequest(value: Delivery) {
    const keyboard = (value.content as TelegramCard).replyKeyboard;
    if (!keyboard) return;
    const requestId = keyboard.keyboard[0]?.[0]?.request_chat.request_id;
    const current = this.store.setting<{ id: number; userId: number; expiresAt: string }>(
      'telegram.workspaceRequest',
    );
    if (current?.id === requestId && current?.userId === value.ownerId) return current;
  }
  private valid(value: Delivery) {
    // A superseded reservation is removed, never sent as an empty message.
    if (value.options.groupSelectionHold !== undefined) return false;
    if ((value.content as TelegramCard).replyKeyboard && !this.pickerRequest(value)) return false;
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
    const pair = this.store.setting<Pairing>('telegram.pairing');
    const room = this.store.setting<Room>('telegram.group');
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
    if (value.options.sessionRoute && value.options.groupId) {
      const groupId = value.options.groupId;
      const row = this.store.db.prepare('SELECT data FROM review_groups WHERE id=?').get(groupId);
      const group = row && (JSON.parse(String(row.data)) as ReviewGroup);
      if (!group || group.deletedAt) return false;
      const route = pair && this.sessionDestination(groupId, pair, room);
      if (!route || !sameDestination(route, value.destination)) return false;
      if (route.threadId !== undefined) return true;
      const key = value.options.key;
      const id = key?.startsWith('dialog:') ? key.slice('dialog:'.length) : undefined;
      const message = id && this.store.messageById(groupId, id);
      return (
        !message ||
        message.sender !== 'agent' ||
        privateAgentReplyAllowed(this.store, group, message)
      );
    }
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
      floodRecovery: this.joinsFloodRecovery(destination, options),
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
  private enqueuePin(
    destination: TelegramDestination,
    messageId: number,
    options: DeliveryOptions,
  ) {
    const key = prefix + digest([this.bot, 'pin', destination.chatId, messageId]);
    const pinOptions: DeliveryOptions = {
      operation: 'pin',
      pinMessageId: messageId,
      groupId: options.groupId,
      sessionRoute: options.sessionRoute,
      pinWarning: options.pinWarning,
    };
    const existing = this.pending.get(key) ?? this.store.setting<Delivery>(key);
    if (existing) {
      if (existing.status === 'sent') return;
      const staleRoute = existing.status === 'cancelled' && !existing.error;
      const legacy = !existing.options.pinWarning && !!options.pinWarning;
      const recovering =
        existing.pinPermissionDenied ||
        (existing.status === 'cancelled' && pinPermissionDenied(existing.error));
      if (!staleRoute && !legacy && !recovering) return;
      // Older pin jobs did not carry the status card's route or warning.
      existing.options = pinOptions;
      if (existing.status === 'cancelled' || recovering) {
        existing.status = 'queued';
        existing.nextAttemptAt = this.clock();
      }
      this.save(key, existing);
      return;
    }
    this.save(key, this.createDelivery(destination, new TelegramText(), pinOptions));
  }
  dialogMentionNotification(
    destination: TelegramDestination,
    messageId: string,
    originalId: string,
  ) {
    const current = this.store.setting<Delivery>(
      deliveryKey(this.bot, destination, dialogKey(messageId)),
    );
    if (!current) return;
    if (current.options.mention || current.mentionDelivered)
      return current.options.notificationId ?? originalId;
    if (current.status === 'sent' && current.options.final) return originalId + ':question';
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
  wasDelivered(destination: TelegramDestination, key: string) {
    return this.store.setting<Delivery>(this.deliveryKey(destination, key))?.status === 'sent';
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
    let rescheduled = false;
    if (value) {
      if (
        value.status !== 'cancelled' &&
        ((value.options.final && !options.final) ||
          (options.order && value.options.order && options.order < value.options.order))
      )
        return { status: 'superseded', deliveryId: value.id };
      if (
        !options.replace &&
        value.status !== 'cancelled' &&
        (value.options.groupSelectionHold === undefined || options.groupSelectionHold !== undefined)
      )
        return { status: value.status === 'sent' ? 'sent' : 'queued', deliveryId: value.id };
      if (
        value.status !== 'cancelled' &&
        digest([
          value.content,
          value.options.final,
          value.options.pinWarning,
          value.options.pin,
          value.options.mention,
        ]) === digest([content, options.final, options.pinWarning, options.pin, options.mention])
      ) {
        if (value.status === 'sent' && options.pin && value.messages[0])
          this.enqueuePin(destination, value.messages[0].id, options);
        return { status: value.status === 'sent' ? 'sent' : 'queued', deliveryId: value.id };
      }
      if (
        value.options.notificationId &&
        value.options.notificationId !== options.notificationId &&
        value.status !== 'sent'
      )
        this.store.db
          .prepare("UPDATE notifications SET status='superseded' WHERE id=?")
          .run(value.options.notificationId);
      if (
        options.mention &&
        options.final &&
        !value.options.mention &&
        value.messages.length > 0 &&
        (!value.options.final || options.notificationId?.endsWith(':question'))
      )
        value.mentionOnPromotion = true;
      value.content = structuredClone(content);
      value.options = {
        ...options,
        requestedMenu: value.options.requestedMenu,
        menuTopicGroupId: value.options.menuTopicGroupId,
        deletePrevious: value.options.deletePrevious ?? options.deletePrevious,
      };
      if (value.status === 'sent') {
        value.floodRecovery = this.joinsFloodRecovery(destination, value.options);
        // Old turn rows retain their slot when replaced. Current deliveries
        // enqueue a fresh operation when editing a confirmed message.
        rescheduled = !value.options.key?.startsWith('turn:');
        if (rescheduled) {
          value.createdAt = this.clock();
          value.queuePosition = undefined;
          value.queuePositionTie = undefined;
        }
      }
      value.revision++;
      value.status = 'queued';
      value.nextAttemptAt = this.clock();
    } else value = this.createDelivery(destination, content, options);
    this.save(key, value, rescheduled);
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
        if (lane === 'ordered' && !this.drainingInBackground) await sending;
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
    if (
      !value.options.reminder &&
      !value.options.mention &&
      !/^telegram:(question|dialog):/.test(id ?? '')
    )
      return chunk;
    const stopped =
      id?.startsWith('telegram:question:') && /:(review-limit|architecture-stop):/.test(id);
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
    // Finishing a predecessor can start a drain in the other lane.
    while (this.running.size) await Promise.all(this.running.values());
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
          const activationReplies = new Set<string>();
          const earlierFloodWait = new Set<string>();
          const selection = this.store.setting<GroupSelectionIdentity | null>(groupSelectionKey);
          const ready = [...this.pending.entries()]
            .sort(
              (a, b) =>
                Number(a[1].options.operation === 'pin') - Number(b[1].options.operation === 'pin'),
            )
            .find(([key, value]) => {
              const route = isIndependent(value) ? key : digest(value.destination);
              if (laneFor(value.options) !== lane) {
                if (value.floodRecovery) earlierFloodWait.add(route);
                // The first status card and bot setup always precede the menu.
                if (lane === 'menu' && this.precedesRequestedMenu(value))
                  activationReplies.add(route);
                return false;
              }
              if (seen.has(route)) return false;
              seen.add(route);
              if (activationReplies.has(route)) return false;
              if (earlierFloodWait.has(route)) return false;
              if (
                selection &&
                value.options.groupSelectionHold === groupSelectionHold(selection) &&
                value.ownerId === selection.ownerId
              )
                return false;
              return value.nextAttemptAt <= this.clock() && !attempted.has(key);
            });
          if (!ready) break;
          attempted.add(ready[0]);
          const heldMenu = lane === 'ordered' && this.precedesRequestedMenu(ready[1]);
          const retry = await this.attempt(...ready);
          if (retry) attempted.delete(ready[0]);
          const removed = !this.pending.has(ready[0]);
          const released = heldMenu && (removed || !this.precedesRequestedMenu(ready[1]));
          if (released || (removed && ready[1].floodRecovery)) {
            const other = lane === 'ordered' ? 'menu' : 'ordered';
            if (this.running.has(other)) this.wake.add(other);
            else void this.flushLane(other, limit);
          }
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
  private joinsFloodRecovery(destination: TelegramDestination, options: DeliveryOptions) {
    if (options.operation === 'pin' || options.operation === 'reaction') return false;
    return (
      this.clock() < this.rateLimitUntil ||
      [...this.pending.values()].some(
        (value) => value.floodRecovery && sameDestination(value.destination, destination),
      )
    );
  }
  private precedesRequestedMenu(value: Delivery) {
    return (
      value.options.groupSelectionHold !== undefined ||
      value.options.key?.startsWith('group-selection:') ||
      (value.destination.threadId !== undefined &&
        value.options.pin &&
        value.options.key?.startsWith('progress:') &&
        !value.messages[0])
    );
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
        this.store.transaction(() => {
          this.store.setSetting(`telegram.deliveryLimit:${this.bot}`, this.rateLimitUntil);
          for (const [key, value] of this.pending)
            if (
              !isIndependent(value) &&
              (value.status === 'queued' || value.status === 'sending')
            ) {
              value.floodRecovery = true;
              this.save(key, value);
            }
        });
      }
      throw error;
    }
  }
  private async attempt(key: string, value: Delivery) {
    const restored = this.restoreChildDestination(key, value);
    if (restored !== key) {
      this.pending.delete(key);
      this.save(restored, value);
      return;
    }
    if (value.status === 'cancelled' || !this.valid(value)) {
      value.status = 'cancelled';
      value.error = undefined;
      if (
        value.options.reminder &&
        value.options.notificationId &&
        !reminderOpen(this.store, value.options.reminder)
      )
        this.store.db
          .prepare("UPDATE notifications SET status='superseded',at=? WHERE id=?")
          .run(new Date(this.clock()).toISOString(), value.options.notificationId);

      this.save(key, value);
      return;
    }
    const revision = value.revision,
      original = this.currentChildCard(value),
      options = { ...value.options };
    const picker = this.pickerRequest(value);
    if (picker) {
      // A queued picker receives a full validity window at delivery time.
      const expiresAt = new Date(
        Math.max(Date.parse(picker.expiresAt), this.clock() + 10 * 60000),
      ).toISOString();
      this.store.setSetting('telegram.workspaceRequest', { ...picker, expiresAt });
    }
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
              name: original.text,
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
      const mention =
        !value.mentionDelivered &&
        options.mention &&
        reminderOpen(this.store, options.mention.question)
          ? options.mention
          : undefined;
      // Telegram edits do not generate a fresh mention. If the progress was already
      // visible, send the mention as a reply to that message after finalization.
      const mentionAsReply = mention && value.mentionOnPromotion && value.messages.length > 0;
      const content =
        mention && !mentionAsReply
          ? { ...original, ...new TelegramText().append(mention.text).append(original) }
          : original;
      const chunks = splitTelegramText(content);
      for (let i = 0; i < chunks.length; i++) {
        if (value.revision !== revision || !this.valid(value)) break;
        if (mention && !mentionAsReply && !reminderOpen(this.store, mention.question)) {
          value.status = 'queued';
          this.save(key, value);
          return true;
        }
        const chunk = i === 0 ? this.noticeChunk(value, chunks[i]) : chunks[i];
        const body = partBody(value.destination, content, chunks, i, chunk);
        const fingerprint = digest(body);
        const existing = value.messages[i];
        if (existing?.fingerprint === fingerprint) continue;
        if (existing) {
          try {
            await this.call(
              'editMessageText',
              { ...body, message_id: existing.id },
              controller.signal,
            );
          } catch (error) {
            if (/message to edit not found/i.test(String(error))) {
              value.messages[i] = null;
              value.status = 'queued';
              this.save(key, value);
              // Rebuild from current routing and notification state before resending.
              return true;
            }
            if (!/message is not modified/i.test(String(error))) throw error;
          }
        }
        if (existing) {
          existing.fingerprint = fingerprint;
        } else {
          const result = await this.call<{ message_id: number }>(
            'sendMessage',
            {
              ...body,
              ...(options.replyMessageId
                ? {
                    reply_parameters: {
                      message_id: options.replyMessageId,
                      allow_sending_without_reply: true,
                    },
                  }
                : {}),
              ...(value.destination.threadId === undefined
                ? {}
                : { message_thread_id: value.destination.threadId }),
            },
            controller.signal,
          );
          if (!Number.isSafeInteger(result?.message_id) || result.message_id <= 0)
            throw new Error('Telegram did not return a message ID');
          value.messages[i] = { id: result.message_id, fingerprint };
          if (
            !options.mention &&
            value.options.final &&
            value.options.mention &&
            (!options.final || value.options.notificationId?.endsWith(':question'))
          )
            value.mentionOnPromotion = true;
        }
        this.save(key, value);
      }
      while (
        value.revision === revision &&
        this.valid(value) &&
        value.messages.length > chunks.length
      ) {
        const part = value.messages.at(-1);
        if (!part) {
          value.messages.pop();
          continue;
        }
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
          this.enqueuePin(value.destination, value.messages[0].id, options);
        if (mentionAsReply && mention && value.messages[0]) {
          const reply = deliveryKey(this.bot, value.destination, `mention:${options.key}`);
          if (!this.store.setting<Delivery>(reply))
            this.save(
              reply,
              this.createDelivery(value.destination, mention.text, {
                groupId: options.groupId,
                sessionRoute: options.sessionRoute,
                reminder: mention.question,
                replyMessageId: value.messages[0].id,
              }),
            );
        }
        value.status = 'sent';
        if (options.requestedMenu) value.sentAt ??= this.clock();
        value.error = undefined;
        value.attempts = 0;
        if (options.notificationId)
          this.store.db
            .prepare("UPDATE notifications SET status='sent',at=? WHERE id=?")
            .run(new Date(this.clock()).toISOString(), options.notificationId);
        if (
          options.deletePrevious &&
          !value.messages.some((part) => part?.id === options.deletePrevious!.messageId)
        ) {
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
        if (pinPermissionDenied(error)) {
          value.status = 'queued';
          value.nextAttemptAt = this.clock() + 60000;
          value.pinPermissionDenied = true;
          value.error = redact(description);
          if (options.pinWarning) {
            const warning = deliveryKey(
              this.bot,
              value.destination,
              `pin-warning:${options.pinMessageId}`,
            );
            this.store.transaction(() => {
              if (!this.store.setting<Delivery>(warning))
                this.save(
                  warning,
                  this.createDelivery(
                    value.destination,
                    new TelegramText().add(options.pinWarning!),
                    { groupId: options.groupId, sessionRoute: options.sessionRoute },
                  ),
                );
              this.save(key, value);
            });
          } else this.save(key, value);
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
        (options.operation === 'reaction' || original.replyKeyboard) &&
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
      if (value.revision === revision && options.notificationId)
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
