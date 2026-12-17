// Claude's review (`/review`), as the review bot leaves it: a summary comment marked
// `<!-- ai-pr-review:summary -->` and one review thread per finding, marked
// `<!-- ai-pr-review:finding:<id> -->`, titled `**🔴 [Bug] …**`. A reply marked
// `<!-- ai-pr-review:fixed -->` says a later commit fixed it.

const SUMMARY = "<!-- ai-pr-review:summary -->";
const FINDING = /<!--\s*ai-pr-review:finding:([\w-]+)\s*-->/;
const FIXED = "<!-- ai-pr-review:fixed -->";
const TITLE = /\*\*\s*(?:🔴|🟡|🔵|⚪️?)?\s*\[(Bug|Logic|Minor)\]\s*(.+?)\*\*/;

export const SEVERITY = {
  Bug: { label: "Bug", status: "failure", blocks: true },
  Logic: { label: "Lógica", status: "pending", blocks: false },
  Minor: { label: "Menor", status: "neutral", blocks: false },
};

export function findings(pr) {
  const out = [];
  for (const t of pr.threads) {
    const first = t.comments[0];
    const m = first && FINDING.exec(first.body);
    if (!m) continue;
    const title = TITLE.exec(first.body);
    const body = first.body.replace(FINDING, "").replace(TITLE, "").trim();
    out.push({
      id: m[1], thread: t, severity: title?.[1] ?? "Minor", title: title?.[2]?.trim() ?? "Hallazgo",
      body, fixed: t.comments.some((c) => c.body.includes(FIXED)), resolved: t.resolved,
    });
  }
  const rank = { Bug: 0, Logic: 1, Minor: 2 };
  return out.sort((a, b) => Number(a.fixed || a.resolved) - Number(b.fixed || b.resolved) || rank[a.severity] - rank[b.severity]);
}

export function summary(pr) {
  const c = [...pr.comments].reverse().find((x) => x.body.includes(SUMMARY));
  if (!c) return null;
  const verdict = /##\s*AI Review\s*·\s*(.+)/.exec(c.body)?.[1]?.trim() ?? "";
  const goal = /\*\*🎯 Goal:\*\*\s*(.+)/.exec(c.body)?.[1]?.trim() ?? "";
  const analysis = /\*\*🔍 Analysis:\*\*\s*(.+)/.exec(c.body)?.[1]?.trim() ?? "";
  const commit = /commit `([0-9a-f]{7,40})`/.exec(c.body)?.[1] ?? "";
  return { comment: c, verdict, goal, analysis, commit, approved: /approved/i.test(verdict) };
}

// Where Claude's review stands: a `/review` newer than the last summary is still running.
export function state(pr, lastRequest) {
  const s = summary(pr), list = findings(pr);
  // The bot edits its summary in place on each run: compare with when it last changed.
  const running = Boolean(lastRequest && (!s || lastRequest.createdAt > (s.comment.updatedAt || s.comment.createdAt)));
  const open = list.filter((f) => !f.fixed && !f.resolved);
  return { summary: s, findings: list, open, blocking: open.filter((f) => SEVERITY[f.severity]?.blocks), running };
}
