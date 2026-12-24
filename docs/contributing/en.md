[English](en.md) · [Русский](ru.md) · [All guides](../index/en.md)

# Contributing

Use Node 24 (see `.nvmrc`) and an isolated checkout. The repository's `AGENTS.md` defines workflow invariants and resource rules.

```bash
ONNXRUNTIME_NODE_INSTALL_CUDA=skip npm ci
npm run check
npm run format:check
npx playwright install chromium
npm run test:e2e
```

`check` type-checks, runs offline tests, builds from clean generated output, and checks documentation. Browser fixtures use their own server, database, repositories and account data. Do not turn an ordinary test into a paid model call or a real PR write. The opt-in `scripts/smoke-codex.ts` performs live model calls and must be run deliberately.

A PR should explain the user-visible change, relevant validation and limitations. For a module, test the common contract and its protocol adapter; see [modules](../module-development/en.md). Preserve exact native Markdown, revisions, generations and ambiguous-operation recovery.

## Measure review rounds

```bash
node scripts/review-rounds.mjs /path/to/daddyloop.sqlite SESSION_ID
```

The command reads SQLite in read-only mode and prints JSON for the selected session. A native review enters the round list when its reviewer starts or its publication is recorded. Repeated reads of the same review count once. Full and partial publications have separate counts, and each author fix run with a confirmed start counts once. A missing historical round number is represented by `null`. The report lists completed and open tasks separately. `meanCompletedRounds` is `null` when the session has no completed tasks.

For each task, `findingKeys` sums the number of distinct finding keys in each full review. `repeatedFindingKeys` sums how many of those keys also appeared in the immediately preceding full review. The `longestFindingStreak` is the maximum number of consecutive full reviews containing the same key. The value is 0 when no keys are recognized. A single full review with a recognized key contributes a streak of 1. The report uses the snapshot at each review's first recorded full publication. Partial publications are skipped. A full review with no keys or no snapshot resets all current streaks and breaks the comparison. Reviews with keys `[A, A, B]`, `[A, C]`, and `[A, B]` yield 6 distinct-key occurrences, 2 repeats, and a longest streak of 3. The report outputs only the counts for these fields.

For a WAL snapshot without a shared-memory file, the command stages the database and any WAL in a temporary directory. SQLite rebuilds the WAL index there. If the source changes while being copied, the command reports an error so the snapshot can be taken again.

## Documentation is paired

Start with the overall picture. Then use a focused diagram and a short explanation for each important flow: who calls whom, what is passed and what happens next. Explain rules through concrete examples before naming methods, locks or indexes. Link to the checks in code. Keep the technical substance, but remove repetition and avoid putting whole paragraphs in table cells.

Every topic belongs at `docs/<topic>/en.md` and `docs/<topic>/ru.md`. Update both in the same PR. The docs check rejects missing language pairs, broken local links, guides missing from the index and unreferenced images. Update the corresponding index links and both root READMEs when navigation or onboarding changes.

Legal license originals are retained in `docs/licenses/`; explanatory pages still have both languages. Screenshots live in `docs/media/` and are referenced from the paired guides. Keep user data, credentials and private bot chats out of published media.

## Reproduce the visuals

After building, capture both languages:

```bash
DADDYLOOP_MEDIA_LOCALE=en node scripts/capture-daddy.mjs
DADDYLOOP_MEDIA_LOCALE=ru node scripts/capture-daddy.mjs
node scripts/capture-telegram.mjs
```

The browser and Ink CLI run against isolated fixtures with illustrative tasks, models and quotas. The capture checks terminal restoration and service survival after disconnect; phone scenes use 390 × 844. Only images referenced by the guides or READMEs are copied into `docs/media/`; other verification captures stay temporary. The README's main image uses Mint. Telegram cards are rendered locally without contacting Telegram.

Refresh affected screenshots when UI text, layout or colors change. Never publish tokens, private conversations or corporate task contents.

## Live agent checks

`scripts/smoke-codex.ts` and `scripts/smoke-claude.ts` are opt-in and make paid model calls. For Claude, after authentication and sandbox setup, run `DADDYLOOP_LIVE_CLAUDE_TEST=1 npx tsx scripts/smoke-claude.ts`. It checks file creation, native resume and MCP dispatch in a temporary folder, with two calls budgeted at $0.25 each. Ordinary tests stay offline.

## Release history

Keep guides about current behavior. PRs hold change-specific reviews and validation; [GitHub Releases](https://github.com/heesooyaam/daddyloop/releases) hold version history. The release workflow generates notes from merged PRs; no release diary is maintained in `docs/`.
