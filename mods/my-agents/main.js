// Agents in grouped or priority views; parents take their most urgent sub-agent's place.
// A viewed done agent stays in Done until left.

import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, ScrollHandle } from "gpui-base";
import { agents, terminals, panes, focused, spaces, run, theme, shared, setShared, setAgentOrder, openOverlay, closeOverlay, props, window, layout, nextCommand, home, readTextFile, exec, appHome, hc, machines, keys } from "herdr";
// my-menu's metrics (a mod can't import another's file; keep these in step with my-menu's
// MENU_* constants): item 31, separator 9 before a ".close" item, padding 5 and frame 1 a side.
function menuHeight(list) {
  const seps = list.filter((it, i) => i > 0 && String(it[1]).endsWith(".close")).length;
  return 2 * (5 + 1) + list.length * 31 + seps * 9;
}
// The space menu's metrics (my-menu's items tab with a title): padding 4 + frame 1 a side,
// title 26, items 30, separators 9. Items hidden by their git check are left out.
function spaceMenuHeight(list, title = true) {
  const seps = list.filter((it) => it[3]?.sep).length;
  return 2 * (4 + 1) + (title ? 26 : 0) + list.length * 30 + seps * 9;
}
// Every space has one colour, a slot 1..6 of the theme's ANSI colours (1-4 mean status in
// the sidebar, so they are left out). The slot is the space's for good: given the first time
// it is seen (the lowest free one), changed only by Color…. my-agents is the only writer;
// it mirrors the map to shared "space.colors" for my-spaces and the menus.
const SLOT_KEYS = ["ansi5", "ansi6", "ansi9", "ansi12", "ansi11", "ansi10"];
// Slots 7..18: more hues for Color… (fixed, chosen to sit well on a dark chrome); a new space
// still gets one of the first six.
const SLOT_EXTRA = ["#f5a576", "#f7c66b", "#cde77f", "#86d993", "#6fd3e8", "#8fb4ff", "#a99bff", "#e0a3f5", "#f59ac8", "#e8b4a0", "#c9b59a", "#a8b3c2"];
const SLOT_COUNT = 6 + SLOT_EXTRA.length;
const SKIP = (w) => w.name === "~" || ["home", "review"].includes(w.name.toLowerCase());
function keepSlots(sp) {
  let map;
  try { map = JSON.parse(localStorage.getItem("spaceColors") ?? "{}") ?? {}; } catch { map = {}; }
  let changed = false;
  for (const [id, n] of Object.entries(map)) if (!Number.isInteger(n) || n < 1 || n > SLOT_COUNT) { delete map[id]; changed = true; }
  const live = sp.filter((w) => !SKIP(w));
  for (const w of live) {
    if (map[w.id]) continue;
    const uses = (n) => live.filter((x) => map[x.id] === n).length;
    map[w.id] = [1, 2, 3, 4, 5, 6].reduce((best, n) => (uses(n) < uses(best) ? n : best));
    changed = true;
  }
  if (machines().every((m) => m.layout === "ready")) {
    const ids = new Set(sp.map((w) => w.id));
    for (const id of Object.keys(map)) if (!ids.has(id)) { delete map[id]; changed = true; }
  }
  if (changed) { try { localStorage.setItem("spaceColors", JSON.stringify(map)); } catch {} }
  if (JSON.stringify(shared("space.colors") ?? {}) !== JSON.stringify(map)) setShared("space.colors", map);
  return map;
}
function mixHex(a, b, p) {
  const ch = (h, i) => parseInt(String(h).slice(1 + 2 * i, 3 + 2 * i), 16) || 0;
  return "#" + [0, 1, 2].map((i) => Math.round(p * ch(a, i) + (1 - p) * ch(b, i)).toString(16).padStart(2, "0")).join("");
}
const mixCache = {};
// A slot's two colours: hi (the ANSI colour) and line (hi mixed 60% into the chrome).
function slotColors(t, slot) {
  const n = slot ?? 1;
  const hi = n > 6 ? SLOT_EXTRA[n - 7] : t[SLOT_KEYS[n - 1]] ?? t.muted;
  const key = `${t.chrome}${hi}`;
  return { hi, line: (mixCache[key] ??= mixHex(hi, t.chrome, 0.6)) };
}
// Which repo lives in which folder (local.json "worktreeRepos"), to join sessions to PRs.
const LOCAL = readTextFile(`${appHome()}/local.json`)
  .then((t) => { try { return JSON.parse(t ?? "{}") ?? {}; } catch { return {}; } })
  .catch(() => ({}));
let REPO_DIRS = [];
LOCAL.then((l) => { REPO_DIRS = (l.worktreeRepos ?? []).filter((r) => r.gh && r.dir).map((r) => ({ id: r.id, gh: r.gh, dir: String(r.dir).replace(/^~(?=\/|$)/, home()).replace(/\/+$/, "") })); });

// The space a repo's work belongs in: one whose folder is in the repo, else one named after it.
function spaceForRepo(repo, sp) {
  const r = REPO_DIRS.find((x) => x.gh === repo);
  if (!r) return null;
  // Named after the repo first (spaces' folders are often just where they were made); never
  // Home or the review space, which hold no work rows.
  const ok = sp.filter((w) => !["home", "review"].includes(w.name.toLowerCase()));
  return ok.find((w) => w.name.toLowerCase() === String(r.id ?? "").toLowerCase())
    ?? ok.find((w) => w.folder && (w.folder === r.dir || w.folder.startsWith(`${r.dir}/`))) ?? null;
}

// The PR view in front within its tab: a review agent split beside it may hold the zoom.
function showPrPane(tabId) {
  const ps = panes().filter((p) => p.tab === tabId);
  const view = ps.find((p) => p.mod === "pr-diff");
  if (!view) return;
  const zoomed = ps.find((p) => p.zoomed);
  if (zoomed && zoomed.pane !== view.pane) { run("pane.zoom", { pane: zoomed.pane }); run("pane.zoom", { pane: view.pane }); }
  run("pane.focus", { pane: view.pane });
}

// Claude on a PR's branch, in a new tab of the space it belongs in: in the worktree that has the
// branch out, else in the repo, asked to check it out (a worktree in a bare repo) and wait.
// A PR's view as a tab of the given space (the space of the session working on it): its tab
// there if open, else a new one.
function openPrView(p, spaceId) {
  const sp = spaces().find((x) => x.id === spaceId);
  if (!sp) { setShared("review.open", { repository: p.repository, number: p.number, url: p.url, title: p.title, at: Date.now() }); run("review-prs.open"); return; }
  const name = `#${p.number}`;
  const isView = (tb) => panes().some((q) => q.tab === tb.id && q.mod === "pr-diff") && tb.name === name;
  let tab = sp.tabs.find(isView);
  if (!tab) {
    run("tab.new", { space: sp.id, name, mod: "pr-diff", props: { repo: p.repo, number: p.number, url: p.url } });
    tab = spaces().find((x) => x.id === sp.id)?.tabs.find((tb) => tb.name === name);
  }
  run("space.select", { id: sp.id });
  if (tab) { run("tab.select", { id: tab.id }); showPrPane(tab.id); }
}

async function startOnBranch(pr, space) {
  const r = REPO_DIRS.find((x) => x.gh === pr.repo);
  if (!r) return;
  let folder = r.dir, has = false;
  const wt = await exec("git", ["-C", r.dir, "worktree", "list", "--porcelain"]).catch(() => null);
  if (wt?.code === 0) {
    let path = null;
    for (const line of wt.stdout.split("\n")) {
      if (line.startsWith("worktree ")) path = line.slice(9);
      if (line === `branch refs/heads/${pr.headRefName}` && path) { folder = path; has = true; break; }
    }
  }
  const task = has
    ? `This is the worktree of my PR ${pr.url} (branch ${pr.headRefName}). Look at where it stands and wait for me.`
    : `Check out branch ${pr.headRefName} of my PR ${pr.url} (in a new worktree if this folder is a bare repo container), then wait for me.`;
  const q = (x) => `'${String(x).replace(/'/g, `'\\''`)}'`;
  run("tab.new", { ...(space ? { space: space.id } : {}), name: pr.headRefName, folder,
    argv: ["/bin/zsh", "-lc", `cd ${q(folder)} && exec claude ${q(task)}`] });
}

// Your PRs (review-prs publishes them in "review.own") joined to the Claude sessions working
// on them: the session's own folder (the session-bridge file's cwd: Claude's, not the
// terminal's, which stays where it started) is in the PR's repo and its branch is the PR's
// head. A PR in a stack brings the stack's other PRs of yours with it, base first.
const branchCache = {};
async function branchOf(dir) {
  const c = branchCache[dir];
  if (c && Date.now() - c.at < 30000) return c.branch;
  const r = await exec("git", ["-C", dir, "rev-parse", "--abbrev-ref", "HEAD"]).catch(() => null);
  const branch = r?.code === 0 ? r.stdout.trim() : null;
  branchCache[dir] = { branch: branch && branch !== "HEAD" ? branch : null, at: Date.now() };
  return branchCache[dir].branch;
}
// What a session made: the PRs its own PR-creating commands printed and the branches its
// commands created or pushed (owns.py reads its transcript, from where it last stopped).
const ownsCache = {};
async function ownsOf(transcript) {
  const c = ownsCache[transcript] ?? { size: 0, prs: new Set(), branches: new Set() };
  const size = Number((await exec("stat", ["-f", "%z", transcript]).catch(() => null))?.stdout ?? 0);
  if (size > c.size) {
    const r = await exec("python3", ["-I", `${appHome()}/mods/my-agents/owns.py`, transcript, String(c.size)]).catch(() => null);
    try {
      const got = JSON.parse(r?.stdout ?? "null");
      if (got) {
        for (const k of got.prs) c.prs.add(k);
        for (const b of got.branches) if (!["origin", "HEAD", "master", "main"].includes(b)) c.branches.add(b);
        c.size = got.size;
      }
    } catch {}
  }
  ownsCache[transcript] = c;
  return c;
}

// The branches a repo has on its remote (git ls-remote), kept a minute.
const remoteCache = {};
async function remoteBranches(repoDir) {
  const c = remoteCache[repoDir];
  if (c && Date.now() - c.at < 60000) return c.set;
  const r = await exec("git", ["-C", repoDir, "ls-remote", "--heads", "origin"]).catch(() => null);
  const set = new Set((r?.code === 0 ? r.stdout : "").split("\n").map((l) => l.split("refs/heads/")[1]).filter(Boolean));
  remoteCache[repoDir] = { set: r?.code === 0 ? set : (c?.set ?? set), at: Date.now() };
  return remoteCache[repoDir].set;
}

// Your PRs (review-prs publishes them in "review.own") go to the session that made them, for
// as long as it lives and the PR is open: a PR its own command opened, else a PR on a branch it
// created or pushed, else the branch its folder has out. One session can hold many PRs; a
// stack's other PRs of yours come along.
async function joinPrs(list) {
  const own = shared("review.own")?.prs ?? [];
  const out = new Map();
  if (!own.length) return out;
  const best = new Map(); // "repo#n" -> { address, score }
  // Branches a session made and pushed that have no PR yet (and never had one: a closed or
  // merged PR's branch does not count).
  const done = new Set(shared("review.own")?.closedBranches ?? []);
  const loose = new Map(); // address -> [{ repo, branch }]
  for (const a of list) {
    if (a.app !== "claude-code" || a.address.includes("/")) continue;
    let b = null;
    try { b = JSON.parse((await readTextFile(`${home()}/.claude/state/session/${a.address}.json`)) ?? "null"); } catch {}
    if (!b?.cwd) continue;
    const made = b.transcript ? await ownsOf(b.transcript) : null;
    const here = await branchOf(b.cwd);
    const rd = REPO_DIRS.find((x) => b.cwd === x.dir || b.cwd.startsWith(`${x.dir}/`));
    if (rd && made?.branches.size) {
      const remote = await remoteBranches(rd.dir);
      const withPr = new Set(own.filter((p) => p.repo === rd.gh).map((p) => p.headRefName));
      const bare = [...made.branches].filter((br) => remote.has(br) && !withPr.has(br) && !done.has(`${rd.gh}:${br}`));
      if (bare.length) loose.set(a.address, bare.map((branch) => ({ repo: rd.gh, branch })));
    }
    (globalThis.__branchHere ??= {})[a.address] = here;
    for (const p of own) {
      const k = `${p.repo}#${p.number}`;
      const score = made?.prs.has(k) ? 3 : made?.branches.has(p.headRefName) ? 2 : here && here === p.headRefName ? 1 : 0;
      if (!score) continue;
      if (!best.has(k) || best.get(k).score < score) best.set(k, { address: a.address, score });
    }
  }
  for (const [address, branches] of loose) out.set(address, { prs: [], branches, repo: branches[0].repo });
  for (const [k, { address }] of best) {
    const pr = own.find((p) => `${p.repo}#${p.number}` === k);
    const cur = out.get(address) ?? { prs: [], branches: [], repo: pr.repo };
    cur.prs.push(pr);
    out.set(address, cur);
  }
  for (const v of out.values()) {
    for (const p of [...v.prs]) if (p.stack) for (const q of own) if (q.stack?.root === p.stack.root && !v.prs.includes(q)) v.prs.push(q);
    // Stacks together, base first; newest work first otherwise.
    v.prs.sort((x, y) => {
      const rx = x.stack?.root ?? `${x.repo}#${x.number}`, ry = y.stack?.root ?? `${y.repo}#${y.number}`;
      if (rx === ry) return (x.stack?.at ?? 0) - (y.stack?.at ?? 0);
      return Date.parse(y.updated) - Date.parse(x.updated);
    });
    v.branches ??= [];
    v.pr = v.prs[0] ?? null;
    v.branch = v.prs.length === 1 && !v.branches.length ? v.pr.headRefName : null;
  }
  return out;
}

const alpha = (c, a) => ((c ?? "").length === 9 ? c.slice(0, 7) : c ?? "#888888") + a;

