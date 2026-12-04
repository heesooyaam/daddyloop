import {
  taskRequestKey,
  reminderOpen,
  nextReminderId,
  privateAgentReplyAllowed,
  hasReplyAfterQuestion,
  type OwnerQuestion,
} from './telegram-reminders.js';
import { commandHelp } from './telegram-commands.js';
import { githubBackoff } from '../providers/github-quota.js';
import { randomBytes, randomInt } from 'node:crypto';
import type { Daddy } from '../core/daddy.js';
import {
  sameAgentProfile,
  AppError,
  now,
  type Event,
  type ReviewGroup,
  type Task,
  type TelegramReply,
} from '../core/types.js';
import { redact } from '../core/security.js';
import type { TelegramApi, Update } from './telegram.js';
import { TelegramText, safeLink } from './telegram-text.js';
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
import { notificationAction, notificationPreferences } from './notifications.js';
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
import { InstructionSources } from '../ops/instruction-sources.js';
import { InstructionPresets } from '../core/instruction-presets.js';
import { findPreset, selectPreset, presetLines } from '../client/presets.js';
import { isGitAddress, parseGitSource } from '../modules/repositories/git-source.js';
import { clipTitle } from '../core/session-title.js';
import { moduleCatalogue } from '../modules/catalogue.js';
import {
  deliveryStatus,
  dialogKey,
  groupSelectionHold,
  groupSelectionKey as selectionKey,
} from './telegram-delivery.js';
import { autoMergeSettings, githubActivityStatus } from '../core/auto-merge.js';
import {
  heldAtReviewLimit,
  repeatedArchitectureReason,
  taskReference,
} from '../core/task-activity.js';
import { workerSlots } from '../core/worker-pool.js';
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
type RepoChoice = {
  destination: Destination;
  ownerId: number;
  workspace: Workspace;
  groupId?: string;
  input?: RepositorySelection;
  expiresAt: string;
  creationExpiresAt?: string;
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
  async show(
    groupId: string,
    destination: Destination,
    board?: ReturnType<Daddy['board']>,
    preserveSelection = false,
  ) {
    const group = this.authorize(destination, groupId),
      topic = await this.ensureTopic(group);
    if (!preserveSelection && destination.chatId === this.pair()?.chatId) {
      const select = () => {
        this.store.setSetting('telegram.currentDaddy', group.id);
        this.store.setSetting(this.creationKey(destination), null);
        return true;
      };
      this.api.applyUpdateEffect?.(this.store, 'select-session', select) ?? select();
    }
    await this.api.send(
      destination,
      daddyBoard(
        this.locale(),
        board ?? this.daddy.board(group.id),
        destination.chatId === this.pair()?.chatId && topic ? this.link(topic) : undefined,
      ),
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
    await this.api.send(destination, taskCard(this.locale(), activity!, slot, merge, queuePage));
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
  private async changeRunState(action: 'pause' | 'resume', id: string, destination: Destination) {
    this.authorize(destination, id);
    const key = this.effectKey(action);
    const replayed = !!this.store.effectResult(key);
    const board = await this.daddy[action](id, key);
    await this.show(board.group.id, destination, board, replayed);
  }
  private async taskCommand(
    command: string,
    args: string,
    groupId: string,
    destination: Destination,
    receipt: string,
    respond: (action: () => Promise<unknown>) => Promise<void>,
    replyTo?: TelegramReply,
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
            this.t('Use /worker NUMBER MODEL [EFFORT] [--force]. See /workers and /models.'),
          ),
        );
        return;
      }
      const slot = workerSlots(this.store, group).find((item) => item.number === input.number);
      const profile = {
        engine: input.engine ?? slot?.profile?.engine ?? defaults.engine,
        model: input.model,
        effort: input.effort,
      };
      const result = await this.daddy.configureWorker(groupId, input.number, profile, {
        force: input.force,
        effectKey: this.effectKey('worker'),
      });
      await respond(() =>
        this.api.send(
          destination,
          this.t(
            result.restarted
              ? 'Worker {number} will resume the task · {profile}'
              : 'Worker {number} model saved · {profile}',
            { number: input.number, profile: profileText(result.profile ?? profile) },
          ),
          undefined,
          { key: receipt },
        ),
      );
      return;
    }
    const reference = taskReferenceId(args);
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
    const task = await this.daddy.createTask(groupId, {
      ...request,
      requestId: receipt,
      replyTo,
      workspace: next?.workspace,
    });
    if (next) this.store.setSetting(nextKey, null);
    await respond(() =>
      this.api.send(destination, queuedTaskCard(this.locale(), task), undefined, {
        key: receipt,
      }),
    );
  }
  private sessionBoard(groupId: string, destination: Destination, link?: string) {
    const board = this.daddy.board(groupId);
    const id = `telegram:daddy-intro:${destination.chatId}:${groupId}`;
    return this.api.send(destination, daddyBoard(this.locale(), board, link), undefined, {
      key: id,
      groupId,
      sessionRoute: destination.threadId !== undefined,
      replace: true,
      order: board.group.updatedAt,
      notificationId: id,
    });
  }
  private home(destination: Destination) {
    this.store.setSetting(this.creationKey(destination), null);
    return this.showHome(destination);
  }
  private async showHome(destination: Destination) {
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
    const models = await this.daddy.catalogue.list(page === 0);
    this.authorize(destination, groupId);
    const pageSize = 30;
    page = Math.min(page, Math.max(0, Math.ceil(models.length / pageSize) - 1));
    const buttons = models.slice(page * pageSize, (page + 1) * pageSize).map((model) => {
      const id = 'dad-model:' + randomBytes(12).toString('base64url');
      this.store.db.prepare('INSERT INTO bot_actions(id,data) VALUES(?,?)').run(
        id,
        JSON.stringify({
          groupId,
          role,
          taskId,
          model,
          chatId: destination.chatId,
          threadId: destination.threadId,
          expiresAt: new Date(Date.now() + 10 * 60000).toISOString(),
        }),
      );
      return [{ text: model.engine + ' · ' + model.name, callback_data: id }];
    });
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
    await this.api.send(destination, { ...text, buttons });
  }
  private async newSession(workspaceId: string, destination: Destination, workspace?: Workspace) {
    const pending = this.store.setting<{ text?: string; expiresAt: string }>(
      this.creationKey(destination),
    );
    if (!pending || pending.expiresAt <= now())
      throw new Error(this.t('This selection expired. Start a new session again.'));
    const text = pending && pending.expiresAt > now() ? pending.text : undefined;
    const group = this.daddy.create({
      workspaceId,
      workspace,
      requirements: text,
    });
    this.store.setSetting(this.creationKey(destination), null);
    if (destination.chatId === this.pair()?.chatId)
      this.store.setSetting('telegram.currentDaddy', group.id);
    if (text)
      this.daddy.chat(group.id, text, undefined, undefined, {
        channel: 'telegram',
        ...destination,
      });
    const topic = await this.ensureTopic(group);
    if (topic && destination.chatId === topic.chatId && destination.threadId !== topic.threadId) {
      await this.api.send(destination, {
        ...new TelegramText().add(
          this.t('New session created: {title}', { title: group.title }),
          'bold',
        ),
        buttons: [[{ text: this.t('Open session topic'), url: this.link(topic) }]],
      });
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
  private async repository(choice: RepoChoice, browse = false, copies = false) {
    if (choice.groupId) this.authorize(choice.destination, choice.groupId);
    this.store.db
      .prepare(
        "DELETE FROM settings WHERE key LIKE 'telegram.repo:%' AND (value='null' OR json_extract(value,'$.expiresAt') <= ?)",
      )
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
    await this.api.send(choice.destination, { ...title, buttons });
  }
  private async repositoryCallback(data: string, destination: Destination) {
    const match = data.match(/^dad:repo:([A-Za-z0-9_-]+):(use|browse|mode|copies|show)$/);
    if (!match) return false;
    const key = `telegram.repo:${match[1]}`,
      choice = this.store.setting<RepoChoice>(key);
    if (
      !choice ||
      choice.expiresAt <= now() ||
      choice.ownerId !== this.pair()?.userId ||
      choice.destination.chatId !== destination.chatId ||
      choice.destination.threadId !== destination.threadId
    )
      throw new Error(this.t('This selection expired. Choose the repository again.'));
    if (choice.groupId) this.authorize(destination, choice.groupId);
    else if (
      !choice.creationExpiresAt ||
      this.store.setting<{ expiresAt: string }>(this.creationKey(destination))?.expiresAt !==
        choice.creationExpiresAt
    )
      throw new Error(this.t('This selection expired. Start a new session again.'));
    if (match[2] !== 'use')
      await this.repository(choice, match[2] === 'browse', match[2] === 'copies');
    else {
      const selected = await this.daddy.workspaces.selection(choice.workspace, choice.input);
      if (choice.groupId) {
        this.store.setSetting(this.repoKey(destination, choice.groupId), {
          workspace: selected,
          expiresAt: choice.expiresAt,
        });
        await this.api.send(
          destination,
          new TelegramText()
            .add('📁 ' + this.t('Repository for next task'), 'bold')
            .add('\n\n' + selected.repoPath + (selected.scope ? '/' + selected.scope : ''), 'code')
            .add(
              '\n\n' +
                this.t('Send the task now. The following message will use the defaults again.'),
            ),
        );
      } else await this.newSession(choice.workspace.id, destination, selected);
      this.store.setSetting(key, null);
    }
    return true;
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
    const match = data.match(/^dad:limits(?::(refresh|prepare|consume)(?::([a-f0-9-]{36}))?)?$/);
    if (!match) throw new Error('Unknown limits action');
    const owner = `telegram:${this.pair()!.userId}:${destination.chatId}:${destination.threadId ?? 0}`;
    if (match[1] === 'prepare') {
      const plan = await this.usage.prepare(owner);
      await this.api.send(destination, {
        ...new TelegramText()
          .add('↻ ' + this.t('Use a reset'), 'bold')
          .add('\n\n' + this.t(plan.title))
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
        ...(usage.agents.some((agent) => agent.resets.canUse)
          ? [
              [
                {
                  text: this.t(
                    usage.agents.some((agent) => agent.resets.pending)
                      ? 'Resolve pending reset'
                      : 'Use a reset',
                  ),
                  callback_data: 'dad:limits:prepare',
                },
              ],
            ]
          : []),
        [{ text: this.t('Refresh limits'), callback_data: 'dad:limits:refresh' }],
      ],
    });
  }
  private creationKey(destination: Destination) {
    const pair = this.pair()!,
      key = `telegram.newSession:${pair.userId}:${destination.chatId}:${destination.threadId ?? 0}`;
    return key;
  }
  private updateLocale(locale: Locale) {
    const apply = () => setLocale(this.store, locale);
    return (this.api.applyUpdateEffect?.(this.store, 'locale', apply) ?? apply()).locale;
  }
  async callback(data: string, destination: Destination): Promise<boolean> {
    const language = data.match(/^language:(en|ru|show)$/);
    if (language) {
      const locale =
        language[1] !== 'show' ? this.updateLocale(language[1] as Locale) : this.locale();
      await this.api.send(destination, languageCard(locale));
      return true;
    }
    const notification = data.match(/^notifications:(show|on|off|all|mentions-on|mentions-off)$/);
    if (notification) {
      const apply = () => notificationAction(this.store, notification[1]);
      const value =
        notification[1] === 'show'
          ? notificationPreferences(this.store)
          : (this.api.applyUpdateEffect?.(this.store, 'notifications', apply) ?? apply());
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
      const board = await this.daddy.settings(
        id,
        { autoMerge: sessionMerge[2] === 'on' },
        this.effectKey('session-automerge'),
      );
      await this.api.send(destination, sessionSettings(this.locale(), board));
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
        this.effectKey('task-automerge'),
      );
      await this.showTask(task.groupId, task.id, destination, Number(taskMerge[3] ?? 0), merge);
      return true;
    }
    const mergeFromQueue = /^dad:vm:([a-f0-9-]{36}):([0-9a-z]{1,11}):([0-9a-z]{1,7})$/.exec(data);
    const merge = mergeFromQueue ?? /^dad:merge:([a-f0-9-]{36}):(\d+)$/.exec(data);
    if (merge) {
      const item = this.store.getTask(merge[1]!);
      if (!item.groupId || !item.revision)
        throw new AppError('wrong_session', 'Task not found in this session', 404);
      this.authorize(destination, item.groupId);
      await this.daddy.engine.action(item.id, 'verify-merge', '', {
        groupId: item.groupId,
        head: item.revision.head,
        generation: Number.parseInt(merge[2]!, mergeFromQueue ? 36 : 10),
      });
      await this.showTask(
        item.groupId,
        item.id,
        destination,
        mergeFromQueue ? Number.parseInt(mergeFromQueue[3]!, 36) : 0,
      );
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
    const modelAction = data.match(/^dad-model:([A-Za-z0-9_-]{16})(?::([0-9]{1,2})(:force)?)?$/);
    if (modelAction) {
      const key = 'dad-model:' + modelAction[1],
        row = this.store.db.prepare('SELECT data,consumed FROM bot_actions WHERE id=?').get(key);
      if (!row || row.consumed)
        throw new Error(this.t('This model selection expired. Open Models again.'));
      const action = JSON.parse(row.data as string) as {
        groupId: string;
        role: 'worker' | 'daddy' | 'architect';
        taskId?: string;
        model: {
          id: string;
          engine: string;
          name: string;
          efforts: string[];
          defaultEffort: string;
        };
        chatId: number;
        threadId?: number;
        expiresAt: string;
      };
      if (
        action.chatId !== destination.chatId ||
        action.threadId !== destination.threadId ||
        action.expiresAt <= now()
      )
        throw new Error(this.t('This model selection expired. Open Models again.'));
      const group = this.authorize(destination, action.groupId);
      if (modelAction[2] === undefined) {
        const text = new TelegramText()
          .add(action.model.name, 'bold')
          .add('\n\n' + this.t('Reasoning effort'));
        await this.api.send(destination, {
          ...text,
          buttons: (action.model.efforts.length ? action.model.efforts : [this.t('Default')]).map(
            (effort, index) => [
              { text: effort, callback_data: `${key}:${index}` },
              ...(action.role === 'daddy'
                ? [
                    {
                      text: this.t('Apply now · {effort}', { effort }),
                      callback_data: `${key}:${index}:force`,
                    },
                  ]
                : []),
            ],
          ),
        });
      } else {
        const effort = action.model.efforts[Number(modelAction[2])];
        if (!effort && (action.model.efforts.length || modelAction[2] !== '0'))
          throw new Error('Unsupported reasoning effort');
        const profile = { engine: action.model.engine, model: action.model.id, effort };
        if (action.role === 'architect') {
          if (action.taskId) await this.daddy.taskArchitect(group.id, action.taskId, profile);
          else await this.daddy.settings(group.id, { architectProfile: profile });
        } else
          await this.daddy.settings(group.id, {
            profiles: {
              [action.role]: profile,
            },
            forceDaddy: action.role === 'daddy' && modelAction[3] === ':force',
            applyWorkers: action.role === 'worker',
          });
        this.store.db.prepare('UPDATE bot_actions SET consumed=1 WHERE id=?').run(key);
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
      await this.api.send(destination, workspacePicker(this.locale(), [workspace]));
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
        await this.api.send(destination, sessionSettings(this.locale(), this.daddy.board(id)));
      }
      return true;
    }
    if (data === 'dad:discover') {
      await this.discover(destination);
      return true;
    }
    if (data === 'dad:new' || data === 'dad:workspaces') {
      if (data === 'dad:new')
        this.store.setSetting(this.creationKey(destination), {
          expiresAt: new Date(Date.now() + 10 * 60000).toISOString(),
        });
      await this.api.send(
        destination,
        workspacePicker(this.locale(), this.daddy.workspaces.list()),
      );
      return true;
    }
    const deleting = data.match(/^dad:(delete|del):([a-f0-9-]{36})(?::([0-9]+))?$/);
    if (deleting) {
      const group = this.authorize(destination, deleting[2]);
      if (!this.daddy.board(group.id).canDelete)
        throw new Error(this.t('This repository module does not support managed session deletion'));
      if (deleting[1] === 'delete') {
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
                callback_data: `dad:del:${group.id}:${group.generation}`,
              },
            ],
            [{ text: this.t('Cancel'), callback_data: `dad:open:${group.id}` }],
          ],
        });
      } else {
        if (!deleting[3]) throw new Error(this.t('Open the current deletion confirmation'));
        const result = await this.daddy.remove(group.id, Number(deleting[3]));
        if ('group' in result) await this.api.send(destination, daddyBoard(this.locale(), result));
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
          this.effectKey('reset-task-architect'),
        );
        await this.showTask(group.id, task.id, destination);
      } else {
        await this.daddy.settings(
          group.id,
          { architectProfile: null },
          this.effectKey('reset-session-architect'),
        );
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
    const match = data.match(/^dad:(new|open|add|pause|resume|pool):([a-f0-9-]{36})(?::([1-8]))?$/);
    if (!match) throw new Error('Unknown daddy action');
    const [, action, id, limit] = match;
    if (action === 'new') {
      const prior = this.store.setting<{ expiresAt: string }>(this.creationKey(destination));
      const pending =
        prior && prior.expiresAt > now()
          ? prior
          : { expiresAt: new Date(Date.now() + 10 * 60000).toISOString() };
      this.store.setSetting(this.creationKey(destination), { ...pending, workspaceId: id });
      await this.repository({
        destination,
        workspace: this.daddy.workspaces.get(id),
        ownerId: this.pair()!.userId,
        expiresAt: pending.expiresAt,
        creationExpiresAt: pending.expiresAt,
      });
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
      const board = limit
        ? await this.daddy.settings(id, { workerLimit: Number(limit) }, this.effectKey('pool'))
        : this.daddy.board(id);
      await this.api.send(destination, poolCard(this.locale(), board));
      return true;
    }
    if (action === 'pause' || action === 'resume') {
      await this.changeRunState(action, id, destination);
      return true;
    }
    if (action === 'add') {
      if (destination.chatId === this.pair()?.chatId)
        this.store.setSetting('telegram.currentDaddy', id);
      await this.api.send(
        destination,
        this.t(
          'More work for daddy? Send the ticket or tell me what needs doing. I’ll add it to this crew’s list.',
        ),
      );
      return true;
    }
    await this.show(group.id, destination);
    return true;
  }
  async handle(update: Update): Promise<boolean> {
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
    const originGroup = privateChat ? undefined : this.groupAt(destination);
    if (!privateChat && this.api.applyUpdateEffect) {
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
    const replyTo = telegramReply(message);
    const replyGroup =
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
      if (callback) {
        if (
          !callback.data?.startsWith('dad:') &&
          !callback.data?.startsWith('dad-workspace:') &&
          !callback.data?.startsWith('dad-model:') &&
          !callback.data?.startsWith('notifications:') &&
          !callback.data?.startsWith('language:')
        )
          return false;
        await this.api.replaceCard(callback, async () => {
          if (this.api.answerCallback) await this.api.answerCallback(callback.id);
          else await this.api.call('answerCallbackQuery', { callback_query_id: callback.id });
          await this.callback(callback.data!, destination);
        });
        return true;
      }
      if (privateChat && message?.chat_shared) {
        await this.bind(message.chat_shared, update.update_id);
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
      if (!rawText || !command) return false;
      const addressedTo = /^\/\w+@(\w+)(?=\s|$)/.exec(rawText)?.[1];
      if (addressedTo && addressedTo.toLowerCase() !== this.username.toLowerCase()) return false;
      const text = command;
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
            await this.api.send(
              destination,
              workspacePicker(this.locale(), this.daddy.workspaces.list()),
            );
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
          await this.api.send(destination, workspacePicker(this.locale(), [workspace]));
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
        const locale = this.updateLocale(language[1] as Locale);
        await this.api.send(destination, translator(locale)('Language updated.'));
        return true;
      }
      const notification = /^\/notifications(?:\s+(on|off|all))?$/.exec(text);
      if (notification) {
        if (notification[1]) await this.callback(`notifications:${notification[1]}`, destination);
        else await respond(() => this.callback('notifications:show', destination));
        return true;
      }
      if (/^\/cleanup(?:\s|$)/.test(text) && !privateChat) {
        await this.api.send(destination, {
          ...new TelegramText().add(
            this.t('Send /cleanup in the private bot chat to manage disk cleanup.'),
          ),
          buttons: [[{ text: this.t('Open private chat'), url: `https://t.me/${this.username}` }]],
        });
        return true;
      }
      if (text === '/updates' && !privateChat) {
        await this.api.send(destination, {
          ...new TelegramText().add(this.t('Open the private bot chat for CLI updates.')),
          buttons: [[{ text: this.t('Open private chat'), url: `https://t.me/${this.username}` }]],
        });
        return true;
      }
      if (text === '/group' && !privateChat) {
        await this.api.send(
          destination,
          this.t('Send /group in the private bot chat to connect a Telegram group.'),
        );
        return true;
      }
      if (text === '/limits') {
        await respond(() => this.limits(destination));
        return true;
      }
      if (text === '/group' && privateChat) {
        await this.setup();
        return true;
      }
      if (['/sessions', '/start', '/start daddy'].includes(text)) {
        this.store.setSetting(this.creationKey(destination), null);
        await respond(() => this.showHome(destination));
        return true;
      }
      if (/^\/new(?:\s|$)/.test(text) || text === '/workspaces') {
        if (text.startsWith('/new')) {
          this.store.setSetting(this.creationKey(destination), {
            text: text.slice(4).trim() || undefined,
            expiresAt: new Date(Date.now() + 10 * 60000).toISOString(),
          });
          await this.api.send(
            destination,
            workspacePicker(this.locale(), this.daddy.workspaces.list()),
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
      const task = taskCommands.exec(text);
      if (task) {
        if (!groupId) throw new Error(this.t('Start a daddy session first.'));
        await this.taskCommand(
          task[1]!,
          task[2] ?? '',
          groupId,
          destination,
          `telegram:${task[1]}:${chatId}:${message?.message_id ?? update.update_id}`,
          respond,
          replyTo,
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
        const apply = () => this.daddy.rename(groupId, rename[1]);
        const board = this.api.applyUpdateEffect?.(this.store, 'rename', apply) ?? apply();
        await this.api.send(
          destination,
          this.t('Session renamed: {title}', { title: board.group.title }),
        );
        return true;
      }
      const pool = text.match(/^\/pool(?:\s+([1-8]))?$/);
      const repo = text.match(/^\/repo(?:\s+(.+))?$/);
      if (repo) {
        const pending = this.store.setting<{ workspaceId?: string; expiresAt: string }>(
          this.creationKey(destination),
        );
        const creating = pending && pending.expiresAt > now() && pending.workspaceId;
        if (repo[1] === 'default' && groupId && !creating) {
          this.authorize(destination, groupId);
          this.store.setSetting(this.repoKey(destination, groupId), null);
          await this.api.send(destination, this.t('Using workspace defaults'));
          return true;
        }
        if (!creating && !groupId) throw new Error(this.t('Start a daddy session first.'));
        if (!creating) this.authorize(destination, groupId!);
        await this.repository({
          destination,
          ownerId: pair.userId,
          groupId: creating ? undefined : groupId,
          workspace: creating
            ? this.daddy.workspaces.get(creating)
            : this.daddy.board(groupId!).workspace!,
          input: repo[1] && repo[1] !== 'default' ? { path: repo[1] } : undefined,
          creationExpiresAt: creating ? pending!.expiresAt : undefined,
          expiresAt: new Date(Date.now() + 10 * 60000).toISOString(),
        });
        return true;
      }
      if (text === '/models' && groupId) {
        await respond(() => this.models(groupId, destination));
        return true;
      }
      if (/^\/(instructions|skill)(?:\s|$)/.test(text)) {
        if (!groupId) throw new Error(this.t('Start a daddy session first.'));
        this.authorize(destination, groupId);
        const effectKey = this.effectKey('instructions');
        const previous = this.store.effectResult<ReturnType<Daddy['board']>>(effectKey);
        let snapshot = previous?.result.group.instructions;
        if (!previous) {
          snapshot = this.daddy.group(groupId).instructions;
          const instructions = await instructionCommand(text, snapshot, (url) =>
            new InstructionSources().import({ kind: 'github', url }),
          );
          if (instructions)
            snapshot = (await this.daddy.settings(groupId, { instructions }, effectKey)).group
              .instructions;
        }
        await this.api.send(
          destination,
          new TelegramText().add(instructionLines(snapshot, this.locale()).join('\n')),
        );
        return true;
      }
      if (text === '/presets') {
        await respond(() =>
          this.api.send(
            destination,
            new TelegramText()
              .add('🧩 ' + this.t('Presets'), 'bold')
              .add(
                '\n\n' +
                  presetLines(new InstructionPresets(this.store).list(), this.locale()).join('\n'),
              ),
          ),
        );
        return true;
      }
      const presetName = text.match(/^\/preset\s+(.+)$/)?.[1];
      if (presetName) {
        if (!groupId) throw new Error(this.t('Start a daddy session first.'));
        this.authorize(destination, groupId);
        const library = new InstructionPresets(this.store),
          preset = library.get(findPreset(library.list(), presetName).id);
        const board = await this.daddy.settings(
          groupId,
          {
            instructions: selectPreset(this.daddy.group(groupId).instructions, preset),
          },
          this.effectKey('preset'),
        );
        await this.api.send(
          destination,
          new TelegramText()
            .add(this.t('Preset enabled for this session'), 'bold')
            .add('\n\n' + instructionLines(board.group.instructions, this.locale()).join('\n')),
        );
        return true;
      }
      if (pool && groupId) {
        if (pool[1]) return this.callback(`dad:pool:${groupId}:${pool[1]}`, destination);
        await respond(() => this.callback(`dad:pool:${groupId}`, destination));
        return true;
      }
      if (text === '/status' && (groupId || !privateChat)) {
        await respond(async () => {
          const selected = groupId ?? this.groupAt(destination);
          if (selected) await this.showStatus(selected, destination);
        });
        return true;
      }
      if ((text === '/pause' || text === '/resume') && groupId) {
        await this.changeRunState(text === '/pause' ? 'pause' : 'resume', groupId, destination);
        return true;
      }
      if (/^\/(author|reviewer)\b/.test(text)) {
        await this.api.send(destination, this.t('Tell daddy. I’ll deal with the crew.'));
        return true;
      }
      if (text.startsWith('/')) return !privateChat;
      const pending = this.store.setting<{ expiresAt: string }>(this.creationKey(destination));
      if ((!groupId && privateChat) || (pending && pending.expiresAt > now())) {
        this.store.setSetting(this.creationKey(destination), {
          text,
          expiresAt: new Date(Date.now() + 10 * 60000).toISOString(),
        });
        await this.api.send(
          destination,
          workspacePicker(this.locale(), this.daddy.workspaces.list()),
        );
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
      if (error instanceof Error && 'code' in error && error.code === 'ERR_SQLITE_ERROR')
        throw error;
      const message =
        error instanceof AppError && error.code === 'ambiguous_write'
          ? this.t(
              'Telegram may have created the topic. Open that topic and send /attach followed by the daddy session ID; do not create a duplicate.',
            )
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
      const row = this.store.db
        .prepare(
          "SELECT id FROM messages WHERE task_id=? AND json_extract(data,'$.sender')='agent' AND json_extract(data,'$.phase')='final' ORDER BY rowid DESC LIMIT 1",
        )
        .get(group.id);
      if (typeof row?.id === 'string' && this.store.messageById(group.id, row.id)?.needsReply)
        this.onEvent({ ...event, data: { messageId: row.id, reminder: true } });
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
