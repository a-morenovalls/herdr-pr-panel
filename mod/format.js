// Small pure helpers: times, labels and colors.

export function ago(iso, now = Date.now()) {
  if (!iso) return "";
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return "ahora";
  const m = Math.floor(s / 60);
  if (m < 60) return `hace ${m} min`;
  const h = Math.floor(m / 60);
  if (h < 24) return `hace ${h} h`;
  const d = Math.floor(h / 24);
  if (d < 30) return d === 1 ? "hace 1 día" : `hace ${d} días`;
  const mo = Math.floor(d / 30);
  if (mo < 12) return mo === 1 ? "hace 1 mes" : `hace ${mo} meses`;
  const y = Math.floor(d / 365);
  return y <= 1 ? "hace 1 año" : `hace ${y} años`;
}

export function duration(start, end) {
  if (!start) return "";
  const s = Math.max(0, Math.round(((end ? Date.parse(end) : Date.now()) - Date.parse(start)) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

// A theme color with an alpha (0..1), for tinted backgrounds. Theme colors are #rrggbb.
export function tint(color, alpha) {
  const c = String(color ?? "");
  if (!/^#[0-9a-f]{6}$/i.test(c)) return c;
  return c + Math.round(alpha * 255).toString(16).padStart(2, "0");
}

export const REVIEW_DECISION = {
  APPROVED: ["Aprobada", "success"],
  CHANGES_REQUESTED: ["Cambios solicitados", "failure"],
  REVIEW_REQUIRED: ["Revisión requerida", "pending"],
};

export const REVIEW_STATE = {
  APPROVED: ["✓", "Aprobó", "success"],
  CHANGES_REQUESTED: ["✗", "Pidió cambios", "failure"],
  COMMENTED: ["💬", "Comentó", "neutral"],
  DISMISSED: ["–", "Descartada", "neutral"],
};

export const MERGE_STATE = {
  CLEAN: ["Lista para merge", "success"],
  HAS_HOOKS: ["Lista para merge (con hooks)", "success"],
  UNSTABLE: ["Mergeable con checks fallando", "pending"],
  BLOCKED: ["Bloqueada por reglas de la rama", "failure"],
  BEHIND: ["Desactualizada respecto a la base", "pending"],
  DIRTY: ["Tiene conflictos", "failure"],
  DRAFT: ["Borrador", "neutral"],
  UNKNOWN: ["Calculando…", "neutral"],
};

export const CHECK_ICON = { success: "✓", failure: "✗", pending: "●", cancelled: "⊘", neutral: "○", skipped: "↷" };
export const CHECK_LABEL = {
  success: "correctos", failure: "fallando", pending: "en curso", cancelled: "cancelados", neutral: "neutros", skipped: "omitidos",
};

export function prState(pr) {
  if (pr.state === "MERGED") return ["Merged", "merged"];
  if (pr.state === "CLOSED") return ["Cerrada", "failure"];
  if (pr.draft) return ["Borrador", "neutral"];
  return ["Abierta", "success"];
}

// Status word → theme color.
export function color(t, status) {
  return ({
    success: t.ansi2, failure: t.ansi1, pending: t.ansi3, cancelled: t.dim, neutral: t.muted, skipped: t.dim, merged: t.ansi5,
  })[status] ?? t.muted;
}
