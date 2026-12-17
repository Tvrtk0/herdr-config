# herdr-config

My [Herdr](https://herdr.dev) setup: mods, layouts, themes and key bindings for working with Claude Code all day.

## What is in it

- **Sidebar** (`my-agents`): every Claude session grouped by space. A space is a coloured line beside its rows (18 colours); click the line or press `h` to fold it, right-click it for its menu (fold, colour, rename, worktrees, close). Sessions with their PRs and review state, asleep ones folded at the bottom.
- **Dashboards row**: Agents, Review, Tasks, Worktrees, Stats and News, plus **+**, which asks for the space and then starts a terminal or an agent there, or makes a new space (`my-new`, `my-new-space`, ⌘T and ⌘N).
- **Dev servers**: the ones listening on this machine, folded to a line of port chips under the dashboards row. Open one in the browser, see its terminal or stop it.
- **Session pane** (`claude-reader`, opened as `claude-steps`): what Claude is doing beside its terminal, at a third of the tab. The plan with each step, subagents, the files changed, and buttons for Notes, Refs, Ask, Read, Files and Changes.
- **Reading mode** (`claude-reading`, ⌘R): the conversation drawn as a document, with a list of your prompts to jump between.
- **Changes** (`claude-changes`, ⌘⇧G): every file a session changed, in any repo, as a side-by-side diff grouped by project.
- **Aside** (⌘⇧A): ask about a session without touching it. A separate read-only `claude -p` answers, and the questions are kept per session.
- **Home space** (⌘⇧O): Agents board (`pregled`), Review (`review-dashboard`), Tasks (YouTrack issues on you, with their PRs and state), Worktrees, Stats and News.
- **PR review** (`review-prs`, `pr-diff`): open PRs waiting for your review and a diff viewer. Approve, request changes or comment straight from it, or let Claude draft the comments beside it and post the ones you tick. Suggestions show as the change they make.
- **Chrome**: `my-spaces`, `my-tabs`, `my-chrome`, `my-picker` (⌘P), `my-menu`, `my-pane`.
- **Layouts** `standard` and `dune`, themes, sounds, and `looks/build.py`, which draws the dune background.

## Install

```sh
git clone <this repo> ~/.config/herdr-app-config
```

Then link what you want into `~/.config/herdr-app/` (the mods one folder at a time, plus `layouts`, `keys.json`, `settings.json`, `themes`, `backgrounds`, `looks`). Copy `local.example.json` to `~/.config/herdr-app/local.json` and fill it in: it holds your name, repos, review skills, worktree folders and YouTrack settings, and stays out of this repo. The YouTrack token is read from the Keychain, never from a file.

Some mods expect Claude Code mods from a separate setup (a plan tool, an ask mode). They work without them, with less to show.

## Notes

- Edits to a mod in a linked folder may not reload by themselves: `touch -h ~/.config/herdr-app/mods/<name>`. A panel that stays open (the sidebar, a Home tab) can keep the old code until it is reopened or Herdr restarts.
- Herdr writes `gpui-kit.d.ts` and `jsconfig.json` into each mod folder. They are ignored here.
