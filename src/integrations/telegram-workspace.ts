import { canVerifyMerge } from '../core/pr-routing.js';
import {
  commitTelegramOperation,
  operationDestination,
  resultKey,
  type TelegramOperationResult,
} from './telegram-receipts.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { isAbsolute } from 'node:path';
import {
  repositorySelectionSchema,
  workspaceSchema,
  workspaceScope,
} from '../core/workspace-registry.js';
import { sessionInstructionsSchema, type SessionInstructions } from '../core/instructions.js';
import { profileSchema } from '../core/agents.js';
import { presetParts } from '../core/preset-parts.js';
import {
  taskRequestKey,
  reminderOpen,
  nextReminderId,
  privateAgentReplyAllowed,
  hasReplyAfterQuestion,
  latestDialogQuestionId,
  type OwnerQuestion,
} from './telegram-reminders.js';
import { commandHelp } from './telegram-commands.js';
import { githubBackoff } from '../providers/github-quota.js';
import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto';
import type { Daddy, ExpectedReviewLimit } from '../core/daddy.js';
import {
  sameAgentProfile,
  sameRevision,
  assertTaskVersion,
  type AgentProfile,
  AppError,
  now,
  type Event,
  type ReviewGroup,
  type Task,
  type ExpectedTask,
  revisionOf,
  type TelegramReply,
} from '../core/types.js';
import { redact } from '../core/security.js';
import type { TelegramApi, Update } from './telegram.js';
import { TelegramText, safeLink, type TelegramCard } from './telegram-text.js';
import {
  daddyHome,
  workspacePicker,
  daddyBoard,
  poolCard,
  botSettings,
  sessionSettings,
} from './daddy-cards.js';
import { TelegramProgress } from './telegram-progress.js';
import { translator, type Locale } from '../i18n/index.js';
import {
  notificationAction,
  notificationCommand,
  notificationPreferences,
} from './notifications.js';
import type { Workspace } from '../core/types.js';
import type { RepositorySelection } from '../core/workspace-registry.js';
import type { UsageBackend, ResetPlan } from '../core/usage.js';
import { usageLines, resetOutcomeText } from '../client/usage.js';
import { VoiceInbox, type VoiceRoute, type VoiceJob } from './voice-inbox.js';
import type { Speech } from '../runtime/speech.js';
import type { ResourceStatus } from '../core/types.js';
import { setLocale } from '../core/preferences.js';
import { notificationsCard } from './telegram-cards.js';
import { languageCard } from './telegram-meta.js';
import { instructionCommand, instructionLines } from '../client/instructions.js';
import { InstructionSources, instructionSourceSchema } from '../ops/instruction-sources.js';
import { InstructionPresets } from '../core/instruction-presets.js';
import { findPreset, selectPreset, presetLines } from '../client/presets.js';
import { isGitAddress, parseGitSource } from '../modules/repositories/git-source.js';
import { clipTitle } from '../core/session-title.js';
import { moduleCatalogue } from '../modules/catalogue.js';
import {
  dialogKey,
  groupSelectionHold,
  groupSelectionKey as selectionKey,
} from './telegram-delivery.js';
import {
  deliveryStatus,
  legacyCreationGoalKey,
  sessionCreationResultKey,
} from './telegram-delivery.js';
import { autoMergeSettings, githubActivityStatus, sessionAutoMerge } from '../core/auto-merge.js';
import {
  canResumeAfterReviewLimit,
  canWaiveChecks,
  checkWaiverReasonLimit,
  heldAtReviewLimit,
  repeatedArchitectureReason,
  taskReference,
  taskStatus,
} from '../core/task-activity.js';
import {
  workerPool,
  workerSlots,
  workerSlotProfiles,
  workerTaskProfiles,
} from '../core/worker-pool.js';
import { profileText, taskActivity } from '../core/task-activity.js';
import {
  parseTaskInput,
  parseWorkerInput,
  queueCard,
  queuedTaskCard,
  taskCard,
  taskCommands,
  taskReferenceId,
  workersCard,
} from './telegram-tasks.js';
type Pair = { chatId: number; userId: number; ownerLabel?: string };
type Room = { chatId: number; title: string; ownerId: number };
type Topic = { chatId: number; threadId: number; groupId: string; ownerId: number; title?: string };
type GroupSelection = {
  updateId?: number;
  requestId: number;
  chatId: number;
  ownerId: number;
  ownerChatId: number;
  result?: { room: Room } | { error: string };
};
type Destination = { chatId: number; threadId?: number };
type InstructionTarget = { id: string; generation: number; instructions?: SessionInstructions };
const guardedCallback = /^dad:(?:pause:|resume:|sm:|tm:|arch-reset:|pool:[a-f0-9-]{36}:)/;
type CardAction = {
  kind: 'card';
  data: string;
  groupId: string;
  generation: number;
  taskId?: string;
  taskGeneration?: number;
  revision?: Task['revision'];
  settings: string;
};
type RepoChoice = {
  destination: Destination;
  ownerId: number;
  workspace: Workspace;
  groupId?: string;
  input?: RepositorySelection;
  expiresAt: string;
  creationExpiresAt?: string;
  creationId?: string;
  creationBot?: string | number;
};
type LegacyCompetingChoice = {
  key: string;
  destination: Destination;
  deadline: number;
  goal?: string;
};
type SessionCreation = {
  text?: string;
  workspaceId?: string;
  expiresAt: string;
  id?: string;
  messageId?: number;
  bot?: string | number;
};

type DisplacedCreation = SessionCreation & { existingGroups: string[] };

type CreationPicker = {
  kind: 'creation-picker';
  bot: string | number;
  request: string | null;
  latest: string | null;
  workspaceIds: string[];
  opening?: string | number;
};
function telegramReply(message: Update['message']): TelegramReply | undefined {
  if (!message) return;
  const parent = message.reply_to_message;
  const quote = message.quote?.text && redact(message.quote.text.slice(0, 4096));
  // External quotes carry only the excerpt Telegram provided in this chat.
  if (
    !parent ||
    parent.chat.id !== message.chat.id ||
    (parent.message_thread_id !== undefined &&
      parent.message_thread_id !== message.message_thread_id)
  )
    return quote ? { quote } : undefined;
  if (parent.forum_topic_created || (parent.message_id === message.message_thread_id && !quote))
    return;
  const author = parent.from?.username ? '@' + parent.from.username : parent.from?.first_name;
  const text = parent.text ?? parent.caption;
  return {
    messageId: parent.message_id,
    author: author && redact(author.slice(0, 128)),
    text: text && redact(text.slice(0, 4096)),
    quote: quote || undefined,
  };
}
const taskChoiceLifetime = 600_000;

type PendingSessionCommand = {
  update: Update;
  bot?: number | string;
  invitation?: string;
  expiresAt: number;
  selected?: string;
  generations?: Record<string, number>;
};
type TaskChoice = {
  kind: string;
  groupId: string;
  update: Update;
  pendingKey: string;
  invitation?: string;
  generation: number;
};
type TaskChoiceResult = {
  ownerId: number;
  destination: Destination;
  groupId: string;
  taskId: string;
};

export class TelegramWorkspace {
  private pending = Promise.resolve();
  private menuReplies = Promise.resolve();
  private stopped = false;
  private topics = new Map<string, Promise<Topic>>();
  private voice?: VoiceInbox;
  private reminderTimer?: NodeJS.Timeout;
  private retryTimer?: NodeJS.Timeout;
  private progress: TelegramProgress;
  constructor(
    readonly daddy: Daddy,
    private api: TelegramApi,
    private username: string,
    private locale: () => Locale,
    private usage?: UsageBackend,
  ) {
    this.progress = new TelegramProgress(
      daddy.engine.store,
      api,
      `telegram.progress:${username}:`,
      locale,
      (groupId, previous) => {
        const pair = this.pair();
        if (!pair) return;
        const room = this.room();
        if (room) return this.topic(room, groupId);
        if (
          this.store.setting<string>('telegram.currentDaddy') === groupId ||
          (previous?.ownerId === pair.userId && previous.chatId === pair.chatId)
        )
          return { chatId: pair.chatId, ownerId: pair.userId };
      },
    );
  }
  configureVoice(dataDir: string, speech: Speech, resources: () => ResourceStatus) {
    this.voice = new VoiceInbox(
      this.store,
      dataDir,
      speech,
      (id, signal) => this.api.downloadVoice(id, signal),
      (job, signal) => this.deliverVoice(job, signal),
      async (job) => {
        const pair = this.pair();
        if (!pair || pair.userId !== job.route.ownerId) return;
        const destination =
          job.route.chatId === pair.chatId || this.room()?.chatId === job.route.chatId
            ? job.route
            : pair.chatId;
        await this.api.send(
          destination,
          new TelegramText()
            .add('🎙️ ' + this.t('Voice message was not sent to daddy'), 'bold')
            .add('\n\n' + this.t(job.error ?? 'Voice recognition failed'))
            .add(job.text ? '\n\n' + job.text : ''),
        );
      },
      resources,
    );
  }
  private groupSelection?: { controller: AbortController; running: Promise<void> };
  start() {
    this.voice?.start();
    void this.resumeGroupSelection();
    this.replay();
    this.remindOwners();
    this.reminderTimer = setInterval(() => this.remindOwners(), 60000);
    this.reminderTimer.unref();
    this.progress.start();
    this.pruneActions();
    this.retryTimer = setInterval(() => {
      void this.resumeGroupSelection();
      for (const row of this.store.db
        .prepare("SELECT key,value FROM settings WHERE key LIKE 'telegram.eventRetry:%'")
        .all()) {
        const retry = JSON.parse(String(row.value)) as { groupId: string; nextAt: number } | null;
        if (!retry || retry.nextAt > Date.now() || this.stopped) continue;
        this.store.setSetting(String(row.key), { ...retry, nextAt: Date.now() + 60000 });
        const group = this.daddy.sessions().find((group) => group.id === retry.groupId);
        if (group) this.replayGroup(group, true);
      }
    }, 1000);
    this.retryTimer.unref();
  }
  private questionForReceipt(
    receipt:
      | { question?: unknown; deliveryKey?: unknown; groupId?: unknown; notificationId?: unknown }
      | undefined,
    ownerId: number,
  ): OwnerQuestion | undefined {
    if (typeof receipt?.question === 'string') return JSON.parse(receipt.question) as OwnerQuestion;
    const key = receipt?.deliveryKey;
    if (typeof key !== 'string') return;
    if (key.startsWith(`telegram:question:${ownerId}:`)) {
      const [, , , taskId, ...parts] = key.split(':');
      const task = this.store.getTask(taskId);
      if (task.groupId)
        return { groupId: task.groupId, taskId, request: parts.join(':').split(':reminder:')[0] };
    }
    const dialogKey = key.startsWith('turn:') ? receipt?.notificationId : key;
    if (typeof dialogKey === 'string' && dialogKey.startsWith('telegram:dialog:')) {
      const messageId = dialogKey.split(':')[4];
      const groupId =
        receipt?.groupId ??
        this.store.db.prepare('SELECT task_id FROM messages WHERE id=?').get(messageId)?.task_id;
      if (typeof groupId === 'string' && this.store.messageById(groupId, messageId)?.needsReply)
        return { groupId, messageId };
    }
  }

  private validateQuestionReply(destination: Destination, messageId: number, ownerId: number) {
    const receipt = this.api.delivery?.replyReceipt(destination.chatId, messageId, ownerId);
    const question = this.questionForReceipt(receipt, ownerId);
    if (!question) return;
    if (
      (receipt?.threadId ?? undefined) !== destination.threadId ||
      !reminderOpen(this.store, question, false)
    )
      throw new Error(this.t('This question has expired or belongs to a different topic.'));
    this.authorize(destination, question.groupId);
    return question;
  }

  private voiceRoute(destination: Destination, replyGroup?: string): VoiceRoute | undefined {
    const pair = this.pair();
    if (!pair) return;
    const id =
      destination.chatId === pair.chatId
        ? (replyGroup ?? this.store.setting<string>('telegram.currentDaddy'))
        : this.groupAt(destination);
    if (!id) return;
    const group = this.authorize(destination, id),
      next = this.store.setting<{ workspace: Workspace; expiresAt: string }>(
        this.repoKey(destination, id),
      );
    if (next && next.expiresAt <= now())
      throw new Error(this.t('This selection expired. Choose the repository again.'));
    return {
      ...destination,
      ownerId: pair.userId,
      groupId: id,
      generation: group.generation,
      workspace: next?.workspace ?? this.daddy.board(id).workspace!,
      locale: this.locale(),
    };
  }
  private async deliverVoice(job: VoiceJob, signal: AbortSignal) {
    const receipt = job.receipt;
    if (this.store.setting(`daddy.receipt:${receipt}`)) return;
    signal.throwIfAborted();
    const pair = this.pair();
    if (
      !pair ||
      pair.userId !== job.route.ownerId ||
      (job.route.chatId !== pair.chatId && this.room()?.chatId !== job.route.chatId)
    )
      throw new Error('The voice message belongs to a previous Telegram connection.');
    const group = this.authorize(job.route, job.route.groupId);
    if (group.generation !== job.route.generation)
      throw new Error(
        'The session changed while recognizing the voice. Send it again to continue.',
      );
    if (job.replyTo?.messageId)
      this.validateQuestionReply(job.route, job.replyTo.messageId, pair.userId);
    const text = job.fileId ? '🎙️ ' + job.text : job.text!;
    this.daddy.chat(group.id, text, receipt, job.route.workspace, {
      channel: 'telegram',
      messageId: job.messageId,
      replyTo: job.replyTo,
      chatId: job.route.chatId,
      threadId: job.route.threadId,
    });
    if (job.fileId)
      await this.api
        .send(
          job.route,
          new TelegramText()
            .add('🎙️ ' + this.t('Recognized voice message'), 'bold')
            .add('\n\n' + job.text),
        )
        .catch(() => {});
  }
  private get store() {
    return this.daddy.engine.store;
  }
  private get t() {
    return translator(this.locale());
  }
  private pair() {
    return this.store.setting<Pair>('telegram.pairing');
  }
  room() {
    const room = this.store.setting<Room>('telegram.group');
    return room?.ownerId === this.pair()?.userId ? room : undefined;
  }
  private key(room: Room, groupId: string) {
    return `${room.ownerId}:${room.chatId}:${groupId}`;
  }
  private topic(room: Room, groupId: string): Topic | undefined {
    const row = this.store.db
      .prepare('SELECT data FROM telegram_topics WHERE id=?')
      .get(this.key(room, groupId));
    return row ? JSON.parse(row.data as string) : undefined;
  }
  private saveTopic(topic: Topic) {
    this.store.db
      .prepare(
        'INSERT INTO telegram_topics VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data',
      )
      .run(
        `${topic.ownerId}:${topic.chatId}:${topic.groupId}`,
        topic.groupId,
        JSON.stringify(topic),
      );
  }
  groupAt(destination: Destination) {
    const room = this.room();
    if (!room || room.chatId !== destination.chatId || !destination.threadId) return;
    return this.store.db
      .prepare(
        `SELECT json_extract(data,'$.groupId') AS groupId FROM telegram_topics
      WHERE json_extract(data,'$.chatId')=? AND json_extract(data,'$.threadId')=? AND json_extract(data,'$.ownerId')=? LIMIT 1`,
      )
      .get(room.chatId, destination.threadId, room.ownerId)?.groupId as string | undefined;
  }
  private link(topic: Topic) {
    return `https://t.me/c/${String(topic.chatId).replace(/^-100/, '')}/${topic.threadId}`;
  }
  async ensureTopic(group: ReviewGroup): Promise<Topic | undefined> {
    const topic = await this.ensureTopicBinding(group);
    if (topic && this.room()?.chatId === topic.chatId && this.pair()?.userId === topic.ownerId)
      await this.progress.update(this.store.getGroup(group.id));
    return topic;
  }
  private async ensureTopicBinding(group: ReviewGroup): Promise<Topic | undefined> {
    const room = this.room();
    if (!room) return;
    const key = this.key(room, group.id),
      existing = this.topic(room, group.id);
    if (existing) {
      const title = clipTitle(group.title);
      if (existing.title !== title) {
        if (this.api.delivery) {
          const result = await this.api.delivery.send(existing, new TelegramText().add(title), {
            key: `topic-name:${existing.threadId}`,
            operation: 'renameTopic',
            groupId: group.id,
            sessionRoute: true,
            replace: true,
            order: group.updatedAt,
          });
          if (result.status !== 'sent') return existing;
        } else {
          try {
            await this.api.call('editForumTopic', {
              chat_id: existing.chatId,
              message_thread_id: existing.threadId,
              name: title,
            });
          } catch (error) {
            if (!/topic[_ ](?:is[_ ])?not[_ ]modified/i.test(String(error))) throw error;
          }
        }
        existing.title = title;
        this.saveTopic(existing);
      }
      return existing;
    }
    const pending = this.topics.get(key);
    if (pending) return pending;
    const operation = `telegram:topic:${key}`;
    const create = this.daddy.engine.broker.outbox
      .perform<Topic>(
        group.id,
        operation,
        { room: room.chatId, groupId: group.id },
        async () => {
          const value = await this.api.call<{ message_thread_id: number }>('createForumTopic', {
            chat_id: room.chatId,
            name: clipTitle(group.title),
          });
          if (!Number.isSafeInteger(value.message_thread_id) || value.message_thread_id <= 0)
            throw new Error('Telegram returned an invalid topic ID');
          const topic = {
            chatId: room.chatId,
            threadId: value.message_thread_id,
            groupId: group.id,
            ownerId: room.ownerId,
            title: clipTitle(group.title),
          };
          this.saveTopic(topic);
          return topic;
        },
        async () => {
          const topic = this.topic(room, group.id);
          return topic ? { found: true, value: topic } : { found: false };
        },
      )
      .catch((error) => {
        if (error instanceof AppError && error.code === 'telegram_error')
          this.store.db
            .prepare("DELETE FROM operations WHERE id=? AND status='pending'")
            .run(operation);
        if (error instanceof AppError && error.code === 'ambiguous_write')
          throw new AppError(
            'topic_uncertain',
            this.t(
              'The topic may already exist. Open it and send /attach {id} to reconnect this session.',
              { id: group.id.slice(0, 8) },
            ),
          );
        throw error;
      })
      .finally(() => this.topics.delete(key));
    this.topics.set(key, create);
    return create;
  }
  async setup() {
    const pair = this.pair();
    if (!pair) throw new Error('Pair the bot first');
    const begin = () => {
      const id = randomInt(1, 2147483647);
      this.store.setSetting('telegram.workspaceRequest', {
        id,
        userId: pair.userId,
        expiresAt: new Date(Date.now() + 10 * 60000).toISOString(),
      });
      return id;
    };
    const requestId = this.api.applyUpdateEffect?.(this.store, 'group-picker', begin) ?? begin();
    const rights = {
      is_anonymous: false,
      can_manage_chat: true,
      can_delete_messages: false,
      can_manage_video_chats: false,
      can_restrict_members: false,
      can_promote_members: false,
      can_change_info: false,
      can_invite_users: false,
      can_post_stories: false,
      can_edit_stories: false,
      can_delete_stories: false,
      can_manage_topics: true,
      can_pin_messages: false,
    };
    await this.api.send(pair.chatId, {
      ...new TelegramText().add(
        this.t(
          'Create a Telegram group, enable Topics, then choose it below. The bot needs permission to manage topics. Allow it to pin messages to keep the session status visible.',
        ) +
          '\n\n@' +
          this.username,
      ),
      replyKeyboard: {
        keyboard: [
          [
            {
              text: '🧵 ' + this.t('Choose a group with topics'),
              request_chat: {
                request_id: requestId,
                chat_is_channel: false,
                chat_is_forum: true,
                chat_is_created: true,
                user_administrator_rights: rights,
                bot_administrator_rights: rights,
                request_title: true,
              },
            },
          ],
        ],
        resize_keyboard: true,
        one_time_keyboard: true,
      },
    });
  }
  private currentSelection(selection: GroupSelection) {
    const current = this.store.setting<GroupSelection | null>(selectionKey);
    const pair = this.pair();
    return (
      current?.requestId === selection.requestId &&
      current.chatId === selection.chatId &&
      current.updateId === selection.updateId &&
      pair?.userId === selection.ownerId &&
      pair.chatId === selection.ownerChatId
    );
  }
  private selectionRequest(selection: GroupSelection) {
    const request = this.store.setting<{ id: number; userId: number; expiresAt: string }>(
      'telegram.workspaceRequest',
    );
    if (request?.id === selection.requestId && request.userId === selection.ownerId) return request;
  }
  private async bind(
    shared: NonNullable<NonNullable<Update['message']>['chat_shared']>,
    updateId: number,
  ) {
    const pair = this.pair()!;
    const selection: GroupSelection = {
      updateId,
      requestId: shared.request_id,
      chatId: shared.chat_id,
      ownerId: pair.userId,
      ownerChatId: pair.chatId,
    };
    const accept = () => {
      const request = this.selectionRequest(selection);
      if (!request || request.expiresAt <= now())
        throw new Error(this.t('Group selection expired. Send /group again.'));
      this.store.setSetting(selectionKey, selection);
      return true;
    };
    this.api.applyUpdateEffect?.(this.store, 'group-selection', accept) ?? accept();
    if (this.currentSelection(selection)) await this.reserveGroupReplies(selection);
    const running = this.resumeGroupSelection();
    if (!this.api.delivery?.drainingInBackground) await running;
  }
  private resumeGroupSelection() {
    if (this.stopped || this.groupSelection) return this.groupSelection?.running;
    const selection = this.store.setting<GroupSelection | null>(selectionKey);
    if (!selection) return;
    const controller = new AbortController();
    const running = this.finishGroupSelection(selection, controller.signal)
      .catch((error) => {
        if (!controller.signal.aborted)
          this.store.setSetting('telegram.error', redact(String(error)));
      })
      .finally(() => {
        this.groupSelection = undefined;
      });
    this.groupSelection = { controller, running };
    return running;
  }
  private async validateGroupSelection(
    selection: GroupSelection,
    signal: AbortSignal,
  ): Promise<Room> {
    const botId = this.store.setting<number>('telegram.botId');
    if (!botId) throw new Error('Bot identity is unavailable');
    const [chat, user, bot] = await Promise.all([
      this.api.call<{ type: string; is_forum?: boolean; title: string }>(
        'getChat',
        { chat_id: selection.chatId },
        signal,
      ),
      this.api.call<{ status: string; can_manage_topics?: boolean }>(
        'getChatMember',
        {
          chat_id: selection.chatId,
          user_id: selection.ownerId,
        },
        signal,
      ),
      this.api.call<{ status: string; can_manage_topics?: boolean }>(
        'getChatMember',
        {
          chat_id: selection.chatId,
          user_id: botId,
        },
        signal,
      ),
    ]);
    if (
      chat.type !== 'supergroup' ||
      !chat.is_forum ||
      !['creator', 'administrator'].includes(user.status) ||
      bot.status !== 'administrator' ||
      !bot.can_manage_topics
    )
      throw new Error(
        this.t(
          'Enable Topics and make the bot an administrator with Manage Topics permission, then select the group again.',
        ),
      );
    return { chatId: selection.chatId, title: chat.title, ownerId: selection.ownerId };
  }
  private async reserveGroupReplies(selection: GroupSelection) {
    const hold = groupSelectionHold(selection);
    const key = `group-selection:${selection.ownerId}:${hold}`;
    const delivery = this.api.delivery;
    if (delivery) {
      // Record both slots before continuing the poll. On restart, reuse them
      // before filling them with the permission check's actual result.
      await Promise.all(
        [':connected', ':home'].map((suffix) =>
          delivery.send({ chatId: selection.ownerChatId }, new TelegramText(), {
            key: key + suffix,
            groupSelectionHold: hold,
          }),
        ),
      );
    }
    return key;
  }
  private async finishGroupSelection(selection: GroupSelection, signal: AbortSignal) {
    if (!this.currentSelection(selection)) {
      this.store.setSetting(selectionKey, null);
      return;
    }
    const key = await this.reserveGroupReplies(selection);
    if (!this.currentSelection(selection)) return;
    let result = selection.result;
    if (!result) {
      try {
        // Acceptance already checked the deadline. A restart or a slow
        // permission check can outlive it, but a replacement still wins.
        if (!this.selectionRequest(selection))
          throw new Error(this.t('Group selection expired. Send /group again.'));
        const room = await this.validateGroupSelection(selection, signal);
        if (signal.aborted || !this.currentSelection(selection)) return;
        if (!this.selectionRequest(selection))
          throw new Error(this.t('Group selection expired. Send /group again.'));
        result = { room };
      } catch (error) {
        if (signal.aborted || !this.currentSelection(selection)) return;
        result = { error: redact((error as Error).message) };
      }
      const validated = result;
      this.store.transaction(() => {
        if ('room' in validated) {
          this.store.setSetting('telegram.group', validated.room);
          this.store.setSetting('telegram.workspaceRequest', null);
        }
        this.store.setSetting(selectionKey, { ...selection, result: validated });
      });
    }
    if ('room' in result) {
      if (this.room()?.chatId === result.room.chatId) {
        await this.api.send(
          selection.ownerChatId,
          {
            ...new TelegramText().add(
              this.t('Workspace connected: {name}', { name: result.room.title }),
            ),
            removeKeyboard: true,
          },
          undefined,
          { key: key + ':connected' },
        );
        await this.api.send(
          selection.ownerChatId,
          daddyHome(this.locale(), this.daddy.sessions()),
          undefined,
          { key: key + ':home' },
        );
        this.replay();
      }
    } else {
      await this.api.send(
        selection.ownerChatId,
        new TelegramText()
          .add('⚠️ ' + this.t('Could not complete the action'), 'bold')
          .add('\n\n' + result.error),
        undefined,
        { key: key + ':connected' },
      );
    }
    if (this.currentSelection(selection)) this.store.setSetting(selectionKey, null);
  }
  private authorize(destination: Destination, groupId: string) {
    const pair = this.pair();
    if (destination.chatId !== pair?.chatId && this.groupAt(destination) !== groupId)
      throw new AppError('wrong_topic', 'Use the topic belonging to this daddy session', 403);
    return this.daddy.group(groupId);
  }
  private cardSettings(group: ReviewGroup, data: string, task?: Task) {
    if (data.startsWith('dad:tm:'))
      return JSON.stringify(task && autoMergeSettings(this.store, group, task).mode);
    if (data.startsWith('dad:arch-reset:'))
      return JSON.stringify((task ? task.architectProfile : group.architectProfile) ?? null);
    if (data.startsWith('dad:sm:')) return String(sessionAutoMerge(this.store, group.id));
    if (data.startsWith('dad:pool:')) return String(workerPool(this.store, group).target);
    return String(group.daddyState);
  }
  private scopedCard(
    destination: Destination,
    card: TelegramCard,
    group: ReviewGroup,
    task?: Task,
  ) {
    return {
      ...card,
      buttons: card.buttons?.map((row) =>
        row.map((button) => {
          const data = 'callback_data' in button && button.callback_data;
          if (!data || !guardedCallback.test(data)) return button;
          const action: CardAction = {
            kind: 'card',
            data,
            groupId: group.id,
            generation: group.generation,
            taskId: task?.id,
            taskGeneration: task?.generation,
            revision: task?.revision,
            settings: this.cardSettings(group, data, task),
          };
          return { ...button, callback_data: 'dad:a:' + this.actionKey(destination, action, true) };
        }),
      ),
    };
  }
  private get selectionVersionKey() {
    return `telegram.selectionVersion:${this.botIdentity}:${this.pair()?.userId}`;
  }

