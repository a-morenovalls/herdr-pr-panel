// What the panel does on this computer's checkout and with the app's own mods: show a file's
// diff (`git-diff`), open a file at a line (`file-editor`), apply a review suggestion, create
// a worktree for a PR, push a branch. Nothing here talks to GitHub.

import { exec, panes, focused, run, setShared, settings, spaces, home, readTextFile } from "herdr";

const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false"];
const git = (root, args, on, timeout = 20000) => exec("git", [...READ, ...args], { cwd: root, on, timeout });

// The pane of `mod` in `tab` takes the request left in shared `<mod>.open`, or one is split in
// beside the tab's focused pane (as the Git panel and the editor links do).
function paneFor(mod, tab, ask) {
  const here = panes().filter((p) => p.tab === tab);
  const there = here.find((p) => p.mod === mod);
  const beside = here.find((p) => p.focused && !p.mod) ?? here.find((p) => !p.mod) ?? here[0];
  if (!there && !beside) return false;
  setShared(`${mod}.open`, { tab, at: Date.now(), ...ask });
  if (there) run("pane.focus", { pane: there.pane });
  else run("pane.split", { pane: beside.pane, direction: "right", mod, props: { tab } });
  return true;
}

// The branch as this checkout knows it: local if it exists, else the remote one.
async function headRef(root, branch, on) {
  const local = await git(root, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], on);
  return local.code === 0 ? `refs/heads/${branch}` : `refs/remotes/origin/${branch}`;
}

export async function openDiff({ root, on, tab, head, base, path }) {
  const branch = await headRef(root, head, on);
  return paneFor("git-diff", tab, { root, on, path, source: { kind: "branch", branch, base: `refs/remotes/origin/${base}` } });
}

export function openEditor({ root, on, tab, path, line }) {
  const select = line ? { line, start: 0, end: 0 } : null;
  return paneFor("file-editor", tab, { path: `${root}/${path}`, on, select });
}

// Whether `root` has the PR's branch checked out at the commit GitHub has.
export async function checkout(root, on) {
  const [branch, sha] = await Promise.all([git(root, ["branch", "--show-current"], on), git(root, ["rev-parse", "HEAD"], on)]);
  return { branch: branch.stdout.trim(), sha: sha.stdout.trim() };
}

// ```suggestion blocks of a review comment.
export function suggestions(body) {
  const out = [];
  const re = /```suggestion[^\n]*\n([\s\S]*?)```/g;
  let m;
  while ((m = re.exec(body))) out.push(m[1].replace(/\n$/, ""));
  return out;
}

const APPLY = `
import sys
path, start, end, text = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), sys.argv[4]
with open(path, encoding="utf-8", newline="") as f:
    lines = f.read().split("\\n")
if end > len(lines) or start < 1:
    sys.exit("las líneas ya no existen en el archivo")
lines[start - 1:end] = text.split("\\n") if text else []
with open(path, "w", encoding="utf-8", newline="") as f:
    f.write("\\n".join(lines))
`;

// Replaces the thread's lines with the suggestion, only when the local file is exactly the PR's
// version of it (same commit, no edits there): otherwise the line numbers could be wrong.
export async function applySuggestion({ root, on, pr, thread, text }) {
  if (thread.side !== "RIGHT" || !thread.current || !thread.line) throw new Error("El hilo está desactualizado: pásaselo al agente");
  const here = await checkout(root, on);
  if (here.branch !== pr.head) throw new Error(`Aquí está ${here.branch || "otra cosa"}, no ${pr.head}`);
  const known = await git(root, ["cat-file", "-e", `${pr.headSha}^{commit}`], on);
  if (known.code !== 0) throw new Error("Falta el último commit de la PR: haz pull primero");
  const same = await git(root, ["diff", "--quiet", pr.headSha, "--", thread.path], on);
  if (same.code !== 0) throw new Error(`${thread.path} tiene cambios respecto a la PR: pásaselo al agente`);
  const r = await exec("python3", ["-c", APPLY, `${root}/${thread.path}`, String(thread.startLine ?? thread.line), String(thread.line), text], { on });
  if (r.code !== 0) throw new Error(r.stderr.trim() || "No se pudo aplicar");
}

export async function template(root, on) {
  for (const p of [".github/pull_request_template.md", ".github/PULL_REQUEST_TEMPLATE.md", "pull_request_template.md", "docs/pull_request_template.md"]) {
    const text = await readTextFile(`${root}/${p}`, { on }).catch(() => null);
    if (text) return text;
  }
  return "";
}

export async function lastSubject(root, on) {
  const r = await git(root, ["log", "-1", "--format=%s"], on);
  return r.code === 0 ? r.stdout.trim() : "";
}

export async function hasUpstream(root, on) {
  return (await git(root, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"], on)).code === 0;
}

export async function unpushed(root, on) {
  const r = await git(root, ["rev-list", "--count", "@{u}..HEAD"], on);
  return r.code === 0 ? Number(r.stdout.trim()) : null;
}

export async function push(root, on) {
  const r = await exec("git", ["push", "-u", "origin", "HEAD"], { cwd: root, on, timeout: 120000 });
  if (r.code !== 0) throw new Error(r.stderr.trim().split("\n").pop() || "git push falló");
}

// ---- spaces and worktrees ----------------------------------------------------------------------

const origins = new Map();
export async function originOf(folder, on) {
  const key = `${on ?? ""}:${folder}`;
  if (origins.has(key)) return origins.get(key);
  const r = await git(folder, ["remote", "get-url", "origin"], on, 8000).catch(() => null);
  const m = /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?\/?$/.exec(r?.stdout?.trim() ?? "");
  const origin = m ? m[1].toLowerCase() : null;
  origins.set(key, origin);
  return origin;
}

// The space showing this PR's branch, and a checkout of its repo to make a worktree from.
export async function findSpace(repo, branch) {
  let main = null;
  for (const s of spaces()) {
    if (!s.folder) continue;
    const origin = await originOf(s.folder, s.machine);
    if (origin !== repo.toLowerCase()) continue;
    if (s.branch === branch) return { space: s, main: s.folder };
    main ??= { folder: s.folder, on: s.machine };
  }
  return { space: null, main };
}

const slug = (branch) => branch.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "branch";

// Where Herdr puts worktrees (settings.json `worktrees.directory`, default ~/.herdr/worktrees).
export const worktreesDir = () => String(settings()?.worktrees?.directory || `${home()}/.herdr/worktrees`).replace(/^~(?=\/)/, home()).replace(/\/+$/, "");

export function worktreePath(repo, branch) {
  return `${worktreesDir()}/${repo.split("/")[1]}/${slug(branch)}`;
}

// A worktree of the PR's branch (tracking origin), then a space for it.
export async function createWorktree({ main, repo, branch }) {
  const { folder, on } = main, path = worktreePath(repo, branch);
  const fetched = await exec("git", ["fetch", "origin", branch], { cwd: folder, on, timeout: 120000 });
  if (fetched.code !== 0) throw new Error(fetched.stderr.trim().split("\n").pop() || "git fetch falló");
  const local = (await git(folder, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], on)).code === 0;
  const args = local ? ["worktree", "add", path, branch] : ["worktree", "add", "--track", "-b", branch, path, `origin/${branch}`];
  const r = await exec("git", args, { cwd: folder, on, timeout: 120000 });
  if (r.code !== 0) throw new Error(r.stderr.trim().split("\n").pop() || "git worktree falló");
  run("space.new", { folder: path, ...(on ? { machine: on } : {}) });
  return path;
}

export const focusedTab = () => focused()?.tab ?? null;
