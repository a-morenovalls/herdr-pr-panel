// GitHub data layer for the PR panel. Everything goes through the `gh` CLI on the space's own
// machine, so it reuses the person's login. Reads are one GraphQL query; writes are explicit
// actions the person clicks.

import { exec } from "herdr";

const TIMEOUT = 30000;
const ENV = ["GH_PROMPT_DISABLED=1", "NO_COLOR=1", "GH_NO_UPDATE_NOTIFIER=1"];

export class GhError extends Error {}
export class NoPullRequest extends GhError {
  constructor(branch) {
    super(`No hay PR para la rama ${branch || "(desconocida)"}`);
    this.branch = branch;
  }
}

async function gh(args, { cwd, on } = {}) {
  let r;
  try {
    r = await exec("env", [...ENV, "gh", ...args], { cwd, on, timeout: TIMEOUT });
  } catch (e) {
    throw new GhError(String(e?.message ?? e));
  }
  if (r.code === 127) throw new GhError("No se encuentra el CLI `gh` en el PATH");
  if (r.code !== 0) {
    const lines = (r.stderr || r.stdout).trim().split("\n");
    throw new GhError(lines[lines.length - 1] || `gh ${args.slice(0, 2).join(" ")} falló`);
  }
  return r.stdout;
}

// `gh api graphql` with typed variables: -f for strings, -F for numbers.
async function graphql(query, vars, opts) {
  const args = ["api", "graphql", "-f", `query=${query}`];
  for (const [k, v] of Object.entries(vars)) args.push(typeof v === "number" ? "-F" : "-f", `${k}=${v}`);
  const data = JSON.parse(await gh(args, opts));
  if (data.errors?.length) throw new GhError(data.errors.map((e) => e.message ?? "?").join("; "));
  return data.data;
}

const PR_URL = /^https?:\/\/([^/]+)\/([^/]+)\/([^/]+)\/pull\/(\d+)/;

export function refFromUrl(url) {
  const m = PR_URL.exec(String(url).trim());
  if (!m) throw new GhError(`URL de PR no válida: ${url}`);
  return { host: m[1], owner: m[2], name: m[3], number: Number(m[4]), repo: `${m[2]}/${m[3]}` };
}

export async function currentBranch(cwd, on) {
  try {
    const r = await exec("git", ["branch", "--show-current"], { cwd, on, timeout: 10000 });
    return r.code === 0 ? r.stdout.trim() : "";
  } catch { return ""; }
}

export async function repoRoot(cwd, on) {
  try {
    const r = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on, timeout: 10000 });
    return r.code === 0 ? r.stdout.trim() : null;
  } catch { return null; }
}

// The PR of the branch checked out in `cwd` (gh resolves upstreams and forks).
export async function detectPr(cwd, on) {
  try {
    return refFromUrl(JSON.parse(await gh(["pr", "view", "--json", "url"], { cwd, on })).url);
  } catch (e) {
    const msg = String(e.message).toLowerCase();
    if (msg.includes("no pull requests found") || msg.includes("no open pull requests")) {
      throw new NoPullRequest(await currentBranch(cwd, on));
    }
    throw e;
  }
}