  // The caller records the selection together with the receipt for the input.
  private selectCurrentSession(groupId: string, board = false) {
    const callbackKey = this.update.getStore()?.selectionCallback;
    if (callbackKey && this.store.setting(callbackKey)) return;
    this.store.setSetting('telegram.currentDaddy', groupId);
    const version = (this.store.setting<number>(this.selectionVersionKey) ?? 0) + 1;
    this.store.setSetting(this.selectionVersionKey, version);
    // Keep the latest explicit choice ordered against interrupted requests in old databases.
    this.store.db
      .prepare('DELETE FROM settings WHERE key=?')
      .run(this.selectionVersionKey + ':latest');
    this.store.setSetting(this.selectionVersionKey + ':latest', groupId);
    if (callbackKey) this.store.setSetting(callbackKey, { groupId, board });
  }

  async show(
    groupId: string,
    destination: Destination,
    selection?: { onCommit?: () => void },
    deliveryKey?: string,
  ) {
    const group = this.authorize(destination, groupId),
      topic = await this.ensureTopic(group);
    if (selection && destination.chatId === this.pair()?.chatId) {
      this.store.transaction(() => {
        this.selectCurrentSession(group.id, true);
        this.clearCreation(destination);
        selection.onCommit?.();
      });
      deliveryKey ??= this.update.getStore()?.selectionCallback;
    }
    await this.api.send(
      destination,
      this.scopedCard(
        destination,
        daddyBoard(
          this.locale(),
          this.daddy.board(group.id),
          destination.chatId === this.pair()?.chatId && topic ? this.link(topic) : undefined,
        ),
        this.daddy.group(group.id),
      ),
      undefined,
      deliveryKey ? { key: deliveryKey } : undefined,
    );
  }
  private async showStatus(groupId: string, destination: Destination) {
    const group = this.authorize(destination, groupId);
    await this.api.send(destination, {
      ...this.progress.card(group),
      buttons: [[{ text: this.t('Back'), callback_data: `dad:open:${group.id}` }]],
    });
  }
  private async showTasks(
    groupId: string,
    destination: Destination,
    view: 'queue' | 'workers',
    page = 0,
  ) {
    const group = this.authorize(destination, groupId);
    const slots = workerSlots(this.store, group);
    const tasks = taskActivity(
      this.store.tasks(groupId).reverse(),
      this.store.activeJobs(),
      (task, job) =>
        githubActivityStatus(
          task,
          autoMergeSettings(this.store, group, task),
          githubBackoff(this.store, task.ref),
          job,
        ),
      slots,
    );
    const locale = this.locale();
    await this.api.send(
      destination,
      view === 'queue'
        ? queueCard(locale, groupId, tasks, {
            page,
            readFirstStarts: (ids) => this.store.firstTaskStarts(ids),
          })
        : workersCard(
            locale,
            groupId,
            slots,
            tasks,
            group.worker ?? this.daddy.engine.defaultAgents().worker,
          ),
    );
  }
  private findSession(prefix: string) {
    const groups = this.daddy.sessions().filter((group) => group.id.startsWith(prefix));
    if (groups.length !== 1) throw new Error('Choose a unique daddy session ID');
    return groups[0];
  }

  private async instructionFile(message: NonNullable<Update['message']>, destination: Destination) {
    const owner = this.pair()!;
    const caption = message.caption?.trim() ?? '';
    const session = /^\/import ([a-f0-9-]{8,36})$/.exec(caption);
    const skill = /^\/skill_file ([a-f0-9-]{8,36}) (daddy|worker)(?: (.+))?$/.exec(caption);
    const create = /^\/preset_create ([^\n]+)(?:\n([\s\S]+))?$/.exec(caption);
    const update = /^\/preset_edit ([a-f0-9-]{8,36}) (\d+) ([^\n]+)(?:\n([\s\S]+))?$/.exec(caption);
    if (!session && !skill && !create && !update)
      throw new Error(
        'Use the caption /import SESSION_ID, /skill_file SESSION_ID ROLE, /preset_create NAME or /preset_edit ID REVISION NAME.',
      );
    const target = session ?? skill;
    const shown = this.update.getStore()?.instructionTarget;
    const group =
      target && this.authorize(destination, shown?.id ?? this.findSession(target[1]).id);
    if (group && shown && group.generation !== shown.generation)
      throw new AppError('stale_session', 'The session changed. Open a fresh confirmation.', 409);
    const baseline = shown ? shown.instructions : group ? group.instructions : undefined;
    const library = new InstructionPresets(this.store);
    const preset = update && findPreset(library.list(), update[1]);
    const limit = skill ? 65536 : 1048576;
    const sizeError = 'The instruction set file is too large';
    if ((message.document!.file_size ?? 0) > limit) throw new Error(sizeError);
    const bytes = await this.api.downloadFile(message.document!.file_id, limit, sizeError);
    const current = this.pair();
    if (current?.userId !== owner.userId || current.chatId !== owner.chatId)
      throw new Error(this.t('This action expired. Open a fresh card.'));
    const body = new TextDecoder().decode(bytes);
    let instructions;
    if (skill && group) {
      instructions = await instructionCommand('/skill ' + skill[2] + ' file', baseline, () =>
        new InstructionSources().import({
          kind: 'file',
          name: message.document!.file_name ?? 'SKILL.md',
          path: skill[3],
          text: body,
        }),
      );
    } else {
      let value: unknown;
      try {
        value = JSON.parse(body);
      } catch {
        throw new Error('Invalid instruction set JSON');
      }
      instructions = sessionInstructionsSchema.parse(value);
    }
    if (!instructions) throw new Error('Invalid instructions');
    if (group) {
      await this.settings(group.id, {
        instructions,
        expectedGeneration: group.generation,
        baseline: { instructions: baseline ?? null },
      });
    } else {
      library.save(
        {
          name: create?.[1] ?? update![3],
          description: create?.[2] ?? update?.[4] ?? (preset ? preset.description : ''),
          instructions,
          expectedRevision: update ? Number(update[2]) : undefined,
        },
        preset ? preset.id : undefined,
        this.receipt,
      );
    }
    await this.api.send(destination, this.t('Instructions saved.'));
  }

  private async offerPrivateOperation(
    source: Destination,
    text: string,
    readOnly: boolean,
    document?: NonNullable<Update['message']>['document'],
  ) {
    const key = this.actionKey(
      { chatId: this.pair()!.chatId },
      {
        kind: 'private-operation',
        source,
        text,
        document,
        groupId: this.groupAt(source),
        readOnly,
      },
    );
    await this.privateLink(source, 'operation_' + key);
  }

  private async privateLink(destination: Destination, command: string) {
    await this.api.send(destination, {
      ...new TelegramText().add(this.t('Continue in the private bot chat.')),
      buttons: [
        [
          {
            text: this.t('Open private chat'),
            url: `https://t.me/${this.username}?start=${command}`,
          },
        ],
      ],
    });
  }
  private lastActionPrune = 0;
  private pruneActions() {
    const at = Date.now();
    if (at - this.lastActionPrune < 60_000) return;
    this.store.transaction(() => {
      for (const row of this.store.db
        .prepare(
          "SELECT id, data, consumed FROM bot_actions WHERE json_extract(data,'$.kind')='choose-session' AND json_extract(data,'$.expiresAt') <= ?",
        )
        .all(at)) {
        const choice = JSON.parse(String(row.data)) as TaskChoice &
          Omit<TaskChoiceResult, 'taskId'> & { expiresAt: number };
        if (choice.ownerId !== this.pair()?.userId) continue;
        if (choice.update?.message?.from?.id === choice.ownerId)
          this.store.setSetting(this.sessionChoiceKey(choice.update), true);
        if (
          row.consumed &&
          choice.destination?.chatId === this.pair()?.chatId &&
          choice.update?.message?.from?.id === choice.ownerId
        ) {
          const key = 'telegram.sessionChoiceSelection:' + this.taskQueueKey(choice.update);
          this.store.setSetting(key, choice.groupId);
        }
        const key = this.choiceResultKey(String(row.id));
        if (this.store.setting(key)) continue;
        let task: Task | undefined;
        try {
          const pending = this.store.setting<{ selected?: string; update?: Update }>(
            choice.pendingKey,
          );
          const selected =
            pending?.selected === choice.groupId &&
            pending.update?.update_id === choice.update?.update_id;
          task = this.findChoiceTask(choice, choice.expiresAt, !!row.consumed || selected);
        } catch (error) {
          if (
            !(error instanceof AppError) ||
            !['wrong_session', 'ambiguous_queue_result'].includes(error.code)
          )
            throw error;
        }
        if (task)
          this.store.setSetting(key, {
            ownerId: choice.ownerId,
            destination: choice.destination,
            groupId: choice.groupId,
            taskId: task.id,
          });
      }
      this.store.db
        .prepare(
          "DELETE FROM bot_actions WHERE typeof(json_extract(data,'$.expiresAt'))='integer' AND json_extract(data,'$.expiresAt') <= ?",
        )
        .run(at);
    });
    this.lastActionPrune = at;
  }
  private actionKey<T extends object>(destination: Destination, action: T, reusable = false) {
    this.pruneActions();
    const data = { ...action, destination, ownerId: this.pair()!.userId };
    let fingerprint: string | undefined;
    if (reusable) {
      // Replaying an unchanged session card should preserve its keyboard and delivery receipt.
      fingerprint = createHash('sha256').update(JSON.stringify(data)).digest('hex');
      const prior = this.store.db
        .prepare(
          "SELECT id FROM bot_actions WHERE consumed=0 AND json_extract(data,'$.fingerprint')=? AND json_extract(data,'$.expiresAt')>? LIMIT 1",
        )
        .get(fingerprint, Date.now());
      if (prior) return String(prior.id);
    }
    const key = randomBytes(12).toString('base64url');
    this.store.db
      .prepare('INSERT INTO bot_actions(id,data) VALUES(?,?)')
      .run(
        key,
        JSON.stringify({ ...data, fingerprint, expiresAt: Date.now() + taskChoiceLifetime }),
      );
    return key;
  }
  private readAction<T>(key: string, destination: Destination, lookupResult = false) {
    const row = this.store.db.prepare('SELECT data,consumed FROM bot_actions WHERE id=?').get(key);
    const action =
      row &&
      (JSON.parse(String(row.data)) as T & {
        destination: Destination;
        ownerId: number;
        expiresAt: number;
      });
    if (
      !action ||
      (row.consumed && !lookupResult) ||
      action.ownerId !== this.pair()?.userId ||
      action.destination?.chatId !== destination.chatId ||
      action.destination.threadId !== destination.threadId ||
      (action.expiresAt <= Date.now() && !lookupResult)
    )
      throw new Error(this.t('This action expired. Open a fresh card.'));
    return { ...action, consumed: !!row.consumed };
  }
  private finishAction(key: string) {
    this.store.db.prepare('UPDATE bot_actions SET consumed=1 WHERE id=?').run(key);
  }
  private async confirmTask(key: string, destination: Destination, reason?: string) {
    return this.daddy.engine.lock('telegram:' + key, async () => {
      const action = this.readAction<{
        kind: 'task-confirm';
        taskId: string;
        expected: ExpectedTask & { groupId: string };
        command: 'verify-merge' | 'approve-plan' | 'waive-checks';
        page: number;
        source: Destination;
      }>(key, destination);
      if (action.kind !== 'task-confirm' || (reason && action.command !== 'waive-checks'))
        throw new Error('Invalid task confirmation');
      const checkRoute = () => {
        this.readAction(key, destination);
        this.authorize(action.source, action.expected.groupId);
        this.authorize(destination, action.expected.groupId);
      };
      checkRoute();
      const task = this.daddy.task(action.expected.groupId, action.taskId);
      assertTaskVersion(task, action.expected);
      if (action.command === 'waive-checks' && !reason) {
        if (!canWaiveChecks(task.state))
          throw new Error(this.t('This action expired. Open a fresh card.'));
        await this.api.send(
          destination,
          new TelegramText()
            .add(taskReference(task) + ' · ' + task.title + '\n')
            .add(action.expected.head.slice(0, 12), 'code')
            .add('\n\n' + this.t('Reason for waiving CI checks') + '\n')
            .add('/waive ' + key + ' ', 'code'),
        );
        return;
      }
      await this.daddy.engine.action(
        action.taskId,
        action.command,
        reason ?? '',
        action.expected,
        checkRoute,
      );
      this.finishAction(key);
      await this.showTask(action.expected.groupId, action.taskId, destination, action.page);
    });
  }
  private async reviewLimit(
    destination: Destination,
    key: string,
    intent: 'edit' | 'resume' | number | null,
  ) {
    const read = () => {
      const action = this.readAction<{
        kind: string;
        groupId: string;
        taskId: string;
        expected: ExpectedReviewLimit;
        page: number;
      }>(key, destination);
      if (action.kind !== 'review-limit')
        throw new Error(this.t('This action expired. Open a fresh card.'));
      this.authorize(destination, action.groupId);
      return action;
    };
    const { groupId, taskId, expected, page } = read();
    if (intent === 'edit') {
      await this.api.send(
        destination,
        new TelegramText()
          .add(taskReference({ id: taskId }) + ' · ' + this.t('Review round limit'))
          .add(' · ' + (expected.limit ?? this.t('No limit')))
          .add('\n' + this.t('Send the command with a positive number or off.') + '\n')
          .add('/review_limit ' + key + ' ', 'code'),
      );
      return;
    }
    if (intent === 'resume') {
      await this.daddy.resumeAfterReviewLimit(groupId, taskId, expected, read, () => {
        this.finishAction(key);
        this.receipt();
      });
    } else {
      await this.daddy.taskReviewLimit(groupId, taskId, intent, expected, () => {
        read();
        this.finishAction(key);
        this.receipt();
      });
    }
    await this.showTask(groupId, taskId, destination, page);
  }
  private async showTask(
    groupId: string,
    taskId: string,
    destination: Destination,
    queuePage = 0,
    mergeSnapshot?: ReturnType<Daddy['taskAutoMerge']>,
  ) {
    const group = this.authorize(destination, groupId);
    const task = this.daddy.task(groupId, taskId);
    const slots = workerSlots(this.store, group);
    const [activity] = taskActivity(
      [task],
      this.store.activeJobs(taskId),
      (t, job) =>
        githubActivityStatus(
          t,
          autoMergeSettings(this.store, group, t),
          githubBackoff(this.store, t.ref),
          job,
        ),
      slots,
      (id) => this.store.prerequisiteState(groupId, id),
    );
    const slot = slots.find((item) => item.taskId === taskId);
    const merge =
      mergeSnapshot ??
      (group.workspace?.provider === 'github' && task.ref.provider === 'github'
        ? autoMergeSettings(this.store, group, task)
        : undefined);
    const card = taskCard(this.locale(), activity!, slot, merge, queuePage);
    if (task.state !== 'complete' && !group.deletion) {
      const limit = task.reviewRoundLimit ?? null;
      const key = this.actionKey(
        destination,
        {
          kind: 'review-limit',
          page: queuePage,
          groupId,
          taskId,
          expected: {
            task: {
              groupId,
              generation: task.generation,
              head: task.revision?.head ?? '',
              revision: task.revision,
            },
            groupGeneration: group.generation,
            limit,
          },
        },
        true,
      );
      card.buttons?.push([{ text: this.t('Review round limit'), callback_data: 'dad:rl:' + key }]);
      if (canResumeAfterReviewLimit(task))
        card.buttons?.push([{ text: this.t('Resume task'), callback_data: 'dad:rr:' + key }]);
    }

    const command = canVerifyMerge(task)
      ? 'verify-merge'
      : task.state === 'awaiting_plan_approval'
        ? 'approve-plan'
        : canWaiveChecks(task.state)
          ? 'waive-checks'
          : undefined;
    if (command && task.ref.kind !== 'ticket' && task.revision) {
      const target = command === 'waive-checks' ? { chatId: this.pair()!.chatId } : destination;
      const key = this.actionKey(target, {
        kind: 'task-confirm',
        source: destination,
        command,
        taskId,
        expected: {
          groupId,
          head: task.revision.head,
          revision: revisionOf(task.revision),
          generation: task.generation,
        },
        page: queuePage,
      });
      const text = this.t(
        command === 'verify-merge'
          ? 'Verify merge'
          : command === 'approve-plan'
            ? 'Approve plan'
            : 'Waive CI checks',
      );
      card.buttons?.unshift([
        target.chatId === destination.chatId
          ? { text, callback_data: `dad:vm:${key}` }
          : {
              text: text + ' · ' + this.t('Open private chat'),
              url: `https://t.me/${this.username}?start=waive_${key}`,
            },
      ]);
    }
    await this.api.send(destination, this.scopedCard(destination, card, group, task));
  }
  private get botIdentity() {
    return this.store.setting<number>('telegram.botId') ?? this.username;
  }

  private choiceResultKey(action: string) {
    return `telegram.taskChoiceResult:${this.botIdentity}:${action}`;
  }

  private legacyTaskRequestId(update: Update) {
    const message = update.message!;
    return `telegram:task:${message.chat.id}:${message.message_id ?? update.update_id}`;
  }

  private findChoiceTask(choice: TaskChoice, expiresAt: number, used: boolean) {
    const message = choice.update?.message;
    if (
      choice.kind !== 'choose-session' ||
      !message ||
      taskCommands.exec(message.text?.trim() ?? '')?.[1] !== 'task'
    )
      return;
    return this.taskResult(
      choice.update,
      choice.groupId,
      new Date(expiresAt - taskChoiceLifetime).toISOString(),
      used,
    );
  }

  private pendingSessionCommand(destination: Destination) {
    const pending = this.store.setting<PendingSessionCommand>(
      this.creationKey(destination) + ':command',
    );
    if (!pending || (pending.generations && !Object.keys(pending.generations).length)) return;
    if (pending.bot !== undefined) return pending.bot === this.botIdentity ? pending : undefined;
    // The old integration cleared these actions on bot rotation, but left the command behind.
    const action = this.store.db
      .prepare(
        `SELECT 1 FROM bot_actions WHERE json_extract(data,'$.kind')='choose-session'
        AND json_extract(data,'$.pendingKey')=? AND json_extract(data,'$.update.update_id')=?
        AND json_extract(data,'$.ownerId')=? LIMIT 1`,
      )
      .get(
        this.creationKey(destination) + ':command',
        pending.update.update_id,
        this.pair()?.userId ?? 0,
      );
    if (action) return pending;
  }

  private pendingSessionRequest(update: Update, destination: Destination) {
    const pending = this.pendingSessionCommand(destination);
    if (pending?.update.message && this.taskQueueKey(pending.update) === this.taskQueueKey(update))
      return pending;
  }

  private sessionChoiceKey(update: Update) {
    return 'telegram.sessionChoice:' + this.taskQueueKey(update);
  }

  private hadSessionChoice(update: Update, destination: Destination) {
    if (this.store.setting(this.sessionChoiceKey(update))) return true;
    const message = update.message!;
    // Before per-message records, a surviving button is evidence this input asked for a choice.
    return !!this.store.db
      .prepare(
        `SELECT 1 FROM bot_actions WHERE json_extract(data,'$.kind')='choose-session'
        AND json_extract(data,'$.pendingKey')=? AND json_extract(data,'$.ownerId')=?
        AND coalesce(json_extract(data,'$.update.message.message_id'), json_extract(data,'$.update.update_id'))=?
        LIMIT 1`,
      )
      .get(
        this.creationKey(destination) + ':command',
        message.from!.id,
        message.message_id ?? update.update_id,
      );
  }

