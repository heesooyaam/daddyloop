[English](en.md) · [Русский](ru.md) · [All guides](../index/en.md)

# Tasks and the worker pool

Start a session in the CLI with `/new`, use **New session** on the website, or send `/new` to the bot. On the website, describe the goal first, then choose a workspace; its saved folder usually needs no changes. In the CLI and Telegram, follow the `/new` steps. You can paste a GitHub issue, a Tracker ticket, or an existing GitHub/GitLab/Arcadia PR.

```bash
daddy new --workspace App "https://github.com/acme/app/issues/42"
daddy sessions
daddy talk SESSION_ID "Also take https://github.com/acme/app/issues/43"
```

New messages in an existing session go to the same daddy. He imports requirements, creates work items, assigns workers and checks the result. To make an independent session, use `/new` or ask him explicitly to create a new session. In a connected Telegram forum it gets a separate topic.

An answer to a blocked author fix resumes that worker. The task retains the clarification for subsequent author turns and independent reviews.

When a worker disputes a published finding, the task shows **Waiting for daddy’s decision**. daddy checks the worker’s evidence against the requirements. If the owner needs to choose, the task shows the specific question and Telegram mentions the owner. An unanswered question is repeated after 30 minutes.

## Regression tests and independent review

Suppose the worker fixed two recent findings and the PR has 51 older ones. A clean review must account for all 53. The reviewer gets a list of outstanding findings across publications and can call check_review_coverage with the IDs it has independently verified. Each row points to the publication and comment in read_published_review. For a long list, repeat the query with the same IDs and the returned offset until nextOffset is null.

The preview records no decisions. The service checks the live findings again before accepting the result. A verification applies only to the same revision and finding version. If two attempts omit the same IDs without a change in evidence, daddy stops automatic retries. The task retains its draft and shows the remaining count and example IDs. An explicit retry is still available.

When a reviewer withdraws, defers or rejects a finding from an earlier publication, the service records the version supplied to that review run. Editing the text or moving the comment requires another assessment, even if its ID stays the same. A decision without a recorded version cannot settle a finding.

For a pull request that requires CI, the service checks the pushed commit before opening a review round and again before starting a queued reviewer. The same check applies when the target branch moves during a pause and a draft needs to continue on the new base. Pending or missing checks put the task in **Waiting for CI before review**. A failed check goes to the assigned worker with its name and link. A new commit goes through CI again. An explicit waiver applies only to the pinned revision. Automatic merge still requires passing CI.

The web task list and details show the current or last started PR review round next to the status. The number first appears when review round 1 starts and remains visible on completed tasks. Restarting a run in the same round keeps its number.

A task may have its own review round limit. A limit of 15 allows round 15 and pauses that task before round 16. Existing drafts can continue within their round. Other tasks keep running. The task card shows the reason. With notifications enabled, Telegram sends one status when the task reaches the limit. Change or clear the limit and resume the task to continue.

The worker adds or extends a repository test for each behavior-changing issue and each behavioral finding fixed in review. For example, if a setting can be cleared in the web panel, its Telegram equivalent must clear the same stored value. The worker reports the test path, case, command, and the observed results before and after the fix. One parameterized test can protect several related cases.

On the first review, the reviewer checks all promised outcomes and affected entry points and reports confirmed blockers together. On later reviews, the reviewer independently runs the relevant tests on the pinned revision and checks that they detect the pre-fix behavior. A missing or ineffective regression test is a blocking review finding for the worker. Plans, research reports and documentation use their own acceptance checks.

Suppose Telegram rejects a reset before saving the setting. The reviewer tries the reset in the web panel and reloads the profile. The same finding records where Telegram stopped and which result remains unverified. The worker adds a check of the reloaded value before changing the code, fixes the failure and reruns both paths through reload.

