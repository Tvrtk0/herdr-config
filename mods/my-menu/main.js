// Context menus (Herdr's items). Opened as a popup with
// props { tab: "pane" | "tab" | "space" | "global", target }.
// ↑/↓ move, Enter runs, Esc closes. An item is [label, command, args];
// a command "worktree" opens the worktree dialog instead, "move-tab" moves a tab to another
// space (my-agents does it: Herdr has no command for it).

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { run, props, closeOverlay, openOverlay, theme, keys, terminals, spaces, panes, exec, setShared } from "herdr";

// Where a space is now: its first terminal's live folder, else where it was made.
function place(s) {
  const tabs = new Set((s.tabs ?? []).map((c) => c.id));
  return panes().find((p) => tabs.has(p.tab) && p.cwd)?.cwd || s.folder;
}

// A space's checkout: "main" (a repo's own), "linked" (a worktree), or null.
async function checkout(folder, on) {
  const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd: folder, on });
  const common = await exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd: folder, on });
  if (top.code !== 0 || common.code !== 0) return null;
  return common.stdout.trim() === `${top.stdout.trim()}/.git` ? "main" : "linked";
}

// The menu's metrics: an item's height, a separator's (my 4 + h 1 + my 4), the padding
// round the list (5 each side) and the popup frame's border (1 each side).
export const MENU_ITEM_H = 31, MENU_SEP_H = 9, MENU_PAD = 5, MENU_FRAME = 1;
const separated = (list, i) => i > 0 && (Boolean(list[i][3]?.sep) || (!list[i][3] && (list[i][1].endsWith(".close") || list[i][1] === "app.help" || (list[i][1] === "app.theme" && list[i - 1][1] !== "app.theme"))));
const alpha2 = (c, a) => (String(c).length === 9 ? c.slice(0, 7) : c) + a;
// A key as it reads: cmd-t -> ⌘T.
const keyLabel = (k) => String(k ?? "").replace(/cmd-?/g, "⌘").replace(/shift-?/g, "⇧").replace(/alt-?/g, "⌥").replace(/ctrl-?/g, "⌃").toUpperCase();
// The popup height that fits these items exactly (as items() lists them).
export function menuHeight(list) {
  const seps = list.filter((_, i) => separated(list, i)).length;
  return 2 * (MENU_PAD + MENU_FRAME) + list.length * MENU_ITEM_H + seps * MENU_SEP_H;
}

function items(p, git) {
  p = p ?? {};
  const tg = p.target ?? {};
  // A menu a mod brings its own entries to: [label, command, args]; "open-url" opens args.url,
  // "act" hands args to the mod named in args.mod (shared "menu.act", then "<mod>.menuact").
  // Items may carry a 4th element, opts: hint, hintFor, sep, swatch, check, noIcon, submenu,
  // git ("repo": any checkout, "linked": a linked worktree; hidden until the check answers).
  if (p.tab === "items") return (p.items ?? []).filter((it) => {
    const g = it[3]?.git;
    return !g || (g === "repo" ? Boolean(git) : git === "linked");
  });
  switch (p.tab) {
    case "pane": {
      // A kept sub-agent can go back under its parent, still running.
      const all = terminals();
      const term = all.find((t) => t.address === tg.terminal);
      const parent = term?.parent && all.find((t) => t.address === term.parent);
      // Once they go to the program, Shift+right-click still opens this menu.
      const toProgram = term?.labels?.["herdr.right-click"] === "program";
      return [
        ["Split right", "pane.split", { direction: "right", pane: tg.pane }],
        ["Split down", "pane.split", { direction: "down", pane: tg.pane }],
        ["Zoom", "pane.zoom", { pane: tg.pane }],
        ...(term
          ? [
              toProgram
                ? ["Use Herdr right-click menu", "terminal.right_click", { terminal: term.address, to: "menu" }]
                : ["Send right-clicks to pane", "terminal.right_click", { terminal: term.address, to: "program" }],
            ]
          : []),
        ...(parent ? [[`Send back to ${parent.name || parent.address}`, "terminal.park", { terminal: term.address }]] : []),
        ["Close pane", "pane.close", { pane: tg.pane }],
      ];
    }
    case "tab":
      return [
        ["Rename", "tab.rename", { id: tg.id }],
        ["New tab", "tab.new", { space: tg.space }],
        // One item per other space: the tab's terminals go there, its name with them.
        ...spaces().filter((s) => s.id !== tg.space).map((s) => [`Move to: ${s.name}`, "move-tab", { id: tg.id, space: s.id }]),
        ["Close", "tab.close", { id: tg.id }],
      ];
    case "space":
      return [
        ["Rename", "space.rename", { id: tg.id }],
        ...(git ? [["New worktree", "worktree", { space: tg.id, action: "new" }], ["Open worktree", "worktree", { space: tg.id, action: "open" }]] : []),
        ...(git === "linked" ? [["Remove worktree", "worktree", { space: tg.id, action: "remove" }]] : []),
        ["Close", "space.close", { id: tg.id }],
      ];
    default:
      return [
        ["New space", "space.new", {}],
        ["Keybinds", "app.help", {}],
        ["Theme: graphite", "app.theme", { name: "graphite" }],
        ["Theme: ink", "app.theme", { name: "ink" }],
        ["Theme: moss", "app.theme", { name: "moss" }],
        ["Theme: atom one dark", "app.theme", { name: "atom-one-dark" }],
      ];
  }
}

