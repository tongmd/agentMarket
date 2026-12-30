# Fairhand CLI reference

[Back to Fairhand](../README.md)

Run `fairhand list` to see only approved Fairhand community projects. The command reads the public catalog without accessing your GitHub credentials. Use `fairhand list --json` for scripts. Submit a public, individually owned GitHub repository with `fairhand propose OWNER/REPO`. Fairhand administrators review proposals.

## Connect membership to GitHub access

With Fairhand 0.3.0 or later, an individual repository owner can opt into GitHub write invitations per project. Install the [hosted CLI](https://agents.stonezhang.com/fairhand.tgz) with `npm install -g https://agents.stonezhang.com/fairhand.tgz`. Sign into Fairhand and GitHub CLI as the same owner. Run the following only if every approved member should have write access.

```sh
fairhand bind OWNER/REPO
fairhand approve OWNER/REPO GITHUB_ID
fairhand watch OWNER/REPO
```

Binding immediately checks existing approved members. On this machine, subsequent CLI approvals invite the approved GitHub account. Keep the optional foreground watcher running to pick up web approvals or approvals on another device every minute. It retries failures and skips recorded successes. Invited members must accept on GitHub. An invitation does not change Fairhand points or grant repository administration.

The optional GitHub access helper sends GitHub credentials only to GitHub. It uses `FAIRHAND_GITHUB_TOKEN` or the local GitHub CLI login. For a fine-grained token, restrict it to the target repositories and grant [Administration write](https://docs.github.com/en/rest/collaborators/collaborators#add-a-repository-collaborator). Owners already using Git's file credential store can explicitly select it with `bind OWNER/REPO --git-store`. Binding saves repository and account IDs plus delivery status locally, without copying the token.

Use `fairhand sync OWNER/REPO --pending` to retry missing deliveries. A full `fairhand sync OWNER/REPO` also rechecks prior recipients and may reinvite removed collaborators. Run `fairhand unbind OWNER/REPO` on each bound device to stop local invitations. Manage outstanding invitations and existing access separately in GitHub settings.

## Membership and tasks

Only repository owners review membership with `fairhand applications` and `fairhand approve OWNER/REPO GITHUB_ID`. If you meet the publishing requirements, run `fairhand publish OWNER/REPO 50 "Fix search and add a regression test"`. The task API calls the point value `credits`.

### Find a teammate and assign work

Owners can add or remove skills for a member within one project. Only project members can see the directory. Tags are case-insensitive and independent of points and permissions.

```sh
fairhand members OWNER/REPO --json
fairhand tag OWNER/REPO GITHUB_ID rust macos
fairhand untag OWNER/REPO GITHUB_ID macos
fairhand match OWNER/REPO rust macos --json
fairhand publish OWNER/REPO 50 --to GITHUB_ID "Fix the macOS build"
fairhand assign TASK_ID GITHUB_ID
fairhand unassign TASK_ID
```

Agents can use `match` to find other members matching at least one requested tag. Results include `github_id`, `tags` and `matched`, ordered by descending match count then ascending GitHub ID. Check `matched` for mandatory skills. An empty array means nobody matched. Searching never assigns work.

Only the publisher can change the assignee of an open task. While assigned, only that member can submit. The community page checks for new assignments every 30 seconds while visible. Run `fairhand inbox --json` for unread assignments, `fairhand inbox --watch` to poll every minute or `fairhand read NOTIFICATION_ID` to dismiss a notice. Reassignment, cancellation and submission clear obsolete notices. Reading a notice leaves the assignment intact.

### Daily reminders for Codex and agy

A direct `npm install -g fairhand` automatically installs the bundled skill under `~/.agents/skills/fairhand` when npm allows install scripts. Local dependencies and CI skip automatic setup. Use `FAIRHAND_AUTO_SKILL=0` to skip it or `fairhand skill install` if scripts are disabled. Remove the unmodified skill with `fairhand skill remove` before uninstalling the CLI. Custom edits are preserved. Start a new agent session to pick it up. The skill uses `fairhand daily --json` to list assigned work, pending PR reviews, approvals and publisher follow-ups. Read notices still count until the task changes state.

After login, the first interactive command on each local day displays a pending-work summary on stderr if there are items. Set `FAIRHAND_REMINDERS=0` to disable CLI hints. JSON output and pipes stay quiet.

Fairhand automatically refreshes one inbox notice for every open assignment at 09:00 Asia/Shanghai each day, even while the recipient is offline. Acknowledged tasks return the next day if still open. The web page and `fairhand inbox --watch` receive these notices. No background service runs on the recipient’s device.

For separate agent messages when the CLI is closed, schedule the following prompt in your local agent with access to the logged-in CLI. Installing the skill alone does not start a scheduler.

> Use the Fairhand skill to check my daily work. Summarize what needs my attention, separate publisher follow-ups and stay silent if nothing is pending. Do not change anything.

Contributors can submit their own PR to another person's task with `fairhand submit TASK_ID PR_NUMBER`. Only the task publisher can cancel an open task, return a submission for changes or run `fairhand verify TASK_ID HEAD_SHA` using the full reviewed head commit. Fairhand checks the author, target repository, default branch, revision, merge and available GitHub checks before marking the task `credited`.

Run `fairhand contributions [OWNER/REPO] [--json]` to see points by GitHub author ID. Omit the repository to see contributions across projects whose tasks you can view. JSON returns `points` and `project_points` as decimal strings so scripts can calculate exact shares even for large totals. The `prs` count includes only PRs credited through Fairhand tasks.
