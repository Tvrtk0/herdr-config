// The one owner of GitHub PR data. It fetches the PRs that ask for your review and your own
// open PRs (one GraphQL search per section), works out their stacks from each repo's head and
// base branches, and publishes both in one shape: shared "review.feed" (requested) and
// "review.own" (yours), each { at, error, loading, prs }. The Review dashboard, the sidebar,
// the picker and my-agents only read those. It sits in both layouts and keeps running while
// the sidebar is hidden.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
const alpha = (c, a) => (c.length === 9 ? c.slice(0, 7) : c) + a;
import { exec, theme, layout, run, spaces, agents, shared, setShared, home, panes, focused, nextCommand, readTextFile, appHome, window, openOverlay, closeOverlay, props, playSound, settings } from "herdr";
// my-menu's metrics (a mod can't import another's file; keep these in step with my-menu's
// MENU_* constants): item 31, separator 9 before a ".close" item, padding 5 and frame 1 a side.
function menuHeight(list) {
  const seps = list.filter((it, i) => i > 0 && String(it[1]).endsWith(".close")).length;
  return 2 * (5 + 1) + list.length * 31 + seps * 9;
}

// One pane of a tab at a time: zoom the next pane (the agent after the PR, the PR
// after the agent) and give it the keyboard. With no pane zoomed, the one not
// focused comes up.
function swapZoom(tabId) {
  const ps = panes().filter((p) => p.tab === tabId);
  // A Claude reader and its prompt are one view, not two to swap.
  if (ps.length < 2 || ps.some((p) => (p.mod === "claude-reader" || p.mod === "claude-steps"))) return;
  const zoomed = ps.find((p) => p.zoomed);
  const cur = zoomed ?? ps.find((p) => p.focused) ?? ps[0];
  const next = ps[(ps.indexOf(cur) + 1) % ps.length];
  if (zoomed) run("pane.zoom", { pane: zoomed.pane });
  run("pane.zoom", { pane: next.pane });
  run("pane.focus", { pane: next.pane });
}

// The space PR tabs open in, by name, and the mod its Home tab shows.
const REVIEW_SPACE = "review";
const HOME_MOD = "review-dashboard";
// Kept in step with pr-diff: "owner/repo#123" → { tab } its review agent runs in.
const AGENTS_KEY = "pr-diff.agents";

// Each time Herdr's focused pane changes it is stamped here, so a focusable mod
// (pr-diff, review-dashboard) shown by it takes the keyboard without a click.
const FOCUS_KEY = "focus.moved";

const EVERY = 5 * 60 * 1000;
// Which repos, folders and review skills: machine-local, read from
// ~/.config/herdr-app/local.json (outside the dotfiles repo; local.example.json shows its shape).
const LOCAL = readTextFile(`${appHome()}/local.json`)
  .then((t) => { try { return JSON.parse(t ?? "{}") ?? {}; } catch { return {}; } })
  .catch(() => ({}));
// Which review skill runs for a repo, and in which folder; from local.json.
const REVIEWERS = { default: { dir: "~", skill: "/comment-pr-frontend" } };
// Repos listed first, in this order; the rest follow by name. From local.json.
const FIRST = [];
// Repos that list only the PRs still needing a review, as on the Review Dashboard.
const ONLY_NEEDING = [];

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

function age(iso, now) {
  const m = Math.floor((now - Date.parse(iso)) / 60000);
  if (m < 60) return `${Math.max(m, 1)}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

// ---- Sounds -------------------------------------------------------------------------------
// Four: done (your own work finished: agents, checks, a review you posted), arrived (someone
// else did something: approved, merged, commented, asked for a review, a task), needs-you (it
// waits on you, whoever caused it), failed (it went wrong). Herdr plays done and needs-you for
// agents itself.
function sound(name) {
  if (settings()?.sounds?.enabled === false) return;
  playSound(name === "done" ? "done" : name === "needs-you" ? "blocked" : `sounds/${name}.mp3`);
}

// What changed between two fetches, as the one sound that says the most (one at a time: a
// burst after a long sleep plays once). Nothing on the first fetch, which only sets the base.
function soundFor(before, after) {
  if (!before) return null;
  const key = (p) => `${p.repo}#${p.number}`;
  const was = new Map((before.own ?? []).map((p) => [key(p), p]));
  const heard = [];
  for (const p of after.own) {
    const o = was.get(key(p));
    if (!o) continue;
    const theirs = (x) => (x.comments ?? 0) - (x.mineComments ?? 0);
    if ((p.ci === "FAILURE" || p.ci === "ERROR") && p.ci !== o.ci) heard.push("failed");
    if (p.changes > (o.changes ?? 0)) heard.push("needs-you");
    if (p.approvals > (o.approvals ?? 0)) heard.push("arrived");
    if (p.ci === "SUCCESS" && o.ci && o.ci !== "SUCCESS") heard.push("done");
    if (theirs(p) > theirs(o)) heard.push("arrived");
  }
  // Gone from your open PRs with its branch among the closed ones: merged (or closed).
  const closed = new Set(after.closedBranches ?? []);
  for (const o of before.own ?? []) if (!after.own.some((p) => key(p) === key(o)) && closed.has(`${o.repo}:${o.headRefName}`)) heard.push("arrived");
  const asked = new Set((before.feed ?? []).map(key));
  if (after.feed.some((p) => !asked.has(key(p)))) heard.push("arrived");
  for (const s of ["failed", "needs-you", "done", "arrived"]) if (heard.includes(s)) return s;
  return null;
}

// ---- GitHub data ------------------------------------------------------------------------

const QUERY = `query($q:String!){search(query:$q,type:ISSUE,first:60){nodes{... on PullRequest{
number title url isDraft createdAt updatedAt additions deletions changedFiles headRefName baseRefName mergeStateStatus
author{__typename login} repository{nameWithOwner}
latestReviews(first:30){nodes{author{login} state}}
reviewThreads(first:100){nodes{isResolved comments(first:50){totalCount nodes{author{login}}}}}
comments(first:100){nodes{createdAt author{__typename login}}}
reviews(first:50){nodes{body submittedAt author{__typename login}}}
commits(last:1){nodes{commit{statusCheckRollup{state}}}}}}}}`;

// What is fetched: review requests, your own PRs, and per repo marked onlyNeedingReview in
// local.json only its PRs that still need a review (review:required).
const SECTIONS = [
  { id: "waiting", q: "is:open is:pr review-requested:@me archived:false" },
  { id: "mine", q: "is:open is:pr author:@me archived:false" },
  // Your recently closed or merged PRs: only their branches are published, so a branch whose PR
  // is done is not taken for one that still has none.
  { id: "mineClosed", q: "is:closed is:pr author:@me archived:false sort:updated-desc" },
];

