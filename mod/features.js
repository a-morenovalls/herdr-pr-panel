// The panel's larger features, mixed into the view (main.js): files, review submission,
// suggestions, CI logs and the fix-until-green loop, notifications and the inbox, stacks,
// labels/assignees/title, the native "create PR" form, Claude's review and the KanbanFlow task.
// Every method runs with `this` = the view.

import { div } from "gpui-kit";
import { v_flex, h_flex, TextView, Textarea, Input } from "gpui-base";
import { appHome, hc, notify, readTextFile, run, setBadge, spaces } from "herdr";
import * as gh from "./github.js";
import * as prompts from "./prompts.js";
import * as ai from "./ai.js";
import * as kanban from "./kanban.js";
import * as local from "./local.js";
import * as cleanup from "./cleanup.js";
import { ago, tint, color } from "./format.js";

const INBOX_MS = 120000;
const EXTRA_MS = 300000;
const LOOP_MAX = 3;
const CHANGE = { ADDED: ["+", "success"], DELETED: ["−", "failure"], RENAMED: ["→", "pending"], COPIED: ["⧉", "neutral"], MODIFIED: ["~", "pending"], CHANGED: ["~", "pending"] };
const slug = (s) => String(s).replace(/[^A-Za-z0-9._-]+/g, "-");
const short = (p) => { const parts = String(p).split("/"); return parts.length > 3 ? `…/${parts.slice(-3).join("/")}` : p; };

