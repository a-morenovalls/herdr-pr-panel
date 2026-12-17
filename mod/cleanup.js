// Cleaning up Herdr worktrees whose branch is already merged on GitHub.
//
// scan() only reads: Herdr's worktrees (git worktree list of every repo a space is in, limited
// to the worktrees directory) and spaces whose worktree folder is already gone, then asks GitHub
// which branches have a merged PR and no open one. A worktree is only offered when nothing can
// be lost: no uncommitted or untracked changes, HEAD contained in the merged PR, not locked, and
// no agent working in its space. clean() closes the space, runs `git worktree remove` (never
// --force) and deletes the local branch (its commits are in the merged PR).

import { agents, exec, panes, run, spaces, terminals } from "herdr";
import * as gh from "./github.js";
import { originOf, worktreesDir } from "./local.js";

const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false"];
const git = (cwd, args, on, timeout = 20000) => exec("git", [...READ, ...args], { cwd, on, timeout });
const last = (r, fallback) => (r.stderr || r.stdout || "").trim().split("\n").pop() || fallback;
const BUSY = new Set(["working", "blocked"]);

const slug = (branch) => branch.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "branch";
const within = (dir, p) => p === dir || p.startsWith(`${dir}/`);
const spacesAt = (path, on) => spaces().filter((s) => (s.machine ?? null) === on && within(path, s.folder));
const busyAgents = (list) => { const ids = new Set(list.map((s) => s.id)); return agents().filter((a) => ids.has(a.space) && BUSY.has(a.status)); };

async function exists(path, on) { return (await exec("test", ["-e", path], { on, timeout: 5000 })).code === 0; }

// HEAD (or a branch tip) is in the merged PR: equal to its head, or an ancestor once we have it.
async function contained(main, on, tip, pr) {
  if (!tip || tip === pr.head) return true;
  if ((await git(main, ["cat-file", "-e", `${pr.head}^{commit}`], on)).code !== 0) {
    const f = await exec("git", ["fetch", "--no-tags", "--quiet", "origin", `refs/pull/${pr.number}/head`], { cwd: main, on, timeout: 120000 });
    if (f.code !== 0) return null;
  }
  return (await git(main, ["merge-base", "--is-ancestor", tip, pr.head], on)).code === 0;
}