// Your GitHub login, to tell your comments from the others'.
let ME = null;

// One PR, the shape every reader gets.
function shape(p) {
  const reviews = p.latestReviews?.nodes ?? [];
  const threads = p.reviewThreads?.nodes ?? [];
  const human = (a) => a?.__typename !== "Bot";
  const created = p.createdAt, updated = p.updatedAt, repo = p.repository.nameWithOwner;
  return {
    repo, repository: { nameWithOwner: repo },
    number: p.number, title: p.title, url: p.url, draft: p.isDraft,
    author: p.author?.login ?? "ghost", authorIsBot: p.author?.__typename === "Bot",
    headRefName: p.headRefName, baseRefName: p.baseRefName, branch: p.headRefName,
    created, updated, createdAt: created, updatedAt: updated,
    add: p.additions, del: p.deletions, files: p.changedFiles,
    approvals: reviews.filter((r) => r.state === "APPROVED").length,
    changes: reviews.filter((r) => r.state === "CHANGES_REQUESTED").length,
    threads: threads.length,
    openThreads: threads.filter((t) => !t.isResolved).length,
    // Of the open threads: those where someone else spoke last (waiting on you) and those you
    // answered last (waiting on them, only not marked resolved yet).
    todoThreads: threads.filter((t) => !t.isResolved && (t.comments?.nodes ?? []).at(-1)?.author?.login !== ME).length,
    repliedThreads: threads.filter((t) => !t.isResolved && Boolean(ME) && (t.comments?.nodes ?? []).at(-1)?.author?.login === ME).length,
    // Top-level comments (the conversation and review text) from people, with nothing from you
    // in the conversation after them. GitHub has no resolved state for these.
    topOpen: (() => {
      const mineAt = (p.comments?.nodes ?? []).filter((c) => c.author?.login === ME).map((c) => Date.parse(c.createdAt));
      const lastMine = mineAt.length ? Math.max(...mineAt) : 0;
      const theirs = [
        ...(p.comments?.nodes ?? []).filter((c) => human(c.author) && c.author?.login !== ME).map((c) => Date.parse(c.createdAt)),
        ...(p.reviews?.nodes ?? []).filter((r) => (r.body ?? "").trim() && human(r.author) && r.author?.login !== ME).map((r) => Date.parse(r.submittedAt)),
      ];
      return theirs.filter((at) => at > lastMine).length;
    })(),
    // Every comment a person left: on lines (replies too), in the conversation, as review text.
    comments: threads.reduce((n, t) => n + (t.comments?.totalCount ?? 0), 0)
      + (p.comments?.nodes ?? []).filter((c) => human(c.author)).length
      + (p.reviews?.nodes ?? []).filter((r) => (r.body ?? "").trim() && human(r.author)).length,
    mineComments: !ME ? 0 : threads.reduce((n, t) => n + (t.comments?.nodes ?? []).filter((c) => c.author?.login === ME).length, 0)
      + (p.comments?.nodes ?? []).filter((c) => c.author?.login === ME).length
      + (p.reviews?.nodes ?? []).filter((r) => (r.body ?? "").trim() && r.author?.login === ME).length,
    ci: p.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state ?? null,
    // What stands between it and the merge button: CLEAN, BEHIND, BLOCKED, DIRTY, UNSTABLE...
    merge: p.mergeStateStatus ?? null,
    stack: null,
  };
}

// A PR's stack among its repo's open PRs (head and base branches): the chain from the PR on
// a branch no other PR has, down to the last one built on it. Null when it stands alone.
function stackOf(pr, all) {
  if (!all?.length) return null;
  const byHead = new Map(all.map((p) => [p.headRefName, p]));
  const me = all.find((p) => p.number === pr.number);
  if (!me) return null;
  let root = me;
  for (let i = 0; i < 40 && byHead.has(root.baseRefName); i++) root = byHead.get(root.baseRefName);
  const chain = [root];
  for (let i = 0; i < 40; i++) {
    const kid = all.find((p) => p.baseRefName === chain.at(-1).headRefName);
    if (!kid) break;
    chain.push(kid);
  }
  if (chain.length < 2) return null;
  const at = chain.findIndex((p) => p.number === pr.number);
  return { root: `${pr.repo}#${chain[0].number}`, at, of: chain.length, base: root.baseRefName, chain: chain.map((p) => ({ number: p.number, title: p.title })) };
}

const rankRepo = (r) => {
  const i = FIRST.indexOf(r);
  return i === -1 ? FIRST.length : i;
};

// The PR view in front within its tab: a review agent split beside it may hold the zoom.
function showPrPane(tabId) {
  const ps = panes().filter((p) => p.tab === tabId);
  const view = ps.find((p) => p.mod === "pr-diff");
  if (!view) return;
  const zoomed = ps.find((p) => p.zoomed);
  if (zoomed && zoomed.pane !== view.pane) { run("pane.zoom", { pane: zoomed.pane }); run("pane.zoom", { pane: view.pane }); }
  run("pane.focus", { pane: view.pane });
}

