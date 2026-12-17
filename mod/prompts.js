// What the panel sends to a coding agent in the same space.

const header = (pr) => `PR #${pr.ref.number} «${pr.title}» (${pr.url}), rama \`${pr.head}\` → \`${pr.base}\`.`;

const CLOSING = "Aplica los cambios necesarios en el código de este workspace. Si no estás de acuerdo "
  + "con algún comentario o necesita una decisión, explícalo en lugar de cambiarlo. "
  + "No hagas commit, push ni respondas en GitHub: al terminar resume qué has cambiado.";

function threadBlock(t, maxHunk = 12) {
  const loc = t.line ? `${t.path}:${t.line}` : t.path;
  const flags = [];
  if (t.outdated) flags.push("outdated: el código ha cambiado desde el comentario");
  if (t.resolved) flags.push("resuelto");
  const parts = [`### \`${loc}\`${flags.length ? ` (${flags.join("; ")})` : ""}`];
  const hunk = t.comments[0]?.diffHunk ?? "";
  if (hunk) parts.push("```diff\n" + hunk.split("\n").filter(Boolean).slice(-maxHunk).join("\n") + "\n```");
  for (const c of t.comments) parts.push(`**@${c.author}**: ${c.body.trim()}`);
  return parts.join("\n\n");
}

export const threadPrompt = (pr, t) =>
  [`Atiende este comentario de revisión de la ${header(pr)}`, threadBlock(t), CLOSING].join("\n\n");

export const threadsPrompt = (pr, threads) => [
  threads.length === 1
    ? `Atiende el comentario de revisión sin resolver de la ${header(pr)}`
    : `Atiende los ${threads.length} comentarios de revisión sin resolver de la ${header(pr)}`,
  ...threads.map((t) => threadBlock(t)),
  CLOSING,
].join("\n\n");

export const commentPrompt = (pr, c) =>
  [`Atiende este comentario de la conversación de la ${header(pr)}`, `**@${c.author}**: ${c.body.trim()}`, CLOSING].join("\n\n");

export const reviewPrompt = (pr, r) =>
  [`Atiende esta review (${r.state}) de la ${header(pr)}`, `**@${r.author}**: ${r.body.trim()}`, CLOSING].join("\n\n");

const logBlock = (log) => (log ? "Final del log del job:\n\n```\n" + log.trim() + "\n```" : "");

export function checkPrompt(pr, c, log = "") {
  let how = c.url ? `Detalles: ${c.url}` : "";
  const run = /\/actions\/runs\/(\d+)/.exec(c.url || "");
  if (run) how = `Consulta el log con \`gh run view ${run[1]} --repo ${pr.ref.repo} --log-failed\` (detalles: ${c.url}).`;
  const name = c.workflow ? `${c.workflow} / ${c.name}` : c.name;
  return [
    `El check de CI «${name}» está fallando en la ${header(pr)}`,
    how,
    logBlock(log),
    "Averigua la causa, corrígela en el código de este workspace y verifica el arreglo "
      + "en local si es posible. No hagas commit ni push: al terminar resume la causa y el cambio.",
  ].filter(Boolean).join("\n\n");
}

// One round of the "fix until green" loop: every failing check, with its log.
export function loopPrompt(pr, failing, attempt, max) {
  const blocks = failing.map(({ check, log }) => {
    const name = check.workflow ? `${check.workflow} / ${check.name}` : check.name;
    return [`### ${name}`, check.url ? `Detalles: ${check.url}` : "", logBlock(log)].filter(Boolean).join("\n\n");
  });
  return [
    `CI está fallando en la ${header(pr)} (intento ${attempt} de ${max} del bucle «arréglalo hasta que pase»).`,
    ...blocks,
    "Averigua la causa, corrígela en el código de este workspace y verifícalo en local si puedes. "
      + "No hagas commit ni push: al terminar resume la causa y el cambio. El panel volverá a mirar CI cuando llegue un commit nuevo.",
  ].join("\n\n");
}

export function suggestionPrompt(pr, t, suggestion) {
  return [
    `Aplica esta sugerencia de revisión de la ${header(pr)} en \`${t.path}${t.line ? `:${t.line}` : ""}\`.`,
    "Sugerencia (sustituye las líneas comentadas):\n\n```\n" + suggestion + "\n```",
    `Contexto del hilo:\n\n${t.comments.map((c) => `**@${c.author}**: ${c.body.trim()}`).join("\n\n")}`,
    "Si el código ha cambiado y ya no encaja tal cual, adáptala. No hagas commit ni push.",
  ].join("\n\n");
}

export function draftPrompt({ branch, base, path, template }) {
  return [
    `Redacta el título y la descripción de la pull request de la rama \`${branch}\` contra \`${base}\`.`,
    `Mira qué cambia con \`git log origin/${base}..HEAD\` y \`git diff origin/${base}...HEAD\`.`,
    template ? "Sigue esta plantilla del repo (rellena cada sección y marca solo las casillas que se cumplan):\n\n```markdown\n" + template.trim() + "\n```" : "",
    `Escribe el resultado en \`${path}\` (crea la carpeta si no existe): la primera línea \`# <título>\` y debajo la descripción en Markdown.`,
    "No crees la PR, no hagas commit ni push: el panel recogerá el archivo.",
  ].filter(Boolean).join("\n\n");
}
