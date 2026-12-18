// PR panel for Herdr.app: the GitHub pull request of the branch checked out in this tab.
// Status, description, review threads, conversation and checks; comment, reply, resolve,
// edit the description, toggle draft, and hand comments or failing checks to an agent.

import { View, div } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, TextView, TextareaState, Textarea, InputState, Input } from "gpui-base";
import { agents, checking, focused, hc, nextCommand, notify, panes, props, run, setBadge, settings, spaces, theme, window } from "herdr";
import * as gh from "./github.js";
import * as prompts from "./prompts.js";
import * as local from "./local.js";
import { features } from "./features.js";
import { ago, duration, tint, color, prState, REVIEW_DECISION, REVIEW_STATE, MERGE_STATE, CHECK_ICON, CHECK_LABEL } from "./format.js";

const MOD = "pr-panel";
const REFRESH_MS = 60000;
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const VIEWS = [["summary", "Resumen"], ["description", "Descripción"], ["comments", "Comentarios"], ["checks", "Checks"], ["files", "Archivos"]];
const INBOX_MS = 120000;

export default class PrStatus extends View {
  init(_p, cx) {
    const p = { ...(_p ?? {}), ...(props() ?? {}) };
    // `follow`: a layout column that shows the PR of whatever tab has focus. Otherwise a pane
    // that stays with the tab it was opened in.
    this.follow = p?.follow === true;
    this.block = typeof p?.block === "string" ? p.block : "pr";
    this.tab = this.follow ? null : p?.tab ?? focused()?.tab ?? null;
    this.cache = new Map();
    // Optional: a fixed PR (`pr`: its URL) or folder (`folder`) instead of the tab's terminals.
    this.fixedPr = typeof p?.pr === "string" ? p.pr : null;
    this.fixedFolder = typeof p?.folder === "string" ? p.folder : null;
    this.view = VIEWS.some(([v]) => v === localStorage.getItem("view")) ? localStorage.getItem("view") : "summary";
    this.hideResolved = localStorage.getItem("hideResolved") === "1";
    this.pr = null; this.noPr = null; this.error = null; this.loading = false; this.busy = null;
    this.note = null; this.where = null; this.key = null; this.loadedAt = 0; this.seq = 0;
    this.open = new Set(); this.replyTo = null; this.replyQuote = null; this.editing = false; this.picker = null; this.confirm = null;
    this.typing = 0;
    this.mdPreview = localStorage.getItem("mdPreview") !== "0";
    this.handle = cx.focus_handle();

    this.commentBox = this.textarea("Escribe un comentario… (⌘⏎ para enviar)", (cx) => this.sendComment(cx));
    this.commentBox.set_auto_grow(2, 10);
    this.replyBox = this.textarea("Tu respuesta… (⌘⏎ para enviar)", (cx) => this.sendReply(cx));
    this.replyBox.set_auto_grow(2, 10);
    this.bodyBox = this.textarea("Descripción de la PR (Markdown)", (cx) => this.saveBody(cx));
    this.bodyBox.set_auto_grow(12, 40);
    this.mergeMethod = localStorage.getItem("mergeMethod");
    this.deleteBranch = localStorage.getItem("deleteBranch") !== "0";
    this.addingReviewer = false;
    this.reviewerBox = InputState.new({ placeholder: "usuario o org/equipo" });
    this.reviewerBox.on("submit", (_e, cx) => { this.addReviewer(cx); cx.notify(); });
    this.reviewerBox.on("focus", (_e, cx) => { this.typing++; cx.notify(); });
    this.reviewerBox.on("blur", (_e, cx) => { this.typing = Math.max(0, this.typing - 1); cx.notify(); });

    // Features (features.js).
    this.mode = "pr"; this.pinned = null;
    this.extras = new Map(); this.logs = new Map(); this.repoLabels = new Map();
    try { this.loops = JSON.parse(localStorage.getItem("loops") ?? "{}") ?? {}; } catch { this.loops = {}; }
    this.inboxData = null; this.inboxSpaces = new Map(); this.snapshot = null; this.inboxAt = 0;
    this.notifyOn = localStorage.getItem("notify") !== "0";
    this.badgeOn = localStorage.getItem("badge") === "1";
    this.reviewing = false;
    this.cleanup = null;
    this.reviewBox = this.textarea("Comentario de la review (obligatorio salvo al aprobar)", () => {});
    this.reviewBox.set_auto_grow(3, 12);
    this.titleEditing = false;
    this.titleBox = this.input("Título de la PR", (cx) => this.saveTitle(cx));
    this.labelPicking = false; this.assigning = false;
    this.assigneeBox = this.input("usuario de GitHub", (cx) => this.addAssignee(cx));
    this.create = { key: null, ready: false, draft: false, waiting: null, template: "",
      title: this.input("Título", () => {}), base: this.input("main", () => {}), body: this.textarea("Descripción (Markdown)", () => {}) };
    this.create.body.set_auto_grow(8, 30);
    this.ticks = 0;

    if (checking()) return;
    cx.timer.every(this.follow ? 1000 : 3000, (cx) => this.tick(cx));
    cx.spawn(async (cx) => {
      for (;;) {
        const c = await nextCommand();
        this.command(c, cx);
        cx.notify();
      }
    });
    this.refresh(cx);
  }

  input(placeholder, submit) {
    const s = InputState.new({ placeholder });
    s.on("submit", (_e, cx) => { submit(cx); cx.notify(); });
    s.on("focus", (_e, cx) => { this.typing++; cx.notify(); });
    s.on("blur", (_e, cx) => { this.typing = Math.max(0, this.typing - 1); cx.notify(); });
    return s;
  }

  textarea(placeholder, submit) {
    const s = TextareaState.new({ placeholder });
    s.on("submit", (e, cx) => { if (e?.secondary) { submit(cx); cx.notify(); } });
    s.on("focus", (_e, cx) => { this.typing++; cx.notify(); });
    s.on("blur", (_e, cx) => { this.typing = Math.max(0, this.typing - 1); cx.notify(); });
    s.on("change", (_e, cx) => cx.notify());
    return s;
  }

  // ---- where: the folder of this tab's terminals --------------------------------------------

  // The tab this copy shows: its own, or (following) the focused one.
  currentTab() { return this.follow ? focused()?.tab ?? null : this.tab ?? focused()?.tab ?? null; }

  location() {
    const tab = this.currentTab();
    const space = spaces().find((s) => s.tabs.some((x) => x.id === tab)) ?? spaces().find((s) => s.active);
    const here = panes().filter((p) => p.tab === tab && p.terminal);
    const pane = here.find((p) => p.focused && p.cwd) ?? here.find((p) => p.cwd);
    const f = focused();
    const cwd = this.fixedFolder || pane?.cwd || (f?.tab === tab ? f?.cwd : null) || space?.folder || null;
    return { cwd, on: space?.machine ?? null, space: space?.id ?? null, tab };
  }

  opts() { return { cwd: this.where?.root ?? this.where?.cwd, on: this.where?.on ?? null }; }

  tick(cx) {
    this.ticks++;
    if (this.note && Date.now() > this.note.until) { this.note = null; cx.notify(); }
    if (this.create.waiting && this.ticks % 3 === 0) this.checkDraft(cx);
    // The column keeps the inbox (and so notifications, the badge and loops) up to date.
    if ((this.follow || this.mode === "inbox") && window()?.visible !== false && Date.now() - this.inboxAt > INBOX_MS) this.pollInbox(cx);
    const where = this.location(), key = this.keyOf(where);
    // Following: no tab shown (the home screen) keeps the last PR on screen.
    if (key !== this.key && !(this.follow && !where.tab)) return this.refresh(cx);
    if (window()?.visible === false || this.loading || this.busy) return;
    if (Date.now() - this.loadedAt > REFRESH_MS) this.refresh(cx, { quiet: true });
  }

  // What the panel shows: a pinned PR (from the inbox or a stack), else the tab's folder.
  keyOf(where) { return JSON.stringify([where.on, where.cwd, this.pinned?.url ?? this.fixedPr]); }