export default class ReviewPrs extends View {
  init(_props, cx) {
    // The +N menu copy only draws its list.
    if (props()?.moreRepos) return;
    this.handle = cx.focus_handle();
    this.cur = 0;
    // keys.json binds cmd-ctrl-a to "review-prs.swap"; this panel is always shown, so it can
    // switch the shown tab between its PR and its agent from either pane.
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        if (c === "swap") { const f = focused(); if (f) swapZoom(f.tab); }
        // The dashboard's Refresh, and anyone else's.
        if (c === "refresh") this.refresh(cx);
        // A right-click menu's choice.
        if (c === "menuact") {
          const m = shared("menu.act");
          if (m?.mod === "review-prs" && Date.now() - (m.at ?? 0) < 5000) {
            setShared("menu.act", null);
            // Once more after the menu closes: focus goes back to the pane it came from, and
            // in a zoomed tab the zoom follows focus, so a review agent would take it again.
            if (m.do === "open") { this.diff(m.pr); cx.timer.after(200, () => this.diff(m.pr)); }
            if (m.do === "review") this.reviewRow?.(m.pr, cx);
            if (m.do === "agent") { this.showAgent?.(m.pr); cx.timer.after(200, () => this.showAgent?.(m.pr)); }
            if (m.do === "close") { const a = this.agentOfRow?.(m.pr); if (a) this.closeAgent(a, `${m.pr.repo}#${m.pr.number}`, cx); }
          }
        }
        // ⌥[ / ⌥]: the Review repo tabs.
        if (c === "tab:prev" || c === "tab:next") this.stepTab(c.endsWith("next") ? 1 : -1, cx);
        // cmd-shift-r, or Tab from the sidebar's list: the keys to this section and back.
        if (c === "focus") { if (this.handle?.is_focused?.()) this.giveBack(cx); else { this.prevPane = focused()?.pane ?? this.prevPane; this.handle?.focus(); } }
        // The picker's Review scope: open the PR it put in shared "review.open".
        if (c === "open") { const pr = shared("review.open"); if (pr?.repository) this.diff(pr); }
        cx.notify();
      }
    });
    // What was published last (it outlives restarts): shown at once, with its age, until the
    // first fetch lands.
    this.prs = shared("review.feed")?.prs ?? [];
    this.folded = new Set(JSON.parse(localStorage.getItem("folded") ?? "[]"));
    // Icons live where Herdr looks for them; a new file in the linked mod is not seen until restart.
    for (const n of ["home", "refresh"]) exec("cp", ["-n", `${appHome()}/mods/review-prs/${n}.svg`, `${appHome()}/icons/review-prs-${n}.svg`]).catch(() => {});
    cx.timer.every(EVERY, (cx) => { if (window()?.visible !== false) this.refresh(cx); });
    // Draft counts of the review agents (review-drafts' files), and the section's size.
    this.drafts = {};
    cx.timer.every(8000, (cx) => { if (window()?.visible !== false) this.loadDrafts(cx); });
    this.loadDrafts(cx);
    try { this.share = Number(localStorage.getItem("share")) || 0.44; } catch { this.share = 0.44; }
    try { this.repoTab = localStorage.getItem("repoTab") || null; } catch {}
    try { this.order = JSON.parse(localStorage.getItem("repoOrder") ?? "[]"); } catch { this.order = []; }
    cx.spawn(async (cx) => {
      const local = await LOCAL;
      const repos = local.reviewRepos ?? [];
      Object.assign(REVIEWERS, local.reviewers ?? {});
      if (local.defaultReviewer) REVIEWERS.default = local.defaultReviewer;
      FIRST.splice(0, FIRST.length, ...repos.map((r) => r.repo));
      ONLY_NEEDING.splice(0, ONLY_NEEDING.length, ...repos.filter((r) => r.onlyNeedingReview).map((r) => r.repo));
      for (const repo of ONLY_NEEDING) {
        if (!SECTIONS.some((x) => x.id === `only:${repo}`)) SECTIONS.push({ id: `only:${repo}`, q: `repo:${repo} is:pr is:open review-requested:@me -review:approved -review:changes_requested archived:false` });
      }
      if (!ME) {
        const r = await exec("gh", ["api", "user", "--jq", ".login"]).catch(() => null);
        if (r?.code === 0) ME = r.stdout.trim() || null;
      }
      this.refresh(cx);
    });
  }

  // Both lists' state, published together: loading and error for every reader.
  publish(patch) {
    const feed = shared("review.feed") ?? {}, own = shared("review.own") ?? {};
    setShared("review.feed", { ...feed, ...patch.common, ...(patch.feed ?? {}) });
    setShared("review.own", { ...own, ...patch.common, ...(patch.own ?? {}) });
  }

  // One fetch in flight at a time; a gh that does not answer in 30 s gives up and says so.
  refresh(cx) {
    if (this.inFlight && Date.now() - this.inFlight < 30000) return;
    const run = (this.runId = (this.runId ?? 0) + 1);
    this.inFlight = Date.now();
    this.publish({ common: { loading: true } });
    cx.timer.after(30000, () => {
      if (this.runId !== run || !this.inFlight) return;
      this.inFlight = 0;
      this.publish({ common: { loading: false, error: "GitHub did not answer in 30 s" } });
    });
    cx.spawn(async (cx) => {
      try {
        const results = await Promise.all(SECTIONS.map((x) => exec("gh", ["api", "graphql", "-f", `q=${x.q}`, "-f", `query=${QUERY}`])));
        const data = {};
        SECTIONS.forEach((x, i) => {
          const r = results[i];
          if (r.code !== 0) throw new Error((r.stderr || "").trim().split("\n").pop() || `gh exited ${r.code}`);
          data[x.id] = (JSON.parse(r.stdout)?.data?.search?.nodes ?? []).filter((p) => p.number).map(shape);
        });
        // Requested: every request, but a repo marked onlyNeedingReview from its own search.
        const only = new Set(ONLY_NEEDING);
        const requested = [...(data.waiting ?? []).filter((p) => !only.has(p.repo)),
          ...SECTIONS.filter((x) => x.id.startsWith("only:")).flatMap((x) => data[x.id] ?? [])];
        const own = data.mine ?? [];
        // Stacks: each repo's open PRs, head and base, one cheap list per repo.
        const repos = [...new Set([...requested, ...own].map((p) => p.repo))];
        const lists = await Promise.all(repos.map((r) => exec("gh", ["pr", "list", "--repo", r, "--state", "open", "--limit", "200", "--json", "number,headRefName,baseRefName,title"])));
        const byRepo = {};
        repos.forEach((r, i) => { try { byRepo[r] = lists[i].code === 0 ? JSON.parse(lists[i].stdout || "[]") : []; } catch { byRepo[r] = []; } });
        for (const p of [...requested, ...own]) p.stack = stackOf(p, byRepo[p.repo]);
        // Oldest request first (what has waited longest), known repos in local.json's order.
        requested.sort((a, b) => rankRepo(a.repo) - rankRepo(b.repo) || Date.parse(a.created) - Date.parse(b.created));
        own.sort((a, b) => Date.parse(b.created) - Date.parse(a.created));
        if (this.runId !== run) return;
        const at = Date.now();
        // The sound for what changed since the last fetch (none for the first one).
        const prevFeed = shared("review.feed"), prevOwn = shared("review.own");
        const before = prevFeed?.at && prevOwn?.at ? { feed: prevFeed.prs ?? [], own: prevOwn.prs ?? [] } : null;
        const say = soundFor(before, { feed: requested, own, closedBranches: (data.mineClosed ?? []).map((p) => `${p.repo}:${p.headRefName}`) });
        if (say) sound(say);
        this.publish({ common: { at, error: null, loading: false }, feed: { prs: requested }, own: { prs: own, closedBranches: (data.mineClosed ?? []).map((p) => `${p.repo}:${p.headRefName}`) } });
        // The picker's Review scope: the ready requests.
        setShared("review.prs", requested.filter((p) => !p.draft).map((p) => ({ number: p.number, title: p.title, url: p.url, updatedAt: p.updated, author: p.author, repository: p.repository })));
        this.prs = requested;
      } catch (e) {
        if (this.runId === run) this.publish({ common: { loading: false, error: String(e?.message ?? e) } });
      }
      if (this.runId === run) this.inFlight = 0;
      cx.notify();
    });
  }

  open(url) {
    exec("open", [url]).catch(() => {});
  }

  // The review space, made when it doesn't exist yet: its PR tabs open here (the dashboard
  // is in the Home space).
  reviewSpace() {
    let space = spaces().find((s) => s.name.toLowerCase() === REVIEW_SPACE);
    let spare = null;
    if (!space) {
      run("space.new", { name: REVIEW_SPACE, folder: home() });
      space = spaces().find((s) => s.name.toLowerCase() === REVIEW_SPACE);
      if (!space) return null;
      // space.new opens it with a shell tab; Home takes its place.
      spare = space.tabs[0]?.id;
    }
    // The dashboard itself lives in the Home space now (my-agents keeps it); this space holds
    // the PR tabs. A new space's shell tab stays until a PR tab joins it.
    void spare;
    return spaces().find((s) => s.id === space.id) ?? null;
  }

  // The Review dashboard, in the Home space.
  home() {
    run("my-agents.home:review");
  }

  // The PR's diff in the review space: its tab if one is open there, else a new one.
  diff(pr) {
    const name = `#${pr.number}`;
    const space = this.reviewSpace();
    if (!space) return;
    // A tab of that name holding the PR view: one left with only its review agent (the view's
    // pane closed) would show the terminal, so a new view opens instead.
    let tab = space.tabs.find((tb) => tb.name === name && panes().some((q) => q.tab === tb.id && q.mod === "pr-diff"));
    if (!tab) {
      run("tab.new", {
        space: space.id,
        name,
        mod: "pr-diff",
        props: { repo: pr.repository.nameWithOwner, number: pr.number, url: pr.url },
      });
      tab = spaces().find((s) => s.id === space.id)?.tabs.findLast((tb) => tb.name === name);
    }
    run("space.select", { id: space.id });
    if (tab) { run("tab.select", { id: tab.id }); showPrPane(tab.id); }
  }

  // The review agent pr-diff started for this PR, if its tab still holds one.
  agentFor(pr) {
    const rec = shared(AGENTS_KEY)?.[`${pr.repository.nameWithOwner}#${pr.number}`];
    return rec ? agents().find((a) => a.tab === rec.tab) ?? null : null;
  }

  agentBadge(a, t) {
    if (!a) return null;
    const color = t[a.status] ?? t.dim;
    const label = { working: "reviewing", blocked: "needs you", done: "ready", idle: "ready" }[a.status] ?? a.status;
    return h_flex().flex_none().gap(4).items_center().text_size(10.5).text_color(color)
      .child(a.status === "working"
        ? svg("mods/workspace-chrome/spinner.svg").size(10).text_color(color).spin(900)
        : div().size(6).rounded(3).bg(color))
      .child(div().child(label));
  }

  toggle(repo, cx) {
    this.folded.has(repo) ? this.folded.delete(repo) : this.folded.add(repo);
    localStorage.setItem("folded", JSON.stringify([...this.folded]));
    cx.notify();
  }

  // The section's height: a share of the sidebar's lists (44% to start, min 90). A drag on the
  // edge between the lists and this block (Herdr's own) is kept as the new share.
  fit() {
    const lists = find(layout(), "sidebar-lists");
    const block = find(layout(), "review");
    const vh = globalThis.window?.viewport_size?.()?.height ?? 900;
    const total = Math.max(200, vh - 46);
    const now = block?.size?.px;
    // Not what this set: the person dragged it.
    if (now && this.fitted && Math.abs(now - this.fitted) > 2) {
      this.share = Math.min(0.85, Math.max(0.1, now / total));
      try { localStorage.setItem("share", String(this.share)); } catch {}
      this.fitted = now;
      return;
    }
    void lists;
    const want = Math.max(90, Math.round(total * this.share));
    if (Math.abs(want - (now ?? 0)) < 2 && this.fitted) return;
    this.fitted = want;
    run("layout.resize", { id: "review", px: want });
  }

  // Drafts each review agent has written (review-drafts' JSON), by "owner/repo#n".
  loadDrafts(cx) {
    const recs = shared(AGENTS_KEY) ?? {};
    cx.spawn(async (cx) => {
      const next = {};
      for (const k of Object.keys(recs)) {
        const m = k.match(/^([^/]+)\/([^#]+)#(\d+)$/);
        if (!m) continue;
        const txt = await readTextFile(`${home()}/.claude/state/review/${m[1]}-${m[2]}-${m[3]}.json`).catch(() => null);
        try { next[k] = JSON.parse(txt ?? "{}").drafts?.length ?? 0; } catch { next[k] = 0; }
      }
      const counted = shared("review.draftCount") ?? {};
      for (const [k, n] of Object.entries(counted)) if (!next[k]) next[k] = n;
      if (JSON.stringify(next) !== JSON.stringify(this.drafts)) { this.drafts = next; cx.notify(); }
    });
  }

  // The review agent's state, as a chip's copy and colour; null for none.
  chipOf(pr, a, t, posted) {
    if (posted) return { posted: true };
    if (!a) return null;
    const n = this.drafts[`${pr.repo}#${pr.number}`] ?? 0;
    if (a.status === "blocked") return { text: "needs you", color: t.blocked };
    if (a.status === "working") return { text: "reviewing", color: t.working, spin: true };
    return { text: n > 0 ? `${n} draft${n === 1 ? "" : "s"}` : "ready", color: t.done ?? t.accent };
  }

  // The crab of a review agent (my-agents' art and colours).
  crab(t, a) {
    const W = 22, H = 18;
    const layer = (name) => svg(`icons/my-agents-crab-${name}.svg`).absolute().left(0).top(0).w(W).h(H);
    const box = () => div().relative().w(W).h(H).flex_none();
    if (a.status === "working") return box().text_color("#d97757").child(layer("work-a").loop("top", { from: 0, to: -1.5, period: 500 }));
    if (a.status === "done") return box().text_color(t.ansi2 ?? t.done).child(layer("cheer"));
    if (a.status === "blocked") return box().text_color(t.blocked)
      .child(layer("wave"))
      .child(layer("arm-up").loop("opacity", { from: 1, to: 0, period: 700, easing: "linear" }))
      .child(layer("arm-out").loop("opacity", { from: 0, to: 1, period: 700, easing: "linear" }));
    return box().text_color(t.dim).child(layer("nap").opacity(0.75));
  }

  // Starts the review agent for a PR, in its tab of the review space, out of sight.
  startReview(pr, cx) {
    const key = `${pr.repo}#${pr.number}`;
    if (this.starting === key) return;
    this.starting = key;
    const here = focused();
    const stay = () => {
      const f = focused();
      if (here?.space && f?.space !== here.space) run("space.select", { id: here.space });
      if (here?.tab && f?.tab !== here.tab) run("tab.select", { id: here.tab });
    };
    this.diff(pr);
    cx.timer.after(0, stay);
    const attempt = (n, cx) => {
      const space = spaces().find((x) => x.name.toLowerCase() === REVIEW_SPACE);
      const tab = space?.tabs.find((tb) => tb.name === `#${pr.number}`);
      const pane = tab && panes().find((p) => p.tab === tab.id && p.mod === "pr-diff");
      if (!pane) { if (n < 20) cx.timer.after(150, (cx) => attempt(n + 1, cx)); else this.starting = null; return; }
      const { dir, skill } = REVIEWERS[pr.repo] ?? REVIEWERS.default;
      const q = (x) => `'${String(x).replace(/'/g, `'\\''`)}'`;
      setShared(AGENTS_KEY, { ...(shared(AGENTS_KEY) ?? {}), [key]: { tab: tab.id, at: Date.now() } });
      run("pane.split", { direction: "right", pane: pane.pane, argv: ["/bin/zsh", "-lc", `cd ${dir} && exec claude ${q(`${skill} ${pr.url}`)}`] });
      cx.timer.after(120, () => { run("pane.zoom", { pane: pane.pane }); stay(); });
      cx.timer.after(250, () => { stay(); if (here?.pane) run("pane.focus", { pane: here.pane }); this.starting = null; });
    };
    cx.timer.after(150, (cx) => attempt(0, cx));
  }

  // A finished review: its Claude ends and its tab goes (as my-agents' Close does).
  closeAgent(a, key, cx) {
    run("terminal.kill", { terminal: a.address });
    cx.timer.after(400, () => {
      if (spaces().some((sp) => sp.tabs.some((tb) => tb.id === a.tab))) run("tab.close", { id: a.tab });
      const recs = { ...(shared(AGENTS_KEY) ?? {}) };
      delete recs[key];
      setShared(AGENTS_KEY, recs);
      // GitHub drops the request once you have reviewed: fetch so the list agrees.
      this.refresh(cx);
    });
  }

  giveBack(cx) {
    if (this.prevPane) run("pane.focus", { pane: this.prevPane });
    else run("my-agents.focus");
    // The row's ring is drawn while this has the keys: redraw once they have left.
    cx?.timer.after(60, (cx) => cx.notify());
    cx?.timer.after(250, (cx) => cx.notify());
  }

  // The section by keyboard: j/k a row, enter opens it (or starts its review), backspace closes
  // a posted review's agent, h/l or [ ] the repo tabs, r refresh, esc back.
  onKey(e, cx) {
    const m = e.modifiers ?? {};
    if (m.platform || m.control) return;
    const key = e.key === "enter" ? "enter" : e.key === "escape" ? "escape" : e.key === "backspace" ? "backspace" : e.key === "tab" ? "tab" : e.key_char ?? e.key;
    const rows = this.rowsNow ?? [];
    const pr = rows[Math.min(this.cur, rows.length - 1)];
    const act = {
      j: () => { this.cur = Math.min(rows.length - 1, this.cur + 1); },
      k: () => { this.cur = Math.max(0, this.cur - 1); },
      h: () => this.stepTab(-1, cx), l: () => this.stepTab(1, cx), "[": () => this.stepTab(-1, cx), "]": () => this.stepTab(1, cx),
      enter: () => pr && this.openRow(pr),
      r: () => pr && this.reviewRow(pr, cx),
      a: () => pr && this.showAgent(pr),
      backspace: () => { if (pr?.posted) { const a = this.agentOfRow(pr); if (a) this.closeAgent(a, `${pr.repo}#${pr.number}`, cx); } },
      o: () => pr && exec("open", [pr.url]).catch(() => {}),
      R: () => this.refresh(cx),
      escape: () => this.giveBack(cx), q: () => this.giveBack(cx),
      tab: () => { run("my-agents.focus"); cx.timer.after(60, (cx) => cx.notify()); cx.timer.after(250, (cx) => cx.notify()); },
    }[key];
    if (!act) return;
    cx.stop_propagation();
    act();
    cx.notify();
  }

  stepTab(d, cx) {
    const tabs = this.tabsNow ?? [];
    if (!tabs.length) return;
    const i = Math.max(0, tabs.indexOf(this.repoTab));
    this.pickRepo(tabs[(i + d + tabs.length) % tabs.length], cx);
  }

  pickRepo(repo, cx) {
    this.repoTab = repo;
    try { localStorage.setItem("repoTab", repo); } catch {}
    cx.notify();
  }

  render(cx) {
    const t = theme();
    // The +N menu (this mod in a popup): the repos that did not fit the strip.
    if (props()?.moreRepos) {
      return v_flex().id("rv-menu").w_full().p(4).bg(t.popover).children(props().moreRepos.map((m) => h_flex().id(`rv-m-${m.repo}`).h(26).px(6).gap(6).items_center().rounded(5)
        .text_size(11.5).text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.raised).text_color(t.foreground))
        .on_click(() => { setShared("review.pickRepo", { repo: m.repo, at: Date.now() }); closeOverlay(props().overlay); })
        .child(div().flex_1().min_w(0).truncate().child(m.repo.split("/")[1]))
        .when(Boolean(m.dot), (e) => e.child(div().size(6).rounded(3).bg(m.dot === "blocked" ? t.blocked : (t.done ?? t.accent))))
        .child(div().text_size(11).text_color(t.dim).child(String(m.n)))));
    }
    // A repo chosen in the +N menu: it takes the strip's last slot and is selected.
    const pick = shared("review.pickRepo");
    if (pick?.at && pick.at !== this.pickAt) {
      this.pickAt = pick.at;
      this.order = [pick.repo, ...(this.order ?? []).filter((r) => r !== pick.repo)];
      try { localStorage.setItem("repoOrder", JSON.stringify(this.order)); } catch {}
      this.repoTab = pick.repo;
      try { localStorage.setItem("repoTab", pick.repo); } catch {}
    }
    // Drawn from what was published (this copy's own fetch, or the last one kept).
    const feedS = shared("review.feed") ?? {};
    this.prs = (feedS.prs ?? []).filter((p) => !p.draft);
    this.loading = Boolean(feedS.loading);
    this.error = feedS.error ?? null;
    // A window resize changes the cap: refit after this frame.
    const vh = globalThis.window?.viewport_size?.()?.height;
    if (vh && vh !== this.lastVh) { this.lastVh = vh; cx.timer.after(0, () => this.fit()); }
    const fp = focused()?.pane ?? null;
    if (fp !== this.lastPane) {
      this.lastPane = fp;
      // my-tabs stamps it too (the sidebar can be hidden); whichever renders first writes.
      const last = shared(FOCUS_KEY);
      const fresh = last?.pane === fp && Date.now() - last.at < 1000;
      if (fp && !fresh && panes().some((p) => p.pane === fp && p.mod)) cx.spawn(async () => setShared(FOCUS_KEY, { pane: fp, at: Date.now() }));
    }
    const now = Date.now();

    // Every requested PR is a row; its agent (if any) fills the slot. Agents whose PR is no
    // longer requested stay as "posted" rows until closed.
    const recs = shared(AGENTS_KEY) ?? {};
    const requested = this.prs;
    // Posted: the PR left the requests, or your review on it (the PR view publishes it in
    // "review.mine") came after its agent started; that shows at once, before the next fetch.
    const mineRev = shared("review.mine") ?? {};
    const postedNow = (k) => {
      const mr = mineRev[k], rec = recs[k];
      return Boolean(mr?.state && rec?.at && Date.parse(mr.at) >= rec.at - 60000);
    };
    // Reviewed and its agent closed: gone from the list until the PR changes again (a new push
    // or a new request makes it newer than your review), even before the next fetch drops it.
    const reviewedDone = (p) => {
      const k = `${p.repo}#${p.number}`, mr = mineRev[k];
      return !recs[k] && Boolean(mr?.state) && Date.parse(mr.at) >= Date.parse(p.updated) - 120000;
    };
    const reqKeys = new Set(requested.filter((p) => !postedNow(`${p.repo}#${p.number}`) && !reviewedDone(p)).map((p) => `${p.repo}#${p.number}`));
    const requestedLive = requested.filter((p) => reqKeys.has(`${p.repo}#${p.number}`));
    // Titles of the PRs seen here, kept for posted rows (the PR left the feed, its tab is open).
    this.titles ??= (() => { try { return JSON.parse(localStorage.getItem("titles") ?? "{}"); } catch { return {}; } })();
    let titlesChanged = false;
    for (const p of requested) { const k = `${p.repo}#${p.number}`; if (this.titles[k]?.title !== p.title) { this.titles[k] = { title: p.title, author: p.author, stack: p.stack ?? null }; titlesChanged = true; } }
    for (const k of Object.keys(this.titles)) if (!recs[k] && !requested.some((p) => `${p.repo}#${p.number}` === k)) { delete this.titles[k]; titlesChanged = true; }
    if (titlesChanged) { try { localStorage.setItem("titles", JSON.stringify(this.titles)); } catch {} }
    const posted = [];
    for (const [k, rec] of Object.entries(recs)) {
      if (reqKeys.has(k)) continue;
      const a = agents().find((x) => x.tab === rec.tab);
      if (!a) continue;
      const m = k.match(/^(.+)#(\d+)$/);
      if (!m) continue;
      const tab = spaces().flatMap((x) => x.tabs).find((tb) => tb.id === rec.tab);
      const known = this.titles[k];
      // The stack it was in stays with it, so it keeps its place among its stack's PRs.
      posted.push({ repo: m[1], repository: { nameWithOwner: m[1] }, number: Number(m[2]), title: known?.title ?? tab?.name ?? `#${m[2]}`, url: `https://github.com/${m[1]}/pull/${m[2]}`, updated: new Date(rec.at).toISOString(), posted: true, author: known?.author ?? "", stack: known?.stack ?? null });
    }
    const all = [...requestedLive, ...posted];
    const agentOf = (pr) => (pr.posted ? agents().find((x) => x.tab === recs[`${pr.repo}#${pr.number}`]?.tab) : this.agentFor(pr)) ?? null;
    this.agentOfRow = agentOf;
    // Enter / click: the PR's view, always. r starts its review agent (none yet); a shows the
    // agent of one that has it.
    this.openRow = (pr) => this.diff(pr);
    this.reviewRow = (pr, cx) => { if (!agentOf(pr) && !pr.posted) this.startReview(pr, cx); };
    this.showAgent = (pr) => {
      const a = agentOf(pr);
      if (!a) return;
      const sp = spaces().find((x) => x.tabs.some((tb) => tb.id === a.tab));
      if (sp) run("space.select", { id: sp.id });
      run("tab.select", { id: a.tab });
      run("pane.focus", { pane: a.pane });
      const ps = panes().filter((q) => q.tab === a.tab);
      const zoomed = ps.find((q) => q.zoomed);
      if (zoomed && zoomed.pane !== a.pane) { run("pane.zoom", { pane: zoomed.pane }); run("pane.zoom", { pane: a.pane }); }
    };
    const urgency = (pr) => {
      if (pr.posted) return 1;
      const a = agentOf(pr);
      if (!a) return 0;
      return a.status === "blocked" ? 5 : a.status === "working" ? 4 : 3;
    };

    if (narrow()) {
      return v_flex().size_full().bg(t.chrome).border_t(1).border_color(t.border).items_center().pt(10)
        .child(v_flex().id("rp-count").items_center().gap(3).px(6).py(5).rounded(6).cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .tooltip(`${requested.length} PRs waiting for your review`)
          .on_click(() => run("my-agents.home:review"))
          .child(svg("mods/workspace-chrome/git-compare.svg").size(15).text_color(requested.length ? t.muted : t.dim))
          .child(div().text_size(11.5).font_semibold().text_color(requested.length ? t.foreground : t.dim).child(String(requested.length))));
    }

    // Repo tabs: those where an agent needs you, then with drafts ready, then by count, name.
    const byRepo = new Map();
    for (const pr of all) { if (!byRepo.has(pr.repo)) byRepo.set(pr.repo, []); byRepo.get(pr.repo).push(pr); }
    const needs = (r) => byRepo.get(r).some((p) => agentOf(p)?.status === "blocked");
    const ready = (r) => byRepo.get(r).some((p) => { const a = agentOf(p); return !p.posted && a && (a.status === "done" || a.status === "idle"); });
    const repos = [...byRepo.keys()].sort((a, b) => (needs(b) - needs(a)) || (ready(b) - ready(a)) || (byRepo.get(b).length - byRepo.get(a).length) || a.localeCompare(b));
    // The strip keeps the person's picks in front (a repo chosen from +N takes the last slot).
    const order = [...this.order.filter((r) => repos.includes(r)), ...repos.filter((r) => !this.order.includes(r))];
    this.tabsNow = order;
    // The selected tab stays where you left it, whatever the order does; only a first start
    // (nothing chosen yet) picks the first, and that choice is kept too.
    if (!this.repoTab && order[0]) { this.repoTab = order[0]; try { localStorage.setItem("repoTab", this.repoTab); } catch {} }
    if (this.repoTab && !order.includes(this.repoTab)) { order.push(this.repoTab); byRepo.set(this.repoTab, []); }
    const W = this.width ?? 343;
    // About 92 px a tab with its count; the icon and the tools take ~90.
    const fit = Math.max(1, Math.floor((W - 16 - 22 - 70) / 92));
    let strip = order.slice(0, fit);
    if (this.repoTab && !strip.includes(this.repoTab)) strip = [...strip.slice(0, fit - 1), this.repoTab];
    const more = order.filter((r) => !strip.includes(r));
    const name = (r) => r.split("/")[1];
    const dotOf = (r) => (needs(r) ? t.blocked : ready(r) ? (t.done ?? t.accent) : null);
    const needN = requested.filter((p) => agentOf(p)?.status === "blocked").length;

    const tabEl = (r) => {
      const on = r === this.repoTab, d = dotOf(r), n = byRepo.get(r).length;
      return h_flex().id(`rv-t-${r}`).relative().h_full().px(6).gap(6).items_center().cursor_pointer().text_size(11.5)
        .text_color(on ? t.foreground : t.dim).when(on, (e) => e.font_semibold())
        .hover((s) => s.text_color(t.foreground))
        .tooltip(`${name(r)} · ${n} PR${n === 1 ? "" : "s"}${needs(r) ? " · its review agent asks you something" : ready(r) ? " · drafts ready" : ""}`)
        .on_click((_e, cx) => this.pickRepo(r, cx))
        .child(div().child(name(r)))
        .child(div().text_size(11).font_normal().text_color(t.dim).child(String(n)))
        .when(Boolean(d), (e) => e.child(div().size(6).rounded(3).bg(d)))
        .when(on, (e) => e.child(div().absolute().left(6).right(6).bottom(0).h(2).rounded(1).bg(t.foreground)));
    };
    const moreBtn = more.length ? h_flex().id("rv-more").relative().h(22).pl(7).pr(5).gap(1).items_center().rounded(5).text_size(11.5).text_color(t.dim).cursor_pointer()
      .hover((s) => s.bg(t.border).text_color(t.foreground))
      .tooltip(`${more.length} more repo${more.length === 1 ? "" : "s"} with review requests`)
      .on_click(() => openOverlay({ mod: "review-prs", kind: "popup", width: 188, height: 8 + more.length * 26, props: { moreRepos: more.map((r) => ({ repo: r, n: byRepo.get(r).length, dot: needs(r) ? "blocked" : ready(r) ? "done" : null })) } }))
      .child(div().child(`+${more.length}`))
      .child(svg("icons/sb14-chev-d.svg").size(14))
      .when(more.some(needs), (e) => e.child(div().absolute().top(3).right(2).size(5).rounded(3).bg(t.blocked))) : null;
    const refreshBtn = this.loading
      ? div().size(22).flex().items_center().justify_center().child(svg("mods/workspace-chrome/spinner.svg").size(14).text_color(t.dim).spin(900))
      : div().id("rv-refresh").size(22).flex().items_center().justify_center().rounded(4).text_color(t.dim).cursor_pointer()
          .hover((s) => s.bg(t.border).text_color(t.foreground))
          .tooltip(feedS.at ? `Refresh · updated ${age(new Date(feedS.at).toISOString(), now)} ago` : "Refresh")
          .on_click((_e, cx) => this.refresh(cx))
          .child(svg("icons/sb14-refresh.svg").size(14));

    // The selected repo's rows: agents (needs you, working, ready), then posted, then the
    // rest newest first; a stack keeps together where its most urgent PR would be.
    const list = (byRepo.get(this.repoTab) ?? []).slice().sort((a, b) => urgency(b) - urgency(a) || Date.parse(b.updated) - Date.parse(a.updated));
    const rows = [];
    for (const pr of list) {
      if (rows.includes(pr)) continue;
      if (!pr.stack) { rows.push(pr); continue; }
      rows.push(...list.filter((q) => q.stack?.root === pr.stack.root).sort((x, y) => x.stack.at - y.stack.at));
    }
    const line = alpha(t.foreground, "33");
    this.rowsNow = rows;
    const keysHere = this.handle?.is_focused?.() ?? false;
    this.cur = Math.max(0, Math.min(this.cur ?? 0, rows.length - 1));
    const reviewRow = (pr, k) => {
      const a = agentOf(pr);
      const chip = this.chipOf(pr, a, t, pr.posted);
      const key = `${pr.repo}#${pr.number}`;
      const hot = this.hoveredRow === key;
      const action = !a && !pr.posted ? "review" : pr.posted && a ? "close" : null;
      // A posted review is finished: its Close stays shown; "review" shows on hover.
      const showAction = hot && action === "review";
      const closeBtn = action === "close" ? h_flex().id(`rv-close-${key}`).flex_none().h(24).px(9).gap(5).items_center().rounded(6)
        .border_1().border_color(t.border).text_size(12).font_medium().text_color(t.muted)
        .hover((s) => s.bg(alpha(t.blocked, "22")).border_color(alpha(t.blocked, "66")).text_color(t.blocked))
        .tooltip("Ends the review agent and closes its tab · backspace")
        .on_click((_e, cx) => { cx.stop_propagation(); this.closeAgent(a, key, cx); cx.notify(); })
        .child(svg("icons/sb14-x.svg").size(14)).child(div().child("Close")) : null;
      const prev = rows[k - 1], next = rows[k + 1];
      const inStack = Boolean(pr.stack);
      const above = inStack && prev?.stack?.root === pr.stack.root;
      const below = inStack && next?.stack?.root === pr.stack.root;
      const tip = pr.posted ? `${name(pr.repo)} #${pr.number} · you posted this review, its agent is finished · ⏎ opens its tab, ⌫ closes the agent`
        : a ? `${name(pr.repo)} #${pr.number} · ${a.status === "blocked" ? "the review agent asks you something" : a.status === "working" ? "its review agent is reviewing" : "its review is ready"} · ⏎ opens the PR · a shows the agent`
        : `${name(pr.repo)} #${pr.number} · ⏎ opens the PR · r starts a review agent`;
      const open = () => { const ag = agentOf(pr); if (ag || pr.posted) this.diff(pr); else this.startReview(pr, cx); };
      return h_flex().id(`rv-${key}`).relative().h(52).px(8).py(8).gap(9).items_start().rounded(8).cursor_pointer().flex_none()
        .hover((s) => s.bg(t.hover))
        .when(keysHere && k === this.cur, (e) => e.border_1().border_color(t.accent ?? t.foreground))
        .tooltip(tip)
        .on_hover((h, cx) => { this.hoveredRow = h ? key : this.hoveredRow === key ? null : this.hoveredRow; cx.notify(); })
        .on_click(() => this.diff(pr))
        .on_mouse_down("right", (_e, cx) => {
          cx.stop_propagation();
          const items = [["Open PR view", "act", { mod: "review-prs", do: "open", pr }],
            ...(a ? [["Show the review agent", "act", { mod: "review-prs", do: "agent", pr }]] : pr.posted ? [] : [["Start review agent", "act", { mod: "review-prs", do: "review", pr }]]),
            ["Open on GitHub", "open-url", { url: pr.url }],
            ...(pr.posted && a ? [["Close the agent", "act", { mod: "review-prs", do: "close", pr }]] : [])];
          openOverlay({ mod: "my-menu", kind: "popup", width: 220, height: menuHeight(items), props: { tab: "items", items } });
        })
        // A stack's line through the slot's centre, meeting the next row's across the gap.
        .when(above, (e) => e.child(div().absolute().left(18).top(-3).h(11).w(2).bg(line)))
        .when(below, (e) => e.child(div().absolute().left(18).top(30).bottom(-3).w(2).bg(line)))
        .child(div().w(22).h(18).flex_none().flex().items_center().justify_center()
          .child(pr.posted
            ? div().size(18).rounded(9).bg(alpha(t.ansi2 ?? t.done, "26")).flex().items_center().justify_center().child(svg("icons/sb14-check.svg").size(11).text_color(t.ansi2 ?? t.done))
            : a ? this.crab(t, a) : svg("icons/sb14-pr.svg").size(14).text_color(t.muted)))
        .child(v_flex().flex_1().min_w(0).gap(2).when(showAction, (e) => e.mr(66))
          .child(h_flex().h(18).gap(8).items_center()
            .child(div().flex_1().min_w(0).truncate().text_size(13).text_color(pr.posted ? t.dim : t.foreground).child(String(pr.title).replace(/^(\s*\[[^\]]*\]\s*)+/, "")))
            .when(Boolean(closeBtn), (x) => x.child(closeBtn))
            .when(!closeBtn, (x) => x.child(div().flex_none().text_size(11).text_color(t.dim).when(showAction, (y) => y.opacity(0)).child(age(pr.updated, now)))))
          .child(h_flex().h(16).gap(6).items_center().text_size(11.5)
            .child(h_flex().flex_1().min_w(0).gap(6).items_center()
              .child(div().flex_none().text_color(t.muted).child(`#${pr.number}`))
              .when(inStack, (x) => x.child(div().flex_none().text_color(t.dim).child(`${pr.stack.at + 1}/${pr.stack.of}`)))
              .when(Boolean(pr.author), (x) => x.child(div().min_w(0).truncate().text_color(t.dim).child(pr.authorIsBot ? "bot" : pr.author)))
              // Approvals so far: a small green "✓ N" after the author.
              .when((pr.approvals ?? 0) > 0, (x) => x.child(div().flex_none().text_color(t.ansi2).tooltip(`${pr.approvals} approval${pr.approvals === 1 ? "" : "s"} so far`).child(`✓ ${pr.approvals}`)))
              .when(Boolean(pr.posted), (x) => x.child(div().flex_none().text_color(t.ansi2 ?? t.done).child("· review posted"))))
            .when(Boolean(chip) && !chip.posted, (x) => x.child(chip.posted
              ? div()
              : h_flex().flex_none().h(16).px(6).gap(5).items_center().rounded(5).bg(alpha(chip.color, "26")).text_size(10.5).font_semibold().text_color(chip.color)
                  .when(showAction, (y) => y.opacity(0))
                  .when(Boolean(chip.spin), (y) => y.child(svg("mods/workspace-chrome/spinner.svg").size(8).text_color(chip.color).spin(900)))
                  .child(div().child(chip.text))))))
        // One tall action on hover, across both lines, over the row's right end.
        .when(showAction, (e) => e.child(h_flex().id(`rv-act-${key}`).absolute().right(8).top(9).bottom(9).w(64).gap(5).items_center().justify_center()
          .rounded(5).border_1().border_color(t.border).text_size(11.5).font_medium().text_color(t.muted)
          .when(action === "close", (x) => x.hover((s) => s.bg(alpha(t.blocked, "22")).border_color(alpha(t.blocked, "66")).text_color(t.blocked)))
          .when(action !== "close", (x) => x.hover((s) => s.bg(t.border).text_color(t.foreground)))
          .on_click((_e, cx) => { cx.stop_propagation(); if (action === "review") this.startReview(pr, cx); else this.closeAgent(a, key, cx); cx.notify(); })
          .when(action === "close", (x) => x.child(svg("icons/sb14-x.svg").size(14)))
          .child(div().child(action === "review" ? "r review" : "Close"))));
    };

    // The section's size follows the window (a share of it) and the person's drag.
    const vhNow = globalThis.window?.viewport_size?.()?.height;
    if (vhNow !== this.lastFitVh || !this.fitted) { this.lastFitVh = vhNow; cx.timer.after(0, () => this.fit()); }

    return v_flex().id("rv-root").relative().size_full().min_h(0).bg(t.chrome).border_t(1).border_color(t.border).text_size(13)
      .when(Boolean(this.handle), (e) => e.track_focus(this.handle).on_key_down((ev, cx) => this.onKey(ev, cx)))
      // A click anywhere here gives it the keys (and remembers where they were).
      .on_mouse_down("left", (_e, cx) => { if (!this.handle?.is_focused?.()) { this.prevPane = focused()?.pane ?? this.prevPane; this.handle?.focus(); cx.notify(); } })
      .on_size_change((size, cx) => { if (Math.abs((this.width ?? 0) - size.width) >= 1) { this.width = size.width; cx.notify(); } if (Math.abs((this.height ?? 0) - size.height) >= 2) { this.height = size.height; cx.timer.after(0, () => this.fit()); } })
      // The grip: the top edge drags (Herdr's own edge between the blocks).
      .child(div().absolute().top(-2).left(0).right(0).flex().justify_center().child(div().w(28).h(4).rounded(2).bg(t.border)))
      .child(h_flex().flex_none().h(38).px(8).items_stretch().border_b(1).border_color(t.border)
        .child(div().flex_none().mr(6).flex().items_center().tooltip(`Review · ${requested.length} PRs ask for your review, ${needN} need you`)
          .child(svg("icons/sb14-pr.svg").size(16).text_color(t.foreground)))
        .child(h_flex().flex_1().min_w(0).gap(2).items_stretch().children(strip.map(tabEl)))
        .child(h_flex().flex_none().gap(4).items_center().when(Boolean(moreBtn), (e) => e.child(moreBtn)).child(refreshBtn)))
      .when(Boolean(this.error), (e) => e.child(div().px(16).pt(6).text_size(11.5).text_color(t.blocked).child(this.error)))
      .child(v_flex().id("rv-list").flex_1().min_h(0).px(8).pt(6).pb(8).gap(3).overflow_y_scrollbar()
        .when(!all.length && !this.loading, (e) => e.child(div().p(16).text_size(12).text_color(t.dim).child("Nothing waiting for your review.")))
        .children(rows.map(reviewRow)));
  }
}