const PR_QUERY = `
query($owner: String!, $name: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    squashMergeAllowed mergeCommitAllowed rebaseMergeAllowed autoMergeAllowed deleteBranchOnMerge
    viewerDefaultMergeMethod viewerPermission
    pullRequest(number: $number) {
      id number title url state isDraft body createdAt updatedAt mergedAt closedAt
      isCrossRepository viewerCanUpdateBranch
      autoMergeRequest { mergeMethod enabledBy { login } }
      author { login avatarUrl }
      headRefName baseRefName mergeable mergeStateStatus reviewDecision
      additions deletions changedFiles
      commits(last: 1) {
        totalCount
        nodes { commit { oid statusCheckRollup { state contexts(first: 100) { nodes {
          __typename
          ... on CheckRun { name status conclusion detailsUrl startedAt completedAt
                            checkSuite { workflowRun { workflow { name } } } }
          ... on StatusContext { context state targetUrl description createdAt }
        } } } } }
      }
      labels(first: 30) { nodes { name color } }
      assignees(first: 20) { nodes { login } }
      files(first: 100) { totalCount nodes { path additions deletions changeType } }
      reviewRequests(first: 30) { nodes { requestedReviewer {
        ... on User { login } ... on Team { name } ... on Bot { login } } } }
      comments(first: 100) { nodes { id author { login } body createdAt updatedAt url } }
      reviews(first: 100) { nodes { id author { login } state body submittedAt url } }
      reviewThreads(first: 100) { nodes {
        id isResolved isOutdated path line originalLine startLine originalStartLine diffSide
        comments(first: 50) { nodes { id author { login } body createdAt url diffHunk } }
      } }
    }
  }
}`;

const login = (n) => n?.login || n?.name || "ghost";

function checkRunStatus(status, conclusion) {
  if (status !== "COMPLETED") return "pending";
  return ({
    SUCCESS: "success", FAILURE: "failure", TIMED_OUT: "failure", STARTUP_FAILURE: "failure",
    ACTION_REQUIRED: "failure", CANCELLED: "cancelled", SKIPPED: "skipped", NEUTRAL: "neutral", STALE: "neutral",
  })[conclusion] ?? "neutral";
}

const contextStatus = (s) => ({ SUCCESS: "success", FAILURE: "failure", ERROR: "failure", PENDING: "pending", EXPECTED: "pending" })[s] ?? "neutral";

export const CHECK_ORDER = ["failure", "pending", "cancelled", "success", "neutral", "skipped"];

function parseChecks(rollup) {
  const out = [];
  for (const n of rollup?.contexts?.nodes ?? []) {
    if (n.__typename === "CheckRun") {
      out.push({
        name: n.name || "?", workflow: n.checkSuite?.workflowRun?.workflow?.name || "",
        status: checkRunStatus(n.status, n.conclusion), url: n.detailsUrl || "",
        startedAt: n.startedAt || "", completedAt: n.completedAt || "", description: "",
      });
    } else if (n.__typename === "StatusContext") {
      out.push({
        name: n.context || "?", workflow: "", status: contextStatus(n.state), url: n.targetUrl || "",
        startedAt: n.createdAt || "", completedAt: "", description: n.description || "",
      });
    }
  }
  const rank = (s) => { const i = CHECK_ORDER.indexOf(s); return i < 0 ? 9 : i; };
  return out.sort((a, b) => rank(a.status) - rank(b.status) || a.workflow.localeCompare(b.workflow) || a.name.localeCompare(b.name));
}

const comment = (n) => ({
  id: n.id, author: login(n.author), body: n.body || "", createdAt: n.createdAt || "", updatedAt: n.updatedAt || n.createdAt || "", url: n.url || "", diffHunk: n.diffHunk || "",
});

