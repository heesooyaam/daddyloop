[English](en.md) · [Русский](ru.md) · [All guides](../index/en.md)

# How daddyloop works

Start with the overview, then follow [task creation](#1-how-a-message-becomes-a-task), [agent execution](#2-how-an-agent-starts), [tools and adapters](#3-how-an-agent-calls-tools), [the review loop](#4-how-the-review-loop-closes), [parallel work](#5-which-runs-can-work-in-parallel) and [cancellation and recovery](#6-how-cancellation-blocks-old-results).

## The big picture

You set the goal. daddy assigns work to workers and reviews the result. The application starts agents, saves history and sends findings back for correction.

For example, “Fix search” goes through implementation → review → fixes → another check. Below, we follow that task from the first message to the result.

```mermaid
flowchart TB
    U["Web / CLI"] <-->|"Messages and state"| S
    T["Telegram"] <-->|"Messages and buttons"| S
    subgraph H["Your server host"]
        S["daddyloop<br/>Background Node.js service"] <-->|"Runs and results"| A["Agent processes<br/>Codex / Claude"]
        S <-->|"Saved data"| DB[("SQLite")]
        S <-->|"Files<br/>and commits"| W["Task working copies"]
    end
    S <-->|"PRs<br/>and comments"| R["GitHub / GitLab / Arcadia"]
```

**The website, CLI and Telegram control one service on the server.** Closing your laptop leaves the service and agents running. Connection options are covered in [web access](../web/en.md).

Inside the service, `Daddy`, `Worker`, `Engine` and the other components are objects in one Node.js process. They call each other's methods. Codex and Claude run as separate processes; adapters handle their protocols.

## 1. How a message becomes a task

The service saves the message first. It then starts one coordinator turn: a model run that handles the request. The model can answer you or assign work.

```mermaid
sequenceDiagram
    participant U as Web / CLI / Telegram
    participant S as Service<br/>Daddy
    participant Q as SQLite
    participant A as Coordinator<br/>model
    U->>S: “Fix search”<br/>and session ID
    S->>Q: Save message<br/>and queue a turn
    S-->>U: Message accepted
    S->>Q: Take the next turn
    Q-->>S: Message and settings
    S->>A: Goal, tasks,<br/>recent conversation
    A->>S: create_task + dispatch<br/>create and assign work
    S->>Q: Save task<br/>and worker run
    S-->>A: Task and run IDs
```

The website and CLI send text over HTTP. Regular Telegram messages call the same `Daddy.chat()`. “Accepted” means the request is saved. The model's answer arrives later. The web client fetches updates about every two seconds.

**Queue task** on the website and `/task` in Telegram call the same service operation. It saves the task and its first author run together. A retry with the same request ID finds the same task. The dispatcher can start the run as soon as a worker is available. Both interfaces show the same task IDs and worker assignments.

Direct queueing starts a read-only architecture check by default. The planner validates the ticket against the repository and returns a Markdown plan for the pinned base. The engine stores the plan and queues implementation in one transaction. A stale or incomplete plan cannot advance the task. The coordinator path records the agreed coding brief in the GitHub issue first and starts implementation directly unless a separate plan check was requested. See [task controls](../tasks/en.md#architecture-before-implementation).

A plan uses the task architect override, then the session architect override, then the session reviewer profile. The worker slot selects the developer profile independently. Compatible planning and implementation turns resume the same task thread with their own per-turn permissions. A legacy planner-only thread can finish its clarification, and an incompatible engine receives the saved plan in its own context. See [queue selection](../../src/core/store.ts) and [native thread selection](../../src/modules/agents/registry.ts).

The coordinator receives the goal, task board and recent messages. It uses tools to read older conversation or task details. For example, `create_task` creates “Fix search” and `dispatch` assigns implementation. The service first checks the selected workspace, the task's session and its dependencies.

When a worker finishes, an event queues another coordinator turn. That is how it learns about the result and can assign more work or ask you a question.

Code: [HTTP request handling](../../src/server/daddy.ts), [Daddy.chat(), tick(), onEvent() and tool checks](../../src/core/daddy.ts), [tasks from text and tickets](../../src/core/ticket-workflow.ts).

Saved conversation messages feed all clients and the linked Telegram topic. `onAssistantMessage` carries completed public text blocks during a coordinator turn; diagnostics and tools use separate events. The host checks the run generation before saving public text. Telegram records the source of a user message to avoid echoing it into its original topic.

## 2. How an agent starts

A **session** is a conversation with daddy and all its tasks. A **task** is one result, such as working search. A **run** is one step: implement it, review it or address findings. One task can have many runs.

The scheduler finds a ready run in the queue, checks capacity and resources, then prepares a folder and calls the agent. This scheduler is named `Worker` in code; it starts models for both roles.

```mermaid
sequenceDiagram
    participant Q as SQLite<br/>tasks and queue
    participant W as Scheduler<br/>Worker
    participant A as Agent<br/>adapter
    participant E as Task rules<br/>Engine
    W->>Q: Take a ready run<br/>Store.claim()
    Q-->>W: Task and run settings
    W->>W: Prepare a folder<br/>through Workspaces
    W->>A: Run with folder,<br/>goal and settings
    A-->>W: Result, report,<br/>checked commit
    W->>E: Validate the result<br/>completeJob()
    E->>Q: Save state<br/>and the required next step
```

**Folder.** A named workspace points to the source repository and allowed scope. `Workspaces` prepares separate task copies; `ArcWorkspaces` handles Arcadia. In automatic mode the repository module prepares a session copy before the first model turn, then allocates workers their own copies. A worker changes its own copy, while the reviewer reads a pinned code version. Coordination has its own `DaddyWorkspace` copy. The user's source checkout is not switched, and uncommitted changes are preserved.

For a Git URL, the hosting module validates the address and supplies authentication through `GitRepositoryTransport`. `Workspaces` asks Git for the default branch and commit, fetches that commit into a task-owned Git database, then creates a worktree. The next task gets a separate database and branch; retries reuse the existing copy. A local Git source is read without fetching into it. [The source-to-copy diagram](../workspaces/en.md#one-source-separate-workers) shows the separation.

**Settings.** The agent profile and instructions are saved with the queued run. The first dispatch in a session applies any explicit task or worker profile and saves the selected profile with the run. A session-wide worker profile replaces slot overrides and applies to queued author turns. An active worker turn finishes on its current profile. `AgentRegistry` selects the adapter by `profile.engine`.

**Result.** The agent returns a status, report and the commit it worked against. `Engine` checks these against the task and repository. A “done” message is insufficient: an unfinished review, for example, leaves the task open.

The saved objects are `ReviewGroup` (session), `Task` (task), `Job` (task run) and `DaddyJob` (coordinator turn).

Code: [Worker](../../src/runtime/worker.ts), [Store](../../src/core/store.ts), [data types](../../src/core/types.ts), [Git copies](../../src/runtime/workspaces.ts), [Arc copies](../../src/runtime/arc-workspaces.ts), [coordinator copy](../../src/runtime/daddy-workspace.ts).

### Who stops a build when a run ends

```mermaid
flowchart LR
    R[AgentRegistry] -->|Save owner and launch marker| O[RunProcesses]
    O -->|Marker in environment| A[Agent adapter]
    A --> C[CLI]
    C -->|Inherited marker| P[Shell / build / detached child]
    E[Run ends or is cancelled] --> O
    O -->|Verify identity, then stop| P
    O <-->|Ownership receipts| D[(SQLite)]
```

Closing the CLI alone is insufficient: a background build can detach and keep its working copy busy. The host records ownership before launch. Both adapters pass that marker to commands, so the host can find descendants even after their original parent exits. On completion, failure or cancellation it sends SIGTERM, waits briefly, then uses SIGKILL if necessary. It checks the user, host boot and process start time before signalling. Surviving processes are recorded as still stopping; their files remain intact.

Codex and Claude commands receive DADDYLOOP_RUN_DEADLINE_MS, the current run’s deadline in Unix milliseconds. For example, before starting a long test suite the agent can compare this value with the current time and reserve time to report. Compaction within a run keeps the same deadline. A required check that has not finished leaves the work incomplete.

Recovery retries verified leftovers before asking a model for a cleanup plan. It can remove disposable run caches after their processes stop; active runs and redirected or mounted cache paths are protected. Startup recovers abandoned run ownership before scheduling new work. See [RunProcesses](../../src/runtime/run-processes.ts), [adapter contract](../module-development/en.md) and [lifecycle tests](../../tests/run-processes.test.ts).

## 3. How an agent calls tools

Suppose the reviewer finds a bug and wants to leave a comment. It sends the application a command with the text and code location. This is the command's path:

```mermaid
sequenceDiagram
    participant A as Agent
    participant T as Adapter
    participant B as Broker<br/>and Outbox
    participant R as Repository<br/>module
    A->>T: add_comment:<br/>text, file, line
    T->>B: onTool:<br/>name and arguments
    B->>B: Check role and revision<br/>Save write intent
    B->>R: createComment
    R->>R: Create a draft comment<br/>through API / CLI
    R-->>B: Comment ID
    B->>B: Save confirmation
    B-->>T: Tool result
    T-->>A: Comment ID
```

`Broker` checks that the run is still valid, the code is unchanged and the role may call this command. A worker cannot create review comments or verify its own fix. The response — a comment ID or an error — returns to the agent through the same path. Comment Markdown is preserved.

`Outbox` handles lost responses. **If the provider creates a comment and the connection breaks, creating another comment immediately would be wrong.** The service records the operation ID and arguments before writing, then looks for an existing result. If it cannot establish the outcome, it stops the retry for inspection.

The adapter translates this shared exchange into the selected CLI's protocol. For Codex, JSON requests and responses travel through the process's standard input and output: app-server JSON-RPC. Claude uses Agent SDK `query()` and MCP tools. The rest of the application receives the same calls and results.

The common runtime interface from [runtime/agent.ts](../../src/runtime/agent.ts):

```ts
export interface AgentRuntime {
  run(input: AgentInput): Promise<AgentResult>;
}
export interface SessionRuntime {
  runSession(input: SessionInput): Promise<AgentResult>;
}
```

`run()` performs a task step; `runSession()` performs a coordinator turn. Inputs include a folder, goal, profile, instructions, tools and cancellation signal. The output is a result; `onTool`, `onEvent` and `onSession` callbacks carry commands, progress and the conversation ID for resuming later.

`RepositoryRegistry` selects the repository module: `ReviewProvider` handles comments and `SubmissionBackend` creates PRs. The model catalogue, usage and CLI updates also belong to the agent module. Full contracts and a registration example are in [Write a module](../module-development/en.md).

Code: [AgentRegistry](../../src/modules/agents/registry.ts), [Broker](../../src/core/broker.ts), [Outbox](../../src/core/outbox.ts), [RepositoryRegistry](../../src/modules/repositories/registry.ts).

## 4. How the review loop closes

For example, replay after restart might lose a reply only when the topic changes. Two separate tests can miss that interaction. When a criterion recurs, the [service](../../src/core/review-lessons.ts) shows its key and the number of occurrences across the last three distinct commits with published reviews. The architect traces reachable sources of the same outcome, the worker tests their paths together before the first review, and the reviewer independently checks for another source during that review. This hint leaves finding status unchanged. Compatibility findings require a supported path to failure. Preserve deployed data, confirmed writes and promised migrations.

The scheduler publishes a finished native review and pushes a saved worker commit. These steps do not need an extra coordinator turn. If automatic publication or push enters a state that needs a decision, the coordinator receives that transition. Independent review still runs on the resulting revision.

For a correction, the worker checks the behavior behind the published finding across affected entry points. The worker also runs affected previously passing cases on both versions with identical inputs and leads the existing summary with the results for each case. The reviewer independently checks a key passing case and records any limit on the comparison. A repeat reviewer can reuse verified coverage from the same target and an ancestor commit. The correction prompt includes related tasks and plans, the published feedback and the requested change. A full review is needed if the earlier baseline cannot be verified. If the target branch advances before the review starts and the PR commit stays the same, the [scheduler](../../src/core/engine.ts) carries the empty draft forward and asks the reviewer to check the impact of the new base too. This requires a match between the feedback and the latest full review. A partial review or a draft with existing work still requires a [full check](../../tests/review-context.test.ts). If the model has not started and CI allows an immediate review, the replacement keeps its place in the queue. Previous results do not carry over.

A finding describes the unmet acceptance criterion, related failures and a check that demonstrates the expected outcome. On a recurring criterion, or from the third review with previous findings, the reviewer saves the diagnosis and revised correction strategy in the native summary before adding a new finding. This happens in the existing review turn. The worker receives that summary after publication. The next reviewer receives a bounded excerpt of the worker report for the matching published feedback and saved commit. If the earlier review changes after a confirmed fix, the reviewer still checks a previously passing case. A full publication ends that comparison cycle. The review names the starting commit when the journal connects a correction from the current cycle to the pinned head. If the baseline cannot be established, the reviewer records that limit. When a CI repair or conflict resolution saves a new commit, its report is linked to the published feedback delivered to that worker run. A CI rerun on the same commit leaves the report from the saved correction available for review. For older saves, the journal can prove the link through a confirmed external fast-forward or a conflict fix tied to the publication through its initial assignment or a saved checkpoint. A partial publication needs its recorded content fingerprint and confirmed comment writes.

At the first recurrence of a published criterion, the worker gets its key and the before and after commits of the latest confirmed correction, if the prompt has room. The worker uses that pair to check the earlier and current counterexamples together. Missing local history does not prevent the fix.

When a published criterion still fails after two confirmed corrections, the task architect checks the strategy before the next fix. A native finding marker identifies the criterion. The saved-fix journal identifies both commit pairs. The architect receives the counterexamples and checks the final consumer. The service validates the PR and published feedback before recording the revised plan and queuing the worker in one transaction. The coordinator handles ownership decisions spanning multiple tasks. See [repeat detection](../../src/core/review-recovery.ts) and [recovery scenarios](../../tests/review-recovery.test.ts).

A confirmed merge from the target branch can connect two fixes on the same PR. The merge counts as a correction only when its worker run received the published findings and the service confirmed its saved commit on that PR. Older records with missing proof do not establish a correction.

The review stays pinned to its original revision when the target branch advances during publication. The architect’s plan and the current merge base are checked separately, and the worker rereads the published findings before applying an accepted plan. The service checks the published review again after preparing the merge. If the review changed, the next turn goes to the independent reviewer with the updated findings.

A finding covered by the previous plan cannot trigger another architect run on the very next review by itself. When a different finding triggers that run, the architect sees both recurring criteria. The worker receives examples from both earlier corrections with the revised plan. If one correction used a previous plan for that criterion, the architect and worker also see the earlier hypothesis. The service matches the task, revision, review and its contents against the completed run. For migration findings, the reviewer establishes how users could have acquired the data. A test on an intermediate patch can reproduce a bug. A migration requirement for its format needs a supported source such as a deployed version or a backup.

When a worker repairs CI between two corrections, [recurrence detection](../../src/core/review-recovery.ts) can follow those commits. The service checks the assignment, branches, push and observed commit. A CI repair preserves the chain without counting as a correction. An unknown transition stops the search.

For example, the worker pushes fix B and the same PR advances to C before review publication. If the [service confirms](../../src/core/engine.ts) that C includes B, the architect sees the worker's changes through B and the findings on C. The extra push does not count as another worker attempt. Review and CI check C. A full or partial review already published on B prevents this attribution.

The service records each automatic request to the architect with its revision and published findings. A repeated request recovers the confirmed handoff. If the evidence is missing, the service pauses this task and notifies the owner in Telegram.

If main advances during replanning, the [service](../../src/core/engine.ts) checks GitHub ancestry. The architect can continue diagnosing the original comparison when the branches, PR head and published findings still match. The corrected commit still needs CI and independent review against the current base. When resuming at the round limit, the service can recover a plan cancelled by an earlier release before the model started. It checks the stored request against the published GitHub review before assigning the work again.

To retain a verified lesson the service first attests the reviewer’s summary annotation on the pinned revision. Shared memory takes the paragraph from its matching published review after the task completes. Paths and terms are indexed locally. Retrieval excludes the source task, superseded revisions and other source scopes. See [retention and retrieval](../../src/core/review-lessons.ts) and the [memory boundary tests](../../tests/review-lessons.test.ts).

Work such as filing issues can produce a report with links and other evidence. When the task branch is still at its starting base, the service saves the report and queues an independent check by daddy. The task completes after the reviewer verifies the result against the original requirements. The run generation and pinned revision guard the result. daddy can then use the report to queue follow-up work.

When the task branch has saved changes relative to that base, the service sends them to a PR through `TicketWorkflow`. This includes commits preserved from an earlier run. You can also attach an existing PR directly. Both paths use the same review loop.

```mermaid
flowchart TB
    R["Review code<br/>Draft findings"] -->|"Review completed"| P["Publish<br/>the review"]
    P --> Q{"Any findings?"}
    Q -->|"Yes"| F["Worker<br/>fixes findings"]
    F --> H["Push<br/>a new commit"]
    H -->|"Review again"| R
    Q -->|"No"| C["CI and plan<br/>Engine checks"]
    C -->|"Passed"| E["Task complete"]
```

For PRs with required CI, [Engine](../../src/core/engine.ts) checks the pinned revision before allocating a round. [Worker](../../src/runtime/worker.ts) repeats admission when a queued review starts. Waiting for CI occupies no reviewer slot.

When all reported checks succeeded, the [review context](../../src/runtime/review-ci.ts) can include their names for that exact revision. The reviewer can reuse a full CI run after confirming its coverage and environment. The reviewer still reproduces each behavioral finding independently and tests the fix. Skipped checks and waivers provide no such evidence.

For simple GitHub Actions jobs, the [adapter](../../src/providers/github-review-steps.ts) checks the successful push attempt and job ID against the PR head. For example, two jobs named test can belong to different events. The service matches ordered steps to literal npm commands in the workflow at that commit. Conditional commands, custom step names, ambiguous configurations and unavailable details leave verification to the reviewer. The evidence guides local testing and cannot authorize a merge. For verified npm steps with valid timestamps, the reviewer sees the elapsed time in CI in seconds, in command order. The reviewer can compare it with the time left in the turn. If the prompt has limited space, timings are dropped before the command evidence.

**From review to fixes.** The reviewer prepares native comments during a turn. When a GitHub review is incomplete, daddy can publish its confirmed findings on the original PR commit and assign the worker to address them. With auto-merge enabled, a confirmed merge conflict goes to the assigned worker first. The next commit still requires a full independent review. The coordinator can read the actual question using read_task.

**From a fix to another review.** Suppose a bug was found in commit H1 and the fix is saved in H2. After H2 is pushed, `Engine.completeJob()` makes the task ready for review. The scheduler starts it after CI passes for H2. This transition closes the loop.

If a later push already contains a worker commit that was confirmed on the same PR, the service can clear the old pending-head pointer. It checks the saved fix, subsequent push and observation, then verifies ancestry and re-reads the live revision. The worker keeps the published findings and worktree.

A request to message the worker during submission is stored with the task. After the saved commit is confirmed and its review is published, the scheduler delivers the instruction on the current revision. When a worker reports an incomplete fix without a human question and GitHub confirms a conflict, the service checkpoints the local edits, assigns conflict resolution to the same worker, and requires independent review of the resulting commit.

**Finishing.** The reviewer must account for earlier findings: verify the fix or record a decision to withdraw, defer or reject a finding. Completion then needs an empty published review and the task's required checks: CI and, for a plan, approval. For opted-in GitHub tasks the scheduler rechecks the published review, CI and PR revision before sending a merge request with the reviewed head SHA. An uncertain write is reconciled through the outbox. A confirmed merge conflict on an opted-in task queues an author run on the pinned PR and target commits. The service pushes the resulting two-parent commit to the same PR and queues independent review of the new revision.

The opening request includes whole decisions for the pinned revision and known findings. Their budget uses the space left after all required review text. Reviewers, including those verifying a merged PR, can use read_review_decisions to page through the task's journal by comment ID or commit. Codex discovers the read-only tool when starting or resuming a thread, independently of the native review tools stored in the thread. Authors can read decisions linked to the published feedback provided to them. SQLite filters the journal before reading a page. The tool caps each JSON response by its UTF-8 size. When a reason spans several pages, every fragment carries its decision ID, comment ID, and commit. If repeating the other fields leaves less than half a page for the reason, the tool returns the entire record as JSON fragments. Join their text and parse it when the record is complete. Follow the cursor until it is empty. See the [context selection and history reader](../../src/core/review-decisions.ts).

On a Codex review context overflow, the adapter resumes the same thread and requests history compaction. It waits for the compaction turn to finish before continuing the pinned review. The existing fresh-thread recovery for opted-in GitHub tasks remains available if the thread still cannot continue. Native drafts and the coordinator conversation are preserved. See the [Codex app-server compaction protocol](https://developers.openai.com/codex/app-server#trigger-thread-compaction).

After a saved fix is confirmed, a pending GitHub review on the previous head can block the next review. For opted-in tasks, the service archives its draft Markdown in SQLite before deletion. Replacement requires the same account, marker and revision, zero inline comments, and either the original placeholder or a summary matching a confirmed write receipt. Unrecognized edits stay on GitHub. The new draft is attached to the confirmed head and needs a full review.

With GitHub auto-merge enabled, successful review and checks move the task to `awaiting_merge`. The pool keeps the assigned worker through conflict repairs and releases the slot on confirmed completion. Dependent tasks wait for completion as well.

When GitHub reports the same merge commit against several target bases, the service saves each base before checking ancestry, including bases first seen while rechecking a publication or in a read that finishes during a pause or shutdown. Verification can start when Git confirms that the current base includes every observation. An unanswered review question also keeps its original run ID through a pause or resume on the same revision. For tasks paused before an upgrade, the service uses the previously accepted answer and the state journal to recover the question.

A CI repair can use a previous publication as context. During recovery the service remembers a dismissal or change to that publication, even if a later read returns its old contents. The original snapshot stays in the archive and is excluded from subsequent agent context and required finding verification. If the source read fails, the next reviewer waits for a complete read even if CI has recovered. Before starting the repair, the worker uses the latest PR response to decide whether CI still needs work and which checks to show.

The service publishes a completed review and pushes the saved commit automatically after checking the PR revision. Incomplete checks and disputes leave the task open. Review continues while it makes progress. Repeated identical findings stop the cycle for a decision.

Code: [Engine transitions](../../src/core/engine.ts), [Worker scheduler](../../src/runtime/worker.ts), [PR submission](../../src/core/ticket-workflow.ts). The [loop tests](../../tests/worker.test.ts) cover review, fixes and another check.

When a worker fixes H1, the service records the run, starting revision and PR in SQLite before saving. Git keeps the resulting H2 under a ref for that run in the task’s object store. The ref travels with the standard backup. After a restart, the service can recover and submit H2 even if the author copy has moved. If it cannot identify the saved commit or confirm its delivery to the pinned PR, it leaves the task open and preserves the author copy. For Arc, the service records the exact hash reported by the commit command before checking the leased branch. It confirms that the commit has the single parent recorded for the save and can resume this check after an interrupted read. A portable Arc restore preserves recovery files and requires a new lease.

The independent reviewer opens a clean copy at the confirmed PR revision. The service reads findings from their original publications across review rounds. It also checks IDs from later author snapshots bound to the publication, including GitHub snapshots linked by a native URL or confirmed writes. A worker resolving a conflict reads the publication that supplied its findings before and after preparing the merge. A worker fixing CI reads the current published feedback when the task has prior findings. On older GitHub tasks, a native URL and the publication record can establish the review handle. It matches previously recorded findings by native ID even when their Markdown changes, and checks each version before accepting a verification or using a recorded decision. A changed finding needs a fresh check. If the published reviews exceed the initial input budget, the reviewer reads their complete Markdown and native IDs in pages through read_published_review. Earlier native drafts stay available for inspection. When confirming publication and before starting the author, the service checks the recorded findings against the native review. The service uses the same check for external merge verification, for review updates after discussion, and when starting, completing or publishing a repeat review. If it cannot associate a published note with its draft or a confirmed native ID, or a read omits a known note, the task stays open with its previous snapshot.

For example, GitHub may still be calculating mergeability when findings are published. The service waits for the result. A confirmed conflict assigns one integration job to the existing worker. The same decision applies at review start and during the final merge check. With no conflict the author can address the published findings. A merge request requires a fresh published review with no findings and passing CI on the pinned revision. An uncertain previous write is reconciled with GitHub first.

[nextPrAction](../../src/core/pr-routing.ts) defines the order of decisions. [Engine](../../src/core/engine.ts) preserves drafts or local changes and assigns the worker. [Auto-merge](../../src/core/auto-merge.ts) consults the same rule after reading the review and immediately before writing to GitHub. The [regression tests](../../tests/auto-merge.test.ts) exercise the same conflict through different entry points.

For example, one PR is ready to merge into main and another review is queued against that branch. The [scheduler](../../src/core/auto-merge.ts) allows up to 30 seconds for the first merge check in the same repository and target branch. After a merge, the next review checks the updated base. If GitHub reports a blocker, the queue continues immediately. Authors, other branches and running reviews keep working. See the [queue tests](../../tests/auto-merge.test.ts).

A transient GitHub read failure is retried by the scheduler, with a persistent backoff. When a PR was already created the service records its URL, submitted commit and task generation and retries only the read needed to attach it. If the response to PR creation was lost, daddy searches for the original submission using its marker, branch and author before taking further action. The queue displays the retry time or an actual owner question.

An open PR submitted for review as a draft can receive feedback while it remains a draft. The service remembers when it sees the PR ready on the same head and target, even if polling updates the displayed status or the service restarts. It records readiness as soon as GitHub returns the PR, even if a subsequent CI or target branch read fails. If that PR returns to draft, the service stops before the next write. A draft PR cannot auto-merge.

Before creating a GitHub review draft, the service records its marker, account and PR revision. If GitHub returns HTTP 502, the scheduler waits and checks all pages for the original review, including submitted reviews. Empty lists and failed reads keep the intent pending. An uncertain journal entry still requires reconciliation when its outbox row is missing. Recording the original account before the first write does not by itself start that write. A new POST requires a confirmed refusal or an intent that has yet to send a request. The scheduler rechecks the account, target and revision before writing. An incompatible PR or account response cancels writes already in preparation. Once GitHub reports a merge, the service blocks further review writes for that PR, even after a restart or if another head or target was merged. Verifying delivery still requires matching revisions, the target branch and complete PR and CI data. A matching draft keeps its native ID. The service checks its contents before queueing the reviewer and again before starting the agent. It completes source and PR reads before the final draft check, including on retry. Reading an owner edit during a run does not authorize replacing it. A pause or shutdown during first admission preserves the original review for the next run. A temporary 404 during either the review or comments read delays the same queued job. The service preserves edited or submitted reviews for inspection. Waiting for CI does not authorize a new round after a manual publication. With a recovered draft and failing CI, the task asks the owner to resolve the checks while preserving the draft. An authorized retry uses a new round only after CI admits review. If a CI worker needs published findings on its pinned revision, it reads them by the original review ID and rechecks the CI status before starting. A response that omits a known comment or shows a published review as a draft defers admission and preserves the last confirmed snapshot. The service saves the observed Markdown and comment IDs before any further PR read or before returning them to an agent. A complete response explicitly dismissing the review preserves its contents and asks the owner to inspect it. CI preserves the account and round of a refused write. A confirmed worker push pins a new marker to the new revision. If an authorized retry reaches an external merge while waiting for CI or refreshing the original publication, merge verification uses the original publication and its current findings. The next draft is reconciled separately from the original publication. A confirmed successor does not replace the original publication while the new review is waiting to start. When the base advances, an earlier round confirmation expires and published findings on the same target and PR head remain available for the next round. Merge verification still rereads and accounts for the original findings. The active reviewer checks the target, account and known comment IDs when reading the recovered draft. The same checks protect review tools, publication and the handoff to the worker. A confirmed addition contributes its comment ID immediately. A partial response contributes the IDs it contains and cannot replace the last complete snapshot. Only a confirmed native deletion can remove an expected ID. Before editing a draft summary or comment, the service compares that element with the version the reviewer saw. For a summary, it rereads the draft after the final PR check and preserves evidence of owner edits observed while the write is in flight. When several drafts are published before independent review, the reviewer checks each publication and accounts for its findings. Before accepting an open PR review, releasing a clean review, or completing after CI or approval, the service rereads its source publications. It stores their reviewed versions separately from the feedback published in the current round. A renewed reviewer receives a fresh copy. A verification decision applies to the Markdown that the reviewer saw. The state and summary received from GitHub survive a failed comment-list request. Only a confirmed native deletion can waive a missing finding. When a reviewer or worker prompt exceeds the input limit, the read-only read_source_review tool pages through the source IDs and locations and returns the full Markdown. After early publication, an explicit retry verifies the original review and PR target before starting a new round, assigning a conflict repair or verifying the merged result. Read-only merge verification saves an explicit request across transient failures and restarts, including a failed first PR read before or after binding the review ID or starting the reviewer. A confirmed open PR on the original target clears a provisional merge request so the owner can retry the original review. The same retry applies while waiting for publication or merge and while reading the attached review, its account and the final PR metadata. A provisional merge check keeps the open reviewer question. An explicit retry with an answer supersedes that check and carries the answer to the reviewer. The service verifies the original merge target without an existing review after a confirmed refusal or when the journal and the recorded intent establish that no write started. A retry carries the owner’s clarification into the next review or merge verification, including when a conflict repair must finish before the next review. When a new round follows a verified publication, archiving the original review and recording the next draft intent happen in one transaction. The merge verification phase survives pauses, service interruption and waits for CI or plan approval even without a review ID. The service saves the base observed for the same merge before rejecting a review job or tool call that requires an open PR. The merge check uses that observation even if the job is cancelled. If the first read after resuming fails, the scheduler retries the same phase. A completed report returns to its approval or CI gate, even after another pause during the retry delay. It checks the original account and target, uses the known ID when available, and leaves an unresolved intent open. A manual or resource pause during preparation preserves the job kind for an ordinary review or a merge verification. Merge verification retains the original review ID across temporary read failures and waits for CI or plan approval. It accepts a confirmed unchanged draft, or requires the reviewer to account for the published findings. The service checks the same review and the latest PR before completion. Conflict repairs reread the original publication by ID. For older tasks, a native review link or matching comment IDs can establish identity from SQLite publication events even after text edits. If the target base changed, the service first verifies that the same target branch advanced. After a confirmed advance of the same target branch, the reviewer checks the updated revision on the same PR head. Publication retries use the same review ID and compare its contents with the saved draft. GitHub review recovery preserves the exact state and text observed in the review header and each successful comment page, even when a later read fails. A successful summary write confirms the submitted text. A concurrent read can already have seen an owner edit, which must be preserved before reconciling the full draft. Reads that return the same draft can complete without undoing a summary already confirmed for the current reviewer. When a confirmed write by the current reviewer overlaps a failed draft read, the service saves the completed report with its original draft and checks that draft before accepting the report. A temporary failure retries the read with the same report. The new snapshot must agree with what the reviewer saw and what their confirmed writes changed. An internal reread cannot credit the reviewer with an unseen owner edit. Verification compares the reviewed draft and every applicable publication with fresh data before completion. A verified decision binds the Markdown and the location of the native comment.

An unanswered review question stays bound to its original run across task and session pauses, including repeated resumes from a waiting state. On upgrade, the service can recover it from an unbroken chain of pauses and resumes on the same revision and the accepted review result.

A deferred merge check or review retry keeps the ID of any completed review awaiting publication. If the PR is still open on the original target, the scheduler resumes delivery of that review with the usual publication checks. It keeps an accepted retry and its clarification until those checks select a recipient or complete the review. An explicit retry takes precedence over an earlier merge check even before the original draft is found. If the PR merges on the original target during that retry, the service verifies the merge with the current findings and the owner's clarification. The retry stays linked to the original review across archiving, CI waits and restarts before the next draft is sent.

Every PR read during merge verification contributes evidence for the same merge, including reads before the original review is bound. The service saves the base from the merge response before reading CI. A failed CI read leaves that base available for the next comparison. A failed comparison also preserves the explicit verification or retry request and the owner’s clarification. A deferred verification can advance to a new base when Git confirms ancestry and the PR, branches, head and merge commit still match. A reply with an older base cannot start or complete verification while a newer observation remains unresolved. Changes observed in a historical publication survive later worker commits. The original snapshot stays archived, while prompts, Markdown reads and finding checks use the applicable publications. When a list omits a known finding, the service saves the omission before rechecking the account. The next reviewer waits for another read of the original review. A complete unchanged response from the original account restores the same required findings. After refreshing the sources, the worker checks the current draft and PR again before starting the reviewer.

The service saves a matching review from each successful search page, so an error on the next page cannot erase its state or Markdown. Before resuming a mergeability wait, the service pins the reviewed source versions in SQLite. Later reads update observations separately. A temporary error preserves the same versions for the next poll. When a publication changes, the next reviewer receives it alongside the other applicable sources. The service checks the whole set again before auto-merge or accepting an external merge. Retry carries each applicable published review into the next round by its GitHub ID. When an older database lacks the source version checked by the reviewer, the service keeps the findings and requires a fresh review. Completion uses the CI results from the final PR read. A recovered draft remains available during CI repair because GitHub cannot make deletion conditional on an unchanged review. A publication observed during that transition is read by ID for CI repair. When CI is still pending after an external merge, later polls retain the confirmed merge commit. Older tasks can recover the checked source version from complete matching tool results of their accepted review run. A completed recovery receipt also protects a draft created by an older database format. The review journal can attest a historical source only when its matching pages cover the complete Markdown and preserve its text. A confirmed merge commit stays pinned when the provider later reports an open PR. The original outbox receipt and an uncertain write record protect a recovered review even if the recovery event was interrupted. The retry handoff saves the owner’s clarification with the published findings. With a matching merge commit, verified advancement of the target branch queues an independent check of the new base. Once the original review ID is observed, later search pages can follow it even if publication removes the marker. In older journals, a failed read after a write receipt may have recorded the review header or an earlier page. A current review must be read successfully before replacing that evidence. The owner’s answer and the question it addresses travel together when review restarts. A legacy receipt may have a completion event after a repeated start that found the existing review. Retry protection follows the confirmed review identity and unresolved attempt history. When two PR reads agree on the merged revision, the later read can supply the merge commit if it was initially missing. Search can bind an earlier unmarked terminal review after its ID is identified on a later page. The service saves a confirmed external merge before reading the publication, so a comment-read error cannot reopen the merge path. Legacy source reads can attest parallel ranges when all replies establish their exact offsets. During an unresolved create attempt, the service saves candidate review headers from each successful page, even before a marker identifies the original ID. It uses only candidates for the matching ID, PR, account and head. A failed source read cannot erase an independently confirmed Markdown range. A confirmed external merge and its commit survive later failures, including at the last check before an auto-merge write. The coordinator sees the current reviewer question even when the draft is empty. The service applies all saved candidates for a matching review ID in one transaction. If an older database stopped partway through this step, recovery applies the remaining evidence before using a direct response. An external merge observation blocks further merge requests while the new base is being checked. For a reviewer waiting for a clarification, the saved request and its current run identify the question even when the draft is empty. An empty review summary is a real observation. The scheduler waits for the direct read to agree before passing published findings to a worker. For an external merge, the observed merge commit and the confirmed advancement of the target branch survive a pause, even if a later read fails. A progress-only chat leaves the reviewer’s unanswered request tied to the run that asked it. A failed progress chat preserves the pending question. A chat that asks a new question records its text and originating run together, so the coordinator and the next reviewer use the same question when the owner answers. Recovery retains an earlier known merge SHA when a later response omits it and waits for reconciliation when it observes a new target base.

A recorded merge of the same PR, target and head blocks new review writes even if a later read reports an open PR. The service can still reconcile a publication that was already sent by reading the original review. Before editing a draft, it checks the review again after the last PR read. It commits the write receipt and the corresponding summary or comment evidence in one SQLite transaction. If a reader has already seen a newer version, the receipt confirms only the earlier write and leaves the newer version in place. If the summary read overlaps the write receipt, a different version returned by the same review is recorded before the task is reconciled. The earlier submitted text cannot then authorize a new edit or publication.

The service records an observed merge as soon as a PR read returns it, including during draft recovery and at admission and completion of CI repair. A later response with an open PR or an older base cannot authorize another write or verification on that base. For a recovered draft, the service pins the version delivered to the reviewer and updates it with tool reads and confirmed writes from that run. It preserves those fingerprints with a deferred report and checks them against the current draft before accepting the report and before publication. Resuming a paused task can deliver the saved report for the same draft and revision without calling the reviewer again, even if the reviewer had already retried the interrupted read. A validated review result from Codex or Claude and its checked draft are saved together before adapter cleanup can be interrupted. A resource pause keeps the identity of the stopped report through a later task or session pause. Delivery after resuming uses the same draft checks. A comment creation receipt records the initial comment version in the same transaction as the Outbox result. A late read of that version cannot displace an owner edit already observed. When the creation response is lost, the journal retains the submitted version alongside any owner edit found by the marker. Reads during reconciliation and from the coordinator update the same observations. Only the content delivered to the reviewer can extend the version checked by that run.

The history of a recovered GitHub review follows the same review ID, account, marker and PR head when the target base advances. A header or comment page already fetched for that review remains evidence if a pause invalidates the caller while the request is in flight. Publishing or editing still requires the current revision and run. The coordinator only sees the status of an unpublished draft.

Pausing a task changes which runs may act, while the unanswered question stays tied to the revision and the run that asked it. If GitHub reports a second base advance for the same merge commit, the last confirmed base stays on hold until the new observation is reconciled.

If main advances while a conflict repair waits in the queue, the service checks the target history and [updates the assignment](../../src/core/pr-routing.ts) before the first model call. This requires the original PR head and branches and enabled auto-merge. If the conflict clears, the same worker addresses the findings using the accepted plan. An unknown merge status keeps the assignment queued for another check. The service verifies the original publication before the fix. A session pause or service restart preserves the queued instructions. Resuming an explicitly paused task uses the current instructions. Once merge preparation has started, the worker copy stays pinned to its original base.

When a conflict repair times out, the same worker resumes in its existing checkout after 30 seconds, or after five minutes on subsequent timeouts. If the target branch advanced, the service verifies ancestry before continuing and reviews the result against the current base.

## 5. Which runs can work in parallel

**One task has at most one active agent run.** While a worker implements “Fix search,” a second run for that task waits. Another task — such as updating documentation — can run alongside it.

```mermaid
flowchart TB
    S["Scheduler"] --> A
    S --> B
    subgraph T["Search: steps in order"]
        A["Implementation"] --> R["Review"] --> F["Fixes"]
    end
    B["Documentation:<br/>runs alongside search"]
```

This prevents two runs from editing one working copy at once and starts review after the previous step finishes. **A task and a run are different:** a task might go through five runs over its lifetime, with only one active at a time.

`Store.claim()` enforces this by skipping tasks that already have a running job. Selecting a queued job and marking it as running are saved together. The database also rejects a second running job for the same task ID; that is what the `one_running_per_task` index does.

Two other limits apply. Reviews within one session run in order; its coordinator and reviewer cannot overlap either. They share a model profile but have separate conversation histories. A host-wide setting limits simultaneous task runs (`worker.maxAgents`, including reviews); separately, one coordinator turn may run at a time.

If CI restarts while its repair is queued, the scheduler can return the task to waiting for checks before the worker starts. On restart, [daddy](../../src/core/daddy.ts) skips a recovery turn for this cancellation if the saved task is waiting for CI or held at the review limit. An actual model interruption or another failure in the session still triggers recovery. See the [restart tests](../../tests/review-ci.test.ts).

**Shrinking the pool waits for tasks to finish.** Changing its size from three to one preserves slots for assigned tasks. Those slots stay occupied through review, fixes and checks, even while paused. New tasks wait for room in the smaller pool. A dependency “A before B” also holds B, but does not transfer changes from A's branch into it.

Code: [job selection and duplicate prevention](../../src/core/store.ts), [worker pool](../../src/core/worker-pool.ts), [shared reviewer](../../src/runtime/worker.ts).

Workers keep their numbers while tasks occupy them. A request for a specific worker waits for that worker. A requested model and reasoning level use the first free worker with the same profile, or set that profile on the first free worker. A forced profile change cancels the active author attempt, advances the task generation and queues the same step in the existing working copy. The scheduler waits for that attempt to stop before starting its replacement.

## 6. How cancellation blocks old results

Pausing a session records which tasks and queued turns it stopped. Resume restores their previous states and queue order, including after a service restart. Tasks paused individually keep their pause. A worker resumes in its existing working copy, and an unfinished review still needs a completed reviewer result.

Cancellation can arrive while an agent is already sending its answer. Sending “stop” is therefore insufficient: the service must also check whether that old run may still change the task.

```mermaid
sequenceDiagram
    participant U as User
    participant S as Service
    participant A as Agent
    Note over S: Current generation: 7
    S->>A: Start work
    U->>S: Pause
    S->>S: Cancel the run<br/>Change generation to 8
    A-->>S: Late “done” response
    S->>S: Run saved 7,<br/>current value is 8: stale result
```

**An old result cannot advance the task.** The generation is a cancellation counter saved with each run. After a pause, the numbers differ. `Engine.completeJob()` ignores that result, and `Broker.call()` prevents that run from changing comments. Files and history are preserved.

If the target branch advances before or during a GitHub review, daddy can keep its draft on the same PR commit and immediately schedule a fresh review, including when auto-merge is off. The old result cannot release feedback. For a draft with findings it verifies the author, the recorded summary and each comment against confirmed review operations. The reviewer must check the complete change, update or withdraw the remaining findings and write a new summary before publication. Unrecognized edits stay in the draft for inspection.

After a pause due to resource pressure, the same recovery applies to an interrupted review once the task resumes. The task keeps its pinned base while resources are unavailable. For a task already pinned to a newer base, the service checks the recorded pause, resume and base changes. Before queuing a fresh review, it verifies that the same target branch advanced and that the draft still matches the latest confirmed summary and comments, including recorded deletions.

A worker can continue fixing published findings on its pinned PR commit when GitHub confirms a fast-forward of the same target branch. Before pushing, daddy checks the source and target again. The new commit gets an independent review. A coordinator question about an already blocked task stays in the session history and other tasks can still wake the coordinator.

GitHub draft comments are edited and removed by their node IDs in the pending review. After a lost response, the service compares the requested text with the current comment. A legacy REST edit refused with HTTP 404 can be retired when the comment still matches its confirmed receipt. A technical wait does not trigger an owner mention in Telegram.

After a service restart, daddy checks an interrupted GitHub review against the native draft and its confirmed writes before scheduling another review. For an interrupted author fix it checks the published review, PR head, target and outstanding operations before returning the existing working copy to its worker.

When a conflict repair starts in a dirty, unscoped GitHub worker checkout, the service preserves the entire checkout alongside a clean copy at the expected commit. The same worker can read its staged and untracked files while resolving the merge. The preserved files remain available after a retry.

Code-version checks solve a related problem: reviewing H1 does not verify a fix in H2. The service compares the full code and comparison-base identity (`head`, `base`, `start`, `revisionId`). Changed code invalidates the old review, plan approval and human CI waiver. A leftover stale draft requires inspection.

Failures follow the same rules:

- **One server per data directory:** the server and backups acquire the same OS file lock. The kernel releases ownership on exit, so an empty PID file left by a full disk cannot impersonate a running server. [Lock implementation](../../src/ops/data-lock.ts) and [crash tests](../../tests/data-lock.test.ts).
- **Service restart:** the database keeps tasks, queues and history. Interrupted work is recorded as interrupted; the coordinator can inspect it and continue allowed steps.
- **Low memory or disk:** ordinary runs wait and active work is preserved. The monitor queues a separate bounded maintenance turn; measured recovery resumes only monitor-paused tasks. See [resource recovery](../operations/en.md#recovery-instead-of-a-silent-queue).
- **A write already reached the repository:** pausing does not remove the comment or undo the push. The service checks the external result before continuing.
- **Backup moved to another host:** application data and working files move, while unfinished tasks restore paused. Conversations inside the CLIs start afresh; see [backups](../backups/en.md).

Deleting a managed session first cancels and waits for its runs. The repository module archives and verifies its results, then removes its owned copies. A failed export keeps the copies. See [sources, copies and deletion](../workspaces/en.md) and [the Arcadia lifecycle](../arcadia/en.md).

Code: [cancellation, revision changes and recovery](../../src/core/engine.ts), [coordinator recovery](../../src/core/daddy.ts), [resource checks](../../src/core/resources.ts). [buildApp()](../../src/server/app.ts) assembles all components.

Agent execution defaults to the service user on the host (`agentExecution: "host"`), including its DNS and local sockets. Explicit sandbox mode is separate from the workflow role. Telegram persists deliveries before sending, keeps each public agent reply as a separate message and retries failures independently of model execution. The bot updates the status card in place and pins it when permitted. Topic names follow session rename events.

Requested Telegram menus are sent separately from ordered agent replies. For example, a /queue card can appear while an earlier agent reply in the same topic awaits the Bot API. The first status card in a new topic still precedes requested menus. Each sender has one in-flight request and both honor the same retry deadline. After a shared flood wait, both lanes resume deliveries in the order saved for that chat or topic, including after clock changes or a database upgrade. New deliveries on the same route join the recorded order until the pending retries and their followers have cleared. Editing a delivered message after the queue clears keeps its Telegram ID and leaves navigation available. The service persists the delivery mode and request identity before acknowledging the incoming update. On a retry it rechecks the bound topic and reuses confirmed message IDs. See [delivery](../../src/integrations/telegram-delivery.ts) and the [ordering and restart tests](../../tests/telegram-menu-delivery.test.ts).

During migration, a question with its own queue row keeps that position. When a reply already has a confirmed message ID, a later question may need its own notice. The event that opened the question determines whether an owner response has already resolved it and which reply a reminder should reference. Reprocessing an older final reply does not close a newer question. When a legacy turn row was overwritten, the migration uses the recorded notification order and conversation events to place the replacement among separate replies. A partially delivered reply keeps its confirmed part and resumes its tail in the same flood recovery as other waiting messages. A command may change a setting, then enqueue its confirmation after an intervening agent reply. The previous command response and the saved journal constrain when the change could have happened. [Legacy queue tests](../../tests/fixtures/telegram-legacy-order.mjs) check the order of the actual sends after restart.
