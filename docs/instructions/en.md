[English](en.md) · [Русский](ru.md) · [All guides](../index/en.md)

# Instructions, skills and presets

Keep reusable instruction sets in this installation’s preset library. Each daddy session chooses its own presets and components, plus separate text and skills for daddy and all its workers. Session choices never change another session, model defaults or your personal Codex/Claude configuration.

In **New session**, open **Style and skills for this session** before starting. In an existing session, open **Session settings**. Choose **daddy** or **All workers**, write your instructions and attach any skills you need. Each role can combine several skills with additional text. The additional text follows the skills and can refine their style, for example “use caveman lite”.

## Reusable presets

Open **Presets** in the sidebar and click **Create preset**. Give the set a name, optionally describe it, and fill its daddy and worker sections. Each role can have a prompt and several skills. **Save preset** makes it available to this installation’s sessions. To reuse a set already configured in the website, open **Import or export instructions**, download its JSON, create a preset and load that file into the preset contents.

![Preset library](../media/en/daddy-preset-library.png)

When creating a session or editing its settings, open **Style and skills for this session**. Click **Add presets** and enable the sets you need. The list is fetched automatically when you open it. **Create preset** opens an editor here; **Save and use in this session** saves the reusable set and attaches its copy without losing your task draft. During preset editing, session creation is disabled. **Back to session instructions** returns without attaching a set. When there are no presets, you can create one or write instructions directly below. Expand **Choose components** to include or exclude each role’s prompt and each skill separately. Presets are applied in the displayed selection order; your own prompt follows them. Identical skills are included once per role.

![Several presets and selected components](../media/en/daddy-preset-selection.png)

Turning a preset off keeps its component choices for later. The trash button removes its copy from this session. Changing or deleting a library entry does not change saved session copies. To take a new version, remove the old session copy, select the preset again and check its component choices.

The library holds up to 50 presets and 4 MiB. A session can keep up to 16 preset copies, including disabled ones, with a total saved instruction-set size of 768 KiB. Combined active instructions still obey the per-role limits below. If a combination is too large, reduce it before saving; text is never silently truncated.

## Operation order pilot

Add this text to the worker section of a preset for the selected pilot sessions. Enable the preset before queuing a correction. Use the usual instructions in control sessions.

> If a correction concerns an operation order specified in the task, select one sequence from its contract. Run it continuously and repeat it with a save and resume at the boundary specified by the task. In both runs, compare the order at the final consumer with the expected order. Start the final report with the criterion or finding ID, command, expected order, resume point, and both observed sequences. Report any check you could not complete. The service will associate the report with the saved commit.

The offline check uses the SQLite queue and its normal job claim path. After A, B is interrupted before execution and queued again behind C with a reference to its first attempt. With a seeded fault that loses this reference on recovery, the continuous run produces A, B, C and reopening the database produces A, C, B. The corrected version produces A, B, C on both runs.

```bash
npm test -- tests/restart-order-pilot.test.ts tests/review-context.test.ts
```