  refresh(cx, { quiet = false } = {}) {
    const where = this.location(), key = this.keyOf(where), fixed = this.pinned?.url ?? this.fixedPr;
    if (key !== this.key) {
      if (this.key) this.cache.set(this.key, { pr: this.pr, noPr: this.noPr, where: this.where });
      const seen = this.cache.get(key);
      this.key = key; this.pr = seen?.pr ?? null; this.noPr = seen?.noPr ?? null; this.where = seen?.where ?? null;
      this.error = null; this.open.clear(); this.replyTo = null; this.replyQuote = null; this.editing = false; this.confirm = null; this.picker = null;
      if (seen) quiet = true;
    }
    if (!where.cwd) { this.error = "Esta pestaña no tiene ninguna terminal con carpeta"; cx.notify(); return; }
    const seq = ++this.seq;
    this.loading = !quiet || !this.pr;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const root = await gh.repoRoot(where.cwd, where.on);
        if (seq !== this.seq) return;
        if (!root && !fixed) { this.pr = null; this.noPr = { folder: where.cwd }; this.error = null; return; }
        const checkout = root ? await local.checkout(root, where.on).catch(() => null) : null;
        this.where = { ...where, root: root ?? where.cwd, checkout };
        const ref = fixed ? gh.refFromUrl(fixed) : await gh.detectPr(root, where.on);
        const pr = await gh.fetchPullRequest(ref, this.opts());
        if (seq !== this.seq) return;
        this.pr = pr; this.noPr = null; this.error = null;
        this.loadExtras(cx, pr);
        if (this.loops[pr.url]) this.loopStep(cx, pr);
      } catch (e) {
        if (seq !== this.seq) return;
        if (e instanceof gh.NoPullRequest) { this.pr = null; this.noPr = { branch: e.branch }; this.error = null; }
        else if (!quiet || !this.pr) this.error = String(e?.message ?? e);
        else this.say(`No se pudo actualizar: ${e?.message ?? e}`, "error");
      } finally {
        if (seq === this.seq) {
          this.loading = false; this.loadedAt = Date.now();
          this.cache.set(key, { pr: this.pr, noPr: this.noPr, where: this.where });
          if (this.cache.size > 20) this.cache.delete(this.cache.keys().next().value);
          if (this.noPr?.branch) this.prepareCreate(cx);
        }
        cx.notify();
      }
    });
  }

  // A write to GitHub, then a fresh read.
  act(cx, label, done, fn) {
    if (this.busy) return;
    this.busy = label;
    cx.spawn(async (cx) => {
      try {
        await fn();
        if (done) this.say(done, "success");
        this.busy = null;
        this.refresh(cx, { quiet: true });
      } catch (e) {
        this.say(String(e?.message ?? e), "error");
      } finally {
        this.busy = null;
        cx.notify();
      }
    });
  }

  say(text, level = "info") { this.note = { text, level, until: Date.now() + 6000 }; }

  // ---- actions ---------------------------------------------------------------------------------

  sendComment(cx) {
    const body = this.commentBox.value().trim();
    if (!body || !this.pr) return;
    const ref = this.pr.ref;
    this.act(cx, "Publicando comentario…", "Comentario publicado", async () => {
      await gh.addComment(ref, body, this.opts());
      this.commentBox.set_value("");
    });
  }

  sendReply(cx) {
    const body = this.replyBox.value().trim(), id = this.replyTo, quoted = this.replyQuote;
    if (!body || !id || !this.pr) return;
    const ref = this.pr.ref;
    this.act(cx, "Respondiendo…", "Respuesta publicada", async () => {
      // Review threads have real replies; conversation comments and reviews don't on GitHub,
      // so those become a new comment that quotes the original and mentions its author.
      if (quoted) await gh.addComment(ref, `${quoteReply(quoted)}\n\n${body}`, this.opts());
      else await gh.replyToThread(id, body, this.opts());
      this.replyBox.set_value("");
      this.replyTo = null; this.replyQuote = null;
    });
  }

  startReply(id, quoted = null) {
    this.replyTo = id; this.replyQuote = quoted;
    this.replyBox.set_value("");
    this.replyBox.focus();
  }

  resolve(t, cx) {
    this.act(cx, t.resolved ? "Reabriendo hilo…" : "Resolviendo hilo…", t.resolved ? "Hilo reabierto" : "Hilo resuelto",
      () => gh.setThreadResolved(t.id, !t.resolved, this.opts()));
  }

  startEdit() {
    if (!this.pr) return;
    this.bodyBox.set_value(this.pr.body);
    this.editing = true;
    this.bodyBox.focus();
  }

  saveBody(cx) {
    if (!this.pr || !this.editing) return;
    const body = this.bodyBox.value(), ref = this.pr.ref;
    this.act(cx, "Guardando descripción…", "Descripción actualizada", async () => {
      await gh.editBody(ref, body, this.opts());
      this.editing = false;
    });
  }

  toggleDraft(cx) {
    if (!this.pr) return;
    const draft = !this.pr.draft, ref = this.pr.ref;
    this.confirm = null;
    this.act(cx, draft ? "Pasando a borrador…" : "Marcando lista…", draft ? "La PR vuelve a ser borrador" : "PR lista para revisión",
      () => gh.setDraft(ref, draft, this.opts()));
  }

  method() {
    const m = this.pr?.repo.methods ?? [];
    for (const c of [this.mergeMethod, this.pr?.repo.defaultMethod, "SQUASH"]) if (m.includes(c)) return c;
    return m[0] ?? "SQUASH";
  }

  doMerge(cx, auto) {
    const pr = this.pr;
    if (!pr) return;
    const method = this.method(), ref = pr.ref, sha = pr.headSha, head = pr.head;
    const removeBranch = !auto && this.deleteBranch && !pr.cross && !pr.repo.deletesBranch;
    this.confirm = null;
    this.act(cx, auto ? "Activando auto-merge…" : "Mergeando…", null, async () => {
      await gh.merge(ref, { method, auto, sha }, this.opts());
      if (auto) { this.say("Auto-merge activado: se mergeará cuando se cumplan los requisitos", "success"); return; }
      if (removeBranch) {
        try { await gh.deleteRemoteBranch(ref, head, this.opts()); this.say(`PR mergeada y rama ${head} borrada`, "success"); }
        catch (e) { this.say(`PR mergeada, pero no se pudo borrar la rama: ${e?.message ?? e}`, "error"); }
      } else this.say("PR mergeada", "success");
    });
  }

  disableAuto(cx) {
    const ref = this.pr?.ref;
    if (ref) this.act(cx, "Desactivando auto-merge…", "Auto-merge desactivado", () => gh.disableAutoMerge(ref, this.opts()));
  }

  requestClaudeReview(cx) {
    const ref = this.pr?.ref;
    if (ref) this.act(cx, "Comentando /review…", "Comentado /review: la revisión de Claude empezará en breve", () => gh.addComment(ref, "/review", this.opts()));
  }

  updateBranch(cx, rebase) {
    const ref = this.pr?.ref;
    this.confirm = null;
    if (ref) this.act(cx, "Actualizando rama…", rebase ? "Rama rebasada sobre la base" : "Base mergeada en la rama",
      () => gh.updateBranch(ref, rebase, this.opts()));
  }

  rerun(cx, ids) {
    const ref = this.pr?.ref;
    if (ref && ids.length) this.act(cx, "Re-ejecutando checks…", ids.length === 1 ? "Workflow relanzado" : `${ids.length} workflows relanzados`,
      () => gh.rerunFailed(ref, ids, this.opts()));
  }

  setOpen(cx, open) {
    const ref = this.pr?.ref;
    this.confirm = null;
    if (ref) this.act(cx, open ? "Reabriendo…" : "Cerrando…", open ? "PR reabierta" : "PR cerrada", () => gh.setOpen(ref, open, this.opts()));
  }

  addReviewer(cx) {
    const who = this.reviewerBox.value().trim().replace(/^@/, ""), ref = this.pr?.ref;
    if (!who || !ref) return;
    this.act(cx, `Pidiendo revisión a @${who}…`, `Revisión pedida a @${who}`, async () => {
      await gh.addReviewer(ref, who, this.opts());
      this.reviewerBox.set_value("");
      this.addingReviewer = false;
    });
  }

  createPr(cx) {
    this.act(cx, "Abriendo GitHub…", null, () => gh.createPrWeb(this.opts()));
  }

  // Agents in this tab's space, the ones in this tab first.
  candidates() {
    const space = this.where?.space ?? this.location().space;
    const list = agents().filter((a) => a.space === space);
    const tab = this.currentTab();
    return list.sort((a, b) => Number(b.tab === tab) - Number(a.tab === tab));
  }

  // `after(agent)` runs once the text is delivered (the CI loop and drafts remember who got it).
  toAgent(cx, label, text, after) {
    const list = this.candidates();
    if (!list.length) { this.say("No hay ningún agente en este espacio", "error"); return; }
    if (list.length === 1) return this.deliver(cx, list[0], text, label, after);
    this.picker = { label, text, after };
  }

  deliver(cx, agent, text, label, after) {
    this.picker = null;
    cx.spawn(async (cx) => {
      try {
        const r = await hc(["send", agent.address, text]);
        if (r.code !== 0) throw new Error(r.stderr.trim() || "hc send falló");
        after?.(agent);
        notify({ title: "Enviado al agente", body: `${label} → ${agentName(agent)}`, level: "success",
          action: { name: "agent.focus", args: { terminal: agent.address } } });
      } catch (e) {
        this.say(`No se pudo enviar: ${e?.message ?? e}`, "error");
      }
      cx.notify();
    });
  }

  closePane() {
    if (this.follow) { run("layout.hide", { id: this.block }); return; }
    const me = panes().find((p) => p.mod === MOD && p.tab === this.tab);
    if (me) run("pane.close", { pane: me.pane });
  }

  openUrl(url, cx) { if (/^https:\/\//.test(url ?? "")) cx.open_url(url); }

  command(c, cx) {
    if (c === "focus") { this.handle.focus(); return; }
    if (c === "refresh") return this.refresh(cx);
    if (c === "open" && this.pr) return this.openUrl(this.pr.url, cx);
    if (c === "close") return this.closePane();
    if (c === "cancel") { this.confirm = null; this.picker = null; this.addingReviewer = false; if (this.cleanup?.phase !== "running") this.cleanup = null; return; }
    if (c === "review" && this.pr) return this.requestClaudeReview(cx);
    if (c === "merge" && this.pr) { this.setView("summary"); this.confirm = "merge"; return; }
    if (c === "inbox") { this.mode = this.mode === "inbox" ? "pr" : "inbox"; if (this.mode === "inbox") this.pollInbox(cx); return; }
    if (c === "cleanup") return this.scanCleanup(cx);
    if (c === "unpin") { this.pinned = null; return this.refresh(cx); }
    if (VIEWS.some(([v]) => v === c)) return this.setView(c);
  }

  // ---- render ----------------------------------------------------------------------------------

  render(cx) {
    const t = theme();
    const mono = String(settings()?.font_family ?? "Menlo");
    this.t = t; this.mono = mono;
    return v_flex().id("root").size_full().relative().bg(this.follow ? t.chrome : t.background).text_color(t.foreground).text_size(13)
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.key_down(e, cx))
      .child(this.header())
      .when(Boolean(this.pr) && this.mode === "pr", (el) => el.child(this.tabs()))
      .child(this.banner())
      .child(div().flex_1().min_h(0).relative()
        .child(v_flex().id("pr-body").absolute().inset_0().overflow_y_scroll().px(14).py(12).gap(12).children(this.body()))
        .child(Scrollbar.vertical("pr-body").absolute().inset_0()))
      .when(Boolean(this.pr) && this.mode === "pr" && this.view === "comments", (el) => el.child(this.composer()))
      .when(Boolean(this.picker), (el) => el.child(this.agentPicker()));
  }

  key_down(e, cx) {
    if (this.typing || this.picker) { if (e.key === "escape" && this.picker) { this.picker = null; cx.notify(); } return; }
    const k = e.key, mod = e.modifiers ?? {};
    if (k === "escape" && this.confirm) { this.confirm = null; cx.stop_propagation(); cx.notify(); return; }
    if (mod.platform || mod.control || mod.alt) return;
    if (k === "r") this.refresh(cx);
    else if (k === "o" && this.pr) this.openUrl(this.pr.url, cx);
    else if (/^[1-5]$/.test(k)) this.setView(VIEWS[Number(k) - 1][0]);
    else if (k === "i") { this.mode = this.mode === "inbox" ? "pr" : "inbox"; if (this.mode === "inbox") this.pollInbox(cx); }
    else return;
    cx.stop_propagation();
    cx.notify();
  }

  setView(v) { this.view = v; localStorage.setItem("view", v); }

  // A small button: text, optional tooltip, disabled while busy.
  button(id, label, onClick, o = {}) {
    const t = this.t, off = Boolean(o.off || (this.busy && !o.always));
    const solid = o.kind === "solid";
    return h_flex().id(id).flex_none().h(o.h ?? 26).px(o.px ?? 9).gap(5).items_center().justify_center().rounded(6).text_size(12)
      .when(solid, (e) => e.bg(off ? t.raised : t.solid).text_color(off ? t.dim : t.solid_foreground))
      .when(!solid, (e) => e.border_1().border_color(t.border).text_color(off ? t.dim : o.color ?? t.foreground))
      .when(Boolean(o.tip), (e) => e.tooltip(o.tip))
      .when(!off, (e) => e.cursor_pointer().hover((s) => s.bg(solid ? t.solid : t.hover)))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => { cx.stop_propagation(); if (!off) onClick(cx); cx.notify(); })
      .child(label);
  }

  // A Markdown textarea: format bar, the text, and a live preview of what GitHub will show.
  mdField(s, key, o = {}) {
    const t = this.t;
    const tool = (id, label, tip, fn) => this.button(`md-${key}-${id}`, label, () => { fn(); s.focus(); }, { h: 22, px: 7, tip, always: true });
    const v = s.value();
    return v_flex().gap(6)
      .child(h_flex().gap(4).items_center().flex_wrap()
        .child(tool("b", "B", "Negrita", () => mdWrap(s, "**", "**", "texto")))
        .child(tool("i", "I", "Cursiva", () => mdWrap(s, "_", "_", "texto")))
        .child(tool("s", "S", "Tachado", () => mdWrap(s, "~~", "~~", "texto")))
        .child(tool("c", "</>", "Código", () => mdWrap(s, "`", "`", "código")))
        .child(tool("k", "```", "Bloque de código", () => mdWrap(s, "```\n", "\n```", "código", true)))
        .child(tool("q", "❝", "Cita", () => mdLines(s, () => "> ")))
        .child(tool("ul", "•", "Lista", () => mdLines(s, () => "- ")))
        .child(tool("ol", "1.", "Lista numerada", () => mdLines(s, (i) => `${i + 1}. `)))
        .child(tool("a", "🔗", "Enlace", () => mdWrap(s, "[", "](https://)", "texto")))
        .child(div().flex_1())
        .child(this.button(`md-${key}-prev`, this.mdPreview ? "Ocultar vista previa" : "Vista previa",
          () => { this.mdPreview = !this.mdPreview; localStorage.setItem("mdPreview", this.mdPreview ? "1" : "0"); }, { h: 22, px: 7, always: true })))
      .child(div().p(8).rounded(8).border_1().border_color(o.border ?? t.border).bg(t.background).cursor_text()
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .child(Textarea.new(s).w_full().text_size(12.5).when(Boolean(o.mono), (e) => e.font_family(this.mono)).text_color(t.foreground)))
      .when(this.mdPreview && Boolean(v.trim()), (e) => e.child(v_flex().gap(4)
        .child(div().text_size(10.5).font_semibold().text_color(t.dim).child("VISTA PREVIA"))
        .child(div().id(`md-${key}-pv`).max_h(o.previewH ?? 240).overflow_y_scroll().p(10).rounded(8).border_1().border_color(t.border).bg(t.surface)
          .child(TextView.markdown(`md-${key}-pvmd`, cleanMarkdown(v)).text_size(12.5).on_link_click((url, cx) => this.openUrl(url, cx))))));
  }

  iconButton(id, glyph, tip, onClick) {
    const t = this.t;
    return div().id(id).flex_none().size(26).flex().items_center().justify_center().rounded(6).text_color(t.muted).text_size(14)
      .tooltip(tip).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((_e, cx) => { cx.stop_propagation(); onClick(cx); cx.notify(); })
      .child(glyph);
  }

  pill(text, status, o = {}) {
    const t = this.t, c = o.color ?? color(t, status);
    return div().flex_none().px(7).h(20).flex().items_center().rounded(10).text_size(11).font_semibold()
      .bg(tint(c, 0.16)).text_color(c).child(text);
  }

  spinner() { return div().flex_none().text_color(this.t.accent).frames(SPINNER, 80).child(SPINNER[0]); }

  header() {
    const t = this.t, pr = this.pr;
    const tools = h_flex().flex_none().gap(2).items_center()
      .when(this.loading || Boolean(this.busy), (e) => e.child(this.spinner()))
      .child(this.iconButton("pr-inbox", this.mode === "inbox" ? "◂" : "☰", this.mode === "inbox" ? "Volver a la PR (i)" : "Bandeja: tus PR y revisiones pedidas (i)",
        (cx) => { this.mode = this.mode === "inbox" ? "pr" : "inbox"; if (this.mode === "inbox") this.pollInbox(cx); }))
      .child(this.iconButton("pr-refresh", "↻", "Actualizar (r)", (cx) => this.mode === "inbox" ? this.pollInbox(cx) : this.refresh(cx)))
      .when(Boolean(pr), (e) => e
        .child(this.iconButton("pr-copy", "⧉", "Copiar URL", (cx) => { cx.write_to_clipboard(pr.url); this.say("URL copiada"); }))
        .child(this.iconButton("pr-web", "↗", "Abrir en GitHub (o)", (cx) => this.openUrl(pr.url, cx))))
      .child(this.iconButton("pr-close", "✕", this.follow ? "Ocultar columna (⌘⌥P)" : "Cerrar panel", () => this.closePane()));
    if (!pr || this.mode === "inbox") {
      return h_flex().flex_none().h(44).px(14).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().flex_1().font_semibold().child(this.mode === "inbox" ? "Bandeja de PR" : "Pull request"))
        .child(tools);
    }
    const pinned = this.pinned ? h_flex().id("pr-pinned").gap(6).items_center().px(8).h(24).rounded(6).bg(tint(t.accent, 0.12)).text_size(11.5).text_color(t.accent)
      .child("📌 Fijada: no sigue a la pestaña").child(div().flex_1())
      .child(div().id("pr-unpin").cursor_pointer().font_semibold().hover((x) => x.text_color(t.foreground))
        .on_click((_e, cx) => { this.pinned = null; this.refresh(cx); cx.notify(); }).child("Volver a la pestaña")) : null;
    const title = this.titleEditing
      ? h_flex().gap(6).items_center()
        .child(div().flex_1().min_w(0).h(30).px(8).flex().items_center().rounded(6).border_1().border_color(t.accent).bg(t.background)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .child(Input.new(this.titleBox).w_full().text_size(14).text_color(t.foreground)))
        .child(this.button("pr-title-save", "Guardar", (cx) => this.saveTitle(cx), { kind: "solid" }))
        .child(this.button("pr-title-cancel", "✕", () => { this.titleEditing = false; this.titleBox.blur(); }, { px: 8, always: true }))
      : h_flex().id("pr-title").gap(6).items_start()
        .child(div().flex_1().min_w(0).text_size(16).font_semibold().child(pr.title))
        .when(pr.state === "OPEN", (e) => e.child(div().id("pr-title-edit").flex_none().pt(3).text_color(t.dim).cursor_pointer().tooltip("Editar el título")
          .hover((x) => x.text_color(t.foreground)).on_click((_e, cx) => { this.startTitleEdit(); cx.notify(); }).child("✎")));
    const [label, st] = prState(pr);
    return v_flex().flex_none().px(14).pt(12).pb(10).gap(6).border_b(1).border_color(t.border)
      .child(h_flex().gap(8).items_center()
        .child(this.pill(label, st))
        .child(div().text_color(t.muted).child(`${pr.ref.repo}#${pr.ref.number}`))
        .child(div().flex_1())
        .child(tools))
      .when(Boolean(pinned), (e) => e.child(pinned))
      .child(title)
      .child(h_flex().gap(6).items_center().flex_wrap().text_size(12).text_color(t.muted)
        .child(div().id("pr-head").min_w(0).max_w("100%").truncate().px(6).rounded(4).bg(t.raised).font_family(this.mono).text_color(t.foreground).tooltip(pr.head).child(pr.head))
        .child("→")
        .child(div().px(6).rounded(4).bg(t.raised).font_family(this.mono).child(pr.base))
        .child(div().child(`· @${pr.author} · ${ago(pr.updatedAt)}`)))
      .child(h_flex().gap(10).items_center().text_size(12)
        .child(div().text_color(t.ansi2).child(`+${pr.additions}`))
        .child(div().text_color(t.ansi1).child(`−${pr.deletions}`))
        .child(div().text_color(t.muted).child(`${pr.changedFiles} archivos · ${pr.commits} commits`)));
  }

  tabs() {
    const t = this.t, pr = this.pr;
    const unresolved = pr.threads.filter((x) => !x.resolved).length;
    const counts = gh.checkCounts(pr);
    const badge = (v) => {
      if (v === "comments") return unresolved ? [String(unresolved), t.ansi3] : pr.comments.length + pr.threads.length ? [String(pr.comments.length + pr.threads.length), t.dim] : null;
      if (v === "files") return pr.filesTotal ? [String(pr.filesTotal), t.dim] : null;
      if (v === "checks") return counts.failure ? [`${counts.failure} ✗`, t.ansi1] : counts.pending ? [`${counts.pending} ●`, t.ansi3] : pr.checks.length ? ["✓", t.ansi2] : null;
      return null;
    };
    return h_flex().flex_none().h(36).px(10).gap(2).items_center().border_b(1).border_color(t.border).children(
      VIEWS.map(([v, label], i) => {
        const on = this.view === v, b = badge(v);
        return h_flex().id(`pr-tab-${v}`).h(26).px(9).gap(5).items_center().rounded(6).text_size(12.5).cursor_pointer()
          .tooltip(`${label} (${i + 1})`)
          .when(on, (e) => e.bg(t.selected).text_color(t.foreground))
          .when(!on, (e) => e.text_color(t.muted).hover((s) => s.text_color(t.foreground).bg(t.hover)))
          .on_click((_e, cx) => { this.setView(v); cx.notify(); })
          .child(label)
          .when(Boolean(b), (e) => e.child(div().text_size(11).text_color(b[1]).child(b[0])));
      }));
  }

  banner() {
    const t = this.t;
    const n = this.busy ? { text: this.busy, level: "info" } : this.note;
    if (!n) return div();
    const c = n.level === "error" ? t.ansi1 : n.level === "success" ? t.ansi2 : t.accent;
    return h_flex().id("pr-note").flex_none().px(14).py(6).gap(8).items_center().bg(tint(c, 0.12)).border_b(1).border_color(tint(c, 0.3))
      .text_size(12).text_color(c)
      .child(div().flex_1().child(n.text))
      .when(!this.busy, (e) => e.cursor_pointer().on_click((_e, cx) => { this.note = null; cx.notify(); }).child(div().text_color(t.dim).child("✕")));
  }

  body() {
    const t = this.t;
    if (this.mode === "inbox") return this.inboxView();
    if (this.error) {
      return [v_flex().gap(10).py(20).items_center()
        .child(div().text_color(t.ansi1).child("No se pudo cargar la PR"))
        .child(div().text_size(12).text_color(t.muted).child(this.error))
        .child(this.button("pr-retry", "Reintentar", (cx) => this.refresh(cx)))];
    }
    if (this.noPr?.folder) {
      return [v_flex().gap(10).py(24).items_center()
        .child(div().text_size(28).text_color(t.dim).child("⌂"))
        .child(div().text_color(t.muted).child("Esta carpeta no es un repositorio git"))
        .child(div().text_size(12).text_color(t.dim).child(this.noPr.folder))];
    }
    if (this.noPr) return this.createForm();
    if (!this.pr) {
      return [h_flex().gap(8).py(24).justify_center().text_color(t.muted).child(this.spinner()).child("Buscando la PR de esta rama…")];
    }
    if (this.view === "description") return this.description();
    if (this.view === "comments") return this.comments();
    if (this.view === "checks") return this.checks();
    if (this.view === "files") return this.filesView();
    return this.summary();
  }

  card(title, children, right) {
    const t = this.t;
    return v_flex().gap(8).p(12).rounded(10).border_1().border_color(t.border).bg(t.surface)
      .child(h_flex().gap(8).items_center()
        .child(div().flex_1().text_size(11).font_semibold().text_color(t.muted).child(title.toUpperCase()))
        .when(Boolean(right), (e) => e.child(right)))
      .children(children);
  }

  summary() {
    const t = this.t, pr = this.pr;
    const out = [];

    out.push(...this.mergeCards());
    const aiCard = this.aiCard();
    if (aiCard) out.push(aiCard);

    // Reviews.
    const latest = gh.latestReviews(pr);
    const [dLabel, dStatus] = REVIEW_DECISION[pr.reviewDecision] ?? ["Sin decisión", "neutral"];
    const reviewers = [...latest.values()].map((r) => {
      const [icon, word, st] = REVIEW_STATE[r.state] ?? ["·", r.state, "neutral"];
      return h_flex().id(`pr-rev-${r.id}`).gap(8).items_center().cursor_pointer().rounded(6).px(4).mx(-4)
        .hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.openUrl(r.url, cx))
        .child(div().w(18).text_color(color(t, st)).child(icon))
        .child(div().flex_1().child(`@${r.author}`))
        .child(div().text_size(12).text_color(t.dim).child(`${word} ${ago(r.submittedAt)}`));
    });
    const pending = pr.requested.filter((l) => !latest.has(l)).map((l) =>
      h_flex().gap(8).items_center().px(4).mx(-4)
        .child(div().w(18).text_color(t.ansi3).child("●"))
        .child(div().flex_1().child(`@${l}`))
        .child(div().text_size(12).text_color(t.dim).child("Pendiente")));
    const ask = pr.state !== "OPEN" ? [] : this.addingReviewer
      ? [h_flex().gap(6).items_center()
        .child(div().flex_1().min_w(0).h(26).px(8).flex().items_center().rounded(6).border_1().border_color(t.accent).bg(t.background)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .child(Input.new(this.reviewerBox).w_full().text_size(12.5).text_color(t.foreground)))
        .child(this.button("pr-reviewer-add", "Pedir", (cx) => this.addReviewer(cx), { kind: "solid", h: 26 }))
        .child(this.button("pr-reviewer-cancel", "✕", () => { this.addingReviewer = false; this.reviewerBox.blur(); }, { h: 26, px: 8, always: true }))]
      : [h_flex().gap(6)
        .child(this.button("pr-reviewer", "+ Pedir revisión", () => { this.addingReviewer = true; this.reviewerBox.focus(); }, { h: 24, px: 8 }))];
    out.push(this.card("Revisión", [
      ...reviewers, ...pending,
      ...(reviewers.length + pending.length ? [] : [div().text_size(12).text_color(t.dim).child("Nadie ha revisado ni hay revisores asignados")]),
      ...ask,
      ...this.reviewForm(),
    ], this.pill(dLabel, dStatus)));
    const stackCard = this.stackCard();
    if (stackCard) out.push(stackCard);

    // Checks.
    const counts = gh.checkCounts(pr), total = pr.checks.length;
    if (total) {
      const bar = h_flex().h(6).rounded(3).overflow_hidden().bg(t.raised).children(
        gh.CHECK_ORDER.filter((s) => counts[s]).map((s) => div().h_full().flex_grow(counts[s]).flex_basis(0).bg(color(t, s))));
      const legend = h_flex().gap(12).flex_wrap().text_size(12).children(
        gh.CHECK_ORDER.filter((s) => counts[s]).map((s) => h_flex().gap(4).child(div().text_color(color(t, s)).child(CHECK_ICON[s])).child(div().text_color(t.muted).child(`${counts[s]} ${CHECK_LABEL[s]}`))));
      const failing = pr.checks.filter((c) => c.status === "failure").slice(0, 5).map((c, i) => this.checkRow(c, `sum-${i}`));
      const runs = gh.failedRuns(pr);
      const loop = this.loopRow();
      out.push(this.card(`Checks · ${total}`, [bar, legend, ...failing, ...(loop ? [loop] : [])],
        h_flex().gap(6)
          .when(runs.length > 0, (e) => e.child(this.button("pr-rerun", "↻ Re-ejecutar fallidos", (cx) => this.rerun(cx, runs), { h: 22, px: 7 })))
          .child(this.button("pr-see-checks", "Ver todos", () => this.setView("checks"), { h: 22, px: 7, always: true }))));
    } else {
      out.push(this.card("Checks", [div().text_size(12).text_color(t.dim).child("Esta PR no tiene checks")]));
    }

    // Comments.
    const unresolved = pr.threads.filter((x) => !x.resolved);
    out.push(this.card("Comentarios", [
      div().text_size(12.5).child(unresolved.length
        ? `${unresolved.length} ${unresolved.length === 1 ? "hilo sin resolver" : "hilos sin resolver"} de ${pr.threads.length} · ${pr.comments.length} en la conversación`
        : `${pr.threads.length} hilos, todos resueltos · ${pr.comments.length} en la conversación`),
      h_flex().gap(6)
        .child(this.button("pr-see-comments", "Ver comentarios", () => this.setView("comments")))
        .when(unresolved.length > 0, (e) => e.child(this.button("pr-all-agent", "Enviar sin resolver al agente",
          (cx) => this.toAgent(cx, `${unresolved.length} hilos`, prompts.threadsPrompt(pr, unresolved)), { always: true }))),
    ]));

    const kanbanCard = this.kanbanCard();
    if (kanbanCard) out.push(kanbanCard);
    out.push(this.metaCard());
    return out;
  }

  // Merge: how, whether it can go now, and the confirmation. Then the other PR actions.
  mergeCards() {
    const t = this.t, pr = this.pr, out = [];
    const [mLabel, mStatus] = pr.state === "OPEN" ? (MERGE_STATE[pr.mergeState] ?? [pr.mergeState || "—", "neutral"]) : prState(pr);
    const dates = div().text_size(12).text_color(t.dim).child(`Creada ${ago(pr.createdAt)} · actualizada ${ago(pr.updatedAt)}`
      + (pr.mergedAt ? ` · merged ${ago(pr.mergedAt)}` : pr.closedAt ? ` · cerrada ${ago(pr.closedAt)}` : ""));
    const status = h_flex().gap(8).items_center()
      .child(div().text_color(color(t, mStatus)).child(mStatus === "neutral" ? "○" : "●"))
      .child(div().flex_1().child(mLabel));
    if (pr.state !== "OPEN") {
      out.push(this.card("Merge", [status, dates]));
      if (pr.state === "CLOSED") out.push(this.card("Acciones", [h_flex().gap(6).flex_wrap()
        .child(this.button("pr-reopen", "Reabrir PR", (cx) => this.setOpen(cx, true)))]));
      return out;
    }

    const method = this.method(), names = { SQUASH: "Squash", MERGE: "Merge commit", REBASE: "Rebase" };
    const ready = ["CLEAN", "HAS_HOOKS", "UNSTABLE"].includes(pr.mergeState);
    const waiting = ["BLOCKED", "BEHIND", "UNKNOWN"].includes(pr.mergeState);
    const canAuto = waiting && pr.repo.autoMerge && !pr.draft;
    const why = pr.draft ? "Es un borrador: márcala lista para poder mergear"
      : pr.mergeState === "DIRTY" ? "Resuelve los conflictos antes de mergear"
      : waiting && !canAuto ? "GitHub aún no permite mergearla" : null;
    const methods = h_flex().gap(2).p(2).rounded(8).bg(t.raised).children(pr.repo.methods.map((m) =>
      div().id(`pr-method-${m}`).h(24).px(9).flex().items_center().rounded(6).text_size(12).cursor_pointer()
        .when(m === method, (e) => e.bg(t.selected).text_color(t.foreground))
        .when(m !== method, (e) => e.text_color(t.muted).hover((x) => x.text_color(t.foreground)))
        .on_click((_e, cx) => { this.mergeMethod = m; localStorage.setItem("mergeMethod", m); cx.notify(); })
        .child(names[m])));
    const deletable = !pr.cross && !pr.repo.deletesBranch;
    const del = !deletable ? div().text_size(11.5).text_color(t.dim).child(pr.repo.deletesBranch ? "GitHub borra la rama al mergear" : "")
      : h_flex().id("pr-delete-branch").gap(6).items_center().text_size(12).cursor_pointer().text_color(t.muted)
        .hover((x) => x.text_color(t.foreground))
        .on_click((_e, cx) => { this.deleteBranch = !this.deleteBranch; localStorage.setItem("deleteBranch", this.deleteBranch ? "1" : "0"); cx.notify(); })
        .child(div().text_color(this.deleteBranch ? t.accent : t.dim).child(this.deleteBranch ? "☑" : "☐"))
        .child("Borrar la rama remota");

    let action;
    if (pr.autoMerge) {
      action = h_flex().gap(8).items_center()
        .child(div().flex_1().text_size(12.5).text_color(t.ansi2).child(`Auto-merge activo (${names[pr.autoMerge.method] ?? pr.autoMerge.method}) · @${pr.autoMerge.by}`))
        .child(this.button("pr-auto-off", "Desactivar", (cx) => this.disableAuto(cx)));
    } else if (this.confirm === "merge" && (ready || canAuto)) {
      action = v_flex().gap(8).p(10).rounded(8).bg(tint(t.ansi2, 0.08)).border_1().border_color(tint(t.ansi2, 0.35))
        .child(div().text_size(12.5).child(canAuto && !ready
          ? `¿Activar auto-merge (${names[method]}) de #${pr.ref.number} en ${pr.base}? Se mergeará cuando se cumplan los requisitos.`
          : `¿Mergear #${pr.ref.number} en ${pr.base} con ${names[method]}${deletable && this.deleteBranch ? " y borrar la rama" : ""}?`))
        .when(pr.mergeState === "UNSTABLE", (e) => e.child(div().text_size(12).text_color(t.ansi3).child("Hay checks no obligatorios fallando.")))
        .child(h_flex().gap(6).justify_end()
          .child(this.button("pr-merge-no", "Cancelar", () => { this.confirm = null; }))
          .child(this.button("pr-merge-yes", canAuto && !ready ? "Sí, activar auto-merge" : "Sí, mergear", (cx) => this.doMerge(cx, canAuto && !ready), { kind: "solid" })));
    } else {
      action = h_flex().gap(8).items_center()
        .child(div().flex_1().text_size(12).text_color(why ? t.ansi3 : t.dim).child(why ?? `Se comprobará que la rama sigue en ${pr.headSha.slice(0, 7)}`))
        .child(this.button("pr-merge", ready ? `Mergear (${names[method]})` : canAuto ? "Activar auto-merge" : "Mergear",
          () => { this.confirm = "merge"; }, { kind: "solid", off: !(ready || canAuto) }));
    }
    const blocking = this.aiBlocking();
    const aiWarn = blocking ? [div().text_size(12).text_color(t.ansi1).child(`Claude: ${blocking} [Bug] sin resolver (bloquean el merge según la regla del repo)`)] : [];
    out.push(this.card("Merge", [status, ...aiWarn, h_flex().gap(10).items_center().flex_wrap().child(methods).child(del), action, dates]));

    // The other actions on the PR.
    const confirmRow = (text, yes, run) => v_flex().gap(8).p(10).rounded(8).bg(t.raised)
      .child(div().text_size(12.5).child(text))
      .child(h_flex().gap(6).justify_end()
        .child(this.button("pr-confirm-no", "Cancelar", () => { this.confirm = null; }))
        .child(this.button("pr-confirm-yes", yes, run, { kind: "solid" })));
    const last = gh.lastReviewRequest(pr);
    const runs = gh.failedRuns(pr);
    const behind = pr.mergeState === "BEHIND" || pr.canUpdateBranch;
    const rows = [
      h_flex().gap(6).flex_wrap()
        .child(this.button("pr-claude-review", "/review (Claude)", (cx) => this.requestClaudeReview(cx), { tip: "Comenta /review para que Claude revise la PR" }))
        .when(behind, (e) => e.child(this.button("pr-update", "Actualizar rama", () => { this.confirm = "update"; }, { tip: "Trae los cambios de la base a la rama" })))
        .when(runs.length > 0, (e) => e.child(this.button("pr-rerun-2", "↻ Re-ejecutar fallidos", (cx) => this.rerun(cx, runs))))
        .child(this.button("pr-draft", pr.draft ? "Marcar lista" : "Pasar a borrador", () => { this.confirm = "draft"; }))
        .child(this.button("pr-close-pr", "Cerrar PR", () => { this.confirm = "close"; }, { color: t.ansi1 })),
      div().text_size(11.5).text_color(t.dim).child(last ? `Último /review de @${last.author} ${ago(last.createdAt)}` : "Nadie ha pedido /review todavía"),
    ];
    if (this.confirm === "draft") rows.push(confirmRow(pr.draft ? "¿Marcar la PR como lista para revisión?" : "¿Volver a pasar la PR a borrador?",
      pr.draft ? "Sí, marcar lista" : "Sí, a borrador", (cx) => this.toggleDraft(cx)));
    if (this.confirm === "close") rows.push(confirmRow(`¿Cerrar #${pr.ref.number} sin mergear? Se puede reabrir después.`, "Sí, cerrar", (cx) => this.setOpen(cx, false)));
    if (this.confirm === "update") rows.push(v_flex().gap(8).p(10).rounded(8).bg(t.raised)
      .child(div().text_size(12.5).child(`¿Traer ${pr.base} a ${pr.head}? Después tendrás que hacer pull en local.`))
      .child(h_flex().gap(6).justify_end()
        .child(this.button("pr-update-no", "Cancelar", () => { this.confirm = null; }))
        .child(this.button("pr-update-rebase", "Rebase", (cx) => this.updateBranch(cx, true)))
        .child(this.button("pr-update-merge", "Merge", (cx) => this.updateBranch(cx, false), { kind: "solid" }))));
    out.push(this.card("Acciones", rows));
    return out;
  }

  description() {
    const t = this.t, pr = this.pr;
    if (this.editing) {
      return [
        h_flex().gap(6).items_center()
          .child(div().flex_1().text_size(11).font_semibold().text_color(t.muted).child("EDITANDO DESCRIPCIÓN"))
          .child(this.button("pr-body-cancel", "Cancelar", () => { this.editing = false; this.bodyBox.blur(); }))
          .child(this.button("pr-body-save", "Guardar", (cx) => this.saveBody(cx), { kind: "solid" })),
        this.mdField(this.bodyBox, "body", { mono: true, border: this.typing ? t.accent : t.border, previewH: 600 }),
        div().text_size(11.5).text_color(t.dim).child("⌘⏎ guarda · Markdown de GitHub"),
      ];
    }
    return [
      h_flex().gap(6).items_center()
        .child(div().flex_1().text_size(11).font_semibold().text_color(t.muted).child("DESCRIPCIÓN"))
        .child(this.button("pr-body-edit", "Editar", () => this.startEdit())),
      pr.body.trim()
        ? TextView.markdown("pr-body-md", cleanMarkdown(pr.body)).selectable(true).text_size(13)
          .on_link_click((url, cx) => this.openUrl(url, cx))
        : div().text_color(t.dim).child("Sin descripción."),
    ];
  }

  comments() {
    const t = this.t, pr = this.pr;
    const shown = pr.threads.filter((x) => !(this.hideResolved && x.resolved));
    const unresolved = pr.threads.filter((x) => !x.resolved);
    const out = [h_flex().gap(8).items_center().flex_wrap()
      .child(div().flex_1().min_w(160).text_size(11).font_semibold().text_color(t.muted).child(`HILOS DE REVISIÓN · ${unresolved.length}/${pr.threads.length} SIN RESOLVER`))
      .child(this.button("pr-hide-resolved", this.hideResolved ? "Mostrar resueltos" : "Ocultar resueltos",
        () => { this.hideResolved = !this.hideResolved; localStorage.setItem("hideResolved", this.hideResolved ? "1" : "0"); }, { h: 22, px: 7, always: true }))
      .child(this.button("pr-claude-review-3", "/review", (cx) => this.requestClaudeReview(cx), { h: 22, px: 7, tip: "Comenta /review para que Claude revise la PR" }))
      .when(unresolved.length > 0, (e) => e.child(this.button("pr-threads-agent", "Todo al agente",
        (cx) => this.toAgent(cx, `${unresolved.length} hilos`, prompts.threadsPrompt(pr, unresolved)), { h: 22, px: 7, always: true })))];
    if (!shown.length) out.push(div().text_size(12).text_color(t.dim).child(pr.threads.length ? "Todos los hilos están resueltos." : "No hay comentarios de revisión en el código."));
    out.push(...shown.map((x) => this.thread(x)));

    const convo = nestReplies([
      ...pr.comments.map((c) => ({ kind: "comment", at: c.createdAt, c })),
      ...pr.reviews.filter((r) => r.body.trim() || r.state === "APPROVED" || r.state === "CHANGES_REQUESTED")
        .map((r) => ({ kind: "review", at: r.submittedAt, c: r })),
    ].sort((a, b) => a.at.localeCompare(b.at)));
    out.push(div().pt(6).text_size(11).font_semibold().text_color(t.muted).child(`CONVERSACIÓN · ${convo.length}`));
    if (!convo.length) out.push(div().text_size(12).text_color(t.dim).child("Nadie ha comentado todavía."));
    out.push(...convo.map((x) => this.conversationItem(x)));
    return out;
  }

  thread(x) {
    const t = this.t, pr = this.pr;
    const open = this.open.has(x.id) || (!x.resolved && !this.open.has(`closed:${x.id}`));
    const loc = x.line ? `${x.path}:${x.line}` : x.path || "(PR)";
    const short = shortPath(loc);
    const first = x.comments[0];
    const head = h_flex().id(`pr-th-${x.id}`).gap(8).items_center().cursor_pointer()
      .on_click((_e, cx) => {
        if (open) { this.open.delete(x.id); this.open.add(`closed:${x.id}`); } else { this.open.add(x.id); this.open.delete(`closed:${x.id}`); }
        cx.notify();
      })
      .child(div().w(10).text_color(t.dim).child(open ? "▾" : "▸"))
      .child(div().flex_1().min_w(0).truncate().font_family(this.mono).text_size(12).text_color(x.resolved ? t.dim : t.foreground).tooltip(loc).child(short))
      .when(x.outdated, (e) => e.child(this.pill("Desactualizado", "pending")))
      .when(x.resolved, (e) => e.child(this.pill("Resuelto", "success")))
      .child(div().flex_none().text_size(11.5).text_color(t.dim).child(`${x.comments.length} · ${ago(first?.createdAt)}`));
    const card = v_flex().gap(8).p(10).rounded(10).border_1().border_color(x.resolved ? t.border : tint(t.ansi3, 0.4)).bg(t.surface).child(head);
    if (!open) {
      return card.child(div().text_size(12).text_color(t.dim).truncate().child(first ? `@${first.author}: ${first.body.replace(/\s+/g, " ")}` : ""));
    }
    const hunk = (first?.diffHunk ?? "").split("\n").filter(Boolean).slice(-6);
    return card
      .when(hunk.length > 0, (e) => e.child(v_flex().rounded(6).overflow_hidden().border_1().border_color(t.border).font_family(this.mono).text_size(11.5).children(
        hunk.map((l, i) => {
          const c = l[0] === "+" ? t.ansi2 : l[0] === "-" ? t.ansi1 : l.startsWith("@@") ? t.ansi4 : null;
          return div().id(`h-${x.id}-${i}`).px(8).py(0.5).whitespace_nowrap().overflow_hidden()
            .when(Boolean(c), (d) => d.bg(tint(c, 0.12)).text_color(c)).when(!c, (d) => d.text_color(t.muted)).child(l || " ");
        }))))
      .children(x.comments.map((c, i) => this.commentBlock(c, `${x.id}-${i}`, x)))
      .when(this.replyTo === x.id, (e) => e.child(this.replyComposer()))
      .child(h_flex().gap(6).flex_wrap()
        .when(this.replyTo !== x.id, (e) => e.child(this.button(`pr-reply-${x.id}`, "Responder", () => this.startReply(x.id), { h: 24, px: 8 })))
        .child(this.button(`pr-resolve-${x.id}`, x.resolved ? "Reabrir" : "Resolver", (cx) => this.resolve(x, cx), { h: 24, px: 8 }))
        .child(this.button(`pr-agent-${x.id}`, "Enviar al agente", (cx) => this.toAgent(cx, loc, prompts.threadPrompt(pr, x)), { h: 24, px: 8, always: true }))
        .when(this.localOk() && Boolean(x.path) && x.line != null, (e) => e.child(this.button(`pr-code-${x.id}`, "Ir al código", () => this.editFile(x.path, x.line), { h: 24, px: 8, always: true, tip: `${x.path}:${x.line}` })))
        .child(this.button(`pr-open-${x.id}`, "↗", (cx) => this.openUrl(x.url, cx), { h: 24, px: 8, always: true, tip: "Abrir en GitHub" })));
  }

  commentBlock(c, key, thread) {
    const t = this.t;
    return v_flex().gap(4)
      .child(h_flex().gap(6).items_center().text_size(12)
        .child(div().font_semibold().child(`@${c.author}`))
        .child(div().text_color(t.dim).child(ago(c.createdAt))))
      .child(c.body.trim()
        ? TextView.markdown(`md-${key}`, cleanMarkdown(c.body)).selectable(true).text_size(12.5).on_link_click((url, cx) => this.openUrl(url, cx))
        : div().text_size(12).text_color(t.dim).child("(sin texto)"))
      .when(Boolean(thread), (e) => { const b = this.suggestionButtons(thread, c, key); return b ? e.child(b) : e; });
  }

  conversationItem({ kind, c, replies = [] }) {
    const t = this.t, pr = this.pr;
    const review = kind === "review" ? REVIEW_STATE[c.state] : null;
    const key = `c:${c.id}`;
    const replying = this.replyTo === key || replies.some((r) => this.replyTo === `c:${r.c.id}`);
    return v_flex().gap(6).p(10).rounded(10).border_1().border_color(t.border).bg(t.surface)
      .child(h_flex().gap(6).items_center().text_size(12)
        .child(div().min_w(0).flex_shrink_1().truncate().font_semibold().child(`@${c.author}`))
        .when(Boolean(review), (e) => e.child(this.pill(review[1], review[2])))
        .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(ago(c.createdAt ?? c.submittedAt)))
        .when(!replying, (e) => e.child(this.button(`pr-creply-${c.id}`, "Responder", () => this.startReply(key, c),
          { h: 22, px: 7, tip: "Nuevo comentario que cita este y menciona a su autor" })))
        .child(this.button(`pr-cagent-${c.id}`, "Agente", (cx) => this.toAgent(cx, `comentario de @${c.author}`,
          kind === "review" ? prompts.reviewPrompt(pr, c) : prompts.commentPrompt(pr, c)), { h: 22, px: 7, always: true, tip: "Enviar al agente" }))
        .child(this.button(`pr-copen-${c.id}`, "↗", (cx) => this.openUrl(c.url, cx), { h: 22, px: 7, always: true, tip: "Abrir en GitHub" })))
      .when(Boolean(c.body.trim()), (e) => e.child(TextView.markdown(`md-c-${c.id}`, cleanMarkdown(c.body)).selectable(true).text_size(12.5)
        .on_link_click((url, cx) => this.openUrl(url, cx))))
      .when(replies.length > 0, (e) => e.child(v_flex().gap(10).mt(2).pl(12).border_l(2).border_color(tint(t.accent, 0.5))
        .children(replies.map((r) => this.nestedReply(r, c)))))
      .when(replying, (e) => e.child(this.replyComposer()));
  }

  nestedReply({ c, parent }, root) {
    const t = this.t, key = `c:${c.id}`, body = stripQuoteHeader(c.body);
    return v_flex().gap(4)
      .child(h_flex().gap(6).items_center().text_size(12)
        .child(div().text_color(t.dim).child("↳"))
        .child(div().min_w(0).flex_shrink_1().truncate().font_semibold().child(`@${c.author}`))
        .when(parent.c.id !== root.id, (e) => e.child(div().flex_none().text_size(11.5).text_color(t.dim).child(`a @${parent.c.author}`)))
        .child(div().flex_1().min_w(0).truncate().text_color(t.dim).child(ago(c.createdAt)))
        .when(this.replyTo !== key, (e) => e.child(this.button(`pr-creply-${c.id}`, "Responder", () => this.startReply(key, c), { h: 22, px: 7 })))
        .child(this.button(`pr-copen-${c.id}`, "↗", (cx) => this.openUrl(c.url, cx), { h: 22, px: 7, always: true, tip: "Abrir en GitHub" })))
      .child(body.trim()
        ? TextView.markdown(`md-c-${c.id}`, cleanMarkdown(body)).selectable(true).text_size(12.5).on_link_click((url, cx) => this.openUrl(url, cx))
        : div().text_size(12).text_color(t.dim).child("(sin texto)"));
  }

  replyComposer() {
    const t = this.t, q = this.replyQuote;
    return v_flex().gap(6)
      .when(Boolean(q), (e) => e.child(div().text_size(11.5).text_color(t.dim).truncate()
        .child(`Cita a @${q.author}: ${quoteText(q.body).replace(/\s+/g, " ") || "(sin texto)"}`)))
      .child(this.mdField(this.replyBox, "reply", { border: t.accent }))
      .child(h_flex().gap(6).justify_end()
        .child(this.button("pr-reply-cancel", "Cancelar", () => { this.replyTo = null; this.replyQuote = null; this.replyBox.blur(); }, { h: 24, px: 8 }))
        .child(this.button("pr-reply-send", "Responder", (cx) => this.sendReply(cx), { h: 24, px: 8, kind: "solid" })));
  }

  composer() {
    const t = this.t;
    return v_flex().flex_none().gap(8).px(14).py(10).border_t(1).border_color(t.border).bg(t.surface)
      .child(this.mdField(this.commentBox, "comment", { previewH: 200 }))
      .child(h_flex().gap(6).items_center()
        .child(div().flex_1().text_size(11.5).text_color(t.dim).child("Comentario en la conversación de la PR"))
        .child(this.button("pr-comment-send", "Comentar", (cx) => this.sendComment(cx), { kind: "solid" })));
  }

  checks() {
    const t = this.t, pr = this.pr;
    if (!pr.checks.length) return [div().text_color(t.dim).child("Esta PR no tiene checks.")];
    const loop = this.loopRow();
    const out = loop ? [loop] : [];
    let group = null;
    for (const [i, c] of pr.checks.entries()) {
      if (c.status !== group) {
        group = c.status;
        out.push(div().pt(i ? 6 : 0).text_size(11).font_semibold().text_color(color(t, c.status))
          .child(`${CHECK_LABEL[c.status] ?? c.status} · ${pr.checks.filter((x) => x.status === c.status).length}`.toUpperCase()));
      }
      out.push(this.checkRow(c, `all-${i}`));
    }
    return out;
  }

  checkRow(c, key) {
    const row = this.checkLine(c, key), log = this.logBlock(c, key);
    return log ? v_flex().gap(6).child(row).child(log) : row;
  }

  checkLine(c, key) {
    const t = this.t, pr = this.pr;
    const name = c.workflow ? `${c.workflow} / ${c.name}` : c.name;
    const time = c.status === "pending" ? duration(c.startedAt) : c.completedAt ? duration(c.startedAt, c.completedAt) : "";
    return h_flex().id(`pr-ck-${key}`).gap(8).items_center().h(30).px(8).mx(-8).rounded(6)
      .when(Boolean(c.url), (e) => e.cursor_pointer().hover((s) => s.bg(t.hover)).tooltip(c.description || c.url)
        .on_click((_e, cx) => this.openUrl(c.url, cx)))
      .child(c.status === "pending"
        ? div().w(14).text_color(color(t, c.status)).frames(SPINNER, 100).child(SPINNER[0])
        : div().w(14).text_color(color(t, c.status)).child(CHECK_ICON[c.status] ?? "·"))
      .child(div().flex_1().min_w(0).truncate().text_size(12.5).child(name))
      .child(div().flex_none().text_size(11.5).text_color(t.dim).child(time))
      .when(c.status === "failure" && /\/actions\/runs\/\d+/.test(c.url), (e) => e.child(this.button(`pr-cklog-${key}`, this.logs.has(this.logKey(c)) ? "Ocultar log" : "Log",
        (cx) => this.toggleLog(cx, c), { h: 22, px: 7, always: true, tip: "Ver el final del log del job" })))
      .when(c.status === "failure" && /\/actions\/runs\/\d+/.test(c.url), (e) => e.child(this.button(`pr-ckrerun-${key}`, "↻",
        (cx) => this.rerun(cx, [/\/actions\/runs\/(\d+)/.exec(c.url)[1]]), { h: 22, px: 7, tip: "Re-ejecutar los jobs fallidos de este workflow" })))
      .when(c.status === "failure", (e) => e.child(this.button(`pr-ckagent-${key}`, "Agente",
        (cx) => this.toAgent(cx, `check ${c.name}`, prompts.checkPrompt(pr, c)), { h: 22, px: 7, always: true, tip: "Pedir al agente que lo arregle" })));
  }

  agentPicker() {
    const t = this.t, list = this.candidates();
    return div().id("pr-picker").absolute().inset_0().bg(tint(t.canvas ?? t.background, 0.7)).flex().items_center().justify_center()
      .on_click((_e, cx) => { this.picker = null; cx.notify(); })
      .child(v_flex().id("pr-picker-card").w(320).max_w("90%").p(12).gap(6).rounded(12).border_1().border_color(t.border).bg(t.popover ?? t.surface)
        .on_click((_e, cx) => cx.stop_propagation())
        .child(div().text_size(11).font_semibold().text_color(t.muted).child("ENVIAR A…"))
        .child(div().text_size(12).text_color(t.dim).truncate().child(this.picker.label))
        .children(list.map((a) => h_flex().id(`pr-pick-${a.address}`).h(32).px(8).gap(8).items_center().rounded(8).cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => { cx.stop_propagation(); this.deliver(cx, a, this.picker.text, this.picker.label, this.picker.after); cx.notify(); })
          .child(div().text_color(color(t, { working: "pending", blocked: "failure", done: "success" }[a.status] ?? "neutral")).child("●"))
          .child(div().flex_1().min_w(0).truncate().child(agentName(a)))
          .child(div().text_size(11.5).text_color(t.dim).child(a.tab === this.currentTab() ? "esta pestaña" : a.tab_name))))
        .child(h_flex().justify_end().pt(4).child(this.button("pr-pick-cancel", "Cancelar", () => { this.picker = null; }, { h: 24, px: 8, always: true }))));
  }
}