export const features = {
  // ---- local checkout --------------------------------------------------------------------------

  // The PR's branch is the one checked out where the panel looks: local actions make sense.
  localOk() {
    return Boolean(this.pr && this.where?.root && this.where?.checkout?.branch === this.pr.head);
  },

  localWhere() { return { root: this.where.root, on: this.where.on ?? null, tab: this.currentTab() }; },

  openFile(cx, path) {
    const pr = this.pr;
    if (this.localOk()) {
      cx.spawn(async (cx) => {
        try { if (!(await local.openDiff({ ...this.localWhere(), head: pr.head, base: pr.base, path }))) this.say("No hay ningún pane donde abrir el diff", "error"); }
        catch (e) { this.say(String(e?.message ?? e), "error"); }
        cx.notify();
      });
    } else this.openUrl(`${pr.url}/files`, cx);
  },

  editFile(path, line) {
    if (!this.localOk()) { this.say(`Para abrir el archivo, ten ${this.pr.head} en esta pestaña`, "error"); return; }
    if (!local.openEditor({ ...this.localWhere(), path, line })) this.say("No hay ningún pane donde abrir el editor", "error");
  },

  // ---- files -----------------------------------------------------------------------------------

  filesView() {
    const t = this.t, pr = this.pr, ok = this.localOk();
    const rows = pr.files.map((f, i) => {
      const [glyph, st] = CHANGE[f.change] ?? ["·", "neutral"];
      return h_flex().id(`pr-file-${i}`).gap(8).items_center().h(28).px(8).mx(-8).rounded(6).cursor_pointer()
        .hover((s) => s.bg(t.hover)).tooltip(f.path)
        .on_click((_e, cx) => this.openFile(cx, f.path))
        .child(div().w(12).text_color(color(t, st)).font_family(this.mono).child(glyph))
        .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_family(this.mono).child(short(f.path)))
        .child(div().flex_none().text_size(11.5).text_color(t.ansi2).child(`+${f.additions}`))
        .child(div().flex_none().text_size(11.5).text_color(t.ansi1).child(`−${f.deletions}`))
        .when(ok && f.change !== "DELETED", (e) => e.child(this.button(`pr-file-edit-${i}`, "✎", () => this.editFile(f.path), { h: 22, px: 7, always: true, tip: "Abrir en el editor" })));
    });
    return [
      h_flex().gap(8).items_center()
        .child(div().flex_1().text_size(11).font_semibold().text_color(t.muted).child(`ARCHIVOS · ${pr.filesTotal}`))
        .child(this.button("pr-files-web", "Ver en GitHub ↗", (cx) => this.openUrl(`${pr.url}/files`, cx), { h: 22, px: 7, always: true })),
      div().text_size(11.5).text_color(t.dim).child(ok ? "Clic: diff de la rama contra la base · ✎ abre el archivo"
        : `Clic: abre el diff en GitHub. Con ${pr.head} en esta pestaña se abre en la app.`),
      ...rows,
      ...(pr.filesTotal > pr.files.length ? [div().text_size(12).text_color(t.dim).child(`… y ${pr.filesTotal - pr.files.length} más en GitHub`)] : []),
    ];
  },

  // ---- submitting a review ---------------------------------------------------------------------

  reviewForm() {
    const t = this.t, pr = this.pr, own = pr.author === pr.viewer;
    if (pr.state !== "OPEN") return [];
    if (!this.reviewing) return [h_flex().child(this.button("pr-review-open", "Revisar…", () => { this.reviewing = true; this.reviewBox.focus(); }, { h: 24, px: 8, tip: "Aprobar, pedir cambios o comentar" }))];
    return [v_flex().gap(8)
      .child(div().p(8).rounded(8).border_1().border_color(t.accent).bg(t.background).cursor_text()
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .child(Textarea.new(this.reviewBox).w_full().text_size(12.5).text_color(t.foreground)))
      .child(h_flex().gap(6).flex_wrap()
        .child(this.button("pr-review-cancel", "Cancelar", () => { this.reviewing = false; this.reviewBox.blur(); }, { h: 24, px: 8 }))
        .child(div().flex_1())
        .child(this.button("pr-review-comment", "Comentar", (cx) => this.submitReview(cx, "COMMENT"), { h: 24, px: 8 }))
        .when(!own, (e) => e
          .child(this.button("pr-review-changes", "Pedir cambios", (cx) => this.submitReview(cx, "REQUEST_CHANGES"), { h: 24, px: 8, color: t.ansi1 }))
          .child(this.button("pr-review-approve", "Aprobar", (cx) => this.submitReview(cx, "APPROVE"), { h: 24, px: 8, kind: "solid" }))))
      .when(own, (e) => e.child(div().text_size(11.5).text_color(t.dim).child("Es tu PR: GitHub no deja aprobarla ni pedir cambios.")))];
  },

  submitReview(cx, kind) {
    const body = this.reviewBox.value().trim(), ref = this.pr?.ref;
    if (!ref) return;
    if (kind !== "APPROVE" && !body) { this.say("Escribe un comentario para la review", "error"); return; }
    const done = { APPROVE: "PR aprobada", REQUEST_CHANGES: "Cambios pedidos", COMMENT: "Review enviada" }[kind];
    this.act(cx, "Enviando review…", done, async () => {
      await gh.submitReview(ref, kind, body, this.opts());
      this.reviewBox.set_value(""); this.reviewing = false;
    });
  },

  // ---- suggestions -----------------------------------------------------------------------------

  suggestionButtons(thread, comment, key) {
    const list = local.suggestions(comment.body);
    if (!list.length || thread.resolved) return null;
    const ok = this.localOk() && thread.current;
    return h_flex().gap(6).flex_wrap().children(list.map((text, i) => h_flex().gap(6)
      .when(ok, (e) => e.child(this.button(`pr-sug-${key}-${i}`, list.length > 1 ? `Aplicar sugerencia ${i + 1}` : "Aplicar sugerencia",
        (cx) => this.applySuggestion(cx, thread, text), { h: 24, px: 8, kind: "solid", tip: "Cambia el archivo local; luego haz commit tú" })))
      .child(this.button(`pr-sug-agent-${key}-${i}`, "Sugerencia al agente",
        (cx) => this.toAgent(cx, `sugerencia en ${short(thread.path)}`, prompts.suggestionPrompt(this.pr, thread, text)), { h: 24, px: 8, always: true }))));
  },

  applySuggestion(cx, thread, text) {
    const pr = this.pr, root = this.where.root, on = this.where.on ?? null;
    if (this.busy) return;
    this.busy = "Aplicando sugerencia…";
    cx.spawn(async (cx) => {
      try {
        await local.applySuggestion({ root, on, pr, thread, text });
        this.say(`Sugerencia aplicada en ${short(thread.path)}: revísala y haz commit`, "success");
      } catch (e) { this.say(String(e?.message ?? e), "error"); }
      this.busy = null;
      cx.notify();
    });
  },

  // ---- CI logs and the fix-until-green loop ----------------------------------------------------

  logKey(c) { return `${this.pr?.url}|${c.url || c.name}`; },

  toggleLog(cx, c) {
    const key = this.logKey(c), have = this.logs.get(key);
    if (have) { this.logs.delete(key); return; }
    this.logs.set(key, { loading: true });
    const ref = this.pr.ref;
    cx.spawn(async (cx) => {
      try { this.logs.set(key, { text: await gh.jobLog(ref, c, this.opts()) }); }
      catch (e) { this.logs.set(key, { error: String(e?.message ?? e) }); }
      cx.notify();
    });
  },

  logBlock(c, key) {
    const t = this.t, l = this.logs.get(this.logKey(c));
    if (!l) return null;
    if (l.loading) return h_flex().gap(8).px(8).text_size(12).text_color(t.muted).child(this.spinner()).child("Leyendo el log…");
    if (l.error) return div().px(8).text_size(12).text_color(t.ansi1).child(l.error);
    return v_flex().gap(6)
      .child(div().id(`pr-log-${key}`).max_h(320).overflow_y_scroll().p(8).rounded(6).bg(t.background).border_1().border_color(t.border)
        .font_family(this.mono).text_size(11).text_color(t.muted).child(TextView.markdown(`pr-logmd-${key}`, "```\n" + l.text.replace(/```/g, "ˋˋˋ") + "\n```").selectable(true).text_size(11)))
      .child(h_flex().gap(6)
        .child(this.button(`pr-log-agent-${key}`, "Al agente con el log", (cx) => this.toAgent(cx, `check ${c.name}`, prompts.checkPrompt(this.pr, c, l.text)), { h: 22, px: 7, always: true }))
        .child(this.button(`pr-log-copy-${key}`, "Copiar", (cx) => { cx.write_to_clipboard(l.text); this.say("Log copiado"); }, { h: 22, px: 7, always: true })));
  },

  saveLoops() { localStorage.setItem("loops", JSON.stringify(this.loops)); },

  // Logs of the failing checks (at most three) for a prompt.
  async failingWithLogs(pr) {
    const failing = pr.checks.filter((c) => c.status === "failure").slice(0, 3);
    const out = [];
    for (const check of failing) {
      let log = "";
      try { log = await gh.jobLog(pr.ref, check, this.opts(), 80); } catch { /* the prompt links it instead */ }
      out.push({ check, log });
    }
    return out;
  },

  startLoop(cx) {
    const pr = this.pr;
    if (!pr || this.busy) return;
    this.busy = "Leyendo los logs para el agente…";
    cx.spawn(async (cx) => {
      try {
        const text = prompts.loopPrompt(pr, await this.failingWithLogs(pr), 1, LOOP_MAX);
        this.busy = null;
        this.toAgent(cx, "bucle CI (1/3)", text, (agent) => {
          this.loops[pr.url] = { agent: agent.address, attempts: 1, max: LOOP_MAX, sha: pr.headSha, phase: "fixing", number: pr.ref.number, at: Date.now() };
          this.saveLoops();
        });
      } catch (e) { this.busy = null; this.say(String(e?.message ?? e), "error"); }
      cx.notify();
    });
  },

  stopLoop(url) { delete this.loops[url]; this.saveLoops(); },

  // Called with every fresh read of a PR that has a loop running.
  loopStep(cx, pr) {
    const loop = this.loops[pr.url];
    if (!loop || loop.stepping) return;
    if (pr.state !== "OPEN") { this.stopLoop(pr.url); return; }
    if (pr.headSha === loop.sha) return;
    const counts = gh.checkCounts(pr);
    if (counts.pending) { if (loop.phase !== "ci") { loop.phase = "ci"; this.saveLoops(); } return; }
    if (!counts.failure) {
      this.stopLoop(pr.url);
      notify({ title: `CI en verde en #${pr.ref.number}`, body: `El bucle terminó tras ${loop.attempts} intento(s)`, level: "success" });
      return;
    }
    if (loop.attempts >= loop.max) {
      this.stopLoop(pr.url);
      notify({ title: `CI sigue fallando en #${pr.ref.number}`, body: `El bucle se detuvo tras ${loop.max} intentos`, level: "error" });
      return;
    }
    loop.stepping = true;
    cx.spawn(async (cx) => {
      try {
        const attempt = loop.attempts + 1;
        const r = await hc(["send", loop.agent, prompts.loopPrompt(pr, await this.failingWithLogs(pr), attempt, loop.max)]);
        if (r.code !== 0) throw new Error(r.stderr.trim() || "hc send falló");
        Object.assign(loop, { attempts: attempt, sha: pr.headSha, phase: "fixing", at: Date.now() });
        notify({ title: `Bucle CI #${pr.ref.number}: intento ${attempt}/${loop.max}`, body: "El agente vuelve a por los checks fallidos", level: "info",
          action: { name: "agent.focus", args: { terminal: loop.agent } } });
      } catch (e) {
        this.stopLoop(pr.url);
        notify({ title: `Bucle CI #${pr.ref.number} detenido`, body: String(e?.message ?? e), level: "error" });
      } finally {
        delete loop.stepping;
        this.saveLoops();
        cx.notify();
      }
    });
  },

  loopRow() {
    const t = this.t, pr = this.pr, loop = this.loops[pr.url];
    const failing = pr.checks.some((c) => c.status === "failure");
    if (!loop) {
      return failing && pr.state === "OPEN"
        ? h_flex().child(this.button("pr-loop-start", `Arreglar hasta que pase (máx. ${LOOP_MAX})`, (cx) => this.startLoop(cx),
          { tip: "El agente corrige; cuando hagas push, el panel mira CI y, si falla, le reenvía el error" }))
        : null;
    }
    const phase = loop.phase === "ci" ? "CI en curso con el nuevo commit…" : `El agente está arreglándolo · haz push cuando termine (${pr.headSha.slice(0, 7)})`;
    return h_flex().gap(8).items_center().p(8).rounded(8).bg(tint(t.accent, 0.1))
      .child(div().flex_none().text_color(t.accent).frames(["◐", "◓", "◑", "◒"], 300).child("◐"))
      .child(v_flex().flex_1().min_w(0)
        .child(div().text_size(12.5).child(`Bucle CI · intento ${loop.attempts}/${loop.max}`))
        .child(div().text_size(11.5).text_color(t.dim).child(phase)))
      .child(this.button("pr-loop-stop", "Parar", () => this.stopLoop(pr.url), { h: 24, px: 8, always: true }));
  },

  // ---- inbox, notifications, Dock badge ----------------------------------------------------------

  pollInbox(cx) {
    if (this.inboxBusy) return;
    this.inboxBusy = true;
    cx.spawn(async (cx) => {
      try {
        const data = await gh.inbox({ on: null });
        this.notifyChanges(data);
        this.inboxData = data; this.inboxError = null; this.inboxAt = Date.now();
        this.updateBadge();
        for (const p of [...data.mine, ...data.review]) {
          if (!this.inboxSpaces.has(p.url)) this.inboxSpaces.set(p.url, await local.findSpace(p.repo, p.head));
        }
        // Loops of PRs not on screen still move on.
        for (const p of data.mine) {
          const loop = this.loops[p.url];
          if (loop && p.headSha !== loop.sha && p.checks !== "pending" && p.url !== this.pr?.url) {
            this.loopStep(cx, await gh.fetchPullRequest(gh.refFromUrl(p.url), { on: null }));
          }
        }
      } catch (e) { this.inboxError = String(e?.message ?? e); }
      this.inboxBusy = false;
      cx.notify();
    });
  },

  notifyChanges(data) {
    const before = this.snapshot, next = new Map();
    for (const p of data.mine) next.set(p.url, { ...p, list: "mine" });
    for (const p of data.review) if (!next.has(p.url)) next.set(p.url, { ...p, list: "review" });
    this.snapshot = next;
    if (!before || !this.notifyOn) return;
    for (const [url, p] of next) {
      const q = before.get(url), n = `#${p.number}`;
      const say = (title, level = "info") => notify({ title, body: p.title, level, action: this.notifyAction(p) });
      if (!q) { if (p.list === "review") say(`Te piden revisar ${n}`); continue; }
      if (p.checks === "failure" && q.checks !== "failure") say(`Checks fallando en ${n}`, "error");
      else if (p.checks === "success" && q.checks === "pending") say(`Checks en verde en ${n}`, "success");
      if (p.reviewDecision !== q.reviewDecision && p.reviewDecision === "APPROVED") say(`${n} aprobada`, "success");
      if (p.reviewDecision !== q.reviewDecision && p.reviewDecision === "CHANGES_REQUESTED") say(`Piden cambios en ${n}`, "warning");
      if (p.mergeState === "DIRTY" && q.mergeState !== "DIRTY") say(`${n} tiene conflictos`, "warning");
      if (p.aiSummary && p.aiSummary.updatedAt !== q.aiSummary?.updatedAt) {
        const verdict = p.aiSummary.verdict;
        say(`Revisión de Claude terminada en ${n}${verdict ? `: ${verdict}` : ""}`, /approved/i.test(verdict) ? "success" : "warning");
      }
      const lc = p.lastComment;
      if (lc && lc.createdAt !== q.lastComment?.createdAt && lc.author !== data.viewer && !lc.body.includes("ai-pr-review:")) say(`Comentario nuevo de @${lc.author} en ${n}`);
      else if (p.unresolved > q.unresolved) say(`Comentario de revisión nuevo en ${n}`);
    }
  },

  // A click on a notification: the space with that branch, else the PR column.
  notifyAction(p) {
    const s = spaces().find((x) => x.branch === p.head);
    return s ? { name: "space.select", args: { id: s.id } } : { name: "layout.show", args: { id: this.block } };
  },

  attention(p) { return p.checks === "failure" || p.mergeState === "DIRTY" || p.reviewDecision === "CHANGES_REQUESTED" || p.unresolved > 0; },

  updateBadge() {
    if (!this.badgeOn) { if (this.badgeSet) { setBadge(null); this.badgeSet = false; } return; }
    const n = (this.inboxData?.mine ?? []).filter((p) => this.attention(p)).length;
    setBadge(n ? String(n) : null);
    this.badgeSet = true;
  },

  pin(url) { this.pinned = { url }; this.mode = "pr"; },

  inboxView() {
    const t = this.t, d = this.inboxData;
    const toggle = (id, label, on, flip) => h_flex().id(id).gap(6).items_center().text_size(12).cursor_pointer().text_color(t.muted)
      .hover((x) => x.text_color(t.foreground)).on_click((_e, cx) => { flip(); cx.notify(); })
      .child(div().text_color(on ? t.accent : t.dim).child(on ? "☑" : "☐")).child(label);
    const out = [h_flex().gap(14).flex_wrap()
      .child(toggle("pr-notify", "Avisos", this.notifyOn, () => { this.notifyOn = !this.notifyOn; localStorage.setItem("notify", this.notifyOn ? "1" : "0"); }))
      .child(toggle("pr-badge", "Contador en el Dock", this.badgeOn, () => { this.badgeOn = !this.badgeOn; localStorage.setItem("badge", this.badgeOn ? "1" : "0"); this.updateBadge(); }))
      .child(div().flex_1())
      .child(div().text_size(11.5).text_color(t.dim).child(this.inboxAt ? `actualizada ${ago(new Date(this.inboxAt).toISOString())}` : ""))];
    out.push(...this.cleanupBlock());
    if (this.inboxError) out.push(div().text_size(12).text_color(t.ansi1).child(this.inboxError));
    if (!d) { out.push(h_flex().gap(8).py(12).text_color(t.muted).child(this.spinner()).child("Cargando tus PR…")); return out; }
    const section = (title, list, empty) => {
      out.push(div().pt(4).text_size(11).font_semibold().text_color(t.muted).child(`${title} · ${list.length}`));
      if (!list.length) out.push(div().text_size(12).text_color(t.dim).child(empty));
      out.push(...list.map((p) => this.inboxRow(p)));
    };
    section("MIS PR ABIERTAS", d.mine, "No tienes PR abiertas.");
    section("TE PIDEN REVISIÓN", d.review, "Nadie te ha pedido revisión.");
    return out;
  },

  inboxRow(p) {
    const t = this.t, where = this.inboxSpaces.get(p.url);
    const checkGlyph = { failure: ["✗", "failure"], pending: ["●", "pending"], success: ["✓", "success"] }[p.checks] ?? ["○", "neutral"];
    const flags = [
      p.draft && ["Borrador", "neutral"],
      p.reviewDecision === "APPROVED" && ["Aprobada", "success"],
      p.reviewDecision === "CHANGES_REQUESTED" && ["Cambios", "failure"],
      p.mergeState === "DIRTY" && ["Conflictos", "failure"],
      p.unresolved > 0 && [`${p.unresolved} sin resolver`, "pending"],
    ].filter(Boolean);
    return v_flex().id(`pr-inbox-${p.url}`).gap(4).p(10).rounded(10).border_1().border_color(this.attention(p) ? tint(t.ansi3, 0.4) : t.border).bg(t.surface)
      .cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => { this.pin(p.url); this.refresh(cx); cx.notify(); })
      .child(h_flex().gap(8).items_center()
        .child(div().text_color(color(t, checkGlyph[1])).child(checkGlyph[0]))
        .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_semibold().child(p.title))
        .child(div().flex_none().text_size(11.5).text_color(t.dim).child(ago(p.updatedAt))))
      .child(h_flex().gap(6).items_center().flex_wrap().text_size(11.5).text_color(t.muted)
        .child(`${p.repo.split("/")[1]}#${p.number}`)
        .child(div().font_family(this.mono).text_color(t.dim).truncate().child(p.head))
        .children(flags.map(([label, st]) => this.pill(label, st))))
      .child(h_flex().gap(6)
        .when(Boolean(where?.space), (e) => e.child(this.button(`pr-inbox-go-${p.number}`, "Ir al espacio", () => run("space.select", { id: where.space.id }), { h: 22, px: 7, always: true })))
        .when(!where?.space && Boolean(where?.main), (e) => e.child(this.button(`pr-inbox-wt-${p.number}`, "Crear worktree",
          () => { this.confirm = { kind: "worktree", p, main: where.main }; this.mode = "inbox"; }, { h: 22, px: 7, tip: local.worktreePath(p.repo, p.head) })))
        .child(this.button(`pr-inbox-web-${p.number}`, "↗", (cx) => this.openUrl(p.url, cx), { h: 22, px: 7, always: true })))
      .when(this.confirm?.kind === "worktree" && this.confirm.p.url === p.url, (e) => e.child(v_flex().gap(6).p(8).rounded(8).bg(t.raised)
        .child(div().text_size(12).child(`¿Crear un worktree de ${p.head} en ${local.worktreePath(p.repo, p.head)} y abrirlo como espacio?`))
        .child(h_flex().gap(6).justify_end()
          .child(this.button("pr-wt-no", "Cancelar", () => { this.confirm = null; }, { h: 24, px: 8 }))
          .child(this.button("pr-wt-yes", "Crear", (cx) => this.makeWorktree(cx, p, where.main), { h: 24, px: 8, kind: "solid" })))));
  },

  // ---- cleaning merged worktrees ---------------------------------------------------------------

  scanCleanup(cx) {
    if (this.cleanup?.phase === "scanning" || this.cleanup?.phase === "running") return;
    this.mode = "inbox";
    this.cleanup = { phase: "scanning", note: "Buscando worktrees…" };
    cx.spawn(async (cx) => {
      try {
        const { remove, skip } = await cleanup.scan((note) => { this.cleanup.note = note; cx.notify(); });
        this.cleanup = { phase: "review", remove, skip, deleteBranches: true, confirm: false };
      } catch (e) { this.cleanup = { phase: "done", ok: [], failed: [], skip: [], error: String(e?.message ?? e) }; }
      cx.notify();
    });
  },

  runCleanup(cx) {
    const c = this.cleanup;
    if (c?.phase !== "review" || !c.remove.length) return;
    const items = c.remove, deleteBranches = c.deleteBranches;
    this.cleanup = { phase: "running", total: items.length, done: 0, current: "", ok: [], failed: [], skip: c.skip };
    cx.spawn(async (cx) => {
      const run = this.cleanup;
      for (const it of items) {
        run.current = it.branch; cx.notify();
        try { await cleanup.clean(it, { deleteBranches }, cx); run.ok.push(it); }
        catch (e) { run.failed.push({ it, error: String(e?.message ?? e) }); }
        run.done++;
      }
      run.phase = "done";
      this.inboxSpaces.clear();
      notify({ title: "Worktrees limpiados", body: `${run.ok.length} borrados${run.failed.length ? ` · ${run.failed.length} con error` : ""}`, level: run.failed.length ? "warning" : "success" });
      cx.notify();
    });
  },

  cleanupBlock() {
    const t = this.t, c = this.cleanup;
    if (!c) {
      return [h_flex().child(this.button("pr-clean", "Limpiar worktrees mergeados…", (cx) => this.scanCleanup(cx),
        { h: 24, px: 8, always: true, tip: "Busca worktrees de Herdr cuya PR ya está mergeada (no borra nada todavía)" }))];
    }
    const name = (it) => `${it.repo.split("/")[1]} · ${it.branch}`;
    const where = (it) => (it.kind === "space" ? "solo el espacio (la carpeta ya no existe)" : it.path.replace(local.worktreesDir() + "/", ""));
    const row = (it, extra, st) => v_flex().gap(2).py(4)
      .child(h_flex().gap(6).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(12.5).font_family(this.mono).child(name(it)))
        .child(div().flex_none().text_size(11.5).text_color(t.dim).child(`#${it.pr.number}`)))
      .child(div().text_size(11.5).text_color(st ? color(t, st) : t.dim).child(extra));
    const frame = (title, rows, right) => v_flex().gap(6).p(10).rounded(10).border_1().border_color(t.border).bg(t.surface)
      .child(h_flex().gap(8).items_center()
        .child(div().flex_1().text_size(11).font_semibold().text_color(t.muted).child(title))
        .child(right ?? div()))
      .children(rows);
    const close = this.button("pr-clean-close", "✕", () => { this.cleanup = null; }, { h: 22, px: 7, always: true });

    if (c.phase === "scanning") return [frame("LIMPIAR WORKTREES", [h_flex().gap(8).text_size(12).text_color(t.muted).child(this.spinner()).child(c.note)])];
    if (c.phase === "running") {
      return [frame("LIMPIANDO WORKTREES", [h_flex().gap(8).text_size(12).text_color(t.muted).child(this.spinner())
        .child(`${c.done}/${c.total} · ${c.current}`)])];
    }
    const skipped = c.skip.length ? [div().pt(4).text_size(11).font_semibold().text_color(t.muted).child(`SE QUEDAN · ${c.skip.length}`),
      ...c.skip.map((it) => row(it, it.reason, "pending"))] : [];
    if (c.phase === "done") {
      const rows = [];
      if (c.error) rows.push(div().text_size(12).text_color(t.ansi1).child(c.error));
      if (c.ok.length) rows.push(div().text_size(12.5).text_color(t.ansi2).child(`${c.ok.length} borrado(s): ${c.ok.map((i) => i.branch).join(", ")}`));
      rows.push(...c.failed.map(({ it, error }) => row(it, error, "failure")));
      if (!c.error && !c.ok.length && !c.failed.length) rows.push(div().text_size(12).text_color(t.dim).child("Nada que limpiar."));
      return [frame("LIMPIAR WORKTREES", [...rows, ...skipped], close)];
    }
    // review
    if (!c.remove.length) {
      return [frame("LIMPIAR WORKTREES", [div().text_size(12).text_color(t.dim).child("No hay worktrees de ramas mergeadas que se puedan borrar sin perder nada."), ...skipped], close)];
    }
    const spacesN = c.remove.reduce((n, it) => n + (it.spaces?.length ?? 0), 0);
    const branchesN = c.remove.filter((it) => it.deleteBranch).length;
    const worktreesN = c.remove.filter((it) => it.kind === "worktree").length;
    const rows = c.remove.map((it) => row(it, `${where(it)}${it.spaces?.length ? " · cierra su espacio" : ""}${it.branchTip && !it.deleteBranch ? " · la rama local se queda (tiene commits fuera de la PR)" : ""}`));
    rows.push(h_flex().id("pr-clean-branches").gap(6).items_center().pt(4).text_size(12).cursor_pointer().text_color(t.muted)
      .on_click((_e, cx) => { c.deleteBranches = !c.deleteBranches; cx.notify(); })
      .child(div().text_color(c.deleteBranches ? t.accent : t.dim).child(c.deleteBranches ? "☑" : "☐"))
      .child(`Borrar también la rama local (${branchesN})`));
    rows.push(c.confirm
      ? v_flex().gap(6).p(8).rounded(8).bg(t.raised)
        .child(div().text_size(12.5).child(`¿${[
          worktreesN && `borrar ${worktreesN} worktree(s)`,
          spacesN && `cerrar ${spacesN} espacio(s) con sus terminales`,
          c.deleteBranches && branchesN && `borrar ${branchesN} rama(s) local(es)`,
        ].filter(Boolean).join(", ").replace(/^./, (x) => x.toUpperCase())}? `
          + "Los archivos ignorados por git (node_modules, .env copiados…) se borran con la carpeta."))
        .child(h_flex().gap(6).justify_end()
          .child(this.button("pr-clean-no", "Cancelar", () => { c.confirm = false; }, { h: 24, px: 8 }))
          .child(this.button("pr-clean-yes", "Borrar", (cx) => this.runCleanup(cx), { h: 24, px: 8, color: t.ansi1 })))
      : h_flex().gap(6).justify_end()
        .child(this.button("pr-clean-cancel", "Cancelar", () => { this.cleanup = null; }, { h: 24, px: 8 }))
        .child(this.button("pr-clean-go", `Borrar ${c.remove.length}…`, () => { c.confirm = true; }, { h: 24, px: 8, kind: "solid" })));
    return [frame(`WORKTREES DE RAMAS MERGEADAS · ${c.remove.length}`, [...rows, ...skipped], close)];
  },

  makeWorktree(cx, p, main) {
    this.confirm = null;
    if (this.busy) return;
    this.busy = `Creando worktree de ${p.head}…`;
    cx.spawn(async (cx) => {
      try {
        const path = await local.createWorktree({ main, repo: p.repo, branch: p.head });
        this.inboxSpaces.delete(p.url);
        this.say(`Worktree creado en ${path}`, "success");
      } catch (e) { this.say(String(e?.message ?? e), "error"); }
      this.busy = null;
      cx.notify();
    });
  },

  // ---- per-PR extras: stack, KanbanFlow, repo labels -------------------------------------------

  loadExtras(cx, pr) {
    const have = this.extras.get(pr.url);
    if (have && Date.now() - have.at < EXTRA_MS) return;
    const extra = { at: Date.now(), stack: have?.stack ?? null, kanban: have?.kanban ?? null };
    this.extras.set(pr.url, extra);
    const opts = this.opts();
    cx.spawn(async (cx) => {
      try { extra.stack = await gh.stack(pr, opts); } catch { extra.stack = { parents: [], children: [] }; }
      const id = kanban.taskId(pr.body);
      if (id) {
        try { extra.kanban = { id, ...(await kanban.load(id)) }; }
        catch (e) { extra.kanban = { id, configured: true, error: String(e?.message ?? e) }; }
      } else extra.kanban = null;
      cx.notify();
    });
  },

  extra() { return this.pr ? this.extras.get(this.pr.url) ?? {} : {}; },

  stackCard() {
    const t = this.t, pr = this.pr, st = this.extra().stack;
    if (!st || (!st.parents.length && !st.children.length)) return null;
    const row = (p, me) => h_flex().id(`pr-stack-${p.number}`).gap(8).items_center().h(28).px(8).mx(-8).rounded(6)
      .when(!me, (e) => e.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => { this.pin(p.url); this.refresh(cx); cx.notify(); }))
      .when(me, (e) => e.bg(t.selected))
      .child(div().w(14).text_color(t.dim).child(me ? "▸" : "│"))
      .child(div().flex_none().text_size(12).text_color(t.muted).child(`#${p.number}`))
      .child(div().flex_1().min_w(0).truncate().text_size(12.5).child(p.title))
      .when(p.mergeState === "BEHIND", (e) => e.child(this.pill("Desactualizada", "pending")));
    const me = { number: pr.ref.number, title: pr.title, url: pr.url, mergeState: pr.mergeState, head: pr.head };
    const chain = [...st.parents, me, ...st.children];
    const behind = chain.filter((p) => p.mergeState === "BEHIND");
    const rows = chain.map((p) => row(p, p.number === me.number));
    rows.push(div().text_size(11.5).text_color(t.dim).child(`Base de la pila: ${st.parents[0]?.base ?? pr.base}`));
    if (behind.length) {
      rows.push(this.confirm === "stack"
        ? v_flex().gap(6).p(8).rounded(8).bg(t.raised)
          .child(div().text_size(12).child(`¿Actualizar ${behind.map((p) => `#${p.number}`).join(", ")} en orden, de abajo arriba (merge de su base)?`))
          .child(h_flex().gap(6).justify_end()
            .child(this.button("pr-stack-no", "Cancelar", () => { this.confirm = null; }, { h: 24, px: 8 }))
            .child(this.button("pr-stack-yes", "Actualizar", (cx) => this.updateStack(cx, behind), { h: 24, px: 8, kind: "solid" })))
        : h_flex().child(this.button("pr-stack-update", `Actualizar la pila (${behind.length})`, () => { this.confirm = "stack"; }, { h: 24, px: 8 })));
    }
    return this.card(`Pila · ${chain.length} PR`, rows);
  },

  updateStack(cx, list) {
    const ref = this.pr.ref;
    this.confirm = null;
    this.act(cx, "Actualizando la pila…", `Pila actualizada (${list.length})`, async () => {
      for (const p of list) await gh.updateBranch({ ...ref, number: p.number }, false, this.opts());
      this.extras.delete(this.pr?.url);
    });
  },

  kanbanCard() {
    const t = this.t, k = this.extra().kanban;
    if (!k) return null;
    const link = `https://kanbanflow.com/t/${k.id}`;
    const open = this.button("pr-kf-open", "↗", (cx) => this.openUrl(link, cx), { h: 22, px: 7, always: true, tip: "Abrir en KanbanFlow" });
    if (!k.configured) {
      return this.card("Tarea de KanbanFlow", [
        div().text_size(12).text_color(t.muted).child(`Para ver su columna y moverla, guarda tu token de API de KanbanFlow (solo el token) en ${kanban.tokenPath()}`),
      ], open);
    }
    if (k.error || !k.task) return this.card("Tarea de KanbanFlow", [div().text_size(12).text_color(t.ansi1).child(k.error ?? "No se pudo leer la tarea")], open);
    const move = this.confirm?.kind === "kanban" ? this.confirm.column : null;
    return this.card("Tarea de KanbanFlow", [
      h_flex().gap(8).items_center()
        .child(div().flex_1().min_w(0).text_size(12.5).child(k.task.name))
        .child(this.pill(k.task.column || "—", "neutral", { color: t.accent })),
      h_flex().gap(4).flex_wrap().children(k.columns.map((c) => div().id(`pr-kf-col-${c.id}`).h(22).px(7).flex().items_center().rounded(6).text_size(11.5)
        .when(c.id === k.task.columnId, (e) => e.bg(t.selected).text_color(t.foreground))
        .when(c.id !== k.task.columnId, (e) => e.text_color(t.muted).cursor_pointer().hover((s) => s.bg(t.hover).text_color(t.foreground))
          .on_click((_e, cx) => { this.confirm = { kind: "kanban", column: c }; cx.notify(); }))
        .child(c.name))),
      ...(move ? [h_flex().gap(6).items_center().p(8).rounded(8).bg(t.raised)
        .child(div().flex_1().text_size(12).child(`¿Mover la tarea a «${move.name}»?`))
        .child(this.button("pr-kf-no", "Cancelar", () => { this.confirm = null; }, { h: 24, px: 8 }))
        .child(this.button("pr-kf-yes", "Mover", (cx) => this.moveTask(cx, k, move), { h: 24, px: 8, kind: "solid" }))] : []),
    ], open);
  },

  moveTask(cx, k, column) {
    this.confirm = null;
    this.act(cx, `Moviendo a ${column.name}…`, `Tarea movida a ${column.name}`, async () => {
      await kanban.move(k.id, column.id);
      k.task.columnId = column.id; k.task.column = column.name;
    });
  },

  // ---- labels, assignees, title ----------------------------------------------------------------

  metaCard() {
    const t = this.t, pr = this.pr;
    const chip = (id, label, c, onRemove) => h_flex().id(id).gap(4).items_center().h(22).pl(8).pr(onRemove ? 4 : 8).rounded(11)
      .bg(tint(c, 0.16)).text_color(c).text_size(11.5).font_semibold().child(label)
      .when(Boolean(onRemove) && pr.state === "OPEN", (e) => e.child(div().id(`${id}-x`).px(3).rounded(6).cursor_pointer().text_color(t.dim)
        .hover((s) => s.text_color(t.foreground)).on_click((_e, cx) => { cx.stop_propagation(); onRemove(cx); cx.notify(); }).child("✕")));
    const labelColor = (l) => (/^[0-9a-f]{6}$/i.test(l.color) ? `#${l.color}` : t.muted);
    const labels = h_flex().gap(6).flex_wrap().children(pr.labels.map((l, i) => chip(`pr-label-${i}`, l.name, labelColor(l),
      (cx) => this.act(cx, "Quitando etiqueta…", `Etiqueta «${l.name}» quitada`, () => gh.editLabels(pr.ref, [], [l.name], this.opts())))));
    const rows = [div().text_size(11.5).text_color(t.dim).child("Etiquetas"), pr.labels.length ? labels : div().text_size(12).text_color(t.dim).child("Ninguna")];
    if (pr.state === "OPEN") {
      if (this.labelPicking) {
        const have = new Set(pr.labels.map((l) => l.name));
        const avail = (this.repoLabels.get(pr.ref.repo) ?? []).filter((l) => !have.has(l.name));
        rows.push(v_flex().gap(6).p(8).rounded(8).bg(t.raised)
          .child(this.repoLabels.has(pr.ref.repo)
            ? h_flex().gap(6).flex_wrap().children(avail.map((l, i) => div().id(`pr-addlabel-${i}`).cursor_pointer()
              .on_click((_e, cx) => { this.labelPicking = false; this.act(cx, "Añadiendo etiqueta…", `Etiqueta «${l.name}» añadida`, () => gh.editLabels(pr.ref, [l.name], [], this.opts())); cx.notify(); })
              .child(chip(`pr-addlabel-chip-${i}`, l.name, labelColor(l)))))
            : h_flex().gap(8).text_size(12).text_color(t.muted).child(this.spinner()).child("Cargando etiquetas…"))
          .child(h_flex().justify_end().child(this.button("pr-label-done", "Cerrar", () => { this.labelPicking = false; }, { h: 22, px: 7, always: true }))));
      } else rows.push(h_flex().child(this.button("pr-label-add", "+ Etiqueta", (cx) => this.pickLabels(cx), { h: 22, px: 7 })));
    }
    rows.push(div().pt(4).text_size(11.5).text_color(t.dim).child("Asignados"));
    rows.push(pr.assignees.length
      ? h_flex().gap(6).flex_wrap().children(pr.assignees.map((a, i) => chip(`pr-asg-${i}`, `@${a}`, t.muted,
        (cx) => this.act(cx, "Quitando asignado…", `@${a} ya no está asignado`, () => gh.editAssignees(pr.ref, [], [a], this.opts())))))
      : div().text_size(12).text_color(t.dim).child("Nadie"));
    if (pr.state === "OPEN") {
      rows.push(this.assigning
        ? h_flex().gap(6).items_center()
          .child(div().flex_1().min_w(0).h(26).px(8).flex().items_center().rounded(6).border_1().border_color(t.accent).bg(t.background)
            .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
            .child(Input.new(this.assigneeBox).w_full().text_size(12.5).text_color(t.foreground)))
          .child(this.button("pr-asg-add", "Asignar", (cx) => this.addAssignee(cx), { kind: "solid", h: 26 }))
          .child(this.button("pr-asg-cancel", "✕", () => { this.assigning = false; this.assigneeBox.blur(); }, { h: 26, px: 8, always: true }))
        : h_flex().gap(6)
          .when(!pr.assignees.includes(pr.viewer), (e) => e.child(this.button("pr-asg-me", "Asignarme",
            (cx) => this.act(cx, "Asignando…", "Te has asignado la PR", () => gh.editAssignees(pr.ref, ["@me"], [], this.opts())), { h: 22, px: 7 })))
          .child(this.button("pr-asg-other", "+ Asignar", () => { this.assigning = true; this.assigneeBox.focus(); }, { h: 22, px: 7 })));
    }
    return this.card("Etiquetas y asignados", rows);
  },

  pickLabels(cx) {
    const ref = this.pr.ref;
    this.labelPicking = true;
    if (this.repoLabels.has(ref.repo)) return;
    cx.spawn(async (cx) => {
      try { this.repoLabels.set(ref.repo, await gh.repoLabels(ref, this.opts())); }
      catch (e) { this.labelPicking = false; this.say(String(e?.message ?? e), "error"); }
      cx.notify();
    });
  },

  addAssignee(cx) {
    const who = this.assigneeBox.value().trim().replace(/^@/, ""), ref = this.pr?.ref;
    if (!who || !ref) return;
    this.act(cx, `Asignando a @${who}…`, `@${who} asignado`, async () => {
      await gh.editAssignees(ref, [who], [], this.opts());
      this.assigneeBox.set_value(""); this.assigning = false;
    });
  },

  startTitleEdit() { this.titleBox.set_value(this.pr.title); this.titleEditing = true; this.titleBox.focus(); },

  saveTitle(cx) {
    const title = this.titleBox.value().trim(), ref = this.pr?.ref;
    if (!title || !ref) return;
    this.act(cx, "Cambiando el título…", "Título actualizado", async () => {
      await gh.editTitle(ref, title, this.opts());
      this.titleEditing = false;
    });
  },

  // ---- Claude's review -------------------------------------------------------------------------

  aiCard() {
    const t = this.t, pr = this.pr, st = ai.state(pr, gh.lastReviewRequest(pr));
    if (!st.summary && !st.findings.length && !st.running) return null;
    const verdict = st.summary
      ? this.pill(st.summary.verdict || "Revisada", st.summary.approved ? "success" : st.blocking.length ? "failure" : "pending")
      : null;
    const rows = [];
    if (st.running) rows.push(h_flex().gap(8).items_center().text_size(12.5).text_color(t.accent).child(this.spinner()).child("Claude está revisando la PR…"));
    if (st.summary?.goal) rows.push(div().text_size(12.5).text_color(t.muted).child(st.summary.goal));
    if (st.blocking.length) rows.push(div().text_size(12).text_color(t.ansi1).child(`${st.blocking.length} [Bug] sin resolver: bloquean el merge`));
    for (const f of st.findings) {
      const sev = ai.SEVERITY[f.severity] ?? ai.SEVERITY.Minor, done = f.fixed || f.resolved;
      rows.push(v_flex().gap(4).p(8).rounded(8).bg(done ? t.surface : t.background).border_1().border_color(done ? t.border : tint(color(t, sev.status), 0.35))
        .child(h_flex().gap(6).items_center()
          .child(this.pill(sev.label, done ? "neutral" : sev.status))
          .child(div().flex_1().min_w(0).text_size(12.5).text_color(done ? t.dim : t.foreground).child(f.title))
          .when(f.fixed, (e) => e.child(this.pill("Arreglado", "success")))
          .when(!f.fixed && f.resolved, (e) => e.child(this.pill("Resuelto", "neutral"))))
        .child(div().text_size(11.5).text_color(t.dim).font_family(this.mono).truncate().child(short(f.thread.path)))
        .when(!done, (e) => e.child(h_flex().gap(6).flex_wrap()
          .child(this.button(`pr-ai-agent-${f.id}`, "Al agente", (cx) => this.toAgent(cx, `[${f.severity}] ${f.title}`, prompts.threadPrompt(pr, f.thread)), { h: 22, px: 7, always: true }))
          .child(this.button(`pr-ai-ignore-${f.id}`, "Ignorar", (cx) => this.resolve(f.thread, cx), { h: 22, px: 7, tip: "Resuelve el hilo sin cambios" }))
          .child(this.button(`pr-ai-reply-${f.id}`, "Justificar", () => { this.setView("comments"); this.open.add(f.thread.id); this.replyTo = f.thread.id; this.replyBox.set_value(""); this.replyBox.focus(); }, { h: 22, px: 7 }))
          .when(this.localOk() && Boolean(f.thread.line), (e) => e.child(this.button(`pr-ai-code-${f.id}`, "Ir al código", () => this.editFile(f.thread.path, f.thread.line), { h: 22, px: 7, always: true }))))));
    }
    const open = st.open.length;
    if (open > 1) rows.push(h_flex().child(this.button("pr-ai-all", `Todos los pendientes al agente (${open})`, (cx) => this.toAgent(cx, `${open} hallazgos de Claude`, prompts.threadsPrompt(pr, st.open.map((f) => f.thread))), { always: true })));
    if (st.summary) rows.push(div().text_size(11.5).text_color(t.dim).child(`Revisó ${st.summary.commit ? `el commit ${st.summary.commit} ` : ""}${ago(st.summary.comment.updatedAt || st.summary.comment.createdAt)}`
      + (st.summary.commit && !pr.headSha.startsWith(st.summary.commit) ? " · hay commits nuevos desde entonces" : "")));
    return this.card("Revisión de Claude", rows, verdict);
  },

  aiBlocking() { return this.pr ? ai.state(this.pr, null).blocking.length : 0; },

  // ---- creating a PR -------------------------------------------------------------------------------

  draftPath(branch) { return `${appHome()}/data/pr-panel/drafts/${slug(branch)}.md`; },

  // Defaults for the form, once per branch.
  prepareCreate(cx) {
    const c = this.create, root = this.where?.root, on = this.where?.on ?? null, branch = this.noPr?.branch;
    if (!root || !branch || c.key === `${root}|${branch}`) return;
    c.key = `${root}|${branch}`; c.ready = false; c.draft = false; c.waiting = null;
    cx.spawn(async (cx) => {
      const [subject, base, tmpl, upstream, ahead] = await Promise.all([
        local.lastSubject(root, on), gh.defaultBranch(root, on), local.template(root, on), local.hasUpstream(root, on), local.unpushed(root, on),
      ]);
      c.title.set_value(subject); c.base.set_value(base || "main"); c.body.set_value(tmpl); c.template = tmpl;
      c.upstream = upstream; c.ahead = ahead; c.ready = true;
      cx.notify();
    });
  },

  askAgentDraft(cx) {
    const c = this.create, branch = this.noPr.branch, path = this.draftPath(branch);
    this.toAgent(cx, `redactar la PR de ${branch}`, prompts.draftPrompt({ branch, base: c.base.value().trim() || "main", path, template: c.template }), () => {
      cx.spawn(async (cx) => { c.waiting = { path, before: await readTextFile(path).catch(() => null) }; cx.notify(); });
    });
  },

  // The agent's draft, when the file appears or changes.
  checkDraft(cx) {
    const c = this.create, w = c.waiting;
    if (!w || w.reading) return;
    w.reading = true;
    cx.spawn(async (cx) => {
      const text = await readTextFile(w.path).catch(() => null);
      w.reading = false;
      if (text && text !== w.before) {
        const [first, ...rest] = text.split("\n");
        c.title.set_value(first.replace(/^#\s*/, "").trim());
        c.body.set_value(rest.join("\n").trim());
        c.waiting = null;
        this.say("El agente ha redactado la PR: revísala y créala", "success");
        cx.notify();
      }
    });
  },

  createForm() {
    const t = this.t, c = this.create;
    const field = (label, el) => v_flex().gap(4).child(div().text_size(11.5).text_color(t.dim).child(label)).child(el);
    const box = (el) => div().px(8).py(6).rounded(6).border_1().border_color(t.border).bg(t.background).cursor_text()
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).child(el);
    const needsPush = !c.upstream || (c.ahead ?? 0) > 0;
    const out = [
      h_flex().gap(8).items_center()
        .child(div().text_size(20).text_color(t.dim).child("⎇"))
        .child(v_flex().flex_1().min_w(0)
          .child(div().font_semibold().child("Esta rama no tiene pull request"))
          .child(div().text_size(12).font_family(this.mono).text_color(t.muted).truncate().child(this.noPr.branch || "(sin rama)"))),
    ];
    if (!c.ready) { out.push(h_flex().gap(8).text_color(t.muted).child(this.spinner()).child("Preparando el formulario…")); return out; }
    out.push(
      field("Título", box(Input.new(c.title).w_full().text_size(13).text_color(t.foreground))),
      field("Base", box(Input.new(c.base).w_full().text_size(12.5).font_family(this.mono).text_color(t.foreground))),
      field("Descripción", box(Textarea.new(c.body).w_full().text_size(12.5).font_family(this.mono).text_color(t.foreground))),
      h_flex().id("pr-create-draft").gap(6).items_center().text_size(12).cursor_pointer().text_color(t.muted)
        .on_click((_e, cx) => { c.draft = !c.draft; cx.notify(); })
        .child(div().text_color(c.draft ? t.accent : t.dim).child(c.draft ? "☑" : "☐")).child("Crear como borrador"),
    );
    if (c.waiting) out.push(h_flex().gap(8).items_center().text_size(12).text_color(t.accent).child(this.spinner()).child("Esperando el borrador del agente…")
      .child(div().flex_1()).child(this.button("pr-draft-cancel", "Dejar de esperar", () => { c.waiting = null; }, { h: 22, px: 7, always: true })));
    if (needsPush) out.push(div().text_size(12).text_color(t.ansi3).child(c.upstream ? `Hay ${c.ahead} commit(s) sin subir: se hará push antes de crearla.` : "La rama no está en GitHub: se hará push antes de crearla."));
    out.push(this.confirm === "create"
      ? v_flex().gap(6).p(8).rounded(8).bg(t.raised)
        .child(div().text_size(12.5).child(`¿${needsPush ? "Hacer push de la rama y crear" : "Crear"} la PR contra ${c.base.value().trim()}?`))
        .child(h_flex().gap(6).justify_end()
          .child(this.button("pr-create-no", "Cancelar", () => { this.confirm = null; }, { h: 24, px: 8 }))
          .child(this.button("pr-create-yes", needsPush ? "Push y crear" : "Crear", (cx) => this.submitCreate(cx, needsPush), { h: 24, px: 8, kind: "solid" })))
      : h_flex().gap(6).flex_wrap()
        .child(this.button("pr-create-agent", "Que la redacte el agente", (cx) => this.askAgentDraft(cx), { always: true, tip: "El agente escribe título y descripción con la plantilla" }))
        .child(this.button("pr-create-web", "Abrir en GitHub", (cx) => this.createPr(cx)))
        .child(div().flex_1())
        .child(this.button("pr-create", "Crear PR", () => { if (c.title.value().trim()) this.confirm = "create"; else this.say("Falta el título", "error"); }, { kind: "solid" })));
    return out;
  },

  submitCreate(cx, needsPush) {
    const c = this.create, root = this.where.root, on = this.where.on ?? null;
    const form = { title: c.title.value().trim(), body: c.body.value(), base: c.base.value().trim(), draft: c.draft };
    this.confirm = null;
    this.act(cx, needsPush ? "Push y creando la PR…" : "Creando la PR…", "PR creada", async () => {
      if (needsPush) await local.push(root, on);
      await gh.createPr(form, { cwd: root, on });
      c.key = null;
    });
  },
};

