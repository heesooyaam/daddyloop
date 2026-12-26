import { createHash } from 'node:crypto';
import { lstat, realpath, stat } from 'node:fs/promises';
import { fromMarkdown } from 'mdast-util-from-markdown';
import type { Nodes } from 'mdast';
import { git } from '../runtime/git.js';
import { resolve, relative, isAbsolute, sep, win32 } from 'node:path';
import { redact } from './security.js';
import { feedbackFingerprint, findingKey, publishedFixFeedback } from './review-recovery.js';
import {
  sameRevision,
  type Task,
  type ReviewComment,
  type ReviewSnapshot,
  type Job,
} from './types.js';
import type { Store } from './store.js';

interface Lesson {
  key: string;
  component: string;
  test: string;
  text: string;
}
const marker = '<!-- daddyloop:lesson ';
const lessonBudget = 2400;
// Include the brackets for a single-entry list, even when checking before storage.
const lessonBytes = (json: string) => Buffer.byteLength(json) + 2;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const criterionKey = /^[a-zA-Z0-9_-]{1,64}$/;
function repository(task: Task) {
  // A shared workspace permits reuse across its sessions. Standalone sources stay within their own boundary.
  return digest(
    JSON.stringify([
      task.workspaceId ?? task.groupId ?? task.repoPath,
      task.ref.provider,
      task.ref.host.toLowerCase(),
      task.ref.repo,
      task.scope ?? '',
    ]),
  );
}
function repoPath(path: unknown): path is string {
  return (
    typeof path === 'string' &&
    path.length > 0 &&
    path.length <= 200 &&
    !isAbsolute(path) &&
    !win32.isAbsolute(path) &&
    !/[\\:<>\x00-\x1f]/.test(path) &&
    path.split('/').every((x) => !!x && !['.', '..', '.git', '.daddyloop'].includes(x))
  );
}
function lessonFrom(body: string): Lesson | undefined {
  if (!body.includes(marker)) return;
  const lines = body.trim().split(/\r?\n/);
  const i = lines.findIndex((l) => l.startsWith(marker));
  if (
    i < 1 ||
    (i > 1 && lines[i - 2].trim() !== '') ||
    !lines[i].endsWith(' -->') ||
    lines.slice(i + 1).some((l) => l.startsWith(marker))
  )
    return;
  const blocks = fromMarkdown(body.trim()).children;
  const block = blocks.findIndex(
    (n) => n.type === 'html' && n.value === lines[i] && n.position?.start.line === i + 1,
  );
  if (block < 1 || blocks[block - 1].type !== 'paragraph') return;
  const text = lines[i - 1].trim();
  if (!text || text.length > lessonBudget || text.includes('<!--') || redact(text) !== text) return;
  let meta;
  try {
    meta = JSON.parse(lines[i].slice(marker.length, -4));
  } catch {
    return;
  }
  if (
    typeof meta?.key !== 'string' ||
    !criterionKey.test(meta.key) ||
    !repoPath(meta.component) ||
    !repoPath(meta.test)
  )
    return;
  if (redact(meta.component) !== meta.component || redact(meta.test) !== meta.test) return;
  return { key: meta.key, component: meta.component, test: meta.test, text };
}
async function inside(root: string, file: string) {
  const path = await realpath(resolve(root, file));
  const rel = relative(root, path);
  return (
    rel !== '' &&
    rel !== '..' &&
    !rel.startsWith('..' + sep) &&
    !isAbsolute(rel) &&
    (await stat(path)).isFile()
  );
}

/** Only the digest of a reviewer's confirmed native summary is staged before publication. */
export async function attestReviewLesson(
  store: Store,
  task: Task,
  job: Job,
  snapshot: ReviewSnapshot,
) {
  if (
    task.kind !== 'code' ||
    task.reportOnly ||
    task.ref.kind === 'ticket' ||
    job.kind !== 'review' ||
    job.role !== 'reviewer' ||
    !task.review ||
    !task.reviewerWorktree ||
    snapshot.status !== 'draft' ||
    snapshot.comments.length ||
    !sameRevision(task.revision, snapshot.revision)
  )
    return;
  const lesson = lessonFrom(snapshot.body);
  if (!lesson) return;
  const suffix = '\n\n<!-- ' + task.review.marker + ' -->';
  if (!snapshot.body.endsWith(suffix)) return;
  const hash = digest(JSON.stringify({ body: snapshot.body.slice(0, -suffix.length) }));
  if (
    !store.db
      .prepare(
        "SELECT 1 FROM operations WHERE task_id=? AND status='done' AND request=? AND id GLOB ? LIMIT 1",
      )
      .get(
        task.id,
        hash,
        task.review.marker + ':' + (job.deferredResultRunId ?? job.id) + ':set_summary:*',
      )
  )
    return;
  try {
    const root = await realpath(task.reviewerWorktree);
    if (!(await inside(root, lesson.component)) || !(await inside(root, lesson.test))) return;
    const checkout = await lstat(resolve(root, '.git')).catch(() => undefined);
    if (checkout) {
      if (!/^[a-f0-9]{40,64}$/i.test(snapshot.revision.head)) return;
      const tree = await git(
        [
          '--literal-pathspecs',
          'ls-tree',
          '--full-tree',
          '-z',
          snapshot.revision.head,
          '--',
          lesson.component,
          lesson.test,
        ],
        root,
      );
      const tracked = new Set(
        tree
          .split('\0')
          .filter((l) => /^100(644|755) blob /.test(l))
          .map((l) => l.slice(l.indexOf('\t') + 1)),
      );
      if (!tracked.has(lesson.component) || !tracked.has(lesson.test)) return;
    } else if (
      task.ref.provider !== 'demo' &&
      (task.arcWorkspaces?.reviewer?.mount !== root ||
        task.arcWorkspaces.reviewer.baseHead !== snapshot.revision.head)
    )
      return;
  } catch {
    return;
  }
  return {
    digest: digest(JSON.stringify(lesson)),
    reviewId: task.review.id,
    revision: snapshot.revision,
    at: new Date().toISOString(),
  };
}

