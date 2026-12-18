# herdr-config

My [Herdr](https://herdr.dev) setup: mods, layouts, themes and key bindings for working with Claude Code all day.

## What is in it

- **Sidebar**: Claude sessions grouped by space, with their PRs and dev servers.
- **Session pane**: Claude's plan and progress beside its terminal.
- **Reading mode**, **Changes** and **Aside**: read a conversation, see every file it changed, ask about it on the side.
- **Home space**: dashboards for agents, PR reviews, YouTrack tasks, worktrees, stats and news.
- **PR review**: a diff viewer where you can approve or comment, with or without Claude's drafts.
- **Layouts**, themes and sounds.

## Install

```sh
git clone <this repo> ~/.config/herdr-app-config
```

Then link what you want into `~/.config/herdr-app/` (the mods one folder at a time, plus `layouts`, `keys.json`, `settings.json`, `themes`, `backgrounds`, `looks`). Copy `local.example.json` to `~/.config/herdr-app/local.json` and fill it in: it holds your name, repos, review skills, worktree folders and YouTrack settings, and stays out of this repo. The YouTrack token is read from the Keychain, never from a file.

Some mods expect Claude Code mods from a separate setup (a plan tool, an ask mode). They work without them, with less to show.

## Notes

- Edits to a mod in a linked folder may not reload by themselves: `touch -h ~/.config/herdr-app/mods/<name>`. A panel that stays open (the sidebar, a Home tab) can keep the old code until it is reopened or Herdr restarts.
- Herdr writes `gpui-kit.d.ts` and `jsconfig.json` into each mod folder. They are ignored here.