For branching, continuation or recovery, the architect starts at the observable result and traces every reachable path from its source. When fields or events carry the same meaning, the architect looks for one place to preserve it. Before the first review, the worker tests the distinct paths together in a small table with an ordinary run. During fixes, the worker adds the other sources of the same result, including handoff to another run. In the current review, the reviewer independently looks for another source and checks the distinct paths together. On a correction, the reviewer distinguishes a new regression from a gap in earlier coverage.

Consider a service that stops publishing reviews when a PR merges. All existing tests might merge the exact commit under review. The architect identifies a second case where the PR merges after a new push. Both cases must block further writes. Only the matching revision can satisfy the original review. Before testing event orders, the worker changes that one input and compares the final state and write count. The reviewer independently checks for assumptions shared by all examples.

For two or three conditions with a small set of fast checks, reuse existing tests and generate the remaining reachable combinations in a temporary loop. For expensive checks, prioritize the pairs most likely to interact. Report which cases reached the behavior and which remain unverified. Keep a regression test for each confirmed failure.

For recovery, trace a successful run in an isolated test. Repeat it with one interruption at a time. For example, return a temporary error on the first revision comparison, then on the second comparison in a separate run. Even identical requests can occur before and after the service saves its intent to retry. Check that the original instruction reaches the verifier exactly once without an extra write.

For a race, separate sending a request, applying the change and receiving the reply. Suppose a write has taken effect and its reply P is pending. Read a starts before read b. Each reply A or B follows its own request. This gives 15 legal orders. To generate them, add one event at a time after its prerequisites.

```js
const requires = { a: '', b: 'a', A: 'a', B: 'b', P: '' };
function* orders(done = '') {
  if (done.length === Object.keys(requires).length) yield done;
  for (const [event, before] of Object.entries(requires)) {
    if (!done.includes(event) && [...before].every((e) => done.includes(e))) {
      yield* orders(done + event);
    }
  }
}
```

Replay each order in isolation. After all replies, check the published content and the number of writes. A single path without a race only needs a direct check.

For deferred work, the worker and reviewer also check the next eligible retry. For example, a service can reject a changed review at first and then publish it on the next poll. Advance the test clock to the retry. Compare the outcome and the number of writes with the ordinary path and the expected behavior.

## Lessons from verified fixes

When a solved failure teaches something its test alone cannot explain, the reviewer can write a short cause and regression check in the final summary and annotate that paragraph with a daddyloop marker naming the criterion, source file and test file. The service validates the reviewer's confirmed write and the pinned checkout. A lesson becomes available after publication of the matching clean review, the required checks and completion of the source task.

Write the lesson on one line, ideally about 200 characters. Put links and run details in separate paragraphs. The marker on the next line identifies the code and test.

```markdown
After a pause, a late architect reply can target an older run. Match the run, revision and published review before handing a plan to the worker.
<!-- daddyloop:lesson {"key":"architect-plan-at-reviewed-revision","component":"src/core/engine.ts","test":"tests/review-recovery.test.ts"} -->
```

For new tasks in the same workspace, repository and source scope, the service searches SQLite by paths, criteria and symptoms. The architect, worker and reviewer receive up to three matches. Their combined JSON, including paths, revisions and review links, uses at most 2400 UTF-8 bytes of the space remaining after the task and its decision history. If a single entry exceeds 2400 bytes, the service skips it and keeps any previous lesson. The published review stays intact. The agent verifies applicability on its current revision.

For example, a reference to tests/queue.test.ts:8-12 selects the lesson for that file ahead of a match on general terms. Exact paths are case-sensitive. Published finding keys and the architect’s recorded criteria are matched directly. In prose, use an identifier such as signOut or retry-cache, or format a single-word key as inline code. Ordinary text needs two distinct matching words. The search skips English and Russian stop words. For a name such as Promise.all or previous.latest, the search checks the complete spelling in the lesson text even if part of the name is a stop word. At least one match must come from outside the list of general review terms. For example, “pull request” alone cannot select a lesson, while “docker pull” can. A match suggests a check and cannot resolve a finding.

## When a fix keeps missing the same criterion