  private taskResult(update: Update, groupId?: string, notBefore?: string, selected = false) {
    const existing = this.daddy.queuedTask(this.taskQueueKey(update));
    if (existing) {
      if (groupId && existing.groupId !== groupId)
        throw new AppError('wrong_session', 'This action expired. Open a fresh card.');
      return existing;
    }
    const message = update.message!;
    if (message.from?.id !== this.pair()?.userId) return;
    const original = this.legacyTaskRequestId(update);
    const destination = { chatId: message.chat.id, threadId: message.message_thread_id };
    const receipts = this.api.delivery?.queuedTaskReceipts(destination, original);
    if (receipts?.current) {
      const result = this.store.getTask(receipts.current);
      if (groupId && result.groupId !== groupId)
        throw new AppError('wrong_session', 'This action expired. Open a fresh card.');
      return result;
    }

    const pending = this.pendingSessionRequest(update, destination);
    const recordedSession = pending?.selected;
    if (recordedSession && groupId && groupId !== recordedSession)
      throw new AppError('wrong_session', 'This action expired. Open a fresh card.');
    const ownership = this.api.delivery?.legacyTaskOwner(original);
    const route = this.daddy.queuedTask(this.taskQueueKey(update, true));
    if (ownership === 'other') {
      // Another bot's delivery accounts only for the task identified by that card.
      const other = receipts?.other ?? [];
      if (
        (route && !other.includes(route.id)) ||
        this.daddy.legacyQueuedTask(original, undefined, undefined, other)
      )
        throw new AppError(
          'ambiguous_queue_result',
          'The original Telegram request cannot be linked to this bot and owner.',
        );
      return;
    }
    const selectedAt =
      recordedSession && pending
        ? new Date(pending.expiresAt - taskChoiceLifetime).toISOString()
        : undefined;
    const task = this.daddy.legacyQueuedTask(
      original,
      groupId ?? recordedSession,
      notBefore ?? selectedAt,
    );
    if (!route && !task) return;
    if (ownership === 'conflict' || (!recordedSession && !selected && ownership !== 'current'))
      throw new AppError(
        'ambiguous_queue_result',
        'The original Telegram request cannot be linked to this bot and owner.',
      );
    if (route && task && route.id !== task.id)
      throw new AppError(
        'ambiguous_queue_result',
        'More than one task matches the original request.',
      );
    const result = (route ?? task)!;
    const expectedSession = groupId ?? recordedSession;
    if (expectedSession && result.groupId !== expectedSession)
      throw new AppError('wrong_session', 'This action expired. Open a fresh card.');
    return result;
  }

  private taskQueueKey(update: Update, legacy = false) {
    const message = update.message!;
    return [
      legacy ? 'telegram' : `telegram:bot:${this.botIdentity}`,
      message.from?.id,
      message.chat.id,
      message.message_thread_id ?? 0,
      message.message_id ?? update.update_id,
    ].join(':');
  }

  private showQueuedResult(destination: Destination, task: Task) {
    return this.api.send(
      destination,
      this.t('This action has already completed') +
        ' · ' +
        taskReference(task) +
        ' · ' +
        this.t(taskStatus(task.state)),
    );
  }

  private async orderedReply(action: () => Promise<void>) {
    // Store notifications are published in microtasks. Capture earlier replies
    // before returning to the poller, without waiting for delivery itself.
    await Promise.resolve();
    const earlier = this.pending;
    const reply = this.menuReplies.then(() => earlier).then(action);
    this.menuReplies = reply.catch((error) => {
      this.store.setSetting('telegram.error', redact(String(error)));
    });
    await reply;
  }
  private effectKey(name: string) {
    return this.api.updateEffectKey?.(this.store, name);
  }
  private async taskCommand(
    command: string,
    args: string,
    groupId: string,
    destination: Destination,
    receipt: string,
    respond: (action: () => Promise<unknown>) => Promise<void>,
    replyTo?: TelegramReply,
    queueKey?: string,
  ) {
    const group = this.authorize(destination, groupId);
    const defaults = group.worker ?? this.daddy.engine.defaultAgents().worker;
    if (command === 'queue' || command === 'workers') {
      await respond(() => this.showTasks(groupId, destination, command));
      return;
    }
    if (command === 'worker') {
      const input = parseWorkerInput(args);
      if (!input) {
        await respond(() =>
          this.api.send(
            destination,
            this.t(
              'Use /worker NUMBER MODEL [EFFORT] [--force] or /worker NUMBER --engine ENGINE.',
            ),
          ),
        );
        return;
      }
      const slot = workerSlots(this.store, group).find((item) => item.number === input.number);
      if (!slot) throw new AppError('unknown_worker', 'Choose a worker from this session', 422);
      const baseline = slot.profile ?? defaults;
      const engine = input.engine ?? baseline.engine;
      const explicitEffort = !input.model || input.effort !== undefined;
      const explicitEngine = input.engine !== undefined;
      const inheritedEffort = !explicitEffort && engine === baseline.engine;
      const profile = {
        engine,
        model: input.model,
        effort: inheritedEffort
          ? baseline.effort
          : input.effort === 'default'
            ? undefined
            : input.effort,
      };
      const owner = this.pair()?.userId;
      const expectedGeneration = this.update.getStore()?.expectedGeneration ?? group.generation;
      const checkRoute = () => {
        if (this.pair()?.userId !== owner)
          throw new Error(this.t('This action expired. Open a fresh card.'));
        this.authorize(destination, groupId);
      };
      if (input.force && slot.taskId) {
        const task = this.daddy.task(groupId, slot.taskId);
        const confirmedProfile = await this.daddy.prepareWorkerProfile(
          profile,
          inheritedEffort ? baseline : undefined,
        );
        checkRoute();
        if (this.daddy.group(groupId).generation !== expectedGeneration)
          throw new AppError('stale_session', 'This session changed. Open its settings again.');
        const key = this.actionKey(destination, {
          kind: 'force-worker',
          groupId,
          number: input.number,
          profile,
          confirmedProfile,
          baseline,
          inheritedEffort,
          explicitEffort,
          explicitEngine,
          groupGeneration: group.generation,
          taskId: task.id,
          expected: {
            groupId,
            generation: task.generation,
            head: task.revision?.head ?? '',
            revision: task.revision,
          },
        });
        await this.api.send(destination, {
          ...new TelegramText()
            .add(this.t('Confirm') + ' · ' + taskReference(task) + ' · ' + task.title)
            .add(
              '\n' +
                profileText(confirmedProfile) +
                (confirmedProfile.effort ? '' : ' · ' + this.t('Default')),
            ),
          buttons: [[{ text: this.t('Confirm'), callback_data: 'dad:force:' + key }]],
        });
        return;
      }
      const result = await this.daddy.configureWorker(groupId, input.number, profile, {
        baseline,
        inheritedEffort,
        explicitEffort,
        explicitEngine,
        explicitModel: true,
        expectedGeneration,
        check: checkRoute,
        onCommit: this.receipt,
        effectKey: this.effectKey('worker'),
      });
      await respond(() =>
        this.api.send(
          destination,
          this.t(
            result.restarted
              ? 'Worker {number} will resume the task · {profile}'
              : 'Worker {number} model saved · {profile}',
            {
              number: input.number,
              profile: profileText({
                ...result.profile,
                effort: result.profile.effort ?? this.t('Default'),
              }),
            },
          ),
        ),
      );
      return;
    }
    const reference = taskReferenceId(args.trim());
    if (reference) {
      const tasks = this.store.tasks(groupId).filter((task) => task.id.startsWith(reference));
      if (tasks.length > 1)
        throw new AppError(
          'ambiguous_task',
          'This ID matches multiple tasks. Open a task from /queue.',
          409,
        );
      if (!tasks[0]) throw new AppError('not_found', 'Task not found in this session', 404);
      await respond(() => this.showTask(groupId, tasks[0].id, destination));
      return;
    }
    const request = parseTaskInput(
      args,
      defaults.engine,
      (group.architectProfile ?? group.daddy).engine,
    );
    if (!request) {
      await respond(() =>
        this.api.send(
          destination,
          this.t(
            'Use /task DESCRIPTION to queue work or /task DADDY-ID to check it. Plan checking is on by default. Use /task --no-plan -- DESCRIPTION to skip it. To choose a worker and model, send /task --worker NUMBER --model MODEL --effort EFFORT -- DESCRIPTION.',
          ),
        ),
      );
      return;
    }
    const nextKey = this.repoKey(destination, groupId);
    const next = this.store.setting<{ workspace: Workspace; expiresAt: string }>(nextKey);
    if (next && next.expiresAt <= now()) {
      this.store.setSetting(nextKey, null);
      throw new Error(this.t('This selection expired. Choose the repository again.'));
    }
    const owner = this.pair()?.userId;
    let accepted = false;
    const task = await this.daddy.createTask(
      groupId,
      {
        ...request,
        requestId: receipt,
        queueKey,
        replyTo,
        expectedGeneration: this.update.getStore()?.expectedGeneration ?? group.generation,
        workspace: next?.workspace,
      },
      (queued, task) => {
        accepted = queued;
        if (this.pair()?.userId !== owner)
          throw new Error(this.t('This action expired. Open a fresh card.'));
        this.authorize(destination, groupId);
        if (queued && next && JSON.stringify(this.store.setting(nextKey)) === JSON.stringify(next))
          this.store.setSetting(nextKey, null);
        const context = this.update.getStore();
        if (
          context?.action &&
          context.pendingKey &&
          context.destination &&
          task.groupId === groupId
        )
          this.store.setSetting(this.choiceResultKey(context.action), {
            ownerId: owner,
            destination: context.destination,
            groupId,
            taskId: task.id,
          });
        this.receipt();
      },
    );
    if (!accepted) {
      await this.showQueuedResult(destination, task);
      return;
    }
    await respond(() =>
      this.api.send(destination, queuedTaskCard(this.locale(), task), undefined, {
        key: receipt,
      }),
    );
  }
  private sessionBoard(groupId: string, destination: Destination, link?: string) {
    const board = this.daddy.board(groupId);
    const id = `telegram:daddy-intro:${destination.chatId}:${groupId}`;
    return this.api.send(
      destination,
      this.scopedCard(destination, daddyBoard(this.locale(), board, link), board.group),
      undefined,
      {
        key: id,
        groupId,
        sessionRoute: destination.threadId !== undefined,
        replace: true,
        order: board.group.updatedAt,
        notificationId: id,
      },
    );
  }
  private async showSessionChoices(
    update: Update,
    destination: Destination,
    existing?: PendingSessionCommand,
  ) {
    const groups = this.daddy.sessions();
    const pendingKey = this.creationKey(destination) + ':command';
    if (!groups.length) {
      this.store.transaction(() => {
        this.store.setSetting(this.sessionChoiceKey(update), true);
        this.store.setSetting(pendingKey, null);
      });
      await this.api.send(destination, this.t('Start a daddy session first.'));
      return;
    }
    const available = groups.slice(0, 15);
    if (
      existing &&
      available.some((group) => existing?.generations?.[group.id] !== group.generation)
    )
      existing = undefined;
    const invitation = existing?.invitation ?? randomBytes(12).toString('base64url');
    const deliveryKey = 'session-choice:' + invitation;
    if (this.api.delivery?.resumeMenu(destination, deliveryKey)) return;
    const generations =
      existing?.generations ??
      Object.fromEntries(groups.map((group) => [group.id, group.generation]));
    if (!existing) {
      this.store.transaction(() => {
        this.store.setSetting(pendingKey, {
          update,
          bot: this.botIdentity,
          invitation,
          expiresAt: Date.now() + taskChoiceLifetime,
          generations,
        });
        this.store.setSetting(this.sessionChoiceKey(update), true);
      });
    }
    await this.api.send(
      destination,
      {
        ...new TelegramText().add(this.t('Choose a session')),
        buttons: available.map((group) => [
          {
            text: group.title,
            callback_data:
              'dad:choose:' +
              this.actionKey(
                destination,
                {
                  kind: 'choose-session',
                  groupId: group.id,
                  generation: group.generation,
                  update,
                  pendingKey,
                  invitation,
                },
                true,
              ),
          },
        ]),
      },
      undefined,
      { key: deliveryKey, requestedMenu: true },
    );
  }

  private async selectSession(
    update: Update,
    target: string,
    destination: Destination,
    privateChat: boolean,
  ) {
    const key = 'telegram.sessionReply:' + this.taskQueueKey(update);
    await this.daddy.engine.lock(key, async () => {
      const pending = this.pendingSessionCommand(destination);
      const activeChoice = pending && pending.expiresAt > Date.now() ? pending : undefined;
      const previous = this.store.setting<{
        requestId?: number;
        invitation?: string;
        groupId: string;
        completed?: boolean;
        selectionVersion?: number;
      }>(key);
      const version = this.store.setting<number>(this.selectionVersionKey) ?? 0;
      const current = this.store.setting<string>('telegram.currentDaddy');
      const superseded =
        previous &&
        privateChat &&
        previous.requestId === undefined &&
        (previous.selectionVersion !== undefined
          ? previous.selectionVersion !== version
          : current !== previous.groupId &&
            (this.api.delivery?.hasSessionBoardAfter(key, destination, previous.groupId) ||
              (current && this.hasLaterSessionChoice(key, destination, current))));
      if (
        previous?.completed ||
        superseded ||
        (previous?.requestId !== undefined &&
          (previous.requestId !== activeChoice?.update.update_id ||
            previous.invitation !== activeChoice?.invitation))
      ) {
        await this.api.send(destination, this.t('This action has already completed'));
        return;
      }
      const reply = previous ?? {
        groupId: this.findSession(target).id,
        requestId: activeChoice?.update.update_id,
        invitation: activeChoice?.invitation,
        selectionVersion: privateChat && !activeChoice ? version : undefined,
      };
      if (!previous) this.store.setSetting(key, reply);
      if (reply.requestId !== undefined && activeChoice) {
        await this.runSelected(activeChoice.update, reply.groupId, destination);
      } else if (privateChat) {
        await this.show(reply.groupId, destination, {
          onCommit: () => {
            // The selection write increments the version in the same transaction.
            if (this.store.setting<number>(this.selectionVersionKey) !== version + 1)
              throw new Error(this.t('This action expired. Open a fresh card.'));
            this.store.setSetting(key, { ...reply, completed: true });
          },
        });
      } else {
        await this.callback('dad:open:' + reply.groupId, destination);
        this.store.setSetting(key, { ...reply, completed: true });
      }
    });
  }

  private hasLaterSessionChoice(key: string, source: Destination, groupId: string) {
    const owner = this.pair()!.userId;
    const route = `telegram:bot:${this.botIdentity}:${owner}:${source.chatId}:${source.threadId ?? 0}:`;
    const callbackScope =
      JSON.stringify([this.botIdentity, owner, source.chatId, source.threadId]).slice(0, -1) + ',';
    if (
      this.store.db
        .prepare(
          `SELECT 1 FROM settings
      WHERE rowid > (SELECT rowid FROM settings WHERE key=?)
      AND ((key=? AND value=json_quote(?))
        OR (key GLOB ? AND json_extract(value,'$.groupId')=?)
        OR (substr(key,1,?)=? AND json_extract(value,'$.groupId')=?))
      LIMIT 1`,
        )
        .get(
          key,
          this.selectionVersionKey + ':latest',
          groupId,
          'telegram.sessionReply:' + route + '*',
          groupId,
          ('telegram.selectionCallback:' + callbackScope).length,
          'telegram.selectionCallback:' + callbackScope,
          groupId,
        )
    )
      return true;

    // Legacy invitation and task receipts outlive their expiring buttons.
    if (
      this.store.db
        .prepare(
          `SELECT 1 FROM settings AS receipt
      JOIN tasks ON receipt.value=json_quote(tasks.id)
      JOIN settings AS invitation
        ON invitation.key='telegram.sessionChoice:' || substr(receipt.key, length('task.queue:')+1)
      WHERE receipt.rowid > (SELECT rowid FROM settings WHERE key=?)
        AND receipt.key GLOB ? AND json_extract(tasks.data,'$.groupId')=?
        AND invitation.rowid > (SELECT rowid FROM settings WHERE key=?)
      LIMIT 1`,
        )
        .get(key, 'task.queue:' + route + '*', groupId, key)
    )
      return true;

    if (
      this.store.db
        .prepare(
          `SELECT 1 FROM settings AS invitation
      JOIN settings AS chosen ON chosen.key='telegram.sessionChoiceSelection:' ||
        substr(invitation.key, length('telegram.sessionChoice:')+1)
      WHERE invitation.key GLOB ? AND chosen.value=json_quote(?)
        AND invitation.rowid > (SELECT rowid FROM settings WHERE key=?) LIMIT 1`,
        )
        .get('telegram.sessionChoice:' + route + '*', groupId, key)
    )
      return true;

    // Before selection receipts, a consumed command invitation recorded the
    // target even for commands such as rename that create no task.
    if (
      this.store.db
        .prepare(
          `SELECT 1 FROM bot_actions AS button
      JOIN settings AS invitation ON invitation.key=? || coalesce(
        json_extract(button.data,'$.update.message.message_id'), json_extract(button.data,'$.update.update_id'))
      WHERE invitation.rowid > (SELECT rowid FROM settings WHERE key=?)
        AND json_extract(button.data,'$.kind')='choose-session'
        AND json_extract(button.data,'$.pendingKey')=?
        AND json_extract(button.data,'$.ownerId')=?
        AND json_extract(button.data,'$.groupId')=? AND button.consumed=1
      LIMIT 1`,
        )
        .get(
          'telegram.sessionChoice:' + route,
          key,
          this.creationKey(source) + ':command',
          owner,
          groupId,
        )
    )
      return true;

    const delivery = this.api.delivery;
    const commandPrefix = 'telegram.sessionCommand:' + route;
    return !!(
      delivery?.hasSessionBoardAfter(key, source, groupId, { commandPrefix }) ||
      delivery?.hasRenameChoiceAfter(key, source, groupId, commandPrefix)
    );
  }

  private async runSelected(
    update: Update,
    id: string,
    source: Destination,
    choice?: TaskChoice & { consumed: boolean; expiresAt: number; key: string },
  ) {
    const pendingKey = this.creationKey(source) + ':command';
    await this.daddy.engine.lock(pendingKey, async () => {
      const pending = this.pendingSessionCommand(source);
      const used = pending?.update.update_id === update.update_id && pending.selected === id;
      const completed = this.findChoiceTask(
        {
          kind: 'choose-session',
          groupId: id,
          update,
          pendingKey,
          generation: choice?.generation ?? 0,
        },
        choice?.expiresAt ?? pending?.expiresAt ?? Date.now(),
        !!(used || choice?.consumed),
      );
      if (completed) {
        this.mutate(() => {
          this.store.setSetting('task.queue:' + this.taskQueueKey(update), completed.id);
          if (pending?.update.update_id === update.update_id)
            this.store.setSetting(pendingKey, null);
          if (choice) {
            this.finishAction(choice.key);
            this.store.setSetting(this.choiceResultKey(choice.key), {
              ownerId: this.pair()!.userId,
              destination: source,
              groupId: id,
              taskId: completed.id,
            });
          }
        });
        await this.showQueuedResult(source, completed);
        return;
      }
      if (
        choice?.consumed ||
        (choice && (choice.expiresAt <= Date.now() || choice.invitation !== pending?.invitation)) ||
        !pending ||
        pending.expiresAt <= Date.now() ||
        pending.update.update_id !== update.update_id ||
        (pending.selected && pending.selected !== id)
      )
        throw new Error(this.t('This action expired. Open a fresh card.'));
      const group = this.daddy.group(id);
      const expectedGeneration = choice?.generation ?? pending.generations?.[id];
      if (
        expectedGeneration !== group.generation ||
        pending.generations?.[id] !== expectedGeneration
      ) {
        await this.api.send(source, this.t('This action expired. Open a fresh card.'));
        await this.showSessionChoices(update, source);
        return;
      }
      const pair = this.pair()!;
      const target = source.chatId === pair.chatId ? source : await this.ensureTopic(group);
      if (!target) throw new Error(this.t('Open the topic for the session you want to continue.'));
      if (this.authorize(target, id).generation !== expectedGeneration) {
        await this.showSessionChoices(update, source);
        return;
      }
      this.store.transaction(() => {
        this.store.setSetting(pendingKey, { ...pending, selected: id });
        if (source.chatId === pair.chatId) this.selectCurrentSession(id);
      });
      const message = update.message!;
      const context = this.update.getStore();
      const selected = {
        ...update,
        message: {
          ...message,
          chat: { ...message.chat, id: target.chatId },
          message_thread_id: target.threadId,
        },
      };
      try {
        if (context)
          await this.update.run(
            {
              ...context,
              action: choice?.key ?? context.action,
              pendingKey,
              expectedGeneration,
              queueKey: this.taskQueueKey(update),
            },
            () => this.handleMessage(selected),
          );
        else await this.handleMessage(selected);
      } catch (error) {
        if (!(error instanceof AppError) || error.code !== 'stale_session') throw error;
        await this.showSessionChoices(update, source);
        return;
      }
      this.store.setSetting(pendingKey, null);
    });
  }

