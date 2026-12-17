// The KanbanFlow task a PR links to (`kanbanflow.com/t/<id>` in its description). Reading and
// moving it needs the board's API token, kept by the person in a file of their own:
// ~/.config/herdr-app/data/pr-panel/kanbanflow-token (only the token, one line).

import { appHome, readTextFile } from "herdr";

const API = "https://kanbanflow.com/api/v1";
export const tokenPath = () => `${appHome()}/data/pr-panel/kanbanflow-token`;

export function taskId(text) {
  return /kanbanflow\.com\/t\/([A-Za-z0-9_-]+)/.exec(text || "")?.[1] ?? null;
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function base64(text) {
  const bytes = [];
  for (const ch of text) {
    const c = ch.codePointAt(0);
    if (c < 0x80) bytes.push(c);
    else if (c < 0x800) bytes.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else if (c < 0x10000) bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    else bytes.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
  }
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const [a, b = 0, c = 0] = bytes.slice(i, i + 3), n = (a << 16) | (b << 8) | c;
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + (i + 1 < bytes.length ? B64[(n >> 6) & 63] : "=") + (i + 2 < bytes.length ? B64[n & 63] : "=");
  }
  return out;
}

async function token() {
  const t = (await readTextFile(tokenPath()))?.trim();
  return t || null;
}

async function call(path, init = {}) {
  const t = await token();
  if (!t) return null;
  const r = await fetch(`${API}${path}`, {
    ...init,
    headers: { Authorization: `Basic ${base64(`apiToken:${t}`)}`, "Content-Type": "application/json", ...(init.headers ?? {}) },
  });
  if (!r.ok) throw new Error(`KanbanFlow respondió ${r.status}`);
  const text = await r.text();
  return text ? JSON.parse(text) : {};
}

// { configured: false } without a token; else the task, its column's name and the board's columns.
export async function load(id) {
  if (!(await token())) return { configured: false };
  const [task, board] = await Promise.all([call(`/tasks/${id}`), call("/board")]);
  const columns = (board?.columns ?? []).map((c) => ({ id: c.uniqueId, name: c.name }));
  return {
    configured: true, columns,
    task: { id, name: task?.name ?? "", color: task?.color ?? "", columnId: task?.columnId ?? "",
      column: columns.find((c) => c.id === task?.columnId)?.name ?? "" },
  };
}

export async function move(id, columnId) {
  await call(`/tasks/${id}`, { method: "POST", body: JSON.stringify({ columnId }) });
}