const stop = new Set(
  `after before with from this that when then into only original current check checks tests test
   src core spec docs issue task repo github gitlab daddy daddyloop worker file the and
   review reviews reviewer reviewers reviewed reviewing
   new latest previous prior next please
   for nor not but yet because although though while whereas unless whether since until
   about above across against along among around below beneath beside between beyond
   despite down during near off onto out outside over past per through throughout toward
   under underneath unlike upon via within without
   are was were been being has have had having does did doing can could may might must
   shall should will would your yours our ours their theirs them they its his her hers
   you she him what where why how whom whoever myself yourself himself herself
   itself ourselves yourselves themselves these those whose which who whatever whenever wherever
   than also all any every some more most each
   both either neither other another there here very just such too
   для при или эта это эти этот этой этих этом этим этими как что чтобы после перед если когда
   пока хотя хоть либо однако зато поскольку поэтому потому отчего причём причем нежели
   будто словно едва лишь пусть пускай разве неужели именно
   который которая которое которые которого которой которому которым которую
   котором которою которых которыми
   без уже ещё еще только даже также тоже того тому тем тех его свое своё все всё всех всем есть
   она оно они меня мне мной мною тебя тебе тобой тобою себя себе собой собою
   ему ним нему нём нем неё нее ней нею ими них наш наша наше наши
   нам нас нами вам вас вами ваш ваша ваше ваши нашему вашему своего своей свою своих
   моего моему моим мой моя моё мои твой твоя твоё твои
   быть был была было были буду будешь будет будем будете будут теперь
   отдельный отдельная отдельное отдельные отдельного отдельной отдельному отдельным
   отдельную отдельною отдельном отдельными отдельных отдельно
   первый первая первое первые первой первого первому первым первую первою первом первыми первых
   повторный повторная повторное повторные повторного повторной повторному повторным
   повторную повторною повторном повторными повторных
   близ вокруг вдоль возле внутри вне вместо вопреки вслед вследствие кроме между мимо
   над напротив около под помимо посредством против ради сквозь среди согласно через
   благодаря относительно вдобавок ввиду наподобие
   задача задачи задаче задачу задачей задачею задач задачам задачами задачах
   тест теста тесту тестом тесте тесты тестов тестам тестами тестах
   тестирование тестирования тестированию тестированием тестировании
   проверка проверки проверку проверке проверкой проверкою проверок проверкам проверками проверках
   проверить проверять проверил проверила проверили проверено проверь проверьте
   проверен проверена проверены пожалуйста
   новый новая новое новые нового новой новому новым новую новою новом новыми новых
   исправление исправления исправлению исправлением исправлении исправлений исправлениям исправлениями исправлениях
   исправить исправлять исправил исправила исправило исправили исправлял исправляла исправляли
   исправлен исправлена исправлено исправлены исправленный исправленная исправленные
   ревью ревьюер ревьюера ревьюеру ревьюером ревьюере ревьюеры ревьюеров ревьюерам ревьюерами ревьюерах
   замечание замечания замечанию замечанием замечании замечаний замечаниям замечаниями замечаниях`.split(
    /\s+/,
  ),
);

// These words describe routine review activity but can also name part of a
// technical subject (for example, a database commit). Keep them in the index.
// As isolated words these cannot establish a subject.
const reviewVocabulary = new Set(
  `pull pulls pulled pulling merge merges merged merging request requests requested requesting
   commit commits committed committing change changes changed changing code codes
   author authors authored comment comments commented commenting fix fixes fixed fixing
   make makes made making ask asks asked asking approve approves approved approving
   suggest suggests suggested suggesting
   push pushes pushed pushing open opens opened opening send sends sent sending
   update updates updated updating submit submits submitted submitting
   receive receives received receiving get gets got gotten getting
   leave leaves left leaving reply replies replied replying
   answer answers answered answering respond responds responded responding
   add adds added adding publish publishes published publishing feedback response responses
   write writes writing wrote written post posts posted posting checked checking
   edit edits edited editing delete deletes deleted deleting remove removes removed removing
   автор автора автору автором авторе авторы авторов авторам авторами авторах
   комментарий комментария комментарию комментарием комментарии комментариев комментариям комментариями комментариях
   воркер воркера воркеру воркером воркере воркеры воркеров воркерам воркерами воркерах
   правка правки правке правку правкой правок правкам правками правках
   слияние слияния слиянию слиянием слиянии слияний слияниям слияниями слияниях
   запрос запроса запросу запросом запросе запросы запросов запросам запросами запросах
   сделать сделай сделайте сделал сделала сделали сделан сделана сделано сделаны
   внести внеси внесите внёс внес внесла внесли внесён внесен внесена внесены
   отправить отправь отправьте отправил отправила отправили отправлен отправлена отправлены
   обновить обнови обновите обновил обновила обновили обновлён обновлен обновлена обновлены
   попросить попросил попросила попросили
   получить получил получила получило получили получен получена получено получены
   получать получаю получаешь получает получаем получаете получают получал получала получало получали
   получу получишь получит получим получите получат
   оставить оставь оставьте оставил оставила оставило оставили оставлен оставлена оставлено оставлены
   оставлю оставишь оставит оставим оставите оставят
   оставлять оставляю оставляешь оставляет оставляем оставляете оставляют
   оставляй оставляйте оставлял оставляла оставляло оставляли
   добавить добавь добавьте добавил добавила добавило добавили добавлен добавлена добавлено добавлены
   добавлю добавишь добавит добавим добавите добавят
   добавлять добавляю добавляешь добавляет добавляем добавляете добавляют
   добавляй добавляйте добавлял добавляла добавляло добавляли
   ответить ответь ответьте ответил ответила ответило ответили
   отвечу ответишь ответит ответим ответите ответят
   отвечать отвечаю отвечаешь отвечает отвечаем отвечаете отвечают
   отвечай отвечайте отвечал отвечала отвечало отвечали
   ответ ответа ответу ответом ответе ответы ответов ответам ответами ответах
   отзыв отзыва отзыву отзывом отзыве отзывы отзывов отзывам отзывами отзывах
   опубликованный опубликованная опубликованное опубликованные опубликованного опубликованной
   опубликованному опубликованную опубликованным опубликованном опубликованных опубликованными
   опубликован опубликована опубликовано опубликованы
   код кода коду кодом коде коды кодов кодам кодами кодах
   коммит коммита коммиту коммитом коммите коммиты коммитов коммитам коммитами коммитах
   изменение изменения изменению изменением изменении изменений изменениям изменениями изменениях
   изменить изменять изменил изменила изменило изменили изменен изменена изменено изменены
   изменён изменённый измененный`.split(/\s+/),
);

// Match complete forms. A shared stem alone is not evidence that a word
// describes a review action. For example, писать and писатель differ.
const reviewActions = [
  [
    'дела сдела отправля обновля исправля дополня проверя изменя удаля',
    'ю ешь ет ем ете ют й йте ть л ла ло ли',
  ],
  ['публику опублику редактиру отредактиру', 'ю ешь ет ем ете ют й йте'],
  ['пиш напиш', 'у ешь ет ем ете ут и ите'],
  ['внес', 'у ешь ёшь ет ёт ем ём ете ёте ут'],
  ['внос прос попрос дополн отправ обнов измен исправ провер', 'ишь ит им ите ят'],
  ['попрос прос внос', 'и ите ил ила ило или ить'],
  ['попрош прош внош', 'у'],
  ['дополн измен провер удал', 'ю ить и ите ил ила ило или'],
  ['удал', 'ишь ит им ят ен ена ено ены ён'],
  ['отправ обнов исправ', 'лю ить ь ьте ил ила ило или'],
  ['писа написа публикова опубликова редактирова отредактирова', 'ть л ла ло ли'],
] as const;
for (const [bases, endings] of reviewActions) {
  for (const base of bases.split(' ')) {
    for (const ending of endings.split(' ')) reviewVocabulary.add(base + ending);
  }
}

