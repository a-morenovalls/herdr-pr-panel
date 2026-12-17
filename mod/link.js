// ⌘-click on a GitHub pull request URL in a terminal: show it in the PR panel beside that
// terminal instead of the browser (the panel's ↗ still opens it there).
import { run } from "herdr";

export function handleLink({ link, source }) {
  if (link.kind !== "url" || !source.pane) return "pass";
  const m = /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+/.exec(link.url);
  if (!m) return "pass";
  run("pane.split", { direction: "right", pane: source.pane, mod: "pr-panel", props: { pr: m[0], tab: source.tab } });
  return "handled";
}
