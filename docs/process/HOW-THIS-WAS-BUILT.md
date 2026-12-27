# How this was built

This repository is developed by a coding agent that runs once a day on a schedule. The owner, Utku Taskin, sets the rules and the plan, and each session does one day of it. This page describes that routine, so you can judge the code with it in mind.

## The files that steer it

Each session starts in a fresh container with no memory of the one before. Everything it knows about the project is in the repository:

| File                                       | What it does                                                                                                                                                                    |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`CLAUDE.md`](../../CLAUDE.md)             | The entry point: what to read, in which order, and what a session may push.                                                                                                     |
| [`docs/CONVENTIONS.md`](../CONVENTIONS.md) | The owner's rules for text, commits and code. It wins when it disagrees with another file.                                                                                      |
| [`docs/BACKLOG.md`](../BACKLOG.md)         | The plan. Section A says how to work, section B has one block per day with a goal, a scope and a "Done when" list.                                                              |
| [`STATE.md`](../../STATE.md)               | The handoff: one entry per day with what changed, what proves it, what is blocked and what the next session has to know. Older entries move to the [archive](STATE-ARCHIVE.md). |

They stay at these paths because the scheduled routine reads them by path.

## One day

1. Read the four files and the results of the CI and nightly runs since the last session. A red run or a blocker comes before the day's own work.
2. Run `pnpm run verify` (format, lint, types, tests against a real Postgres) before changing anything, so a failure found later can be placed.
3. Do that day's block and nothing from the next one.
4. Prove each "Done when" item with a test or a command. An item without proof does not count.
5. Write the `STATE.md` entry, and an entry in [`docs/DECISIONS.md`](../DECISIONS.md) when a design choice was made. What was left out goes to [`docs/DEFERRED.md`](../DEFERRED.md).
6. Run `verify` again, push to `main` in small commits and read the CI result.

A day that cannot be finished is pushed to a `wip/` branch, marked `BLOCKED`, and continued by the next session.

## Where the plan comes from

The backlog was written in blocks. Days 1 to 30 built v0.1. After that release, and again after v0.2.0, the code was reviewed as a whole, and the findings became the next block: [the review of v0.1.0](REVIEW.md) led to days 31 to 60 and [the review of v0.2.0](REVIEW-0.2.md) to days 61 to 90.

The reviews are worth reading for what the routine got wrong. The second one found decisions that could be dropped, deadlocks fixed one pair at a time, tests that proved less than their names claimed, red CI noticed a day late, and many days on which the code was written before its tests. Reading the CI runs first and writing the failing test before the fix are answers to such findings.

## What this means for you

- Every commit is authored as the owner, by the rule in section 4 of [`docs/CONVENTIONS.md`](../CONVENTIONS.md). The history therefore does not show which commits came from an agent session.
- The tests, the [chaos report](../CHAOS_REPORT.md) and the [benchmarks](../BENCHMARKS.md) can be run again by anyone. Trust those over any claim in prose, including this page.