// The end of a long path is what tells files apart: keep the last three parts.
function shortPath(p) {
  const parts = String(p).split("/");
  return parts.length > 3 ? `…/${parts.slice(-3).join("/")}` : p;
}

Object.assign(PrStatus.prototype, features);

function agentName(a) {
  const who = a.program?.name || a.app || "agente";
  return a.pane_name ? `${who} · ${a.pane_name}` : a.title ? `${who} · ${a.title}` : who;
}

// GitHub bodies carry HTML comments (templates) and images the view can't load.
const ALERTS = { NOTE: "ℹ️ Nota", TIP: "💡 Consejo", IMPORTANT: "❗ Importante", WARNING: "⚠️ Aviso", CAUTION: "🛑 Cuidado" };

// Wraps the selection (or a placeholder, left selected) in Markdown markers.
function mdWrap(s, pre, post, placeholder, block = false) {
  const v = s.value(), { start, end } = s.selected_range();
  const sel = v.slice(start, end) || placeholder;
  const lead = block && start > 0 && v[start - 1] !== "\n" ? "\n" : "";
  s.replace(`${lead}${pre}${sel}${post}`);
  const from = start + lead.length + pre.length;
  s.set_selected_range({ start: from, end: from + sel.length });
}

// Prefixes every line the selection touches (quotes, lists).
function mdLines(s, prefix) {
  const v = s.value(), { start, end } = s.selected_range();
  const from = start > 0 ? v.lastIndexOf("\n", start - 1) + 1 : 0;
  let to = v.indexOf("\n", Math.max(end, from)); if (to < 0) to = v.length;
  const out = v.slice(from, to).split("\n").map((l, i) => `${prefix(i)}${l}`).join("\n");
  s.set_selected_range({ start: from, end: to });
  s.replace(out);
  s.set_selected_range({ start: from + out.length, end: from + out.length });
}