  private async home(destination: Destination) {
    const creation = this.creationKey(destination);
    this.store.transaction(() => {
      this.clearCreation(destination);
      this.store.setSetting(creation + ':latest', randomUUID());
    });
    const groups = this.daddy.sessions();
    if (destination.chatId === this.pair()?.chatId) {
      await this.api.send(
        destination,
        daddyHome(this.locale(), groups, this.store.setting<string>('telegram.currentDaddy')),
      );
      return;
    }
    const text = new TelegramText()
      .add('👨‍💻 daddyloop', 'bold')
      .add('\n\n' + this.t('Open the topic for the session you want to continue.'));
    await this.api.send(destination, {
      ...text,
      buttons: [
        [{ text: this.t('New task'), callback_data: 'dad:new' }],
        ...groups.slice(0, 15).map((group) => {
          const topic = this.room() ? this.topic(this.room()!, group.id) : undefined;
          return [
            {
              text: group.title,
              ...(topic ? { url: this.link(topic) } : { callback_data: `dad:open:${group.id}` }),
            },
          ];
        }),
        [
          {
            text: this.t('Settings'),
            url: `https://t.me/${this.username}?start=daddy`,
          },
        ],
      ],
    });
  }
  private async models(
    groupId: string,
    destination: Destination,
    role?: 'worker' | 'daddy' | 'architect',
    taskId?: string,
    page = 0,
  ) {
    const group = this.authorize(destination, groupId);
    const defaults = group.worker ?? this.daddy.engine.defaultAgents().worker;
    const task = taskId ? this.store.getTask(taskId) : undefined;
    if (task && task.groupId !== groupId)
      throw new AppError('task_scope', 'Task does not belong to this session', 403);
    const architect = task?.architectProfile ?? group.architectProfile ?? group.daddy;
    const text = new TelegramText()
      .add('🤖 ' + this.t('Models'), 'bold')
      .add('\n\ndaddy: ')
      .add(group.daddy.model ?? this.t('Engine configuration'), 'code')
      .add(' / ' + (group.daddy.effort ?? this.t('Default')))
      .add('\n' + this.t('All workers') + ': ')
      .add(defaults.model ?? this.t('Engine configuration'), 'code')
      .add(' / ' + (defaults.effort ?? this.t('Default')));
    text.add('\n' + this.t('Architect') + ' · ' + profileText(architect));
    if (task) text.add(' · ' + taskReference(task));
    for (const slot of workerSlots(this.store, group)) {
      if (slot.profile && !sameAgentProfile(slot.profile, defaults))
        text.add(
          '\n' +
            this.t('Worker {number}', { number: slot.number }) +
            ' · ' +
            profileText(slot.profile),
        );
    }
    if (!role) {
      await this.api.send(destination, {
        ...text,
        buttons: [
          [
            { text: 'daddy', callback_data: `dad:models:${groupId}:daddy` },
            { text: this.t('All workers'), callback_data: `dad:models:${groupId}:worker` },
          ],
          [{ text: this.t('Architect'), callback_data: `dad:models:${groupId}:architect` }],
          [{ text: this.t('Back'), callback_data: `dad:open:${groupId}` }],
        ],
      });
      return;
    }
    const taskProfiles =
      role === 'worker' ? workerTaskProfiles(this.store.tasks(groupId)) : undefined;
    const models = await this.daddy.catalogue.list(page === 0).catch(() => {
      text.add('\n\n' + this.t('The model list could not be loaded.'));
      return [];
    });
    this.authorize(destination, groupId);
    const pageSize = 30;
    page = Math.min(page, Math.max(0, Math.ceil(models.length / pageSize) - 1));
    const choice = (model: { engine: string; id?: string; name: string; efforts: string[] }) => {
      const id = 'dad-model:' + randomBytes(12).toString('base64url');
      this.store.db.prepare('INSERT INTO bot_actions(id,data) VALUES(?,?)').run(
        id,
        JSON.stringify({
          groupId,
          role,
          taskId,
          ownerId: this.pair()!.userId,
          generation: group.generation,
          workerSlotProfiles: role === 'worker' ? workerSlotProfiles(group) : undefined,
          workerTaskProfiles: taskProfiles,
          baseline:
            role === 'architect'
              ? task
                ? task.architectProfile
                : group.architectProfile
              : role === 'daddy'
                ? group.daddy
                : defaults,
          ...(task
            ? {
                expectedTask: {
                  head: task.revision?.head ?? '',
                  revision: task.revision,
                  generation: task.generation,
                  groupId,
                },
              }
            : {}),
          model,
          chatId: destination.chatId,
          threadId: destination.threadId,
          expiresAt: new Date(Date.now() + 10 * 60000).toISOString(),
        }),
      );
      return [
        {
          text: model.engine + ' · ' + model.name,
          callback_data: model.id ? id : id + ':default',
        },
        ...(!model.id && role === 'daddy'
          ? [
              {
                text: this.t('Apply now · {effort}', { effort: model.engine }),
                callback_data: id + ':default:force',
              },
            ]
          : []),
      ];
    };
    const engines = new Set([
      (role === 'architect' ? architect : role === 'daddy' ? group.daddy : defaults).engine,
      ...(this.daddy.catalogue.engines?.().map(({ id }) => id) ??
        models.map(({ engine }) => engine)),
    ]);
    const buttons = [
      ...[...engines].map((engine) =>
        choice({ engine, name: this.t('Engine configuration'), efforts: [] }),
      ),
      ...models.slice(page * pageSize, (page + 1) * pageSize).map(choice),
    ];
    if (role === 'architect')
      buttons.unshift([
        {
          text: this.t(
            task ? 'Use the session architect profile' : 'Use the shared reviewer profile',
          ),
          callback_data: `dad:arch-reset:${task ? 't' : 'g'}:${task?.id ?? groupId}`,
        },
      ]);
    if (models.length > pageSize) {
      const prefix = task ? `dad:arch-task:${task.id}` : `dad:models:${groupId}:${role}`;
      const pages = [];
      if (page > 0)
        pages.push({ text: this.t('Previous page'), callback_data: `${prefix}:${page - 1}` });
      if ((page + 1) * pageSize < models.length)
        pages.push({ text: this.t('Next page'), callback_data: `${prefix}:${page + 1}` });
      buttons.push(pages);
    }
    await this.api.send(
      destination,
      this.scopedCard(destination, { ...text, buttons }, group, task),
    );
  }
  private async showCreatedSession(
    group: ReviewGroup,
    destination: Destination,
    resultKey: string,
  ) {
    const topic = await this.ensureTopic(group);
    if (topic && destination.chatId === topic.chatId && destination.threadId !== topic.threadId) {
      await this.api.send(
        destination,
        {
          ...new TelegramText().add(
            this.t('New session created: {title}', { title: group.title }),
            'bold',
          ),
          buttons: [[{ text: this.t('Open session topic'), url: this.link(topic) }]],
        },
        undefined,
        { key: resultKey },
      );
      return;
    }
    await this.sessionBoard(group.id, destination, topic ? this.link(topic) : undefined);
  }
  private repoKey(destination: Destination, groupId: string) {
    return `telegram.nextRepo:${this.pair()!.userId}:${destination.chatId}:${destination.threadId ?? 0}:${groupId}`;
  }
  private registrationKey(destination: Destination) {
    return `telegram.addWorkspace:${this.pair()!.userId}:${destination.chatId}:${destination.threadId ?? 0}`;
  }
  private async repository(
    choice: RepoChoice,
    browse = false,
    copies = false,
    deliveryKey?: string,
  ) {
    if (choice.creationId) choice = { ...choice, creationBot: this.botIdentity };
    if (choice.groupId) this.authorize(choice.destination, choice.groupId);
    if (deliveryKey && this.api.delivery?.resumeMenu(choice.destination, deliveryKey)) return;
    this.store.db
      .prepare(
        `DELETE FROM settings WHERE key GLOB 'telegram.repo:*' AND (
          value='null' OR (
            json_extract(value,'$.expiresAt') <= ?
            AND (json_extract(value,'$.creationExpiresAt') IS NULL
              OR json_extract(value,'$.creationId') IS NOT NULL)
          )
        )`,
      )
      // A legacy descriptor can still substantiate a completed action after the card expires.
      .run(now());
    const button = (
      text: string,
      next: RepoChoice,
      action: 'use' | 'browse' | 'mode' | 'copies' | 'show',
    ) => {
      const id = randomBytes(12).toString('base64url');
      this.store.setSetting(`telegram.repo:${id}`, next);
      return { text, callback_data: `dad:repo:${id}:${action}` };
    };
    const title = new TelegramText()
      .add('📁 ' + this.t('Repository for this request'), 'bold')
      .add('\n\n' + choice.workspace.name)
      .add(
        '\n' +
          (choice.input?.path ??
            choice.workspace.repoPath +
              (choice.workspace.scope ? '/' + choice.workspace.scope : '')),
        'code',
      )
      .add(
        '\n\n' +
          this.t(
            'This selection applies only to this request. Workspace defaults and existing tasks stay as saved.',
          ),
      );
    const buttons = [
      [
        button(
          this.t(
            choice.groupId
              ? choice.input
                ? 'Use this folder once'
                : 'Use workspace defaults'
              : 'Start session',
          ),
          choice,
          'use',
        ),
      ],
      ...(choice.input
        ? [[button(this.t('Use workspace defaults'), { ...choice, input: undefined }, 'use')]]
        : []),
    ];
    if (!choice.groupId && choice.workspace.vcs === 'arcadia' && choice.workspace.copyMode) {
      const mode = choice.input?.copyMode ?? choice.workspace.copyMode;
      title.add(
        '\n\n' +
          this.t(
            mode === 'session'
              ? 'The service will create copies for this session and remove them when it is deleted.'
              : 'This session will use the existing Arc pool. Pool copies are kept.',
          ),
      );
      if (copies) {
        await this.api.send(choice.destination, {
          ...new TelegramText()
            .add('⚙️ ' + this.t('Working copy settings'), 'bold')
            .add(
              '\n\n' +
                this.t(
                  'Automatic: daddy creates separate working folders for this session and removes them after saving results when you delete it.',
                ),
            )
            .add(
              '\n\n' +
                this.t(
                  'Prepared copies: an administrator must provide free Arcadia checkouts on this server. Use this only if you manage that pool yourself.',
                ),
            ),
          buttons: [
            [
              button(
                (mode === 'session' ? '✓ ' : '') +
                  this.t('Create copies automatically (recommended)'),
                { ...choice, input: { ...choice.input, copyMode: 'session' } },
                'mode',
              ),
            ],
            [
              button(
                (mode === 'pool' ? '✓ ' : '') + this.t('Use prepared server copies'),
                { ...choice, input: { ...choice.input, copyMode: 'pool' } },
                'mode',
              ),
            ],
            [button(this.t('Back'), choice, 'show')],
          ],
        });
        return;
      }
    }
    if (browse) {
      const source = choice.input?.path ?? choice.workspace.repoPath;
      const listing = await this.daddy.workspaces.browse(isGitAddress(source) ? undefined : source);
      if (listing.parent)
        buttons.push([
          button(
            '↑ ' + this.t('Parent folder'),
            { ...choice, input: { path: listing.parent } },
            'browse',
          ),
        ]);
      for (const entry of listing.directories.slice(0, 30))
        buttons.push([
          button(entry.name + ' →', { ...choice, input: { path: entry.path } }, 'browse'),
        ]);
      title.add(
        '\n\n' + this.t('You can also send /repo followed by a repository URL or server path.'),
      );
    } else buttons.push([button(this.t('Browse server folders'), choice, 'browse')]);
    if (!choice.groupId && choice.workspace.vcs === 'arcadia')
      buttons.push([button('⚙️ ' + this.t('Working copy settings'), choice, 'copies')]);
    await this.api.send(
      choice.destination,
      { ...title, buttons },
      undefined,
      deliveryKey ? { key: deliveryKey } : undefined,
    );
  }
  private clearCreation(destination: Destination) {
    const key = this.creationKey(destination);
    const pending = this.store.setting<SessionCreation>(key);
    if (pending && !pending.id && pending.workspaceId) {
      const ownerId = this.pair()?.userId ?? 0;
      const choices = this.store.db
        .prepare(
          `SELECT key FROM settings
        WHERE key GLOB 'telegram.repo:*'
          AND json_extract(value,'$.creationId') IS NULL
          AND json_extract(value,'$.creationExpiresAt')=?
          AND json_extract(value,'$.workspace.id')=?
          AND json_extract(value,'$.ownerId')=?
          AND json_extract(value,'$.destination.chatId')=?
          AND coalesce(json_extract(value,'$.destination.threadId'),0)=?
      `,
        )
        .all(
          pending.expiresAt,
          pending.workspaceId,
          ownerId,
          destination.chatId,
          destination.threadId ?? 0,
        );
      const existingGroups = this.daddy
        .sessions()
        .filter(
          (group) =>
            group.workspaceId === pending.workspaceId &&
            group.requirements === (pending.text?.trim() ?? ''),
        )
        .map(({ id }) => id);
      for (const row of choices) {
        const choiceKey = String(row.key);
        if (this.api.delivery?.hasCreationResetAfter(choiceKey, destination)) continue;
        const displaced = this.displacedCreationKey(destination, choiceKey);
        if (!this.store.setting(displaced))
          this.store.setSetting(displaced, {
            ...pending,
            existingGroups,
          } satisfies DisplacedCreation);
      }
    }
    this.store.setSetting(key, null);
  }

  private displacedCreationKey(destination: Destination, choiceKey: string) {
    return this.creationKey(destination) + ':displaced:' + choiceKey;
  }

  private matchesSessionCreation(pending: SessionCreation | null | undefined, choice: RepoChoice) {
    return (
      !!pending &&
      pending.expiresAt > now() &&
      pending.expiresAt === choice.creationExpiresAt &&
      (!pending.bot || pending.bot === this.botIdentity) &&
      pending.id === choice.creationId &&
      pending.workspaceId === choice.workspace.id
    );
  }

  private async legacyCompetingChoices(choice: RepoChoice, selected: Workspace, key: string) {
    const matches: LegacyCompetingChoice[] = [];
    if (choice.creationId || !choice.creationExpiresAt) return matches;
    const competingChoices = this.store.db
      .prepare(
        `SELECT key FROM settings
          WHERE key GLOB 'telegram.repo:*' AND key<>?
            AND json_extract(value,'$.creationExpiresAt') IS NOT NULL
            AND json_extract(value,'$.workspace.id')=?
            AND (json_extract(value,'$.destination.chatId')<>? OR
                coalesce(json_extract(value,'$.destination.threadId'),0)<>? OR
                json_extract(value,'$.creationExpiresAt')<>?)
            AND julianday(json_extract(value,'$.creationExpiresAt')) BETWEEN
                julianday(?, '-10 minutes') AND julianday(?, '+10 minutes')`,
      )
      .all(
        key,
        choice.workspace.id,
        choice.destination.chatId,
        choice.destination.threadId ?? 0,
        choice.creationExpiresAt,
        choice.creationExpiresAt,
        choice.creationExpiresAt,
      );
    for (const row of competingChoices) {
      const otherKey = String(row.key);
      const other = this.store.setting<RepoChoice>(otherKey);
      if (
        !other?.creationExpiresAt ||
        other.ownerId !== choice.ownerId ||
        (other.creationBot && other.creationBot !== this.botIdentity)
      )
        continue;
      const pending = this.store.setting<SessionCreation>(this.creationKey(other.destination));
      const goal =
        pending &&
        pending.id === other.creationId &&
        pending.expiresAt === other.creationExpiresAt &&
        pending.workspaceId === other.workspace.id
          ? (pending.text?.trim() ?? '')
          : this.store.setting<string>(
              legacyCreationGoalKey(
                this.botIdentity,
                other.ownerId,
                other.destination,
                other.workspace.id,
                other.creationExpiresAt,
              ),
            );
      try {
        // The offered local override can traverse a symlink. Resolving it now
        // cannot rule out the Git root that was selected before the restart.
        const path = other.input?.path;
        const localPathMayHaveChanged =
          isAbsolute(selected.repoPath) && path && (isAbsolute(path) || path.startsWith('~/'));
        if (localPathMayHaveChanged) {
          const scope = other.input?.scope;
          if (scope !== undefined && workspaceScope(scope) !== selected.scope) continue;
        } else {
          const repository = await this.daddy.workspaces.selection(other.workspace, other.input);
          if (repository.repoPath !== selected.repoPath || repository.scope !== selected.scope)
            continue;
        }
        matches.push({
          key: otherKey,
          destination: other.destination,
          deadline: Date.parse(other.creationExpiresAt),
          goal,
        });
      } catch {
        // Invalid or unavailable repository choice.
      }
    }
    return matches;
  }

  private legacyCreatedSession(
    choice: RepoChoice,
    selected: Workspace,
    pending: (SessionCreation & Partial<DisplacedCreation>) | null,
    key: string,
    competitors: LegacyCompetingChoice[],
  ) {
    const creationExpiresAt = choice.creationExpiresAt;
    if (choice.creationId || !creationExpiresAt) return;
    if (
      !pending &&
      choice.destination.chatId === this.pair()?.chatId &&
      !this.update.getStore()?.legacyCreationSelection
    )
      return;
    const until = Date.parse(creationExpiresAt);
    const alreadyRecorded = this.store.db.prepare(`SELECT 1 FROM settings
      WHERE (key GLOB 'daddy.create:*' AND json_extract(value,'$.groupId')=?)
         OR (key GLOB 'telegram.sessionCreate:*' AND value=?) LIMIT 1`);
    let ambiguousEmptySession = false;
    const inputPath = choice.input?.path;
    const mutableLocalPath = inputPath && (isAbsolute(inputPath) || inputPath.startsWith('~/'));
    const groups: ReviewGroup[] = [];
    for (const group of this.daddy.sessions()) {
      const created = Date.parse(group.createdAt);
      if (
        group.generation !== 1 ||
        group.createdByAction ||
        group.parentGroupId ||
        !group.workspace ||
        group.workspaceId !== choice.workspace.id ||
        created < until - 600000 ||
        created > until ||
        (pending && group.requirements !== (pending.text?.trim() ?? '')) ||
        alreadyRecorded.get(group.id, JSON.stringify(group.id))
      )
        continue;
      if (pending?.existingGroups) {
        if (!pending.existingGroups.includes(group.id)) continue;
      } else if (
        this.api.delivery?.hasCreationResetAfter(key, choice.destination, created, group.id)
      ) {
        continue;
      }
      const sameRepository =
        group.workspace.repoPath === selected.repoPath &&
        group.workspace.scope === selected.scope &&
        group.workspace.repo === selected.repo &&
        group.workspace.host === selected.host &&
        group.workspace.base === selected.base &&
        group.workspace.copyMode === selected.copyMode;
      if (!sameRepository && !(mutableLocalPath && isAbsolute(group.workspace.repoPath))) continue;
      const first = this.store.messages(group.id).find((message) => message.sender === 'user');
      // Competition can make the historical owner uncertain. It cannot
      // authorize replaying an unresolved local choice at a different path.
      if (!sameRepository) {
        if (!first) throw new Error(this.t('This selection expired. Start a new session again.'));
        continue;
      }
      // Main can persist the first turn before clearing the accepted button.
      // An unconsumed sibling can have the same route, goal and repository.
      if (!first) {
        const competingWizard = competitors.some(
          ({ key, destination, deadline, goal }) =>
            (goal === undefined || goal === group.requirements) &&
            deadline >= created &&
            deadline <= created + 600000 &&
            !this.api.delivery?.hasCreationResetAfter(key, destination, created, group.id) &&
            !this.api.delivery?.legacyCreationCompleted(key, destination, group.id),
        );
        if (competingWizard && !pending)
          throw new Error(this.t('This selection expired. Start a new session again.'));
        if (
          (creationExpiresAt <= now() || choice.expiresAt <= now()) &&
          !(
            choice.destination.chatId === this.pair()?.chatId &&
            this.update.getStore()?.legacyCreationSelection &&
            group.id === this.store.setting<string>('telegram.currentDaddy')
          )
        )
          continue;
        if (!group.requirements) {
          ambiguousEmptySession = true;
          continue;
        }
        if (
          !competingWizard &&
          !this.api.delivery?.hasLegacyCompetingCreation(
            choice.destination,
            {
              id: choice.workspace.id,
              path: group.workspace.repoPath,
              scope: group.workspace.scope,
            },
            group.id,
            created,
            group.requirements,
            this.botIdentity,
          )
        )
          groups.push(group);
      } else if (
        this.update.getStore()?.legacyCreationSelection &&
        first.text === group.requirements &&
        first.origin?.channel === 'telegram' &&
        first.origin.chatId === choice.destination.chatId &&
        first.origin.threadId === choice.destination.threadId
      )
        groups.push(group);
    }
    const [recovered] = groups;
    // The old private-chat receipt and selection identify a recoverable session
    // even when an empty session falls inside the same timestamp window.
    const selectedByLegacyConfirmation =
      recovered &&
      choice.destination.chatId === this.pair()?.chatId &&
      this.update.getStore()?.legacyCreationSelection &&
      recovered.id === this.store.setting<string>('telegram.currentDaddy');
    if (groups.length > 1 || (ambiguousEmptySession && !selectedByLegacyConfirmation))
      throw new Error(this.t('This selection expired. Start a new session again.'));
    return recovered;
  }

  private async startSessionFromRepository(
    choice: RepoChoice,
    selected: Workspace,
    key: string,
    resultKey: string,
  ) {
    const destination = choice.destination;
    const competitors = await this.legacyCompetingChoices(choice, selected, key);
    const pendingKey = this.creationKey(destination);
    const pending = this.store.setting<SessionCreation | null>(pendingKey);
    const matches = this.matchesSessionCreation(pending, choice);
    const displaced =
      !choice.creationId && choice.creationExpiresAt
        ? this.store.setting<DisplacedCreation>(this.displacedCreationKey(destination, key))
        : undefined;
    if (choice.ownerId !== this.pair()?.userId || (!matches && pending !== null && !displaced))
      throw new Error(this.t('This selection expired. Start a new session again.'));
    const recovered = this.legacyCreatedSession(
      choice,
      selected,
      matches ? pending! : (displaced ?? null),
      key,
      competitors,
    );
    const remember = (group: ReviewGroup) => {
      this.store.setSetting(resultKey, group.id);
      if (matches) {
        if (!choice.creationId && choice.creationExpiresAt) {
          // Other routes may still need this goal to rule out our old cards
          // when recovering a group created before this confirmation.
          this.store.setSetting(
            legacyCreationGoalKey(
              this.botIdentity,
              choice.ownerId,
              destination,
              choice.workspace.id,
              choice.creationExpiresAt,
            ),
            pending!.text?.trim() ?? '',
          );
        }
        this.store.setSetting(pendingKey, null);
      }
      this.store.setSetting(key, null);
    };
    const origin = { channel: 'telegram' as const, ...destination };
    if (recovered) {
      const current = this.store.setting<string>('telegram.currentDaddy');
      const finishRecovery = () => {
        remember(recovered);
        if (
          matches &&
          destination.chatId === this.pair()?.chatId &&
          current !== recovered.id &&
          (!current || !this.hasLaterSessionChoice(key, destination, current))
        )
          this.selectCurrentSession(recovered.id);
      };
      if (
        recovered.requirements &&
        !this.store.messages(recovered.id).some((message) => message.sender === 'user')
      )
        this.daddy.chat(
          recovered.id,
          recovered.requirements,
          resultKey,
          recovered.workspace,
          origin,
          finishRecovery,
        );
      else this.store.transaction(finishRecovery);
      await this.showCreatedSession(recovered, destination, resultKey);
      return;
    }
    if (
      !matches ||
      this.update.getStore()?.callbackExpired ||
      (!choice.creationId && this.api.delivery?.hasCreationResetAfter(key, destination))
    )
      throw new Error(this.t('This selection expired. Start a new session again.'));
    const group = this.daddy.create(
      {
        workspaceId: choice.workspace.id,
        workspace: selected,
        requirements: pending!.text,
        message: pending!.text,
        messageOrigin: pending!.text ? origin : undefined,
      },
      (group) => {
        remember(group);
        if (destination.chatId === this.pair()?.chatId) this.selectCurrentSession(group.id);
      },
    );
    await this.showCreatedSession(group, destination, resultKey);
  }

