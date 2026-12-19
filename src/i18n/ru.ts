/** English source copy is the stable key; protocol values and user content are not translated. */
export const ru: Record<string, string> = {
  'Waiting for Codex quota to recover': 'Ждём восстановления квоты Codex',
  'Continue in the private bot chat.': 'Продолжи в личке бота.',
  'The CI waiver reason must be at most {limit} characters.':
    'Причина исключения для CI должна быть не длиннее {limit} символов.',
  'Reason for waiving CI checks': 'Причина исключения для проверок CI',
  'Waive CI checks': 'Разрешить исключение для проверок CI',
  'This action expired. Open a fresh card.': 'Действие устарело. Открой новую карточку.',
  'This question has expired or belongs to a different topic.':
    'Вопрос устарел или относится к другой теме.',
  'Use /help export and /help presets in the private bot chat.':
    'В личке отправь /help export или /help presets.',
  'The instruction set file is too large': 'Файл инструкций слишком большой',
  'Instructions saved.': 'Инструкции сохранены.',
  'Preset deleted.': 'Пресет удалён.',
  'Session deletion requested.': 'Удаление сессии запрошено.',

  'Resources are available again. Saved work can continue; no manual process cleanup is needed.':
    'Ресурсов снова хватает. Сохранённую работу можно продолжать; вручную останавливать процессы не нужно.',
  'Choose an agent and model with /models inside a session. Use Add workspace to connect a repository.':
    'Агент и модель выбираются через /models внутри сессии. Репозиторий подключается кнопкой «Добавить воркспейс».',
  'Modules on this server': 'Модули на сервере',
  'Modules connect daddy to agents and repository services. A workspace is the repository you want to work on.':
    'Модули подключают движки агентов и сервисы репозиториев. Воркспейс — конкретный репозиторий для твоих задач.',
  'Missing modules can be added by rerunning the installer on this server. Keep the currently enabled modules selected.':
    'Отсутствующий модуль добавляется через установщик на сервере. При выборе сохрани галочки уже включённых модулей.',
  'Open the session you want to rename.': 'Открой сессию, которую хочешь переименовать.',
  'Send /rename followed by the new session name. Its Telegram topic will be renamed too.':
    'Пришли /rename и новое название. Название темы Telegram тоже изменится.',
  'Session renamed: {title}': 'Сессия переименована: {title}',
  'Choose a session name between 1 and 200 characters':
    'Название сессии должно содержать от 1 до 200 символов.',
  'Rename a session and its connected Telegram topic': 'Переименовать сессию и её тему Telegram',
  'Optional: send /new followed by your task description. The session and topic will use that description as their name.':
    'Можно сразу написать /new и описание задачи. По нему daddy назовёт сессию и тему.',
  'Working copy settings': 'Настройки рабочих копий',
  'Automatic: daddy creates separate working folders for this session and removes them after saving results when you delete it.':
    'Автоматически: daddy сам создаст отдельные папки для сессии. При её удалении сначала сохранит результаты, затем уберёт копии.',
  'Prepared copies: an administrator must provide free Arcadia checkouts on this server. Use this only if you manage that pool yourself.':
    'Готовые копии: на сервере должны быть заранее подключённые и свободные папки Arcadia. Этот вариант нужен, только если ты сам управляешь такими копиями.',
  'Create copies automatically (recommended)': 'Создавать автоматически — рекомендуется',
  'Use prepared server copies': 'Выдавать заранее подготовленные копии',
  'Resources restored': 'Ресурсов снова достаточно',
  'Waiting for server resources': 'Работа ждёт свободных ресурсов',
  'Disk free: {disk} GiB · Used: {percent}% · RAM available: {memory} GiB':
    'На диске свободно {disk} ГиБ · Занято {percent}% · Доступно RAM: {memory} ГиБ',
  'Saved questions will continue. Work paused by the monitor resumes after checking its state.':
    'Продолжаю сохранённые вопросы. Задачи, остановленные монитором, возобновятся после проверки состояния.',
  'Safe recovery has not cleared the limit. Your questions and working files are saved; daddy will report what still needs attention.':
    'Безопасной очистки пока недостаточно. Вопросы и рабочие файлы сохранены; daddy объяснит, что ещё мешает продолжить.',
  'There is not enough room to start the maintenance agent. Your questions and working files are saved.':
    'Ресурсов не хватает даже для запуска восстановления. Твои вопросы и рабочие файлы сохранены.',
  'The resource monitor has asked daddy to inspect and repair this. Your questions are saved; ordinary work waits for the resource check.':
    'Монитор уже передал daddy просьбу разобраться и восстановить ресурсы. Вопросы сохранены; обычная работа ждёт повторной проверки.',
  'The monitor has asked daddy to recover resources. Your messages and working files are saved.':
    'Монитор попросил daddy восстановить ресурсы. Сообщения и рабочие файлы сохранены.',
  'Repository URL or server folder': 'URL репозитория или папка на сервере',
  'Repository service': 'Сервис репозитория',
  'Detect from address': 'Определить по адресу',
  'Choose the service explicitly for a company Git server.':
    'Для корпоративного Git-сервера выбери модуль явно.',
  'Repository for the next message': 'Репозиторий для следующего сообщения',
  'Repository for this session': 'Репозиторий для этой сессии',
  'Workspace source': 'Источник воркспейса',
  'Repository settings (advanced)': 'Настройки репозитория',
  'A workspace is a repository URL or a source folder. daddy gives every worker a separate copy.':
    'Воркспейс — это URL репозитория или исходная папка. daddy выдаст каждому воркеру отдельную копию.',
  'Save a repository under a familiar name. daddy will prepare a copy for every worker.':
    'Дай репозиторию понятное имя. Копии для воркеров daddy подготовит сам.',
  'Paste a GitHub or GitLab repository URL, or choose an existing Git folder or Arcadia mount.':
    'Вставь URL репозитория GitHub или GitLab, либо выбери папку Git или маунт Arcadia.',
  'Choose the repository service.': 'Выбери сервис репозитория.',
  'Choose an enabled repository service.': 'Выбери включённый модуль репозитория.',
  'Send the path of an existing Arcadia mount, for example ~/arcadia.':
    'Пришли путь к подключённой Arcadia, например ~/arcadia.',
  'Send an HTTPS or SSH repository URL, or an existing server folder.':
    'Пришли HTTPS- или SSH-адрес репозитория, либо путь к папке на сервере.',
  'Send a repository URL or an absolute server path.':
    'Пришли URL репозитория или полный путь на сервере.',
  'Send a short name, for example Work or My app.':
    'Пришли короткое имя, например Work или Моё приложение.',
  'You can also send /repo followed by a repository URL or server path.':
    'Можно прислать /repo и URL репозитория или путь на сервере.',
  'Use an HTTPS or SSH repository URL without passwords, query parameters or fragments':
    'Нужен HTTPS- или SSH-адрес репозитория без пароля, параметров запроса и фрагмента.',
  'The mount pool is available only for Arcadia': 'Пул маунтов доступен только для Arcadia.',
  'The remote has no default branch; choose a base branch':
    'В репозитории не задана основная ветка. Укажи начальную ветку.',
  'The selected branch does not exist in the remote repository':
    'В удалённом репозитории нет выбранной ветки.',
  'Register repository URLs or server folders as workspaces':
    'Добавить URL репозитория или папку сервера как воркспейс',
  'HTTPS/SSH repository URL or absolute server folder':
    'HTTPS/SSH-адрес репозитория или полный путь на сервере',
  'repository module for this source': 'модуль репозитория для этого источника',
  'repository URL or folder for this session only':
    'URL репозитория или папка только для этой сессии',
  'repository URL or folder for this message only':
    'URL репозитория или папка только для этого сообщения',
  'Inspect or choose an agent CLI used by this service':
    'Посмотреть или выбрать CLI агента для этого сервиса',
  'Install the latest stable agent CLI on the service host':
    'Установить актуальную стабильную версию CLI агента на сервере',
  'Restore the previous agent CLI version': 'Вернуть предыдущую версию CLI агента',
  'Inspect server-side agent CLI updates': 'Показать состояние обновлений CLI агентов',
  'Choose an agent executable on the service host; restart when idle':
    'Выбрать CLI агента на сервере и перезапустить свободный сервис',
  'Check resources, credentials and enabled agent adapters without running a model':
    'Проверить ресурсы, аккаунты и включённые адаптеры без запуска модели',
  'query enabled agent model catalogues again':
    'Повторно запросить каталоги моделей включённых агентов',
  'List available agent models and reasoning efforts':
    'Показать доступные модели агентов и уровни рассуждений',
  'agent module ID': 'ID модуля агента',
  'agent CLI is already up to date': 'Уже установлена актуальная версия CLI агента',
  'No matching previous agent CLI version is available':
    'Подходящая предыдущая версия CLI недоступна',
  'This agent CLI confirmation expired or was already used. Open Updates again.':
    'Подтверждение смены CLI истекло или уже использовано. Открой «Обновления» заново.',
  'Agent CLI updates are disabled': 'Обновления CLI агентов отключены',
  'A {name} update is already in progress': 'Обновление {name} уже выполняется',
  'agent CLI update interrupted. The selected CLI was preserved; open Updates to retry.':
    'Обновление CLI прервано. Выбранная версия сохранена; открой «Обновления», чтобы повторить попытку.',
  'Agent CLI package checksum mismatch': 'Контрольная сумма пакета CLI не совпала',
  'Managed updates are not provided by this adapter':
    'Этот адаптер не поддерживает установку обновлений через daddy',
  'Managed updates require Linux x64 or ARM64':
    'Для управляемых обновлений нужен Linux x64 или ARM64',
  'Managed updates require Linux glibc x64 or ARM64':
    'Для управляемых обновлений нужен Linux с glibc, x64 или ARM64',
  '{name} overrides the selected CLI': 'Выбранный CLI переопределён переменной {name}',

  'Open Updates to install {name} directly on this server.':
    'Открой «Обновления», чтобы установить {name} прямо на этом сервере.',
  'Open the release notes for installation instructions.':
    'Инструкции по установке — в описании релиза.',
  'Update {name}': 'Обновить {name}',
  'Roll back {name}': 'Откатить {name}',
  'Roll back {name} to {version}': 'Откатить {name} до {version}',
  '{name} update in progress': '{name} обновляется',
  '{name} update failed': 'Не удалось обновить {name}',
  '{name} update started': 'Обновление {name} началось',
  '{name} version selected': 'Версия {name} переключена',
  'Choose the CLI to update. daddy checks it before switching; running agents finish on their current version.':
    'Выбирай, кого обновить. daddy проверит новую версию, а запущенные агенты спокойно закончат на своей.',
  'Check for CLI updates': 'Проверить новые версии CLI',
  'CLI installation details': 'Где установлен CLI',
  'Confirm CLI change': 'Подтвердить смену версии CLI',
  'Install or roll back an agent CLI in Updates on the website or Telegram, or use daddy runtime update --engine <id> --yes.':
    'Обновить или откатить CLI можно в «Обновлениях» на сайте и в Telegram. В терминале: daddy runtime update --engine <id> --yes.',
  'Add presets': 'Добавить пресеты',
  'Hide available presets': 'Скрыть доступные пресеты',
  'Saved instructions you can reuse. Select a preset, then choose which parts daddy and workers should use.':
    'Пресет — это сохранённый набор инструкций. Подключай нужные и выбирай, какие части достанутся daddy и воркерам.',
  'No presets yet. Create a set of instructions you want to reuse, or just write your instructions below.':
    'Пресетов пока нет. Создай набор на будущее или просто напиши свои пожелания ниже.',
  'Back to session instructions': 'К инструкциям сессии',
  'Save and use in this session': 'Сохранить и подключить к сессии',
  'Who are these instructions for?': 'Кому даём инструкции?',
  'Tell daddy how to work: tone, rules and skills. Everything here applies only to this session.':
    'Объясни папочке, как тебе удобно: стиль общения, правила, навыки. Это настройки только для этой сессии.',
  'Import or export instructions': 'Перенести инструкции',
  'Loading presets…': 'Загружаю пресеты…',
  'Check presets again': 'Повторить загрузку пресетов',

  Confirm: 'Подтвердить',
  'confirm the displayed version and start the operation':
    'подтвердить указанную версию и начать операцию',
  'Managed by daddyloop': 'Установлен через daddyloop',
  'Roll back to {version}': 'Откатить до {version}',
  'Back to updates': 'К обновлениям',
  'Last update failed': 'Последнее обновление не удалось',
  'The server will validate this version before switching. Running agents finish on their current version; subsequent turns use the selected version.':
    'Сервер проверит эту версию перед переключением. Запущенные агенты закончат текущую работу на старой версии; следующие запуски будут на выбранной.',
  'Your models, chats and login stay in place. The previous CLI remains available for rollback.':
    'Модели, переписка и авторизация сохранятся. Предыдущая версия CLI останется доступна для отката.',
  'This confirmation is valid for 10 minutes.': 'Подтверждение действует 10 минут.',
  'New agent turns will use this version. Running agents were not interrupted.':
    'Следующие запуски агентов будут использовать эту версию. Работающие агенты не прерывались.',
  'The selected CLI was preserved. Open Updates to try again.':
    'Текущая версия CLI сохранена. Открой «Обновления», чтобы повторить попытку.',
  'Download and validation run on the server. You can close Telegram; the bot will report the result.':
    'Скачивание и проверка идут на сервере. Можно закрыть Telegram — бот сообщит результат.',
  'Run again with --yes to confirm, or use Updates in Telegram.':
    'Повтори команду с --yes для подтверждения или открой «Обновления» в Telegram.',
  Language: 'Язык',
  'Interface language': 'Язык интерфейса',
  Save: 'Сохранить',
  Cancel: 'Отмена',
  Close: 'Закрыть',
  English: 'English',
  Русский: 'Русский',
  'Language saved.': 'Язык сохранён.',
  Tasks: 'Задачи',
  Task: 'Задача',
  Status: 'Статус',
  Author: 'Автор',
  Reviewer: 'Ревьюер',
  author: 'автор',
  reviewer: 'ревьюер',
  chat: 'чат',
  findings: 'замечания',
  activity: 'события',
  context: 'контекст',
  group: 'группа',
  Models: 'Модели',
  Model: 'Модель',
  Reasoning: 'Уровень рассуждений',
  'Model default': 'По умолчанию модели',
  'Agents & models': 'Агенты и модели',
  Notifications: 'Уведомления',
  'Notification settings': 'Настройки уведомлений',
  Updates: 'Обновления',
  'Check for updates': 'Проверить обновления',
  'Check now': 'Проверить сейчас',
  'Current version': 'Текущая версия',
  'Latest version': 'Последняя версия',
  'Update available': 'Доступно обновление',
  'Up to date': 'Актуальная версия',
  'Not checked yet': 'Ещё не проверялось',
  'Checking…': 'Проверка…',
  'Check failed': 'Проверка не удалась',
  'Configured executable': 'Используемый CLI',
  'Bundled with daddyloop': 'Встроен в daddyloop',
  'External CLI': 'Внешний CLI',
  'Integration not available': 'Интеграция пока недоступна',
  'Refresh model list': 'Обновить список моделей',
  'Refreshing…': 'Обновление…',
  'Cached for up to 5 minutes. Refresh queries the CLI again.':
    'Кеш до 5 минут. Кнопка обновления повторно запрашивает CLI.',
  'Retrieved: {time}': 'Получено: {time}',
  'Version: {version}': 'Версия: {version}',
  'New tasks keep these defaults. Existing jobs keep their recorded model.':
    'Эти настройки применяются к новым задачам. Запущенные задания сохраняют свою модель.',
  'The model list is provided by your CLI and account, not maintained in daddyloop.':
    'Список моделей предоставляет твой CLI и аккаунт. В daddyloop он не задаётся вручную.',
  'Review workspace': 'Рабочее пространство',
  'Your review workspace': 'Твоё рабочее пространство',
  'New from ticket': 'Новая задача из тикета',
  'Attach a PR': 'Подключить PR',
  'Try a demo loop': 'Попробовать демо',
  'Start from a ticket': 'Начать с тикета',
  'Import the requirements, choose the agents, and begin a conversation.':
    'Импортируй требования, выбери агентов и начни обсуждение.',
  'GitHub issue or Tracker ticket': 'GitHub issue или тикет Tracker',
  'Preview ticket': 'Посмотреть тикет',
  'Repository path on the service host': 'Путь к репозиторию на сервере',
  'Each author gets a separate working copy. The source checkout is preserved.':
    'У каждого автора своя рабочая копия. Исходный репозиторий сохраняется.',
  'Author for this ticket': 'Автор этого тикета',
  'Reviewer for this group': 'Ревьюер группы',
  'Shared reviewer (inherited from parent)': 'Общий ревьюер (из родительской задачи)',
  'Publish finished reviews automatically': 'Публиковать готовые ревью автоматически',
  'The reviewer sends comments to the author without waiting for you.':
    'Ревьюер передаёт замечания автору, не дожидаясь тебя.',
  'Create a PR after implementation': 'Создать PR после реализации',
  'Start with discussion. When you start implementation, the saved result enters the review loop automatically.':
    'Начни с обсуждения. После запуска реализации результат автоматически попадёт на ревью.',
  'Import ticket and start chat': 'Импортировать тикет и начать чат',
  'Importing…': 'Импорт…',
  'Start implementation': 'Начать реализацию',
  'Submit for review': 'Отправить на ревью',
  'Add child ticket': 'Добавить дочерний тикет',
  'Apply to': 'Применить к',
  'Selected task / shared reviewer group': 'Выбранной задаче / общему ревьюеру',
  'Defaults for new tasks': 'Новые задачи',
  'Save this author': 'Сохранить автора',
  'Save reviewer': 'Сохранить ревьюера',
  'Concurrent agents': 'Одновременные агенты',
  'Save defaults': 'Сохранить настройки',
  'Settings saved. Queued/running jobs keep their recorded profile.':
    'Настройки сохранены. Задания в очереди и в работе сохраняют свой профиль.',
  'Enable Telegram notifications': 'Включить уведомления Telegram',
  'Notify me': 'Уведомлять меня',
  'When work finishes or needs my input': 'Когда работа завершена или нужен мой ответ',
  'All agent replies and review milestones': 'Все ответы агентов и этапы ревью',
  'Save notifications': 'Сохранить уведомления',
  'Notification preferences saved.': 'Настройки уведомлений сохранены.',
  'Send updates to your paired private Telegram bot chat.':
    'Отправлять обновления в привязанный личный чат Telegram.',
  Pause: 'Пауза',
  Resume: 'Продолжить',
  Retry: 'Повторить',
  'Retry task': 'Повторить задачу',
  'Retry review': 'Повторить ревью',
  Reopen: 'Открыть снова',
  Complete: 'Завершено',
  'Needs your input': 'Нужен твой ответ',
  'Needs input': 'Нужен ответ',
  'Discussing ticket': 'Обсуждение тикета',
  'Author is implementing': 'Автор реализует задачу',
  'Ready to submit': 'Готово к отправке',
  'Creating PR': 'Создание PR',
  'Queued for review': 'В очереди на ревью',
  Queued: 'В очереди',
  'Reviewer is working': 'Ревьюер работает',
  'Review ready': 'Ревью готово',
  'Author is fixing': 'Автор исправляет',
  'Waiting for changes': 'Ожидаем изменения',
  'Waiting for checks': 'Ожидаем проверки',
  'Plan approval': 'Принятие плана',
  Paused: 'На паузе',
  Findings: 'Замечания',
  Activity: 'События',
  Context: 'Контекст',
  Decisions: 'Решения',
  'Publish review': 'Опубликовать ревью',
  'Publish demo review': 'Опубликовать деморевью',
  'Approve plan': 'Принять план',
  'Discuss with reviewer': 'Обсудить с ревьюером',
  'Send message': 'Отправить сообщение',
  'Connect to workspace': 'Подключиться',
  'Local access token': 'Локальный токен доступа',
  'Close dialog': 'Закрыть окно',
  'Devices and connections': 'Устройства и подключения',
  'Open PR': 'Открыть PR',
  'Open ticket': 'Открыть тикет',
  'Round {v0} of {v1}': 'Раунд {v0} из {v1}',
  '{label} model': 'Модель: {label}',
  '{label} effort': 'Уровень рассуждений: {label}',
  'Message {role}': 'Сообщение: {role}',
  'Message {role}, or / for commands…': 'Сообщение: {role}, или / для команд…',
  'Choose a task': 'Выбрать задачу',
  'Search tasks…': 'Поиск задач…',
  'Choose a parent task first.': 'Сначала выбери родительскую задачу.',
  'Agent models': 'Модели агентов',
  'Telegram notifications': 'Уведомления Telegram',
  'Filter models…': 'Поиск моделей…',
  'Enter continue · Esc cancel': 'Enter — продолжить · Esc — отмена',
  'Esc to return · your conversation draft is preserved':
    'Esc — назад · черновик сообщения сохранён',
  'Connected to your service': 'Подключено к сервису',
  'Offline · reconnecting': 'Нет связи · переподключение',
  'Connecting…': 'Подключение…',
  Send: 'Отправить',
  Settings: 'Настройки',
  'Loading…': 'Загрузка…',
  'Request failed': 'Запрос не удался',
};
Object.assign(ru, {
  '(configured)': '(настроено)',
  '. Existing files and other processes are preserved.':
    '. Существующие файлы и другие процессы сохраняются.',
  '. Notifications start after private-chat pairing.':
    '. Уведомления начнут приходить после привязки личного чата.',
  '. This task gets its own author and shares the group reviewer.':
    '. У задачи будет свой автор и общий ревьюер группы.',
  'A persistent session for this task': 'Постоянная сессия этой задачи',
  'A second pair of eyes,\nwithout the back-and-forth.':
    'Независимый взгляд\nбез постоянных переключений.',
  'AUTHOR THREAD': 'СЕССИЯ АВТОРА',
  'REVIEWER THREAD': 'СЕССИЯ РЕВЬЮЕРА',
  'REVIEWED HEAD': 'ПРОВЕРЕННАЯ РЕВИЗИЯ',
  BASE: 'БАЗА',
  'Add a child ticket': 'Добавить дочерний тикет',
  'All tasks': 'Все задачи',
  'Approve after the review and checks finish': 'Принять после ревью и проверок',
  'Approved plan': 'Принятый план',
  'Approved plan ·': 'Принятый план ·',
  'Ask about a failure scenario, challenge an assumption, or discuss a specific comment. This is the same reviewer who checks the changes.':
    'Обсуди сценарий сбоя, предположение или конкретное замечание. Это тот же ревьюер, который проверяет изменения.',
  'Ask about a finding, or paste a comment link…':
    'Спроси о замечании или вставь ссылку на комментарий…',
  'Attach a GitHub pull request or GitLab merge request.': 'Подключи GitHub PR или GitLab MR.',
  'Attach a pull request': 'Подключить pull request',
  'Attach and start review': 'Подключить и начать ревью',
  'Author session': 'Сессия автора',
  'Author:': 'Автор:',
  'Automatic publication': 'Автоматическая публикация',
  'Automation settings': 'Настройки автоматизации',
  'Browser notifications enabled': 'Уведомления браузера включены',
  'Built for a calmer review cycle.': 'Для спокойной работы над ревью.',
  'CI waiver reason': 'Причина исключения CI',
  CONNECTIONS: 'ПОДКЛЮЧЕНИЯ',
  'Child of': 'Дочерняя задача для',
  'Choose a separate worker for each task and a shared reviewer for its group.':
    'Выбери отдельного автора для каждой задачи и общего ревьюера группы.',
  'Choose which updates reach your private Telegram chat.':
    'Выбери, какие обновления получать в личном чате Telegram.',
  'Code implementation': 'Реализация кода',
  Comment: 'Комментарий',
  Completed: 'Завершённые',
  'Completed reviews publish automatically when the session is idle.':
    'Готовые ревью публикуются автоматически, когда сессия свободна.',
  'Connect credentials locally with': 'Подключи аккаунт на хосте командой',
  'Connect the phone to the same private network, then open a one-use login link. Closing your laptop or the browser does not stop the service.':
    'Подключи телефон к той же частной сети и открой одноразовую ссылку входа. Закрытие ноутбука или браузера не останавливает сервис.',
  'Connect to the service running on your machine.': 'Подключись к сервису на своём сервере.',
  'Connect your bot once on the host:': 'Один раз подключи бота на сервере:',
  'Connecting to your workspace…': 'Подключение к рабочему пространству…',
  'Copy link': 'Копировать ссылку',
  'Create phone login link': 'Создать ссылку для телефона',
  'Created on first run': 'Создаётся при первом запуске',
  'Credential configured': 'Аккаунт подключён',
  'Credential needed': 'Нужно подключить аккаунт',
  DEMO: 'ДЕМО',
  'DEMO FIXTURE': 'ДЕМО',
  'Decisions made during review will be kept here, so the next round remembers why a finding was withdrawn or deferred.':
    'Здесь сохраняются решения ревью, чтобы на следующем раунде было понятно, почему замечание сняли или отложили.',
  'Description and comments will be saved with the task.':
    'Описание и комментарии сохранятся вместе с задачей.',
  'Devices & connections': 'Устройства и подключения',
  'Discuss findings with the reviewer. Publish when you’re ready.':
    'Обсуди замечания с ревьюером. Публикация зависит от политики задачи.',
  'Discuss requirements and ask about progress. Published feedback reaches this session automatically.':
    'Обсуждай требования и ход работы. Опубликованные замечания поступают в эту сессию автоматически.',
  'Discuss the task with the author…': 'Обсуди задачу с автором…',
  'Dismiss error': 'Закрыть ошибку',
  'Draft findings': 'Черновые замечания',
  'Drafts stay with you until you publish. The author receives the final, published comments.':
    'Автор получает итоговые опубликованные замечания согласно политике задачи.',
  'Enable browser notifications too': 'Включить также уведомления браузера',
  Event: 'Событие',
  'Existing author session': 'Существующая сессия автора',
  'Find your access token with': 'Токен доступа можно получить командой',
  'Findings will appear here as the reviewer saves them.':
    'Здесь появятся замечания по мере работы ревьюера.',
  'GiB RAM available': 'ГиБ RAM доступно',
  'GiB disk free ·': 'ГиБ на диске ·',
  'GiB in service budget': 'ГиБ в лимите сервиса',
  'Give the reviewer the original intent, not just the diff.':
    'Расскажи ревьюеру о цели изменения и исходных требованиях.',
  'Hand control of this session to daddyloop before attaching it.':
    'Перед подключением передай эту сессию под управление daddyloop.',
  'Human CI decision': 'Решение по CI',
  'Human approval before implementation': 'Принятие человеком перед реализацией',
  'I publish each review': 'Я публикую каждое ревью',
  'In progress': 'В работе',
  'Independent reviewer': 'Независимый ревьюер',
  'Keep the author moving. Give every change an independent review.':
    'Автор продолжает работу, каждое изменение получает независимую проверку.',
  'Leave off to discuss and publish each draft yourself.':
    'Выключи, чтобы обсуждать и публиковать каждый черновик вручную.',
  'Local access only. Configure a permanent HTTPS address with daddy web on the host.':
    'Пока доступ только с хоста. Настрой постоянный HTTPS-адрес командой daddy web на сервере.',
  'Local by default. Reach a remote machine through an SSH tunnel.':
    'Сервис работает на хосте. Для удалённого доступа нужен постоянный HTTPS-адрес.',
  'Local installation': 'Установка на хосте',
  'Local repository path': 'Путь к репозиторию на хосте',
  'Make sense of the findings.': 'Разберись в замечаниях.',
  'Manual publication': 'Ручная публикация',
  'Manual publication by default': 'Ручная публикация по умолчанию',
  'Automatic publication by default': 'Автоматическая публикация по умолчанию',
  'Markdown plan': 'План в Markdown',
  'Maximum review rounds': 'Максимум раундов ревью',
  'Moving through the loop': 'Идут по рабочему циклу',
  'Need your attention': 'Нужен твой ответ',
  'Needs attention': 'Требуют внимания',
  'New agent jobs are held:': 'Новые задания агентов приостановлены:',
  'No linked plan': 'Нет связанного плана',
  'Nothing in this view.': 'В этом разделе пока пусто.',
  'One reviewer ·': 'Один ревьюер ·',
  'Open comment': 'Открыть комментарий',
  'Opening your task…': 'Открытие задачи…',
  'Optional: resume an existing author': 'Необязательно: продолжить существующую сессию автора',
  'Original requirements': 'Исходные требования',
  'Paired browsers': 'Привязанные браузеры',
  'Paste your access token': 'Вставь токен доступа',
  'Pause task': 'Приостановить задачу',
  'Persisted events ·': 'Сохранённые события ·',
  'Personal workspace': 'Личное пространство',
  'Plans and code use the same loop': 'Планы и код проходят один рабочий цикл',
  'Preparing context and checking the repository…': 'Подготовка контекста и проверка репозитория…',
  'Private to you and the reviewer': 'Только для тебя и ревьюера',
  'Publication is a decision. A completed review is tied to a revision.':
    'Публикация привязана к политике задачи и проверенной ревизии.',
  'Publish completed reviews automatically': 'Публиковать готовые ревью автоматически',
  'Published findings': 'Опубликованные замечания',
  'Pull request or merge request URL': 'Ссылка на PR или MR',
  'Push the author’s completed fixes automatically':
    'Автоматически отправлять готовые исправления автора',
  'Raise this to run independent authors together. Each group still has only one active reviewer; host resource limits remain in force.':
    'Увеличь лимит для параллельной работы независимых авторов. Ревьюер каждой группы работает последовательно; ограничения ресурсов сохраняются.',
  'Reason for waiving checks…': 'Причина исключения из проверок…',
  'Reconcile with provider': 'Сверить с платформой',
  'Record waiver': 'Сохранить исключение',
  'Record why this exact revision may proceed without passing CI.':
    'Укажи, почему эту ревизию можно продолжить без успешного CI.',
  'Refresh tasks': 'Обновить задачи',
  'Require passing CI on the reviewed revision': 'Требовать успешный CI для проверенной ревизии',
  'Review complete. No remaining findings.': 'Ревью завершено. Открытых замечаний нет.',
  'Review publication': 'Публикация ревью',
  'Review tasks': 'Задачи на ревью',
  'Review type': 'Тип ревью',
  Revoke: 'Отозвать',
  Round: 'Раунд',
  'Run daddy telegram setup on the host, then open its private-chat pairing link.':
    'Выполни daddy telegram setup на хосте, затем открой ссылку привязки личного чата.',
  'Running on this machine': 'Работает на этом хосте',
  'Save settings': 'Сохранить настройки',
  'Separate from the reviewer’s conversation': 'Отдельно от разговора с ревьюером',
  'Shared reviewer': 'Общий ревьюер',
  'Stay close to the implementation.': 'Следи за реализацией.',
  'THE WORK BETWEEN AGENTS, HANDLED.': 'СОГЛАСОВАННАЯ РАБОТА АГЕНТОВ.',
  'TWO SESSIONS. ONE SHARED OUTCOME.': 'ДВЕ СЕССИИ. ОБЩИЙ РЕЗУЛЬТАТ.',
  'The author picks up the feedback from there.':
    'Дальше автор работает с опубликованными замечаниями.',
  'The runner creates separate working copies from this checkout.':
    'Сервис создаст отдельные рабочие копии этого репозитория.',
  'The service runs on the host. Your laptop is never a relay for your phone.':
    'Сервис работает на сервере. Ноутбук не участвует в соединении с телефоном.',
  'These permissions belong to you and remain outside the agent sessions.':
    'Этими разрешениями управляешь ты; агенты не могут их менять.',
  'Valid for five minutes and one use:': 'Действует пять минут для одного входа:',
  WORKSPACE: 'ПРОСТРАНСТВО',
  'Web address': 'Адрес сайта',
  'What should this change achieve? Include constraints and acceptance criteria.':
    'Чего должно достичь изменение? Укажи ограничения и критерии готовности.',
  'Working · updates appear here': 'В работе · обновления появятся здесь',
  Workspace: 'Рабочее пространство',
  'Your next review starts here.': 'Следующее ревью начинается здесь.',
  'Your review workspace.': 'Твоё рабочее пространство.',
  'active agent': 'активный агент',
  'author tasks': 'задач авторов',
  'is working': 'работает',
  of: 'из',
  runs: 'запусков',
  '· State stored on this machine': '· Состояние хранится на этом хосте',
  'CLI versions and update notifications': 'Версии CLI и уведомления об обновлениях',
  'Not installed': 'Не установлен',
  'Release notes': 'Описание релиза',
  'Updates are checked every {hours} hours. Running agents are never restarted automatically.':
    'Обновления проверяются каждые {hours} ч. Работающие агенты автоматически не перезапускаются.',
  'This CLI is part of the daddyloop release. Updating a system CLI does not replace it.':
    'Этот CLI входит в релиз daddyloop. Обновление системного CLI его не заменяет.',
  'Notify in Telegram about CLI updates': 'Уведомлять в Telegram об обновлениях CLI',
  '{v0} model': 'Модель: {v0}',
  '{v0} effort': 'Уровень рассуждений: {v0}',
});
Object.assign(ru, {
  'Discussing the task': 'Обсуждаем задачу',
  'The author is reading the requirements. Discuss the approach before implementation.':
    'Автор изучает требования. Можно обсудить подход перед реализацией.',
  'Author working': 'Автор работает',
  'Implementation and verification are in progress.':
    'Идёт реализация задачи и проверка изменений.',
  'Implementation ready': 'Реализация готова',
  'Changes are saved and ready to submit for review.':
    'Изменения сохранены и готовы к отправке на ревью.',
  'Creating the PR': 'Создаём PR',
  'The service is submitting saved changes for review.':
    'Сервис отправляет сохранённые изменения на ревью.',
  'Waiting for a free reviewer.': 'Задача ждёт свободного ревьюера.',
  'Review in progress': 'Идёт ревью',
  'The reviewer is checking the current revision.': 'Ревьюер проверяет текущую версию изменений.',
  'Comments are ready to publish.': 'Замечания готовы к публикации.',
  'Fixing the findings': 'Исправляем замечания',
  'The author is addressing published review comments.':
    'Автор работает с опубликованными замечаниями ревьюера.',
  'Changes need to be pushed': 'Нужна отправка изменений',
  "The author's work is saved locally. Next step: push.":
    'Работа автора сохранена локально. Следующий этап — push.',
  'Waiting for CI before review': 'Ждёт CI перед ревью',
  'Fixing failing CI': 'Исправляет упавшие проверки CI',
  'Worker assigned to fix failing CI': 'Воркер исправляет упавшие проверки CI',
  'Waiting for CI results before review': 'Ждёт появления проверок CI перед ревью',
  'Waiting for CI to finish before review': 'Ждёт завершения CI перед ревью',
  'Waiting for CI to pass after the worker investigated':
    'Воркер проверил сбой. Задача ждёт зелёного CI',
  'Paused after repeated planning': 'На паузе после повторного планирования',
  'Repeated architecture planning stopped': 'Повторный запуск архитектора остановлен',
  'Automatic planning repeated on the same published review without a recoverable plan':
    'Сервис повторно запросил план по тем же замечаниям. Подтверждённый план восстановить не удалось. Задача на паузе.',
  'Paused at the review round limit': 'На паузе по лимиту ревью',
  'Review round limit reached': 'Достигнут лимит раундов ревью',
  'Paused before review round {next}. Task limit: {limit}.':
    'Следующий раунд — {next}. Задача остановлена на лимите {limit}.',
  'This task reached its review round limit': 'Задача достигла своего лимита раундов ревью',
  'Waiting for CI': 'Ожидаем проверки',
  'Review is complete. Required checks must finish first.':
    'Ревью завершено. Осталось дождаться обязательных проверок.',
  'Plan needs approval': 'Нужно принять план',
  'The plan has passed review and is waiting for your decision.':
    'План прошёл ревью и ждёт твоего решения.',
  'The automatic loop is waiting for your decision.':
    'Автоматический цикл остановлен до твоего решения.',
  'Task paused': 'Задача на паузе',
  'Work is saved. Continue with /resume.': 'Работа сохранена. Продолжить можно командой /resume.',
  'Task complete': 'Задача завершена',
  'All configured stages are complete.': 'Все настроенные этапы задачи завершены.',
  'Plan approved': 'План принят',
  'Checks failed': 'Проверки не прошли',
  'The author will receive them automatically.': 'Автор получит их автоматически.',
  'Use the button below to open confirmation.': 'Нажми кнопку ниже, чтобы перейти к подтверждению.',
  'Round {round}': 'Раунд {round}',
  'Findings: {count}': 'Замечаний: {count}',
  'Revision:': 'Ревизия:',
  'CI: waived': 'CI: принято исключение',
  'CI: optional': 'CI: необязательны',
  'CI: passed': 'CI: пройдены',
  'CI: running': 'CI: в процессе',
  'CI: failed': 'CI: ошибка',
  'CI: no data': 'CI: нет данных',
  'Author reply': 'Ответ автора',
  'Reviewer reply': 'Ответ ревьюера',
  'Your tasks': 'Твои задачи',
  '{from}–{to} of {total}': '{from}–{to} из {total}',
  'No tasks yet. Start with': 'Пока задач нет. Начни с',
  'in daddy or attach a PR on the website.': 'в daddy или подключи PR на сайте.',
  'Publish review…': 'Опубликовать ревью…',
  'Open website ↗': 'Открыть на сайте ↗',
  'Open ticket ↗': 'Открыть тикет ↗',
  'Open PR ↗': 'Открыть PR ↗',
  Back: 'Назад',
  Next: 'Дальше',
  'How to use': 'Как пользоваться',
  demo: 'демо',
  Off: 'Выключены',
  'Quiet mode': 'Тихий режим',
  'All replies': 'Все ответы',
  'The bot answers commands but does not send task updates.':
    'Бот отвечает на команды, но не присылает обновления задач.',
  "I'll notify you when a task finishes or needs your decision. Agent replies stay in the workspace.":
    'Сообщу, когда задача завершится или понадобится твоё решение. Ответы агентов остаются в рабочем пространстве.',
  "I'll send author and reviewer replies and important task milestones.":
    'Буду присылать ответы автора, ревьюера и важные этапы задач.',
  'Only completion and decisions': 'Только итог и нужные решения',
  'Turn off': 'Выключить',
  'daddyloop connected': 'daddyloop подключён',
  'This chat is now connected to your workspace.':
    'Теперь этот чат связан с твоим рабочим пространством.',
  'status and quick access to results.': 'статус и быстрый переход к результату.',
  'completion and decisions, or all replies.': 'только итог и нужные решения, либо все ответы.',
  'Work stays on the server, even when your laptop is off.':
    'Работа продолжается на сервере, даже когда ноутбук выключен.',
  commands: 'команды',
  'choose a task': 'выбрать задачу',
  'view status': 'посмотреть статус',
  'message the author': 'написать автору',
  'discuss with the reviewer': 'обсудить с ревьюером',
  'pause the task': 'поставить на паузу',
  continue: 'продолжить',
  'retry interrupted work': 'повторить прерванную работу',
  'open publication confirmation': 'перейти к подтверждению публикации',
  'choose notifications': 'выбрать уведомления',
  'get a website login link': 'получить ссылку входа на сайт',
  '/author <id> message': '/author <id> текст',
  '/reviewer <id> message': '/reviewer <id> текст',
  'Use the first characters of the task ID in place of <id>.':
    'Вместо <id> достаточно первых символов номера задачи.',
  'Check the action result': 'Проверь результат действия',
  'Check the current task status before retrying.':
    'Посмотри текущий статус задачи перед повтором.',
  'Publish this review?': 'Опубликовать ревью?',
  'After publication the author receives the findings and the loop continues.':
    'После публикации автор получит замечания, и цикл продолжится.',
  'Confirmation is valid for 5 minutes.': 'Подтверждение действует 5 минут.',
  'Confirm publication': 'Подтвердить публикацию',
  'Back to task': 'К задаче',
  'Review published': 'Ревью опубликовано',
  'The workflow continues automatically.': 'Цикл работы продолжается автоматически.',
  'Open the workspace': 'Войти в рабочее пространство',
  'One-use link, valid for 5 minutes. Your phone must reach the service network.':
    'Одноразовая ссылка действует 5 минут. Телефон должен быть подключён к сети сервера.',
  'Open workspace ↗': 'Открыть рабочее пространство ↗',
  'Message sent to the author': 'Сообщение передано автору',
  'Message sent to the reviewer': 'Сообщение передано ревьюеру',
  'Your message is queued. Open the workspace for the conversation history.':
    'Сообщение поставлено в очередь. Историю можно открыть в рабочем пространстве.',
  'This is the interface language. Task and conversation content is kept in its original language.':
    'Это язык интерфейса. Содержимое задач и переписки сохраняется на исходном языке.',
  'Select an author or reviewer model independently.': 'Выбери модель автора и ревьюера отдельно.',
  'The configured CLI provides this list; no manual model table is maintained in daddyloop.':
    'Этот список предоставляет настроенный CLI; ручной таблицы моделей в daddyloop нет.',
  'CLI update available': 'Доступно обновление CLI',
  'CLI version changed': 'Версия CLI изменилась',
  Installed: 'Установлено',
  Available: 'Доступно',
  'The bundled CLI updates with daddyloop. A system CLI update does not change this copy.':
    'Встроенный CLI обновляется вместе с daddyloop. Обновление системного CLI не меняет эту копию.',
  'No running session has been restarted.': 'Работающие сессии не перезапускались.',
  'Automatic CLI update checks': 'Автоматическая проверка обновлений CLI',
  'CLI update notifications': 'Уведомления об обновлениях CLI',
});
Object.assign(ru, {
  On: 'Включено',
  default: 'по умолчанию',
  reviewing: 'ревью',
  implementing: 'реализация',
  YOU: 'ТЫ',
  REVIEWER: 'РЕВЬЮЕР',
  AUTHOR: 'АВТОР',
  'REVIEW DRAFT': 'ЧЕРНОВИК РЕВЬЮ',
  'PUBLISHED REVIEW': 'ОПУБЛИКОВАННОЕ РЕВЬЮ',
  'Waiting for the service': 'Ожидаем сервис',
  'A workspace for the work between agents.': 'Рабочее пространство для совместной работы агентов.',
  'The service is unavailable. Your console will reconnect automatically.':
    'Сервис недоступен. Консоль переподключится автоматически.',
  'Run daddy init on the service host, or daddy connect <https-url> on a client.':
    'Выполни daddy init на сервере или daddy connect <https-url> на клиенте.',
  '/refresh retries now. Ctrl+Q closes this client.':
    '/refresh повторяет подключение. Ctrl+Q закрывает этот клиент.',
  'Loading the selected conversation…': 'Загрузка выбранной переписки…',
  'Start with a ticket, attach a PR or try the demo.':
    'Начни с тикета, подключи PR или попробуй демо.',
  '/new      Start from a GitHub issue or Tracker ticket':
    '/new      Начать с GitHub issue или тикета Tracker',
  '/defaults Choose author and reviewer models': '/defaults Выбрать модели автора и ревьюера',
  '/attach   Connect an existing review': '/attach   Подключить существующее ревью',
  '/demo     Explore a complete review loop': '/demo     Попробовать полный цикл ревью',
  '/notifications  Telegram updates': '/notifications  Уведомления Telegram',
  'The service owns the agent sessions. Closing this console leaves the work running.':
    'Сессиями агентов управляет сервер. Закрытие консоли не останавливает работу.',
  '{v0}\n\nShared reviewer: {v1}\n\n{v2}': '{v0}\n\nОбщий ревьюер: {v1}\n\n{v2}',
  'This task has no group yet. /child adds a ticket with its own author and this reviewer.':
    'У задачи пока нет группы. /child добавит тикет со своим автором и этим же ревьюером.',
  '{v0} · {v1} findings': '{v0} · замечаний: {v1}',
  'General comment': 'Общий комментарий',
  'No findings in the current review.': 'В текущем ревью нет замечаний.',
  'ORIGINAL REQUIREMENTS': 'ИСХОДНЫЕ ТРЕБОВАНИЯ',
  'PERSISTENT SESSIONS': 'ПОСТОЯННЫЕ СЕССИИ',
  'Reviewer model: {v0}\nAuthor model: {v1}\nReviewer session: {v2}\nAuthor session: {v3}\nRepository: {v4}\nSource: {v5}':
    'Модель ревьюера: {v0}\nМодель автора: {v1}\nСессия ревьюера: {v2}\nСессия автора: {v3}\nРепозиторий: {v4}\nИсточник: {v5}',
  'ACTIVITY · latest persisted events': 'СОБЫТИЯ · последние сохранённые действия',
  'Discuss the ticket here. /implement starts code changes and the automatic review loop.':
    'Обсуди тикет здесь. /implement запускает реализацию и автоматический цикл ревью.',
  'Your author session starts after feedback is published.':
    'Сессия автора начинается после публикации замечаний.',
  'Your reviewer will report findings here.': 'Здесь появятся сообщения ревьюера.',
  'Write a message below. Use Tab to switch sessions; drafts stay with their recipient.':
    'Напиши сообщение ниже. Tab переключает сессии; черновики сохраняются у своих получателей.',
  'YOU · sending…': 'ТЫ · отправка…',
  'queued on the service': 'в очереди на сервере',
  'Ctrl+T choose task': 'Ctrl+T выбрать задачу',
  'Tab switch role': 'Tab сменить роль',
  'Sessions stay on host': 'Сессии остаются на хосте',
  'Exit safely with Ctrl+Q': 'Выход: Ctrl+Q',
  KEYBOARD: 'КЛАВИШИ',
  COMMANDS: 'КОМАНДЫ',
  'Enter          Send a message / run a typed command':
    'Enter          Отправить сообщение / выполнить команду',
  'Tab            Switch author and reviewer (or complete /command)':
    'Tab            Сменить роль или дополнить /команду',
  'Ctrl+T         Choose a task': 'Ctrl+T         Выбрать задачу',
  'PgUp / PgDn    Scroll conversation, findings or activity':
    'PgUp / PgDn    Прокрутить переписку, замечания или события',
  'Shift+Enter    New line (supported terminals)':
    'Shift+Enter    Новая строка (в поддерживаемых терминалах)',
  'Ctrl+J         New line on all terminals': 'Ctrl+J         Новая строка в любом терминале',
  'Ctrl+A / E     Start / end of line': 'Ctrl+A / E     Начало / конец строки',
  'Ctrl+W         Delete previous word': 'Ctrl+W         Удалить предыдущее слово',
  'Ctrl+C         Clear draft, then close the console':
    'Ctrl+C         Очистить черновик, затем закрыть консоль',
  'Ctrl+Q         Close console; service and agents continue':
    'Ctrl+Q         Закрыть консоль; сервер и агенты продолжат работу',
  'Esc            Close a menu or cancel attaching a PR':
    'Esc            Закрыть меню или отменить подключение PR',
  'Connect an existing review': 'Подключить существующее ревью',
  '1  PR / MR URL': '1  Ссылка на PR / MR',
  '2  Repository path': '2  Путь к репозиторию',
  '3  Original requirements': '3  Исходные требования',
  'Paste a clean HTTPS URL from GitHub, GitLab or Arcanum.':
    'Вставь HTTPS-ссылку из GitHub, GitLab или Arcanum.',
  'Use an absolute path on the service host. The original working copy is preserved.':
    'Укажи абсолютный путь на сервере. Исходная рабочая копия сохраняется.',
  'Tell both agents what this change should achieve. Paste multiple lines, then press Enter.':
    'Расскажи агентам о цели изменения. Вставь текст и нажми Enter.',
  'Esc cancels and preserves your current conversation draft.':
    'Esc отменяет действие и сохраняет черновик переписки.',
  'TASKS · {v0} matches · ↑ / ↓ to choose': 'ЗАДАЧИ · найдено: {v0} · ↑ / ↓ выбрать',
  'No tasks match this search.': 'Нет задач по этому запросу.',
  'No tasks yet. Esc, then /demo or /attach.': 'Задач пока нет. Esc, затем /demo или /attach.',
  'Draft cleared. Ctrl+C again closes only this console.':
    'Черновик очищен. Повторный Ctrl+C закроет консоль.',
  'Resize to at least 50 × 20.': 'Увеличь окно хотя бы до 50 × 20.',
  'Ctrl+Q closes this client.': 'Ctrl+Q закрывает этот клиент.',
  'Attach a review': 'Подключить ревью',
  'Keyboard & commands': 'Клавиши и команды',
  '{v0} · round {v1}/{v2} · {v3} · {v4}{v5}': '{v0} · раунд {v1}/{v2} · {v3} · {v4}{v5}',
  'manual publication': 'ручная публикация',
  'One host · persistent author and reviewer sessions':
    'Один хост · постоянные сессии автора и ревьюера',
  'COMMANDS · ↑↓ choose · Tab complete': 'КОМАНДЫ · ↑↓ выбрать · Tab дополнить',
  'GitHub issue URL or Tracker key': 'Ссылка на GitHub issue или ключ Tracker',
  'PR / MR URL': 'Ссылка на PR / MR',
  'Message {v0}, or / for commands…': 'Сообщение: {v0}, или / для команд…',
  'Enter / Esc close · PgUp / PgDn scroll': 'Enter / Esc закрыть · PgUp / PgDn прокрутить',
  'Sending message…': 'Отправка сообщения…',
  'Separate from the reviewer conversation': 'Отдельно от разговора с ревьюером',
  scrolled: 'прокручено',
  'Enter send  ·  Tab role  ·  Ctrl+T tasks  ·  PgUp/PgDn scroll  ·  Ctrl+J newline  ·  Ctrl+Q quit':
    'Enter отправить · Tab роль · Ctrl+T задачи · PgUp/PgDn прокрутка · Ctrl+J строка · Ctrl+Q выход',
  'Enter send · Tab role · /help · Ctrl+Q quit':
    'Enter отправить · Tab роль · /help · Ctrl+Q выход',
  'Connection unavailable; drafts preserved.': 'Связь недоступна; черновики сохранены.',
  '{v0} active agent · RAM free {v1} GiB · disk free {v2} GiB · service continues after exit':
    'Агентов: {v0} · RAM: {v1} ГиБ · диск: {v2} ГиБ · сервер продолжит работу после выхода',
  'Your service and agents continue after closing this console.':
    'Сервер и агенты продолжат работу после закрытия консоли.',
  'Only completion and situations needing my input':
    'Только завершение и случаи, где нужен мой ответ',
  'Ticket imported. Discuss it, then /implement starts implementation and automatic review.':
    'Тикет импортирован. Обсуди его, затем /implement запустит реализацию и ревью.',
  'Telegram notification preferences saved.': 'Настройки уведомлений Telegram сохранены.',
  'Saved. Run daddy telegram setup to pair your private bot chat.':
    'Сохранено. Привяжи личный чат командой daddy telegram setup.',
  'This field is required.': 'Это поле обязательно.',
  'Wait for model settings to load.': 'Дождись загрузки настроек моделей.',
  '{v0} profile saved: {v1}': 'Профиль {v0} сохранён: {v1}',
  'TELEGRAM NOTIFICATIONS': 'УВЕДОМЛЕНИЯ TELEGRAM',
  'Choose which updates reach your private bot chat.':
    'Выбери обновления для личного чата с ботом.',
  'Bot chat is paired.': 'Чат с ботом привязан.',
  'Pair the bot on the host with daddy telegram setup.':
    'Привяжи бота на сервере командой daddy telegram setup.',
  '{v0}\nAuthor: {v1}\n{v2}: {v3}\n\n{v4}': '{v0}\nАвтор: {v1}\n{v2}: {v3}\n\n{v4}',
  '{v0}\n{v1}\n\n{v2}\n\nAuthor: {v3}\nReviewer: {v4}\n\nDiscussion comes first. /implement starts code changes, PR creation and automatic review publication.':
    '{v0}\n{v1}\n\n{v2}\n\nАвтор: {v3}\nРевьюер: {v4}\n\nСначала обсуждение. /implement запускает реализацию, создание PR и автоматическую публикацию ревью.',
  'Refresh: /models refresh': 'Обновить: /models refresh',
  'DEFAULTS FOR NEW TASKS': 'НАСТРОЙКИ НОВЫХ ЗАДАЧ',
  'MODELS FOR THIS TASK': 'МОДЕЛИ ЭТОЙ ЗАДАЧИ',
  'Choose the role to configure.': 'Выбери роль для настройки.',
  'Choose a model. Type to filter.': 'Выбери модель. Ввод фильтрует список.',
  'Choose reasoning effort.': 'Выбери уровень рассуждений.',
  'CHILD TICKET · shared reviewer': 'ДОЧЕРНИЙ ТИКЕТ · общий ревьюер',
  'NEW TICKET · new review group': 'НОВЫЙ ТИКЕТ · новая группа ревью',
  'Paste a GitHub issue URL or a Tracker ticket/key.':
    'Вставь ссылку на GitHub issue или тикет/ключ Tracker.',
  '1  Issue URL or Tracker key': '1  Ссылка на issue или ключ Tracker',
  '2  Repository path on the service host': '2  Путь к репозиторию на сервере',
  '3  Choose the author model': '3  Выбери модель автора',
  '4  Author reasoning effort': '4  Уровень рассуждений автора',
  '5  Choose the shared reviewer model': '5  Выбери модель общего ревьюера',
  '6  Reviewer reasoning effort': '6  Уровень рассуждений ревьюера',
  'Starts with the first review': 'Начнётся с первого ревью',
  'Starts with the first conversation': 'Начнётся с первого разговора',
  'Choose English or Russian': 'Выбрать английский или русский',
  'Choose /language en or /language ru.': 'Выбери /language en или /language ru.',
  'Start from a GitHub issue or Tracker ticket': 'Начать с GitHub issue или Tracker',
  'Add a ticket with the same reviewer': 'Добавить тикет с тем же ревьюером',
  'Choose author / reviewer models': 'Выбрать модели автора / ревьюера',
  'Default models for new tasks': 'Модели новых задач',
  'Configure Telegram updates': 'Настроить Telegram',
  'Implement this ticket and start its review loop': 'Реализовать тикет и запустить ревью',
  'Submit the saved implementation': 'Отправить сохранённую реализацию',
  'Set the maximum simultaneous agents: 1..8': 'Число одновременных агентов: 1..8',
  'Connect this ticket to an existing PR URL': 'Связать тикет с существующим PR',
  'View sibling tickets and the shared reviewer': 'Дочерние тикеты и общий ревьюер',
  'Select a task by its ID prefix': 'Выбрать задачу по началу ID',
  'Switch author / reviewer': 'Переключить автора / ревьюера',
  'Open the reviewer conversation': 'Открыть разговор с ревьюером',
  'Open the author conversation': 'Открыть разговор с автором',
  'Read the current native review': 'Прочитать текущее ревью',
  'Inspect recent agent activity': 'Последние действия агентов',
  'Requirements and session details': 'Требования и сессии',
  'Return to the conversation': 'Вернуться к переписке',
  'Publish this task’s finished review': 'Опубликовать готовое ревью',
  'Pause this task on the server': 'Приостановить задачу на сервере',
  'Continue a paused / interrupted task': 'Продолжить приостановленную задачу',
  'Retry the current reviewer': 'Повторить работу ревьюера',
  'Connect an existing PR or MR': 'Подключить PR или MR',
  'Start a built-in demo loop': 'Запустить встроенное демо',
  'Reconnect and refresh status': 'Переподключиться и обновить статус',
  'Keyboard shortcuts and commands': 'Клавиши и команды',
  'Close this console; work continues': 'Закрыть консоль; работа продолжится',
  'daddyloop console closed. The service and agents continue running.':
    'Консоль daddyloop закрыта. Сервер и агенты продолжают работу.',
  'List tasks': 'Список задач',
  'Select a task': 'Выбрать задачу',
  'Choose a conversation': 'Выбрать сессию',
  'Connect a PR/MR': 'Подключить PR/MR',
  'Create a demo task': 'Создать демозадачу',
  'Show current task': 'Показать текущую задачу',
  'Publish the current finished review': 'Опубликовать готовое ревью',
  'Control the task': 'Управлять задачей',
  'Show recent activity': 'Последние события',
  'Close this client; work continues': 'Закрыть клиент; работа продолжится',
});
Object.assign(ru, {
  'Usage:': 'Использование:',
  'Options:': 'Параметры:',
  'Commands:': 'Команды:',
  'Arguments:': 'Аргументы:',
  'Persistent author/reviewer workflow for GitHub, GitLab and Arcadia':
    'Постоянные сессии автора и ревьюера для GitHub, GitLab и Arcadia',
  'use the basic line-oriented console': 'использовать простой построчный интерфейс',
  'interface language for this client': 'язык интерфейса этого клиента',
  'terminal appearance': 'оформление терминала',
  'local state directory': 'каталог состояния',
  'daddyloop backend URL': 'адрес сервиса daddyloop',
  'output the version number': 'показать версию',
  'display help for command': 'показать справку',
  'check the version registries now': 'проверить доступные версии сейчас',
  'Choose independent author and reviewer profiles':
    'Выбрать независимые профили автора и ревьюера',
  'Start a conversation from a GitHub issue or Tracker ticket':
    'Начать обсуждение по GitHub issue или тикету Tracker',
  'Give a child ticket its own author and the parent’s shared reviewer':
    'Создать дочерний тикет со своим автором и общим ревьюером',
  'List large tasks, their authors and shared reviewers':
    'Показать группы задач, авторов и общих ревьюеров',
  'Open the interactive terminal workspace': 'Открыть интерактивный терминал',
  'Run the local backend, worker and web panel': 'Запустить сервис, агентов и сайт',
  'Print the local web-panel access token': 'Показать локальный токен доступа к сайту',
  'Set up this host and its background service': 'Настроить хост и фоновый сервис',
  'Install/start the persistent background service': 'Установить и запустить фоновый сервис',
  'Stop the service, preserving state and unfinished work':
    'Остановить сервис с сохранением состояния и незавершённой работы',
  'Restart the background service': 'Перезапустить фоновый сервис',
  'Manage the operating-system service': 'Управлять системным сервисом',
  'Connect this CLI to a daddyloop server': 'Подключить CLI к серверу daddyloop',
  'Connect agent and review-provider accounts': 'Подключить аккаунты агентов и платформ ревью',
  'Create a short-lived one-use phone login link': 'Создать одноразовую ссылку входа с телефона',
  'Configure persistent browser/phone access': 'Настроить постоянный доступ с браузера и телефона',
  'Connect a private Telegram bot chat': 'Подключить личный чат Telegram',
  'List paired browser sessions': 'Показать привязанные браузеры',
  'Inspect and prune only verified daddyloop-owned caches': 'Проверить и очистить кеши daddyloop',
  'Configure the optional Arc/Arcanum integration': 'Настроить интеграцию с Arc/Arcanum',
  'Use daddy --help for commands, or run daddy in a terminal for the interactive console.':
    'Команды: daddy --help. Интерактивный режим: запусти daddy в терминале.',
  'No tasks yet. Use /attach to connect a PR, or /demo to try the workflow.':
    'Задач пока нет. /attach подключает PR, /demo запускает демонстрацию.',
  'Author and reviewer sessions, managed by your background service.':
    'Сессии автора и ревьюера под управлением фонового сервиса.',
  'Type /help for commands. Closing this console does not stop the service or agents.':
    'Команды: /help. Закрытие консоли не останавливает сервис и агентов.',
  'Other text is sent to the selected agent.': 'Остальной текст отправляется выбранному агенту.',
  'Message queued. The response will appear here.': 'Сообщение в очереди. Ответ появится здесь.',
  'choose interface language': 'выбрать язык интерфейса',
  'view models': 'посмотреть модели',
  'check CLI versions': 'проверить версии CLI',
  'Configure Telegram notifications': 'Настроить уведомления Telegram',
});
Object.assign(ru, {
  Reviewing: 'Идёт ревью',
  Implementing: 'Реализация',
  'Awaiting push': 'Ожидаем push',
  'CI pending': 'Ожидаем CI',
});
Object.assign(ru, {
  'Ready for independent review': 'Готово к независимому ревью',
  'Review round limit reached': 'Достигнут лимит раундов ревью',
  'Independent review, round {v0}': 'Независимое ревью, раунд {v0}',
  'PR is {v0}; automatic work stopped': 'PR имеет статус {v0}; автоматическая работа остановлена',
  'PR changed while a draft existed. Inspect or discard the stale native draft before starting the next review.':
    'PR изменился при наличии черновика. Проверь или удали устаревший черновик перед следующим ревью.',
  'New revision is ready for review': 'Новая ревизия готова к ревью',
  'Review points to a different revision': 'Ревью относится к другой ревизии',
  'Native review was partially published or contains untracked notes. Inspect it before continuing.':
    'Ревью опубликовано частично или содержит неучтённые заметки. Проверь его перед продолжением.',
  'Native review was removed or dismissed. Inspect it before continuing.':
    'Ревью удалено или отозвано. Проверь его перед продолжением.',
  'The review was not completed successfully; published feedback is held until verification':
    'Ревью не завершилось успешно; опубликованные замечания удерживаются до проверки',
  'The same findings keep returning; human decision is required':
    'Те же замечания повторяются; нужно решение человека',
  'Review round limit reached; inspect the remaining published findings':
    'Достигнут лимит раундов; проверь оставшиеся замечания',
  'Author is addressing the published review': 'Автор исправляет опубликованные замечания',
  'The merged comparison base changed. Verify the merged result.':
    'Изменилась база сравнения после слияния. Проверьте слитый результат.',
  'Merged result needs verification': 'Нужна проверка слитого результата',
  'Published findings need verification on the merged revision.':
    'Опубликованные замечания нужно проверить на слитой ревизии.',
  'Published findings could not be confirmed. Verify the merged result.':
    'Опубликованные замечания не удалось подтвердить. Проверьте слитый результат.',
  'Waiting for CI on the merged revision': 'Ждём CI на слитой ревизии',
  'The PR is merged, but CI results are missing. Verify the merged result before waiving checks.':
    'PR слит, но результатов CI нет. Проверьте результат слияния перед исключением для проверок.',
  'No CI results for this revision. Add checks or record a human waiver.':
    'Для этой ревизии нет результатов CI. Добавь проверки или зафиксируй исключение.',
  'CI is {v0} on the reviewed revision': 'Статус CI проверенной ревизии: {v0}',
  'Plan review is complete. Human approval is required before implementation.':
    'Ревью плана завершено. Перед реализацией его должен принять человек.',
  'Current revision reviewed; publication, findings and checks are accounted for':
    'Текущая ревизия проверена; публикация, замечания и проверки учтены',
  'The ticket turn was incomplete': 'Работа над тикетом не завершена',
  'The author produced no new committed changes. Discuss the result before implementing again.':
    'Автор не создал новых изменений. Обсуди результат перед повторной реализацией.',
  'The worker report is ready for review': 'Отчёт воркера готов к проверке',
  'Inspect the saved worker changes before verifying this merge':
    'Проверь сохранённые изменения воркера перед проверкой слияния',
  'Verify merge': 'Проверить слияние',
  'Checking the merged result': 'daddy проверяет результат слияния',
  'Recovered saved fix {head}; checking the PR before submission.':
    'Восстановлен сохранённый коммит {head}. Сверяем PR перед отправкой.',
  'Resume submission of saved fix {head} before review.':
    'Перед ревью возобнови отправку сохранённого коммита {head}.',
  'Waiting for the PR to confirm saved fix {head}.':
    'Ждём, когда PR покажет сохранённый коммит {head}.',
  'Resuming submission of the saved fix': 'Возобновляем отправку сохранённого исправления',
  'Wait for submission of saved fix {head} before starting another turn.':
    'Дождись отправки сохранённого коммита {head} перед следующим ходом.',
  'Saved fix {head} is on the PR. Inspect the earlier draft review {id} before starting another review.':
    'Исправление {head} уже в PR. Перед новым ревью проверь черновик {id} для предыдущей версии.',
  'Inspect the earlier draft review {id} before reviewing {head}.':
    'Перед проверкой коммита {head} проверь черновик ревью {id} на предыдущей версии.',
  'Submission of saved fix {head} is unconfirmed; the PR still shows {remote}. Inspect the outcome and resume to retry this exact commit.':
    'Отправка коммита {head} не подтверждена. В PR виден {remote}. Проверь результат и возобнови задачу для повторной отправки.',
  'Saved fix {head} is preserved. PR is {state} at {remote} (base {base}, target {target}); expected {original} (base {expectedBase}, target {expectedTarget}). Inspect the target and submission outcome.':
    'Сохранён коммит {head}. PR в состоянии {state} на {remote} (база {base}, ветка {target}). Ожидался {original} (база {expectedBase}, ветка {expectedTarget}). Проверь цель и результат отправки.',
  'daddy verified the merged result': 'daddy проверил результат слияния',
  'Choose an idle task that needs attention':
    'Выбери остановившуюся задачу, которая требует внимания',
  'The provider must confirm the merge of this task head':
    'Сервис репозитория должен подтвердить слияние этой версии PR',
  'The merged revision changed during verification':
    'Версия PR изменилась во время проверки слияния',
  'daddy verified the worker report': 'daddy проверил отчёт воркера',
  'The review used a different worker report or revision':
    'Ревью относится к другому отчёту воркера или другой ревизии',
  'Wait for a worker report on the current task revision before reviewing':
    'Дождись отчёта воркера для текущей ревизии задачи',
  'The saved worker report could not be loaded': 'Не удалось загрузить сохранённый отчёт воркера',
  'Reviewing the worker report': 'daddy проверяет отчёт воркера',
  'Implementation saved locally. Submit it to a native PR for the shared reviewer.':
    'Реализация сохранена локально. Отправь её в PR для общего ревьюера.',
  'Submit again to reconcile the existing PR creation before changing implementation.':
    'Повтори отправку, чтобы восстановить результат создания PR перед изменением реализации.',
  'Saved implementation is ready to submit for review.':
    'Сохранённая реализация готова к отправке на ревью.',
  'Continue the conversation, or start implementation when the requirements are clear.':
    'Продолжи обсуждение или начни реализацию, когда требования понятны.',
  'PR changed while the agent was working; its result did not advance the workflow':
    'PR изменился во время работы агента; его результат не продвинул задачу',
  'PR is {v0}; the agent result did not advance the task':
    'PR имеет статус {v0}; результат агента не продвинул задачу',
  'Agent did not complete its work': 'Агент не завершил работу',
  'Reviewer reported a different revision': 'Ревьюер указал другую ревизию',
  'Reviewer has not verified all previously published findings':
    'Ревьюер не проверил все ранее опубликованные замечания',
  'Reviewer has not verified all previously published findings. Missing {v0} of {v1}. IDs {v2}':
    'Ревьюер ещё не подтвердил {v0} из {v1} замечаний. Номера замечаний {v2}',
  'Review was published, removed or changed before the reviewer completed; inspect it before releasing feedback':
    'Ревью опубликовано, удалено или изменено до завершения проверки. Проверь его перед передачей замечаний автору',
  'Verified by the independent reviewer in round {v0}':
    'Проверено независимым ревьюером в раунде {v0}',
  '{v0} draft comment(s) ready for discussion and publication':
    'Черновых замечаний для обсуждения и публикации: {v0}',
  'Author reported work against a different starting revision':
    'Автор указал другую исходную ревизию',
  'Author disputes published findings; discuss them with the reviewer':
    'Автор оспаривает замечания; обсуди их с ревьюером',
  'Author finished; waiting for a new PR revision': 'Автор закончил; ожидаем новую ревизию PR',
  'Author pushed changes; independent verification is next':
    'Автор отправил изменения; дальше независимая проверка',
  'Author made no code changes; independent verification of the decisions is next':
    'Автор не изменил код; дальше независимая проверка решений',
  'Paused by the user': 'Приостановлено пользователем',
  'Resumed ticket work; existing changes were preserved':
    'Работа над тикетом продолжена; изменения сохранены',
  'Resuming the author against the published feedback':
    'Автор продолжает работу с опубликованными замечаниями',
  'Resumed by the user; current provider state will be reconciled':
    'Работа продолжена пользователем; состояние будет сверено с платформой',
  'Plan approved for implementation at this exact revision':
    'Эта ревизия плана принята для реализации',
  'Reopened by the user': 'Снова открыто пользователем',
  'PR submission was interrupted. Submit again to reconcile its native result before retrying.':
    'Создание PR было прервано. Повтори отправку, чтобы сверить результат на платформе.',
  'Ticket imported. The author is reading it before implementation.':
    'Тикет импортирован. Автор изучает его перед реализацией.',
  'The author is implementing this ticket in its managed workspace':
    'Автор реализует тикет в своей рабочей копии',
  'The worker is carrying out the task': 'Воркер выполняет задачу',
  'Retrying the ticket conversation': 'Повторяем обсуждение тикета',
  'PR connected. The shared reviewer will check this revision.':
    'PR подключён. Общий ревьюер проверит эту ревизию.',
  'Not enough available RAM': 'Недостаточно свободной RAM',
  'Disk-space threshold reached': 'Достигнут порог заполнения диска',
  'Scheduled cache cleanup': 'Плановая уборка кэшей',
  'Disk usage {before}% → {after}%. Free space decreased by {gain} GiB.':
    'Диск {before}% → {after}%. Свободного места стало меньше на {gain} ГиБ.',
  'Disk usage {before}% → {after}%. Free space was unchanged.':
    'Диск {before}% → {after}%. Объём свободного места не изменился.',
  'Review copies and downloads checked: {checked}, eligible: {eligible}, removed: {removed}.':
    'Копии ревью и временные загрузки: проверено {checked}, подходят для удаления {eligible}, удалено {removed}.',
  'Younger than the retention period: {count}.': 'Ещё не достигли срока хранения: {count}.',
  'Host cleanup services': 'Службы уборки хоста',
  'Host cleanup {unit} was skipped by a systemd condition.':
    'Служба {unit} пропущена по условию запуска systemd.',
  'Host cleanup {unit} was skipped because disk usage fell below the threshold.':
    'Служба {unit} пропущена: заполнение диска уже в пределах порога.',
  'Host cleanup {unit} was skipped because the cache was busy.':
    'Служба {unit} пропустила занятый кеш.',
  'The old report did not record whether {unit} ran.':
    'В старом отчёте нет подтверждения запуска {unit}.',
  '{action} completed.': 'Операция {action} завершена.',
  'Removed by this operation: {bytes} bytes.': 'Операция удалила {bytes} байт.',
  'Change in free space on the shared host during this operation: {change} GiB.':
    'Изменение свободного места на общем хосте за время операции: {change} ГиБ.',
  'Free space change unavailable: {error}':
    'Не удалось измерить изменение свободного места: {error}',
  'Error: systemd did not retain a confirmed execution result for this cleanup.':
    'systemd не подтвердил выполнение процесса уборки.',
  'Host cleanup {unit} was skipped.': 'Обслуживание хоста {unit} пропущено.',
  'Host cleanup {unit} completed.': 'Обслуживание хоста {unit} завершено.',
  'Scheduled cleanup ended with an error.': 'Уборка завершилась с ошибкой.',
  'Error: Cache maintenance is already running': 'Другая уборка уже выполнялась.',
  'Disk usage {before}% → {after}%. Free space gained {gain} GiB.':
    'Диск {before}% → {after}%. Свободного места прибавилось на {gain} ГиБ.',
  'Disk usage is now within the cleanup threshold.': 'Заполнение диска в пределах порога уборки.',
  'Disk usage is still above the cleanup threshold.': 'Диск всё ещё заполнен выше порога уборки.',
  'Scheduled cleanup ended with an error. See daddy cache schedule.':
    'Уборка завершилась с ошибкой. Подробности в daddy cache schedule.',
  'Scheduled cleanup was interrupted.': 'Плановая уборка прервана.',
});
Object.assign(ru, {
  Plan: 'План',
  Code: 'Код',
  You: 'Ты',
  'A second pair of eyes, without the back-and-forth.':
    'Независимый взгляд без постоянных переключений.',
  'Connected to @{v0}': 'Подключён @{v0}',
  '· Run {v0}': '· Запуск {v0}',
  '/ commands': '/ команды',
});
