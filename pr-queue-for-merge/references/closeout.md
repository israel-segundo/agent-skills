# Closeout after the merge (Steps 6–8)

Runs only once GitHub reports the PR `MERGED`. Never on a merge that hasn't happened.

## Step 6: Plan

Find the branch's plan the way pr-shepherd's Step 5 does: the ticket key from the branch;
in-repo plan doc, then `$PLANS_DIR` with `{repo}` expanded, then `$PLANS_ROOT` recursively,
then `.plan-store`, then any plan location the user's agent instructions name. Prefer a path
that contains the key and isn't under a completed folder.

- **In-repo plan** → touch nothing. Its PR already set this slice's row to `MERGED`
  (pr-launch's in-repo rule), and that change is now on the default branch.
- **Plan outside the repo** → in the PR map, find this slice's row: the one whose PR link is
  this PR's URL; else the row whose number matches the branch's `pr<N>` suffix. A plan with
  no PR map keeps the status in its `### PR N: … -- **STATUS**` heading instead. Set the
  status to `MERGED`, keep the PR link, and update the plan's **Last updated**.
  - If no row is left `PENDING`, `IN PROGRESS`, `IN REVIEW` or `COMPLETED` (ignoring
    `DEFERRED`), set Overall to complete. If the plan's parent folder has a sibling folder
    whose name starts with `completed` (any case), move the plan's own folder (or the file,
    when it isn't in a per-ticket folder) into it.
- **No plan, ambiguous, or no row for this PR** (a follow-up PR the plan never listed) →
  skip and say so. Don't add rows to someone's plan.

Record `LAST_SLICE=1` when no row is left to ship, and compute **NEXT**: the lowest-numbered
`PENDING` row whose **Depends on** rows are all `MERGED` (or `—`). Read an in-repo plan from
the default branch's new head (`git fetch`, then `git show <remote>/<base>:<path>`).

## Step 7: Ticket

Runs on every merged PR, including a slice that is not the last. Resolve the ticket key the
way jira-transition Step 1 does. No key → skip and say so.

1. **Collect what is still left.** Two lists, taken from the sources. Never invent an item.
   When a source doesn't say when, where, the command, or how to tell it's done, write
   "not stated".

   **Still to implement:**
   - plan rows, or `### PR N` headings, that are not `MERGED` and not `DEFERRED`
     (`PENDING`, `IN PROGRESS`, `IN REVIEW`, `COMPLETED`);
   - other open PRs for this ticket
     (`gh pr list --repo "$NWO" --search "<KEY> in:title,body" --state open`).

   **Still to run in a hosted environment** (staging, production, or any named host; not
   this machine):
   - every unchecked item (`- [ ]`, or one marked `PENDING`) under an after-merge,
     post-merge, post-deploy, rollout or backfill heading in the plan, such as
     `### After merge`;
   - every bullet under a `Deployment & Rollout` or `Pre/Post-Deployment Actions` section
     in this ticket's merged PR bodies
     (`gh pr list --repo "$NWO" --search "<KEY> in:title,body" --state merged --json number,body`).
     Keep only the ones nobody has recorded as done.

   For each hosted item, note **when** it runs (pre-deploy, post-deploy, or ongoing, such
   as a week of alert watching), **which environments**, the exact command, and how to
   tell it's done.

2. **Write the comment to a file**, in the markup the transport takes (markdown for a host
   integration or acli; wiki markup for the jira CLI — `*` bullets, no `#` headings):
   - one line: this PR merged (link, one clause on what it shipped);
   - **Still to implement:** each remaining slice or open PR, one line (which one, what it
     is). None → "No further PRs to implement."
   - **Still to run in a hosted environment:** each validation, backfill or script, with
     when, environment, command, and done-when. None → "No hosted validations or scripts
     left."
   - both lists empty → one more line: the ticket is done.

3. **Move the ticket only when nothing is left to implement** (no remaining slice, no other
   open PR): `LAST_SLICE=1` and no other open PR, or no plan and no other open PR.
   - **Hosted work still pending** → **jira-transition** `--to testing --if-category
     new,indeterminate --comment-file <file>`. The ticket stays out of Done until those
     run. When the project's config has no `testing` mapping, the literal name `testing`
     still matches a "Testing" transition, because the match ignores case. Never fall back
     from `testing` to `done`.
   - **Both lists empty** → `--to done` with the same comment file.
   - **A slice or an open PR remains** → do not transition.

   Done is only the "both lists empty" case above. If you can't tell whether something is
   still pending, leave the status where it is.

4. **Make sure the comment lands once.** This run authorizes it. jira-transition posts
   `--comment-file` only after a transition that actually runs, so a skipped transition or
   a NOOP (no Testing status, already in Testing, already closed) has not posted it: post
   the file through the transport jira-transition Step 5 uses for comments
   (`jira issue comment add "$KEY" --template <file> --no-input`, acli
   `workitem comment --body-file`, or the host integration). A transition that already
   posted the comment does not get a second one. No transport → print the comment and the
   command. Not a blocker. A transition NOOP or BLOCKED is noted; the merge stands.

## Step 8: Cleanup

Only when this run is inside a local checkout of the PR's repository, and only for the PR's
own head branch. Last, because it can remove the directory the run started in. Skip all of it
with `--no-cleanup`.

```sh
REPO=$(git rev-parse --show-toplevel 2>/dev/null) || REPO=""
MAIN=$(git -C "$REPO" worktree list --porcelain | awk '/^worktree /{print $2; exit}')
HEAD_BRANCH=$(jq -r .headRefName "$RUN/start.json")
WT=$(git -C "$MAIN" worktree list --porcelain | awk -v b="refs/heads/$HEAD_BRANCH" '
  /^worktree /{ p=substr($0,10) } $0 == "branch " b { print p; exit }')
```

- No local checkout of the PR's repo, or no local branch named `$HEAD_BRANCH` → skip, say so.
- The branch is checked out in the **main** checkout (`$WT == $MAIN`) → if `status --porcelain`
  is empty: `git -C "$MAIN" switch <base>`, `git -C "$MAIN" pull --ff-only`, then
  `git -C "$MAIN" branch -D "$HEAD_BRANCH"`.
- The branch is checked out in a **linked worktree**, clean →
  `git -C "$MAIN" worktree remove "$WT"`, then `git -C "$MAIN" branch -D "$HEAD_BRANCH"`.
- The branch exists but isn't checked out → `git -C "$MAIN" branch -D "$HEAD_BRANCH"`.
- Then `git -C "$MAIN" fetch --prune`.
- **Dirty** (uncommitted changes to tracked files) → leave it, name the files, and finish as
  `BLOCKED (merged; cleanup skipped: <worktree> has uncommitted changes)`. The merge stands.

`branch -D` is safe here because GitHub says the PR merged, and a squash merge is never an
ancestor of the branch, so `-d` would refuse.