export function parsePullRequest(ref, data) {
  const repo = data?.repository ?? {};
  const pr = repo.pullRequest;
  if (!pr) throw new GhError(`No se encontró la PR ${ref.repo}#${ref.number}`);
  const commit = pr.commits?.nodes?.[0]?.commit ?? {};
  const threads = (pr.reviewThreads?.nodes ?? []).map((t) => {
    const comments = (t.comments?.nodes ?? []).map(comment);
    return {
      id: t.id, path: t.path || "", line: t.line ?? t.originalLine ?? null,
      startLine: t.startLine ?? t.originalStartLine ?? null, side: t.diffSide || "RIGHT", current: t.line != null,
      resolved: Boolean(t.isResolved), outdated: Boolean(t.isOutdated), comments,
      url: comments[0]?.url ?? "", createdAt: comments[0]?.createdAt ?? "",
    };
  });
  threads.sort((a, b) => Number(a.resolved) - Number(b.resolved) || a.createdAt.localeCompare(b.createdAt));
  return {
    ref, viewer: data?.viewer?.login ?? "",
    id: pr.id, title: pr.title || "", url: pr.url || "", state: pr.state || "", draft: Boolean(pr.isDraft),
    body: pr.body || "", author: login(pr.author), head: pr.headRefName || "", base: pr.baseRefName || "",
    createdAt: pr.createdAt || "", updatedAt: pr.updatedAt || "", mergedAt: pr.mergedAt || "", closedAt: pr.closedAt || "",
    mergeable: pr.mergeable || "", mergeState: pr.mergeStateStatus || "", reviewDecision: pr.reviewDecision || "",
    additions: pr.additions || 0, deletions: pr.deletions || 0, changedFiles: pr.changedFiles || 0,
    commits: pr.commits?.totalCount || 0, headSha: commit.oid || "",
    labels: (pr.labels?.nodes ?? []).map((l) => ({ name: l.name, color: l.color })),
    requested: (pr.reviewRequests?.nodes ?? []).map((n) => n.requestedReviewer).filter(Boolean).map(login),
    checksState: commit.statusCheckRollup?.state || "",
    checks: parseChecks(commit.statusCheckRollup),
    comments: (pr.comments?.nodes ?? []).map(comment),
    reviews: (pr.reviews?.nodes ?? []).map((r) => ({
      id: r.id, author: login(r.author), state: r.state || "", body: r.body || "", submittedAt: r.submittedAt || "", url: r.url || "",
    })),
    threads,
    assignees: (pr.assignees?.nodes ?? []).map((a) => a.login),
    files: (pr.files?.nodes ?? []).map((f) => ({ path: f.path, additions: f.additions, deletions: f.deletions, change: f.changeType })),
    filesTotal: pr.files?.totalCount ?? 0,
    cross: Boolean(pr.isCrossRepository), canUpdateBranch: Boolean(pr.viewerCanUpdateBranch),
    autoMerge: pr.autoMergeRequest ? { method: pr.autoMergeRequest.mergeMethod, by: login(pr.autoMergeRequest.enabledBy) } : null,
    repo: {
      methods: [["SQUASH", repo.squashMergeAllowed], ["MERGE", repo.mergeCommitAllowed], ["REBASE", repo.rebaseMergeAllowed]]
        .filter(([, ok]) => ok).map(([m]) => m),
      defaultMethod: repo.viewerDefaultMergeMethod || "",
      autoMerge: Boolean(repo.autoMergeAllowed), deletesBranch: Boolean(repo.deleteBranchOnMerge),
      permission: repo.viewerPermission || "",
    },
  };
}

// Last meaningful review state per reviewer: COMMENTED doesn't override an approval or a
// change request, PENDING (a draft review) doesn't count, nor does the author's own.
export function latestReviews(pr) {
  const out = new Map();
  for (const r of [...pr.reviews].sort((a, b) => a.submittedAt.localeCompare(b.submittedAt))) {
    if (r.author === pr.author || r.state === "PENDING") continue;
    const prev = out.get(r.author);
    if (r.state === "COMMENTED" && prev && prev.state !== "COMMENTED") continue;
    out.set(r.author, r);
  }
  return out;
}

export function checkCounts(pr) {
  const c = {};
  for (const k of pr.checks) c[k.status] = (c[k.status] ?? 0) + 1;
  return c;
}

export async function fetchPullRequest(ref, opts) {
  const data = await graphql(PR_QUERY, { owner: ref.owner, name: ref.name, number: ref.number }, opts);
  return parsePullRequest(ref, data);
}

// ---- writes -------------------------------------------------------------------------------

export async function addComment(ref, body, opts) {
  await gh(["pr", "comment", String(ref.number), "--repo", ref.repo, "--body", body], opts);
}

export async function replyToThread(threadId, body, opts) {
  await graphql(`mutation($id: ID!, $body: String!) {
    addPullRequestReviewThreadReply(input: {pullRequestReviewThreadId: $id, body: $body}) { comment { id } } }`,
  { id: threadId, body }, opts);
}

