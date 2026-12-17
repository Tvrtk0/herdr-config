// New space: its name, and under it its colour (the one it would get anyway is picked).
// Enter makes it, Esc cancels. ctrl-n / ctrl-p (or tab / shift-tab) step through the colours.
// my-agents keeps the colours, so the pick goes there through shared "menu.act".
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { run, props, closeOverlay, theme, spaces, shared, setShared } from "herdr";

// The same slots as my-agents: 1..6 the theme's ANSI colours, 7..18 fixed hues.
const SLOT_KEYS = ["ansi5", "ansi6", "ansi9", "ansi12", "ansi11", "ansi10"];
const SLOT_EXTRA = ["#f5a576", "#f7c66b", "#cde77f", "#86d993", "#6fd3e8", "#8fb4ff", "#a99bff", "#e0a3f5", "#f59ac8", "#e8b4a0", "#c9b59a", "#a8b3c2"];
const SLOT_COUNT = 6 + SLOT_EXTRA.length;
const SKIP = (w) => w.name === "~" || ["home", "review"].includes(w.name.toLowerCase());
const slotColor = (t, n) => (n > 6 ? SLOT_EXTRA[n - 7] : t[SLOT_KEYS[n - 1]] ?? t.muted);

// What my-agents would give a new space: the least used of the first six.
function autoSlot() {
  const map = shared("space.colors") ?? {};
  const live = spaces().filter((w) => !SKIP(w));
  const uses = (n) => live.filter((x) => map[x.id] === n).length;
  return [1, 2, 3, 4, 5, 6].reduce((best, n) => (uses(n) < uses(best) ? n : best));
}

export default class MyNewSpace extends View {
  init(_props, cx) {
    this.text = "";
    this.auto = autoSlot();
    this.slot = this.auto;
    this.input = InputState.new({ value: "" });
    this.input.on("change", (_e, cx) => { this.text = this.input.value(); cx.notify(); });
    this.input.on("submit", (_e, cx) => this.submit(cx));
    this.input.focus();
    cx.timer.after(600, () => this.input.focus());
    this.handle = cx.focus_handle();
  }

  submit(cx) {
    const name = this.text.trim(), slot = this.slot;
    const before = new Set(spaces().map((w) => w.id));
    closeOverlay(props().overlay);
    run("space.new", name ? { name } : {});
    // The new space shows up in spaces() a moment later; then its colour goes to my-agents.
    let tries = 0;
    const paint = () => {
      const w = spaces().find((x) => !before.has(x.id));
      if (w) {
        setShared("menu.act", { mod: "my-agents", do: "colour", space: w.id, slot, at: Date.now() });
        run("my-agents.menuact");
      } else if (++tries < 20) cx.timer.after(100, paint);
    };
    cx.timer.after(100, paint);
  }

  step(by, cx) {
    this.slot = ((this.slot - 1 + by + SLOT_COUNT) % SLOT_COUNT) + 1;
    cx.notify();
  }

  render() {
    const t = theme();
    const label = (text) => div().pt(16).pb(7).text_size(11.5).text_color(t.dim).child(text);
    const button = (id, text, primary, action) => h_flex().id(id).h(32).px(14).items_center().rounded(8)
      .border_1().border_color(primary ? t.solid : t.input).bg(primary ? t.solid : t.raised)
      .text_color(primary ? t.solid_foreground : t.foreground).text_size(12.5).font_medium().cursor_pointer()
      .hover((s) => s.opacity(0.88)).on_click(action).child(text);
    const swatch = (n) => {
      const on = n === this.slot, c = slotColor(t, n);
      return div().id(`sw-${n}`).size(28).flex_none().flex().items_center().justify_center().rounded(14)
        .border_2().border_color(on ? t.foreground : t.popover).cursor_pointer()
        .on_click((_e, cx) => { this.slot = n; cx.notify(); })
        .child(div().size(20).rounded(10).bg(c).flex().items_center().justify_center()
          .when(on, (el) => el.child(svg("icons/sb14-check.svg").size(12).text_color(t.popover))));
    };
    const row = (from, to) => h_flex().gap(4).children(Array.from({ length: to - from + 1 }, (_, i) => swatch(from + i)));
    const preview = this.text.trim() || "New space";
    return v_flex().id("my-new-space").track_focus(this.handle)
      .on_key_down((e, cx) => {
        const m = e.modifiers;
        if (e.key === "escape") { closeOverlay(props().overlay); cx.stop_propagation(); return; }
        if ((m.control && e.key === "n") || (!m.control && !m.platform && e.key === "tab" && !m.shift)) { this.step(1, cx); cx.stop_propagation(); return; }
        if ((m.control && e.key === "p") || (e.key === "tab" && m.shift)) { this.step(-1, cx); cx.stop_propagation(); return; }
      })
      .w_full().min_h(0).p(18).bg(t.popover).text_color(t.foreground)
      .child(h_flex().items_center().child(div().flex_1().text_size(15).font_semibold().child("New space"))
        .child(div().text_size(11).text_color(t.dim).child("Esc")))
      .child(label("Name"))
      .child(Input.new(this.input).h(36).px(10).rounded(9).border_1().border_color(t.accent).bg(t.background).text_size(12.8).text_color(t.foreground))
      .child(h_flex().items_center().child(label("Colour")).child(div().flex_1())
        .child(div().pt(16).pb(7).text_size(11).text_color(t.dim).child("⌃N ⌃P")))
      .child(v_flex().gap(4).child(row(1, 9)).child(row(10, 18)))
      // How it will look in the sidebar, and whether the colour is the one it would get anyway.
      .child(h_flex().pt(12).gap(8).items_center()
        .child(div().w(4).h(14).rounded(2).bg(slotColor(t, this.slot)))
        .child(div().text_size(12).font_semibold().child(preview.toUpperCase()))
        .child(div().text_size(11).text_color(t.dim).child(this.slot === this.auto ? "· preselected" : "· your pick")))
      .child(h_flex().pt(18).gap(8).justify_end()
        .child(button("ns-cancel", "Cancel", false, () => closeOverlay(props().overlay)))
        .child(button("ns-save", "Create", true, (_e, cx) => this.submit(cx))));
  }
}