For example, the same retry can lose a saved comment in the worker and later in the publication code. When the published GitHub review omits line numbers, the service looks up the original file, line and diff side in confirmed comment writes. It shows the architect, worker and reviewer where to compare the same criterion across up to three reviewed commits. These locations describe the original versions. The current diff and published feedback determine what to verify.

After two different worker commits still leave the same published criterion broken, the task architect gets a read-only turn on the current PR revision. The architect receives the original plan, the two commit pairs, the worker’s reported checks and the published counterexamples. The task card shows the architecture step in the web panel and Telegram. The architect supplies a revised plan to the assigned worker, who adds the regression test and sends the next revision through independent review. A choice about ownership or order across tasks goes to daddy. Once the architect supplies a plan for that published review and revision, the assigned worker receives it together with all published findings. Re-reading that feedback cannot start another planning turn.

When a dependent task already has a PR, its corrective architect and worker wait for the named prerequisites to finish. The queue shows their task IDs. The scheduler then resumes the saved work with the same slot. If the order would leave a prerequisite without an eligible slot, daddy gets the reason and can change ownership or order.

Rechecking the same commit, a new unrelated finding, and an unconfirmed local change do not count as failed corrections. The task keeps its worker slot during planning. A pause or restart preserves the pending step. The configured task architect applies to these turns even when initial planning was skipped.

When a worker stops partway through resolving a GitHub merge conflict, daddy can pass along failures it reproduced. For example, a test may pass on the target branch and fail after combining the branches. The coordinator supplies a short description and the last incomplete fix run ID in `resume_task.fixChecks`. The worker gets the cases with its resumed assignment on the same revision. A pending question or a manual pause still needs its usual resolution. CI and independent review remain required.

## Architecture before implementation

**Queue task** and Telegram `/task DESCRIPTION` start with a read-only planning turn. Send an issue URL to include its description and comments. The planner inspects the repository, validates an existing design or writes a concise one, identifies the acceptance checks, and hands the saved plan to implementation. A material open question waits for an answer. The implementation and independent reviewer receive the same plan.

To skip this step for one task, clear **Check architecture and plan before implementation** in the queue form or send `/task --no-plan -- DESCRIPTION`. Through a conversation with daddy, discuss the design and steps first. In GitHub workspaces daddy creates an issue or adds the agreed brief to the existing issue before dispatch. This path uses the brief directly by default. Ask daddy to validate the plan separately to enable the additional turn.

The architect inherits the session reviewer’s engine, model and reasoning effort. In **Session settings → Architect**, clear **Use the shared reviewer profile** to choose a session default. In **Queue task → Choose a model → Architect**, or on the task card, choose an override for that task. Select the inheritance checkbox to reset it. Telegram offers the same choices under `/models → Architect` and the task card’s **Architect** button. For example, `/task --architect-model MODEL --architect-effort high -- Fix search` overrides planning for this task. The developer uses its worker profile. Changes apply to queued and future planning turns; a running turn finishes on its selected profile.

The plan and implementation use one conversation per task when both profiles use the same engine. Each turn has its own model and permissions. Different engines pass the saved Markdown plan between their conversations. The independent reviewer keeps its own session thread.

## Queue a task and choose a worker

Click **Queue a task** in the web task panel or send `/task DESCRIPTION` in Telegram. The task appears under the same ID in both places. Click it on the website or send `/task DADDY-ID` for its stage, assigned worker and PR. Telegram’s `/queue` lists open tasks.

A worker can file issues or investigate a failure and return a report. daddy checks the report before the task completes. You can read the reviewed report on the website or through `/task DADDY-ID`. Saved code changes go through the usual PR review.

When queuing, you can select a numbered worker, a model and a reasoning level. Without a worker number, the service chooses a free worker. If you ask for a model, it tries a matching free worker first. If none match, the first free worker gets that profile.