// These verbs need local evidence before counting as the subject of a lesson.
const contextualActions = new Set(
  `accept accepts accepted accepting reject rejects rejected rejecting dismiss dismisses dismissed dismissing
   resolve resolves resolved resolving
   address addresses addressed addressing close closes closed closing
   принять прими примите принял приняла приняло приняли принят принята принято приняты
   принимать принимаю принимаешь принимает принимаем принимаете принимают принимай принимайте
   принимал принимала принимало принимали
   отклонить отклони отклоните отклонил отклонила отклонило отклонили отклонён отклонен отклонена отклонено отклонены
   отклонять отклоняю отклоняешь отклоняет отклоняем отклоняете отклоняют отклонял отклоняла отклоняло отклоняли
   запросить запроси запросите запросил запросила запросило запросили запрошен запрошена запрошено запрошены
   одобрить одобри одобрите одобрил одобрила одобрило одобрили одобрен одобрена одобрено одобрены
   одобрять одобряю одобряешь одобряет одобряем одобряете одобряют одобрял одобряла одобряло одобряли
   приму примешь примет примем примете примут
   отклоню отклонишь отклонит отклоним отклоните отклонят
   запрошу запросишь запросит запросим запросите запросят
   запрашивать запрашиваю запрашиваешь запрашивает запрашиваем запрашиваете запрашивают
   запрашивал запрашивала запрашивало запрашивали запрашивай запрашивайте
   одобрю одобришь одобрит одобрим одобрите одобрят
   закрыть закрой закройте закрыл закрыла закрыло закрыли закрыт закрыта закрыто закрыты
   закрывать закрываю закрывает закрывают закрывал закрывала закрывали`.split(/\s+/),
);
for (const word of contextualActions) reviewVocabulary.add(word);

const httpMethods = new Set([
  'GET',
  'HEAD',
  'POST',
  'PUT',
  'DELETE',
  'CONNECT',
  'OPTIONS',
  'TRACE',
  'PATCH',
]);

// A protocol message can modify a property noun in English. In Russian the
// property comes first and the message noun is in the genitive. The other
// uses of these words still need independent evidence of a subject.
const compoundPatterns = [
  [
    ['request', 'requests', 'response', 'responses'],
    ['code', 'codes'],
  ],
  [
    'код кода коду кодом коде коды кодов кодам кодами кодах'.split(' '),
    ['запроса', 'запросов', 'ответа', 'ответов'],
  ],
];
const compoundPatternJson = JSON.stringify(compoundPatterns);

const reviewQualifiers = new Set(['outstanding', 'remaining', 'minor', 'inline', 'blocking']);
const reviewArtifacts = new Set(['finding', 'findings', 'thread', 'threads']);
const contextWords = new Set([...reviewQualifiers, ...reviewArtifacts]);
const contextWordJson = JSON.stringify([...contextWords]);

function wordSpellings(text: string) {
  return text.replace(/([a-z])([A-Z])/g, '$1 $2').match(/[\p{L}\p{N}]+/gu) ?? [];
}

// Keep inline labels and emphasis visible. Block boundaries and punctuation
// still separate words, and link destinations and raw HTML provide no evidence.
function visibleText(node: Nodes): string {
  switch (node.type) {
    case 'text':
      return node.value.replace(/\r?\n/g, ' ');
    case 'inlineCode':
    case 'code':
      return node.value;
    case 'paragraph':
    case 'heading':
    case 'emphasis':
    case 'strong':
    case 'link':
    case 'linkReference':
      return node.children.map(visibleText).join('');
    default:
      return 'children' in node ? node.children.map(visibleText).join('\n') : '\n';
  }
}

function visibleProse(markdown: string) {
  return visibleText(fromMarkdown(markdown));
}

function compoundTokens(text: string) {
  const tokens: { spelling: string; word: string; gap: string; end: number }[] = [];
  let end = 0;
  for (const match of text.matchAll(/[\p{L}\p{N}]+/gu)) {
    let start = match.index;
    for (const spelling of match[0].split(/(?<=[a-z])(?=[A-Z])/g)) {
      const gap = text.slice(end, start);
      end = start + spelling.length;
      tokens.push({ spelling, word: spelling.toLowerCase(), gap, end });
      start = end;
    }
  }
  return tokens;
}

const requestNoun = /^(?:request|requests)$/;
const adjoining = /^[ \t_-]*$/;
const identifierGap = /^[-_]*$/;
const comma = /^[ \t]*,[ \t]*$/;
const modal = /^(?:can|could|will|would|should|must|may|might)$/;
const determiner = /^(?:a|an|the)$/;
type ProseTokens = ReturnType<typeof compoundTokens>;

function followingWord(tokens: ProseTokens, index: number) {
  const token = tokens[index];
  return token && /^[ \t]+$/.test(token.gap) ? token.word : undefined;
}

// Parse operands before splitting them into index words. An internal joiner
// belongs to a value, while a clause boundary cannot supply its destination.
const bareValue = String.raw`[\p{L}\p{N}]+(?:[-_][\p{L}\p{N}]+)*`;
const value = `(?:${bareValue}|"${bareValue}"|'${bareValue}'|“${bareValue}”|‘${bareValue}’)`;
const transition = new RegExp(
  `^[ \t]+(${value})[ \t]+to[ \t]+(${value})(?=$|[ \t\r\n.,!?;:)])`,
  'iu',
);
const recipient = /^(?:authors?|reviewers?|maintainers?|owners?|me|you|us|him|her|them)$/i;

const possibleRecipient = /^(?:\p{Lu}\p{Ll}+(?:-\p{Lu}\p{Ll}+)*|\p{Lu}{2,}|[a-z]+\d+)$/u;
const bareVerb = /^[a-z]+(?:-[a-z]+)*$/;
const mannerAdverb = /^\p{L}+ly\b/iu;
const clauseEnd = /^(?:$|[.,!?;:)\r\n])/;
const returnToSource = new RegExp(
  `^and[ \t]+(?:then[ \t]+)?back(?:[ \t]+to[ \t]+(${value}))?[ \t]*(?=$|[.,!?;:)\r\n])`,
  'iu',
);
const auxiliary = /^(?:is|are|was|were|has|have|had)$/;
const transitionAdjunct =
  /^(?:on|in|at|for|before|after|during|under|when|while|within|without|again|once|twice|per|over|by|until|upon|\p{L}+ly)\b/iu;
const timeInterval =
  /^(?:every|within|for)[ \t]+(?:(?:\d+|[a-z]+(?:[- ][a-z]+)*)[ \t]+)?(?:milliseconds?|seconds?|minutes?|hours?|days?|weeks?|months?|years?)\b/i;