// Moves a tab to another space (the tab menu asks through shared "tab.move"). Herdr has no
// command for it: each terminal leaves its pane (terminal.park, the empty tab goes) and comes
// back in the other space (terminal.keep: the first as a new tab, the rest split beside it),
// then the new tab gets the old name. Mod panes stay behind (the steps pane opens again).
// The Home space: the three dashboards as tabs, always loaded (Overview, Review, Worktrees).
// "my-agents.home" goes there (to the tab you left it on), "home:<id>" to one dashboard,
// "home:next" / "home:prev" step through them. A missing space or tab is made again.
const HOME = [["agents", "Agents", "pregled"], ["review", "Review", "review-dashboard"], ["tasks", "Tasks", "tasks"], ["worktrees", "Worktrees", "my-worktrees"], ["stats", "Stats", "stats"], ["news", "News", "news"]];
// my-new's popup, tall enough for its spaces and the agents it last saw installed.
function openNewMenu(kind = "popup") {
  const n = spaces().filter((w) => !SKIP(w)).length;
  // One agent row (Claude Code only) and one row under it (New space).
  openOverlay({ mod: "my-new", kind, width: 260, height: Math.min(640, 10 + 22 + 28 * n + 11 + 31 + 31 + 11 + 31) });
}
function homeSpace() {
  return spaces().find((s) => s.name.toLowerCase() === "home") ?? null;
}
function homeTabOf(space, mod) {
  return space?.tabs.find((tb) => panes().some((p) => p.tab === tb.id && p.mod === mod)) ?? null;
}
// Made one step at a time (given in one moment, the commands trip over each other); then
// `done` runs with the space.
function ensureHome(cx, done) {
  let space = homeSpace();
  const steps = [];
  let spare = null;
  if (!space) {
    steps.push(() => run("space.new", { name: "Home", folder: home() }));
    steps.push(() => { space = homeSpace(); spare = space?.tabs[0]?.id ?? null; });
  }
  HOME.forEach(([, name, mod]) => steps.push(() => {
    space = homeSpace();
    if (space && !homeTabOf(space, mod)) run("tab.new", { space: space.id, name, mod });
  }));
  HOME.forEach(([, name, mod], i) => steps.push(() => {
    const tab = homeTabOf(homeSpace(), mod);
    if (tab && tab.index !== i + 1) run("tab.move", { id: tab.id, index: i + 1 });
    if (tab && tab.name !== name) run("tab.rename", { id: tab.id, name });
  }));
  steps.push(() => { if (spare && homeSpace()?.tabs.some((tb) => tb.id === spare)) run("tab.close", { id: spare }); });
  steps.push(() => done(homeSpace()));
  // Nothing to make: straight on.
  if (space && HOME.every(([, name, mod], i) => { const tb = homeTabOf(space, mod); return tb?.index === i + 1 && tb.name === name; })) return done(space);
  steps.forEach((f, i) => cx.timer.after(i * 250, () => f()));
}
// The dashboard shown gets the keyboard at once: its pane is focused and it is told to take
// focus (each listens for "<mod>.focus").
function focusHome(mod) {
  const tab = homeTabOf(homeSpace(), mod);
  const pane = tab && panes().find((p) => p.tab === tab.id && p.mod === mod);
  if (pane) run("pane.focus", { pane: pane.pane });
  run(`${mod}.focus`);
}
function goHome(which, cx) {
  ensureHome(cx, (space) => {
    if (!space) return;
    run("space.select", { id: space.id });
    const at = HOME.findIndex(([, , mod]) => homeTabOf(space, mod)?.active);
    const idx = !which ? Math.max(0, at)
      : which === "next" ? (Math.max(0, at) + 1) % HOME.length
      : which === "prev" ? (Math.max(0, at) + HOME.length - 1) % HOME.length
      : HOME.findIndex(([id]) => id === which || (which === "overview" && id === "agents"));
    if (idx < 0) return;
    const mod = HOME[idx][2];
    const tab = homeTabOf(space, mod);
    if (tab && !tab.active) cx.timer.after(150, () => run("tab.select", { id: tab.id }));
    cx.timer.after(350, () => focusHome(mod));
  });
}

function moveTab(cx) {
  const req = shared("tab.move");
  if (!req?.id || !req.space || Date.now() - (req.at ?? 0) > 10000) return;
  setShared("tab.move", null);
  const tab = spaces().flatMap((s) => s.tabs).find((x) => x.id === req.id);
  const terms = panes().filter((p) => p.tab === req.id && p.terminal).map((p) => p.terminal);
  if (!tab || !terms.length) return;
  // One step at a time: given in the same moment, the commands trip over each other.
  for (const t of terms) run("terminal.park", { terminal: t });
  cx.timer.after(250, () => run("space.select", { id: req.space }));
  terms.forEach((t, i) => cx.timer.after(500 + i * 250, () => run("terminal.keep", i === 0 ? { terminal: t } : { terminal: t, place: "right" })));
  if (!tab.named) return;
  // The new tab shows up a moment later: then it takes the name back.
  for (const ms of [900, 1500, 2500]) cx.timer.after(ms + terms.length * 250, () => {
    const now = panes().find((p) => p.terminal === terms[0]);
    const nt = now && spaces().flatMap((s) => s.tabs).find((x) => x.id === now.tab);
    if (nt && nt.name !== tab.name) run("tab.rename", { id: nt.id, name: tab.name });
  });
}

// One pane of a tab at a time: show this pane (its tab comes up), zoomed when the
// tab has others, so a review agent and its PR take turns on the whole tab.
function showPane(paneId) {
  const me = panes().find((p) => p.pane === paneId);
  if (!me) return;
  const ps = panes().filter((p) => p.tab === me.tab);
  const zoomed = ps.find((p) => p.zoomed);
  run("pane.focus", { pane: paneId });
  // A tab with a Claude reader is one view (the reader over its prompt): never zoom one half,
  // and undo a zoom left behind.
  if (ps.some((p) => (p.mod === "claude-reader" || p.mod === "claude-steps"))) {
    if (zoomed) run("pane.zoom", { pane: zoomed.pane });
    return;
  }
  if (ps.length < 2 || zoomed?.pane === paneId) return;
  if (zoomed) run("pane.zoom", { pane: zoomed.pane });
  run("pane.zoom", { pane: paneId });
}

// The PR pane (pr-diff) sharing an agent's tab, if it has one.
const prPaneOf = (a) => panes().find((p) => p.tab === a.tab && p.mod === "pr-diff") ?? null;

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The sidebar's rail goes by its width, not a flag: dragging its edge narrows it too.
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

// To the rail (on macOS wide enough for the traffic lights), or back to the width it had.
function toggleSidebar() {
  const width = find(layout(), "sidebar")?.size?.px;
  if (!narrow()) setShared("sidebar.width", width);
  // Mods edited before the rail went by width still read the flag.
  setShared("sidebar.collapsed", !narrow());
  run("layout.resize", { id: "sidebar", px: narrow() ? (shared("sidebar.width") ?? 268) : window()?.platform === "macos" ? 76 : 44 });
}

const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}]+/u, "").trim();

function leadPanes(all) {
  const leads = new Map();
  for (const p of all) {
    if (!p.terminal) continue;
    const current = leads.get(p.tab);
    // First agent, else first focused terminal, else first terminal in the tab.
    if (!current || (!current.program?.agent && (p.program?.agent || (!current.focused && p.focused)))) leads.set(p.tab, p);
  }
  return leads;
}

function title(tab, l) {
  const prog = l?.program?.name;
  const live = clean(l?.title);
  const telling = live && live !== prog && !/^[~/]|^[A-Za-z]:\\/.test(live) && !live.includes("@") && live.toLowerCase() !== l?.program?.key;
  return (tab.name === prog || !tab.named) && telling ? live : tab.name;
}
const RANK = { blocked: 4, done: 3, working: 2, idle: 1 };
// A sub-agent without a pane isn't in agents(): its raw word, error counting as
// blocked. It's never done: it reports to its parent, and the parent's done is the news.
const kidStatus = (k, listed) => {
  const s = listed.get(k.address) ?? k.status;
  return s === "error" ? "blocked" : s === "done" ? "idle" : s;
};
const SORTS = [
  { id: "priority", label: "Priority", icon: "clock" },
  { id: "grouped", label: "Grouped by space", icon: "layers" },
];
const sortOf = () => SORTS.find((s) => s.id === shared("agents.sort")) ?? SORTS[0];
const SECTION = { 4: "Needs you", 3: "Done", 2: "Working", 1: "Idle" };
const SECTION_STATUS = { 4: "blocked", 3: "done", 2: "working" };