  private async repositoryCallback(data: string, destination: Destination) {
    const match = data.match(/^dad:repo:([A-Za-z0-9_-]+):(use|browse|mode|copies|show)$/);
    if (!match) return false;
    const key = `telegram.repo:${match[1]}`;
    const resultKey = sessionCreationResultKey(
      this.botIdentity,
      this.pair()?.userId,
      destination,
      match[1]!,
    );
    return this.daddy.engine.lock(this.creationLock(destination), async () => {
      const created = match[2] === 'use' && this.store.setting<string>(resultKey);
      if (created) {
        await this.showCreatedSession(this.daddy.group(created), destination, resultKey);
        return true;
      }
      const choice = this.store.setting<RepoChoice>(key);
      const messageId = this.update.getStore()?.inputMessageId;
      if (!choice && match[2] === 'use' && messageId !== undefined) {
        const recovered = this.api.delivery?.legacyCommittedCreation(
          destination,
          match[1]!,
          messageId,
          !!this.update.getStore()?.legacyCreationSelection,
          this.botIdentity,
          (path) => this.daddy.workspaces.resolveDirectory(path),
        );
        if (recovered) {
          const group = this.daddy.group(recovered);
          const remember = () => this.store.setSetting(resultKey, recovered);
          if (
            group.requirements &&
            !this.store.messages(recovered).some(({ sender }) => sender === 'user')
          )
            this.daddy.chat(
              recovered,
              group.requirements,
              resultKey,
              group.workspace,
              { channel: 'telegram', ...destination },
              remember,
            );
          else this.store.transaction(remember);
          await this.showCreatedSession(group, destination, resultKey);
          return true;
        }
      }
      if (
        !choice ||
        (choice.expiresAt <= now() &&
          (choice.groupId || choice.creationId || match[2] !== 'use')) ||
        choice.ownerId !== this.pair()?.userId ||
        (choice.creationBot && choice.creationBot !== this.botIdentity) ||
        choice.destination.chatId !== destination.chatId ||
        choice.destination.threadId !== destination.threadId
      )
        throw new Error(this.t('This selection expired. Choose the repository again.'));
      if (choice.groupId) this.authorize(destination, choice.groupId);
      else {
        const pending = this.store.setting<SessionCreation | null>(this.creationKey(destination));
        if (
          !this.matchesSessionCreation(pending, choice) &&
          !(
            !choice.creationId &&
            match[2] === 'use' &&
            (pending === null ||
              (choice.creationExpiresAt &&
                this.store.setting(this.displacedCreationKey(destination, key))))
          )
        )
          throw new Error(this.t('This selection expired. Start a new session again.'));
      }
      if (match[2] !== 'use')
        await this.repository(choice, match[2] === 'browse', match[2] === 'copies');
      else {
        const selected = await this.daddy.workspaces.selection(choice.workspace, choice.input);
        const groupId = choice.groupId;
        if (groupId) {
          if (this.update.getStore()?.callbackExpired)
            throw new Error(this.t('This action expired. Open a fresh card.'));
          this.authorize(destination, groupId);
          this.mutate(() => {
            this.store.setSetting(key, null);
            this.store.setSetting(this.repoKey(destination, groupId), {
              workspace: selected,
              expiresAt: choice.expiresAt,
            });
          });
          await this.api.send(
            destination,
            new TelegramText()
              .add('📁 ' + this.t('Repository for next task'), 'bold')
              .add(
                '\n\n' + selected.repoPath + (selected.scope ? '/' + selected.scope : ''),
                'code',
              )
              .add(
                '\n\n' +
                  this.t('Send the task now. The following message will use the defaults again.'),
              ),
          );
        } else await this.startSessionFromRepository(choice, selected, key, resultKey);
      }
      return true;
    });
  }
  private async modules(destination: Destination) {
    const enabled = new Set([
      ...this.daddy.workspaces.modules().map((module) => module.id),
      ...(this.daddy.catalogue.engines?.().map((engine) => engine.id) ?? []),
    ]);
    const text = new TelegramText().add('🧩 ' + this.t('Modules on this server'), 'bold');
    for (const module of moduleCatalogue)
      text.add(`\n${enabled.has(module.id) ? '✅' : '○'} ${module.name}`);
    text.add(
      '\n\n' +
        this.t(
          'Modules connect daddy to agents and repository services. A workspace is the repository you want to work on.',
        ),
    );
    text.add(
      '\n\n' +
        this.t(
          'Choose an agent and model with /models inside a session. Use Add workspace to connect a repository.',
        ),
    );
    const missing = moduleCatalogue.filter((module) => !enabled.has(module.id));
    if (missing.length)
      text.add(
        '\n\n' +
          this.t(
            'Missing modules can be added by rerunning the installer on this server. Keep the currently enabled modules selected.',
          ),
      );
    await this.api.send(destination, {
      ...text,
      buttons: [
        [{ text: this.t('Add workspace'), callback_data: 'dad:add-workspace' }],
        [{ text: this.t('Workspaces'), callback_data: 'dad:workspaces' }],
      ],
    });
  }
  private async discover(destination: Destination) {
    const suggestions = (await this.daddy.workspaces.suggestions()).slice(0, 20);
    const text = new TelegramText().add('📁 ' + this.t('Workspaces on this server'), 'bold');
    const buttons = suggestions.map((item) => {
      const id = 'dad-workspace:' + randomBytes(12).toString('base64url');
      this.store.db.prepare('INSERT INTO bot_actions(id,data) VALUES(?,?)').run(
        id,
        JSON.stringify({
          ...item,
          chatId: destination.chatId,
          threadId: destination.threadId,
          expiresAt: new Date(Date.now() + 10 * 60000).toISOString(),
        }),
      );
      return [{ text: item.name, callback_data: id }];
    });
    text.add(
      '\n\n' +
        this.t(
          'Choose a repository to register it. You can choose a subdirectory and base branch on the website.',
        ),
    );
    await this.api.send(destination, {
      ...text,
      buttons: [...buttons, [{ text: this.t('Back'), callback_data: 'dad:workspaces' }]],
    });
  }
  private async limits(destination: Destination, data = 'dad:limits') {
    if (!this.usage) throw new Error(this.t('Usage controls are unavailable on this server.'));
    const match = data.match(/^dad:limits(?::(refresh|prepare|consume)(?::([a-z0-9_-]{1,42}))?)?$/);
    if (!match) throw new Error('Unknown limits action');
    if (destination.chatId !== this.pair()?.chatId && match[1] === 'prepare') {
      const key = this.actionKey(
        { chatId: this.pair()!.chatId },
        {
          kind: 'reset-engine',
          engine: match[2],
          source: destination,
          groupId: this.groupAt(destination),
        },
      );
      await this.privateLink(destination, 'reset_' + key);
      return;
    }
    if (destination.chatId !== this.pair()?.chatId && match[1] === 'consume')
      throw new Error(this.t('This action expired. Open a fresh card.'));
    const owner = `telegram:${this.pair()!.userId}:${destination.chatId}:${destination.threadId ?? 0}`;
    if (match[1] === 'prepare') {
      const engine = match[2];
      const provider =
        engine && (await this.usage.read()).agents.find((agent) => agent.engine === engine);
      const plan = await this.usage.prepare(owner, engine);
      await this.api.send(destination, {
        ...new TelegramText()
          .add('↻ ' + this.t('Use a reset'), 'bold')
          .add('\n\n' + (provider ? provider.name + ' · ' : '') + this.t(plan.title))
          .add('\n' + this.t('Available resets: {count}', { count: plan.availableCount }))
          .add(
            '\n\n' +
              this.t(
                'Use one available reset for the selected provider account? Existing conversations and files are kept.',
              ),
          )
          .add(
            '\n\n' +
              this.t(
                'If the response is lost, retry this same operation. It will not spend a second reset.',
              ),
          ),
        buttons: [
          [
            {
              text: this.t('Confirm: use one reset'),
              callback_data: `dad:limits:consume:${plan.id}`,
            },
          ],
          [{ text: this.t('Cancel'), callback_data: 'dad:limits' }],
        ],
      });
      return;
    }
    let result: { plan: ResetPlan; usage: Awaited<ReturnType<UsageBackend['read']>> } | undefined;
    if (match[1] === 'consume') {
      if (!match[2]) throw new Error('Reset request not found.');
      result = await this.usage.consume(match[2], owner);
    }
    const usage = result?.usage ?? (await this.usage.read(true));
    const text = new TelegramText().add('📊 ' + this.t('Agent usage'), 'bold');
    if (result?.plan.outcome) text.add('\n\n' + this.t(resetOutcomeText[result.plan.outcome]));
    text.add('\n\n' + usageLines(usage, this.locale()).join('\n'));
    await this.api.send(destination, {
      ...text,
      buttons: [
        ...usage.agents
          .filter((agent) => agent.resets.canUse)
          .map((agent) => [
            {
              text:
                agent.name +
                ' · ' +
                this.t(agent.resets.pending ? 'Resolve pending reset' : 'Use a reset'),
              callback_data: 'dad:limits:prepare:' + agent.engine,
            },
          ]),
        [{ text: this.t('Refresh limits'), callback_data: 'dad:limits:refresh' }],
      ],
    });
  }
  private creationLock(destination: Destination) {
    return this.creationKey(destination) + ':repository';
  }

  private liveCreation(destination: Destination) {
    const pending = this.store.setting<SessionCreation>(this.creationKey(destination));
    return pending &&
      (!pending.bot || pending.bot === this.botIdentity) &&
      pending.expiresAt > now()
      ? pending
      : undefined;
  }

  private async showWorkspacePicker(
    destination: Destination,
    workspaces = this.daddy.workspaces.list(),
    deliveryKey?: string,
  ) {
    if (deliveryKey && this.api.delivery?.resumeMenu(destination, deliveryKey)) return;
    const pending = this.liveCreation(destination);
    const key = this.actionKey<CreationPicker>(
      destination,
      {
        kind: 'creation-picker',
        bot: this.botIdentity,
        request: pending ? (pending.id ?? pending.expiresAt) : null,
        latest: this.store.setting<string>(this.creationKey(destination) + ':latest') ?? null,
        workspaceIds: workspaces.slice(0, 20).map(({ id }) => id),
        opening:
          deliveryKey ??
          this.update.getStore()?.inputCallbackId ??
          this.update.getStore()?.inputMessageId ??
          this.update.getStore()?.id,
      },
      true,
    );
    await this.api.send(destination, workspacePicker(this.locale(), workspaces, key), undefined, {
      key: deliveryKey,
      workspacePicker: deliveryKey ? 'creation' : 'view',
    });
  }

  private creationMessageId(destination: Destination, pending: SessionCreation, text?: string) {
    if (pending.messageId !== undefined) return pending.messageId;
    // 3b21299b already stored the source message for /new, outside the wizard.
    const prefix =
      'telegram.newSessionInput:' +
      [
        'telegram',
        'bot',
        this.botIdentity,
        this.pair()!.userId,
        destination.chatId,
        destination.threadId ?? 0,
        '',
      ].join(':');
    const receipt =
      pending.id &&
      this.store.db
        .prepare(
          `SELECT key FROM settings WHERE substr(key,1,?)=?
        ORDER BY value=json_quote(?) DESC, rowid DESC LIMIT 1`,
        )
        .get(prefix.length, prefix, pending.id);
    // Previous plain-text input replaced the wizard ID. The originating /new
    // receipt still provides a lower bound for messages belonging to that wizard.
    const commandId = receipt ? Number(String(receipt.key).slice(prefix.length)) : 0;
    const bounds = this.api.delivery?.legacyCreationInputBounds(
      destination,
      pending.id,
      pending.expiresAt,
      prefix,
    );
    const sameGoal = text !== undefined && text === pending.text;
    return (
      Math.max(commandId, bounds?.floor ?? 0, sameGoal ? (bounds?.ceiling ?? 0) : 0) || undefined
    );
  }

  private async beginSessionCreation(destination: Destination, key: string, text?: string) {
    await this.daddy.engine.lock(this.creationLock(destination), async () => {
      const previous = this.store.setting<string | true>(key);
      const pending = this.liveCreation(destination);
      if (previous && previous !== pending?.id) return;
      const messageId = this.update.getStore()?.inputMessageId;
      const currentMessage = pending && this.creationMessageId(destination, pending, text);
      if (
        !previous &&
        messageId !== undefined &&
        currentMessage !== undefined &&
        messageId <= currentMessage
      )
        return;
      const id = typeof previous === 'string' ? previous : randomBytes(12).toString('base64url');
      if (!previous)
        this.store.transaction(() => {
          const route = this.creationKey(destination);
          this.clearCreation(destination);
          this.store.setSetting(route, {
            id,
            text,
            messageId,
            bot: this.botIdentity,
            expiresAt: new Date(Date.now() + taskChoiceLifetime).toISOString(),
          });
          this.store.setSetting(route + ':latest', id);
          this.store.setSetting(key, id);
        });
      await this.showWorkspacePicker(destination, undefined, 'session-creation-picker:' + id);
    });
  }

  private async chooseWorkspace(destination: Destination, workspaceId: string, pickerId?: string) {
    await this.daddy.engine.lock(this.creationLock(destination), async () => {
      const route = this.creationKey(destination);
      const prior = this.liveCreation(destination);
      const callback = this.update.getStore()?.selectionCallback;
      const key = callback && 'telegram.creationWorkspace:' + callback;
      const previous = key && this.store.setting<string>(key);
      if (previous && (prior?.id !== previous || prior.workspaceId !== workspaceId)) return;
      const expired = () => new Error(this.t('This selection expired. Open Workspaces again.'));
      let pending = prior;
      if (!previous) {
        if (!pickerId) throw expired();
        // Pre-upgrade /new pickers carry their original request ID.
        if (
          pickerId !== prior?.id ||
          this.store.db.prepare('SELECT 1 FROM bot_actions WHERE id=?').get(pickerId)
        ) {
          const picker = this.readAction<CreationPicker>(pickerId, destination);
          const request = prior ? (prior.id ?? prior.expiresAt) : null;
          if (
            picker.kind !== 'creation-picker' ||
            picker.bot !== this.botIdentity ||
            !picker.workspaceIds.includes(workspaceId) ||
            (prior?.id !== pickerId &&
              (picker.request !== request ||
                picker.latest !== (this.store.setting<string>(route + ':latest') ?? null)))
          )
            throw expired();
          pending ??= {
            id: pickerId,
            bot: this.botIdentity,
            messageId: this.update.getStore()?.inputMessageId,
            expiresAt: new Date(picker.expiresAt).toISOString(),
          };
        }
      }
      if (!pending || (!previous && this.update.getStore()?.callbackExpired)) throw expired();
      const workspace = this.daddy.workspaces.get(workspaceId);
      this.store.transaction(() => {
        this.store.setSetting(route, { ...pending, workspaceId });
        if (pending.id) this.store.setSetting(route + ':latest', pending.id);
        if (key && pending.id) this.store.setSetting(key, pending.id);
      });
      await this.repository(
        {
          destination,
          workspace,
          ownerId: this.pair()!.userId,
          expiresAt: pending.expiresAt,
          creationExpiresAt: pending.expiresAt,
          creationId: pending.id,
        },
        false,
        false,
        key || undefined,
      );
    });
  }

  private creationKey(destination: Destination) {
    const pair = this.pair()!,
      key = `telegram.newSession:${pair.userId}:${destination.chatId}:${destination.threadId ?? 0}`;
    return key;
  }
  async callback(
    data: string,
    destination: Destination,
    verified?: CardAction,
    deleteSource?: Destination,
  ): Promise<boolean> {
    const scoped = /^dad:a:([A-Za-z0-9_-]{16})$/.exec(data);
    if (scoped) {
      const key = scoped[1];
      return this.daddy.engine.lock('telegram:' + key, async () => {
        const action = this.readAction<CardAction>(key, destination);
        if (action.kind !== 'card') throw new Error('Invalid card action');
        const group = this.authorize(destination, action.groupId);
        const task = action.taskId ? this.daddy.task(group.id, action.taskId) : undefined;
        if (
          group.generation !== action.generation ||
          (task &&
            (task.generation !== action.taskGeneration ||
              ((task.revision || action.revision) &&
                !sameRevision(task.revision, action.revision)))) ||
          this.cardSettings(group, action.data, task) !== action.settings
        )
          throw new Error(this.t('This action expired. Open a fresh card.'));
        const handled = await this.callback(action.data, destination, action);
        if (handled) this.finishAction(key);
        return handled;
      });
    }
    if (!verified && guardedCallback.test(data))
      throw new Error(this.t('This action expired. Open a fresh card.'));

    const language = data.match(/^language:(en|ru|show)$/);
    if (language) {
      const locale =
        language[1] === 'show' ? this.locale() : this.updateLocale(language[1] as 'en' | 'ru');
      await this.api.send(destination, languageCard(locale));
      return true;
    }
    const notification = data.match(/^notifications:(show|on|off|all|mentions-on|mentions-off)$/);
    if (notification) {
      const value =
        notification[1] === 'show'
          ? notificationPreferences(this.store)
          : this.savedMutation('notifications', () =>
              notificationAction(this.store, notification[1]),
            );
      await this.api.send(destination, notificationsCard(value, this.locale()));
      return true;
    }
    if (data.startsWith('dad:limits')) {
      await this.limits(destination, data);
      return true;
    }
    if (await this.repositoryCallback(data, destination)) return true;
    const queue = data.match(/^dad:(queue|workers):([a-f0-9-]{36})(?::(\d{1,10}))?$/);
    if (queue) {
      await this.showTasks(
        queue[2]!,
        destination,
        queue[1] as 'queue' | 'workers',
        Number(queue[3] ?? 0),
      );
      return true;
    }
    const sessionMerge = /^dad:sm:([a-f0-9-]{36}):(on|off)$/.exec(data);
    if (sessionMerge) {
      const id = sessionMerge[1]!;
      this.authorize(destination, id);
      const board = await this.settings(id, {
        autoMerge: sessionMerge[2] === 'on',
        expectedGeneration: verified?.generation,
        baseline: { autoMerge: verified?.settings === 'true' },
      });
      await this.api.send(
        destination,
        this.scopedCard(destination, sessionSettings(this.locale(), board), board.group),
      );
      return true;
    }
    const taskMerge = /^dad:tm:([a-f0-9-]{36}):(on|off|inherit)(?::(\d{1,10}))?$/.exec(data);
    if (taskMerge) {
      const task = this.store.getTask(taskMerge[1]!);
      if (!task.groupId) throw new AppError('wrong_session', 'Task not found in this session', 404);
      this.authorize(destination, task.groupId);
      const merge = this.daddy.taskAutoMerge(
        task.groupId,
        task.id,
        taskMerge[2] as 'on' | 'off' | 'inherit',
        undefined,
        this.effectKey('task-automerge'),
        this.receipt,
      );
      await this.showTask(task.groupId, task.id, destination, Number(taskMerge[3] ?? 0), merge);
      return true;
    }
    const confirmation = /^dad:vm:([A-Za-z0-9_-]{16})$/.exec(data);
    if (confirmation) {
      await this.confirmTask(confirmation[1], destination);
      return true;
    }
    const task = data.match(/^dad:task:([a-f0-9-]{36})(?::(\d{1,10}))?$/);
    if (task) {
      const { groupId } = this.store.getTask(task[1]!);
      if (!groupId) throw new AppError('wrong_session', 'Task not found in this session', 404);
      await this.showTask(groupId, task[1]!, destination, Number(task[2] ?? 0));
      return true;
    }
    const repo = data.match(/^dad:repository:([a-f0-9-]{36})$/);
    if (repo) {
      this.authorize(destination, repo[1]);
      await this.repository({
        destination,
        ownerId: this.pair()!.userId,
        groupId: repo[1],
        workspace: this.daddy.board(repo[1]).workspace!,
        expiresAt: new Date(Date.now() + 10 * 60000).toISOString(),
      });
      return true;
    }
    const reviewLimit = /^dad:r(l|r):([A-Za-z0-9_-]{16})$/.exec(data);
    if (reviewLimit) {
      await this.reviewLimit(
        destination,
        reviewLimit[2]!,
        reviewLimit[1] === 'l' ? 'edit' : 'resume',
      );
      return true;
    }
    const modelAction = data.match(
      /^dad-model:([A-Za-z0-9_-]{16})(?::(default|[0-9]{1,2})(:force)?)?$/,
    );
    if (modelAction) {
      const key = 'dad-model:' + modelAction[1],
        row = this.store.db.prepare('SELECT data,consumed FROM bot_actions WHERE id=?').get(key);
      if (!row || row.consumed)
        throw new Error(this.t('This model selection expired. Open Models again.'));
      const action = JSON.parse(row.data as string) as {
        groupId: string;
        role: 'worker' | 'daddy' | 'architect';
        taskId?: string;
        ownerId: number;
        generation: number;
        baseline?: AgentProfile;
        workerSlotProfiles?: ReturnType<typeof workerSlotProfiles>;
        workerTaskProfiles?: ReturnType<typeof workerTaskProfiles>;
        expectedTask?: ExpectedTask;
        model: {
          id?: string;
          engine: string;
          name: string;
          efforts: string[];
        };
        chatId: number;
        threadId?: number;
        expiresAt: string;
      };
      if (
        action.ownerId !== this.pair()?.userId ||
        action.chatId !== destination.chatId ||
        action.threadId !== destination.threadId ||
        action.expiresAt <= now()
      )
        throw new Error(this.t('This model selection expired. Open Models again.'));
      const group = this.authorize(destination, action.groupId);
      if (action.generation !== group.generation)
        throw new Error(this.t('This model selection expired. Open Models again.'));
      if (modelAction[2] === undefined) {
        const text = new TelegramText()
          .add(action.model.name, 'bold')
          .add('\n\n' + this.t('Reasoning effort'));
        await this.api.send(destination, {
          ...text,
          buttons: [
            [this.t('Default'), 'default'],
            ...action.model.efforts.map((effort, index) => [effort, String(index)]),
          ].map(([effort, value]) => [
            { text: effort, callback_data: `${key}:${value}` },
            ...(action.role === 'daddy'
              ? [
                  {
                    text: this.t('Apply now · {effort}', { effort }),
                    callback_data: `${key}:${value}:force`,
                  },
                ]
              : []),
          ]),
        });
      } else {
        const selection = modelAction[2];
        const effort = action.model.efforts[Number(selection)];
        if (
          !effort &&
          selection !== 'default' &&
          (action.model.efforts.length || selection !== '0')
        )
          throw new Error('Unsupported reasoning effort');
        const profile = {
          engine: action.model.engine,
          ...(action.model.id ? { model: action.model.id } : {}),
          ...(effort ? { effort } : {}),
        };
        const onCommit = () => {
          this.authorize(destination, group.id);
          const consumed = this.store.db
            .prepare('UPDATE bot_actions SET consumed=1 WHERE id=? AND consumed=0')
            .run(key);
          if (
            !consumed.changes ||
            action.ownerId !== this.pair()?.userId ||
            action.expiresAt <= now()
          )
            throw new Error(this.t('This model selection expired. Open Models again.'));
          this.receipt();
        };
        if (action.role === 'architect') {
          if (action.taskId) {
            if (!action.expectedTask)
              throw new Error(this.t('This model selection expired. Open Models again.'));
            await this.daddy.taskArchitect(
              group.id,
              action.taskId,
              profile,
              undefined,
              {
                task: action.expectedTask,
                groupGeneration: action.generation,
                architectProfile: action.baseline ?? null,
              },
              onCommit,
            );
          } else
            await this.settings(
              group.id,
              {
                architectProfile: profile,
                expectedGeneration: action.generation,
                baseline: { architectProfile: action.baseline ?? null },
              },
              onCommit,
            );
        } else
          await this.settings(
            group.id,
            {
              expectedGeneration: action.generation,
              baseline: {
                profiles: { [action.role]: action.baseline },
                workerSlotProfiles: action.workerSlotProfiles,
                workerTaskProfiles: action.workerTaskProfiles,
              },
              profiles: {
                [action.role]: profile,
              },
              forceDaddy: action.role === 'daddy' && modelAction[3] === ':force',
              applyWorkers: action.role === 'worker',
            },
            onCommit,
          );
        if (action.taskId) await this.showTask(group.id, action.taskId, destination);
        else await this.models(group.id, destination);
      }
      return true;
    }
    if (data.startsWith('dad-workspace:')) {
      const row = this.store.db
        .prepare('SELECT data,consumed FROM bot_actions WHERE id=?')
        .get(data);
      if (!row || row.consumed)
        throw new Error(this.t('This selection expired. Open Workspaces again.'));
      const action = JSON.parse(row.data as string) as {
        name: string;
        path: string;
        chatId: number;
        threadId?: number;
        expiresAt: string;
      };
      if (
        action.chatId !== destination.chatId ||
        action.threadId !== destination.threadId ||
        action.expiresAt <= now()
      )
        throw new Error(this.t('This selection expired. Open Workspaces again.'));
      const workspace = await this.daddy.workspaces.register({
        name: action.name,
        path: action.path,
      });
      this.store.db.prepare('UPDATE bot_actions SET consumed=1 WHERE id=?').run(data);
      await this.showWorkspacePicker(destination, [workspace]);
      return true;
    }
    if (!data.startsWith('dad:')) return false;
    if (data === 'dad:modules') {
      await this.modules(destination);
      return true;
    }
    if (data === 'dad:add-workspace') {
      this.store.setSetting(this.registrationKey(destination), null);
      await this.api.send(destination, {
        ...new TelegramText()
          .add('📦 ' + this.t('Add repository'), 'bold')
          .add('\n\n' + this.t('Choose the repository service.')),
        buttons: [
          ...this.daddy.workspaces
            .modules()
            .map((module) => [
              { text: module.name, callback_data: `dad:workspace-module:${module.id}` },
            ]),
          [{ text: this.t('Cancel'), callback_data: 'dad:workspaces' }],
        ],
      });
      return true;
    }
    if (data.startsWith('dad:workspace-module:')) {
      const module = this.daddy.workspaces
        .modules()
        .find((module) => module.id === data.slice('dad:workspace-module:'.length));
      if (!module) throw new Error(this.t('Choose an enabled repository service.'));
      this.store.setSetting(this.registrationKey(destination), {
        provider: module.id,
        expiresAt: new Date(Date.now() + 10 * 60000).toISOString(),
      });
      await this.api.send(destination, {
        ...new TelegramText()
          .add('📦 ' + module.name, 'bold')
          .add(
            '\n\n' +
              this.t(
                module.vcs === 'arcadia'
                  ? 'Send the path of an existing Arcadia mount, for example ~/arcadia.'
                  : 'Send an HTTPS or SSH repository URL, or an existing server folder.',
              ),
          ),
        buttons: [[{ text: this.t('Cancel'), callback_data: 'dad:workspaces' }]],
      });
      return true;
    }
    this.store.setSetting(this.registrationKey(destination), null);
    if (data === 'dad:group') {
      if (destination.chatId !== this.pair()?.chatId) throw new Error('Use the private bot chat');
      await this.setup();
      return true;
    }
    if (data === 'dad:home' || data === 'dad:sessions') {
      await this.home(destination);
      return true;
    }
    if (data === 'dad:settings') {
      if (destination.chatId === this.pair()?.chatId)
        await this.api.send(destination, botSettings(this.locale()));
      else
        await this.api.send(destination, {
          ...new TelegramText().add(this.t('Bot settings are in the private chat.')),
          buttons: [[{ text: this.t('Open private chat'), url: `https://t.me/${this.username}` }]],
        });
      return true;
    }
    const status = data.match(/^dad:(status|settings):([a-f0-9-]{36})$/);
    if (status) {
      const [, action, id] = status;
      if (action === 'status') await this.showStatus(id, destination);
      else {
        this.authorize(destination, id);
        const board = this.daddy.board(id);
        await this.api.send(
          destination,
          this.scopedCard(destination, sessionSettings(this.locale(), board), board.group),
        );
      }
      return true;
    }
    if (data === 'dad:discover') {
      await this.discover(destination);
      return true;
    }
    if (data === 'dad:new' || data === 'dad:workspaces') {
      if (data === 'dad:new') {
        const callback = this.update.getStore()?.selectionCallback;
        await this.beginSessionCreation(
          destination,
          callback
            ? 'telegram.newSessionInput:' + callback
            : 'telegram.newSessionInput:' + randomUUID(),
        );
      } else await this.showWorkspacePicker(destination);
      return true;
    }
    const force = /^dad:force:([A-Za-z0-9_-]{16})$/.exec(data);
    if (force) {
      const key = force[1];
      const action = this.readAction<{
        kind: string;
        groupId: string;
        number: number;
        profile: AgentProfile;
        confirmedProfile?: AgentProfile;
        baseline?: AgentProfile;
        inheritedEffort?: boolean;
        explicitEffort?: boolean;
        explicitEngine?: boolean;
        taskId: string;
        groupGeneration: number;
        expected: ExpectedTask;
      }>(key, destination);
      if (action.kind !== 'force-worker' || !action.baseline || !action.confirmedProfile)
        throw new Error(this.t('This action expired. Open a fresh card.'));
      await this.daddy.configureWorker(action.groupId, action.number, action.profile, {
        force: true,
        expectedTaskId: action.taskId,
        expectedGeneration: action.groupGeneration,
        baseline: action.baseline,
        confirmedProfile: action.confirmedProfile,
        inheritedEffort: action.inheritedEffort,
        explicitEffort: action.explicitEffort ?? action.inheritedEffort === false,
        explicitEngine: action.explicitEngine ?? true,
        explicitModel: true,
        onCommit: () => {
          this.finishAction(key);
          this.receipt();
        },
        check: () => {
          this.authorize(destination, action.groupId);
          this.readAction(key, destination);
          assertTaskVersion(this.daddy.task(action.groupId, action.taskId), action.expected);
        },
      });
      await this.showTasks(action.groupId, destination, 'workers');
      return true;
    }
    const deleteConfirmation = /^dad:dc:([A-Za-z0-9_-]{16})$/.exec(data);
    if (deleteConfirmation) {
      const key = deleteConfirmation[1];
      const action = this.readAction<{
        kind: string;
        groupId: string;
        generation: number;
        source: Destination;
      }>(key, destination);
      if (action.kind !== 'delete-confirm') throw new Error('Invalid deletion confirmation');
      this.authorize(destination, action.groupId);
      await this.daddy.remove(
        action.groupId,
        action.generation,
        () => {
          const current = this.readAction<typeof action>(key, destination);
          this.authorize(current.source, current.groupId);
        },
        () => {
          this.finishAction(key);
          this.receipt();
        },
      );
      await this.api.send(destination, this.t('Session deletion requested.'));
      return true;
    }
    const deleting = data.match(/^dad:delete:([a-f0-9-]{36})$/);
    if (deleting) {
      const group = this.authorize(destination, deleting[1]);
      if (destination.chatId !== this.pair()?.chatId) {
        const key = this.actionKey(
          { chatId: this.pair()!.chatId },
          {
            kind: 'delete-handoff',
            source: destination,
            groupId: group.id,
            generation: group.generation,
          },
        );
        await this.privateLink(destination, 'delete_' + key);
        return true;
      }
      if (!this.daddy.board(group.id).canDelete)
        throw new Error(this.t('This repository module does not support managed session deletion'));
      {
        await this.api.send(destination, {
          ...new TelegramText()
            .add(this.t('Delete session') + ': ' + group.title, 'bold')
            .add(
              '\n\n' +
                this.t(
                  'I will stop its agents, save the results in a local archive and remove the session copies. Your source repository stays in place.',
                ),
            ),
          buttons: [
            [
              {
                text: this.t('Delete session'),
                callback_data:
                  'dad:dc:' +
                  this.actionKey(destination, {
                    kind: 'delete-confirm',
                    source: deleteSource ?? destination,
                    groupId: group.id,
                    generation: group.generation,
                  }),
              },
            ],
            [{ text: this.t('Cancel'), callback_data: `dad:open:${group.id}` }],
          ],
        });
      }
      return true;
    }
    const taskArchitect = data.match(/^dad:arch-task:([a-f0-9-]{36})(?::(\d{1,8}))?$/);
    if (taskArchitect) {
      const task = this.store.getTask(taskArchitect[1]);
      if (!task.groupId) throw new Error('Task has no session');
      await this.models(
        task.groupId,
        destination,
        'architect',
        task.id,
        Number(taskArchitect[2] ?? 0),
      );
      return true;
    }
    const resetArchitect = data.match(/^dad:arch-reset:(t|g):([a-f0-9-]{36})$/);
    if (resetArchitect) {
      const task = resetArchitect[1] === 't' ? this.store.getTask(resetArchitect[2]) : undefined;
      const group = this.authorize(destination, task?.groupId ?? resetArchitect[2]);
      if (task) {
        await this.daddy.taskArchitect(
          group.id,
          task.id,
          null,
          undefined,
          {
            task: {
              groupId: group.id,
              generation: task.generation,
              head: task.revision?.head ?? '',
              revision: task.revision,
            },
            groupGeneration: group.generation,
            architectProfile: task.architectProfile ?? null,
          },
          this.receipt,
        );
        await this.showTask(group.id, task.id, destination);
      } else {
        await this.settings(group.id, {
          architectProfile: null,
          expectedGeneration: group.generation,
          baseline: { architectProfile: group.architectProfile ?? null },
        });
        await this.models(group.id, destination);
      }
      return true;
    }
    const models = data.match(
      /^dad:models:([a-f0-9-]{36})(?::(worker|daddy|architect)(?::(\d{1,8}))?)?$/,
    );
    if (models) {
      await this.models(
        models[1],
        destination,
        models[2] as 'worker' | 'daddy' | 'architect' | undefined,
        undefined,
        Number(models[3] ?? 0),
      );
      return true;
    }
    const instructions = data.match(/^dad:instructions:([a-f0-9-]{36})$/);
    if (instructions) {
      this.authorize(destination, instructions[1]);
      await this.api.send(
        destination,
        new TelegramText().add(
          instructionLines(this.daddy.group(instructions[1]).instructions, this.locale()).join(
            '\n',
          ),
        ),
      );
      return true;
    }
    const match = data.match(
      /^dad:(new|open|add|pause|resume|pool):([a-f0-9-]{36})(?::([1-8]|[A-Za-z0-9_-]{16}))?$/,
    );
    if (!match) throw new Error('Unknown daddy action');
    const [, action, id, limit] = match;
    if (action === 'new') {
      await this.chooseWorkspace(destination, id, limit);
      return true;
    }
    if (
      action === 'open' &&
      destination.chatId !== this.pair()?.chatId &&
      this.groupAt(destination) !== id
    ) {
      const topic = await this.ensureTopic(this.daddy.group(id));
      if (topic)
        await this.api.send(destination, {
          ...new TelegramText().add(this.daddy.group(id).title, 'bold'),
          buttons: [[{ text: this.t('Open session topic'), url: this.link(topic) }]],
        });
      return true;
    }
    const group = this.authorize(destination, id);
    if (action === 'pool') {
      if (limit)
        await this.settings(id, {
          workerLimit: Number(limit),
          expectedGeneration: verified?.generation,
          baseline: { workerLimit: Number(verified?.settings) },
        });
      const board = this.daddy.board(id);
      await this.api.send(
        destination,
        this.scopedCard(destination, poolCard(this.locale(), board), board.group),
      );
      return true;
    }
    if (action === 'pause') await this.daddy.pause(id, verified?.generation, this.receipt);
    if (action === 'resume') await this.daddy.resume(id, verified?.generation, this.receipt);
    if (action === 'add') {
      if (destination.chatId === this.pair()?.chatId)
        this.store.transaction(() => this.selectCurrentSession(id));
      await this.api.send(
        destination,
        this.t(
          'More work for daddy? Send the ticket or tell me what needs doing. I’ll add it to this crew’s list.',
        ),
      );
      return true;
    }
    await this.show(group.id, destination, action === 'open' ? {} : undefined);
    return true;
  }
  private readonly update = new AsyncLocalStorage<{
    id: number;
    destination?: TelegramOperationResult;
    action?: string;
    pendingKey?: string;
    queueKey?: string;
    expectedGeneration?: number;
    expectedConcurrency?: number;
    instructionTarget?: InstructionTarget;
    expectedAgent?: { role: 'daddy' | 'worker'; profile: AgentProfile };
    checkRoute?: () => void;
    commandKey?: string;
    selectionCallback?: string;
    legacyCreationSelection?: boolean;
    callbackExpired?: boolean;
    inputMessageId?: number;
    inputCallbackId?: string;
  }>();