function menuIcon(command) {
  const name = command === "move-tab" ? "panel-right" : command.endsWith(".close") ? "x" : command.endsWith(".rename") ? "square-pen" : command.endsWith(".new") ? "plus" : command === "worktree" ? "git-branch" : command === "app.help" ? "terminal" : command === "app.theme" ? "settings" : command === "pane.split" ? "panel-right" : command === "pane.zoom" ? "square" : "terminal";
  return `mods/workspace-chrome/${name}.svg`;
}

// The key bound to a command, for the hint on the right.
function shortcut(name, args) {
  // `pane.split:right` binds pane.split with { direction: "right" }.
  const value = args && Object.values(args)[0];
  const k = keys().find((b) => b.section === "global" && (b.action === name || b.action === `${name}:${value}`));
  return k ? k.keys : "";
}

export default class Menu extends View {
  init(_props, cx) {
    this.at = 0;
    this.git = null;
    this.handle = cx.focus_handle();
    this.handle.focus();
    const p = props();
    const space = (p?.tab === "space" && spaces().find((s) => s.id === p.target?.id)) || (p?.tab === "items" && p.space && spaces().find((s) => s.id === p.space));
    const folder = space && place(space);
    if (folder)
      cx.spawn(async (cx) => {
        this.git = await checkout(folder, space.machine).catch(() => null);
        cx.notify();
      });
  }

  // A submenu: a second popup beside this one, its first item level with this item.
  openSub(i) {
    const p = props();
    const list = items(p, this.git);
    const it = list[i];
    if (!it?.[3]?.submenu && !it?.[3]?.grid) return;
    const pad = 5, title = p.title ? 26 : 0;
    let y = pad + title;
    for (let k = 0; k < i; k++) y += 30 + (separated(list, k) ? 9 : 0);
    if (separated(list, i)) y += 9;
    const a = p.anchor;
    this.subOpen = i;
    if (it[3].grid) {
      // A grid of swatches, six to a row.
      const g = it[3].grid, rowsN = Math.ceil(g.length / 6);
      openOverlay({ mod: "my-menu", kind: "popup", width: 2 * (8 + 1) + 6 * 26 + 5 * 6, height: 2 * (8 + 1) + rowsN * 26 + (rowsN - 1) * 6,
        ...(a ? { at: { x: a.x + 220 + 8, y: a.y + y - 4 } } : {}),
        props: { tab: "grid", grid: g, parent: p.overlay } });
      return;
    }
    const sub = it[3].submenu;
    openOverlay({ mod: "my-menu", kind: "popup", width: 220, height: 2 * (4 + 1) + sub.length * 30,
      ...(a ? { at: { x: a.x + 220 + 8, y: a.y + y - 4 } } : {}),
      props: { tab: "items", items: sub, noTitleMetrics: true, parent: p.overlay, compact: true } });
  }

  choose(i, cx) {
    const list = items(props(), this.git);
    const it = list[i];
    if (!it) return;
    if (it[3]?.submenu || it[3]?.grid) { this.openSub(i); cx.notify(); return; }
    // A submenu's choice closes its menu too.
    if (props()?.parent) closeOverlay(props().parent);
    closeOverlay(props()?.overlay);
    if (it[1] === "worktree") openOverlay({ mod: "worktree", kind: "dialog", ...(it[2].action === "open" ? { width: 560, height: 480 } : { width: 440, height: 260 }), props: it[2] });
    else if (it[1] === "move-tab") { setShared("tab.move", { ...it[2], at: Date.now() }); run("my-agents.movetab"); }
    else if (it[1] === "open-url") exec("open", [it[2].url]).catch(() => {});
    else if (it[1] === "act") { setShared("menu.act", { ...it[2], at: Date.now() }); run(`${it[2].mod}.menuact`); }
    else run(it[1], it[2]);
  }

