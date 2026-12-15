# daddyloop development

This project is a standalone Git repository. It is unrelated to the machine's Arcadia working copies.

- Read `docs/architecture/en.md` or `docs/architecture/ru.md` before changing workflow behavior. Later product decisions in that document supersede early design sketches.
- Keep native comment Markdown intact. The reviewer writes comments through scoped tools; the author receives the published snapshot, not draft chat.
- Bind review results, policy decisions and CI to the exact revision and run generation. Never replace incomplete work with a successful state during recovery.
- Preserve existing local author changes and normal non-force push semantics. Keep side-effect intent and confirmed result separate.
- For daddyloop itself, preserve the current installation's data, outstanding work, normal restart and explicitly requested upgrade or backup paths. A prerelease tag or intermediate PR build alone creates no migration or downgrade requirement. Demonstrate a reachable failure on a supported path before expanding a fix. Other repositories follow their own compatibility policies.
- Credentials and `.daddyloop/` state must never enter commits. Search `~/.tokens/` filenames before concluding that machine credentials are unavailable; never print token contents.
- Default local development: `npm run check`. Meaningful workflow, transport, provider and persistence regressions belong in `tests/`. Browser tests: `npm run test:e2e` after a production build.
- `scripts/smoke-codex.ts` is opt-in and makes two live model calls. Ordinary tests are offline and must not write to real PRs.
- The installed Codex app-server schema validated for this version is `0.154.0`. Validate protocol changes against the installed CLI and official documentation.
- Follow the user's host resource rules. Never delete another project's worktrees, caches, runtime files or services to make this project fit.

- Every product document must have `docs/<topic>/en.md` and `docs/<topic>/ru.md`; update both in the same change. Keep the root English/Russian READMEs and topic indexes aligned. Do not add flat, single-language guides.
- Module additions implement `src/modules/contracts.ts` and register through the module catalogs. The scheduler must not select an engine by model name or call a provider-specific submission protocol.
- Use worker terminology and lowercase daddy. Keep destructive actions explicit even when other copy is informal.

- Write docs in plain language: overview first, then focused diagrams of important flows with short explanations below. Explain what travels along each arrow and why a rule is needed, using a concrete example before naming methods, locks or indexes. Architecture docs must retain interfaces, state transitions and enforced invariants, with links to their checks in code. Avoid repeated names, dense prose tables and exhaustive field lists.

- For each new pull request in this repository, reuse the GitHub issue for the work. If none exists, open an issue describing the requested outcome first. Include `Closes #N` in the PR description so GitHub links the change and closes the issue on merge into the default branch.