function duration(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

// The agent's icon from the app's program table: a one-color glyph or a picture.
function icon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

// The steps pane (what Claude is doing: state, this turn's steps, your messages) to the right
// of the focused tab's Claude terminal; again closes it. Keys stay in the terminal.
// Tabs where the steps pane was closed by hand: it is not opened there again on its own.
const stepsHidden = new Set(JSON.parse(localStorage.getItem("stepsHidden") ?? "[]"));
const keepHidden = () => localStorage.setItem("stepsHidden", JSON.stringify([...stepsHidden].slice(-200)));

// The Session panel to the right of a Claude terminal, a third of the width: a split is half
// and half, so the terminal's border then moves right by a sixth of the tab's width.
function splitSteps(term) {
  run("pane.split", { direction: "right", pane: term.pane, mod: "claude-steps", props: { terminal: term.terminal, part: "side" } });
  const vw = globalThis.window?.viewport_size?.()?.width ?? 0;
  const side = find(layout(), "sidebar");
  const tabW = vw - (side && !side.hidden ? (side.size?.px ?? 0) : 0);
  // Resized once the new pane is there (see afterDraw): Herdr makes it a moment after.
  if (tabW > 300) globalThis.__stepsResize = { pane: term.pane, tab: term.tab, px: Math.round(tabW / 6), at: Date.now() };
}
function toggleSteps() {
  const f = focused();
  if (!f) return;
  const open = panes().filter((q) => q.tab === f.tab && q.mod === "claude-steps");
  if (open.length) { for (const q of open) run("pane.close", { pane: q.pane }); stepsHidden.add(f.tab); keepHidden(); return; }
  stepsHidden.delete(f.tab); keepHidden();
  const term = f.app === "claude-code" ? f : panes().find((q) => q.tab === f.tab && q.app === "claude-code");
  if (!term?.terminal) return;
  splitSteps(term);
  run("pane.focus", { pane: term.pane });
}

// The steps pane opens on its own beside a Claude terminal in the tab you are in: only a tab
// of plain terminals (a PR's tab with its diff keeps its own layout), not zoomed, and not one
// where you closed it. The focus goes back where it was.
const stepsSeen = new Set();
function autoSteps() {
  // A steps pane that went away (its close button, cmd-shift-w) counts as closed by hand.
  const withSteps = new Set(panes().filter((q) => q.mod === "claude-steps").map((q) => q.tab));
  for (const tab of stepsSeen) if (!withSteps.has(tab)) { stepsSeen.delete(tab); stepsHidden.add(tab); keepHidden(); }
  for (const tab of withSteps) stepsSeen.add(tab);
  const f = focused();
  if (!f?.tab || stepsHidden.has(f.tab)) return;
  const here = panes().filter((q) => q.tab === f.tab);
  if (here.some((q) => q.mod) || here.some((q) => q.zoomed)) return;
  const term = here.find((q) => q.app === "claude-code" && q.terminal);
  if (!term) return;
  splitSteps(term);
  run("pane.focus", { pane: f.pane ?? term.pane });
}

export default class Agents extends View {
  init(_props, cx) {
    if (props()?.sortMenu) return;
    // keys.json binds cmd-shift-s to "my-agents.steps": this panel is always shown, so it can
    // open the Claude steps pane beside the focused Claude terminal, or close it again.
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "steps") toggleSteps();
        if (c === "movetab") moveTab(cx);
        if (c === "home") goHome(null, cx);
        // cmd-t: the + menu centred (a click on + opens it at the pointer) (which space, then a terminal, Claude or a new space).
        if (c === "new") openNewMenu("dialog");
        // cmd-n: a new space, named and coloured first (my-new-space).
        if (c === "newspace") openOverlay({ mod: "my-new-space", kind: "dialog", width: 380, height: 320 });
        // cmd-shift-b: the keyboard to this list, and back to where it was.
        if (c === "focus") this.toggleFocus(cx);
        if (c === "menuact") this.menuAct(cx);
        if (c === "asleep") { this.folded.has("asleep") ? this.folded.delete("asleep") : this.folded.add("asleep"); this.saveFolded(); }
        if (c.startsWith("home:")) goHome(c.slice(5), cx);
        // "my-agents.movetab:<tab id>:<space id>": the same move without the menu.
        if (c.startsWith("movetab:")) { const [, id, space] = c.split(":"); setShared("tab.move", { id, space, at: Date.now() }); moveTab(cx); }
        cx.notify();
      }
    });
    // autoSteps and the tab bar follow Herdr's live data: they run after a draw (see render),
    // which Herdr does whenever spaces, panes, agents or focus change. No timer for them.
    this.folded = new Set(JSON.parse(localStorage.getItem("folded") ?? "[]"));
    // Sessions woken from Asleep: address -> when; awake for a day, then asleep again if idle.
    try { this.woken = JSON.parse(localStorage.getItem("woken") ?? "{}") ?? {}; } catch { this.woken = {}; }
    try { this.serversOpen = localStorage.getItem("serversOpen") === "1"; } catch { this.serversOpen = false; }
    // The critter's frames, where Herdr looks for icons (a new file in the linked mod is not seen until restart).
    // Sidebar A's icons, at 18 and 14 (two files each: svg() can't set the stroke).
    for (const n of ["plus", "server", "search", "settings", "agents", "compare", "tasks", "branch", "stats", "news"]) exec("cp", ["-n", `${appHome()}/mods/my-agents/sb/18/${n}.svg`, `${appHome()}/icons/sb18-${n}.svg`]).catch(() => {});
    for (const n of ["plus", "chev-d", "chev-r", "chev-u", "refresh", "pr", "x", "check"]) exec("cp", ["-n", `${appHome()}/mods/my-agents/sb/14/${n}.svg`, `${appHome()}/icons/sb14-${n}.svg`]).catch(() => {});
    for (const n of ["home-agents", "home-tasks", "home-stats", "home-news"]) exec("cp", ["-n", `${appHome()}/mods/my-agents/${n}.svg`, `${appHome()}/icons/my-agents-${n}.svg`]).catch(() => {});
    for (const n of ["work-a", "cheer", "wave", "arm-up", "arm-out", "nap"]) exec("cp", ["-n", `${appHome()}/mods/my-agents/crab-${n}.svg`, `${appHome()}/icons/my-agents-crab-${n}.svg`]).catch(() => {});
    this.pressed = null;
    this.over = null;
    // Each agent's last state and when it changed (ms), kept across restarts.
    this.changed = JSON.parse(localStorage.getItem("changed") ?? "{}");
    this.pendingPins = JSON.parse(localStorage.getItem("pins") ?? "[]");
    if (!this.pendingPins.length) localStorage.removeItem("pins");
    this.migratingPins = new Set();
    // The ages tick, while the window is seen.
    cx.timer.every(30000, (cx) => { if (window()?.visible !== false) cx.notify(); });
    // How many drafts each review agent has written (review-drafts keeps them as JSON).
    this.drafts = {};
    // Drafts are files the agents write: read when a review agent changes state (see render),
    // and every 15 s while the window is seen as a fallback.
    cx.timer.every(15000, (cx) => { if (window()?.visible !== false) this.loadDrafts(cx); });
    // One name per session: tab, header, sidebar and Claude's own (see syncNames).
    this.autoNames = JSON.parse(localStorage.getItem("autoNames") ?? "{}");
    this.seenTabs = {};
    this.askedNames = {};
    // Names: on any change of tabs, agents or names (see render), and every 6 s for Claude's own
    // name (a file), while the window is seen.
    cx.timer.every(6000, (cx) => { if (window()?.visible !== false) { this.syncNames(cx); this.rejoin(cx); } });
    cx.timer.every(10000, (cx) => { if (window()?.visible !== false) this.scanServers(cx); });
    cx.timer.after(500, (cx) => this.scanServers(cx));
    // Renaming from the sidebar: a double-click on a row.
    this.renaming = null;
    this.nameInput = InputState.new({ placeholder: "Session name" });
    this.nameInput.on("submit", (_e, cx) => this.saveName(cx));
    this.nameInput.on("blur", (_e, cx) => { this.renaming = null; if (this.renameByKeys) { this.renameByKeys = false; this.handle.focus(); } cx.notify(); });
    this.handle = cx.focus_handle();
    this.cur = 0;
    this.listScroll = ScrollHandle.new();
  }

  loadDrafts(cx) {
    const recs = shared("pr-diff.agents") ?? {};
    const base = `${home()}/.claude/state/review`;
    cx.spawn(async (cx) => {
      const next = {};
      for (const [k, rec] of Object.entries(recs)) {
        const m = k.match(/^([^/]+)\/([^#]+)#(\d+)$/);
        if (!m || !rec?.tab) continue;
        const txt = await readTextFile(`${base}/${m[1]}-${m[2]}-${m[3]}.json`).catch(() => null);
        try { next[rec.tab] = JSON.parse(txt ?? "{}").drafts?.length ?? 0; } catch { next[rec.tab] = 0; }
      }
      if (JSON.stringify(next) === JSON.stringify(this.drafts)) return;
      this.drafts = next;
      cx.notify();
    });
  }

  saveFolded() {
    localStorage.setItem("folded", JSON.stringify([...this.folded].filter((id) => id.startsWith("sp-") || ["pinned", "asleep", "servers"].includes(id))));
  }

  // The review chip: where the review is; on an approved one under the pointer, Close.
  reviewChip(t, a, review, now) {
    const armed = this.closeArm?.address === a.address && now - this.closeArm.at < 3000;
    const closing = review.approved && (this.hovered === a.address || armed);
    const look = closing ? [armed ? "Close?" : "Close", armed ? t.blocked : t.muted] : review.look;
    return div().id(`ag-pr-${a.address}`).flex_none().w(70).h(18).flex().items_center().justify_center().rounded(5).text_size(10.5).font_semibold().cursor_pointer()
      .when(Boolean(look), (x) => x.bg(alpha(look[1], "26")).text_color(look[1]))
      .when(!look, (x) => x.border_1().border_color(t.border).text_color(t.dim))
      .hover((s) => s.opacity(0.85))
      .tooltip(closing ? (armed ? "Click again: ends the agent and closes its tab" : "Done with it: ends the agent and closes its tab") : `${review.tip} · click for the agent`)
      .on_click((_e, cx) => {
        cx.stop_propagation();
        if (!closing) { showPane(a.pane); return; }
        if (armed) { this.closeArm = null; this.closeReview(a, cx); }
        else { this.closeArm = { address: a.address, at: Date.now() }; cx.timer.after(3100, (cx) => cx.notify()); }
        cx.notify();
      })
      .child(closing && !armed
        ? h_flex().gap(4).items_center().child(svg("mods/workspace-chrome/x.svg").size(11)).child("Close")
        : look ? look[0] : "To review");
  }

  // One name for a Claude session, the same on its tab, its header, this list and in Claude:
  // the one you gave (renaming the tab, the header or the row here), else Claude's own (it
  // names a session after its first prompt). Yours goes to Claude too (/rename, through the
  // session-bridge mod). Only a tab that is the session's own (its terminal, the reader and
  // the steps pane beside it), not a review tab with its PR.
  syncNames(cx) {
    if (this.syncing) return;
    this.syncing = true;
    cx.spawn(async () => {
      try {
        const tabs = spaces().flatMap((sp) => sp.tabs);
        const ps = panes(), terms = terminals();
        // Claude that Herdr no longer recognises: after an update in place its process is named
        // after the version (2.1.322), so it reports no app. Its command line still says claude.
        this.quietClaude ??= new Set();
        this.argvAt ??= {};
        for (const p of ps) {
          if (!p.terminal || p.app || p.mod) continue;
          if (Date.now() - (this.argvAt[p.terminal] ?? 0) < 30000) continue;
          this.argvAt[p.terminal] = Date.now();
          const got = await hc(["get", p.terminal, "--json"]).catch(() => null);
          const fg = got?.code === 0 ? JSON.parse(got.stdout)?.foreground : null;
          const isClaude = /(^|\/)claude$/.test(fg?.argv?.[0] ?? "");
          if (isClaude !== this.quietClaude.has(p.terminal)) { isClaude ? this.quietClaude.add(p.terminal) : this.quietClaude.delete(p.terminal); cx.notify(); }
        }
        let dirty = false;
        for (const a of agents()) {
          if (a.app !== "claude-code" || !a.tab || a.address.includes("/")) continue;
          const tab = tabs.find((x) => x.id === a.tab);
          const here = ps.filter((p) => p.tab === a.tab);
          if (!tab || here.some((p) => p.mod && p.mod !== "claude-reader" && p.mod !== "claude-steps")) continue;
          if (here.filter((p) => p.app === "claude-code").length !== 1) continue;
          const label = terms.find((x) => x.address === a.address)?.labels?.["my.name"] || "";
          let bridge = null;
          try { bridge = JSON.parse((await readTextFile(`${home()}/.claude/state/session/${a.address}.json`)) ?? "null"); } catch {}
          // Claude's name counts when it chose one (or you gave it with /rename): "derived" is
          // only the folder and a number (torneo-36). Else the title Claude gives the terminal
          // for the work at hand, which the list showed already.
          const own = bridge?.sessionId ? { name: bridge.name, source: bridge.nameSource } : await this.claudeNameOf(a.address);
          const claude = own?.name && own.source !== "derived" ? own.name : "";
          const live = clean(here.find((p) => p.terminal === a.address)?.title);
          const titled = live && live !== a.program?.name && !/^[~/]|^[A-Za-z]:\\/.test(live) && !live.includes("@") ? live : "";
          const auto = this.autoNames[tab.id];
          const seen = this.seenTabs[tab.id];
          let user = label;
          // You renamed the tab (it changed, and not to a name this set): that is the name now.
          const tabRenamed = seen !== undefined && tab.name !== seen && tab.name !== auto;
          const tabOwn = tab.named && tab.name && tab.name !== auto && tab.name !== "Claude Code";
          if ((tabRenamed || (!label && seen === undefined && tabOwn)) && tab.name !== label) {
            user = tab.name;
            exec("hc", ["label", a.address, `my.name=${user}`]).catch(() => {});
          }
          const want = user || claude || titled;
          if (want && tab.name !== want) {
            run("tab.rename", { id: tab.id, name: want });
            this.autoNames[tab.id] = want;
            dirty = true;
          }
          this.seenTabs[tab.id] = want || tab.name;
          // Yours to Claude, once per name.
          if (user && own?.name && own.name !== user && this.askedNames[a.address] !== user) {
            this.askedNames[a.address] = user;
            exec("sh", ["-c", 'mkdir -p "$(dirname "$1")" && printf %s "$2" > "$1"', "sh",
              `${appHome()}/data/name/${a.address}.json`, JSON.stringify({ name: user, at: Date.now() })]).catch(() => {});
          }
        }
        if (dirty) localStorage.setItem("autoNames", JSON.stringify(this.autoNames));
      } finally { this.syncing = false; }
    });
  }

  // A session without the bridge yet (started before it): Claude's name from its session
  // file, found through the terminal's process. Looked up at most every 30 seconds.
  async claudeNameOf(t) {
    const c = (this.nameCache ??= {})[t];
    if (c && Date.now() - c.at < 30000) return c.name;
    let name = null, source = null;
    try {
      const got = await hc(["get", t, "--json"]);
      let pid = got.code === 0 ? JSON.parse(got.stdout)?.foreground?.pid : null;
      for (let i = 0; i < 6 && pid; i++) {
        const s = JSON.parse((await readTextFile(`${home()}/.claude/sessions/${pid}.json`)) ?? "null");
        if (s?.sessionId) { name = s.name ?? null; source = s.nameSource ?? null; break; }
        const up = await exec("ps", ["-o", "ppid=", "-p", String(pid)]);
        pid = Number(up.stdout.trim()) || null;
        if (pid <= 1) break;
      }
    } catch {}
    this.nameCache[t] = { name: { name, source }, at: Date.now() };
    return { name, source };
  }

  // In a space whose every tab is one Claude session (its terminal, maybe its reader and steps
  // pane), this list already shows each tab: the tab bar hides. It shows for Home's
  // dashboards, review tabs with their PR, plain terminals, and whenever the sidebar is hidden.
  tabBarWanted() {
    const lay = layout();
    if (find(lay, "sidebar")?.hidden) return true;
    const space = spaces().find((s) => s.active);
    if (!space) return true;
    const ps = panes();
    return !space.tabs.every((tb) => {
      const here = ps.filter((p) => p.tab === tb.id);
      return here.length > 0 && here.filter((p) => p.app === "claude-code").length === 1
        && here.every((p) => p.app === "claude-code" || p.mod === "claude-reader" || p.mod === "claude-steps");
    });
  }

  syncTabBar() {
    const bar = find(layout(), "tabs");
    if (!bar) return;
    const want = this.tabBarWanted();
    if (want === !bar.hidden) return;
    run(want ? "layout.show" : "layout.hide", { id: "tabs" });
  }

  // Sessions joined to your PRs, worked out off the draw (it reads files and asks git).
  // The dev servers listening here (servers.py), every 10 s while the window is seen.
  scanServers(cx) {
    if (this.scanning) return;
    this.scanning = true;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("python3", ["-I", `${appHome()}/mods/my-agents/servers.py`]);
        const got = JSON.parse(r.stdout || "null");
        const sig = (x) => JSON.stringify((x?.servers ?? []).map((v) => [v.port, v.pid, v.up, v.branch, v.terminal]));
        if (got && sig(got) !== sig(this.servers)) { this.servers = got; cx.notify(); }
        else if (got) this.servers = got;
      } catch {}
      this.scanning = false;
    });
  }

  rejoin(cx) {
    if (this.joining) return;
    this.joining = true;
    cx.spawn(async (cx) => {
      try {
        const next = await joinPrs(agents());
        // The join, for the Claude side panel (claude-steps): each session's PRs by key, and the
        // branches it pushed that have no PR yet.
        const published = Object.fromEntries([...next].map(([a, v]) => [a, { prs: v.prs.map((p) => `${p.repo}#${p.number}`), branches: v.branches }]));
        if (JSON.stringify(shared("agents.prs") ?? {}) !== JSON.stringify(published)) setShared("agents.prs", published);
        const sig = (m) => [...m].map(([k, v]) => `${k}:${v.prs.map((p) => p.number).join("+")}`).join(",");
        if (sig(next) !== sig(this.joined ?? new Map())) { this.joined = next; cx.notify(); }
        else this.joined = next;
      } finally { this.joining = false; }
    });
  }

  // A plain scroll area only reveals a child, so the middle is reached by revealing the right
  // neighbour: the row whose edge lands where the cursor's row would sit centred.
  centerCursor() {
    const h = this.rowH ?? [], gap = 0, top = 4;
    const at = this.cursorChild;
    if (at == null || at < 0 || !h.length) return;
    const y = (i) => top + h.slice(0, i).reduce((n, x) => n + (x ?? 0) + gap, 0);
    const view = this.listScroll.viewport_size().height, off = this.listScroll.offset().y;
    if (!view) return;
    const want = Math.max(0, y(at) + (h[at] ?? 0) / 2 - view / 2);
    if (want > off + 2) {
      let j = at;
      while (j < h.length - 1 && y(j) + (h[j] ?? 0) < want + view) j++;
      this.listScroll.scroll_to_item(j);
    } else if (want < off - 2) {
      let j = at;
      while (j > 0 && y(j) > want) j--;
      this.listScroll.scroll_to_item(j);
    }
  }

  // Back among the sessions for a day (then asleep again if it is still idle).
  wake(address, cx) {
    this.woken[address] = Date.now();
    for (const [k, at] of Object.entries(this.woken)) if (Date.now() - at > 2 * 86400000) delete this.woken[k];
    try { localStorage.setItem("woken", JSON.stringify(this.woken)); } catch {}
    cx?.notify();
  }

  // The space menu (my-menu's items tab with a title): at the pointer when there is one.
  openSpaceMenu(w, pos) {
    const t = theme();
    const slots = shared("space.colors") ?? {};
    const { hi } = slotColors(t, slots[w.id]);
    const id = `sp-${w.id}`;
    const empty = (this.spaceCounts?.[w.id] ?? 0) === 0;
    const folded = this.folded.has(id);
    const mod = "my-agents";
    const items = [
      empty ? ["Select", "space.select", { id: w.id }, { hint: "click" }]
        : [folded ? "Expand" : "Collapse", "act", { mod, do: "fold", space: w.id }, { hint: "click" }],
      ["Collapse the others", "act", { mod, do: "foldOthers", space: w.id }],
      [`New tab in ${w.name}`, "tab.new", { space: w.id }, { hintFor: "tab.new" }],
      ["Color…", "submenu", {}, { sep: true, grid: Array.from({ length: SLOT_COUNT }, (_, i) => ({ color: slotColors(t, i + 1).line, check: slots[w.id] === i + 1,
        act: { mod, do: "colour", space: w.id, slot: i + 1 } })) }],
      ["Rename space…", "space.rename", { id: w.id }],
      ["New worktree", "worktree", { space: w.id, action: "new" }, { sep: true, git: "repo" }],
      ["Open worktree", "worktree", { space: w.id, action: "open" }, { git: "repo" }],
      ["Remove worktree", "worktree", { space: w.id, action: "remove" }, { git: "linked" }],
      ["Close space", "space.close", { id: w.id }, { sep: true }],
    ];
    const at = pos ? { x: pos.x + 6, y: pos.y } : null;
    openOverlay({ mod: "my-menu", kind: "popup", width: 220, height: spaceMenuHeight(items), ...(at ? { at } : {}),
      props: { tab: "items", items, title: w.name.toUpperCase(), titleColor: hi, space: w.id, anchor: at } });
  }

  // A line let go: no move since the press folds or unfolds (an empty space is selected); a
  // drag from another space's line moves that space here; a session dragged here moves.
  lineUp(w, cx) {
    const was = this.pressed, moved = this.moved;
    if (this.dragAgent) { this.dropOn(w, cx); return; }
    this.pressed = null; this.over = null; this.moved = false;
    if (was && was !== w.id) {
      const i = spaces().findIndex((x) => x.id === w.id);
      if (i >= 0) run("space.move", { id: was, index: i + 1 });
    } else if (was === w.id && !moved) {
      if ((this.spaceCounts?.[w.id] ?? 0) === 0) run("space.select", { id: w.id });
      else this.toggleSpace(w.id);
    }
    cx.notify();
  }

  toggleSpace(spaceId) {
    const id = `sp-${spaceId}`;
    this.folded.has(id) ? this.folded.delete(id) : this.folded.add(id);
    this.saveFolded();
    this.flagFor = null;
  }

  // The pointer on a space's line: it widens and brightens at once; the flag after 250 ms.
  // Leaving: the flag goes 100 ms after the pointer has left both the line and the flag.
  lineHover(spaceId, child, on, cx) {
    if (on) {
      this.lineHot = spaceId;
      this.hoverLine = spaceId;
      this.flagChild = child;
      cx.timer.after(250, (cx) => { if (this.lineHot === spaceId && this.flagFor !== spaceId) { this.flagFor = spaceId; cx.notify(); } });
    } else if (this.lineHot === spaceId) {
      this.lineHot = null;
      cx.timer.after(100, (cx) => {
        if (this.lineHot === spaceId || this.flagHot) return;
        if (this.hoverLine === spaceId) this.hoverLine = null;
        if (this.flagFor === spaceId) this.flagFor = null;
        cx.notify();
      });
      if (this.flagFor !== spaceId) this.hoverLine = null;
    }
    cx.notify();
  }

  // A right-click menu's choice (my-menu hands it back through shared "menu.act").
  menuAct(cx) {
    const m = shared("menu.act");
    if (!m || m.mod !== "my-agents" || Date.now() - (m.at ?? 0) > 5000) return;
    setShared("menu.act", null);
    const pr = m.pr, sp = spaces().find((x) => x.id === m.space);
    if (m.do === "prview" && pr) openPrView(pr, m.space);
    if (m.do === "claude" && pr) startOnBranch(pr, sp);
    if (m.do === "session") showPane(m.pane);
    if (m.do === "rename") { const a = agents().find((x) => x.address === m.address); if (a) this.startRename(a, m.name, cx); }
    if (m.do === "copy") exec("sh", ["-c", 'printf %s "$1" | LANG=en_US.UTF-8 pbcopy', "sh", m.text]).catch(() => {});
    if (m.do === "close") run("tab.close", { id: m.tab });
    if (m.do === "wake") this.wake(m.address, cx);
    if (m.do === "armStop" && m.pid) { this.stopArm = { pid: m.pid, at: Date.now() }; this.serversOpen = true; cx.timer.after(4100, (cx) => cx.notify()); }
    if (m.do === "stopServer" && m.pid) { exec("kill", ["-TERM", String(m.pid)]).catch(() => {}); cx.timer.after(1500, (cx) => this.scanServers(cx)); }
    if (m.do === "showTerminal" && m.terminal) { const q = panes().find((x) => x.terminal === m.terminal); if (q) showPane(q.pane); }
    if (m.do === "fold" && m.space) this.toggleSpace(m.space);
    if (m.do === "foldOthers" && m.space) {
      for (const w of spaces()) if (!SKIP(w)) { const id = `sp-${w.id}`; if (w.id === m.space) this.folded.delete(id); else this.folded.add(id); }
      this.saveFolded();
    }
    if (m.do === "colour" && m.space && m.slot) {
      let map;
      try { map = JSON.parse(localStorage.getItem("spaceColors") ?? "{}") ?? {}; } catch { map = {}; }
      map[m.space] = m.slot;
      try { localStorage.setItem("spaceColors", JSON.stringify(map)); } catch {}
      setShared("space.colors", map);
    }
    cx.notify();
  }

  // The menu for a row: what it can do, then (for a session) where its tab can move.
  rowMenu(entries) {
    const items = entries.filter(Boolean).map(([label, d]) => d.url ? [label, "open-url", { url: d.url }] : d.move ? [label, "move-tab", d.move] : [label, "act", { mod: "my-agents", ...d }]);
    openOverlay({ mod: "my-menu", kind: "popup", width: 240, height: menuHeight(items), props: { tab: "items", items } });
  }

  // A drop on a space (its header or any of its rows): a space dragged there moves to its
  // place; a session dragged there moves its whole tab into that space.
  dropOn(w, cx) {
    const sp = spaces();
    const was = this.pressed, agent = this.dragAgent;
    this.pressed = null; this.over = null; this.dragAgent = null; this.dropSpace = null;
    if (agent && agent.space !== w.id) {
      setShared("tab.move", { id: agent.tab, space: w.id, at: Date.now() });
      moveTab(cx);
    } else if (was && was !== w.id) {
      const i = sp.findIndex((x) => x.id === w.id);
      if (i >= 0) run("space.move", { id: was, index: i + 1 });
    }
    cx.notify();
  }

  startRename(a, current, cx) {
    this.renaming = a.address;
    this.nameInput.set_value(current ?? "");
    // After the click has done its own focusing (it would take the field's focus away).
    cx.timer.after(40, (cx) => { if (this.renaming === a.address) { this.nameInput.focus(); cx.notify(); } });
    cx.notify();
  }

  toggleFocus(cx) {
    if (this.handle.is_focused?.()) { this.giveBack(cx); return; }
    this.prevPane = focused()?.pane ?? null;
    this.jumpToFocused = true;
    this.handle.focus();
    cx.notify();
  }

  giveBack(cx) {
    if (this.prevPane) run("pane.focus", { pane: this.prevPane });
    // The cursor ring is drawn while this list has the keys: redraw once they have left.
    cx?.timer.after(60, (cx) => cx.notify());
    cx?.timer.after(250, (cx) => cx.notify());
  }

  // The list by keyboard: j/k move, enter opens, space/h/l fold, r renames, p pins, n new
  // tab, m the space's menu, J/K move a space, c closes an approved review, esc goes back.
  onKey(e, cx) {
    if (this.renaming) return;
    const m = e.modifiers ?? {};
    if (m.platform || m.control || m.alt) return;
    const key = e.key === "enter" ? "enter" : e.key === "escape" ? "escape" : e.key === "space" ? "space" : e.key === "tab" ? "tab" : e.key_char ?? e.key;
    const nav = this.nav ?? [];
    const it = nav[Math.min(this.cur, nav.length - 1)];
    const sp = spaces();
    const fold = (id) => { this.folded.has(id) ? this.folded.delete(id) : this.folded.add(id); this.saveFolded(); };
    const headOf = (it) => nav.findIndex((x) => x.kind === "group" && x.g.id === it.g.id);
    const act = {
      j: () => { this.cur = Math.min(nav.length - 1, this.cur + 1); },
      k: () => { this.cur = Math.max(0, this.cur - 1); },
      G: () => { this.cur = Math.max(0, nav.length - 1); },
      g: () => { if (Date.now() - (this.lastG ?? 0) < 1000) { this.cur = 0; this.lastG = 0; } else this.lastG = Date.now(); },
      enter: () => {
        if (!it) return;
        if (it.kind === "space") { if (it.empty) run("space.select", { id: it.g.space.id }); else { this.toggleSpace(it.g.space.id); this.jumpToSpaceFirst = it.g.id; } return; }
        if (it.kind === "pr") openPrView(it.pr, it.g.space?.id);
        else if (it.kind === "agent") { if (it.asleep) this.wake(it.a.address, cx); showPane(prPaneOf(it.a)?.pane ?? it.a.pane); }
        else if (it.g.space) run("space.select", { id: it.g.space.id });
      },
      space: () => { if (!it) return; if (it.kind === "space") act.enter(); else if (it.kind === "group") fold(it.g.id); else if (it.subs) fold(it.a.address); },
      // h: fold the row's space (the cursor goes to its folded row); on Pinned/Other/Asleep
      // headers, as before.
      h: () => {
        if (!it) return;
        if (it.kind === "group") { if (!this.folded.has(it.g.id)) fold(it.g.id); return; }
        if (it.g?.space && it.kind !== "space") { this.toggleSpace(it.g.space.id); this.jumpToSpace = it.g.id; return; }
        if (!it.g?.space) this.cur = Math.max(0, headOf(it));
      },
      l: () => { if (!it) return; if (it.kind === "group" && this.folded.has(it.g.id)) fold(it.g.id); else act.enter(); },
      r: () => {
        if (!it) return;
        if (it.kind === "agent" && !prPaneOf(it.a)) { this.renameByKeys = true; this.startRename(it.a, it.name, cx); }
        else if (it.kind === "space") run("space.rename", { id: it.g.space.id });
      },
      c: () => { if (it?.kind === "pr") startOnBranch(it.pr, it.g.space); },
      w: () => { if (it?.asleep) this.wake(it.a.address, cx); },
      // zz: the cursor's row to the middle of the list.
      z: () => { if (Date.now() - (this.lastZ ?? 0) < 1000) { this.lastZ = 0; this.centerCursor(); } else this.lastZ = Date.now(); },
      p: () => { if (it?.kind === "agent") run("terminal.pin", { terminal: it.a.address, pinned: !it.a.pinned }); },
      n: () => {
        const w = it?.g?.space;
        if (!w) return;
        run("space.select", { id: w.id });
        cx.timer.after(120, () => openNewMenu());
      },
      m: () => { if (it?.g?.space) this.openSpaceMenu(it.g.space, null); },
      J: () => { const w = it?.g?.space; const i = w ? sp.findIndex((x) => x.id === w.id) : -1; if (i >= 0 && i < sp.length - 1) run("space.move", { id: w.id, index: i + 2 }); },
      K: () => { const w = it?.g?.space; const i = w ? sp.findIndex((x) => x.id === w.id) : -1; if (i > 0) run("space.move", { id: w.id, index: i }); },
      c: () => {
        if (it?.kind !== "agent" || !it.approved) return;
        const armed = this.closeArm?.address === it.a.address && Date.now() - this.closeArm.at < 3000;
        if (armed) { this.closeArm = null; this.closeReview(it.a, cx); }
        else { this.closeArm = { address: it.a.address, at: Date.now() }; cx.timer.after(3100, (cx) => cx.notify()); }
      },
      escape: () => this.giveBack(cx),
      q: () => this.giveBack(cx),
      // Tab: on to the Review section below (Tab there comes back).
      tab: () => { run("review-prs.focus"); cx.timer.after(60, (cx) => cx.notify()); cx.timer.after(250, (cx) => cx.notify()); },
      "?": () => openOverlay({ mod: "keys-help", kind: "dialog", width: 760, height: 0.86, props: { context: "sidebar" } }),
    }[key];
    if (!act) return;
    cx.stop_propagation();
    act();
    cx.notify();
  }

  // Enter keeps it (empty goes back to Claude's own name); the sync takes it everywhere.
  saveName(cx) {
    const t = this.renaming;
    const name = this.nameInput.value().trim();
    this.renaming = null;
    if (t) exec("hc", ["label", t, `my.name=${name}`]).catch(() => {});
    if (t && !name) { delete this.askedNames[t]; }
    cx.notify();
  }

  // A review is over: its Claude ends and its tab (the agent and the PR) goes.
  closeReview(a, cx) {
    run("terminal.kill", { terminal: a.address });
    cx.timer.after(400, () => { if (spaces().some((sp) => sp.tabs.some((tb) => tb.id === a.tab))) run("tab.close", { id: a.tab }); });
  }

  // Stamps agents whose state changed. Done and idle count as one: looking at a
  // finished agent turns done into idle, and looking isn't the agent doing anything.
  track(list, now) {
    let dirty = false;
    for (const a of list) {
      const s = a.status === "done" ? "idle" : a.status;
      if (this.changed[a.address]?.s === s) continue;
      this.changed[a.address] = { s, at: now };
      dirty = true;
    }
    if (!dirty) return;
    // Gone and old: the list alone is empty right after a start.
    const listed = new Set(list.map((a) => a.address));
    for (const [k, c] of Object.entries(this.changed)) if (!listed.has(k) && now - c.at > 30 * 86400000) delete this.changed[k];
    localStorage.setItem("changed", JSON.stringify(this.changed));
  }

  // Keep offline pins until their terminal returns, and keep each pending until
  // core echoes the label so a failed write doesn't erase the old pin.
  migratePins(all) {
    const listed = new Map(all.filter((t) => t.state === "live").map((t) => [t.address, t]));
    const pending = this.pendingPins.filter((address) => {
      const terminal = listed.get(address);
      if (!terminal) return true;
      if (terminal.labels?.["herdr.pinned"]) return false;
      if (!this.migratingPins.has(address)) {
        this.migratingPins.add(address);
        run("terminal.pin", { terminal: address, pinned: true });
      }
      return true;
    });
    if (pending.length === this.pendingPins.length) return;
    this.pendingPins = pending;
    if (pending.length) localStorage.setItem("pins", JSON.stringify(pending));
    else localStorage.removeItem("pins");
  }

  // When the agent's state last changed: Herdr's own (since), else what this list noted.
  since(a) {
    return a.since ?? this.changed[a.address]?.at ?? 0;
  }

  // Looking at a done agent makes it idle; it stays with Done until you leave
  // it rather than drop away under you. Any other change moves it at once.
  hold(list) {
    const cur = list.find((a) => a.focused);
    const same = cur && cur.address === this.held?.address;
    // Arriving, or any change but done turning idle, sets what it was.
    if (!same || cur.status !== "idle") this.held = cur ? { address: cur.address, rank: RANK[cur.status] ?? 0 } : null;
  }

  rank(a) {
    const sawDone = a.address === this.held?.address && this.held.rank === RANK.done && a.status === "idle";
    return sawDone ? RANK.done : RANK[a.status] ?? 0;
  }

  sortMenu(t) {
    const on = sortOf().id;
    return v_flex()
      .w_full()
      .p(5)
      .bg(t.popover)
      .text_size(12.8)
      .child(div().px(8).pt(4).pb(6).text_size(11).text_color(t.dim).child("Sort agents"))
      .children(SORTS.map((s) => h_flex()
        .id(`sort-${s.id}`)
        .h(31)
        .px(8)
        .gap(9)
        .rounded(7)
        .items_center()
        .text_color(t.foreground)
        .hover((el) => el.bg(t.hover))
        .on_click(() => {
          setShared("agents.sort", s.id);
          closeOverlay(props().overlay);
        })
        .child(svg(`mods/workspace-chrome/${s.icon}.svg`).size(14).flex_none().text_color(t.muted))
        .child(div().flex_1().child(s.label))
        .when(s.id === on, (el) => el.child(svg("mods/workspace-chrome/check.svg").size(14).flex_none().text_color(t.foreground)))));
  }

  peek(addr) {
    run("terminal.peek", { terminal: addr });
  }

  // Live sub-agents of `addr`, depth first, each with the tree lines in front of it.
  tree(all, addr, lead = []) {
    const kids = all.filter((k) => k.parent === addr && k.state === "live");
    return kids.flatMap((k, i) => {
      const last = i === kids.length - 1;
      return [
        { t: k, lines: [...lead, last ? "└" : "├"] },
        ...this.tree(all, k.address, [...lead, last ? "" : "│"]),
      ];
    });
  }

  subRow(t, s, shown, compact) {
    const k = s.t;
    const st = kidStatus(k, this.listed);
    const pic = icon(k.program, 14, t.foreground);
    const on = k.address === shown;
    return h_flex()
      .id(`sub-${k.address}`)
      .pl(39)
      .pr(8)
      .rounded(8)
      .h(26)
      .flex_none()
      .gap(0)
      .items_center()
      .text_size(12.5)
      .when(on, (el) => el.bg(t.raised))
      .hover((s) => s.bg(t.hover))
      .on_click(() => this.peek(k.address))
      .children(s.lines.map(l => div().self_start().mt(-4).w(9).h(17).mr(4).flex_none()
        .when(Boolean(l), el => el.border_l(1.5).border_color(t.input))
        .when(l === "└" || l === "├", el => el.border_b(1.5).rounded_bl(6))))
      .when(Boolean(pic), el => el.child(div().mr(8).child(pic)))
      .child(div().flex_1().truncate().text_color(on ? t.foreground : t.muted).child(k.name || k.template || k.program?.name || k.address))
      .child(this.status(t, { status: st }, compact));
  }

  // The state as one mark in a 14px slot: a soft halo round a dot for what wants you
  // (done, needs you), the spinner while working, a quiet dot when idle.
  status(t, a) {
    const slot = () => div().size(14).flex_none().flex().items_center().justify_center();
    if (a.status === "working") return slot().child(svg("mods/workspace-chrome/spinner.svg").size(11).text_color(t.working).spin(900));
    if (a.status === "blocked" || a.status === "done") {
      const c = t[a.status] ?? t.dim;
      return slot().child(div().size(14).rounded(7).bg(alpha(c, "2e")).flex().items_center().justify_center()
        .child(div().size(6).rounded(3).bg(c)));
    }
    return slot().child(div().size(5).rounded(3).bg(alpha(t.idle ?? t.dim, "88")));
  }

  // The agent's critter: its mood is its state, tinted by it (working yellow, done green,
  // needs you red, idle grey). Layers on top move natively (loop), so nothing re-renders.
  crab(t, a) {
    const W = 22, H = 18;
    const layer = (name) => svg(`icons/my-agents-crab-${name}.svg`).absolute().left(0).top(0).w(W).h(H);
    const box = () => div().relative().w(W).h(H).flex_none();
    // Working: a small, steady hop. Done: cheering, arms up. Idle: asleep, its z drawn in.
    // Working wears Claude's own orange.
    if (a.status === "working") return box().text_color("#d97757")
      .child(layer("work-a").loop("top", { from: 0, to: -1.5, period: 500 }));
    // The session in front, when not working: Claude's orange, standing still.
    if (a.focused) return box().text_color("#d97757").child(layer("work-a"));
    if (a.status === "done") return box().text_color(t.ansi2 ?? t.done).child(layer("cheer"));
    if (a.status === "blocked") return box().text_color(t.blocked)
      .child(layer("wave"))
      .child(layer("arm-up").loop("opacity", { from: 1, to: 0, period: 700, easing: "linear" }))
      .child(layer("arm-out").loop("opacity", { from: 0, to: 1, period: 700, easing: "linear" }));
    return box().text_color(t.dim).child(layer("nap").opacity(0.75));
  }

  // After a draw: what follows the live data (the steps pane, the tab bar, names, drafts),
  // each only when what it depends on changed. Commands cannot run inside a draw.
  afterDraw(cx) {
    if (this.afterQueued) return;
    this.afterQueued = true;
    cx.timer.after(0, (cx) => {
      this.afterQueued = false;
      autoSteps();
      // A Session panel just split off: move the terminal's border so the panel is a third.
      const rz = globalThis.__stepsResize;
      if (rz) {
        if (Date.now() - rz.at > 5000) globalThis.__stepsResize = null;
        else if (panes().some((q) => q.tab === rz.tab && q.mod === "claude-steps")) {
          globalThis.__stepsResize = null;
          run("pane.resize", { direction: "right", pane: rz.pane, px: rz.px });
        }
      }
      this.syncTabBar();
      const ags = agents();
      const names = `${spaces().flatMap((sp) => sp.tabs.map((tb) => `${tb.id}:${tb.name}`)).join("|")}#${ags.map((a) => a.address).join(",")}#${terminals().map((x) => x.labels?.["my.name"] ?? "").join(",")}`;
      if (names !== this.namesSig) { this.namesSig = names; this.syncNames(cx); }
      const ownAt = shared("review.own")?.at ?? 0;
      const joinSig = `${ags.map((a) => a.address).join(",")}#${ownAt}`;
      if (joinSig !== this.joinSig) { this.joinSig = joinSig; this.rejoin(cx); }
      const reviews = ags.filter((a) => prPaneOf(a)).map((a) => `${a.address}:${a.status}`).join(",");
      if (reviews !== this.reviewSig) { this.reviewSig = reviews; this.loadDrafts(cx); }
    });
  }

  render(cx) {
    if (!props()?.sortMenu) this.afterDraw(cx);
    this.joined ??= new Map();
    const t = theme();
    if (props()?.sortMenu) return this.sortMenu(t);
    const collapsed = narrow();
    const sort = SORTS[1];
    let list = agents();
    // A Claude terminal that reports no state (its status line went quiet, an update mid-run)
    // is not among agents(): it still belongs here, as idle, rather than vanish.
    {
      const have = new Set(list.map((x) => x.address));
      const sps = spaces();
      for (const p of panes()) {
        if (!p.terminal || have.has(p.terminal) || !(p.app === "claude-code" || this.quietClaude?.has(p.terminal))) continue;
        const sp = sps.find((s) => s.tabs.some((tb) => tb.id === p.tab));
        const tb = sp?.tabs.find((x) => x.id === p.tab);
        if (!sp || !tb) continue;
        list = [...list, { address: p.terminal, pane: p.pane, space: sp.id, space_name: sp.name, tab: tb.id, tab_index: tb.index ?? 0,
          tab_name: tb.name, status: "idle", app: p.app, program: p.program, title: p.title, seq: 0, pinned: false, focused: p.focused, quiet: true }];
      }
    }
    this.listed = new Map(list.map((a) => [a.address, a.status]));
    const all = terminals();
    this.migratePins(all);
    const shown = focused()?.agent;
    const now = Date.now();
    this.track(list, now);
    this.hold(list);
    const byPriority = sort.id === "priority";
    const urgency = new Map(list.map((a) => [a.address, Math.max(this.rank(a), ...this.tree(all, a.address).map((s) => RANK[kidStatus(s.t, this.listed)] ?? 0))]));
    const rankOf = (a) => urgency.get(a.address);
    if (byPriority) list = [...list].sort((x, y) => rankOf(y) - rankOf(x) || this.since(y) - this.since(x) || y.seq - x.seq);
    const pinned = list.filter((a) => a.pinned);
    const rest = list.filter((a) => !a.pinned);
    list = [...pinned, ...rest];

    const withKids = (a, i) => {
      const subs = collapsed ? [] : this.tree(all, a.address);
      const r = row(a, i, subs);
      if (this.folded.has(a.address)) return [r];
      return [r, ...subs.map((s) => this.subRow(t, s, shown, byPriority))];
    };

    // The fold chevron; folded, the count too, colored by the most urgent one.
    const fold = (a, subs) => {
      const sts = subs.map((s) => kidStatus(s.t, this.listed));
      const top = sts.reduce((m, s) => ((RANK[s] ?? 0) > (RANK[m] ?? 0) ? s : m), null);
      const open = !this.folded.has(a.address);
      return div()
        .id(`fold-${a.address}`)
        .h(18)
        .px(3)
        .gap(3)
        .flex()
        .items_center()
        .rounded(4)
        .text_size(11)
        .text_color(open ? t.dim : (t[top] ?? t.dim))
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click((_e, cx) => {
          cx.stop_propagation();
          open ? this.folded.add(a.address) : this.folded.delete(a.address);
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/chevron-${open ? "down" : "right"}.svg`).size(11).flex_none())
        .when(!open, (el) => el.child(String(subs.length)));
    };

    // A row reads "space \u00b7 detail": the detail is a tab someone named or the
    // agent's own title, never an automatic tab number unless two rows would
    // otherwise read the same.
    // Read the pane snapshot once: every host read copies the whole list into JS.
    const leads = leadPanes(panes());
    const tabLabels = new Map(spaces().flatMap(s => s.tabs).map(tab => [tab.id, title(tab, leads.get(tab.id))]));
    // A name you gave the session (the pane header's double-click) wins over the rest.
    const custom = new Map(terminals().filter((x) => x.labels?.["my.name"]).map((x) => [x.address, x.labels["my.name"]]));
    const labels = new Map(list.map(a => [a.address, custom.get(a.address) ?? tabLabels.get(a.tab) ?? (a.title || a.program?.name || "")]));
    const label = (a) => labels.get(a.address);
    const detail = new Map(list.map(a => [a.address, /^\d+$/.test(label(a)) ? null : label(a)]));
    const seen = {};
    for (const a of list) { const k = `${a.space_name}\u0000${detail.get(a.address) ?? ""}`; seen[k] = (seen[k] ?? 0) + 1; }
    for (const a of list) {
      if (detail.get(a.address) == null && seen[`${a.space_name}\u0000`] > 1) detail.set(a.address, label(a));
    }

    const ciColor = (ci) => ({ SUCCESS: t.ansi2, FAILURE: t.ansi1, ERROR: t.ansi1, PENDING: t.working, EXPECTED: t.working })[ci] ?? t.dim;
    const mono = "JetBrains Mono";
    // Line 2 of a work row: the PR's checks dot and number (a stack: one dot per PR, base
    // first), then its branch, mono, right-aligned.
    // A PR's state as small chips: threads waiting on you, threads to resolve, top-level comments
    // with no reply, approvals. Used on PR rows and on a single PR's work row.
    const prChips = (p) => {
      const chip = (text, bg, fg, border) => div().flex_none().h(18).px(6).flex().items_center().rounded(4)
        .when(Boolean(bg), (x) => x.bg(bg)).when(Boolean(border), (x) => x.border_1().border_color(border))
        .text_size(10.5).font_semibold().text_color(fg).child(text);
      const out = [];
      const todo = p.todoThreads ?? p.openThreads ?? 0;
      if (todo > 0) out.push(chip(`${todo} open`, alpha(t.working, "24"), t.working));
      if ((p.repliedThreads ?? 0) > 0) out.push(chip(`${p.repliedThreads} to resolve`, null, alpha(t.working, "cc"), alpha(t.working, "66")));
      if ((p.topOpen ?? 0) > 0) out.push(chip(`${p.topOpen} comment${p.topOpen === 1 ? "" : "s"}`, t.hover, t.muted));
      if ((p.approvals ?? 0) > 0) out.push(chip(`✓ ${p.approvals}`, alpha(t.ansi2, "24"), t.ansi2));
      return out;
    };
    const prLine = (prs, branch, key) => h_flex().h(16).gap(6).items_center().text_size(11.5).text_color(t.dim).min_w(0)
      .child(h_flex().id(`wr-dots-${key}`).flex_none().gap(prs.length > 1 ? 2 : 5).items_center()
        .when(prs.length > 1, (e) => e.cursor_pointer().tooltip(`${prs.map((p) => `#${p.number}`).join(", ")} · click to fold or show them`).on_mouse_down("left", (_e, cx) => {
          cx.stop_propagation();
          this.openStacks ??= new Set();
          this.openStacks.has(key) ? this.openStacks.delete(key) : this.openStacks.add(key);
          cx.notify();
        }))
        .children(prs.map((p) => div().size(6).flex_none().rounded(3).bg(p.draft ? t.dim : ciColor(p.ci))))
        .when(prs.length === 1, (e) => e.child(div().child(`#${prs[0].number}`))))
      .when(prs.length === 1, (e) => e.child(h_flex().flex_none().gap(4).items_center().children(prChips(prs[0]))))
      .child(div().flex_1().min_w(0).truncate().flex().justify_end().font_family(mono).text_size(11).child(branch ?? ""));
    // A stack's PRs under its work row, when opened (click on the dots).
    // A pushed branch with no PR yet: a grey ring, its name, "no PR".
    const branchRow = (x) => h_flex().id(`wb-${x.repo}-${x.branch}`).h(28).px(6).gap(7).items_center().rounded(5).text_size(12).cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .tooltip(`${x.branch} · pushed, no PR yet · click compares it on GitHub`)
      .on_click(() => exec("open", [`https://github.com/${x.repo}/compare/${x.branch}`]).catch(() => {}))
      .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); this.rowMenu([["Compare on GitHub", { url: `https://github.com/${x.repo}/compare/${x.branch}` }], ["Copy branch", { do: "copy", text: x.branch }]]); })
      .child(div().flex_none().w(8).flex().justify_center().child(div().size(6).rounded(3).border_1().border_color(t.dim)))
      .child(div().flex_1().min_w(0).truncate().font_family(mono).text_size(11.5).text_color(t.muted).child(x.branch))
      .child(div().flex_none().text_size(11).text_color(t.dim).child("no PR"));
    const stackList = (prs, branches = [], spaceId = null) => v_flex().pl(31).mt(-2).children(branches.map(branchRow)).children(prs.map((p, k) => {
      // The line joins PRs of one stack only.
      const up = k > 0 && Boolean(p.stack) && prs[k - 1].stack?.root === p.stack.root;
      const down = k < prs.length - 1 && Boolean(p.stack) && prs[k + 1].stack?.root === p.stack.root;
      const theirs = (p.comments ?? 0) - (p.mineComments ?? 0), mine = p.mineComments ?? 0;
      const cell = (text, color, w) => h_flex().flex_none().w(w).items_center().justify_end().text_size(11).text_color(color).when(Boolean(text), (x) => x.child(div().child(text)));
      return h_flex().id(`wp-${p.repo}-${p.number}`).h(28).px(6).gap(7).items_center().rounded(5).text_size(12).cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .tooltip(`#${p.number} · ${(p.todoThreads ?? p.openThreads) ? `${p.todoThreads ?? p.openThreads} open thread${(p.todoThreads ?? p.openThreads) === 1 ? "" : "s"} waiting on you · ` : ""}${p.repliedThreads ? `${p.repliedThreads} answered, still to resolve · ` : ""}${p.topOpen ? `${p.topOpen} top-level comment${p.topOpen === 1 ? "" : "s"} with no reply from you after · ` : ""}${theirs} comment${theirs === 1 ? "" : "s"} from others, ${mine} yours · ${p.approvals ?? 0} approval${p.approvals === 1 ? "" : "s"} · click opens the PR here · right-click for more`)
        .on_click(() => openPrView(p, spaceId))
        .on_mouse_down("right", (_e, cx) => {
          cx.stop_propagation();
          this.rowMenu([["Open PR view", { do: "prview", pr: p, space: spaceId }], ["Open on GitHub", { url: p.url }], ["Copy branch", { do: "copy", text: p.headRefName }]]);
        })
        .child(v_flex().flex_none().w(8).h(28).items_center()
          .child(div().w(2).flex_1().bg(up ? alpha(t.foreground, "33") : "#00000000"))
          .child(div().size(6).flex_none().rounded(3).bg(p.draft ? t.dim : ciColor(p.ci)))
          .child(div().w(2).flex_1().bg(down ? alpha(t.foreground, "33") : "#00000000")))
        .child(div().flex_none().font_semibold().text_color(t.dim).child(`#${p.number}`))
        .child(div().flex_1().min_w(0).truncate().font_medium().text_color(p.draft ? t.muted : t.foreground).child(String(p.title).replace(/^(\s*\[[^\]]*\]\s*)+/, "")))
        .when(Boolean(p.draft), (e) => e.child(div().flex_none().text_size(10.5).text_color(t.dim).child("draft")))
        // Two signals that mean something at a glance, as labelled chips: threads still open (what
        // is left for you) and approvals. Comment counts are in the tooltip.
        .child(h_flex().flex_none().gap(4).items_center()
          .children(prChips(p)));
    }));
    // A session's menu: open it (and its PR), rename, move its tab to another space, close it.
    const sessionMenu = (a, name, jn) => [
      ["Open session", { do: "session", pane: a.pane }],
      ...(jn?.pr ? [["Open PR view", { do: "prview", pr: jn.pr, space: a.space }], ["Open PR on GitHub", { url: jn.pr.url }]] : []),
      ["Rename", { do: "rename", address: a.address, name }],
      ...spaces().filter((x) => x.id !== a.space && !["home", "review"].includes(x.name.toLowerCase())).map((x) => [`Move to: ${x.name}`, { move: { id: a.tab, space: x.id } }]),
      ["Close tab", { do: "close", tab: a.tab }],
    ];
    // An asleep session: its space in front, dim; on hover "Wake" (back in its space for a day)
    // in place of its age. Opening it wakes it too.
    const sleeperRow = (a, kbd = false) => {
      const name = custom.get(a.address) ?? label(a);
      // Wake shows under the pointer, and on the row the keyboard is on (w wakes it).
      const hot = this.hovered === a.address || kbd;
      return h_flex().id(`ag-${a.address}`).h(30).px(8).gap(9).flex_none().items_center().rounded(8).cursor_pointer()
        .hover((x) => x.bg(t.hover))
        .tooltip(`${a.space_name} · ${name} · idle for ${duration(now - this.since(a))} · click opens it, Wake (w) brings it back for a day`)
        .on_hover((on, cx) => { if (on) this.hovered = a.address; else if (this.hovered === a.address) this.hovered = null; cx.notify(); })
        .on_click((_e, cx) => { this.wake(a.address, cx); showPane(a.pane); })
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); this.rowMenu([["Wake for a day", { do: "wake", address: a.address }], ...sessionMenu(a, name, null)]); })
        // Its space: a tick in the gutter in the space's colour (bright under the pointer).
        .relative()
        .child(div().absolute().top(8).left(-9).w(4).h(14).rounded(2).bg(slotColors(t, slots[a.space]).line))
        .child(div().w(22).h(18).flex_none().opacity(0.7).child(this.crab(t, a)))
        .child(div().flex_1().min_w(0).truncate().text_size(13).text_color(t.muted).child(name))
        // At rest its idle age; Wake takes its place under the pointer or the keys.
        .when(!hot, (e) => e.child(div().flex_none().text_size(11).text_color(t.dim).child(duration(now - this.since(a)))))
        .when(hot, (e) => e.child(div().id(`wake-${a.address}`).flex_none().h(22).px(8).gap(5).flex().items_center().rounded(5).border_1().border_color(t.border)
          .text_size(11.5).text_color(t.muted).hover((x) => x.bg(t.border).text_color(t.foreground))
          .tooltip("Back among its space's sessions for a day · w")
          .on_click((_e, cx) => { cx.stop_propagation(); this.wake(a.address, cx); })
          .when(kbd, (x) => x.child(div().px(4).rounded(3).bg(t.raised).text_size(10.5).text_color(t.dim).child("w")))
          .child(div().child("Wake"))));
    };
    const checksWord = (ci) => ({ SUCCESS: "checks pass", FAILURE: "checks fail", ERROR: "checks fail", PENDING: "checks running", EXPECTED: "checks running" })[ci] ?? "no checks";
    // A Claude session and the PR on its branch, as one two-line row.
    const workRow = (a, jn) => {
      const when = this.since(a);
      const idle = a.status === "idle" && !a.focused;
      const name = custom.get(a.address) ?? label(a);
      const key = jn.prs[0] ? `${jn.repo}#${jn.prs[0].number}` : `${jn.repo}:${jn.branches[0].branch}`;
      const stack = jn.prs.length > 1 ? ` · ${jn.prs.map((p) => `#${p.number}`).join(", ")}` : "";
      // Several PRs: one line (they are listed right under it, so no summary dots).
      const many = jn.prs.length + jn.branches.length > 1 || jn.prs.length === 0;
      const out = [h_flex().id(`ag-${a.address}`).px(8).when(!many, (e) => e.py(8).h(52).items_start()).when(many, (e) => e.h(30).items_center()).flex_none().gap(9).rounded(8).cursor_pointer()
        .when(a.focused, (el) => el.bg(t.selected))
        .hover((s) => s.bg(t.hover))
        .tooltip(jn.pr ? `${name} · ${a.status} · #${jn.pr.number} ${checksWord(jn.pr.ci)}${stack}${jn.branches.length ? ` · ${jn.branches.length} branch${jn.branches.length === 1 ? "" : "es"} without a PR` : ""}` : `${name} · ${a.status} · pushed, no PR yet: ${jn.branches.map((x) => x.branch).join(", ")}`)
        .on_hover((on, cx) => { if (on) this.hovered = a.address; else if (this.hovered === a.address) this.hovered = null; cx.notify(); })
        .on_click((e) => { if ((e?.click_count ?? 1) < 2) showPane(a.pane); })
        .on_mouse_down("left", () => { this.dragAgent = { address: a.address, tab: a.tab, space: a.space }; })
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); this.rowMenu(sessionMenu(a, name, jn)); })
        .child(div().w(22).h(18).flex_none().child(this.crab(t, a)))
        .child(v_flex().flex_1().min_w(0).gap(2)
          .child(h_flex().h(18).gap(8).items_center()
            .child(div().flex_1().min_w(0).truncate().text_size(13).text_color(idle ? t.muted : t.foreground).child(name))
            .child(div().flex_none().w(26).flex().justify_end().text_size(11).text_color(t.dim).child(when ? duration(now - when) : "")))
          .when(!many, (e) => e.child(prLine(jn.prs, jn.branch ?? "", key))))];
      if (many) out.push(stackList(jn.prs, jn.branches, a.space));
      return out;
    };
    // A PR of yours with no session: the PR icon in the crab's place; ⏎ / click opens Claude
    // on its branch.
    const shortTitle = (x) => String(x ?? "").replace(/^(\s*\[[^\]]*\]\s*)+/, "");
    const prRow = (p, w) => [h_flex().id(`pr-${p.repo}-${p.number}`).px(8).py(8).h(52).flex_none().gap(9).items_start().rounded(8).cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .tooltip(`#${p.number} has no session · ⏎ opens the PR · c starts Claude on its branch`)
      .on_click(() => openPrView(p.group?.at(-1) ?? p, w?.id))
      .on_mouse_down("right", (_e, cx) => {
        cx.stop_propagation();
        const one = p.group?.at(-1) ?? p;
        this.rowMenu([["Open PR view", { do: "prview", pr: one, space: w?.id }], ["Start Claude on its branch", { do: "claude", pr: one, space: w?.id }], ["Open on GitHub", { url: one.url }], ["Copy branch", { do: "copy", text: one.headRefName }]]);
      })
      .child(div().w(22).h(18).flex_none().flex().items_center().justify_center().child(svg("icons/sb14-pr.svg").size(14).text_color(t.dim)))
      .child(v_flex().flex_1().min_w(0).gap(2)
        .child(h_flex().h(18).gap(8).items_center()
          .child(div().flex_1().min_w(0).truncate().text_size(13).text_color(t.muted).child(shortTitle((p.group?.at(-1) ?? p).title)))
          .child(div().flex_none().w(26).flex().justify_end().text_size(11).text_color(t.dim).child(duration(now - Date.parse(p.updated)))))
        .child(prLine(p.group ?? [p], (p.group?.at(-1) ?? p).headRefName, `${p.repo}#${(p.group?.[0] ?? p).number}`))),
      ...(p.group && this.openStacks?.has(`${p.repo}#${p.group[0].number}`) ? [stackList(p.group, [], w?.id)] : [])];

    const row = (a, i, subs = []) => {
      const pic = icon(a.program, 16, t.foreground);
      const more = detail.get(a.address);
      // An agent on another machine (`vps/t7`) says which.
      const machine = a.address.includes("/") ? a.address.split("/")[0] : null;
      if (collapsed) {
        // The rail: the agent's icon, its state on the corner, its name and space on hover.
        return h_flex()
          .id(`ag-${a.address}`)
          .h(30)
          .mx(6)
          .flex_none()
          .items_center()
          .justify_center()
          .rounded(6)
          .when(Boolean(a.focused), (el) => el.bg(t.selected))
          .hover((s) => s.bg(t.hover))
          .tooltip(`${label(a) || a.program?.name || a.address} · ${a.space_name ?? ""}`)
          .on_click(() => showPane(prPaneOf(a)?.pane ?? a.pane))
          .child(div().relative().size(18).flex().items_center().justify_center()
            .child(pic ?? div().size(8).rounded(4).bg(t.muted))
            .child(div().absolute().right(-6).bottom(-5).child(this.status(t, a, true))));
      }
      const when = this.since(a);
      const idle = a.status === "idle" && !a.focused;
      const review = prPaneOf(a) ? (() => {
        const num = ((a.tab_name ?? "").match(/#(\d+)/) ?? [])[1];
        const mine = Object.entries(shared("review.mine") ?? {}).find(([k]) => num && k.endsWith(`#${num}`))?.[1];
        // Drafts: the review-drafts file, else what the PR view counted from the prose.
        const key = Object.entries(shared("pr-diff.agents") ?? {}).find(([, r]) => r?.tab === a.tab)?.[0];
        const n = this.drafts[a.tab] || (key ? shared("review.draftCount")?.[key] ?? 0 : 0);
        const gh = { APPROVED: ["Approved", t.ansi2, "You approved"], CHANGES_REQUESTED: ["Changes", t.ansi1, "You requested changes"], COMMENTED: ["Commented", t.accent ?? t.ansi4, "You commented"] }[mine?.state];
        const look = gh ? gh.slice(0, 2)
          : a.status === "working" ? ["Reviewing", t.working]
          : a.status === "blocked" ? ["Needs you", t.blocked]
          : n > 0 ? [`${n} draft${n === 1 ? "" : "s"}`, t.done ?? t.accent]
          // The agent ran and stopped: its review is there, whatever it counted.
          : ["Ready", t.done ?? t.accent];
        const tip = gh ? gh[2] : a.status === "working" ? "The agent is reading the PR" : a.status === "blocked" ? "The agent is waiting for you" : n > 0 ? "Drafts are ready in the PR view" : "The agent is done: its review is in the PR view";
        return { look, tip, approved: mine?.state === "APPROVED" };
      })() : null;
      const isPinned = a.pinned;
      const pin = div()
        .id(`pin-${a.address}`)
        .flex_none()
        .p(2)
        .rounded(4)
        .text_color(t.dim)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .tooltip(isPinned ? "Unpin" : "Pin to the top")
        .on_click((_e, cx) => {
          cx.stop_propagation();
          run("terminal.pin", { terminal: a.address, pinned: !isPinned });
          // The row moves away from under the pointer, and no hover-out comes.
          this.hovered = null;
          cx.notify();
        })
        .child(svg(`mods/workspace-chrome/${isPinned ? "pin-off" : "pin"}.svg`).size(13));
      // Under a space header the space goes without saying; an automatic tab number says nothing.
      // Without a space header above (priority, pinned) the row names its space.
      const full = byPriority || isPinned;
      const name = full ? a.space_name || label(a) : more ?? (/^\d+$/.test(label(a)) ? a.program?.name || label(a) : label(a));
      return h_flex()
        .id(`ag-${a.address}`)
        .px(8)
        .h(30)
        .flex_none()
        .rounded(8)
        .items_center()
        .gap(9)
        .when(a.focused, (el) => el.bg(t.selected))
        .when(Boolean(review?.approved) && this.hovered !== a.address, (el) => el.opacity(0.5))
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_hover((on, cx) => {
          if (on) this.hovered = a.address;
          else if (this.hovered === a.address) this.hovered = null;
          cx.notify();
        })
        .on_click((e) => { if ((e?.click_count ?? 1) < 2) showPane(prPaneOf(a)?.pane ?? a.pane); })
        // Dragging: this row starts a session's drag, and takes a drop for its space.
        .on_mouse_down("left", () => { this.dragAgent = { address: a.address, tab: a.tab, space: a.space }; })
        .on_mouse_move((_e, cx) => {
          if (this.pressed !== null && this.over !== a.space) { this.over = a.space; cx.notify(); }
          if (this.dragAgent && this.dragAgent.address !== a.address && this.dropSpace !== a.space) { this.dropSpace = a.space; cx.notify(); }
        })
        .on_mouse_up("left", (_e, cx) => {
          const w = spaces().find((x) => x.id === a.space);
          const moving = this.pressed !== null || (this.dragAgent && this.dragAgent.space !== a.space);
          if (w && moving) { cx.stop_propagation(); this.dropOn(w, cx); }
        })
        // Right-click: the session's menu (open, rename, move to another space, close).
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); this.rowMenu(sessionMenu(a, custom.get(a.address) ?? label(a), null)); })
        .on_mouse_down("left", (e, cx) => { if (e.click_count === 2 && !prPaneOf(a)) { cx.stop_propagation(); this.startRename(a, custom.get(a.address) ?? name, cx); } })
        // The state where the icon was (every row had the same one); the program on hover.
        .child(div().id(`agent-fold-${a.address}`).w(22).h(18).flex_none().flex().items_center().justify_center()
          .tooltip(a.program?.name ?? "")
          .when(subs.length > 0, el => el.on_click((_e, cx) => {
            cx.stop_propagation();
            this.folded.has(a.address) ? this.folded.delete(a.address) : this.folded.add(a.address);
            cx.notify();
          })).child(this.crab(t, a)))
        .child(h_flex().flex_1().min_w(0).gap(5).items_center()
          .when(this.renaming === a.address, (el) => el.child(div().flex_1().min_w(0).child(Input.new(this.nameInput).h(22).px(6).rounded(5).border_1().border_color(t.input).bg(t.background).text_size(12.5))))
          .when(this.renaming !== a.address, (el) => el.child(div().min_w(0).max_w(full && more ? 120 : 200).truncate().text_color(idle ? t.muted : t.foreground).child(name)))
          .when(full && Boolean(more), el => el.child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(`\u00b7 ${more}`))))
        .when(Boolean(machine), el => el.child(div().text_size(10).text_color(t.dim).child(machine)))
        .when(subs.length > 0, el => el.child(fold(a, subs)))
        // Fixed columns at the right, so chips and ages line up row to row: [chip] [age or pin].
        .when(Boolean(review), (el) => el.child(this.reviewChip(t, a, review, now)))
        .child(div().flex_none().w(26).flex().justify_end().items_center()
          .when(this.hovered === a.address, (x) => x.child(pin))
          .when(this.hovered !== a.address && Boolean(when), (x) => x.text_size(11).text_color(t.dim).child(duration(now - when))));
    };

    // A group per space, in the spaces' own order, those without agents too (Home).
    const sp = spaces();
    const slots = keepSlots(sp);
    const groups = pinned.length ? [{ id: "pinned", label: "Pinned", status: null, members: pinned }] : [];
    // Home is the dashboards' space: they have their own row of icons above (homeRow).
    // Sidebar A: Home has the dashboards' row; the review space's agents show in Review below.
    // A session is asleep when it has been idle for more than a day and has no PR: hidden
    // until its space's pill is opened. Your PRs no session works on are rows of their space.
    const DAY = 86400000;
    const joined = this.joined ?? new Map();
    // Asleep: idle more than a day, no PR, and not woken in the last day.
    const asleep = (a) => a.status === "idle" && !a.focused && !joined.has(a.address) && !prPaneOf(a) && this.since(a) > 0 && now - this.since(a) > DAY
      && !(this.woken?.[a.address] && now - this.woken[a.address] < DAY);
    const usedPr = new Set([...joined.values()].flatMap((j) => j.prs.map((p) => `${p.repo}#${p.number}`)));
    const loosePrs = (shared("review.own")?.prs ?? []).filter((p) => !usedPr.has(`${p.repo}#${p.number}`));
    for (const w of sp) {
      const nm = w.name.toLowerCase();
      if (nm === "home" || nm === "review") continue;
      const all = rest.filter((a) => a.space === w.id);

      // A stack of yours with no session is one row (its PRs as dots, base first), where its
      // newest member would stand.
      const mine = loosePrs.filter((p) => spaceForRepo(p.repo, sp)?.id === w.id).sort((a, b) => Date.parse(b.updated) - Date.parse(a.updated));
      const prs = [];
      for (const p of mine) {
        if (p.stack && prs.some((x) => x.stack?.root === p.stack.root)) continue;
        prs.push(p.stack ? { ...p, group: mine.filter((q) => q.stack?.root === p.stack.root).sort((a, b) => a.stack.at - b.stack.at) } : p);
      }
      groups.push({ id: `sp-${w.id}`, space: w, label: w.name, status: null, members: all.filter((a) => !asleep(a)), prs });
    }
    const stray = rest.filter((a) => !sp.some((w) => w.id === a.space));
    if (stray.length) groups.push({ id: "sp-other", label: "Other", status: null, members: stray });
    // Every asleep session, whatever its space, in one group under all the others (folded
    // until opened). Waking one puts it back in its space for a day.
    const sleepers = rest.filter((a) => sp.some((w) => w.id === a.space && !["home", "review"].includes(w.name.toLowerCase())) && asleep(a))
      .sort((x, y) => this.since(y) - this.since(x));
    if (sleepers.length) {
      if (!this.asleepSeeded) { this.asleepSeeded = true; if (!localStorage.getItem("asleepSeen")) { this.folded.add("asleep"); try { localStorage.setItem("asleepSeen", "1"); } catch {} this.saveFolded(); } }
      groups.push({ id: "asleep", label: "Asleep", status: null, members: sleepers, asleep: true });
    }
    setAgentOrder(groups.flatMap((g) => g.members).map((a) => a.address));
    const firstSpace = groups.find((g) => g.space);
    if (firstSpace) firstSpace.first = true;

    const spaceMenu = (w) => openOverlay({ mod: "menu", kind: "popup", width: 200, height: 260, props: { tab: "space", target: { id: w.id } } });
    // A space's header: its name goes there, the rest of the row folds it (a space with no
    // agents only goes there); drag reorders, right-click is its menu.
    const spaceHeader = (g) => {
      const w = g.space;
      const open = !this.folded.has(g.id);
      const top = g.members.reduce((m, a) => ((RANK[a.status] ?? 0) > (RANK[m] ?? 0) ? a.status : m), null);
      const i = sp.findIndex((x) => x.id === w.id);
      const from = this.pressed === null ? -1 : sp.findIndex((x) => x.id === this.pressed);
      return h_flex()
        .id(g.id)
        .relative()
        // A short label with a modest gap above it does the separating (none under the
        // dashboards' row).
        .mt(g.first ? 0 : 8)
        .px(8)
        .h(30)
        .flex_none()
        .gap(6)
        .items_center()
        // A gap under it, so its hover fill and a selected row below don't touch.
        .mb(2)
        .rounded(6)
        .text_size(11.5)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_hover((on, cx) => { this.hoverHead = on ? g.id : this.hoverHead === g.id ? null : this.hoverHead; cx.notify(); })
        .when(this.pressed === w.id && this.over !== w.id, (el) => el.opacity(0.5))
        .when(this.pressed !== null && this.over === w.id && this.pressed !== w.id, (el) => el.child(
          div().absolute().left(0).right(0).h(2).bg(t.accent)
            .when(from < i, (line) => line.bottom(0))
            .when(from > i, (line) => line.top(0))))
        .on_mouse_down("left", () => { this.pressed = w.id; this.over = w.id; this.onName = this.nameDown === w.id; this.nameDown = null; })
        .when(Boolean(this.dragAgent) && this.dropSpace === w.id && this.dragAgent.space !== w.id, (el) => el.bg(alpha(t.accent ?? t.foreground, "2e")))
        .on_mouse_move((_e, cx) => {
          if (this.pressed !== null && this.over !== w.id) { this.over = w.id; cx.notify(); }
          if (this.dragAgent && this.dropSpace !== w.id) { this.dropSpace = w.id; cx.notify(); }
        })
        .on_mouse_up("left", (_e, cx) => {
          if (this.dragAgent || (this.pressed && this.pressed !== w.id)) { this.dropOn(w, cx); return; }
          const was = this.pressed;
          this.pressed = null;
          this.over = null;
          if (was && was !== w.id) run("space.move", { id: was, index: i + 1 });
          else if (was === w.id && (this.onName || g.members.length === 0)) run("space.select", { id: w.id });
          else if (was === w.id) { open ? this.folded.add(g.id) : this.folded.delete(g.id); this.saveFolded(); }
          this.onName = false;
          cx.notify();
        })
        .on_mouse_down("right", () => spaceMenu(w))
        .child(h_flex().flex_1().min_w(0)
          // The name only as wide as it is: the rest of the row is for folding.
          .child(div().id(`spn-${w.id}`).min_w(0).truncate().text_size(10.5).font_semibold().text_color(w.active ? t.foreground : t.dim)
            .hover((s) => s.text_color(t.foreground))
            .tooltip(`Go to ${w.name}`)
            .on_mouse_down("left", () => { this.nameDown = w.id; })
            .child(w.name.toUpperCase())))
        .when(!open && g.members.length > 0, (el) => el
          .when(Boolean(top) && top !== "idle", (el) => el.child(this.status(t, { status: top }, true)))
          .child(div().text_size(11).text_color(t.dim).child(String(g.members.length))))
        // A new tab in this space (the tab bar is often hidden now).
        .when(this.hoverHead === g.id, (el) => el.child(div().id(`new-${g.id}`).flex_none().size(22).flex().items_center().justify_center().rounded(4).text_color(t.foreground)
          .hover((s) => s.bg(t.raised).text_color(t.foreground))
          .tooltip(`New tab in ${w.name}`)
          .on_mouse_down("left", (_e, cx) => {
            cx.stop_propagation();
            run("space.select", { id: w.id });
            cx.timer.after(120, () => openNewMenu());
          })
          .child(svg("icons/sb14-plus.svg").size(14))))
        .when(g.members.length + (g.prs?.length ?? 0) > 0, (el) => el.child(div().id(`fold-${g.id}`).flex_none().size(22).flex().items_center().justify_center().rounded(4).text_color(this.hoverHead === g.id ? t.foreground : t.dim)
          .hover((s) => s.bg(t.raised).text_color(t.foreground))
          // On mouse down, so the header under it neither selects nor starts a drag.
          .on_mouse_down("left", (_e, cx) => {
            cx.stop_propagation();
            open ? this.folded.add(g.id) : this.folded.delete(g.id);
            this.saveFolded();
            cx.notify();
          })
          .child(svg(`icons/sb14-${open ? "chev-d" : "chev-r"}.svg`).size(14))));
    };
    // The rail: each space's letter, then its agents.
    const spaceLetter = (w) => h_flex()
      .id(`spc-${w.id}`)
      .h(28)
      .mt(4)
      .flex_none()
      .justify_center()
      .items_center()
      .tooltip(w.name)
      .on_click(() => run("space.select", { id: w.id }))
      .on_mouse_down("right", () => spaceMenu(w))
      .child(h_flex().size(18).rounded(5).bg(w.active ? t.selected : t.hover).items_center().justify_center().text_size(10.5).font_semibold().text_color(w.active ? t.foreground : t.dim)
        .child([...w.name][0]?.toUpperCase() ?? "?"));

    // A group's header; it folds the group. Folded, it says how many and the most urgent state.
    // Asleep: built like a space header (name, count, fold chevron), its rows quieter.
    const asleepHeader = (g) => {
      const open = !this.folded.has(g.id);
      return h_flex().id(g.id).mt(8).mb(2).px(8).h(30).flex_none().gap(6).items_center().rounded(6).cursor_pointer()
        .hover((x) => x.bg(t.hover))
        .tooltip("Sessions idle for over a day with no PR · open one or Wake it to bring it back for a day")
        .on_hover((on, cx) => { this.hoverHead = on ? g.id : this.hoverHead === g.id ? null : this.hoverHead; cx.notify(); })
        .on_click((_e, cx) => { open ? this.folded.add(g.id) : this.folded.delete(g.id); this.saveFolded(); cx.notify(); })
        .child(div().text_size(10.5).font_semibold().text_color(t.dim).child("ASLEEP"))
        .child(div().text_size(11).text_color(t.dim).child(String(g.members.length)))
        .child(div().flex_1())
        .child(div().flex_none().size(22).flex().items_center().justify_center().rounded(4).text_color(this.hoverHead === g.id ? t.foreground : t.dim)
          .child(svg(`icons/sb14-${open ? "chev-d" : "chev-r"}.svg`).size(14)));
    };
    const header = (g) => {
      if (g.asleep) return asleepHeader(g);
      const open = !this.folded.has(g.id);
      const top = g.members.reduce((m, a) => ((RANK[a.status] ?? 0) > (RANK[m] ?? 0) ? a.status : m), null);
      return h_flex()
        .id(g.id)
        .px(8)
        .pt(8)
        .h(30)
        .flex_none()
        .gap(6)
        .items_center()
        .text_size(11)
        .font_medium()
        .cursor_pointer()
        .hover((s) => s.text_color(t.foreground))
        .on_click((_e, cx) => {
          open ? this.folded.add(g.id) : this.folded.delete(g.id);
          cx.notify();
        })
        .child(div().truncate().text_color(t[g.status] ?? t.dim).child(g.label))
        .when(byPriority || !open, (el) => el.child(div().text_color(t.dim).child(String(g.members.length))))
        .child(div().flex_1())
        .when(!open, (el) => el
          .when(!byPriority && top && top !== "idle", (el) => el.child(this.status(t, { status: top }, true)))
          .child(svg("mods/workspace-chrome/chevron-right.svg").size(11).flex_none().text_color(t.dim)));
    };
    // What the keyboard moves over: headers and agent rows, in order; the cursor is drawn as a
    // ring over its row while this list has the keyboard.
    const keysHere = this.handle.is_focused?.() ?? false;
    const nav = [];
    if (this.jumpToFocused) {
      this.jumpToFocused = false;
      this.cur = -1;
    }
    const markEls = [];
    const mark = (el, item) => {
      const idx = nav.push(item) - 1;
      markEls[idx] = el;
      if (this.cur === -1 && item.kind === "agent" && item.a.focused) this.cur = idx;
      if (!keysHere || idx !== this.cur) return el;
      // The ring sits on the row itself: a header's top margin (8, none for the first) and
      // bottom margin (2) are outside it, and its corners match the header's (6).
      // The ring sits on the row itself: a header's own top margin is outside it; a collapsed
      // space row and a header are rounded 6, other rows 8.
      const head = item.kind === "group", round6 = head || item.kind === "space";
      const topGap = head ? (item.g.asleep ? 8 : 8) : 0, bottomGap = head && item.g.asleep ? 2 : 0;
      const ringed = div().relative().child(el).child(div().absolute().left(0).right(0).top(topGap).bottom(bottomGap).rounded(round6 ? 6 : 8).border_1().border_color(t.accent ?? t.foreground));
      markEls[idx] = ringed;
      return ringed;
    };
    // ---- Spaces as lines ------------------------------------------------------------------
    // A space is its rows with a line in its colour in the gutter on their left; folded or
    // empty, one 26 px row. Each row sits in a wrapper that draws its stretch of the line.
    const ease = { duration: 150, easing: "ease-out" };
    this.spaceCounts = {};
    for (const g of groups) if (g.space) this.spaceCounts[g.space.id] = g.members.length + (g.prs?.length ?? 0);
    const rows = [];
    // The line's stretch beside one wrapper: a 10 px target, the rest line and the bright line
    // stacked (width and left animate, the colour cross-fades by opacity).
    // Only the line's two ends are rounded (the first wrapper's top, the last's bottom), so the
    // stretches meet as one line.
    const lineSeg = (w, childAt, first = true, last = true) => {
      const { hi, line } = slotColors(t, slots[w.id]);
      const on = this.hoverLine === w.id;
      // One colour always (the space's line colour); the pointer only makes it a little wider.
      // The target is the gutter itself (14 wide, off the rows, so a row never lights up from
      // it); under the pointer the gutter gets a soft pill of the line's colour round the line.
      void hi;
      const bar = div().absolute().top(0).bottom(0).bg(line)
        .when(first, (x) => x.rounded_tl(2).rounded_tr(2)).when(last, (x) => x.rounded_bl(2).rounded_br(2))
        .left(on ? 10 : 11).w(on ? 6 : 4)
        .transition("width", ease).transition("left", ease);
      // The whole 20 px gutter is the target: the space left of the line counts too.
      return div().id(`ln-${w.id}-${childAt}`).absolute().left(-20).top(0).bottom(0).w(20).cursor_pointer()
        .on_hover((h, cx) => this.lineHover(w.id, childAt, h, cx))
        .on_mouse_move((e, cx) => {
          this.flagLocalY = e.local_position?.y ?? 0;
          if (this.pressed !== null && this.over !== w.id) { this.over = w.id; this.moved = true; cx.notify(); }
          if (this.dragAgent && this.dropSpace !== w.id) { this.dropSpace = w.id; cx.notify(); }
        })
        .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); this.pressed = w.id; this.over = w.id; this.moved = false; this.dragAgent = null; })
        .on_mouse_up("left", (_e, cx) => { cx.stop_propagation(); this.lineUp(w, cx); })
        .on_mouse_down("right", (e, cx) => { cx.stop_propagation(); this.openSpaceMenu(w, e.position); })
        // Opaque (the line mixed into the chrome), so the stretches meet without seams where
        // a see-through fill would double up at their edges.
        .child(div().absolute().left(5).w(16).top(0).bottom(0).bg(mixHex(line, t.chrome, 0.22)).opacity(on ? 1 : 0).transition("opacity", ease)
          .when(first, (x) => x.rounded_tl(6).rounded_tr(6)).when(last, (x) => x.rounded_bl(6).rounded_br(6)))
        .child(bar);
    };
    // One row of a space in its wrapper: the gaps, the line, the hover wash, the drop marks.
    const wrapRow = (g, el, k, n, firstSpace, opts = {}) => {
      const w = g.space;
      const { hi } = slotColors(t, slots[w.id]);
      const on = this.hoverLine === w.id;
      const first = k === 0, last = k === n - 1;
      const childAt = rows.length;
      const i = sp.findIndex((x) => x.id === w.id);
      const from = this.pressed === null ? -1 : sp.findIndex((x) => x.id === this.pressed);
      const target = this.pressed !== null && this.moved && this.over === w.id && this.pressed !== w.id;
      return div().id(`sw-${w.id}-${k}`).relative().flex_none()
        .when(first && !firstSpace, (e) => e.mt(12))
        .when(!last, (e) => e.pb(3))
        .when(this.pressed === w.id && this.moved, (e) => e.opacity(0.5))
        // The wash: one rounded block over the whole space while its line is hovered.
        // (No wash over the rows while the line is hovered: the gutter shows it.)
        .when(Boolean(this.dragAgent) && this.dropSpace === w.id && this.dragAgent.space !== w.id, (e) => e.child(div().absolute().left(0).right(0).top(0).bottom(0).rounded(8).bg(alpha(t.accent ?? t.foreground, "2e"))))
        .child(el)
        // The session in front: its own stretch of the line in the bright colour, a flat wash.
        .when(Boolean(opts.focused), (e) => e
          .child(div().absolute().left(0).right(0).top(0).bottom(last ? 0 : 3).rounded(8).bg(alpha(hi, "14")))
        )
        .child(lineSeg(w, childAt, first, last))
        .when(target && first && from > i, (e) => e.child(div().absolute().left(0).right(0).top(0).h(2).bg(t.accent)))
        .when(target && last && from < i, (e) => e.child(div().absolute().left(0).right(0).bottom(0).h(2).bg(t.accent)));
    };
    // A folded or empty space: one row with its name in its colour.
    const collapsedRow = (g) => {
      const w = g.space;
      const { hi } = slotColors(t, slots[w.id]);
      const n = g.members.length + (g.prs?.length ?? 0);
      const empty = n === 0;
      const top = g.members.reduce((m, a) => ((RANK[a.status] ?? 0) > (RANK[m] ?? 0) ? a.status : m), null);
      const dot = top === "blocked" ? t.blocked : top === "done" ? t.done : top === "working" ? t.working : null;
      const hot = this.hoverCollapsed === g.id;
      const stateWord = top === "blocked" ? "needs you" : top === "done" ? "done" : top === "working" ? "working" : null;
      const tip = empty ? `${w.name} · no sessions · click to select`
        : `${w.name} · ${n} session${n === 1 ? "" : "s"}${stateWord ? `, ${g.members.filter((a) => a.status === top).length} ${stateWord}` : ""} · click to open`;
      const tool = (id, icon, tipText, fn) => div().id(id).size(20).flex().items_center().justify_center().rounded(5).text_color(t.muted)
        .hover((x) => x.bg(t.raised).text_color(t.foreground)).tooltip(tipText)
        .on_mouse_down("left", (_e, cx) => { cx.stop_propagation(); fn(cx); cx.notify(); })
        .child(svg(`icons/sb14-${icon}.svg`).size(14));
      return h_flex().id(`cr-${g.id}`).relative().h(26).px(8).gap(6).items_center().rounded(6).cursor_pointer()
        .bg(alpha(hi, "12")).hover((x) => x.bg(alpha(hi, "1f")))
        .tooltip(tip)
        .on_hover((h, cx) => { this.hoverCollapsed = h ? g.id : this.hoverCollapsed === g.id ? null : this.hoverCollapsed; cx.notify(); })
        .on_mouse_move((_e, cx) => {
          if (this.pressed !== null && this.over !== w.id) { this.over = w.id; this.moved = true; cx.notify(); }
          if (this.dragAgent && this.dropSpace !== w.id) { this.dropSpace = w.id; cx.notify(); }
        })
        .on_mouse_up("left", (_e, cx) => {
          if (this.dragAgent || (this.pressed && this.pressed !== w.id)) { this.dropOn(w, cx); return; }
          if (empty) run("space.select", { id: w.id }); else this.toggleSpace(w.id);
          cx.notify();
        })
        .on_mouse_down("right", (e, cx) => { cx.stop_propagation(); this.openSpaceMenu(w, e.position); })
        .child(div().flex_1().min_w(0).truncate().text_size(10.5).font_semibold().text_color(hi).child(w.name.toUpperCase()))
        .when(!empty && Boolean(dot), (e) => e.child(div().size(6).flex_none().rounded(3).bg(dot)))
        .when(!empty, (e) => e.child(div().flex_none().text_size(11).text_color(t.dim).child(String(n))))
        .when(hot, (e) => e.child(h_flex().absolute().top(1).right(2).p(1).gap(1).rounded(7).border_1().border_color(t.border).bg(t.popover)
          .when(!empty, (x) => x.child(tool(`cr-open-${g.id}`, "chev-d", `Expand ${w.name}`, () => this.toggleSpace(w.id))))));
    };

    if (collapsed) {
      rows.push(...groups.flatMap((g) => [...(g.space ? [spaceLetter(g.space)] : []), ...g.members.flatMap(withKids)]));
    } else {
      let seenSpace = false;
      for (const g of groups) {
        if (!g.space) {
          // Pinned, Other, Asleep: their header and rows as built, 3 apart.
          const head = mark(header(g), { kind: "group", g });
          rows.push(div().pb(3).child(head));
          if (markEls.at(-1) === head) markEls[markEls.length - 1] = rows.at(-1);
          if (this.folded.has(g.id)) continue;
          for (const [i, a] of g.members.entries()) {
            let made;
            if (g.asleep) made = [mark(sleeperRow(a, keysHere && nav.length === this.cur), { kind: "agent", a, g, name: custom.get(a.address) ?? label(a), subs: false, approved: false, asleep: true })];
            else { const [first, ...subs] = withKids(a, i); made = [mark(first, { kind: "agent", a, g, name: custom.get(a.address) ?? label(a), subs: subs.length > 0, approved: false }), ...subs]; }
            for (const el of made) {
              const box = div().pb(3).child(el);
              const at = markEls.indexOf(el);
              if (at >= 0) markEls[at] = box;
              rows.push(box);
            }
          }
          continue;
        }
        const firstSpace = !seenSpace;
        seenSpace = true;
        const n = g.members.length + (g.prs?.length ?? 0);
        // Folded or empty: one row.
        if (n === 0 || this.folded.has(g.id)) {
          const el = mark(collapsedRow(g), { kind: "space", g, empty: n === 0 });
          const box = wrapRow(g, el, 0, 1, firstSpace);
          markEls[markEls.indexOf(el)] = box;
          rows.push(box);
          if (this.jumpToSpace === g.id) { this.cur = nav.length - 1; this.jumpToSpace = null; }
          continue;
        }
        // Expanded: every row of the space, each in its wrapper.
        const made = [];
        for (const [i, a] of g.members.entries()) {
          const jn = joined.get(a.address);
          const name = custom.get(a.address) ?? label(a);
          if (jn) {
            const [w0, ...more] = workRow(a, jn);
            made.push({ el: mark(w0, { kind: "agent", a, g, name, subs: false, approved: false }), focused: a.focused });
            for (const x of more) made.push({ el: x });
          } else {
            const [first, ...subs] = withKids(a, i);
            made.push({ el: mark(first, { kind: "agent", a, g, name, subs: subs.length > 0 || this.tree(all, a.address).length > 0, approved: Boolean(prPaneOf(a)) && Object.entries(shared("review.mine") ?? {}).some(([k, v]) => v?.state === "APPROVED" && k.endsWith(`#${((a.tab_name ?? "").match(/#(\d+)/) ?? [])[1]}`)) }), focused: a.focused });
            for (const x of subs) made.push({ el: x });
          }
        }
        for (const p of g.prs ?? []) {
          const [r0, ...more] = prRow(p, g.space);
          made.push({ el: mark(r0, { kind: "pr", pr: p.group?.at(-1) ?? p, g }) });
          for (const x of more) made.push({ el: x });
        }
        if (this.jumpToSpaceFirst === g.id) { this.cur = nav.findIndex((x) => x.g === g); this.jumpToSpaceFirst = null; }
        made.forEach((m, k) => {
          const box = wrapRow(g, m.el, k, made.length, firstSpace, { focused: m.focused });
          const at = markEls.indexOf(m.el);
          if (at >= 0) markEls[at] = box;
          rows.push(box);
        });
      }
    }
    if (this.cur === -1) this.cur = 0;
    this.nav = nav;
    // j/k keep the cursor's row in view: its place among the list's children.
    this.cursorChild = rows.indexOf(markEls[this.cur]);
    if (keysHere && this.cur !== this.scrolledTo) {
      const childAt = this.cursorChild;
      this.scrolledTo = this.cur;
      if (childAt >= 0) cx.timer.after(0, () => this.listScroll.scroll_to_item(childAt));
    }
    this.cur = Math.max(0, Math.min(this.cur, nav.length - 1));

    // The dashboards, one icon each, above the spaces: the one shown is marked, Review and
    // Tasks say how many wait. A click goes there (the Home space stays behind the scenes).
    const ICON = { agents: "icons/sb18-agents.svg", review: "icons/sb18-compare.svg", tasks: "icons/sb18-tasks.svg",
      worktrees: "icons/sb18-branch.svg", stats: "icons/sb18-stats.svg", news: "icons/sb18-news.svg" };
    const hs = homeSpace();
    const reviewN = (shared("review.feed")?.prs ?? []).length;
    const tasksC = shared("tasks.count");
    const homeRow = (vertical) => (vertical ? v_flex() : h_flex()).flex_none().gap(2).items_center()
      .when(!vertical, (el) => el.px(10).pt(10).pb(6))
      .when(vertical, (el) => el.pt(8).pb(4))
      .children(HOME.map(([id, name, mod]) => {
        const on = Boolean(hs?.active) && Boolean(homeTabOf(hs, mod)?.active);
        const n = id === "tasks" ? (tasksC?.inProgress || 0) : 0;
        return div().id(`hm-${id}`).relative().h(32).when(vertical, (e) => e.w(32).flex_none()).when(!vertical, (e) => e.flex_1()).flex().items_center().justify_center().rounded(7).cursor_pointer()
          .when(on, (el) => el.bg(t.selected))
          .hover((s) => s.bg(t.hover))
          .tooltip(id === "review" ? `${name} · ${reviewN} waiting` : id === "tasks" && tasksC ? `${name} · ${tasksC.inProgress} in progress, ${tasksC.total} in all` : name)
          .on_click((_e, cx) => goHome(id, cx))
          .child(svg(ICON[id] ?? "mods/workspace-chrome/square.svg").size(18).text_color(on ? t.foreground : t.muted))
          // Only Tasks has a badge (quiet); Review's requests live in the Review section below.
          .when(n > 0 && id === "tasks", (el) => el.child(div().absolute().top(1).right(0).min_w(13).h(13).px(3).rounded(7).bg(alpha(t.working, "33"))
            .flex().items_center().justify_center().text_size(9).font_semibold().text_color(t.working).child(String(n))));
      }))
      // New: which space, then a terminal or an agent (my-new), or a new space.
      .child(div().id("hm-new").h(32).when(vertical, (e) => e.w(32).flex_none()).when(!vertical, (e) => e.flex_1()).flex().items_center().justify_center().rounded(7).cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .tooltip("New tab or space")
        .on_click(() => openNewMenu())
        .child(svg("icons/sb18-plus.svg").size(18).text_color(t.muted)));

    // Servers: the dev servers listening here, a block of its own at the foot (right above
    // Review). One line by default: its count and ports; open, every server as a row.
    const servers = this.servers?.servers ?? [];
    const srvOpen = this.serversOpen ?? false;
    const srvRow = (v) => {
      const r = REPO_DIRS.find((x) => v.cwd === x.dir || v.cwd.startsWith(`${x.dir}/`));
      const rest = r ? v.cwd.slice(r.dir.length + 1).split("/") : [];
      const where = r ? [r.id, rest[0] === "wt" ? rest[1] : rest[0]].filter(Boolean).join(" · ") : (v.cwd.split("/").filter((x) => !["apps", "web", "native"].includes(x)).pop() ?? v.cwd);
      const url = `http://localhost:${v.port}`;
      const armed = this.stopArm?.pid === v.pid && now - this.stopArm.at < 4000;
      return h_flex().id(`srv-${v.port}`).h(28).px(8).gap(9).flex_none().items_center().rounded(7).cursor_pointer()
        .hover((x) => x.bg(t.hover))
        .tooltip(`${url} · ${v.kind ?? "server"} · pid ${v.pid}\n${v.cwd.replace(home(), "~")}${v.branch ? ` · ${v.branch}` : ""}${v.up ? "" : "\nnot answering"}`)
        .on_click(() => exec("open", [url]).catch(() => {}))
        .on_mouse_down("right", (_e, cx) => {
          cx.stop_propagation();
          const items = [["Open in browser", "open-url", { url }], ["Copy URL", "act", { mod: "my-agents", do: "copy", text: url }],
            ...(v.terminal ? [["Show terminal", "act", { mod: "my-agents", do: "showTerminal", terminal: v.terminal }]] : []),
            ["Stop server", "act", { mod: "my-agents", do: "armStop", pid: v.pid }, { sep: true }]];
          openOverlay({ mod: "my-menu", kind: "popup", width: 220, height: spaceMenuHeight(items, false), props: { tab: "items", items, compact: true } });
        })
        .child(div().w(14).flex_none().flex().justify_center().child(div().size(7).rounded(4).bg(v.up ? t.ansi2 : t.dim)))
        .child(div().flex_none().font_family("JetBrains Mono").text_size(12).text_color(t.foreground).child(`:${v.port}`))
        .child(div().flex_1().min_w(0).truncate().text_size(12.5).text_color(t.muted).child(`${where}${v.kind ? ` · ${v.kind}` : ""}`))
        // Stop asks once more, on the row itself: a red button in the age's place for 4 s.
        .when(!armed, (e) => e.child(div().flex_none().text_size(11).text_color(t.dim).child(v.age ? duration(v.age * 1000) : "")))
        .when(armed, (e) => e.child(div().id(`srv-stop-${v.port}`).flex_none().h(20).px(7).flex().items_center().rounded(5)
          .bg(alpha(t.blocked, "26")).text_size(11).font_semibold().text_color(t.blocked).hover((x) => x.bg(alpha(t.blocked, "40")))
          .on_click((_e, cx) => { cx.stop_propagation(); this.stopArm = null; exec("kill", ["-TERM", String(v.pid)]).catch(() => {}); cx.timer.after(1500, (cx) => this.scanServers(cx)); cx.notify(); })
          .child(`Stop :${v.port}?`)));
    };
    const serversBlock = !collapsed && servers.length ? v_flex().id("srv-block").flex_none().border_b(1).border_color(t.border).px(8).pb(4)
      // The row: a server icon, then one small chip per port (a dot, green while it answers,
      // and the port); a chip opens its localhost, the rest of the row opens the list.
      .child(h_flex().id("srv-head").h(32).pl(8).pr(4).gap(8).items_center().rounded(7).cursor_pointer()
        .hover((x) => x.bg(t.hover))
        .tooltip(`${servers.length} dev server${servers.length === 1 ? "" : "s"} on localhost · click to ${srvOpen ? "hide" : "list"} them`)
        .on_click((_e, cx) => { this.serversOpen = !srvOpen; try { localStorage.setItem("serversOpen", this.serversOpen ? "1" : ""); } catch {} cx.notify(); })
        .child(svg("icons/sb18-server.svg").size(14).flex_none().text_color(t.muted))
        .child(h_flex().flex_1().min_w(0).gap(4).overflow_hidden().children(servers.map((v) => h_flex().id(`srv-chip-${v.port}`).flex_none().h(20).px(6).gap(5).items_center()
          .rounded(5).bg(t.hover).cursor_pointer()
          .hover((x) => x.bg(t.raised))
          .tooltip(`localhost:${v.port}${v.kind ? ` · ${v.kind}` : ""} · click to open`)
          .on_click((_e, cx) => { cx.stop_propagation(); exec("open", [`http://localhost:${v.port}`]).catch(() => {}); })
          .child(div().size(6).rounded(3).bg(v.up ? t.ansi2 : t.dim))
          .child(div().font_family("JetBrains Mono").text_size(11.5).text_color(t.foreground).child(String(v.port))))))
        .child(div().flex_none().size(22).flex().items_center().justify_center().text_color(t.dim).child(svg(`icons/sb14-${srvOpen ? "chev-u" : "chev-d"}.svg`).size(14))))
      .when(srvOpen, (e) => e.child(v_flex().id("srv-list").max_h(260).overflow_y_scrollbar().gap(2).children(servers.map(srvRow))))
      : null;

    return v_flex()
      .id("ag-root")
      .size_full()
      .min_h(0)
      .bg(t.chrome)
      .border_t(1)
      .border_color(t.border)
      .text_size(13)
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.onKey(e, cx))
      .child(homeRow(collapsed))
      // Servers, right under the dashboards' row (folded to one line, it opens downwards).
      .when(Boolean(serversBlock), (el) => el.child(serversBlock))
      .child(v_flex().id("ag-list").relative().flex_1().min_h(0).px(collapsed ? 0 : 8).when(!collapsed, (e) => e.pl(20)).pt(4).pb(8).overflow_y_scrollbar().mode("always").track_scroll(this.listScroll)
        // A drag let go outside a header ends there.
        .on_mouse_up("left", (_e, cx) => { if (this.pressed !== null || this.dragAgent) { this.pressed = null; this.over = null; this.dragAgent = null; this.dropSpace = null; cx.notify(); } })
        // Each child measured (zz centres by these heights).
        .children(collapsed ? rows : rows.map((r, i) => div().id(`agl-${i}`).w_full().flex_none().on_size_change((size) => { (this.rowH ??= [])[i] = size.height; }).child(r)))
        // The flag: drawn last so no row paints over it; at the pointer's height on the line.
        .when(!collapsed && Boolean(this.flagFor) && (this.spaceCounts?.[this.flagFor] ?? 0) > 0, (el) => {
          const w = sp.find((x) => x.id === this.flagFor);
          if (!w) return el;
          const { hi } = slotColors(t, slots[w.id]);
          const folded = this.folded.has(`sp-${w.id}`);
          const h = this.rowH ?? [];
          const y = 4 + h.slice(0, this.flagChild ?? 0).reduce((n, x) => n + (x ?? 0), 0) + Math.max(0, (this.flagLocalY ?? 0) - 4);
          const seg = (id, raised) => h_flex().id(id).h(22).px(7).gap(5).items_center().rounded(5).text_size(11.5).text_color(t.foreground).cursor_pointer()
            .when(raised, (x) => x.bg(t.raised)).hover((x) => x.bg(t.raised));
          return el.child(h_flex().id("sp-flag").absolute().left(28).top(y).h(26).p(1).gap(1).items_center().rounded(7).border_1().border_color(t.border).bg(t.popover)
            .on_hover((on, cx) => {
              this.flagHot = on;
              if (!on) cx.timer.after(100, (cx) => { if (this.flagHot || this.lineHot === w.id) return; this.flagFor = null; if (this.hoverLine === w.id) this.hoverLine = null; cx.notify(); });
              cx.notify();
            })
            .child(seg("sp-flag-fold", true).on_click((_e, cx) => { this.toggleSpace(w.id); this.hoverLine = null; cx.notify(); })
              .child(svg(`icons/sb14-${folded ? "chev-d" : "chev-u"}.svg`).size(14).text_color(t.muted))
              .child(div().child(folded ? "Expand " : "Collapse "))
              .child(div().ml(-4).font_semibold().text_color(hi).child(w.name.toUpperCase()))));
        }))
      .when(collapsed, (el) =>
        el.child(
          h_flex()
            .h(28)
            .items_center()
            .justify_center()
            .child(
              div()
                .id("collapse")
                .text_size(13)
                .text_color(t.dim)
                .hover((s) => s.text_color(t.foreground))
                .on_click(toggleSidebar)
                .child("»"),
            ),
        ),
      );
  }
}