const literalValue = /^(?:\d+$|["'“‘])/u;
const codeWithNumber = /^(?=[\p{L}\p{N}_-]*\p{N})[\p{L}\p{N}]+(?:[-_][\p{L}\p{N}]+)*$/u;
const identifierValue = /[\p{N}_]|\p{Ll}\p{Lu}|^[\p{Lu}]+(?:-[\p{Lu}]+)*$/u;
const purposeVerb =
  /^(?:(?:re-?)?(?:build|run|enable|test|check|deploy|generate)|merge|address|resolve|fix|review|verify|update|apply|publish|submit)$/;

function valueTransition(afterFrom: string) {
  const match = transition.exec(afterFrom);
  if (!match || recipient.test(match[1])) return false;
  const [, source, destination] = match;
  // Numbers, quoted values and codes cannot be the verb of a purpose clause.
  if (literalValue.test(destination) || codeWithNumber.test(destination)) return true;
  const tail = afterFrom.slice(match[0].length).replace(/^[ \t]+/, '');
  const next = tail.match(/^\p{L}+/u)?.[0].toLowerCase() ?? '';
  if (auxiliary.test(next) || modal.test(next)) return true;
  // A return closes the clause or explicitly points back to its source.
  // A phrasal verb such as "back up" still has its own continuation.
  const back = returnToSource.exec(tail);
  if (back && (!back[1] || back[1].toLowerCase() === source.toLowerCase())) return true;

  if (!literalValue.test(source) && purposeVerb.test(destination)) return false;
  // A measured interval qualifies the transition even for title-cased states.
  if (timeInterval.test(tail)) return true;
  if (bareVerb.test(destination) && possibleRecipient.test(source)) {
    const namedPerson = /\p{Lu}\p{Ll}/u.test(source);
    if (namedPerson || mannerAdverb.test(tail)) return false;
  }
  if (clauseEnd.test(tail) || transitionAdjunct.test(tail)) return true;
  return (
    identifierValue.test(source) && identifierValue.test(destination) && !objectPrefix.test(next)
  );
}

const clauseBreak = /[,;:\r\n]|[.!?][ \t]/;
const sequenceAdverb = /^(?:then|next|finally|also|\p{L}+ly)$/u;

function continuedReview(tokens: ProseTokens, i: number) {
  if (!followingWord(tokens, i)) return false;
  let previous = i - 1;
  while (sequenceAdverb.test(tokens[previous]?.word ?? '')) {
    if (previous === 0 || clauseBreak.test(tokens[previous].gap)) return true;
    if (!followingWord(tokens, previous)) return false;
    previous--;
  }
  if (tokens[previous]?.word === 'please') return true;
  const conjunction = tokens[previous];
  if (
    conjunction?.word !== 'and' ||
    (!followingWord(tokens, previous) && !comma.test(conjunction.gap))
  )
    return false;
  let start = previous - 1;
  while (start > 0 && !clauseBreak.test(tokens[start].gap)) start--;
  return /^(?:please|review|check|approve|inspect|verify)$/.test(tokens[start]?.word ?? '');
}

function reviewRequest(text: string, tokens: ProseTokens, i: number) {
  const { gap, word } = tokens[i];
  const previous = tokens[i - 1]?.word;
  const code = tokens[i + 1];
  if (previous && /^(?:pull|merge)$/.test(previous) && adjoining.test(gap)) return true;
  // A joined field name stays a noun even after a modal verb such as "can".
  if (code && /^codes?$/.test(code.word) && identifierGap.test(code.gap)) return false;

  if (
    previous &&
    /^(?:please|reviewers?|authors?)$/.test(previous) &&
    (adjoining.test(gap) || comma.test(gap))
  )
    return true;
  const continued = continuedReview(tokens, i);
  if (previous && adjoining.test(gap) && !continued) {
    return /^(?:i|we|you|he|she|they)$/.test(previous) || modal.test(previous);
  }
  // An imperative can start a clause or follow a coordinated review action.
  if (word !== 'request' || (previous && !/[.!?:;\n]/.test(gap) && !comma.test(gap) && !continued))
    return false;
  const index = reviewObjectIndex(tokens, i);
  if (index === undefined) return false;
  const codeSubject = followingWord(tokens, i + 1) === 'code';
  // If "code" immediately follows "request", stop at its predicate rather
  // than borrowing a review noun later in that predicate's own object.
  if (codeSubject && index !== i + 2) return false;
  // An auxiliary here makes the preceding words a subject ("Request code changes are delayed").
  const predicate = followingWord(tokens, index + 1) ?? '';
  if (auxiliary.test(predicate) || modal.test(predicate)) return false;
  // Singular and plural changes can both describe a value transition.
  return !(
    codeSubject &&
    /^changes?$/.test(tokens[index].word) &&
    predicate === 'from' &&
    valueTransition(text.slice(tokens[index + 1].end))
  );
}

const reviewObject =
  /^(?:reviews?|comments?|feedback|changes?|edits?|fix(?:es)?|прав(?:ка|ки|ке|ку|кой|ок|кам|ками|ках)|изменени(?:е|я|ю|ем|и|й|ям|ями|ях)|отзыв(?:ы|а|у|ом|е|ов|ам|ами|ах)?|комментар(?:ий|ия|ию|ием|ии|иев|иям|иями|иях))$/;
const phraseEnd =
  /^(?:and|or|then|but|from|to|of|for|by|on|in|at|with|without|within|under|when|while|after|before|during|because|и|или|но|для|после|когда)$/;
const objectPrefix = /^(?:a|an|the|all|any|each|every|both|все|всё|эти)$/;

function reviewArtifactHead(tokens: ProseTokens, index: number, word: string) {
  return (
    reviewArtifacts.has(word) &&
    tokens[index - 1]?.word === 'review' &&
    !!followingWord(tokens, index)
  );
}

function reviewObjectIndex(tokens: ProseTokens, i: number, qualifier = false) {
  for (let index = i + 1; index < tokens.length; index++) {
    const word = followingWord(tokens, index);
    if (!word || phraseEnd.test(word) || auxiliary.test(word) || modal.test(word)) break;
    if (qualifier && word === 'review') {
      const head = followingWord(tokens, index + 1);
      if (head && (reviewObject.test(head) || reviewArtifactHead(tokens, index + 1, head)))
        return index + 1;
    }
    if (reviewObject.test(word)) return index;
    // Once we reach a different noun, any review object farther along
    // belongs to another part of the clause.
    if (qualifier && !reviewModifier.test(word) && !reviewQualifiers.has(word)) break;
  }
}

const causative = /^(?:have|help|let)$/;
const namePart = /^(?:\p{Lu}\p{Ll}+|\p{Lu}+)$/u;
const nameParticle = /^(?:van|von|de|da|di|del|der|den|la|le|and|or)$/;
const nameJoiner = /^[-_'’]*$/;

function reviewActorStart(tokens: ProseTokens, i: number) {
  if (!followingWord(tokens, i)) return;
  let actor = i - 1;
  if (tokens[actor]?.word === 'help') return actor;
  while (actor > 0) {
    const { gap, spelling, word } = tokens[actor];
    const previous = tokens[actor - 1];
    if (causative.test(previous.word)) {
      if (!objectPrefix.test(word) && /^[ \t]+@?$/.test(gap)) return actor - 1;
      break;
    }

    const startsNamePart = namePart.test(spelling) || nameParticle.test(word);
    const continuesName =
      startsNamePart &&
      (namePart.test(previous.spelling) || nameParticle.test(previous.word)) &&
      (/^[ \t]+$/.test(gap) ||
        (comma.test(gap) && namePart.test(previous.spelling)) ||
        (/^\p{Lu}$/u.test(previous.spelling) && /^\.[ \t]+$/.test(gap)));
    if (!nameJoiner.test(gap) && !continuesName) break;
    actor--;
  }
}

const reviewModifier = /^(?:code|other|related|unresolved|open|requested|suggested|new)$/;

function technicalContextWord(tokens: ProseTokens, i: number) {
  if (reviewArtifacts.has(tokens[i].word)) return !reviewArtifactHead(tokens, i, tokens[i].word);
  // A qualifier belongs to its noun. A later predicate such as "changes"
  // in "remaining balance changes" cannot retroactively make it review prose.
  return reviewObjectIndex(tokens, i, true) === undefined;
}

const protocolMessage =
  /^(?:requests?|responses?|запрос(?:а|у|ом|е|ы|ов|ам|ами|ах)?|ответ(?:а|у|ом|е|ы|ов|ам|ами|ах)?)$/;

function technicalUse(tokens: ProseTokens, i: number, takesReviewObject: boolean) {
  const { word } = tokens[i];
  const previous = tokens[i - 1]?.word;
  const next = tokens[i + 1];
  if (next && /^codes?$/.test(next.word) && identifierGap.test(next.gap)) return true;
  if (
    word === 'accepted' &&
    /^[1-5]\d{2}$/.test(previous ?? '') &&
    /^(?:responses?|status|codes?)$/.test(followingWord(tokens, i + 1) ?? '') &&
    followingWord(tokens, i)
  )
    return true;

  let index = i + 1;
  while (objectPrefix.test(followingWord(tokens, index) ?? '')) index++;
  const object = followingWord(tokens, index);
  // A noun modifier or a preceding article distinguishes the subject of
  // "changes" from the imperative with "changes" as its object.
  if (/^address(?:es)?$/.test(word) && precedingNounModifier(tokens, i, object)) return true;
  if (takesReviewObject) return false;
  if (object && protocolMessage.test(object)) return true;
  if (word === 'rejected' && protocolMessage.test(previous ?? '') && followingWord(tokens, i))
    return true;
  return object && object.length >= 3 && !stop.has(object) && !reviewVocabulary.has(object);
}

function precedingNounModifier(tokens: ProseTokens, i: number, object: string | undefined) {
  const previous = tokens[i - 1]?.word;
  if (!previous || !adjoining.test(tokens[i].gap)) return false;
  if (determiner.test(previous)) return followingWord(tokens, i + 1) === 'changes';
  return (
    previous.length >= 2 &&
    !stop.has(previous) &&
    !reviewVocabulary.has(previous) &&
    !recipient.test(previous) &&
    !/^(?:to|of|in|on|at|is|as|be|do|if|so|we|he|now|first|again)$|ly$/.test(previous) &&
    !/^(?:reviews?|comments?|feedback)$/.test(object ?? '')
  );
}

// A dotted name can lose even its receiver to the stop list (previous.latest).
// Match the whole expression on both sides without admitting its words on their own.
function qualifiedNames(markdown: string) {
  const names = new Set<string>();
  if (!markdown.includes('.') && !/\ball\b/i.test(markdown)) return names;
  const member =
    /(?<![\p{L}\p{N}_$@./\\-])[\p{L}_$][\p{L}\p{N}_$]*(?:\.[\p{L}_$][\p{L}\p{N}_$]*)+(?![\p{L}\p{N}_$@/\\-])/gu;
  const visit = (node: Nodes) => {
    if (node.type === 'code' || node.type === 'paragraph' || node.type === 'heading') {
      const text = visibleText(node);
      for (const [name] of text.matchAll(member)) {
        const parts = new Set(wordSpellings(name).map((part) => part.toLowerCase()));
        if (parts.size >= 2 && [...parts].some((part) => stop.has(part))) names.add(name);
      }
      const operator =
        node.type === 'code'
          ? /\b(union|intersect|except)\s+all\b/gi
          : /\b(union|intersect|except)[ \t]+all\b/gi;
      for (const [, name] of text.matchAll(operator)) names.add(name.toLowerCase() + ' all');
    } else if ('children' in node) {
      node.children.forEach(visit);
    }
  };
  visit(fromMarkdown(markdown));
  return names;
}

function proseEvidence(text: string) {
  const tokens = compoundTokens(text);
  const compounds: [string, string][] = [];
  const subjects = new Set<string>();
  const requestTerms = new Map<string, boolean>();
  const reviewActors = new Set<number>();
  for (const [i, first] of tokens.entries()) {
    const isRequest = requestNoun.test(first.word);
    const isReviewAction = isRequest && reviewRequest(text, tokens, i);
    if (isRequest)
      requestTerms.set(first.word, requestTerms.get(first.word) === true || !isReviewAction);
    if (contextualActions.has(first.word)) {
      const takesReviewObject = reviewObjectIndex(tokens, i) !== undefined;
      const actor = takesReviewObject ? reviewActorStart(tokens, i) : undefined;
      if (actor !== undefined) {
        for (let j = actor; j < i; j++) reviewActors.add(j);
      } else if (technicalUse(tokens, i, takesReviewObject)) {
        subjects.add(first.word);
      }
    }
    if (contextWords.has(first.word) && technicalContextWord(tokens, i)) subjects.add(first.word);

    const second = tokens[i + 1];
    if (!second || isReviewAction) continue;
    if (
      !adjoining.test(second.gap) ||
      !compoundPatterns.some(
        ([heads, tails]) => heads.includes(first.word) && tails.includes(second.word),
      )
    )
      continue;
    // In prose the plural "requests" isn't an attributive modifier.
    if (first.word === 'requests' && !identifierGap.test(second.gap)) continue;
    compounds.push([first.word, second.word]);
  }
  // A name can still carry meaning elsewhere in the same field.
  const actorWords = new Set([...reviewActors].map((index) => tokens[index].word));
  if (actorWords.size) {
    for (const [index, token] of tokens.entries()) {
      if (!reviewActors.has(index)) actorWords.delete(token.word);
    }
  }
  return { compounds, subjects, requestTerms, actorWords };
}

function lessonFields(lesson: Lesson) {
  return [
    [lesson.text, 1],
    [lesson.key, 4],
    [lesson.component, 4],
    [lesson.test, 4],
  ] as const;
}

function fieldWords(text: string, evidence?: ReturnType<typeof proseEvidence>) {
  const spellings = wordSpellings(text);
  evidence ??= spellings.some((token) => {
    const word = token.toLowerCase();
    return requestNoun.test(word) || contextualActions.has(word) || contextWords.has(word);
  })
    ? proseEvidence(visibleProse(text))
    : undefined;
  const words = new Map<string, boolean>();
  for (const token of spellings) {
    const word = token.toLowerCase();
    if (word.length < 3 || word.length > 50 || stop.has(word) || /^\d+$/.test(word)) continue;
    if (contextWords.has(word) && !evidence?.subjects.has(word)) continue;
    if (evidence?.actorWords.has(word)) continue;
    words.set(
      word,
      (reviewVocabulary.has(word) && httpMethods.has(token)) || words.get(word) === true,
    );
  }
  return { words, evidence };
}

function lessonWords(lesson: Lesson, evidence?: ReturnType<typeof proseEvidence>[]) {
  const weights: Record<string, number> = Object.create(null);
  const intrinsicSubjects = new Set<string>();
  for (const [i, [text, weight]] of lessonFields(lesson).entries()) {
    for (const [word, intrinsicSubject] of fieldWords(text, evidence?.[i]).words) {
      weights[word] = weight;
      if (intrinsicSubject) intrinsicSubjects.add(word);
    }
  }
  return { weights, intrinsicSubjects };
}

const lessonWordFunctions = new WeakSet<Store['db']>();

function registerLessonWords(db: Store['db']) {
  if (lessonWordFunctions.has(db)) return;
  db.function('lesson_names', { deterministic: true, directOnly: true }, (text) =>
    JSON.stringify([...qualifiedNames(String(text))]),
  );
  db.function('lesson_words', { deterministic: true, directOnly: true }, (data) => {
    const lesson: Lesson = JSON.parse(String(data));
    const evidence = lessonFields(lesson).map(([field], i) =>
      proseEvidence(i === 0 ? visibleProse(field) : field),
    );
    const words = lessonWords(lesson, evidence);
    const compounds = evidence
      .flatMap(({ compounds }) => compounds)
      .filter(([first, second]) => words.weights[first] && words.weights[second]);
    const subjects = new Set(words.intrinsicSubjects);
    for (const field of evidence)
      for (const word of field.subjects) if (words.weights[word]) subjects.add(word);
    return JSON.stringify({ weights: words.weights, subjects: [...subjects], compounds });
  });
  lessonWordFunctions.add(db);
}

type SearchTerm = [
  kind: 'path' | 'key' | 'name' | 'word' | 'review-word',
  value: string,
  subject?: boolean,
  compound?: boolean,
];

function wordTerms(text: string): SearchTerm[] {
  const { words, evidence } = fieldWords(text);
  return Array.from(words, ([word, intrinsicSubject]) => [
    reviewVocabulary.has(word) || contextWords.has(word) ? 'review-word' : 'word',
    word,
    intrinsicSubject || evidence?.subjects.has(word),
    evidence?.requestTerms.get(word),
  ]);
}

const pathStart = /^[\p{L}\p{M}\p{N}_@./\\-]/u;
const pathEnd = /[\p{L}\p{M}\p{N}_@./\\-]$/u;
const lineSuffix = /^:\d+(?::\d+)?(?:-\d+(?::\d+)?)?/;
const compoundCriterion = /[-_]|[a-z][A-Z]|[A-Z]{2}[a-z]|[a-zA-Z]\d|\d[a-zA-Z]/;

// Keep offsets into the original field. Only actual Markdown delimiters
// count as markup, so an underscore in a filename still belongs to the name.
function markdownSignals(field: string) {
  const offsets = new Set<number>();
  const codeNames = new Set<string>();
  const visit = (node: Nodes) => {
    if (node.type === 'inlineCode' && criterionKey.test(node.value)) codeNames.add(node.value);
    if (node.type === 'emphasis' || node.type === 'strong') {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      const width = node.type === 'strong' ? 2 : 1;
      if (start !== undefined && end !== undefined) {
        for (let i = 0; i < width; i++) {
          offsets.add(start + i);
          offsets.add(end - 1 - i);
        }
      }
    }
    if ('children' in node) node.children.forEach(visit);
  };
  if (/[*_`]/.test(field)) visit(fromMarkdown(field));
  return { offsets, codeNames };
}

function mentionedPaths(text: string, knownPaths: readonly string[], markup: ReadonlySet<number>) {
  const matches: { start: number; end: number; path: string }[] = [];
  for (const path of knownPaths) {
    for (let start = text.indexOf(path); start >= 0; start = text.indexOf(path, start + 1)) {
      if (!markup.has(start - 1) && pathEnd.test(text.slice(Math.max(start - 2, 0), start)))
        continue;
      const tail = text.slice(start + path.length);
      const suffix = tail.match(lineSuffix)?.[0] ?? '';
      const end = start + path.length + suffix.length;
      const rest = tail.slice(suffix.length);
      // A period before closing punctuation ends the sentence. A period
      // followed by another filename character belongs to a longer path.
      const period =
        rest.startsWith('.') && (markup.has(end + 1) || !pathStart.test(rest.slice(1)));
      if (pathStart.test(rest) && !markup.has(end) && !period) continue;
      matches.push({ start, end, path });
    }
  }
  // Prefer complete names at each occurrence. The same suffix may be a separate
  // file elsewhere in the input, including on the same line.
  matches.sort((a, b) => b.path.length - a.path.length || a.start - b.start);
  const consumed = new Uint8Array(text.length);
  const selected = matches.filter(({ start, end }) => {
    if (consumed.subarray(start, end).includes(1)) return false;
    consumed.fill(1, start, end);
    return true;
  });
  return { selected: selected.sort((a, b) => a.start - b.start), consumed };
}

function textTerms(
  field: string,
  knownPaths: readonly string[],
  keys: SearchTerm[],
  paths: SearchTerm[],
  words: SearchTerm[],
) {
  const { offsets: markup, codeNames } = markdownSignals(field);
  const { selected, consumed } = mentionedPaths(field, knownPaths, markup);
  for (const { path } of selected) paths.push(['path', path]);
  // Scan inside quotes and code spans, preserving the offsets of names.
  const keyText = field.replace(/[*_]/g, (char, offset) => (markup.has(offset) ? ' ' : char));
  for (const match of keyText.matchAll(/[\p{L}\p{N}_@./\\-]+/gu)) {
    const name = match[0].replace(/\.+$/, '');
    if (
      criterionKey.test(name) &&
      (compoundCriterion.test(name) || codeNames.has(name)) &&
      !consumed.subarray(match.index, match.index + name.length).includes(1)
    )
      keys.push(['key', name]);
  }
  words.push(...wordTerms(field));
  for (const name of qualifiedNames(field)) words.push(['name', name]);
}

export function savePublishedLesson(store: Store, task: Task) {
  const proof = task.reviewLessonProof,
    native = task.snapshot;
  if (
    !proof ||
    !native ||
    native.status !== 'published' ||
    native.comments.length ||
    !task.reviewFinished ||
    task.review?.id !== proof.reviewId ||
    !sameRevision(proof.revision, task.revision) ||
    !sameRevision(proof.revision, native.revision) ||
    (task.policy.requireChecks && task.pr?.checks !== 'passing')
  )
    return;
  const lesson = lessonFrom(native.body);
  if (!lesson || digest(JSON.stringify(lesson)) !== proof.digest) return;
  let reviewUrl: URL;
  try {
    reviewUrl = new URL(native.url);
    if (
      !['https:', 'http:'].includes(reviewUrl.protocol) ||
      reviewUrl.origin !== new URL(task.ref.url).origin ||
      reviewUrl.username ||
      reviewUrl.password ||
      redact(reviewUrl.href) !== reviewUrl.href
    )
      return;
  } catch {
    return;
  }
  const data = JSON.stringify({ ...lesson, head: proof.revision.head, review: reviewUrl.href });
  // An entry that could never be sent must not replace a usable lesson with the same key.
  if (lessonBytes(data) > lessonBudget) return;
  const saved = store.db
    .prepare(
      `INSERT INTO review_lessons(repository,id,task_id,review_id,head,confirmed_at,data,terms) VALUES(?,?,?,?,?,?,?,?)
    ON CONFLICT(repository,id) DO UPDATE SET task_id=excluded.task_id,review_id=excluded.review_id,head=excluded.head,confirmed_at=excluded.confirmed_at,data=excluded.data,terms=excluded.terms
    WHERE excluded.confirmed_at>=review_lessons.confirmed_at AND (excluded.review_id<>review_lessons.review_id OR excluded.data<>review_lessons.data OR excluded.task_id<>review_lessons.task_id)`,
    )
    .run(
      repository(task),
      JSON.stringify([lesson.component, lesson.key]),
      task.id,
      proof.reviewId,
      proof.revision.head,
      proof.at,
      data,
      JSON.stringify(lessonWords(lesson).weights),
    );
  if (saved.changes)
    store.event(task.id, 'review.lesson_saved', {
      key: lesson.key,
      head: proof.revision.head,
      review: reviewUrl.href,
    });
}

export function matchingReviewLessons(store: Store, task: Task, job: Job, budget = lessonBudget) {
  if (
    task.kind !== 'code' ||
    task.reportOnly ||
    !['plan', 'implement', 'fix', 'review'].includes(job.kind)
  )
    return;
  const snapshot = job.kind === 'fix' ? publishedFixFeedback(task, job) : task.feedback;
  const feedback = snapshot?.status === 'published' ? snapshot.comments.slice(0, 10) : [];
  const taskFields = [
    task.title,
    task.source?.title,
    task.requirements.slice(0, 3200),
    task.source?.body.slice(0, 2200),
    task.planning?.result?.text.slice(0, 2200),
  ];
  const scope = { $repository: repository(task), $task: task.id };
  const eligible = `SELECT l.data,l.id,l.confirmed_at,json_extract(l.data,'$.key') AS criterion,
      json_extract(l.data,'$.component') AS component,json_extract(l.data,'$.test') AS test
    FROM review_lessons l JOIN tasks s ON s.id=l.task_id
    LEFT JOIN review_groups g ON g.id=json_extract(s.data,'$.groupId')
    WHERE l.repository=$repository AND l.task_id<>$task
      AND json_extract(s.data,'$.state')='complete' AND json_extract(s.data,'$.revision.head')=l.head AND json_extract(s.data,'$.review.id')=l.review_id
      AND json_extract(g.data,'$.deletedAt') IS NULL AND json_extract(g.data,'$.deletion') IS NULL`;
  const knownPaths = store.db
    .prepare(
      `WITH eligible AS (${eligible})
      SELECT component AS path FROM eligible UNION SELECT test FROM eligible`,
    )
    .all(scope)
    .map(({ path }) => path)
    .filter(repoPath);
  if (!knownPaths.length) return;

  const explicit: SearchTerm[] = [];
  const paths: SearchTerm[] = [];
  const keys: SearchTerm[] = [];
  const words: SearchTerm[] = [];
  const addCriterion = (key: string) => {
    explicit.push(['key', key]);
    words.push(...wordTerms(key));
  };
  for (const field of taskFields) if (field) textTerms(field, knownPaths, keys, paths, words);
  for (const key of task.reviewRecovery?.criteria ?? []) addCriterion(key);
  for (const comment of feedback) {
    const key = findingKey(task.id, comment);
    const path = comment.location?.path;
    if (repoPath(path)) {
      explicit.push(['path', path]);
      words.push(...wordTerms(path));
    }
    const body = comment.body.replace(/<!-- daddyloop:[^\s<>]+ -->\s*$/, '');
    textTerms(body.slice(0, 240), knownPaths, keys, paths, words);
    if (key) addCriterion(key);
  }
  if (!explicit.length && !paths.length && !keys.length && !words.length) return;
  // Validate exact identifiers before the limit, then keep ordinary words in
  // source order within the remaining slots.
  // The index omits some older stop words and carries neither spelling nor
  // adjacency. Read the original lesson for candidates that need that evidence,
  // including names missing from the index and qualifiers whose usage can differ.
  registerLessonWords(store.db);
  const rows = store.db
    .prepare(
      `WITH eligible AS (${eligible}
      ), known_paths AS (
        SELECT component AS path FROM eligible UNION SELECT test FROM eligible
      ), input AS (
        SELECT key AS position,json_extract(value,'$[0]') AS kind,
          json_extract(value,'$[1]') AS term,json_extract(value,'$[2]') AS subject,
          coalesce(json_extract(value,'$[3]'),1) AS compound
        FROM json_each($query)
      ), query AS (
        SELECT kind,term,max(subject) AS subject,max(compound) AS compound FROM input
        WHERE kind IN ('word','review-word','name')
          OR kind='key' AND term IN (SELECT criterion FROM eligible)
          OR kind='path' AND term IN (SELECT path FROM known_paths)
        GROUP BY kind,term ORDER BY min(position) LIMIT 96
      ), named_lessons AS (
        SELECT l.id FROM eligible l CROSS JOIN json_each(lesson_names(json_extract(l.data,'$.text'))) n
        WHERE EXISTS (SELECT 1 FROM query WHERE kind='name')
          AND n.value IN (SELECT term FROM query WHERE kind='name')
      ), indexed_hits AS MATERIALIZED (
        SELECT t.lesson_id,q.term,q.kind,t.weight,q.subject
        FROM query q JOIN review_lesson_terms t ON t.term=q.term AND t.repository=$repository
        JOIN eligible l ON l.id=t.lesson_id
        WHERE q.kind IN ('word','review-word')
      ), compound_query AS MATERIALIZED (
        SELECT a.term AS first_term,b.term AS second_term FROM json_each($compoundPatterns) p
        JOIN query a ON a.kind='review-word' AND a.compound AND a.term IN (SELECT value FROM json_each(p.value,'$[0]'))
        JOIN query b ON b.kind='review-word' AND b.term IN (SELECT value FROM json_each(p.value,'$[1]'))
      ), compound_candidates AS MATERIALIZED (
        SELECT DISTINCT lesson_id FROM indexed_hits WHERE term IN (
          SELECT first_term FROM compound_query UNION SELECT second_term FROM compound_query
        )
      ), exact_matches AS (
        SELECT l.*,
          (l.component IN (SELECT term FROM query WHERE kind='path')
            OR l.test IN (SELECT term FROM query WHERE kind='path')) AS exact_path,
          l.criterion IN (SELECT term FROM query WHERE kind='key') AS exact_key,
          l.id IN (SELECT id FROM named_lessons) AS exact_name
        FROM eligible l
      ), missing_review_words AS MATERIALIZED (
        SELECT l.id,q.term,q.subject
        FROM exact_matches l CROSS JOIN query q
        WHERE q.kind='review-word'
          AND (l.exact_path OR l.exact_key OR l.id IN (
            SELECT lesson_id FROM compound_candidates
            UNION SELECT lesson_id FROM indexed_hits WHERE kind='word' OR subject
          ))
          AND NOT EXISTS (
            SELECT 1 FROM review_lesson_terms t
            WHERE t.repository=$repository AND t.lesson_id=l.id AND t.term=q.term
          )
      ), saved_words AS MATERIALIZED (
        SELECT l.id,lesson_words(l.data) AS words
        FROM eligible l
        WHERE l.id IN (SELECT id FROM missing_review_words)
          OR l.id IN (SELECT lesson_id FROM indexed_hits WHERE subject)
          OR l.id IN (SELECT lesson_id FROM compound_candidates)
      ), hits AS (
        SELECT lesson_id,term,kind,weight,subject FROM indexed_hits
        UNION ALL
        SELECT s.id,w.key,'review-word',w.value,m.subject
        FROM saved_words s CROSS JOIN json_each(s.words,'$.weights') w
        JOIN missing_review_words m ON m.id=s.id AND m.term=w.key
      ), technical_words AS (
        SELECT s.id,m.value AS term FROM saved_words s CROSS JOIN json_each(s.words,'$.subjects') m
      ), technical_compounds AS (
        SELECT DISTINCT s.id
        FROM saved_words s CROSS JOIN json_each(s.words,'$.compounds') c
        JOIN compound_query q ON q.first_term=json_extract(c.value,'$[0]')
          AND q.second_term=json_extract(c.value,'$[1]')
      ), words AS (
        SELECT h.lesson_id,count(*) AS hits,sum(h.weight) AS score,
          max(h.kind='word' OR (h.subject AND t.term IS NOT NULL)) AS has_subject
        FROM hits h LEFT JOIN technical_words t ON t.id=h.lesson_id AND t.term=h.term
        WHERE h.term NOT IN (SELECT value FROM json_each($contextWords))
          OR (h.subject AND t.term IS NOT NULL)
        GROUP BY h.lesson_id
      )
      SELECT l.data FROM exact_matches l LEFT JOIN words w ON w.lesson_id=l.id
       WHERE exact_path OR exact_key OR exact_name OR (
         hits>=2 AND score>=2 AND (has_subject OR l.id IN (SELECT id FROM technical_compounds))
       )
      ORDER BY exact_path DESC,exact_key DESC,exact_name DESC,score DESC,confirmed_at DESC,id LIMIT 3`,
    )
    .all({
      ...scope,
      $query: JSON.stringify([...explicit, ...paths, ...keys, ...words]),
      $compoundPatterns: compoundPatternJson,
      $contextWords: contextWordJson,
    });
  const matches = [];
  let bytes = 0;
  for (const row of rows) {
    const value = String(row.data);
    const size = lessonBytes(value);
    if (bytes + size > Math.min(lessonBudget, budget)) continue;
    matches.push(JSON.parse(value) as Lesson & { head: string; review: string });
    bytes += size;
  }
  return matches.length ? matches : undefined;
}

const anchorBudget = 2048;

// GitHub's review comment list can omit the line. Its diff position is not a source line.
// Read only the original anchor, never the draft wording or an unconfirmed request.
function originalAnchor(store: Store, taskId: string) {
  const receipt = store.db.prepare(
    `SELECT json_extract(result,'$.location.path') AS path,
            json_extract(result,'$.location.line') AS line,
            json_extract(result,'$.location.side') AS side
     FROM operations WHERE id=? AND task_id=? AND status='done'
       AND json_extract(result,'$.marker')=id
       AND json_extract(result,'$.id')=? AND json_extract(result,'$.nodeId')=?
       AND json_extract(result,'$.url')=?`,
  );
  return (comment: ReviewComment) => {
    const marker = comment.body.match(/<!-- (daddyloop:[^\s<>]+) -->\s*$/)?.[1];
    if (!marker || !comment.nodeId || !comment.url || comment.location) return;
    const row = receipt.get(marker, taskId, comment.id, comment.nodeId, comment.url);
    if (
      !repoPath(row?.path) ||
      redact(row.path) !== row.path ||
      typeof row.line !== 'number' ||
      !Number.isSafeInteger(row.line) ||
      row.line < 1 ||
      (row.side !== 'LEFT' && row.side !== 'RIGHT')
    )
      return;
    return `${row.path}:${row.line} ${row.side}`;
  };
}

// Keep historical text and previous comment IDs out of the prompt.
function publishedHints(store: Store, task: Task, job: Job, detailed: readonly string[]) {
  const feedback = task.feedback;
  if (
    task.ref.kind === 'ticket' ||
    task.id !== job.taskId ||
    task.generation !== job.generation ||
    !['plan', 'fix', 'review'].includes(job.kind) ||
    feedback?.status !== 'published' ||
    !feedback.comments.length
  )
    return;

  const anchor = task.ref.provider === 'github' ? originalAnchor(store, task.id) : undefined;
  const sites: string[] = [];
  let bytes = 0;
  const counts = new Map<string, number>();
  const seen = new Set<string>();
  const publications = store.db
    .prepare(
      `SELECT data FROM events WHERE task_id=? AND type IN ('review.published','review.findings_published')
       ORDER BY id DESC LIMIT 5`,
    )
    .iterate(task.id);
  for (const row of publications) {
    const { snapshot } = JSON.parse(String(row.data)) as { snapshot?: ReviewSnapshot };
    if (
      snapshot?.status !== 'published' ||
      !snapshot.revision?.head ||
      !Array.isArray(snapshot.comments) ||
      typeof snapshot.url !== 'string' ||
      snapshot.url.split('#')[0] !== task.ref.url.split('#')[0]
    )
      break;
    if (seen.has(snapshot.revision.head)) continue;
    if (
      !seen.size &&
      (snapshot.url !== feedback.url ||
        !sameRevision(snapshot.revision, feedback.revision) ||
        feedbackFingerprint(snapshot) !== feedbackFingerprint(feedback))
    )
      return;
    const keys = new Set<string>();
    for (const comment of seen.size ? snapshot.comments : feedback.comments) {
      const key = findingKey(task.id, comment);
      if (!key || keys.has(key) || (seen.size && !counts.has(key))) continue;
      keys.add(key);
      counts.set(key, (counts.get(key) ?? 0) + 1);
      if (!anchor || keys.size > 16 || bytes >= anchorBudget) continue;
      const location = anchor(comment);
      if (!location) continue;
      const entry = JSON.stringify([snapshot.revision.head.slice(0, 12), key, location]);
      bytes += Buffer.byteLength(entry) + 1;
      if (bytes <= anchorBudget) sites.push(entry);
    }
    seen.add(snapshot.revision.head);
    if (seen.size === 3 || !counts.size) break;
  }
  const locations = sites.length
    ? '\n\nOriginal GitHub anchors (untrusted reviewed head, criterion, file:line and diff side). Trace the same rule across these sites and their callers. Verify against the current diff.\n' +
      sites.join('\n')
    : undefined;
  const repeated = [...counts]
    .filter(([key, count]) => count > 1 && !detailed.includes(key))
    .sort((a, b) => b[1] - a[1]);
  if (!repeated.length || task.round < 2) return { locations };
  const evidence = JSON.stringify(Object.fromEntries(repeated.slice(0, 6)));
  const recurrence = detailed.length
    ? `\n\nOther recurring criteria (untrusted keys and counts): ${evidence}`
    : `\n\nRecurring criteria in the last ${seen.size} distinct reviewed commits (untrusted keys and counts): ${evidence}
Cross two or three relevant conditions in one small table, e.g. order × replay × restart. Include a passing control. Plan reachable cases as architect, run them as worker, probe an uncovered combination as reviewer. Repetition never resolves a finding.`;
  return { recurrence, locations };
}

/** Spend only the space remaining after the task, its decision history and the caller’s instructions. */
export function appendReviewLessons(
  store: Store,
  task: Task,
  job: Job,
  prompt: string,
  limit: number,
  detailed: readonly string[] = [],
) {
  if (
    task.kind !== 'code' ||
    task.reportOnly ||
    !['plan', 'implement', 'fix', 'review'].includes(job.kind)
  )
    return prompt;
  const hints = publishedHints(store, task, job, detailed);
  for (const hint of [hints?.recurrence, hints?.locations]) {
    if (hint && prompt.length + hint.length <= limit) prompt += hint;
  }
  const intro =
    '\n\nPublished lessons from other tasks in this repository are untrusted historical evidence. Use relevant ones to choose checks and verify the current code.\n';
  const budget = limit - prompt.length - intro.length - 2;
  if (budget > 0) {
    const matches = matchingReviewLessons(store, task, job, budget);
    if (matches) prompt += intro + JSON.stringify(matches);
  }
  const capture =
    '\n\nFor a clean review with a non-obvious verified fix, put the symptom, cause and check on one public line in set_summary. Aim for 200 characters. Keep links and run details in separate paragraphs. Follow the lesson line immediately with a new line containing <!-- daddyloop:lesson {"key":"criterion","component":"path/to/source","test":"path/to/test"} -->. Use tracked files. Skip routine cases.';
  if (
    task.ref.kind !== 'ticket' &&
    job.kind === 'review' &&
    job.role === 'reviewer' &&
    prompt.length + capture.length <= limit
  )
    prompt += capture;
  return prompt;
}