// Quote replies (see quoteReply) name the comment they answer by URL: hang them under it.
const REPLY_HEAD = /^\s*>\s*@[\w-]+(?:\[bot\])? (?:escribió|wrote) \(\[(?:ver|view)\]\(([^)\s]+)\)\):[^\n]*\n?/;
const anchor = (url) => String(url ?? "").split("#")[1] ?? url;

function nestReplies(items) {
  const byAnchor = new Map(items.map((x) => [anchor(x.c.url), x]));
  for (const x of items) {
    const m = REPLY_HEAD.exec(x.c.body ?? "");
    const parent = m && byAnchor.get(anchor(m[1]));
    if (!parent || parent === x || parent.at > x.at) continue;
    let root = parent;
    for (let i = 0; root.root && i < 50; i++) root = root.root;
    if (root === x) continue;
    x.root = root; x.parent = parent;
  }
  for (const x of items) if (x.root) (x.root.replies ??= []).push(x);
  return items.filter((x) => !x.root);
}

// A nested reply's own text: its quote of the parent goes, the thread already shows it.
function stripQuoteHeader(body) {
  const s = String(body ?? "");
  if (!REPLY_HEAD.test(s)) return s;
  const lines = s.split("\n");
  let i = 0;
  while (i < lines.length && /^\s*>/.test(lines[i])) i++;
  return lines.slice(i).join("\n").trim();
}

