import { View, div, svg, image } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { theme, spaces, panes, knownAgents, run, openOverlay, closeOverlay, props, window, keys, shared, setShared } from "herdr";

// The sidebar's + : where the new tab goes (a space, its colour from my-agents' shared
// "space.colors"), then what runs in it: a terminal or an agent. A clone of the shipped
// new-menu with the space picked here instead of taken from the shown one.
const SLOT_KEYS = ["ansi5", "ansi6", "ansi9", "ansi12", "ansi11", "ansi10"];
const SLOT_EXTRA = ["#f5a576", "#f7c66b", "#cde77f", "#86d993", "#6fd3e8", "#8fb4ff", "#a99bff", "#e0a3f5", "#f59ac8", "#e8b4a0", "#c9b59a", "#a8b3c2"];
const SKIP = (w) => w.name === "~" || ["home", "review"].includes(w.name.toLowerCase());
export const pickable = () => spaces().filter((w) => !SKIP(w));
function spaceColor(t, w) {
  const n = (shared("space.colors") ?? {})[w.id] ?? 1;
  return n > 6 ? SLOT_EXTRA[n - 7] : t[SLOT_KEYS[n - 1]] ?? t.muted;
}

// The last agents each machine reported, shown at once while knownAgents() checks again.
const KNOWN = "new-menu.agents";

function formatShortcut(keys, mac) {
  const labels = mac
    ? { control: "⌃", alt: "⌥", shift: "⇧", platform: "⌘", function: "Fn" }
    : { control: "Ctrl", alt: "Alt", shift: "⇧", platform: "Super", function: "Fn" };
  const modifier = new Map([
    ["ctrl", "control"], ["alt", "alt"], ["shift", "shift"], ["fn", "function"],
    ["cmd", "platform"], ["super", "platform"], ["win", "platform"],
    ["secondary", mac ? "platform" : "control"],
  ]);
  const keyLabels = new Map([...Object.entries(labels), ["escape", "Esc"], ["pageup", "Page Up"], ["pagedown", "Page Down"]]);
  const lowerAscii = text => text.replace(/[A-Z]/g, letter => letter.toLowerCase());

  return (keys ?? "").split(/\p{White_Space}+/u).filter(Boolean).map(stroke => {
    const parts = stroke.split("-");
    const held = new Set();
    let key;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const lower = lowerAscii(part);
      const mod = modifier.get(lower);
      if (mod) {
        held.add(mod);
      } else if (i === parts.length - 1) {
        if (/^[A-Z]$/.test(part)) held.add("shift");
        key = lower;
      } else if (parts[i + 1] === "" && stroke.endsWith("-")) {
        key = "-";
        break;
      } else if (parts[i + 1].length > 1 && parts[i + 1].startsWith(">")) {
        key = part;
        i++;
      } else {
        return stroke;
      }
    }
    // A modifier-only stroke presses the first held key in GPUI's priority order.
    if (key === undefined) {
      key = ["shift", "control", "alt", "platform", "function"].find(mod => held.has(mod));
      if (key === undefined) return stroke;
      held.delete(key);
    }
    const first = [...key][0] ?? "";
    const label = keyLabels.get(key) ?? first.toUpperCase() + key.slice(first.length);
    return [...Object.keys(labels).filter(mod => held.has(mod)).map(mod => labels[mod]), label].join(mac ? "" : " ");
  }).join(", ");
}

function shortcut(name) {
  const k = keys().find(b => b.section === "global" && b.action === name);
  return formatShortcut(k?.keys, window()?.platform === "macos");
}

// The new space dialog (my-new-space): its name, then its colour.
export function openNewSpace() {
  openOverlay({ mod: "my-new-space", kind: "dialog", width: 380, height: 320 });
}

