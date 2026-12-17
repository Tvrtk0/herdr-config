// YouTrack tasks on you, a Home dashboard: grouped by state, each with the PRs and worktree
// that belong to it (found by its ID in a PR's title, body or branch). Open it, start it in
// Claude (the project's start-task skill in a new tab), change its state, jump to its PR.
// Which YouTrack, query and projects: machine-local, in ~/.config/herdr-app/local.json
// ("youtrack", see local.example.json). The token stays in the Keychain: a shell pipes it
// straight into curl, it never reaches this script.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, ScrollHandle } from "gpui-base";
import { exec, theme, run, spaces, shared, setShared, home, focused, panes, terminals, nextCommand, readTextFile, appHome, openOverlay, closeOverlay, props, window, playSound, settings } from "herdr";

const LOCAL = readTextFile(`${appHome()}/local.json`)
  .then((t) => { try { return JSON.parse(t ?? "{}") ?? {}; } catch { return {}; } })
  .catch(() => ({}));
const EVERY = 5 * 60 * 1000;
const FOCUS_KEY = "focus.moved";
// States in the order they matter; any other comes after these.
const ORDER = ["In Progress", "In Review", "To Verify", "Reopened", "Open", "Submitted", "Backlog"];

const alpha = (c, a) => ((c ?? "").length === 9 ? c.slice(0, 7) : c ?? "#888888") + a;
const glassy = (t) => (t.background ?? "").length === 9;
const cardBg = (t) => (glassy(t) ? t.foreground.slice(0, 7) + "0d" : t.surface);
const expand = (p) => String(p ?? "").replace(/^~(?=\/|$)/, home());
function ago(ms, now) {
  const m = Math.floor((now - ms) / 60000);
  if (m < 60) return `${Math.max(m, 1)}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}
// "[Web] [Torneo] Bulk import: …" reads as "Bulk import: …"; the tags go to a tooltip.
const short = (s) => String(s ?? "").replace(/^(\s*\[[^\]]*\]\s*)+/, "");

// A YouTrack call: the token from the Keychain becomes curl's header through a pipe.
function yt(cfg, method, path, body) {
  const script = 'security find-generic-password -s "$1" -w | sed "s/^/Authorization: Bearer /" | '
    + 'curl -sS -f -X "$2" -H @- -H "Accept: application/json" -H "Content-Type: application/json" '
    + '${4:+--data-binary "$4"} "$3"';
  return exec("sh", ["-c", script, "sh", cfg.keychain ?? "youtrack", method, `${cfg.url}${path}`, body ?? ""]).then((r) => {
    if (r.code !== 0) throw new Error((r.stderr || `YouTrack answered ${r.code}`).trim().split("\n").pop());
    try { return JSON.parse(r.stdout || "null"); } catch { throw new Error("YouTrack sent something that is not JSON"); }
  });
}

const FIELDS = "idReadable,summary,updated,created,project(shortName),customFields(name,value(name))";

export default class Tasks extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    // The state menu (a popup of this mod): only the list and its keys.
    if (props()?.stateMenu) {
      cx.timer.after(0, () => this.handle.focus());
      // Alive while open: the list takes the keyboard back once this stops (Esc, a click
      // beside it, a pick), since Herdr gives the focus to nobody when a popup closes.
      globalThis.__tasksMenuAlive = Date.now();
      cx.timer.every(100, () => { globalThis.__tasksMenuAlive = Date.now(); });
      // Read before any await: props() is only there while init runs.
      const issueId = props().stateMenu.id;
      cx.spawn(async (cx) => {
        try {
          const cfg = (await LOCAL).youtrack;
          const fields = await yt(cfg, "GET", `/api/issues/${issueId}/customFields?fields=name,$type,projectCustomField(bundle(values(name,archived)))`);
          const f = (fields ?? []).find((x) => x.name === "State");
          this.menu = { values: (f?.projectCustomField?.bundle?.values ?? []).filter((v) => !v.archived).map((v) => v.name), type: f?.$type ?? "StateIssueCustomField" };
        } catch (e) { this.menu = { values: [], error: String(e?.message ?? e) }; }
        cx.notify();
      });
      return;
    }
    this.scroll = ScrollHandle.new();
    this.issues = JSON.parse(localStorage.getItem("issues") ?? "[]");
    this.links = {};
    this.at = Number(localStorage.getItem("at")) || 0;
    this.sel = 0;
    this.stateFor = null; // the task whose state picker is open: { id, values }
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "focus") this.handle.focus();
        if (c === "refresh") this.refresh(cx);
        cx.notify();
      }
    });
    cx.spawn(async (cx) => {
      const local = await LOCAL;
      this.cfg = local.youtrack ?? null;
      this.repos = local.worktreeRepos ?? [];
      this.refresh(cx);
    });
    cx.timer.every(EVERY, (cx) => { if (window()?.visible !== false) this.refresh(cx); });
    cx.timer.every(60000, (cx) => cx.notify());
  }

  refresh(cx) {
    if (!this.cfg?.url) { this.error = "No \"youtrack\" in ~/.config/herdr-app/local.json (see local.example.json)."; cx.notify(); return; }
    if (this.loading) return;
    this.loading = true;
    this.error = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const q = encodeURIComponent(this.cfg.query ?? "for: me #Unresolved");
        const list = await yt(this.cfg, "GET", `/api/issues?query=${q}&fields=${FIELDS}&$top=200`);
        const knew = new Set((this.issues ?? []).map((i) => i.id));
        const hadBase = (this.issues ?? []).length > 0;
        this.issues = (list ?? []).map((i) => {
          const f = Object.fromEntries((i.customFields ?? []).map((c) => [c.name, c.value?.name ?? null]));
          return { id: i.idReadable, summary: i.summary ?? "", project: i.project?.shortName ?? "", updated: i.updated ?? 0, created: i.created ?? 0,
            state: f.State ?? "No state", type: f.Type ?? null, priority: f["Priority level"] ?? f.Priority ?? null };
        });
        this.at = Date.now();
        localStorage.setItem("issues", JSON.stringify(this.issues));
        // Something new on you: the arrived sound (not on a first load).
        if (hadBase && this.issues.some((i) => !knew.has(i.id)) && settings()?.sounds?.enabled !== false) playSound("sounds/arrived.mp3");
        // For the sidebar's dashboard row: how many are in progress, how many in all.
        setShared("tasks.count", { inProgress: this.issues.filter((i) => /progress/i.test(i.state)).length, total: this.issues.length, at: Date.now() });
        localStorage.setItem("at", String(this.at));
        await this.loadLinks();
      } catch (e) {
        this.error = String(e?.message ?? e);
      }
      this.loading = false;
      cx.notify();
    });
  }

  // Each task's PRs (yours, any state, in the worktree repos) and the worktree on a PR's branch.
  async loadLinks() {
    const repos = [...new Map(this.repos.filter((r) => r.gh).map((r) => [r.gh, r])).values()];
    const prs = [];
    await Promise.all(repos.map(async (r) => {
      const got = await exec("gh", ["pr", "list", "--repo", r.gh, "--author", "@me", "--state", "all", "--limit", "80",
        "--json", "number,title,body,headRefName,url,state,isDraft,updatedAt"]).catch(() => null);
      if (got?.code === 0) for (const p of JSON.parse(got.stdout || "[]")) prs.push({ ...p, repo: r.gh });
    }));
    const trees = [];
    await Promise.all(this.repos.map(async (r) => {
      const got = await exec("git", ["-C", expand(r.dir), "worktree", "list", "--porcelain"]).catch(() => null);
      if (got?.code !== 0) return;
      let path = null;
      for (const line of got.stdout.split("\n")) {
        if (line.startsWith("worktree ")) path = line.slice(9);
        if (line.startsWith("branch ") && path) trees.push({ path, branch: line.slice(7).replace(/^refs\/heads\//, "") });
      }
    }));
    // Claude sessions, with what could name a task: your name for it, its tab, its title, its
    // folder, and the start of its transcript (a session started from here opens with the ID).
    const sessions = [];
    const tabs = spaces().flatMap((sp) => sp.tabs.map((tb) => ({ ...tb, space: sp })));
    const labels = new Map(terminals().map((x) => [x.address, x.labels?.["my.name"] ?? ""]));
    this.heads ??= {};
    for (const p of panes()) {
      if (p.app !== "claude-code" || !p.terminal) continue;
      let bridge = null;
      try { bridge = JSON.parse((await readTextFile(`${home()}/.claude/state/session/${p.terminal}.json`)) ?? "null"); } catch {}
      const tab = tabs.find((tb) => tb.id === p.tab);
      let head = "";
      if (bridge?.transcript) {
        if (this.heads[bridge.transcript] == null) {
          const got = await exec("head", ["-c", "65536", bridge.transcript]).catch(() => null);
          this.heads[bridge.transcript] = got?.code === 0 ? got.stdout : "";
        }
        head = this.heads[bridge.transcript];
      }
      const name = labels.get(p.terminal) || tab?.name || p.title || p.terminal;
      sessions.push({ terminal: p.terminal, pane: p.pane, tab: p.tab, space: tab?.space?.id, name, cwd: bridge?.cwd ?? p.cwd ?? "",
        text: [labels.get(p.terminal), tab?.name, p.title, head].join("\n") });
    }
    const links = {};
    for (const i of this.issues) {
      const re = new RegExp(`\\b${i.id.replace(/[-]/g, "\\-")}\\b`, "i");
      const mine = prs.filter((p) => re.test(p.title) || re.test(p.body ?? "") || re.test(p.headRefName))
        .sort((a, b) => (a.state === "OPEN" ? 0 : 1) - (b.state === "OPEN" ? 0 : 1) || Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
      const branches = new Set([...mine.map((p) => p.headRefName)]);
      const tree = trees.find((w) => branches.has(w.branch) || re.test(w.branch)) ?? null;
      // A session that names the task, or runs in its worktree.
      const own = sessions.filter((x) => re.test(x.text) || (tree && x.cwd && (x.cwd === tree.path || x.cwd.startsWith(`${tree.path}/`))));
      if (mine.length || tree || own.length) links[i.id] = { prs: mine.slice(0, 3), tree, sessions: own.slice(0, 2) };
    }
    this.links = links;
  }

  groups() {
    const by = new Map();
    for (const i of this.issues) { if (!by.has(i.state)) by.set(i.state, []); by.get(i.state).push(i); }
    const rank = (s) => { const k = ORDER.indexOf(s); return k < 0 ? ORDER.length : k; };
    return [...by.entries()].sort((a, b) => rank(a[0]) - rank(b[0]) || a[0].localeCompare(b[0]))
      .map(([state, list]) => ({ state, list: list.sort((a, b) => b.updated - a.updated) }));
  }
  flat() { return this.groups().flatMap((g) => g.list); }

  url(i) { return `${this.cfg?.url ?? ""}/issue/${i.id}`; }

  // A new tab (or space) in the project's place, Claude in it with the start-task skill.
  start(i) {
    const p = this.cfg?.projects?.[i.project];
    if (!p) { this.flash(`No project "${i.project}" under youtrack.projects in local.json`); return; }
    const task = `${p.skill ?? "/start-task"} ${i.id} ${short(i.summary)}`;
    const space = spaces().find((s) => s.name.toLowerCase() === String(p.space ?? "").toLowerCase());
    if (space) run("tab.new", { space: space.id, name: i.id, folder: expand(p.dir), argv: ["claude"], task });
    else run("space.new", { name: p.space ?? i.project.toLowerCase(), folder: expand(p.dir), agent: ["claude"], task });
    this.flash(`Started ${i.id} in Claude`);
  }

  // A small menu of the task's states: under the pointer when clicked, centred from the keys.
  // It opens at once and reads the states itself.
  pickState(i, cx, e) {
    this.waitMenu(cx);
    // A popup opens at the pointer, which is on the button right now (it opens at once).
    openOverlay({ mod: "tasks", kind: e ? "popup" : "dialog", width: 240, height: 340,
      props: { stateMenu: { id: i.id, current: i.state } } });
  }

  // Until the menu is gone, then the keyboard comes back here.
  waitMenu(cx) {
    const opened = Date.now();
    const tick = (cx) => {
      const alive = globalThis.__tasksMenuAlive ?? 0;
      if (Date.now() - opened < 600 || Date.now() - alive < 300) { cx.timer.after(150, tick); return; }
      this.handle.focus();
      cx.notify();
    };
    cx.timer.after(300, tick);
  }

  // Shown at once, then sent; YouTrack's answer is what stays: on a refusal the old state
  // comes back with the reason, and a fresh load after either way.
  async setState(i, name, type, cx) {
    const was = i.state;
    i.state = name;
    cx.notify();
    try {
      if (!this.cfg?.url) throw new Error("No YouTrack set up");
      await yt(this.cfg, "POST", `/api/issues/${i.id}?fields=idReadable`, JSON.stringify({ customFields: [{ name: "State", $type: type ?? "StateIssueCustomField", value: { name } }] }));
      this.flash(`${i.id}: ${was} → ${name}`);
    } catch (e) { i.state = was; this.error = `${i.id}: ${String(e?.message ?? e)}`; }
    cx.notify();
    this.refresh(cx);
  }

  // The popup: the states, the current one marked; a click or its number picks.
  stateMenu(t) {
    const m = props().stateMenu;
    const values = this.menu?.values ?? [];
    const pick = (name) => { if (name !== m.current) setShared("tasks.setState", { id: m.id, name, type: this.menu?.type, at: Date.now() }); closeOverlay(props().overlay); };
    return v_flex().id("tk-menu").size_full().min_h(0).p(5).bg(t.popover).text_size(12.8)
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        const k = e.key_char ?? e.key;
        if (e.key === "escape") { closeOverlay(props().overlay); cx.stop_propagation(); return; }
        if (/^[1-9]$/.test(k) && values[Number(k) - 1]) { pick(values[Number(k) - 1]); cx.stop_propagation(); }
      })
      .child(div().flex_none().px(8).pt(4).pb(6).text_size(11).text_color(t.dim).child(`${m.id} · state`))
      .when(!this.menu, (e) => e.child(div().px(8).py(6).text_size(12).text_color(t.dim).child("Loading…")))
      .when(Boolean(this.menu?.error), (e) => e.child(div().px(8).py(6).text_size(12).text_color(t.blocked).child(this.menu.error)))
      .child(v_flex().id("tk-menu-list").flex_1().min_h(0).overflow_y_scrollbar()
        .children(values.map((v, k) => h_flex().id(`tk-sv-${k}`).flex_none().h(30).px(8).gap(9).rounded(7).items_center().cursor_pointer()
          .text_color(t.foreground).hover((el) => el.bg(t.hover))
          .on_click(() => pick(v))
          .child(div().size(7).flex_none().rounded(4).bg(this.stateColor(v, t)))
          .child(div().flex_1().truncate().child(v))
          .child(div().text_size(11).text_color(t.dim).child(v === m.current ? "✓" : k < 9 ? String(k + 1) : "")))));
  }

  openPr(p) {
    setShared("review.open", { repository: { nameWithOwner: p.repo }, number: p.number, url: p.url, title: p.title, at: Date.now() });
    run("review-prs.open");
  }

  // The session's tab, in its space, with its pane in front.
  openSession(x) {
    if (x.space) run("space.select", { id: x.space });
    if (x.tab) run("tab.select", { id: x.tab });
    run("pane.focus", { pane: x.pane });
  }

  openTree(w) { run("space.new", { folder: w.path, name: w.path.split("/").pop() }); }

  flash(text) { this.note = { text, at: Date.now() }; }

  onKey(e, cx) {
    const m = e.modifiers ?? {};
    if (m.platform || m.control || m.alt) return;
    const key = e.key === "enter" ? "enter" : e.key === "escape" ? "escape" : e.key_char ?? e.key;
    if (key === "[") { run("my-agents.home:prev"); cx.stop_propagation(); return; }
    if (key === "]") { run("my-agents.home:next"); cx.stop_propagation(); return; }
    if (key === "?") { openOverlay({ mod: "keys-help", kind: "dialog", width: 760, height: 0.86, props: { context: "tasks" } }); cx.stop_propagation(); return; }
    const list = this.flat();
    const i = list[Math.min(this.sel, list.length - 1)];
    const link = i && this.links[i.id];
    const act = {
      j: () => { this.sel = Math.min(list.length - 1, this.sel + 1); },
      k: () => { this.sel = Math.max(0, this.sel - 1); },
      G: () => { this.sel = Math.max(0, list.length - 1); },
      g: () => { if (Date.now() - (this.lastG ?? 0) < 1000) { this.sel = 0; this.lastG = 0; } else this.lastG = Date.now(); },
      enter: () => i && exec("open", [this.url(i)]).catch(() => {}),
      o: () => i && exec("open", [this.url(i)]).catch(() => {}),
      s: () => i && this.start(i),
      m: () => i && this.pickState(i, cx),
      p: () => link?.prs?.[0] && this.openPr(link.prs[0]),
      w: () => link?.tree && this.openTree(link.tree),
      c: () => link?.sessions?.[0] && this.openSession(link.sessions[0]),
      R: () => this.refresh(cx),
    }[key];
    if (!act) return;
    cx.stop_propagation();
    act();
    this.reveal();
    cx.notify();
  }

  reveal() {
    // The list's children are the state groups: bring the chosen task's group into view.
    const idx = this.groupOf?.[this.sel];
    if (idx != null) this.scroll.scroll_to_item(idx);
  }

  chip(text, color, t, tip) {
    return div().flex_none().px(7).h(20).flex().items_center().rounded(10).bg(alpha(color, "1f")).text_size(11).text_color(color)
      .when(Boolean(tip), (e) => e.tooltip(tip)).child(text);
  }

  button(id, label, t, onClick, tip) {
    return div().id(id).flex_none().px(9).h(24).flex().items_center().rounded(6).border_1().border_color(t.border)
      .text_size(12).text_color(t.muted).cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .when(Boolean(tip), (e) => e.tooltip(tip))
      .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); cx.notify(); })
      .child(label);
  }

  stateColor(state, t) {
    if (/progress/i.test(state)) return t.working;
    if (/review|verify|test/i.test(state)) return t.accent ?? t.ansi4;
    if (/reopen|block/i.test(state)) return t.blocked;
    return t.muted;
  }

  // One task, always one line and the same height: the dot of its state, its ID, the
  // summary, its PRs and worktree; on the chosen one (or under the pointer) its actions
  // take the place of its age.
  row(i, n, on, t, now) {
    const link = this.links[i.id];
    const tags = (String(i.summary).match(/^(\s*\[[^\]]*\]\s*)+/) ?? [""])[0].trim();
    const hot = on || this.hovered === i.id;
    const act = (id, label, tip, fn) => div().id(id).flex_none().px(8).h(24).flex().items_center().gap(5).rounded(6)
      .text_size(12).text_color(t.muted).bg(alpha(t.foreground, "0a")).cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .tooltip(tip)
      .on_click((e, cx) => { cx.stop_propagation(); fn(cx, e); cx.notify(); })
      .child(label);
    // Rows sit inset in their card, rounded: the chosen one's fill never meets the card's edge.
    return h_flex().id(`tk-${i.id}`).h(40).px(12).rounded(8).gap(12).items_center().cursor_pointer()
      .when(on, (e) => e.bg(t.selected))
      .when(!on, (e) => e.hover((s) => s.bg(t.hover)))
      .on_hover((h, cx) => { this.hovered = h ? i.id : this.hovered === i.id ? null : this.hovered; cx.notify(); })
      .on_click((_e, cx) => { this.sel = n; this.handle.focus(); cx.notify(); })
      .child(div().flex_none().w(84).font_family("JetBrains Mono").text_size(11.5).text_color(t.dim).child(i.id))
      .child(div().flex_1().min_w(0).truncate().text_size(13.5).text_color(t.foreground).when(Boolean(tags), (e) => e.tooltip(`${tags} ${short(i.summary)}`)).child(short(i.summary)))
      .when(Boolean(i.type) && i.type !== "Task", (e) => e.child(this.chip(i.type, t.dim, t)))
      .when(Boolean(i.priority) && !/normal/i.test(i.priority), (e) => e.child(this.chip(i.priority, /critical|show|urgent|major|high/i.test(i.priority) ? t.blocked : t.muted, t)))
      // The same short chip everywhere; the session's name is in the tooltip.
      .children((link?.sessions ?? []).map((x) => div().id(`tk-se-${i.id}-${x.terminal}`).flex_none().px(7).h(20).flex().items_center().gap(4).rounded(10)
        .bg(alpha("#d97757", "26")).text_size(11).text_color("#d97757")
        .tooltip(`Claude session: ${x.name} · c`)
        .hover((s) => s.opacity(0.8))
        .on_click((_e, cx) => { cx.stop_propagation(); this.openSession(x); })
        .child(svg("mods/workspace-chrome/terminal.svg").size(11).flex_none())
        .child(div().child("Claude"))))
      .children((link?.prs ?? []).map((p) => {
        const c = p.state === "MERGED" ? (t.ansi5 ?? t.accent) : p.state === "CLOSED" ? t.dim : p.isDraft ? t.muted : t.ansi2;
        return div().id(`tk-pr-${i.id}-${p.number}`).flex_none().px(7).h(20).flex().items_center().gap(4).rounded(10).bg(alpha(c, "1f")).text_size(11).text_color(c)
          .tooltip(`${p.title}\n${p.repo} · ${p.state.toLowerCase()}${p.isDraft ? " · draft" : ""} · p`)
          .hover((s) => s.opacity(0.8))
          .on_click((_e, cx) => { cx.stop_propagation(); this.openPr(p); })
          .child(svg("mods/workspace-chrome/git-compare.svg").size(11).text_color(c))
          .child(`#${p.number}`);
      }))
      .when(Boolean(link?.tree), (e) => e.child(div().id(`tk-wt-${i.id}`).flex_none().px(7).h(20).flex().items_center().gap(4).rounded(10).bg(alpha(t.muted, "1a")).text_size(11).text_color(t.muted)
        .tooltip(`${link.tree.branch}\n${link.tree.path.replace(home(), "~")} · w`)
        .hover((s) => s.text_color(t.foreground))
        .on_click((_e, cx) => { cx.stop_propagation(); this.openTree(link.tree); })
        .child(svg("mods/workspace-chrome/git-branch.svg").size(11)).child("worktree")))
      // One fixed-width slot at the right: the age, or the actions on the chosen row, so the
      // chips before it never move.
      .child(h_flex().flex_none().w(196).gap(4).justify_end()
        .when(!hot, (e) => e.child(div().text_size(11).text_color(t.dim).child(ago(i.updated, now))))
        .when(hot, (e) => e
          .child(act(`tk-open-${i.id}`, "Open ↗", "Open in YouTrack · enter", () => exec("open", [this.url(i)]).catch(() => {})))
          .child(act(`tk-start-${i.id}`, "Start", "A new tab with the project's start-task skill · s", () => this.start(i)))
          .child(act(`tk-state-${i.id}`, "State ▾", "Change its state · m", (cx, e) => this.pickState(i, cx, e)))));
  }

  render(cx) {
    const t = theme();
    if (props()?.stateMenu) return this.stateMenu(t);
    const now = Date.now();
    this.focusedHere = this.handle.is_focused?.() ?? false;
    // A state picked in the popup.
    // Taken once and cleared, and only fresh: a pick left in shared state must not come back
    // on the next start as a state nobody sent.
    const req = shared("tasks.setState");
    if (req?.at && req.at !== this.lastReq && Date.now() - req.at < 15000) {
      this.lastReq = req.at;
      setShared("tasks.setState", null);
      const i = this.issues.find((x) => x.id === req.id);
      if (i && i.state !== req.name) cx.spawn(async (cx) => this.setState(i, req.name, req.type, cx));
    }
    // Herdr moving its focus onto this pane gives it the keyboard (as the review dashboard).
    const f = focused(), want = shared(FOCUS_KEY);
    if (f?.pane && want?.pane === f.pane && this.focusStamp !== want.at && panes().some((p) => p.pane === f.pane && p.mod === "tasks")) {
      this.focusStamp = want.at;
      const stamp = want.at;
      for (const ms of [0, 60, 150, 300, 600]) cx.timer.after(ms, (cx) => {
        if (this.focusStamp !== stamp || focused()?.pane !== want.pane) return;
        if (!this.handle.is_focused()) { this.handle.focus(); cx.notify(); }
      });
    }
    const groups = this.groups();
    const total = this.issues.length;
    this.sel = Math.min(this.sel, Math.max(0, total - 1));
    this.groupOf = [];
    let n = 0;
    // Each state: its name over a card of its tasks, the card as tall as they are.
    const blocks = groups.map((g, gi) => {
      const c = this.stateColor(g.state, t);
      const rows = g.list.map((i, k) => {
        this.groupOf[n] = gi;
        const r = this.row(i, n, this.focusedHere && n === this.sel, t, now);
        n++;
        return k === 0 ? r : v_flex().child(div().mx(12).my(2).h(1).bg(alpha(t.foreground, "0c"))).child(r);
      });
      return v_flex().flex_none().w_full().gap(8).when(gi > 0, (e) => e.pt(18))
        .child(h_flex().px(4).gap(8).items_center().text_size(11.5)
          .child(div().size(7).rounded(4).bg(c))
          .child(div().font_semibold().text_color(t.muted).child(g.state.toUpperCase()))
          .child(div().text_color(t.dim).child(String(g.list.length))))
        .child(v_flex().w_full().p(4).rounded(12).border_1().border_color(t.border).bg(cardBg(t)).children(rows));
    });
    const note = this.note && now - this.note.at < 4000 ? this.note.text : null;
    if (note) cx.timer.after(4100, (cx) => cx.notify());
    const keys = [["j/k", "task"], ["enter", "open"], ["s", "start in Claude"], ["m", "state"], ["c", "its session"], ["p", "PR"], ["w", "worktree"], ["R", "refresh"], ["[ ]", "dashboards"], ["?", "all keys"]];
    return v_flex().id("tk-root").size_full().min_h(0).when(!glassy(t), (e) => e.bg(t.background)).text_color(t.foreground).text_size(13)
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.onKey(e, cx))
      .on_mouse_down("left", (_e, cx) => { this.handle.focus(); cx.notify(); })
      .child(v_flex().w_full().flex_1().min_h(0).max_w(1100).mx_auto().px(28).pt(24).pb(16)
        .child(h_flex().gap(12).items_center().mb(18)
          .child(v_flex().flex_1().gap(4)
            .child(div().text_size(22).font_semibold().child("Tasks"))
            .child(div().text_size(12.5).text_color(note ? t.ansi2 : t.dim).child(note
              ?? `${total} on you${groups.length ? ` · ${groups.map((g) => `${g.list.length} ${g.state.toLowerCase()}`).join(" · ")}` : ""}${this.at ? ` · updated ${ago(this.at, now)} ago` : ""}`)))
          .child(this.loading
            ? svg("mods/workspace-chrome/spinner.svg").size(16).text_color(t.dim).spin(900)
            : this.button("tk-refresh", "↻ Refresh", t, (cx) => this.refresh(cx))))
        .when(Boolean(this.error), (e) => e.child(div().mb(14).px(12).py(8).rounded(8).bg(alpha(t.blocked, "1f")).text_color(t.blocked).text_size(12.5).child(this.error)))
        .child(v_flex().id("tk-list").flex_1().min_h(0).overflow_y_scrollbar().track_scroll(this.scroll)
          .when(!total, (e) => e.child(div().py(40).w_full().flex().justify_center().text_size(14).text_color(t.muted).child(this.loading ? "Loading…" : "Nothing on you")))
          .children(blocks))
        .child(h_flex().mt(14).gap(14).text_size(11).text_color(t.dim)
          .when(!this.focusedHere, (e) => e.child(div().child("Click here for keys")))
          .when(this.focusedHere, (e) => e.children(keys.map(([k, what]) => h_flex().gap(5).child(div().px(4).rounded(3).bg(t.raised).text_color(t.muted).child(k)).child(div().child(what)))))));
  }
}
