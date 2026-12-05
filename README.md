# agent-skills

Portable agent skills, written once and installed into every AI coding agent on the
machine.

## Following the Agent Skills open spec

These skills follow the [Agent Skills open standard](https://agentskills.io) — the
`SKILL.md` format that emerged from Claude Code, published as an open spec and now
stewarded by the Linux Foundation's Agentic AI Foundation. The same directory is read
unmodified by Claude Code, Codex CLI, Gemini CLI, Cursor, Copilot and 25+ other hosts.

What that means in practice, and what every skill here sticks to:

- **A skill is a directory containing `SKILL.md`.** The directory name matches the
  frontmatter `name`.
- **Only two frontmatter fields are required**: `name` (≤64 chars, lowercase-hyphen) and
  `description` (≤1024 chars, stating both what it does *and* when to trigger it).
  Optional standard fields: `license`, `compatibility`, `metadata`, `allowed-tools`.
- **Vendor-specific fields are allowed but never load-bearing.** Hosts ignore frontmatter
  they don't know (`when_to_use`, `argument-hint`, `context`, `user-invocable`), so they
  are safe to include — but no skill here *depends* on one being honoured.
- **Progressive disclosure.** `SKILL.md` stays under ~500 lines and defers detail to
  `references/`, loaded only at the step that needs it.
- **The body targets the shell, not a host's tool names.** Work happens through `git`,
  `gh`, `jq`, `rg` — not "use the Grep tool". Capabilities are probed at runtime and
  degrade explicitly when absent, so a skill states what it couldn't verify rather than
  assuming a capability exists.

## Inventory

| Skill | What it does | Invoke |
|---|---|---|
| [`pr-code-review`](pr-code-review/) | Adversarial, human-in-the-loop review of someone else's open PR. Learns the repo's documented rules, names the PR's central claim, then verifies it against real evidence — runs the repo's own checks on the PR head in a throwaway worktree, reads the CI run and artifacts, checks the issue's acceptance criteria. Scans the diff across 14 safety dimensions (blast radius, irreversibility, contracts, secrets, weak tests). Tracks findings with IDs and severities, **opens a local HTML report with the initial findings before the challenge loop**, and only on request posts a deduped, severity-ranked review comment and offers an approval decision. | `/pr-code-review [pr-number]` |
| [`pr-code-review-batch`](pr-code-review-batch/) | Same adversarial methodology as `pr-code-review`, but **unattended**: no challenge loop, no questions, no posting. Runs Steps 0–7 (scan + mandatory report write), writes `findings.md` + HTML report, exits. For lazyreview / CI / overnight sweeps. | `/pr-code-review-batch [pr-number-or-url]` |
| [`create-pr`](create-pr/) | Opens a PR for the current branch with a description a reviewer can use. Reads the whole diff rather than the commit messages and groups it by logical change, never one bullet per file. Learns the repo's conventions first — its real default branch, its PR template, its title validation, its changelog rules — and conforms to those over its own defaults. Writes the body to a file for `--body-file` so backticks and Mermaid survive. **Ready for review by default**, gated on a review pass having covered that head; a draft only when the caller passes `--draft` or asks for one (a repo's draft-by-default convention is ignored). Never pushes without a yes, never edits code. | `/create-pr [base-branch \| pr-number] [--draft]` |
| [`pr-address-feedback`](pr-address-feedback/) | The other side of a review: takes the new comments on your own PR and drives them to done. Validates each one against the actual code, shows the consolidated plan as a local HTML report and waits for sign-off, then fixes blocking items first, files a real ticket for everything deferred, runs the repo's own checks until green, pushes on confirmation, and replies to and resolves the human threads. Nothing is silently dropped — every finding is fixed, ticketed, declined in writing, or skipped with a reason. Idempotent, so a re-run sees only genuinely new comments. | `/pr-address-feedback` |
| [`pr-shepherd`](pr-shepherd/) | Unattended review round on **your** PR: triage → `git-rebase` → `pr-address-feedback` → push → `pr-checks-green` → reply/resolve → `request-pr-review`. Invoking it is the standing authorization for that run's lease-protected push, replies, PR edit and Slack ping; it stops only on a real blocker. No tickets: short fixes land now, the rest go to the plan's Open items and the PR's Future work. Exits untouched when nothing is new, serializes overlapping runs with a per-worktree lock, and ends with a parseable `RESULT:` line, so it can be driven from GitHub events. Shows a 10-stage progress checklist in the host's todo list (or prints progress lines when headless). | `/pr-shepherd` |
| [`pr-launch`](pr-launch/) | Unattended handoff after `execute-plan`: `pr-review-fix` until clean → the repo's unit and e2e sanity suites locally (services started only the documented way, never someone else's) → push → **ready** PR via `create-pr` with a body run through `deslopify` and Before/After Mermaid diagrams → `pr-checks-green` → `request-pr-review` (reviewers from CODEOWNERS, else the optional registry `default_reviewers`) → `jira-update-issue`. Invoking it authorizes that run's push, PR, Slack post and ticket comment; it stops only on a real blocker, files no tickets, resumes a blocked run, and ends with a `RESULT:` line. | `/pr-launch [base-branch]` |
| [`pr-checks-green`](pr-checks-green/) | Watches the CI checks on your PR's head and fixes until green: reads each failure's log, fixes what the branch broke (commit + plain push, capped at 3), reruns flakes once, and proves any "pre-existing" failure from the base branch's own runs before saying so. Standalone it asks before pushing; inside `pr-launch` / `pr-shepherd` the caller's authorization covers it. | `/pr-checks-green [pr-number]` |
| [`pr-queue-for-merge`](pr-queue-for-merge/) | Takes your **approved** PR to merged and closed out, unattended. Strict preflight (approved, green, mergeable, no feedback newer than the approval), then puts it in the base branch's **merge queue** (or merges it the repo's way when there is none) and watches the queue entry **and every check on the merge-group commit**, waiting 30s and doubling up to 4 min between polls, so a failed or hung job is caught without a poll every half minute. On a failure or hang it dequeues the PR at once, reads the log, and re-queues only what it can prove flaky: infrastructure with no failing assertion, or a test the diff can't reach that passed on an equivalent tree. Anything else, or the same test failing twice, stops with links. Once merged: marks the slice `MERGED` in a plan outside the repo, comments on the ticket with what is still left, and moves it only when nothing is left to implement (Testing while hosted validations or backfills remain, Done only when nothing is left). Removes the branch and worktree, and prints the next unblocked slice. Never `--admin`, never touches another PR's entry. Ends with `NEXT:` and `RESULT:` lines. | `/pr-queue-for-merge [pr-number \| pr-url] [--max-requeues N] [--no-cleanup]` |
| [`pr-runner`](pr-runner/) | The loop that makes the flow agentic: a bash sweep over your open PRs that dispatches `pr-shepherd` (feedback, red CI, conflicts) or `pr-queue-for-merge` (approved) in each PR's local worktree through your agent CLI, and optionally starts the next plan slice after a merge. A worktree is the opt-in; locks and blocked PRs are respected. Dry run by default; systemd/cron examples included. Merging and next slices are off until you turn them on. | `/pr-runner [--dispatch]` |
| [`pr-review-fix`](pr-review-fix/) | Local review rounds on your own branch: runs the repo's review pass in a loop and fixes **every** finding it returns — Must Fix, Should Fix and Nits alike, nothing deferred or ticketed — verifies with the repo's own gate (discovered from docs, CI, and build files — not hardcoded npm), and lands everything as one commit. Stops when a round comes back clean. Never pushes. | `/pr-review-fix [pr-number] [--max-rounds N] [--fast]` |
| [`git-rebase`](git-rebase/) | Brings the current branch up to date with the repo's actual default branch — resolved, not assumed. Stashes, fetches, rebases, resolves the conflicts, regenerates lockfiles instead of hand-merging them, falls back to a merge on a named stop condition rather than grinding through a cascade, and restores the stash. Only ever touches the local branch. | `/git-rebase` |
| [`git-amend`](git-amend/) | Folds working-tree changes into the last commit so a review cycle ends as one commit instead of a trail of "address review comment" commits. Stages by name, never `-A`, skips generated output, refuses secrets, and appends an `## Amendments` round to the message saying what changed in each file. Checks whether the commit is already published first, and names the push you'll need without running it. | `/git-amend` |
| [`jira-update-issue`](jira-update-issue/) | Leaves a plain-language progress comment on the Jira issue behind the current branch, written for whoever plans the sprint rather than whoever reads the diff. Resolves the key from the PR or branch name, discovers the site from the repo's docs or the local config instead of assuming a tenant, and posts through whichever transport exists — printing the finished comment and the exact command when none does. | `/jira-update-issue` |
| [`worker`](worker/) | Assigns Jira tickets to the machine you implement them on with one label per ticket, `worker-<machine-name>` (default: this machine's short hostname). Assigning moves a ticket from any other machine, only `worker-*` labels are touched, and `--clear` releases it. The `workbench` skill shows the machine name on each card. | `/worker KEY... [--machine NAME]`, `--clear KEY...`, `--list` |
| [`workbench`](workbench/) | Builds your personal workbench: every Jira ticket assigned to you that is not done, with Jira status, PR progress (`PR 2/3`), the next step or what it is waiting on, and flags for tickets whose status does not match their PRs. Laid out as a kanban board with a column per Jira status. Publishes one private Artifact page found by its title, so the same URL works on every machine on your account. Read-only: never comments, transitions, messages or files tickets. | `/workbench [--local-only]` |
| [`jira-transition`](jira-transition/) | Moves the branch's ticket forward (in progress, in review, done, or a named status) and never backwards or out of a done status. Logical names map to each project's real statuses in `~/.config/jira-transition/statuses.ini`; an unreachable target is a no-op, not an error. Used by `execute-plan`, `pr-launch` and `pr-queue-for-merge`. | `/jira-transition [KEY] --to <status>` |
| [`create-plan`](create-plan/) | Authors a structured `PLAN.md` for a feature or issue: gathers ticket context, explores the codebase, breaks work into mergeable PRs with verification steps. Plan directory is configurable via `PLANS_DIR` (may contain `{repo}`), `.plan-store`, plus an optional `PLANS_ROOT` search tree, and may live outside the repo. | `/create-plan [TICKET-123 \| description]` |
| [`execute-plan`](execute-plan/) | Implements one PR slice from an existing `PLAN.md` in its own branch + worktree: gap analysis → TDD implementation → verify → self-check → optional review → handoff. Interactive by default; `--unattended` treats the approved plan as the go-ahead, moves the ticket to In Progress, and hands off to `pr-launch`. Resolves plans from the same configurable plan store as `create-plan`. | `/execute-plan [PLAN.md \| TICKET-123]` |
| [`proof-plan`](proof-plan/) | Proofs an existing `PLAN.md` against the **latest remote default branch**: fetches, reads `origin/<default>` with `git show` / `git grep` (never checks it out or touches your worktree), and verifies every path, line, helper, identifier, test name, command and dated pre-check the plan cites. Then fixes **every** finding in the plan — Must Fix, Should Fix and Nits, nothing deferred or ticketed — and repeats review → fix until a round is clean (cap 3). Restamps the plan's date and explored commit and re-renders a sibling `PLAN.html` with a locally installed renderer. Edits only the plan; never commits or pushes. | `/proof-plan [PLAN.md \| TICKET-123] [--max-rounds N]` |
| [`request-pr-review`](request-pr-review/) | Posts a PR review request to Slack and mentions reviewers. Remembers each repo's channel in `~/.config/pr-review-request/repos.ini` only — nothing written into repos or `.gitignore`. | `/request-pr-review [pr-number \| pr-url]` |
| [`my-open-prs`](my-open-prs/) | Daily triage of **your** open PRs: repo, link, title, status, action needed, and dependencies — ordered oldest / unblocked first. Classification via `gh` + bundled script (draft, awaiting review, feedback received, changes requested, approved, conflicted). Read-only. | `/my-open-prs [--owner ORG]` |
| [`pre-groom`](pre-groom/) | Pre-grooms Jira tickets for refinement: completeness, codebase impact (including sibling repos and linked tickets), Fibonacci estimate, and a reviewed Jira write-back. Project→checkout maps and Jira settings live in `$HOME/.pre-groom/` only — never writes config into repos. | `/pre-groom [TICKET-123 … \| filter=<id>]` |
| [`deslopify`](deslopify/) | Strips AI slop and corporate filler from Jira tickets, Slack messages, emails, and specs — outputting dense summaries with extracted scope, subtasks, and dependencies. For Jira issues, optionally replaces summary and description after archiving the originals in a comment. Settings live in `$HOME/.deslopify/` only. | `/deslopify [TICKET-123 \| pasted text] [--jira \| --slack \| --auto]` |
| [`dev-services`](dev-services/) | Starts, watches and stops a repo's long-running local services (emulators, dev servers, containers, e2e runners) safely. Reads how this repo runs them from a per-user recipe in `~/.config/dev-services/<repo>.md` or from the repo's docs, never from a guess. Checks every port and container and who holds it before starting, **never kills or reseeds what another worktree or session started**, runs each service in a visible pane (Herdr, tmux, zellij) with a log file, waits on the run's own ready and failure lines instead of sleeping, and tears down everything it started. Ends with a `RESULT:` line. | `/dev-services [start\|stop\|restart\|status] [service ...]` |

### Common workflows

| Goal | Skills (typical order) |
|------|------------------------|
| Tighten a ticket before grooming | `deslopify` → `pre-groom` |
| Pre-groom → plan → implement → review → PR | `pre-groom` → `create-plan` → `execute-plan` → `pr-review-fix` → `create-pr` → `request-pr-review` |
| Plan → implement → review → PR | `create-plan` → `proof-plan` → `execute-plan` → `pr-review-fix` → `create-pr` → `request-pr-review` |
| Plan → implement → hand off unattended | `create-plan` → `execute-plan` → `pr-launch` → `pr-shepherd` (each review round) |
| Ticket → merged, fully agentic | `pre-groom` → `create-plan` → *you approve the plan* → `execute-plan --unattended` (worktree, ticket In Progress) → `pr-launch` (ticket stays In Progress while slices remain; In Review on the last slice) → `pr-runner` on a timer: `pr-shepherd` per review round, `pr-queue-for-merge` once approved (merge, plan `MERGED`, ticket comment, cleanup) → next slice → … → ticket Testing while hosted checks remain, else Done |
| Re-check an aged plan against main before implementing | `proof-plan` (review → fix rounds on the plan; no code edits) |
| Local review converge (fix-all) | `pr-review-fix` until DONE — one commit, no push |
| Unattended / CI review | `pr-code-review-batch` (writes `findings.md` + HTML; no posts) |
| Interactive review | `pr-code-review` (challenge loop; post on request) |
| Address review comments | `pr-address-feedback` |
| Finished branch → ready PR in reviewers' hands, unattended | `pr-launch` (= `pr-review-fix` → sanity suites → push → `create-pr` + `deslopify` → `pr-checks-green` → `request-pr-review` → `jira-update-issue`) |
| New feedback on my PR, handle all of it unattended | `pr-shepherd` (= `git-rebase` → `pr-address-feedback` → push → `pr-checks-green` → `request-pr-review`) |
| CI red on my PR, just get it green | `pr-checks-green` |
| Approved PR: queue it, re-queue flakes, merge and clean up | `pr-queue-for-merge` |
| What would the loop do with my PRs right now? | `pr-runner` (dry run) |
| Morning / ad-hoc triage of PRs you opened | `my-open-prs` |
| Bring up local emulators or a dev server without stepping on another worktree | `dev-services` |
| Pre-PR local review rounds | `pr-review-fix` (after `execute-plan`; optional instead of or before `pr-code-review-batch`) |

## Install

```sh
./install.sh              # symlink into every host skills dir that exists
./install.sh --cursor     # Cursor global only (~/.cursor/skills, ~/.agents/skills)
./install.sh --copy       # copy instead — for hosts whose discovery won't follow symlinks
./install.sh --dry-run    # show what would happen
./install.sh --host ~/.foo/skills   # also target an extra path
```

Idempotent: re-run after adding a skill, editing one, deleting one, moving this repo, or
installing a new agent. It computes its own source path, replaces stale links, and skips
hosts that aren't installed. A skill deleted from this repo is pruned from every host: its
link (one that points into this repo) and its copy (one carrying the
`.installed-by-agent-skills` marker that `--copy` writes). Nothing else in a host directory
is touched, including copies made before the marker existed.

### Cursor (global)

Yes — Cursor loads user-level skills from your home directory, available in every
project on this machine:

| Path | Role |
|---|---|
| `~/.cursor/skills/` | Cursor's native global directory (preferred) |
| `~/.agents/skills/` | Vendor-neutral global directory (Cursor also reads this) |

Run `./install.sh` (all hosts) or `./install.sh --cursor` (Cursor paths only). Do not
install into `~/.cursor/skills-cursor/` — that directory is reserved for Cursor's
built-in skills.

Cursor also reads `~/.claude/skills/` for compatibility. If you use both Claude Code and
Cursor with the full `./install.sh`, the same skill can appear twice in Cursor's skill
list. Prefer `./install.sh --cursor` when Cursor is your only host, or keep one
directory per skill.

Symlink discovery is flaky on Cursor's CLI — if skills don't show up, re-run with
`./install.sh --copy --cursor`.

Targets, when present:

| Path | Host |
|---|---|
| `~/.claude/skills/` | Claude Code |
| `~/.cursor/skills/` | Cursor (global, all projects) |
| `~/.agents/skills/` | shared cross-tool convention (Codex CLI, Gemini CLI, Cursor, others) |
| `~/.gemini/skills/` | Gemini CLI |
| `~/.codex/skills/` | Codex CLI |
| `~/.qwen/skills/` | Qwen Code |

Symlink discovery is flaky on some hosts — Gemini CLI and Cursor's CLI have both had bugs
where symlinked skills aren't found. If a host lists no skills, re-run with `--copy` for
that host.

For a host with no native skill support, a skill is still just markdown: point the agent
at the file — "read `pr-code-review/SKILL.md` and follow it". Every skill here is written
to be self-contained enough for that fallback.

## Layout

```
agent-skills/
  install.sh                    # symlink-or-copy fan-out
  <skill-name>/
    SKILL.md                    # <500 lines; frontmatter + procedure
    references/                 # detail loaded on demand
```

## Adding a skill

Keep it portable:

1. Directory name == frontmatter `name`. `description` under 1024 chars and written so a
   host can *trigger* on it — say when to use it, not just what it is.
2. No host tool names in the body. Express intent, and give the shell command that does
   it. Assume no host prompts before running commands.
3. Probe capabilities instead of assuming them; when one is missing, say so and degrade.
4. Anything over ~500 lines moves to `references/`.
5. Numbered steps with explicit stop conditions — a skill that only works on a frontier
   model isn't portable. If step 9 needs step 1's output, write it to a file.
6. Scope repo-specific knowledge to a repo-local skill of the same name
   (`.claude/skills/<name>/`, `.agents/skills/<name>/`), which takes precedence over the
   copy installed here.