export default class MyNew extends View {
  init(_props, cx) {
    const list = pickable();
    this.space = (list.find((w) => w.active) ?? list[0])?.id ?? null;
    const machine = spaces().find(s => s.id === this.space)?.machine;
    const where = machine ?? "";
    this.agents = shared(KNOWN)?.[where] ?? [];
    this.handle = cx.focus_handle();
    this.handle.focus();
    cx.spawn(async cx => {
      try {
        this.agents = await knownAgents({ on: machine });
        setShared(KNOWN, { ...shared(KNOWN), [where]: this.agents });
      }
      catch { this.failed = true; }
      cx.notify();
    });
  }
  row(id, icon, name, action, hint = "", enabled = true) {
    const t = theme();
    const on = this.rows?.[this.cursor]?.id === id;
    return h_flex().id(id).h(31).px(9).gap(10).rounded(7).items_center().flex_none()
      .text_color(enabled ? t.foreground : t.dim).when(on, el => el.bg(t.selected)).when(enabled, el => el.hover(s => s.bg(t.selected)))
      .on_click(() => { if (enabled) { closeOverlay(props().overlay); action(); } })
      .child(icon).child(div().flex_1().child(name)).child(div().text_size(11).text_color(t.dim).child(on ? "enter" : hint));
  }
  render() {
    const t = theme();
    const list = pickable();
    const space = list.find((w) => w.id === this.space) ?? null;
    // The new tab, then that space shown, so you land where it went.
    const go = () => { if (space) run("space.select", { id: space.id }); };
    const startAgent = agent => { run("tab.new", { space: space?.id, argv: agent.run }); go(); };
    const spaceRow = (w) => {
      const on = w.id === this.space, c = spaceColor(t, w);
      return h_flex().id(`sp-${w.id}`).h(28).px(9).gap(10).rounded(7).items_center().flex_none().cursor_pointer()
        .when(on, (el) => el.bg(t.selected)).when(!on, (el) => el.hover((s) => s.bg(t.hover)))
        .on_click((_e, cx) => { this.space = w.id; cx.notify(); })
        .child(div().w(4).h(14).rounded(2).bg(c))
        .child(div().flex_1().min_w(0).truncate().text_size(12).font_semibold().text_color(on ? t.foreground : t.muted).child(w.name.toUpperCase()))
        .when(on, (el) => el.child(svg("icons/sb14-check.svg").size(14).text_color(c)));
    };
    // Only Claude Code: the other agents (Codex, Pi...) are not used here, installed or not.
    const installed = this.agents.filter(a => a.installed && a.key === "claude");
    const choices = installed;
    // One list for ctrl-n / ctrl-p (or j / k): the spaces, then what to start. Landing on a
    // space picks it; enter on a space goes down to Terminal, enter on the rest runs it.
    const actions = [
      { id: "terminal", run: () => { run("tab.new", { space: space?.id }); go(); } },
      ...installed.map(a => ({ id: a.key, run: () => startAgent(a) })),
      { id: "space", run: () => openNewSpace() },
    ];
    this.rows = [...list.map((w) => ({ id: `sp-${w.id}`, space: w.id })), ...actions];
    this.cursor = Math.min(this.cursor ?? list.length, this.rows.length - 1);
    const moveTo = (i) => { this.cursor = i; const r = this.rows[i]; if (r?.space) this.space = r.space; };
    return v_flex().min_h(0).w_full().h_full().bg(t.popover).p(5).text_size(12.8)
      .id("new-menu").track_focus(this.handle)
      .on_key_down((e, cx) => {
        const m = e.modifiers, plain = !m.control && !m.platform && !m.alt;
        const step = (m.control && e.key === "n") || (plain && (e.key === "j" || e.key === "down")) ? 1
          : (m.control && e.key === "p") || (plain && (e.key === "k" || e.key === "up")) ? -1 : 0;
        if (step) {
          const n = this.rows.length;
          moveTo((this.cursor + step + n) % n);
          cx.stop_propagation(); cx.notify(); return;
        }
        if (!plain) return;
        // tab / shift-tab: the next or previous space.
        if (e.key === "tab" && list.length) {
          const i = list.findIndex((w) => w.id === this.space);
          this.space = list[(i + (e.modifiers.shift ? list.length - 1 : 1)) % list.length].id;
          cx.notify(); return;
        }
        if (e.key === "enter") {
          const r = this.rows[this.cursor];
          if (r?.space) { moveTo(list.length); cx.notify(); return; }
          closeOverlay(props().overlay); r?.run(); return;
        }
        const agent = /^[1-9]$/.test(e.key) ? installed[Number(e.key) - 1] : null;
        if (!agent) return;
        closeOverlay(props().overlay);
        startAgent(agent);
      })
      .child(div().px(9).pt(4).pb(4).text_size(11).text_color(t.dim).child("In space"))
      .children(list.map(spaceRow))
      .child(div().h(1).mx(4).my(5).bg(t.border))
      .child(this.row("terminal", svg("icons/shell.svg").size(14), "Terminal", () => { run("tab.new", { space: space?.id }); go(); }, "", Boolean(space)))
      .child(v_flex().flex_1().min_h(0).overflow_y_scrollbar()
        .children(choices.map((a, i) => this.row(a.key, a.tint ? svg(a.icon).size(14).text_color(t.foreground) : image(a.icon).size(14), a.name,
          () => startAgent(a), a.installed ? (i < 9 ? String(i + 1) : "") : "not installed", a.installed)))
        .when(this.failed || this.agents.length === 0, el => el.child(div().px(9).py(6).text_color(t.dim).child(this.failed ? "Could not check installed agents" : "Checking installed agents…"))))
      .child(div().h(1).mx(4).my(5).bg(t.border))
      // New space asks for its name first, instead of taking the folder's (TORNEO).
      .child(this.row("space", div().w(14).child("+"), "New space…", () => openNewSpace(), shortcut("my-agents.newspace")));
  }
}