// First paragraph-ish of a comment, without HTML comments, quotes or code fences, for a quote reply.
function quoteText(s) {
  const lines = String(s ?? "").replace(/<!--[\s\S]*?-->/g, "").replace(/```[\s\S]*?(```|$)/g, "").split("\n")
    .map((l) => l.trimEnd()).filter((l) => !/^\s*>/.test(l));
  while (lines.length && !lines[0].trim()) lines.shift();
  let text = lines.slice(0, 6).join("\n").trim();
  if (text.length > 400) text = `${text.slice(0, 400).trimEnd()}…`;
  else if (lines.slice(6).some((l) => l.trim())) text += " …";
  return text;
}

function quoteReply(c) {
  const text = quoteText(c.body);
  const head = `> @${c.author} escribió${c.url ? ` ([ver](${c.url}))` : ""}:`;
  return text ? `${head}\n>\n${text.split("\n").map((l) => (l.trim() ? `> ${l}` : ">")).join("\n")}` : head;
}

function cleanMarkdown(s) {
  return String(s).replace(/<!--[\s\S]*?-->/g, "")
    .replace(/^(\s*>\s*)\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*$/gim, (_m, q, k) => `${q}**${ALERTS[k.toUpperCase()]}**`).replace(/!\[([^\]]*)\]\([^)]*\)/g, (_m, alt) => `🖼 ${alt || "imagen"}`).trim();
}