export async function setThreadResolved(threadId, resolved, opts) {
  const op = resolved ? "resolveReviewThread" : "unresolveReviewThread";
  await graphql(`mutation($id: ID!) { ${op}(input: {threadId: $id}) { thread { id isResolved } } }`, { id: threadId }, opts);
}

export async function editBody(ref, body, opts) {
  await gh(["pr", "edit", String(ref.number), "--repo", ref.repo, "--body", body], opts);
}

export async function setDraft(ref, draft, opts) {
  await gh(["pr", "ready", String(ref.number), "--repo", ref.repo, ...(draft ? ["--undo"] : [])], opts);
}

// Merge, or turn on auto-merge. Runs from the home folder with --repo so gh never touches the
// local checkout, and pins the head commit the person saw.
export async function merge(ref, { method, auto, sha }, opts) {
  const flag = { SQUASH: "--squash", MERGE: "--merge", REBASE: "--rebase" }[method] ?? "--squash";
  const args = ["pr", "merge", String(ref.number), "--repo", ref.repo, flag];
  if (auto) args.push("--auto");
  if (sha) args.push("--match-head-commit", sha);
  await gh(args, { on: opts?.on });
}

export async function disableAutoMerge(ref, opts) {
  await gh(["pr", "merge", String(ref.number), "--repo", ref.repo, "--disable-auto"], { on: opts?.on });
}

export async function deleteRemoteBranch(ref, branch, opts) {
  await gh(["api", "-X", "DELETE", `repos/${ref.repo}/git/refs/heads/${branch.split("/").map(encodeURIComponent).join("/")}`], { on: opts?.on });
}

export async function updateBranch(ref, rebase, opts) {
  await gh(["pr", "update-branch", String(ref.number), "--repo", ref.repo, ...(rebase ? ["--rebase"] : [])], { on: opts?.on });
}

export async function setOpen(ref, open, opts) {
  await gh(["pr", open ? "reopen" : "close", String(ref.number), "--repo", ref.repo], { on: opts?.on });
}

export async function addReviewer(ref, who, opts) {
  await gh(["pr", "edit", String(ref.number), "--repo", ref.repo, "--add-reviewer", who], { on: opts?.on });
}

// Workflow runs behind the failing checks (GitHub Actions only).
export function failedRuns(pr) {
  const ids = new Set();
  for (const c of pr.checks) {
    const m = c.status === "failure" && /\/actions\/runs\/(\d+)/.exec(c.url || "");
    if (m) ids.add(m[1]);
  }
  return [...ids];
}

export async function rerunFailed(ref, runIds, opts) {
  for (const id of runIds) await gh(["run", "rerun", id, "--failed", "--repo", ref.repo], { on: opts?.on });
}

// The last "/review" comment (the trigger for Claude's review).
export function lastReviewRequest(pr) {
  return pr.comments.filter((c) => /^\/review\b/.test(c.body.trim())).at(-1) ?? null;
}

export async function createPrWeb(opts) {
  await gh(["pr", "create", "--web"], opts);
}

// ---- more writes ------------------------------------------------------------------------------

const prArgs = (ref) => [String(ref.number), "--repo", ref.repo];
const remote = (opts) => ({ on: opts?.on });

// kind: "APPROVE" | "REQUEST_CHANGES" | "COMMENT".
export async function submitReview(ref, kind, body, opts) {
  const flag = { APPROVE: "--approve", REQUEST_CHANGES: "--request-changes", COMMENT: "--comment" }[kind];
  await gh(["pr", "review", ...prArgs(ref), flag, ...(body ? ["--body", body] : [])], remote(opts));
}

export async function editTitle(ref, title, opts) {
  await gh(["pr", "edit", ...prArgs(ref), "--title", title], remote(opts));
}

export async function editLabels(ref, add, remove, opts) {
  const args = ["pr", "edit", ...prArgs(ref)];
  for (const l of add) args.push("--add-label", l);
  for (const l of remove) args.push("--remove-label", l);
  await gh(args, remote(opts));
}