function parseWorktrees(text) {
  return text.split(/\n\n+/).map((rec) => {
    const w = {};
    for (const line of rec.split("\n")) {
      const sp = line.indexOf(" "), k = sp < 0 ? line : line.slice(0, sp), v = sp < 0 ? "" : line.slice(sp + 1);
      if (k === "worktree") w.path = v;
      else if (k === "HEAD") w.head = v;
      else if (k === "branch") w.branch = v.replace(/^refs\/heads\//, "");
      else if (k === "locked") w.locked = v || "bloqueado";
      else if (k === "prunable") w.prunable = true;
    }
    return w;
  }).filter((w) => w.path);
}

// → { remove: Item[], skip: Item[] }. Item: { kind: "worktree"|"space", repo, main, on, path,
//   branch, pr, spaces, branchTip, deleteBranch, reason? }
export async function scan(progress = () => {}) {
  const dir = worktreesDir();
  const repos = new Map(); // `${on}|${main}` → { main, on, name, repo, items: [] }
  const orphans = [];
  progress("Buscando worktrees…");
  for (const s of spaces()) {
    const on = s.machine ?? null;
    if (!s.folder) continue;
    if (!(await exists(s.folder, on))) {
      if (within(dir, s.folder) && s.folder !== dir) orphans.push(s);
      continue;
    }
    const r = await git(s.folder, ["rev-parse", "--path-format=absolute", "--git-common-dir"], on);
    if (r.code !== 0) continue;
    const common = r.stdout.trim();
    if (!/\/\.git$/.test(common)) continue;
    const main = common.slice(0, -5), key = `${on ?? ""}|${main}`;
    if (!repos.has(key)) repos.set(key, { main, on, name: main.split("/").pop(), items: [] });
  }

  for (const r of repos.values()) {
    const list = await git(r.main, ["-c", "core.quotePath=false", "worktree", "list", "--porcelain"], r.on);
    if (list.code !== 0) continue;
    for (const w of parseWorktrees(list.stdout)) {
      if (w.path === r.main || !within(dir, w.path) || !w.branch) continue;
      r.items.push({ kind: "worktree", path: w.path, branch: w.branch, head: w.head, locked: w.locked, prunable: w.prunable });
    }
  }
  for (const s of orphans) {
    const on = s.machine ?? null, [repoName, seg] = s.folder.slice(dir.length + 1).split("/");
    const r = [...repos.values()].find((x) => x.on === on && x.name === repoName);
    if (!r) continue;
    // Herdr can't tell the branch of a folder that is gone: guess it from the folder name
    // (local branches with that slug, else "prefix/rest") and let GitHub confirm it.
    let candidates = s.branch ? [s.branch] : [];
    if (!candidates.length && seg) {
      if (!r.locals) {
        const refs = await git(r.main, ["for-each-ref", "--format=%(refname:short)", "refs/heads"], r.on);
        r.locals = refs.code === 0 ? refs.stdout.split("\n").filter(Boolean) : [];
      }
      candidates = r.locals.filter((b) => slug(b) === seg);
      if (!candidates.length) candidates = [...new Set([seg.replace("-", "/"), seg])];
    }
    if (!candidates.length) continue;
    const have = r.items.find((i) => i.kind === "space" && i.path === s.folder);
    if (have) have.orphanSpaces.push(s);
    else r.items.push({ kind: "space", path: s.folder, branch: candidates[0], candidates, orphanSpaces: [s] });
  }

  const remove = [], skip = [];
  for (const r of repos.values()) {
    if (!r.items.length) continue;
    r.repo = await originOf(r.main, r.on);
    if (!r.repo) continue;
    progress(`Consultando GitHub (${r.repo})…`);
    const merged = await gh.mergedBranches(r.repo, [...new Set(r.items.flatMap((i) => i.candidates ?? [i.branch]))], { on: r.on });
    const worktreeBranches = new Set(r.items.filter((i) => i.kind === "worktree").map((i) => i.branch));
    for (const it of r.items) {
      if (it.candidates) {
        it.branch = it.candidates.find((b) => merged.get(b)?.merged && !merged.get(b).open) ?? it.branch;
        if (worktreeBranches.has(it.branch)) continue; // a live worktree of it is handled on its own
      }
      const m = merged.get(it.branch);
      if (!m?.merged || m.open) continue;
      Object.assign(it, { repo: r.repo, main: r.main, on: r.on, pr: m.merged });
      it.spaces = it.kind === "space" ? it.orphanSpaces : spacesAt(it.path, r.on);
      const tip = await git(r.main, ["rev-parse", "--verify", "--quiet", `refs/heads/${it.branch}`], r.on);
      it.branchTip = tip.code === 0 ? tip.stdout.trim() : null;
      progress(`Comprobando ${it.branch}…`);
      const reason = await check(it);
      (reason ? skip : remove).push(reason ? { ...it, reason } : it);
    }
  }
  return { remove, skip };
}

// Why this one can't go without losing something, or "".
async function check(it) {
  if (it.kind === "worktree") {
    if (it.locked) return `bloqueado: ${it.locked}`;
    if (!it.prunable) {
      const st = await git(it.path, ["status", "--porcelain"], it.on);
      if (st.code !== 0) return last(st, "git status falló");
      if (st.stdout.trim()) return "tiene cambios sin commit o archivos sin seguimiento";
    }
    const ok = await contained(it.main, it.on, it.head, it.pr);
    if (ok === null) return `no se pudo traer el commit de la PR #${it.pr.number}`;
    if (!ok) return `tiene commits que no están en la PR #${it.pr.number}`;
  }
  const busy = busyAgents(it.spaces);
  if (busy.length) return `hay un agente trabajando en su espacio (${busy[0].space_name})`;
  // A local branch with commits outside the PR stays; the rest still goes.
  it.deleteBranch = Boolean(it.branchTip) && (await contained(it.main, it.on, it.branchTip, it.pr)) === true;
  return "";
}

async function closeSpaces(list, cx) {
  const ids = new Set(list.map((s) => s.id));
  const live = new Set(panes().filter((p) => p.terminal && list.some((s) => s.tabs.some((t) => t.id === p.tab))).map((p) => p.terminal));
  for (const s of spaces()) if (ids.has(s.id)) run("space.close", { id: s.id, confirmed: true });
  const deadline = Date.now() + 10000;
  while (live.size && terminals().some((t) => t.state === "live" && live.has(t.address))) {
    if (Date.now() > deadline) throw new Error("los terminales de su espacio no terminan");
    await cx.sleep(50);
  }
}

// One item; throws with the reason when it stops halfway.
export async function clean(it, { deleteBranches }, cx) {
  // Things may have changed since the scan.
  if (it.kind === "worktree" && !it.prunable) {
    const st = await git(it.path, ["status", "--porcelain"], it.on);
    if (st.code === 0 && st.stdout.trim()) throw new Error("ahora tiene cambios sin commit");
  }
  const now = it.kind === "space" ? spaces().filter((s) => it.spaces.some((x) => x.id === s.id)) : spacesAt(it.path, it.on);
  if (busyAgents(now).length) throw new Error("ahora hay un agente trabajando en su espacio");
  if (now.length) await closeSpaces(now, cx);
  if (it.kind === "worktree") {
    // A worktree whose folder is already gone only needs git to forget it.
    const args = it.prunable ? ["worktree", "prune"] : ["worktree", "remove", it.path];
    const r = await exec("git", args, { cwd: it.main, on: it.on, timeout: 600000 });
    if (r.code !== 0) throw new Error(last(r, "git worktree remove falló"));
  }
  if (deleteBranches && it.deleteBranch) {
    const b = await exec("git", ["branch", "-D", it.branch], { cwd: it.main, on: it.on, timeout: 20000 });
    if (b.code !== 0) throw new Error(`worktree borrado, pero la rama no: ${last(b, "git branch -D falló")}`);
  }
}