  private receipt = () => {
    const context = this.update.getStore();
    if (!context) return;
    context.checkRoute?.();
    const destination = context.destination;
    commitTelegramOperation(
      this.store,
      context.id,
      destination && { ...destination, groupId: this.groupAt(destination) },
    );
    if (context.commandKey) this.store.setSetting(context.commandKey + ':done', true);
    if (context.action) this.finishAction(context.action);
    if (context.pendingKey) this.store.setSetting(context.pendingKey, null);
  };

  private mutate<T>(change: () => T): T {
    return this.store.transaction(() => {
      const result = change();
      this.receipt();
      return result;
    });
  }

  private savedMutation<T>(name: string, change: () => T): T {
    const saved = this.store.effectResult<T>(this.effectKey(name));
    return saved ? saved.result : this.mutate(change);
  }

  private updateLocale(locale: 'en' | 'ru') {
    return this.savedMutation('locale', () => setLocale(this.store, locale)).locale;
  }

  private settings(
    groupId: string,
    input: Parameters<Daddy['settings']>[1],
    onCommit = this.receipt,
  ) {
    return this.daddy.settings(
      groupId,
      { expectedGeneration: this.update.getStore()?.expectedGeneration, ...input },
      onCommit,
    );
  }

  async handle(update: Update): Promise<boolean> {
    return this.update.run(
      {
        id: update.update_id,
        destination: operationDestination(update),
        inputMessageId: update.message?.message_id ?? update.callback_query?.message?.message_id,
        inputCallbackId: update.callback_query?.id,
      },
      () => this.handleMessage(update),
    );
  }