export async function editAssignees(ref, add, remove, opts) {
  const args = ["pr", "edit", ...prArgs(ref)];
  for (const a of add) args.push("--add-assignee", a);
  for (const a of remove) args.push("--remove-assignee", a);
  await gh(args, remote(opts));
}

export async function repoLabels(ref, opts) {
  return JSON.parse(await gh(["label", "list", "--repo", ref.repo, "--limit", "200", "--json", "name,color"], remote(opts)));
}

export async function defaultBranch(cwd, on) {
  try { return (await gh(["repo", "view", "--json", "defaultBranchRef", "-q", ".defaultBranchRef.name"], { cwd, on })).trim(); }
  catch { return ""; }
}

export async function createPr({ title, body, base, draft }, opts) {
  const args = ["pr", "create", "--title", title, "--body", body || ""];
  if (base) args.push("--base", base);
  if (draft) args.push("--draft");
  return (await gh(args, opts)).trim();
}

// ---- CI logs ----------------------------------------------------------------------------------

export const jobOf = (url) => /\/actions\/runs\/(\d+)\/job\/(\d+)/.exec(url || "")?.[2] ?? null;
export const runOf = (url) => /\/actions\/runs\/(\d+)/.exec(url || "")?.[1] ?? null;

// The end of a failed job's log: what broke, without the setup noise.
export async function jobLog(ref, check, opts, lines = 120) {
  const job = jobOf(check.url), run = runOf(check.url);
  if (!job && !run) throw new GhError("Este check no es de GitHub Actions: abre sus detalles");
  const args = job ? ["run", "view", "--job", job, "--repo", ref.repo, "--log-failed"] : ["run", "view", run, "--repo", ref.repo, "--log-failed"];
  const raw = (await gh(args, remote(opts))).replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
  // Lines come as "<job>\t<step>\t<time> <text>": keep the text.
  let rows = raw.split(/\r?\n/)
    .map((l) => (l.split("\t").length >= 3 ? l.split("\t").slice(2).join("\t").replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z ?/, "") : l))
    .filter((l) => l.trim());
  // Runner teardown after the last error is noise: end the excerpt at that error.
  const lastError = rows.findLastIndex((l) => l.startsWith("##[error]"));
  if (lastError >= 0) rows = rows.slice(0, lastError + 1);
  return (rows.length > lines ? "… (líneas anteriores omitidas)\n" : "") + rows.slice(-lines).join("\n");
}

// ---- several PRs at once: the inbox, notifications and stacks ------------------------------------

const SUMMARY = `
  number title url isDraft state headRefName baseRefName updatedAt reviewDecision mergeStateStatus
  repository { nameWithOwner } author { login }
  commits(last: 1) { nodes { commit { oid statusCheckRollup { state } } } }
  reviewThreads(first: 100) { nodes { isResolved } }
  comments(last: 15) { totalCount nodes { author { login } body createdAt updatedAt } }
  reviews(last: 1) { totalCount nodes { state author { login } submittedAt } }`;

const INBOX_QUERY = `query {
  viewer { login pullRequests(states: OPEN, first: 40, orderBy: {field: UPDATED_AT, direction: DESC}) { nodes { ${SUMMARY} } } }
  review: search(query: "is:open is:pr review-requested:@me archived:false", type: ISSUE, first: 30) { nodes { ... on PullRequest { ${SUMMARY} } } }
}`;