  // The swatch grid: arrows move, enter or a click picks, esc / left closes.
  gridView(t) {
    const g = props().grid ?? [];
    this.at ??= Math.max(0, g.findIndex((x) => x.check));
    const pick = (x) => { setShared("menu.act", { ...x.act, at: Date.now() }); run(`${x.act.mod}.menuact`); if (props().parent) closeOverlay(props().parent); closeOverlay(props().overlay); };
    return div().id("menu-grid").track_focus(this.handle).size_full().p(8).bg(t.popover)
      .on_key_down((e, cx) => {
        const k = e.key;
        if (k === "right") this.at = Math.min(g.length - 1, this.at + 1);
        else if (k === "left" && this.at % 6 === 0) { closeOverlay(props().overlay); return; }
        else if (k === "left") this.at = Math.max(0, this.at - 1);
        else if (k === "down") this.at = Math.min(g.length - 1, this.at + 6);
        else if (k === "up") this.at = Math.max(0, this.at - 6);
        else if (k === "enter") { pick(g[this.at]); return; }
        else if (k === "escape") { closeOverlay(props().overlay); return; }
        else return;
        cx.notify();
      })
      .child(div().flex().flex_wrap().gap(6).children(g.map((x, i) => div().id(`sw-${i}`).size(26).rounded(6).bg(x.color).cursor_pointer()
        .flex().items_center().justify_center()
        .border_2().border_color(i === this.at ? t.foreground : x.check ? alpha2(t.foreground, "66") : "#00000000")
        .hover((s) => s.border_color(t.foreground))
        .on_click(() => pick(x))
        .when(Boolean(x.check), (el) => el.child(svg("icons/sb14-check.svg").size(14).text_color(t.chrome))))));
  }

  render(cx) {
    const t = theme();
    if (props()?.tab === "grid") return this.gridView(t);
    const list = items(props(), this.git);
    const compact = Boolean(props()?.title || props()?.compact || (props()?.tab === "items" && list.some((it) => it[3]?.noIcon)));
    return v_flex()
      .id("menu")
      .track_focus(this.handle)
      .w_full()
      .min_h(0)
      .p(compact ? 4 : MENU_PAD)
      .bg(t.popover)
      .text_size(12.8)
      .on_key_down((e, cx) => {
        if (e.key === "down") this.at = (this.at + 1) % list.length;
        else if (e.key === "up") this.at = (this.at + list.length - 1) % list.length;
        else if (e.key === "enter") this.choose(this.at, cx);
        else if (e.key === "right" && (list[this.at]?.[3]?.submenu || list[this.at]?.[3]?.grid)) this.openSub(this.at);
        else if (e.key === "left" && props().parent) closeOverlay(props().overlay);
        else if (e.key === "escape") closeOverlay(props().overlay);
        else return;
        cx.notify();
      })
      // A title (the space menu): the name in the space's colour.
      .when(Boolean(props().title), (el) => el.child(h_flex().h(26).px(8).items_center().text_size(10.5).font_semibold().text_color(props().titleColor ?? t.dim).child(props().title)))
      .children(
        compact ? list.map((it, i) => {
          // The space menu's metrics: 30 high, radius 5, no left icon, a hint or a check on the right.
          const o = it[3] ?? {};
          const hint = o.hint ?? (o.hintFor ? keyLabel(shortcut(o.hintFor)) : keyLabel(shortcut(it[1], it[2])));
          return v_flex()
            .when(separated(list, i), (el) => el.child(div().mx(6).my(4).h(1).bg(t.border)))
            .child(h_flex().id(`mi-${i}`).h(30).px(8).gap(8).rounded(5).items_center().text_size(12).text_color(t.foreground).cursor_pointer()
              .when(i === this.at || this.subOpen === i, (el) => el.bg(t.raised))
              .hover((x) => x.bg(t.raised))
              .on_click((_e, cx) => this.choose(i, cx))
              .when(Boolean(o.swatch), (el) => el.child(div().w(4).h(16).flex_none().rounded(2).bg(o.swatch)))
              .child(div().flex_1().min_w(0).truncate().child(it[0]))
              .when(Boolean(o.check), (el) => el.child(svg("icons/sb14-check.svg").size(14).flex_none().text_color(t.foreground)))
              .when(Boolean(o.submenu || o.grid), (el) => el.child(svg("icons/sb14-chev-r.svg").size(14).flex_none().text_color(t.dim)))
              .when(!o.submenu && !o.grid && Boolean(hint), (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(hint))));
        }) : list.map((it, i) =>
          v_flex()
            .when(separated(list, i), el => el.child(div().mx(7).my(4).h(1).bg(t.border)))
            .child(h_flex()
            .id(`mi-${i}`)
            .h(MENU_ITEM_H)
            .px(8)
            .gap(9)
            .rounded(7)
            .items_center()
            .justify_between()
            .text_color(t.foreground)
            .when(i === this.at, (el) => el.bg(t.selected))
            .hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => this.choose(i, cx))
            .child(svg(menuIcon(it[1])).size(14).flex_none().text_color(t.muted))
            .child(div().flex_1().child(it[0]))
            .child(div().text_size(11).text_color(t.dim).child(shortcut(it[1], it[2])))),
        ),
      );
  }
}
