# Agent instructions

`docs/BACKLOG.md` is the only source of work. Each session covers one day of it, in order.

## Read this at the start of every session, in order

1. `docs/CONVENTIONS.md` — the owner's writing and commit preferences. Mandatory, never skipped, read before writing any text at all.
2. `STATE.md` — the top entry. If `BLOCKER` is filled in, clearing it is the first task of the day.
3. The workflow runs on GitHub — the push runs of the last pushed commit and every scheduled nightly run since the last session. A red run is a blocker even when `STATE.md` does not name it, and it comes before any code (`docs/BACKLOG.md` A1 step 4).
4. `docs/BACKLOG.md` — section A (operating instructions) and only today's day block.

Then follow the A1 steps in `docs/BACKLOG.md` in order. Close the session with A2.

## Push authorization

An earlier version of this section was written by an agent session (commit `3c1060a`) and flagged on day 7 as unconfirmed. On 2026-11-30 the owner, Utku Taskin, reviewed it and confirmed in conversation that work on this repository goes straight to `main`. That matches `docs/BACKLOG.md` A2 step 5. Push to `main` only after `pnpm run verify` is green, never with `--force`. `main` is protected against force pushes and deletion. Changes to this file, `docs/CONVENTIONS.md`, `docs/BACKLOG.md` section A, `.claude/` and `.github/` are owned by the owner (`.github/CODEOWNERS`): a session does not edit them unless the day's scope says so.

## Today's day number

The `Completed day` value of the most recent `DONE` entry in `STATE.md`, plus one. If the most recent entry is `BLOCKED`, the day number does not advance and the same day continues.

## Short reminder

The details are in `docs/CONVENTIONS.md`, which wins on any conflict.

- Everything written into this repository is English.
- Text written into the repository or into GitHub is lowercase. Only proper nouns, code identifiers and established acronyms are capitalized.
- No comments inside function bodies. TSDoc on exported symbols is required and is not a comment in this sense.
- No AI attribution in commit messages or PR descriptions, and every commit is authored as the owner: `git config user.name`/`user.email` (local, not global) are set to the owner's identity before the first commit of the session. See `docs/CONVENTIONS.md`, section 4.
- No `git push --force` and no history rewrites.
- No feature without a test. At least 5 meaningful new tests per day.
- Do not do tomorrow's work today.
- Logs of long runs go under `.logs/` in the repository, not under `/tmp`.