function summary(n) {
  const rollup = n.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state ?? "";
  const nodes = n.comments?.nodes ?? [], last = nodes.at(-1);
  const aiNode = [...nodes].reverse().find((c) => (c.body || "").includes("ai-pr-review:summary"));
  return {
    number: n.number, title: n.title, url: n.url, draft: Boolean(n.isDraft), state: n.state,
    head: n.headRefName, base: n.baseRefName, updatedAt: n.updatedAt, repo: n.repository?.nameWithOwner ?? "",
    author: login(n.author), reviewDecision: n.reviewDecision || "", mergeState: n.mergeStateStatus || "",
    headSha: n.commits?.nodes?.[0]?.commit?.oid ?? "",
    checks: { SUCCESS: "success", FAILURE: "failure", ERROR: "failure", PENDING: "pending", EXPECTED: "pending" }[rollup] ?? "",
    unresolved: (n.reviewThreads?.nodes ?? []).filter((t) => !t.isResolved).length,
    threads: n.reviewThreads?.nodes?.length ?? 0,
    comments: n.comments?.totalCount ?? 0, reviews: n.reviews?.totalCount ?? 0,
    lastComment: last ? { author: login(last.author), body: (last.body || "").slice(0, 300), createdAt: last.createdAt } : null,
    aiSummary: aiNode ? { updatedAt: aiNode.updatedAt || aiNode.createdAt, verdict: /##\s*AI Review\s*·\s*(.+)/.exec(aiNode.body)?.[1]?.trim() ?? "" } : null,
  };
}

export async function inbox(opts) {
  const d = await graphql(INBOX_QUERY, {}, remote(opts));
  return {
    viewer: d.viewer?.login ?? "",
    mine: (d.viewer?.pullRequests?.nodes ?? []).map(summary),
    review: (d.review?.nodes ?? []).filter((n) => n?.number).map(summary),
  };
}

const STACK_QUERY = `query($owner: String!, $name: String!, $head: String!, $base: String!) {
  repository(owner: $owner, name: $name) {
    parent: pullRequests(headRefName: $base, states: [OPEN], first: 1) { nodes { ${SUMMARY} } }
    children: pullRequests(baseRefName: $head, states: [OPEN], first: 10) { nodes { ${SUMMARY} } }
  }
}`;

// Open PRs this one sits on (its base is their head), up to `depth`, and the ones on top of it.
export async function stack(pr, opts, depth = 5) {
  const ask = (head, base) => graphql(STACK_QUERY, { owner: pr.ref.owner, name: pr.ref.name, head, base }, remote(opts));
  const first = await ask(pr.head, pr.base);
  const children = (first.repository?.children?.nodes ?? []).map(summary);
  const parents = [];
  let next = first.repository?.parent?.nodes?.[0];
  while (next && parents.length < depth) {
    const p = summary(next);
    if (parents.some((x) => x.number === p.number) || p.number === pr.ref.number) break;
    parents.unshift(p);
    next = (await ask(p.head, p.base)).repository?.parent?.nodes?.[0];
  }
  return { parents, children };
}

// ---- merged branches (worktree cleanup) ----------------------------------------------------------

// For each branch: its merged PR (the newest), and whether an open PR still uses the name.
export async function mergedBranches(repo, branches, opts) {
  const [owner, name] = repo.split("/");
  const out = new Map();
  for (let i = 0; i < branches.length; i += 40) {
    const chunk = branches.slice(i, i + 40);
    const decl = chunk.map((_b, j) => `$b${j}: String!`).join(", ");
    const fields = chunk.map((_b, j) => `b${j}: pullRequests(headRefName: $b${j}, first: 10, orderBy: {field: CREATED_AT, direction: DESC}) { nodes { number state headRefOid mergedAt url } }`).join("\n");
    const vars = { owner, name };
    chunk.forEach((b, j) => { vars[`b${j}`] = b; });
    const data = await graphql(`query($owner: String!, $name: String!, ${decl}) { repository(owner: $owner, name: $name) { ${fields} } }`, vars, remote(opts));
    chunk.forEach((b, j) => {
      const nodes = data.repository?.[`b${j}`]?.nodes ?? [];
      const merged = nodes.find((n) => n.state === "MERGED") ?? null;
      out.set(b, { merged: merged && { number: merged.number, head: merged.headRefOid, url: merged.url, mergedAt: merged.mergedAt }, open: nodes.some((n) => n.state === "OPEN") });
    });
  }
  return out;
}