  private async handleMessage(update: Update): Promise<boolean> {
    const pair = this.pair(),
      message = update.message,
      callback = update.callback_query;
    const chat = message?.chat ?? callback?.message?.chat,
      from = message?.from ?? callback?.from;
    if (!pair || !chat || from?.id !== pair.userId || from.is_bot) return false;
    const destination = {
      chatId: chat.id,
      threadId: message?.message_thread_id ?? callback?.message?.message_thread_id,
    };
    const privateChat = chat.type === 'private' && chat.id === pair.chatId;
    if (!privateChat && (chat.type !== 'supergroup' || this.room()?.chatId !== chat.id))
      return false;
    if (!privateChat && message?.text?.trim() === '/status' && !this.groupAt(destination)) {
      // Session creation may already be binding the topic.
      await Promise.resolve();
      await this.pending;
    }
    const originGroup = privateChat ? undefined : this.groupAt(destination);
    if (!privateChat && !this.update.getStore()?.queueKey && this.api.applyUpdateEffect) {
      // A topic may be bound by /attach itself. Pin an existing source
      // session before either its mutation or its outbox write.
      const key = this.effectKey('topic-route');
      const saved = this.store.effectResult<string>(key);
      if (saved && saved.result !== originGroup) return true;
      if (originGroup) this.api.applyUpdateEffect(this.store, 'topic-route', () => originGroup);
    }
    const execute = () =>
      this.handlePairedUpdate(update, pair, destination, privateChat, originGroup);
    return originGroup && this.api.forSessionReply
      ? this.api.forSessionReply({ ...destination, groupId: originGroup }, execute)
      : execute();
  }
  private async handlePairedUpdate(
    update: Update,
    pair: Pair,
    destination: Destination,
    privateChat: boolean,
    originGroup?: string,
  ): Promise<boolean> {
    const { message, callback_query: callback } = update;
    const chatId = destination.chatId;
    const chat = message?.chat ?? callback!.message!.chat;
    const from = message?.from ?? callback?.from;
    const replyTo = telegramReply(message);
    let replyGroup =
      privateChat && replyTo?.messageId && !message?.text?.trimStart().startsWith('/')
        ? this.api.delivery?.replySession(chatId, replyTo.messageId, pair.userId)
        : undefined;
    const rawText = message?.text?.trim();
    const command = rawText?.replace(/^\/(\w+)@\w+(?=\s|$)/, '/$1');
    const orderedResponse =
      /^\/(?:task|worker|queue|workers|help)(?:\s|$)/.test(command ?? '') ||
      /^\/(?:status|sessions|modules|limits|models|presets|language|notifications|workspaces|pool)$/.test(
        command ?? '',
      );
    const respond = (action: () => Promise<unknown>) =>
      this.orderedReply(async () => {
        if (this.pair()?.userId !== pair.userId || this.pair()?.chatId !== pair.chatId) return;
        if (
          !privateChat &&
          (this.room()?.chatId !== chatId ||
            (originGroup !== undefined && this.groupAt(destination) !== originGroup))
        )
          return;
        await action();
      });
    try {
      if (callback || (rawText?.startsWith('/') && !orderedResponse)) {
        // Let the store publish already saved replies before generating a menu.
        await Promise.resolve();
        await this.pending;
        if (
          this.pair()?.userId !== pair.userId ||
          this.pair()?.chatId !== pair.chatId ||
          (!privateChat && this.room()?.chatId !== chatId)
        )
          return false;
      }
      const parent = message?.reply_to_message;
      if (parent?.chat.id === chat.id && !message?.text?.trimStart().startsWith('/')) {
        const question = this.validateQuestionReply(destination, parent.message_id, pair.userId);
        if (question && privateChat) replyGroup = question.groupId;
        if (question && 'taskId' in question && replyTo) replyTo.taskId = question.taskId;
      }
      const external = message?.external_reply;
      if (external?.chat && external.message_id && !message?.text?.trimStart().startsWith('/')) {
        const receipt = this.api.delivery?.replyReceipt(
          external.chat.id,
          external.message_id,
          pair.userId,
        );
        if (this.questionForReceipt(receipt, pair.userId))
          throw new Error(this.t('This question has expired or belongs to a different topic.'));
      }
      if (callback) {
        if (
          !callback.data?.startsWith('dad:') &&
          !callback.data?.startsWith('dad-workspace:') &&
          !callback.data?.startsWith('dad-model:') &&
          !callback.data?.startsWith('notifications:') &&
          !callback.data?.startsWith('language:')
        )
          return false;
        const selectionScope = [
          this.botIdentity,
          pair.userId,
          destination.chatId,
          destination.threadId,
          callback.message?.message_id,
        ];
        const selectionCallback =
          'telegram.selectionCallback:' + JSON.stringify([...selectionScope, callback.id]);
        const selected =
          privateChat &&
          this.store.setting<true | { groupId: string; board: boolean }>(selectionCallback);
        const repoUse = /^dad:repo:([A-Za-z0-9_-]+):use$/.exec(callback.data!);
        const choice = /^dad:choose:([A-Za-z0-9_-]{16})$/.exec(callback.data!);
        const savedTask =
          choice && this.store.setting<TaskChoiceResult>(this.choiceResultKey(choice[1]));
        const completedTaskChoice =
          savedTask &&
          savedTask.ownerId === pair.userId &&
          savedTask.destination.chatId === destination.chatId &&
          savedTask.destination.threadId === destination.threadId;
        const creationStep = /^dad:new(?::|$)/.test(callback.data ?? '');
        const savedCreationStep =
          creationStep &&
          this.store.setting(
            (callback.data === 'dad:new'
              ? 'telegram.newSessionInput:'
              : 'telegram.creationWorkspace:') + selectionCallback,
          );
        if (repoUse && privateChat) {
          const prefix =
            'telegram.selectionCallback:' + JSON.stringify(selectionScope).slice(0, -1) + ',';
          // The old receipt was written by selection of this card before the first turn.
          this.update.getStore()!.legacyCreationSelection =
            selected === true ||
            !!this.store.db
              .prepare(
                `SELECT 1 FROM settings
              WHERE substr(key,1,?)=? AND value='true'
                AND rowid > (SELECT rowid FROM settings WHERE key=?)
              LIMIT 1`,
              )
              .get(prefix.length, prefix, 'telegram.repo:' + repoUse[1]);
        }
        if (selected && !repoUse) {
          await this.api.replaceCard(callback, async () => {
            try {
              await this.api.call('answerCallbackQuery', { callback_query_id: callback.id });
            } catch (error) {
              if ((error as { telegramStatus?: number }).telegramStatus !== 400) throw error;
              // A saved selection can still be shown after Telegram expires the callback.
            }
            if (this.api.delivery?.resumeMenu(destination, selectionCallback)) return;
            if (
              selected !== true &&
              selected.board &&
              this.store.setting<string>('telegram.currentDaddy') === selected.groupId
            )
              await this.show(selected.groupId, destination, undefined, selectionCallback);
            else
              await this.api.send(
                destination,
                this.t('This action has already completed'),
                undefined,
                { key: selectionCallback },
              );
          });
          return true;
        }
        // Task choices and session creation store their own durable receipts.
        if (
          (privateChat && !/^dad:(choose|repo):/.test(callback.data ?? '')) ||
          /^dad:new(?::|$)/.test(callback.data ?? '')
        )
          this.update.getStore()!.selectionCallback = selectionCallback;
        await this.api.replaceCard(callback, async () => {
          try {
            if (this.api.answerCallback && !repoUse && !completedTaskChoice && !savedCreationStep)
              await this.api.answerCallback(callback.id);
            else await this.api.call('answerCallbackQuery', { callback_query_id: callback.id });
          } catch (error) {
            if (
              (error as { telegramStatus?: number }).telegramStatus !== 400 ||
              !(repoUse || completedTaskChoice || savedCreationStep)
            )
              throw error;
            this.update.getStore()!.callbackExpired = true;
          }
          const operation = /^dad:private:([A-Za-z0-9_-]{16})$/.exec(callback.data!);
          if (operation && privateChat)
            await this.handleMessage({
              update_id: update.update_id,
              message: { chat, from, text: '/start confirm_' + operation[1] },
            });
          else if (choice) {
            const saved = this.store.setting<TaskChoiceResult>(this.choiceResultKey(choice[1]));
            if (saved) {
              if (
                saved.ownerId !== pair.userId ||
                saved.destination.chatId !== destination.chatId ||
                saved.destination.threadId !== destination.threadId
              )
                throw new Error(this.t('This action expired. Open a fresh card.'));
              const task = this.daddy.task(saved.groupId, saved.taskId);
              await this.showQueuedResult(destination, task);
              return;
            }
            const action = this.readAction<TaskChoice>(choice[1], destination, true);
            if (action.kind !== 'choose-session')
              throw new Error(this.t('This action expired. Open a fresh card.'));
            await this.runSelected(action.update, action.groupId, destination, {
              ...action,
              key: choice[1],
            });
            this.finishAction(choice[1]);
          } else await this.callback(callback.data!, destination);
        });
        return true;
      }
      if (privateChat && message?.chat_shared) {
        await this.bind(message.chat_shared, update.update_id);
        return true;
      }
      if (message?.document) {
        if (!privateChat)
          await this.offerPrivateOperation(
            destination,
            message.caption ?? '',
            false,
            message.document,
          );
        else await this.instructionFile(message, destination);
        return true;
      }
      if (message?.voice) {
        if (!this.voice)
          throw new Error(this.t('Voice recognition is unavailable on this server.'));
        const pending = this.store.setting<{ expiresAt: string }>(this.creationKey(destination));
        const route = this.voiceRoute(destination, replyGroup);
        if (!route || (pending && pending.expiresAt > now()))
          throw new Error(
            this.t('Start a daddy session in a workspace, then send the voice message.'),
          );
        if (message.voice.duration > 300 || (message.voice.file_size ?? 0) > 10 * 1024 * 1024)
          throw new Error(this.t('Voice messages can be at most 5 minutes and 10 MB.'));
        if (['paused', 'archived'].includes(this.daddy.group(route.groupId).daddyState ?? ''))
          throw new Error(this.t('Resume daddy before sending another message'));
        const created = this.store.transaction(() => {
          const created = this.voice!.enqueue(
            `telegram:${chatId}:${message.message_id ?? update.update_id}`,
            route,
            {
              fileId: message.voice!.file_id,
              duration: message.voice!.duration,
              replyTo,
              messageId: message.message_id,
            },
          );
          if (created) this.store.setSetting(this.repoKey(destination, route.groupId), null);
          return created;
        });
        if (!created) return true;
        await this.api
          .send(
            destination,
            this.t('Voice message queued. Recognition language: {language}.', {
              language: route.locale === 'ru' ? 'русский' : 'English',
            }),
          )
          .catch((error) => this.store.setSetting('telegram.error', redact(String(error))));
        return true;
      }
      const text = message?.text?.trim();
      if (!text) return false;
      const help = /^\/help(?:\s+([\s\S]*))?$/i.exec(text);
      if (help) {
        await respond(() =>
          this.api.send(
            destination,
            commandHelp(this.locale(), privateChat ? 'private' : 'group', help[1]),
          ),
        );
        return true;
      }
      const reviewLimit = /^\/review_limit\s+([A-Za-z0-9_-]{16})\s+(off|[1-9]\d*)$/i.exec(text);
      if (reviewLimit) {
        const limit = reviewLimit[2]?.toLowerCase() === 'off' ? null : Number(reviewLimit[2]);
        if (limit !== null && !Number.isSafeInteger(limit))
          throw new Error(this.t('Send the command with a positive number or off.'));
        await this.reviewLimit(destination, reviewLimit[1]!, limit);
        return true;
      }
      const waiver = /^\/waive ([A-Za-z0-9_-]{16}) ([\s\S]+)$/.exec(text);
      const handoff = /^\/start waive_([A-Za-z0-9_-]{16})$/.exec(text);
      if (privateChat && (waiver || handoff)) {
        const reason = waiver?.[2].trim();
        if (reason && reason.length > checkWaiverReasonLimit)
          throw new Error(
            this.t('The CI waiver reason must be at most {limit} characters.', {
              limit: checkWaiverReasonLimit,
            }),
          );
        await this.confirmTask((waiver ?? handoff)![1], destination, reason);
        return true;
      }
      const deleteHandoff = /^\/start delete_([A-Za-z0-9_-]{16})$/.exec(text);
      if (privateChat && deleteHandoff) {
        const key = deleteHandoff[1];
        const action = this.readAction<{
          kind: string;
          groupId: string;
          generation: number;
          source: Destination;
        }>(key, destination);
        if (
          action.kind !== 'delete-handoff' ||
          this.daddy.group(action.groupId).generation !== action.generation
        )
          throw new Error(this.t('This action expired. Open a fresh card.'));
        this.authorize(action.source, action.groupId);
        await this.callback('dad:delete:' + action.groupId, destination, undefined, action.source);
        this.finishAction(key);
        return true;
      }
      const sensitive =
        /^\/(export|agents|concurrency|preset_remove|preset_export|workspace_defaults|skill_source)(?:\s|$)/.exec(
          text,
        );
      const reset = /^\/start reset_([A-Za-z0-9_-]{16})$/.exec(text);
      if (privateChat && reset) {
        const action = this.readAction<{
          kind: string;
          engine?: string;
          source: Destination;
          groupId?: string;
        }>(reset[1], destination);
        if (
          action.kind !== 'reset-engine' ||
          this.room()?.chatId !== action.source.chatId ||
          this.groupAt(action.source) !== action.groupId
        )
          throw new Error(this.t('This action expired. Open a fresh card.'));
        await this.limits(
          destination,
          'dad:limits:prepare' + (action.engine ? ':' + action.engine : ''),
        );
        this.finishAction(reset[1]);
        return true;
      }
      const privateOperation = /^\/start (operation|confirm)_([A-Za-z0-9_-]{16})$/.exec(text);
      if (privateChat && privateOperation) {
        const [, step, key] = privateOperation;
        const action = this.readAction<{
          kind: string;
          source: Destination;
          text: string;
          groupId?: string;
          readOnly: boolean;
          document?: NonNullable<Update['message']>['document'];
          confirmation?: boolean;
          expectedConcurrency?: number;
          instructionTarget?: InstructionTarget;
          expectedAgent?: { role: 'daddy' | 'worker'; profile: AgentProfile };
        }>(key, destination);
        if (action.kind !== 'private-operation')
          throw new Error(this.t('This action expired. Open a fresh card.'));
        const checkRoute = () => {
          this.readAction(key, destination);
          if (
            this.room()?.chatId !== action.source.chatId ||
            this.groupAt(action.source) !== action.groupId
          )
            throw new Error(this.t('This action expired. Open a fresh card.'));
        };
        checkRoute();
        if (step === 'operation' && !action.readOnly) {
          const expectedConcurrency = /^\/concurrency [1-8]$/.test(action.text)
            ? this.daddy.maxConcurrentAgents()
            : undefined;
          const id =
            action.document &&
            /^\/(?:import|skill_file) ([a-f0-9-]{8,36})(?:\s|$)/.exec(action.text)?.[1];
          const group = id ? this.findSession(id) : undefined;
          const instructionTarget = group
            ? { id: group.id, generation: group.generation, instructions: group.instructions }
            : undefined;
          const role = /^\/agents (daddy|worker)\s/.exec(action.text)?.[1] as
            'daddy' | 'worker' | undefined;
          const expectedAgent = role
            ? { role, profile: this.daddy.engine.defaultAgents()[role] }
            : undefined;
          const confirmKey = this.actionKey(destination, {
            ...action,
            confirmation: true,
            expectedConcurrency,
            instructionTarget,
            expectedAgent,
          });
          this.finishAction(key);
          const card = new TelegramText().add(action.text, 'code');
          if (expectedAgent) card.add('\n' + profileText(expectedAgent.profile));
          if (group) card.add('\n' + group.title);
          if (action.document?.file_name) card.add('\n' + action.document.file_name);
          if (expectedConcurrency !== undefined)
            card.add('\n' + this.t('Agent concurrency') + ' · ' + expectedConcurrency);
          await this.api.send(destination, {
            ...card,
            buttons: [[{ text: this.t('Confirm'), callback_data: 'dad:private:' + confirmKey }]],
          });
          return true;
        }
        if (!action.readOnly && !action.confirmation)
          throw new Error(this.t('This action expired. Open a fresh card.'));
        await this.update.run(
          {
            ...this.update.getStore(),
            id: update.update_id,
            action: key,
            expectedConcurrency: action.expectedConcurrency,
            instructionTarget: action.instructionTarget,
            expectedAgent: action.expectedAgent,
            checkRoute,
          },
          () =>
            this.handleMessage({
              ...update,
              message: {
                ...message!,
                text: action.document ? undefined : action.text,
                caption: action.document ? action.text : undefined,
                document: action.document,
              },
            }),
        );
        this.finishAction(key);
        return true;
      }
      if (!privateChat && sensitive) {
        await this.offerPrivateOperation(
          destination,
          text,
          /^(export|preset_export)$/.test(sensitive[1]) || text === '/' + sensitive[1],
        );
        return true;
      }
      const workspaceSnapshots = 'telegram.workspaceDefaults:' + pair.userId;
      if (privateChat && ['/workspace_defaults', '/start workspace_defaults'].includes(text)) {
        const workspaces = this.daddy.workspaces.list();
        this.store.setSetting(workspaceSnapshots, workspaces);
        await this.api.send(
          destination,
          [
            '/workspace_defaults ID UPDATED_AT {"base":"main"}',
            ...workspaces.map(
              (workspace) => `${workspace.name} · ${workspace.id} · ${workspace.updatedAt}`,
            ),
          ].join('\n'),
        );
        return true;
      }
      const defaultsEdit = /^\/workspace_defaults ([a-f0-9-]{36}) (\S+) ([\s\S]+)$/.exec(text);
      if (privateChat && defaultsEdit) {
        const current = this.daddy.workspaces.get(defaultsEdit[1]);
        const snapshot =
          this.store
            .setting<Workspace[]>(workspaceSnapshots)
            ?.find((item) => item.id === current.id && item.updatedAt === defaultsEdit[2]) ??
          (current.updatedAt === defaultsEdit[2] ? current : undefined);
        if (!snapshot) throw new Error('This workspace changed. Reload it before saving.');
        const baseline = this.daddy.workspaces.defaults(snapshot);
        const input = workspaceSchema.partial().parse(JSON.parse(defaultsEdit[3]));
        const saved = await this.daddy.workspaces.register(
          { ...baseline, ...input },
          current.id,
          baseline,
          this.receipt,
        );
        await this.api.send(destination, this.t('Settings saved.') + ' · ' + saved.updatedAt);
        return true;
      }
      if (privateChat && text === '/start instructions') {
        await this.api.send(
          destination,
          this.t('Use /help export and /help presets in the private bot chat.'),
        );
        return true;
      }
      if (privateChat && (text === '/agents' || text === '/start agents')) {
        const defaults = this.daddy.engine.defaultAgents();
        await this.api.send(
          destination,
          [
            'daddy · ' + profileText(defaults.daddy),
            this.t('Worker') + ' · ' + profileText(defaults.worker),
            this.t('Agent concurrency') + ' · ' + this.daddy.maxConcurrentAgents(),
            '/agents daddy|worker ENGINE [MODEL [EFFORT]]',
            '/concurrency 1..8',
          ].join('\n'),
        );
        return true;
      }
      const agent = /^\/agents (daddy|worker) (\S+)(?: (\S+)(?: (\S+))?)?$/.exec(text);
      if (privateChat && agent) {
        const role = agent[1] as 'daddy' | 'worker';
        const profile = profileSchema.parse({
          engine: agent[2],
          model: agent[3],
          effort: agent[4],
        });
        const shown = this.update.getStore()?.expectedAgent;
        const baseline =
          shown?.role === role ? shown.profile : this.daddy.engine.defaultAgents()[role];
        await this.daddy.catalogue.validate(profile);
        const current = this.daddy.engine.defaultAgents();
        if (!sameAgentProfile(baseline, current[role]))
          throw new AppError(
            'settings_conflict',
            'Agent settings changed. Open a fresh confirmation.',
            409,
          );
        this.mutate(() => this.daddy.engine.setDefaultAgents({ ...current, [role]: profile }));
        await this.api.send(destination, this.t('Settings saved.'));
        return true;
      }
      const concurrency = /^\/concurrency ([1-8])$/.exec(text);
      if (privateChat && concurrency) {
        this.mutate(() => {
          const expected = this.update.getStore()?.expectedConcurrency;
          const next = Number(concurrency[1]);
          const current = this.daddy.maxConcurrentAgents();
          if (expected !== undefined && expected !== current && next !== current)
            throw new AppError(
              'settings_conflict',
              'Settings changed. Reload before editing agent concurrency',
              409,
            );
          this.store.setSetting('worker.maxAgents', next);
        });
        await this.api.send(destination, this.t('Settings saved.'));
        return true;
      }
      const session = /^\/session(?: ([a-f0-9-]{8,36}))?$/.exec(text);
      if (session) {
        if (!session[1]) await this.home(destination);
        else await this.selectSession(update, session[1], destination, privateChat);
        return true;
      }
      const exported = /^\/export ([a-f0-9-]{8,36})$/.exec(text);
      if (privateChat && exported) {
        const group = this.authorize(destination, this.findSession(exported[1]).id);
        await this.api.sendInstructions(
          destination.chatId,
          group.instructions ?? { daddy: {}, worker: {} },
        );
        return true;
      }
      const presetAdmin = /^\/preset_(export|remove) ([a-f0-9-]{8,36})(?: (\d+))?$/.exec(text);
      if (privateChat && presetAdmin) {
        const library = new InstructionPresets(this.store);
        const preset = findPreset(library.list(), presetAdmin[2]);
        if (presetAdmin[1] === 'export')
          await this.api.sendInstructions(destination.chatId, library.get(preset.id).instructions);
        else {
          if (!presetAdmin[3]) throw new Error('Provide the preset revision shown in /presets.');
          library.remove(preset.id, Number(presetAdmin[3]), this.receipt);
          await this.api.send(destination, this.t('Preset deleted.'));
        }
        return true;
      }
      const registrationKey = this.registrationKey(destination);
      const registration = this.store.setting<{
        provider: string;
        path?: string;
        expiresAt: string;
      }>(registrationKey);
      if (registration) {
        if (registration.expiresAt <= now() || /^\/[a-z]+(?:\s|$)/i.test(text)) {
          this.store.setSetting(registrationKey, null);
          if (text === '/cancel') {
            await this.showWorkspacePicker(destination);
            return true;
          }
        } else if (!registration.path) {
          const path = isGitAddress(text) ? parseGitSource(text).url : text;
          if (path.length > 4000 || (!isGitAddress(path) && !/^(\/|~\/)/.test(path)))
            throw new Error(this.t('Send a repository URL or an absolute server path.'));
          this.store.setSetting(registrationKey, { ...registration, path });
          await this.api.send(destination, {
            ...new TelegramText()
              .add('📦 ' + this.t('Workspace name'), 'bold')
              .add('\n\n' + this.t('Send a short name, for example Work or My app.')),
            buttons: [[{ text: this.t('Cancel'), callback_data: 'dad:workspaces' }]],
          });
          return true;
        } else {
          const workspace = await this.daddy.workspaces.register({
            name: text,
            path: registration.path,
            provider: registration.provider,
          });
          this.store.setSetting(registrationKey, null);
          await this.showWorkspacePicker(destination, [workspace]);
          return true;
        }
      }

      if (text === '/modules') {
        await respond(() => this.modules(destination));
        return true;
      }
      if (text === '/language') {
        await respond(() => this.callback('language:show', destination));
        return true;
      }
      const language = text.match(/^\/language\s+(en|ru)$/);
      if (language) {
        const locale = this.updateLocale(language[1] as 'en' | 'ru');
        await this.api.send(destination, translator(locale)('Language updated.'));
        return true;
      }
      const notifications = notificationCommand.exec(text);
      if (notifications) {
        if (notifications[1])
          return this.callback('notifications:' + notifications[1], destination);
        await respond(() => this.callback('notifications:show', destination));
        return true;
      }
      const privateCommand = /^\/(cleanup|updates|group|web)(?:\s|$)/.exec(text);
      if (privateCommand && !privateChat) {
        await this.privateLink(destination, privateCommand[1]);
        return true;
      }
      if (text === '/limits' || (privateChat && text === '/start limits')) {
        await respond(() => this.limits(destination));
        return true;
      }
      if (privateChat && ['/group', '/start group'].includes(text)) {
        await this.setup();
        return true;
      }
      if (['/sessions', '/start', '/start daddy'].includes(text)) {
        await respond(() => this.home(destination));
        return true;
      }
      if (/^\/new(?:\s|$)/.test(text) || text === '/workspaces') {
        if (text.startsWith('/new')) {
          await this.beginSessionCreation(
            destination,
            'telegram.newSessionInput:' + this.taskQueueKey(update),
            text.slice(4).trim() || undefined,
          );
          return true;
        }
        await respond(() => this.callback('dad:workspaces', destination));
        return true;
      }
      const attach = text.match(/^\/attach\s+([a-f0-9-]{8,36})$/);
      if (attach && !privateChat && destination.threadId) {
        const groups = this.daddy.sessions().filter((group) => group.id.startsWith(attach[1]));
        if (groups.length !== 1) throw new Error('Choose a unique daddy session ID');
        const existing = this.topic(this.room()!, groups[0].id);
        if (existing && existing.threadId !== destination.threadId)
          throw new Error('This session already has another topic');
        if (this.groupAt(destination) && this.groupAt(destination) !== groups[0].id)
          throw new Error('This topic belongs to another session');
        const topic = {
          ...destination,
          threadId: destination.threadId,
          groupId: groups[0].id,
          ownerId: pair.userId,
        };
        this.saveTopic(topic);
        this.store.db
          .prepare("UPDATE operations SET status='done',result=? WHERE id=? AND status='pending'")
          .run(JSON.stringify(topic), `telegram:topic:${this.key(this.room()!, groups[0].id)}`);
        this.clearDeferred(groups[0].id);
        await this.progress.update(this.store.getGroup(groups[0].id));
        this.replayGroup(groups[0]);
        await this.pending;
        return true;
      }
      const groupId = privateChat
        ? (replyGroup ?? this.store.setting<string>('telegram.currentDaddy'))
        : this.groupAt(destination);
      const task = taskCommands.exec(message?.text?.trimStart() ?? text);
      const queueKey =
        task?.[1] === 'task'
          ? (this.update.getStore()?.queueKey ?? this.taskQueueKey(update))
          : undefined;
      if (queueKey) {
        const completed = this.update.getStore()?.queueKey
          ? this.daddy.queuedTask(queueKey)
          : this.taskResult(update);
        if (completed) {
          await this.showQueuedResult(destination, completed);
          return true;
        }
      }
      const needsSession =
        /^\/(task|queue|workers|worker|rename|pool|repo|instructions|skill|preset|preset_parts|status|pause|resume)(?:\s|$)/.test(
          text,
        );
      if (needsSession && !this.update.getStore()?.queueKey) {
        const pending = this.pendingSessionRequest(update, destination);
        if (pending && (pending.selected || pending.invitation)) {
          if (pending.expiresAt <= Date.now()) await this.showSessionChoices(update, destination);
          else if (pending.selected)
            await this.runSelected(pending.update, pending.selected, destination);
          else await this.showSessionChoices(pending.update, destination, pending);
          return true;
        }
        const legacy = this.store.setting<PendingSessionCommand>(
          this.creationKey(destination) + ':command',
        );
        if (
          legacy &&
          legacy.bot === undefined &&
          legacy.update.message?.text === message?.text &&
          legacy.update.message &&
          this.taskQueueKey(legacy.update) === this.taskQueueKey(update)
        ) {
          await this.showSessionChoices(update, destination);
          return true;
        }
        if (this.hadSessionChoice(update, destination)) {
          await this.api.send(destination, this.t('This action expired. Open a fresh card.'));
          return true;
        }
      }
      if (
        needsSession &&
        !queueKey &&
        !this.update.getStore()?.queueKey &&
        !['/queue', '/workers', '/status'].includes(text)
      ) {
        const key = 'telegram.sessionCommand:' + this.taskQueueKey(update);
        const context = this.update.getStore()!;
        const route = this.store.setting<{ groupId: string; generation: number }>(key);
        if (this.store.setting(key + ':done')) {
          await this.api.send(destination, this.t('This action has already completed'));
          return true;
        }
        const generation = groupId && this.authorize(destination, groupId).generation;
        if (route && (route.groupId !== groupId || route.generation !== generation))
          throw new Error(this.t('This action expired. Open a fresh card.'));
        if (groupId && typeof generation === 'number') {
          if (!route) this.store.setSetting(key, { groupId, generation });
          context.commandKey = key;
          context.expectedGeneration = generation;
        }
      }
      const creation = this.store.setting<{ workspaceId?: string; expiresAt: string }>(
        this.creationKey(destination),
      );
      if (
        !groupId &&
        !(text.startsWith('/repo') && creation?.workspaceId && creation.expiresAt > now()) &&
        needsSession
      ) {
        await this.showSessionChoices(update, destination);
        return true;
      }
      if (task) {
        if (!groupId) throw new Error(this.t('Start a daddy session first.'));
        await this.taskCommand(
          task[1]!,
          task[1] === 'task' ? (task[2] ?? '') : (task[2]?.trim() ?? ''),
          groupId,
          destination,
          queueKey ?? `telegram:${task[1]}:${chat.id}:${message?.message_id ?? update.update_id}`,
          respond,
          replyTo,
          queueKey,
        );
        return true;
      }
      const rename = text.match(/^\/rename(?:\s+([\s\S]+))?$/);
      if (rename) {
        if (!groupId) throw new Error(this.t('Open the session you want to rename.'));
        this.authorize(destination, groupId);
        if (!rename[1]) {
          await this.api.send(
            destination,
            this.t(
              'Send /rename followed by the new session name. Its Telegram topic will be renamed too.',
            ),
          );
          return true;
        }
        const board = this.savedMutation('rename', () => this.daddy.rename(groupId, rename[1]));
        await this.api.send(
          destination,
          this.t('Session renamed: {title}', { title: board.group.title }),
        );
        return true;
      }
      const pool = text.match(/^\/pool(?:\s+([1-8]))?$/);
      const repo = text.match(/^\/repo(?:\s+(.+))?$/);
      if (repo) {
        const pending = this.store.setting<SessionCreation>(this.creationKey(destination));
        const creating = pending && pending.expiresAt > now() && pending.workspaceId;
        if (repo[1] === 'default' && groupId && !creating) {
          this.authorize(destination, groupId);
          this.mutate(() => this.store.setSetting(this.repoKey(destination, groupId), null));
          await this.api.send(destination, this.t('Using workspace defaults'));
          return true;
        }
        if (!creating && !groupId) throw new Error(this.t('Start a daddy session first.'));
        if (!creating) this.authorize(destination, groupId!);
        const supplied = repo[1]?.trim();
        const input =
          supplied && supplied !== 'default'
            ? supplied.startsWith('{')
              ? repositorySelectionSchema.parse(JSON.parse(supplied))
              : { path: supplied }
            : undefined;
        await this.repository({
          destination,
          ownerId: pair.userId,
          groupId: creating ? undefined : groupId,
          workspace: creating
            ? this.daddy.workspaces.get(creating)
            : this.daddy.board(groupId!).workspace!,
          input,
          creationExpiresAt: creating ? pending!.expiresAt : undefined,
          creationId: creating ? pending!.id : undefined,
          expiresAt: new Date(Date.now() + 10 * 60000).toISOString(),
        });
        return true;
      }
      if (text === '/models' && groupId) {
        await respond(() => this.models(groupId, destination));
        return true;
      }
      const skillSource = /^\/skill_source ([a-f0-9-]{8,36}) (daddy|worker) ([\s\S]+)$/.exec(text);
      if (skillSource && privateChat) {
        const group = this.authorize(destination, this.findSession(skillSource[1]).id);
        const source = instructionSourceSchema.parse(JSON.parse(skillSource[3]));
        const instructions = await instructionCommand(
          '/skill ' + skillSource[2] + ' source',
          group.instructions,
          () => new InstructionSources().import(source),
        );
        await this.settings(group.id, {
          instructions,
          expectedGeneration: group.generation,
          baseline: { instructions: group.instructions ?? null },
        });
        await this.api.send(destination, this.t('Instructions saved.'));
        return true;
      }
      if (/^\/(instructions|skill)(?:\s|$)/.test(text)) {
        if (!groupId) throw new Error(this.t('Start a daddy session first.'));
        this.authorize(destination, groupId);
        const saved = this.store.effectResult<ReturnType<Daddy['board']>>(
          this.effectKey('instructions'),
        );
        let current = saved?.result.group.instructions;
        if (!saved) {
          current = this.daddy.group(groupId).instructions;
          const instructions = await instructionCommand(text, current, (url) =>
            new InstructionSources().import({ kind: 'github', url }),
          );
          if (instructions)
            current = (
              await this.settings(groupId, {
                instructions,
                baseline: { instructions: current ?? null },
              })
            ).group.instructions;
        }
        await this.api.send(
          destination,
          new TelegramText().add(instructionLines(current, this.locale()).join('\n')),
        );
        return true;
      }
      if (text === '/presets') {
        await this.api.send(
          destination,
          new TelegramText().add('🧩 ' + this.t('Presets'), 'bold').add(
            '\n\n' +
              (privateChat
                ? new InstructionPresets(this.store)
                    .list()
                    .map((item) => `${item.name} · ${item.id} · ${item.revision}`)
                    .join('\n')
                : presetLines(new InstructionPresets(this.store).list(), this.locale()).join('\n')),
          ),
        );
        return true;
      }
      const components = /^\/preset_parts ([a-f0-9-]{8,36})(?: ([0-9,]+|all|off))?$/.exec(text);
      if (components) {
        if (!groupId) throw new Error(this.t('Start a daddy session first.'));
        const group = this.authorize(destination, groupId);
        const selected = findPreset(
          group.instructions?.presets?.map((item) => item.preset) ?? [],
          components[1],
        );
        const parts = presetParts(selected);
        if (!components[2]) {
          await this.api.send(
            destination,
            parts
              .map((part, index) => `${index + 1}. ${part.role} · ${part.name || part.kind}`)
              .join('\n'),
          );
          return true;
        }
        const indexes =
          components[2] === 'all' || components[2] === 'off'
            ? []
            : components[2].split(',').map(Number);
        if (indexes.some((index) => index < 1 || index > parts.length))
          throw new Error('Choose existing preset components');
        const instructions = group.instructions!;
        await this.settings(group.id, {
          baseline: { instructions },
          instructions: {
            ...instructions,
            presets: instructions.presets!.map((item) =>
              item.preset.id !== selected.id
                ? item
                : {
                    ...item,
                    enabled: components[2] !== 'off',
                    omit:
                      components[2] === 'off'
                        ? item.omit
                        : indexes.length
                          ? parts
                              .filter((_, index) => !indexes.includes(index + 1))
                              .map((part) => part.key)
                          : [],
                  },
            ),
          },
        });
        await this.api.send(destination, this.t('Settings saved.'));
        return true;
      }
      const presetName = text.match(/^\/preset\s+(.+)$/)?.[1];
      if (presetName) {
        if (!groupId) throw new Error(this.t('Start a daddy session first.'));
        this.authorize(destination, groupId);
        const library = new InstructionPresets(this.store),
          preset = library.get(findPreset(library.list(), presetName).id);
        const baseline = this.daddy.group(groupId).instructions;
        const board = await this.settings(groupId, {
          instructions: selectPreset(baseline, preset),
          baseline: { instructions: baseline ?? null },
        });
        await this.api.send(
          destination,
          new TelegramText()
            .add(this.t('Preset enabled for this session'), 'bold')
            .add('\n\n' + instructionLines(board.group.instructions, this.locale()).join('\n')),
        );
        return true;
      }
      if (pool && groupId) {
        this.authorize(destination, groupId);
        const saved = this.store.effectResult<ReturnType<Daddy['board']>>(this.effectKey('pool'));
        if (pool[1] && saved) {
          await this.api.send(
            destination,
            this.scopedCard(destination, poolCard(this.locale(), saved.result), saved.result.group),
          );
          return true;
        }
        if (pool[1]) await this.settings(groupId, { workerLimit: Number(pool[1]) });
        return await this.callback(`dad:pool:${groupId}`, destination);
      }
      if (text === '/status' && groupId) {
        await respond(() => this.showStatus(groupId, destination));
        return true;
      }
      if (text === '/pause' && groupId) {
        await this.daddy.pause(
          groupId,
          this.update.getStore()?.expectedGeneration,
          this.receipt,
          this.effectKey('pause'),
        );
        await this.show(groupId, destination);
        return true;
      }
      if (text === '/resume' && groupId) {
        await this.daddy.resume(
          groupId,
          this.update.getStore()?.expectedGeneration,
          this.receipt,
          this.effectKey('resume'),
        );
        await this.show(groupId, destination);
        return true;
      }
      if (/^\/(author|reviewer)\b/.test(text)) {
        await this.api.send(destination, this.t('Tell daddy. I’ll deal with the crew.'));
        return true;
      }
      if (text.startsWith('/')) return !privateChat;
      const pending = this.store.setting<SessionCreation>(this.creationKey(destination));
      const creationInput = 'telegram.newSessionInput:' + this.taskQueueKey(update);
      if (
        message?.message_id &&
        this.api.delivery?.legacyCreationInputSeen(
          destination,
          message.message_id,
          text,
          sessionCreationResultKey(this.botIdentity, this.pair()?.userId, destination, '').slice(
            0,
            -2,
          ),
          this.botIdentity,
        )
      )
        return true;
      if (
        this.store.setting(creationInput) ||
        (!groupId && privateChat) ||
        (pending && pending.expiresAt > now())
      ) {
        await this.beginSessionCreation(destination, creationInput, text);
        return true;
      }
      if (!groupId) {
        await this.api.send(
          destination,
          this.t('Open a session topic, or send /new here to create one.'),
        );
        return true;
      }
      this.authorize(destination, groupId);
      const route = this.voiceRoute(destination, replyGroup);
      if (route && this.voice?.pending(route)) {
        this.store.transaction(() => {
          if (
            this.voice!.enqueue(
              `telegram:${chatId}:${message?.message_id ?? update.update_id}`,
              route,
              { text, replyTo, messageId: message?.message_id },
            )
          )
            this.store.setSetting(this.repoKey(destination, groupId), null);
        });
        return true;
      }
      const receipt = `telegram:${chatId}:${message?.message_id ?? update.update_id}`;
      if (this.store.setting(`daddy.receipt:${receipt}`)) return true;
      const nextKey = this.repoKey(destination, groupId),
        next = this.store.setting<{ workspace: Workspace; expiresAt: string }>(nextKey);
      if (next && next.expiresAt <= now()) {
        this.store.setSetting(nextKey, null);
        throw new Error(this.t('This selection expired. Choose the repository again.'));
      }
      this.daddy.chat(groupId, text, receipt, next?.workspace, {
        channel: 'telegram',
        messageId: message?.message_id,
        replyTo,
        ...destination,
      });
      if (next) this.store.setSetting(nextKey, null);
      return true;
    } catch (error) {
      const context = this.update.getStore();
      if (context && this.store.setting(resultKey(context.id))) throw error;
      if (context?.pendingKey && error instanceof AppError && error.code === 'stale_session')
        throw error;
      if (error instanceof Error && 'code' in error && error.code === 'ERR_SQLITE_ERROR')
        throw error;
      const message =
        error instanceof AppError && error.code === 'ambiguous_write'
          ? this.t(
              'Telegram may have created the topic. Open that topic and send /attach followed by the daddy session ID; do not create a duplicate.',
            )
          : error instanceof AppError && error.taskConflict
            ? this.t('Task {id} is {state}. Open the existing task to continue.', {
                id: taskReference(error.taskConflict),
                state: this.t(taskStatus(error.taskConflict.state)),
              })
            : this.t(redact((error as Error).message));
      const report = () =>
        this.api.send(
          destination,
          new TelegramText()
            .add('⚠️ ' + this.t('Could not complete the action'), 'bold')
            .add('\n\n' + message),
        );
      if (orderedResponse) await respond(report);
      else await report();
      return true;
    }
  }
  private async announceChild(group: ReviewGroup, topic?: Topic) {
    const pair = this.pair();
    if (!pair || !group.parentGroupId) return;
    const id = `telegram:child-session:${group.id}`;
    if (
      ['sent', 'superseded'].includes(
        String(
          this.store.db.prepare('SELECT status FROM notifications WHERE id=?').get(id)?.status,
        ),
      )
    )
      return;
    const parent = this.room()
      ? await this.ensureTopic(this.daddy.group(group.parentGroupId))
      : undefined;
    const destination = parent ? { chatId: parent.chatId, threadId: parent.threadId } : pair.chatId;
    if (this.pair()?.userId !== pair.userId || (parent && this.room()?.chatId !== parent.chatId))
      return;
    this.store.db
      .prepare('INSERT OR IGNORE INTO notifications VALUES(?,?,?)')
      .run(id, 'pending', now());
    const result = await this.api.send(
      destination,
      {
        ...new TelegramText().add(
          this.t('New session created: {title}', { title: group.title }),
          'bold',
        ),
        buttons: [
          [
            topic
              ? { text: this.t('Open session topic'), url: this.link(topic) }
              : { text: this.t('Open session'), callback_data: `dad:open:${group.id}` },
          ],
        ],
      },
      undefined,
      { key: id, notificationId: id, groupId: group.parentGroupId, sessionRoute: true },
    );
    this.store.db
      .prepare('UPDATE notifications SET status=? WHERE id=?')
      .run(deliveryStatus(result), id);
  }
  private eventDeferred(event: Event) {
    const deferred = this.store.setting<{
      nextAt: number;
      blockedUntil?: number;
      attempts: number;
    }>(`telegram.eventRetry:${event.taskId}`);
    return (
      !!deferred &&
      ((deferred.blockedUntil ?? 0) > Date.now() ||
        (event.id < 0 &&
          deferred.attempts > Number((event.data as { retryAttempt?: number }).retryAttempt ?? 0) &&
          deferred.nextAt > Date.now()) ||
        (event.id === 0 && deferred.nextAt > Date.now()))
    );
  }
  private deferEvent(event: Event, error: unknown) {
    const key = `telegram.eventRetry:${event.taskId}`;
    const previous = this.store.setting<{ attempts: number }>(key);
    const attempts = (previous?.attempts ?? 0) + 1;
    const retryAfter = Number((error as { retryAfter?: number }).retryAfter) || 0;
    const blockedUntil = Date.now() + retryAfter * 1000;
    this.store.setSetting(key, {
      groupId: event.taskId,
      attempts,
      blockedUntil,
      error: redact(String(error)),
      nextAt: Math.max(
        blockedUntil,
        Date.now() + Math.min(300000, 1000 * 2 ** Math.min(attempts - 1, 9)),
      ),
    });
    this.store.setSetting('telegram.error', redact(String(error)));
  }
  private clearDeferred(groupId: string) {
    const key = `telegram.eventRetry:${groupId}`;
    const retry = this.store.setting<{ error?: string }>(key);
    if (retry?.error && this.store.setting('telegram.error') === retry.error)
      this.store.setSetting('telegram.error', null);
    this.store.setSetting(key, null);
  }
  private ownerLabelLookup?: Promise<string | undefined>;
  private async readOwnerLabel(pair: Pair) {
    try {
      const user = await this.api.call<{ id: number; username?: string; first_name?: string }>(
        'getChat',
        { chat_id: pair.chatId },
      );
      if (this.stopped) return;
      const current = this.pair();
      if (
        user?.id !== pair.userId ||
        current?.userId !== pair.userId ||
        current.chatId !== pair.chatId
      )
        return;
      if (current.ownerLabel) return current.ownerLabel;
      const label = user.username ? '@' + user.username : user.first_name;
      if (label) this.store.setSetting('telegram.pairing', { ...current, ownerLabel: label });
      return label;
    } catch {
      // A numeric mention still identifies the owner.
    }
  }
  private async ownerMention(pair: Pair) {
    let label = pair.ownerLabel;
    if (!label) {
      const lookup = (this.ownerLabelLookup ??= this.readOwnerLabel(pair).finally(() => {
        this.ownerLabelLookup = undefined;
      }));
      // The owner ID is sufficient to send the mention. Fetch the optional
      // display label independently so it cannot hold up the input poll.
      if (!this.api.delivery?.drainingInBackground) label = await lookup;
    }
    return new TelegramText().add(label || this.t('Session owner'), 'text_link', {
      url: `tg://user?id=${pair.userId}`,
    });
  }
  private queueTaskRequest(task: Task, event: Event) {
    const request = taskRequestKey(this.store, task);
    if (!request || !task.groupId) return;
    this.onEvent({
      ...event,
      taskId: task.groupId,
      type: 'daddy.task_question',
      // A budget stop is an operational notification, delivered once per head and limit.
      data: {
        ...(event.data as object),
        ...(task.state === 'paused' && { reminder: false }),
        taskId: task.id,
        request,
      },
    });
  }
  onEvent(event: Event): boolean {
    if (event.type === 'task.state') {
      if (
        ['needs_input', 'awaiting_plan_approval', 'paused'].includes(
          (event.data as { state: string }).state,
        )
      )
        this.queueTaskRequest(this.store.getTask(event.taskId), event);
      return false;
    }
    if (!event.type.startsWith('daddy.')) return false;
    if (this.eventDeferred(event)) return true;
    if (
      [
        'daddy.workspace_ready',
        'daddy.prepare_failed',
        'daddy.deleted',
        'daddy.delete_failed',
      ].includes(event.type)
    ) {
      this.pending = this.pending
        .then(async () => {
          if (this.eventDeferred(event)) return;
          const pair = this.pair();
          if (this.stopped || !pair) return;
          const group = this.store.getGroup(event.taskId);
          const room = this.room();
          const topic = room ? this.topic(room, group.id) : undefined;
          const destination = topic
            ? { chatId: topic.chatId, threadId: topic.threadId }
            : pair.chatId;
          if (group.deletedAt) {
            if (event.type !== 'daddy.deleted') return;
            if (this.store.setting('telegram.currentDaddy') === group.id)
              this.store.setSetting('telegram.currentDaddy', null);
            const text = new TelegramText().add(
              this.t('Session deleted') + ': ' + group.title,
              'bold',
            );
            if (group.deletion?.archivePath)
              text
                .add('\n\n' + this.t('Results saved in the archive') + '\n')
                .add(group.deletion.archivePath, 'code');
            await this.api.send(destination, {
              ...text,
              buttons: [[{ text: this.t('Sessions'), callback_data: 'dad:home' }]],
            });
            if (topic)
              await this.api.call('closeForumTopic', {
                chat_id: topic.chatId,
                message_thread_id: topic.threadId,
              });
          } else {
            await this.sessionBoard(
              group.id,
              typeof destination === 'number' ? { chatId: destination } : destination,
            );
          }
        })
        .catch((error) => this.deferEvent(event, error));
      return true;
    }
    if (['daddy.resource_wait', 'daddy.resources_restored'].includes(event.type)) {
      this.pending = this.pending
        .then(async () => {
          if (this.eventDeferred(event)) return;
          const pair = this.pair();
          if (this.stopped || !pair) return;
          const group = this.daddy.group(event.taskId),
            topic = await this.ensureTopic(group);
          const data = event.data as {
            resources: ResourceStatus;
            state?: string;
            canRecover?: boolean;
          };
          const restored = data.resources.ok;
          const text = new TelegramText()
            .add(
              (restored ? '✅ ' : '⚠️ ') +
                this.t(restored ? 'Resources restored' : 'Waiting for server resources'),
              'bold',
            )
            .add(
              '\n\n' +
                this.t('Disk free: {disk} GiB · Used: {percent}% · RAM available: {memory} GiB', {
                  disk: data.resources.diskAvailableGiB.toFixed(1),
                  percent: data.resources.diskUsedPercent.toFixed(1),
                  memory: data.resources.memoryAvailableGiB.toFixed(1),
                }),
            )
            .add(
              '\n\n' +
                this.t(
                  restored
                    ? 'Saved questions will continue. Work paused by the monitor resumes after checking its state.'
                    : data.state === 'blocked'
                      ? 'Safe recovery has not cleared the limit. Your questions and working files are saved; daddy will report what still needs attention.'
                      : data.canRecover === false
                        ? 'There is not enough room to start the maintenance agent. Your questions and working files are saved.'
                        : 'The resource monitor has asked daddy to inspect and repair this. Your questions are saved; ordinary work waits for the resource check.',
                ),
            );
          await this.api.send(topic ?? { chatId: pair.chatId }, text, undefined, {
            key: `resources:${group.id}`,
            groupId: group.id,
            sessionRoute: true,
            replace: true,
            order: event.at,
          });
        })
        .catch((error) => this.deferEvent(event, error));
      return true;
    }
    if (event.type === 'daddy.renamed') {
      this.pending = this.pending
        .then(async () => {
          if (this.eventDeferred(event)) return;
          if (!this.stopped && this.pair()) await this.ensureTopic(this.daddy.group(event.taskId));
        })
        .catch((error) => this.deferEvent(event, error));
      return true;
    }
    if (event.type === 'daddy.created') {
      this.pending = this.pending
        .then(async () => {
          if (this.eventDeferred(event)) return;
          const room = this.room();
          if (this.stopped) return;
          if (this.store.getGroup(event.taskId).deletedAt) return;
          const group = this.daddy.group(event.taskId),
            topic = await this.ensureTopic(group);
          this.clearDeferred(group.id);
          await this.announceChild(group, topic);
          if (!topic || !room) return;
          if (this.room()?.chatId !== topic.chatId || this.pair()?.userId !== topic.ownerId) return;
          const id = `telegram:daddy-intro:${room.chatId}:${group.id}`;
          // Replay refreshes the current board too: preparation may have completed
          // just before a crash, without reaching the delivery queue. The stable
          // delivery key avoids resending an unchanged card.
          this.store.db
            .prepare('INSERT OR IGNORE INTO notifications VALUES(?,?,?)')
            .run(id, 'pending', now());
          const result = await this.sessionBoard(group.id, {
            chatId: topic.chatId,
            threadId: topic.threadId,
          });
          this.store.db
            .prepare('UPDATE notifications SET status=? WHERE id=?')
            .run(deliveryStatus(result), id);
        })
        .catch((error) => this.deferEvent(event, error));
      return true;
    }
    if (event.type !== 'daddy.message' && event.type !== 'daddy.task_question') return true;
    this.pending = this.pending
      .then(async () => {
        if (this.eventDeferred(event)) return;
        const pair = this.pair();
        if (this.stopped || !pair) return;
        if (this.store.getGroup(event.taskId).deletedAt) return;
        const group = this.daddy.group(event.taskId);
        const { taskId, request, messageId, reminder } = event.data as {
          reminder?: boolean;
          taskId?: string;
          request?: string;
          messageId?: string;
        };
        const task = taskId ? this.store.getTask(taskId) : undefined;
        const message = messageId ? this.store.messageById(group.id, messageId) : undefined;
        if (
          task &&
          (task.groupId !== group.id || !request || taskRequestKey(this.store, task) !== request)
        )
          return;
        if (!task && (!message || !['user', 'agent'].includes(message.sender))) return;
        const prefs = notificationPreferences(this.store);
        const answered = message?.needsReply && hasReplyAfterQuestion(this.store, message);
        const ping = prefs.enabled && (!!task || (!!message?.needsReply && !answered));
        if (task && !ping) return;
        const budgetStop = !!task && heldAtReviewLimit(task);
        const architectureStop =
          task?.state === 'paused' && task.reason === repeatedArchitectureReason;
        const stoppedTask = budgetStop || architectureStop;
        if (stoppedTask && (group.daddyState === 'paused' || group.daddyState === 'archived'))
          return;
        const question: OwnerQuestion | undefined =
          task && request
            ? { groupId: group.id, taskId: task.id, request }
            : message?.needsReply
              ? { groupId: group.id, messageId: message.id }
              : undefined;
        if (reminder && (!ping || !question || !reminderOpen(this.store, question))) return;
        const topic = await this.ensureTopic(group);
        const destination = topic
          ? { chatId: topic.chatId, threadId: topic.threadId }
          : { chatId: pair.chatId };
        if (
          message?.origin?.channel === 'telegram' &&
          message.origin.chatId === destination.chatId &&
          message.origin.threadId === destination.threadId
        )
          return;
        if (
          !topic &&
          message?.sender === 'agent' &&
          !privateAgentReplyAllowed(this.store, group, message)
        )
          return;
        const replyId = task
          ? `telegram:question:${pair.userId}:${task.id}:${request}`
          : `telegram:dialog:${destination.chatId}:${destination.threadId ?? 0}:${message!.id}${message!.phase ? ':' + message!.phase : ''}`;
        // A public final and its later question share a Message.id, but an
        // acknowledgement of the public text cannot acknowledge the mention.
        const originalId =
          !task && ping && message?.sender === 'agent'
            ? (this.api.delivery?.dialogMentionNotification(destination, message.id, replyId) ??
              (message.questionStartedEvent === undefined ? replyId : replyId + ':question'))
            : replyId;
        const id = reminder ? nextReminderId(this.store, originalId, Date.now()) : originalId;
        if (!id) return;
        if (
          ['sent', 'superseded'].includes(
            String(
              this.store.db.prepare('SELECT status FROM notifications WHERE id=?').get(id)?.status,
            ),
          )
        )
          return;
        this.store.db
          .prepare('INSERT OR IGNORE INTO notifications VALUES(?,?,?)')
          .run(id, 'pending', now());
        const text = new TelegramText();
        const mention = ping ? new TelegramText() : undefined;
        if (mention) {
          if (!stoppedTask && prefs.mentionOwner !== false) {
            const owner = await this.ownerMention(pair);
            if (notificationPreferences(this.store).mentionOwner !== false)
              mention.append(owner).add(' · ');
          }
          mention.add(
            this.t(
              architectureStop
                ? 'Repeated architecture planning stopped'
                : budgetStop
                  ? 'Review round limit reached'
                  : reminder
                    ? 'Reminder: your reply is still needed'
                    : 'Your reply is needed',
            ) + '\n\n',
          );
        }
        const currentRoom = this.room();
        const currentTopic = currentRoom && this.topic(currentRoom, group.id);
        if (
          this.pair()?.userId !== pair.userId ||
          this.pair()?.chatId !== pair.chatId ||
          topic?.chatId !== currentTopic?.chatId ||
          topic?.threadId !== currentTopic?.threadId
        )
          return;
        if (
          task &&
          (taskRequestKey(this.store, this.store.getTask(task.id)) !== request ||
            !notificationPreferences(this.store).enabled)
        )
          return;
        if ((task || reminder) && question && !reminderOpen(this.store, question)) return;
        const dialog = !reminder && message?.sender === 'agent' ? message : undefined;
        if (!dialog && mention) text.append(mention);
        if (task) {
          const worker =
            task.inputRequest?.role === 'author' && task.inputRequest.reviewDispute !== 'owner';
          text
            .add(worker ? this.t('Worker') : 'daddy', 'bold')
            .add(' · ')
            .add(taskReference(task), 'code')
            .add('  ' + task.title + '\n\n')
            .markdown(
              budgetStop
                ? this.t('Paused before review round {next}. Task limit: {limit}.', {
                    next: task.round + 1,
                    limit: task.reviewRoundLimit!,
                  })
                : this.t(redact(task.reason)),
            );
        } else if (message) {
          text.add(message.sender === 'user' ? '👤 [user]' : '👨‍💻 [daddy]', 'bold').add('\n\n');
          if (message.sender === 'user') text.add(message.text);
          else text.markdown(message.text);
        }
        const url = task && task.ref.kind !== 'ticket' && safeLink(task.ref.url);
        const card = task
          ? {
              ...text,
              buttons: [
                [
                  { text: this.t('Open task'), callback_data: `dad:task:${task.id}` },
                  ...(url ? [{ text: 'PR', url }] : []),
                ],
              ],
            }
          : text;
        const result = await this.api.send(destination, card, undefined, {
          groupId: group.id,
          key: dialog ? dialogKey(dialog.id) : id,
          replace: !!dialog,
          sessionRoute: true,
          mention: dialog && question && mention ? { question, text: mention } : undefined,
          order: message?.at ?? event.at,
          final: message?.phase !== 'progress',
          notificationId: id,
          question:
            task && request
              ? { groupId: group.id, taskId: task.id, request }
              : message?.needsReply
                ? { groupId: group.id, messageId: message.id }
                : undefined,
          reminder: task || reminder ? question : undefined,
        });
        this.store.db
          .prepare(
            "UPDATE notifications SET status=? WHERE id=? AND status NOT IN ('sent','superseded')",
          )
          .run(deliveryStatus(result), id);
        this.clearDeferred(group.id);
      })
      .catch((error) => this.deferEvent(event, error));
    return true;
  }
  remindOwners() {
    if (this.stopped || !this.pair() || !notificationPreferences(this.store).enabled) return;
    for (const group of this.daddy.sessions()) {
      if (
        group.deletion ||
        group.deletedAt ||
        group.daddyState === 'paused' ||
        group.daddyState === 'archived'
      )
        continue;
      const event = {
        id: 0,
        at: now(),
        type: 'daddy.message',
        taskId: group.id,
        data: { reminder: true },
      };
      for (const task of this.store.tasks(group.id)) this.queueTaskRequest(task, event);
      const messageId = latestDialogQuestionId(this.store, group.id);
      if (messageId) this.onEvent({ ...event, data: { messageId, reminder: true } });
    }
  }
  private replayGroup(group: ReviewGroup, retry = false) {
    const retryAttempt = retry
      ? this.store.setting<{ attempts: number }>(`telegram.eventRetry:${group.id}`)?.attempts
      : undefined;
    if (this.room())
      this.onEvent({
        id: retry ? -1 : 0,
        taskId: group.id,
        type: 'daddy.created',
        data: { retryAttempt },
        at: now(),
      });
    for (const task of this.store.tasks(group.id))
      this.queueTaskRequest(task, {
        id: retry ? -1 : 0,
        at: now(),
        taskId: task.id,
        type: 'task.state',
        data: { retryAttempt },
      });
    const messages = this.store.messages(group.id);
    for (const message of messages.filter((message) => ['user', 'agent'].includes(message.sender)))
      this.onEvent({
        id: retry ? -1 : 0,
        taskId: group.id,
        type: 'daddy.message',
        data: { messageId: message.id, retryAttempt },
        at: now(),
      });
  }
  replay() {
    for (const group of this.daddy.sessions()) this.replayGroup(group);
  }
  async stop() {
    this.stopped = true;
    this.groupSelection?.controller.abort();
    await this.groupSelection?.running;
    clearInterval(this.retryTimer);
    clearInterval(this.reminderTimer);
    await this.progress.stop();
    await this.voice?.stop();
    await this.pending;
    await this.menuReplies;
    await Promise.allSettled([...this.topics.values()]);
  }
}