Open **Workers** on the website or use `/workers` in Telegram to see the numbered workers and their tasks. Use the worker’s settings to select a model for its next task. **Apply to current task** restarts an active author step in the same working copy. In Telegram, use `/worker NUMBER MODEL EFFORT` and add `--force` to apply it to the current task. [Telegram commands](../telegram/en.md#tasks-and-workers)

If a task needs attention after its PR was merged, open its card on the website or with `/task DADDY-ID` in Telegram and choose **Verify merge**. The service checks the head with the provider and queues a read-only review of the delivered result. Successful verification and required checks complete the task and release its worker slot.

## Pool size

```bash
daddy pool SESSION_ID 3
```

The default is one worker, with a maximum of eight. This requests a target size. The scheduler applies it asynchronously. When reducing `3 → 1`, busy workers finish the **entire task**, including review, fixes and CI, before extra slots disappear. Paused work and work awaiting your input keep their slots. A new size request replaces the previous target.

Host memory/process limits can allow fewer concurrent turns than the pool size. Dependencies control order, not branch merging. daddy decides whether parallel work is useful; a larger limit does not force more workers to run.

## Review and control

The service opens GitHub pull requests and GitLab merge requests ready for review. It publishes completed native reviews and sends saved fixes automatically. On GitHub it also publishes recorded findings when a review stops early, after checking the commit, owner and native comments. Workers receive the published snapshot. An incomplete review cannot authorize completion or a merge. Tasks with a PR still require passing CI and human plan approval if configured. GitHub auto-merge is off by default.

For an existing GitHub issue, use its URL as the task source. A standalone issue URL or a line such as “GitHub issue: https://github.com/owner/repo/issues/42” imports the issue in the selected repository. Other links in the requirements are references. A PR for an imported issue includes its closing reference, so merging into the default branch closes that issue.

With GitHub auto-merge enabled, a reviewed task waits for merge confirmation and keeps its assigned worker. A conflict goes back to that worker with the task’s working copy and conversation. Turning auto-merge off restores completion after review and required checks.

Use the main daddy chat for instructions. Task reports show progress and offer plan approval when required. Plan approval checks the exact revision and generation again.

`/pause` pauses the session; `/resume` resumes it. Closing the CLI/browser only disconnects the client. Stopping the service is different: interrupted work is recorded and must be resumed after inspection. See [operations](../operations/en.md).

When Codex reports that its usage limit is exhausted, the interrupted step waits for a fresh account check to confirm that ordinary usage is allowed again. The service keeps failed attempts in history and checks the current PR and review before continuing. Questions and pauses still wait for the user. Spending a reset requires a separate confirmation.

## Auto-merge on GitHub

On the web or in Telegram, open the session settings to enable **Auto-merge GitHub PRs**. This includes existing reviewed open PRs and future tasks in that session. In a task card choose **Session default**, **On** or **Off**. An explicit task choice takes precedence.

When GitHub confirms a conflict with the target branch, daddy assigns the repair to a worker. The service merges the pinned branches in the managed working copy. The worker resolves the conflict and tests the result. The service pushes the merge commit to the same PR using a normal push. daddy reviews the new revision and waits for passing CI. If the worker needs a decision about the intended behavior, the task card shows its question.

For an open PR, the service reads the current target branch commit directly from GitHub. If the target advances during a conflict repair, the service preserves the fix on the PR branch with a normal push and reviews it against the updated target. The web task list and Telegram /queue show why auto-merge is waiting, including draft PRs.

When GitHub throttles requests, the service persists the host deadline, then resumes polling and reconciles the PR. A saved fix uses a normal push after verifying both branches. If the target advanced, GitHub must confirm its ancestry, and the new revision goes through independent review. A timed-out review can be retried automatically once.

The service waits for a completed independent review, a published review with no outstanding findings, and passing CI on the current revision. GitHub checks the supplied head SHA and repository rules. The service prefers squash, then a merge commit, then rebase according to the repository’s allowed methods. The task card shows the outcome or why the merge is waiting.