Before comparing the workflows, pair tasks of comparable size and original scope. Use isolated sessions with the same CI conditions. The independent reviewer checks the submitted commit against the entire original contract and runs a separate scenario withheld from the worker. The observer records the comparison group and counts completed independent review rounds from the logs of finished tasks until the full contract is verified. [Review round counting (#183)](https://github.com/heesooyaam/daddyloop/issues/183).

Keep using the preset if completed tasks take fewer rounds and both groups detect seeded violations. If the result is inconclusive, retain the reproduction and conclusion in the report.

To compare token usage alongside the round count, bind `:run_id` to the review run ID from the log and query a consistent copy of the service's SQLite database. The query returns the observed counters for each Codex turn under that run.

```sql
SELECT j.id, j.status, u.turn_id, u.input_tokens, u.cached_input_tokens,
       u.output_tokens, u.total_tokens, coalesce(u.coverage, 'unknown') AS coverage
FROM jobs AS j
LEFT JOIN run_turn_usage AS u ON u.run_id = j.id
WHERE j.id = :run_id
ORDER BY u.thread_id, u.turn_id;
```

`complete` means Codex confirmed that the turn finished and the counters cover the turn from its starting value. `partial` means the row includes the last attributable usage before interruption or covers only part of the turn. When Codex resumes a thread without reporting the starting counters, the report includes only usage established by comparing snapshots from the turn itself. `unknown` with NULL counters means no usage could be attributed to that turn. A historical run with no recorded turns returns one row with a NULL turn ID. Zero represents a measured count. Cached input is included in input tokens. The total comes from Codex. Use the review log to count completed rounds, since a run can have more than one turn after context compaction.

## Published finding reproduction pilot

Pair isolated sessions with the same reviewed commit, published findings, original scope and CI conditions. Use the usual worker instructions in control sessions. Add the text below to the worker section of a preset in each pilot session.

1. Once the review is published, pause the task while its first fix is still queued. Publication can immediately queue the fix. For a planned sample, you can hold that queue entry with an unfinished task prerequisite set before review. Use the same hold in both sessions. If the worker already started, leave that pair out of the first-fix comparison.
2. While the task is paused, select a published finding ID from the review. In the pilot session settings, enable the preset and add `Finding selected for the before/after comparison: <ID>` to the worker instructions. Keep the entire published review in scope in both sessions.
3. Resume the task to queue a fresh fix with the saved instructions and release the prerequisite if used. A change to session instructions alone leaves the previous queue entry with its original instructions.

> For a selected published behavioral finding, match the selected ID to the published feedback and take the reviewed commit from that feedback. In isolated copies or fixtures, run the same focused test with the same command, inputs and expected result against that commit and the proposed fix. If the test is new, copy its code and fixtures onto the original source without the production fix. Exercise the affected entry point and include a neighboring control. The original code must fail on the behavior named in the finding and the fix must pass. If both pass, refine the test and run both again before handoff. A setup or build failure does not establish reproduction. If no suitable comparison is available, state why and follow the usual fix workflow. Start your ordinary report with the finding ID, test case, command, input and observed results. Keep the original requirements and checks.

Use the same ordinary correction report format in both groups. The observer keeps the group assignment and the paired results keyed by finding ID, reviewed SHA and saved fix SHA outside the review context. If a CI repair or conflict resolution changes the code under test, keep the earlier evidence and rerun the comparison for the commit going to review.

In the session instructions for daddy, give reviewers in both groups the same instruction to independently check the full original scope on the submitted fix SHA, even if prior coverage can be reused. Keep pilot labels and instructions out of review materials. Use separate review sessions with the same settings. Keep the standard CI and published findings. Check withheld scenarios separately, with the evaluator blind to group assignment, and compare missed defects.

The offline example tests the SQLite queue through normal job claims. After A, B is interrupted and requeued behind C. The same FIFO assertion fails with A, C, B when reopening the database loses B's original position and passes with A, B, C when the position is preserved. Without reopening, both versions pass.

```bash
npm test -- tests/reproduction-pilot.test.ts tests/restart-order-pilot.test.ts tests/review-context.test.ts
```

For each pair, the observer records whether the next full review returns the original behavior, even under a different finding key. Compare the rate across the paired cases and record cases that followed the usual workflow because no suitable test was available. Count actual rounds on completed tasks of comparable size from the session journal using [the review round report](../contributing/en.md#measure-review-rounds). Continue only if the original finding returns less often and the withheld checks show no loss of coverage. If the evidence does not support the hypothesis, retain the reproduction and conclusion in the report.

## Attach a skill

![Session instructions and skill selection](../media/en/daddy-instructions.png)

| Source                       | How to use it                                                                                                                    |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| GitHub                       | Paste `JuliusBrussee/caveman`, or a URL to a specific skill folder or Markdown file. Branches and tags are resolved to a commit. |
| Folder or file on the server | Enter `~/.agents/skills/caveman` or a path to `SKILL.md`. A folder must contain `SKILL.md`.                                      |
| File from this device        | Choose a `.md` or `.txt` file on your laptop or phone.                                                                           |
| Paste skill text             | Give the skill a name and paste its instructions.                                                                                |
| Saved instruction set        | Load a JSON file exported with **Download this instruction set**. It includes both roles and the attached text.                  |

The importer attaches the **instruction text**, including its name, source and checksum. It does not install native plugins, hooks or executables, or automatically include supporting files referenced by a skill. Select any additional Markdown instructions explicitly. A skill needing those files or additional tools needs separate setup; a text-only style skill such as [caveman](https://github.com/JuliusBrussee/caveman/tree/main/skills/caveman) can be attached directly. The importer never runs the repository’s installer.

Up to 12 skills per role, 64 KiB per skill and 128 KiB of instructions per role. Public GitHub imports need no account; private repositories use the server’s GitHub credential configured by `daddy auth github`. Explicit URLs help when a repository contains several skills.

## CLI

Configure the first turn when creating the session:

```bash
daddy new --workspace Work \
  --daddy-instructions "Explain decisions briefly in Russian." \
  --daddy-skill JuliusBrussee/caveman \
  --worker-instructions "Verify the change with focused tests." \
  --worker-skill ./skills/testing/SKILL.md \
  "Fix the duplicate requests"
```

Change or inspect one existing session:

```bash
daddy instructions SESSION_ID
daddy instructions SESSION_ID --worker-skill server:~/.agents/skills/testing
daddy instructions SESSION_ID --daddy-instructions "Use caveman lite."
daddy instructions SESSION_ID --clear-instructions worker
daddy instructions SESSION_ID --export task-instructions.json
daddy new --workspace Work --instructions-file task-instructions.json "Next task"
```

Skill flags are repeatable. Ordinary file paths refer to the machine running the CLI; `server:` explicitly reads a file on the service host. Exports create a new file and do not overwrite an existing one. JSON sets have the form `{"daddy":{"prompt":"…","skills":[]},"worker":{"prompt":"…","skills":[]}}`.

## Telegram and interactive CLI

Inside the task’s conversation or Telegram topic:

```text
/instructions
/instructions daddy Explain decisions briefly.
/instructions worker Keep technical details in reports.
/skill daddy JuliusBrussee/caveman
/skill worker https://github.com/owner/repo/tree/main/skills/testing
/instructions daddy --clear
```

Create an empty session with `/new`, configure it, then send the task if the first turn needs these instructions. `/instructions` lists both roles; `--clear` removes that role’s additional text and skills. The website and full CLI also support file imports and exporting sets.

## Changes, engines and backups

Newly queued turns take a snapshot of the selected role. Running and already queued turns keep their snapshot. Changing worker instructions covers subsequent turns of all workers in this session; daddy uses his own instructions both when coordinating and reviewing. Model choices are separate.

The common runtime composes the same instructions for Codex, Claude and modules using `taskSession`. Styles can replace the default voice; they cannot grant file access, change publication policy or bypass workflow checks.

Backups include the actual selected texts and checksums in session/job records. Restoring does not fetch GitHub or read the old skill folder. Source paths remain attribution. Agent contexts are reset as described in [backups](../backups/en.md), but the saved instructions are supplied again when work resumes. Reimport explicitly to take an upstream skill update.

## Choose a folder in the browser

In **Attach a skill**, select **Folder from this device**. Choose the folder, then review the Markdown/text file list and press **Attach selected files**. `SKILL.md` files are preselected when present; other Markdown files can be selected explicitly. Only checked files are read and uploaded, with their relative paths preserved as source information. Cancelling or a failed file leaves the role unchanged.

![Select instruction files from a folder](../media/en/daddy-skill-folder.png)

This is a browser folder picker, supported in current browsers through [webkitdirectory](https://developer.mozilla.org/en-US/docs/Web/API/HTMLInputElement/webkitdirectory). If the browser or device’s file chooser cannot select folders, switch to **Choose individual files instead**. The folder is not mounted into agent workspaces: selected instruction texts are saved, while installers, native plugins and binary assets are not imported.

## Preset commands

```bash
daddy presets
daddy presets save "Brief reports" --from-session SESSION_ID
daddy presets save "Careful checks" --instructions-file task-instructions.json
daddy presets show "Brief reports"
daddy new --workspace Work --preset "Brief reports" --preset "Careful checks" "Investigate the failure"
daddy instructions SESSION_ID --preset "Brief reports"
daddy instructions SESSION_ID --preset-off "Brief reports"
daddy presets delete "Brief reports"
```

`save` updates an existing name or creates a new entry. Conflicting edits are rejected by revision. A preset created from a session contains its active combined instructions. In Telegram and the interactive CLI, `/presets` lists the library and `/preset <name>` enables a preset for the current session. Use the website for individual component switches. Clearing a role through `/instructions worker --clear` or the CLI also disables that role’s selected preset components.

Portable backups include both the complete preset library and each session’s selected versions, component switches and texts. Exporting a session’s JSON set also includes its preset snapshots, so that set can be used on another installation without recreating the library first.
