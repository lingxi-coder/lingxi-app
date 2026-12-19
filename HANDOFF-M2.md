# Teams M2 handoff (2026-11-11)

Plan: ~/lingxi/.omx/plans/2026-11-05-teams-bots-development-plan.md §4 (M2 Q01–Q09), §5 (M3). Nothing pushed or deployed.

## Done (local commits)
- Product worktree (this one), branch `claude/teams-m2-20261111`:
  - b2b92e6c2 backend Q02: pauseTask / continueTask / answerWait / cancelTask (docs/teams-execution/IMPLEMENTATION.md "M2 / Q02").
  - 43116521c shared Web+Desktop UI: reply to a waiting Bot, cancel a task.
- SDK worktree `../teams-m1-acceptance-20261107-sdk`, branch `claude/teams-m2-runtime-20261111`:
  - Q01 continuation (inspect_task, continue, dispatch receipts). Contract: docs/teams/shared-chat-runtime-m2.md.

## Next, in order
1. SDK ask tool `TeamAskRequester` (Q03): tool signals the worker, worker waits until the tool-call row is on disk, returns outcome `waiting` with no result row and no rt.shutdown (same state as a kill). checkpoint.rs: report `wait {waitId, logicalStepId, question, requestDigest}` (waitId = "wait_" + 40 hex of sha256("team-wait:<logicalStepId>")); pending ask is continuable only with an answer. `TeamContinuation.answer {wait_id, text}`; on continue replay the ask call through `replay_unfinished_read_only_tool_calls` and have the tool return the answer for that tool_use_id. Add `wait_id` to `ChatSourceMessage` (deny_unknown_fields today) and skip question/answer messages of finished tasks in later batches. Register the tool only when the bootstrap enables it.
2. Desktop host (apps/electron/src/main/teams/connector.ts, process.ts, privateStore.ts): bootstrap types `inspect_task`/`continue`, result status `task_checkpoint`/`waiting`, field `attemptDispatchedRequests`, errors CHECKPOINT_MISMATCH / NOT_CONTINUABLE / ROUTE_UNSUPPORTED; recovery via continueTask(reason 'recovery') instead of a synthesized failure; pauseTask on `waiting`; continueTask(reason 'answer') for queued tasks with `resume`; stop the run on TASK_CANCELLED; publish `durableWait: true` only after the SDK pin accepts `waitId`.
3. Push the SDK branch and bump the pin in the product Cargo.toml (needs user approval to push).
4. Android/iOS: states `waiting`/`cancelled`, answer and cancel UI (strict decoders; required before any deploy).
5. Q04–Q09, then M3.

## Notes
- Sonnet weekly limit hit until Nov 16 6pm PT; the two unfinished Sonnet packages were completed by hand.
- SDK builds: scratch target only, `CARGO_TARGET_DIR=<session scratchpad>/h-target CARGO_INCREMENTAL=0 CARGO_PROFILE_DEV_DEBUG=0 CARGO_PROFILE_TEST_DEBUG=0 RUST_MIN_STACK=16777216`; ~4.6 GiB free, stop below 3.5.
- `preflight_compacts_only_consumed_history…` (team_invocation_process) fails on SDK main 51e466be already: resumed sessions anchor context size on the last response's usage and the fixture reports 4 tokens.
- Kotlin validator change in b2b92e6c2 was not compiled.
- Before landing SDK changes on main, merge-tree against `codex/claude-alignment-integration`.

## State at 2026-11-11 (usage limit reached)

Committed, not pushed:
- Product branch `claude/teams-m2-20261111`: `b2b92e6c2` (Q02 backend), `43116521c` (Web/Desktop reply + cancel UI).
- SDK worktree `../teams-m1-acceptance-20261107-sdk`, branch `claude/teams-m2-runtime-20261111`: `c83f4b98` (Q01 continuation), `1cebd27a` (Q03 ask tool). Contract: `docs/teams/shared-chat-runtime-m2.md` in that worktree.

Next piece (not started): Desktop host in `apps/electron/src/main/teams/`.
- `process.ts`: bootstrap types `inspect_task` and `continue`; fields `continuation {epoch, expected_checkpoint_digest, answer? {wait_id, message_id, text}}` and `askRequester`; result statuses `task_checkpoint` and `waiting` (strict `exact()` lists must learn them); `attemptDispatchedRequests` on run results.
- `connector.ts`: on `waiting` call `pauseTask`; for a queued task with `resume` call `continueTask(reason:'answer')`, read the answer text by id via `hostReadChat`, then `continue`; recovery via `inspect_task` + `continueTask(reason:'recovery')` instead of the synthesized failure (if the checkpoint has a `wait`, call `pauseTask`); abort the run on `TASK_CANCELLED` and close with `completeTask`; sum usage across attempts.
- Publish `durableWait: true` only after the product `Cargo.toml` pin moves to the SDK branch tip (the pinned runtime rejects `waitId` in source messages). Pushing the SDK branch needs the user's approval; merge-tree against `codex/claude-alignment-integration` before landing on main.

After that: Android/iOS `waiting`/`cancelled` + answer/cancel UI (required before any deploy), Q04-Q09, then M3.

Known: `team_invocation_process` test `preflight_compacts_only_consumed_history_and_counts_authorized_summary_dispatch` already fails on SDK `51e466be`. Scratch build dir has about 4.2 GiB disk left to work with; stop below 3.5 GiB.
