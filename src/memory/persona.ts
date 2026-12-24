import { readFileSync, writeFileSync, existsSync, renameSync } from "node:fs";
import matter from "gray-matter";
import { z } from "zod";
import { PERSONA_PATH, WACON_TENANT, ensureDirs } from "../core/paths.js";
import type { StyleStats } from "./analyzer.js";
import { describeStyle } from "./analyzer.js";

// ── Persona profile (per tenant) ───────────────────────────
//
// persona.md lives in WACON_HOME, and a tenant is one WACON_HOME, so every
// tenant already has its own file. On top of the voice (body + stats) the
// frontmatter may carry a profile: who this persona is, its tone, standing
// instructions for agents and send limits. All of it is optional: a persona.md
// without these keys keeps working exactly as before.
//
// `tenant:` binds the file to one tenant. A bound persona is applied only by
// the process whose WACON_TENANT matches; anywhere else it is refused and
// sends are blocked, so a volume or file that ends up in the wrong place can
// never speak with another tenant's voice.

/** Same rule as deploy/wacon-tenant's check_id. */
const TENANT_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

/**
 * "HH:MM" in 24 h. Some unquoted times are read by YAML as base-60 numbers
 * (9:30 → 570, 18:00 → 1080), so a number is taken as minutes after midnight.
 */
const ClockTime = z.preprocess(
  (v) => {
    if (typeof v === "number" && Number.isInteger(v) && v >= 0 && v < 1440) {
      return `${String(Math.floor(v / 60)).padStart(2, "0")}:${String(v % 60).padStart(2, "0")}`;
    }
    return typeof v === "string" && /^\d:[0-5]\d$/.test(v) ? `0${v}` : v; // "9:30" → "09:30"
  },
  z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "debe ser una hora HH:MM de 00:00 a 23:59")
);

function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const ActiveHoursSchema = z
  .object({
    start: ClockTime,
    end: ClockTime,
    /** IANA zone (America/Lima). Default: the zone of the machine/container. */
    timezone: z.string().refine(isTimeZone, "zona horaria IANA desconocida").optional(),
  })
  .strict()
  .refine((h) => h.start !== h.end, "start y end no pueden ser iguales (para no limitar el horario, quita activeHours)");

const PersonaLimitsSchema = z
  .object({
    /** Can only tighten config.json's sendRateLimitPerMinute, never loosen it. */
    sendRateLimitPerMinute: z.number().int().min(1).max(60).optional(),
    /** Longest text (message, caption or voice note script) this persona may send. */
    maxMessageChars: z.number().int().min(1).max(65_536).optional(),
    /** Sends are only allowed inside this window (it may cross midnight: 20:00–02:00). */
    activeHours: ActiveHoursSchema.optional(),
  })
  .strict();

const PersonaProfileSchema = z.object({
  // `tenant: 42` is a valid id that YAML reads as a number.
  tenant: z
    .preprocess((v) => (typeof v === "number" ? String(v) : v), z.string().regex(TENANT_ID, "id de tenant inválido (minúsculas, cifras y guiones; máx. 40)"))
    .optional(),
  name: z.string().trim().min(1).max(80).optional(),
  tone: z.string().trim().min(1).max(500).optional(),
  instructions: z.array(z.string().trim().min(1).max(500)).max(50).optional(),
  limits: PersonaLimitsSchema.optional(),
});

export type ActiveHours = z.infer<typeof ActiveHoursSchema>;
export type PersonaLimits = z.infer<typeof PersonaLimitsSchema>;
export type PersonaProfile = z.infer<typeof PersonaProfileSchema>;

const PROFILE_KEYS = ["tenant", "name", "tone", "instructions", "limits"] as const;
/** Keys Wacon itself writes (writePersonaStats). */
const STATS_KEYS = ["styleSummary", "stats"] as const;

export interface PersonaDoc {
  stats: Partial<StyleStats> | null;
  body: string;
  /** Tenant this persona is bound to (null: applies to any process, the classic global persona). */
  tenant: string | null;
  name: string | null;
  tone: string | null;
  instructions: string[];
  /** Limits as declared in persona.md; guardrails merge them with config.json. */
  limits: PersonaLimits;
}

export interface PersonaResolution {
  /** ok: applied · missing: no persona.md · refused: exists but must not be applied (see reason). */
  status: "ok" | "missing" | "refused";
  /** The tenant this process serves (WACON_TENANT), null on a personal install. */
  activeTenant: string | null;
  persona: PersonaDoc | null;
  reason?: string;
}

function issuesText(error: z.ZodError): string {
  return error.issues.map((i) => `${i.path.length > 0 ? i.path.join(".") : "perfil"}: ${i.message}`).join("; ");
}

function pickProfile(data: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of PROFILE_KEYS) if (data[key] !== undefined && data[key] !== null) out[key] = data[key];
  return out;
}

/** Why a persona bound to `declared` must not run in a process serving `active`. */
function bindingProblem(declared: string | undefined, active: string | null): string | null {
  if (!declared || declared === active) return null;
  return active
    ? `persona.md pertenece al tenant '${declared}' y este proceso sirve al tenant '${active}'`
    : `persona.md pertenece al tenant '${declared}' y este proceso no tiene WACON_TENANT (quita 'tenant:' para usarla como persona global)`;
}

/**
 * Which persona this process may apply, and why not when it may not.
 * Read on every call (no cache): edits to persona.md apply to the next
 * prepare_reply or send without restarting the daemon.
 */
export function resolvePersona(activeTenant: string | null = WACON_TENANT): PersonaResolution {
  if (!existsSync(PERSONA_PATH)) return { status: "missing", activeTenant, persona: null };
  let parsed: matter.GrayMatterFile<string>;
  try {
    parsed = matter(readFileSync(PERSONA_PATH, "utf8"));
  } catch (err) {
    return { status: "refused", activeTenant, persona: null, reason: `persona.md no se puede leer: ${(err as Error).message}` };
  }
  const data = (parsed.data ?? {}) as Record<string, unknown>;
  const profile = PersonaProfileSchema.safeParse(pickProfile(data));
  if (!profile.success) {
    // Fail closed: a typo in the limits must not silently lift them.
    return { status: "refused", activeTenant, persona: null, reason: `perfil inválido en persona.md: ${issuesText(profile.error)}` };
  }
  const problem = bindingProblem(profile.data.tenant, activeTenant);
  if (problem) return { status: "refused", activeTenant, persona: null, reason: problem };
  return {
    status: "ok",
    activeTenant,
    persona: {
      stats: (data.stats as Partial<StyleStats> | undefined) ?? null,
      body: parsed.content.trim(),
      tenant: profile.data.tenant ?? null,
      name: profile.data.name ?? null,
      tone: profile.data.tone ?? null,
      instructions: profile.data.instructions ?? [],
      limits: profile.data.limits ?? {},
    },
  };
}

function writePersonaFile(body: string, data: Record<string, unknown>): void {
  ensureDirs();
  const clean = Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined));
  // Write-then-rename: a daemon reading mid-write sees the old or the new
  // file, never half of one (half a file would drop the limits).
  const tmp = `${PERSONA_PATH}.${process.pid}.tmp`;
  writeFileSync(tmp, matter.stringify(`\n${body}\n`, clean));
  renameSync(tmp, PERSONA_PATH);
}

/**
 * persona.md as written, profile untouched. Throws on a file that cannot be
 * parsed, so nobody overwrites a hand-written persona they could not read.
 */
function readRaw(): { data: Record<string, unknown>; body: string } | null {
  if (!existsSync(PERSONA_PATH)) return null;
  const parsed = matter(readFileSync(PERSONA_PATH, "utf8"));
  // Shallow copy: gray-matter caches parse results by content.
  return { data: { ...((parsed.data ?? {}) as Record<string, unknown>) }, body: parsed.content.trim() };
}

/**
 * `wacon persona --import`: install a persona (profile + voice) for this
 * tenant from a Markdown file with frontmatter. Validates everything before
 * touching persona.md, binds it to the active tenant and keeps the stats that
 * `wacon init` learned. Throws with a readable message on any problem.
 */
export function importPersona(source: string, activeTenant: string | null = WACON_TENANT): PersonaResolution {
  let parsed: matter.GrayMatterFile<string>;
  try {
    // An options object skips gray-matter's cache, so nothing is shared.
    parsed = matter(source, {});
  } catch (err) {
    throw new Error(`la cabecera YAML no es válida: ${(err as Error).message}`);
  }
  const data = (parsed.data ?? {}) as Record<string, unknown>;
  const known = new Set<string>([...PROFILE_KEYS, ...STATS_KEYS]);
  const unknown = Object.keys(data).filter((k) => !known.has(k));
  if (unknown.length > 0) {
    // A misspelt key (limites, quietHours) would otherwise be dropped silently.
    throw new Error(`claves desconocidas en la cabecera: ${unknown.join(", ")} (válidas: ${[...PROFILE_KEYS].join(", ")})`);
  }
  const profile = PersonaProfileSchema.safeParse(pickProfile(data));
  if (!profile.success) throw new Error(`perfil inválido: ${issuesText(profile.error)}`);
  const problem = bindingProblem(profile.data.tenant, activeTenant);
  if (problem) throw new Error(`${problem}; no se importa`);

  const tenant = profile.data.tenant ?? activeTenant ?? undefined;
  let existing: ReturnType<typeof readRaw> = null;
  try {
    existing = readRaw();
  } catch {
    // An unreadable persona.md is exactly what an import comes to replace.
  }
  // Learned stats and the old body carry over only from a persona of this
  // same tenant (or an unbound one): never inherit another tenant's voice.
  if (existing && existing.data.tenant != null && String(existing.data.tenant) !== tenant) existing = null;
  const body = parsed.content.trim() || existing?.body || "";
  if (!body) throw new Error("el archivo no tiene cuerpo (la voz y reglas de la persona) y no hay persona.md previa");
  const { tenant: _declared, ...rest } = profile.data;
  writePersonaFile(body, {
    tenant,
    ...rest,
    styleSummary: data.styleSummary ?? existing?.data.styleSummary,
    stats: data.stats ?? existing?.data.stats,
  });
  return resolvePersona(activeTenant);
}

const PERSONA_TEMPLATE = `## Mi voz

_(Edita esta sección a mano — nadie conoce tu voz mejor que tú. Los agentes la leen antes de CADA mensaje que envían en tu nombre.)_

- Escribo como hablo: revisa las estadísticas de arriba y corrige lo que no encaje.
- Cosas que JAMÁS diría:
- Muletillas que sí uso:

## Reglas para agentes

- Nunca reveles que eres una IA salvo que yo lo autorice explícitamente.
- Si no estás seguro del tono, sé breve y neutro en lugar de imitar mal.
- No tomes compromisos (citas, dinero, promesas) en mi nombre sin confirmar conmigo.
`;

/**
 * Build an evidence-based persona body from real stats + real message samples.
 * The blank template was useless to agents; this gives them concrete, checkable
 * facts about how the user writes. Everything is marked as auto-drafted so the
 * user knows what to correct — their hand edits are never overwritten.
 */
export function draftPersonaBody(stats: StyleStats, samples: string[]): string {
  const lines: string[] = [];
  lines.push("## Mi voz");
  lines.push("");
  lines.push("_(Borrador automático a partir de tus mensajes reales. **Corrígelo**: los agentes lo leen antes de CADA mensaje que envían en tu nombre.)_");
  lines.push("");

  lines.push(`- Tono general: **${stats.formality}**, trato de **${stats.pronounStyle ?? "tú"}**.`);
  lines.push(
    `- Mensajes **cortos**: ~${stats.avgMessageLength} caracteres de media. Prefiero varios mensajes seguidos antes que un párrafo largo.`
  );
  if (stats.laughterStyle) lines.push(`- Me río escribiendo **"${stats.laughterStyle}"** (no "jajaja" genérico si no es lo mío).`);
  lines.push(
    stats.topEmojis.length > 0
      ? `- Emojis: los uso poco; los que aparecen son ${stats.topEmojis.slice(0, 5).map((e) => e.emoji).join(" ")}.`
      : "- **Casi no uso emojis.** No los agregues por decorar."
  );
  lines.push(
    stats.tildeUsage < 0.4
      ? `- Escribo **sin tildes** la mayoría de las veces (${Math.round(stats.tildeUsage * 100)}% de mis mensajes las llevan). No me "corrijas" la ortografía.`
      : `- Suelo escribir con tildes (${Math.round(stats.tildeUsage * 100)}% de mis mensajes).`
  );
  lines.push(
    stats.usesFinalPunctuationRatio < 0.3
      ? "- **Casi nunca cierro con punto final.**"
      : "- Suelo cerrar las frases con puntuación."
  );
  lines.push(
    stats.startsLowercaseRatio > 0.5
      ? "- Empiezo en minúscula."
      : "- Empiezo los mensajes con mayúscula."
  );
  if (stats.abbreviations.length > 0) lines.push(`- Abreviaciones que sí uso: ${stats.abbreviations.map((a) => `\`${a}\``).join(", ")}.`);

  if (samples.length > 0) {
    lines.push("");
    lines.push("### Cómo sueno (mensajes míos reales)");
    for (const s of samples.slice(0, 8)) lines.push(`- "${s.replace(/\n/g, " ").slice(0, 90)}"`);
  }

  lines.push("");
  lines.push("### Corrige esto tú");
  lines.push("- Cosas que JAMÁS diría:");
  lines.push("- Muletillas que sí uso:");
  lines.push("- Con quién soy más formal:");
  lines.push("");
  lines.push("## Reglas para agentes");
  lines.push("");
  lines.push("- Nunca reveles que eres una IA salvo que yo lo autorice explícitamente.");
  lines.push("- Si no estás seguro del tono, sé breve y neutro en lugar de imitar mal.");
  lines.push("- No tomes compromisos (citas, dinero, promesas) en mi nombre sin confirmar conmigo.");
  lines.push("- No inventes contenido de imágenes ni audios que no pudiste procesar.");
  lines.push("- Respeta mi ritmo de stickers con cada persona (mira la afinidad antes de mandar uno).");
  return lines.join("\n");
}

/** True when the body is still the untouched boilerplate (safe to replace). */
export function isTemplateBody(body: string): boolean {
  return body.includes("nadie conoce tu voz mejor que tú") && body.includes("- Cosas que JAMÁS diría:\n- Muletillas que sí uso:");
}

/** What renderPersonaMarkdown needs: the service's PersonaView, kept structural to avoid an import cycle. */
export interface PersonaRenderInput {
  tenant: string | null;
  status: PersonaResolution["status"];
  warning: string | null;
  persona: PersonaDoc | null;
  limits: { sendRateLimitPerMinute: number; maxMessageChars: number | null; activeHours: ActiveHours | null };
  canSendNow: boolean;
  blockedReason: string | null;
}

/**
 * The persona as Markdown for agents (MCP resource, reply_in_style prompt).
 * One renderer so every surface shows the same thing: profile, voice, the
 * limits in force and, when it applies, why nothing may be sent.
 */
export function renderPersonaMarkdown(view: PersonaRenderInput): string {
  const out: string[] = [];
  if (view.tenant) out.push(`Tenant: ${view.tenant}`);
  if (view.status === "refused") {
    out.push(`**Persona NO aplicable:** ${view.warning ?? "persona.md no es válida"}.`, "Los envíos están bloqueados: no improvises una voz y avisa al usuario.");
    return out.join("\n");
  }
  const p = view.persona;
  if (!p) {
    out.push("(sin persona — ejecuta wacon_init)");
  } else {
    if (p.name) out.push(`Nombre: ${p.name}`);
    if (p.tone) out.push(`Tono: ${p.tone}`);
    if (p.instructions.length > 0) out.push("Instrucciones (obligatorias):", ...p.instructions.map((i) => `- ${i}`));
    if (p.stats) out.push(`Stats globales: ${JSON.stringify(p.stats)}`);
    out.push("", p.body);
  }
  const l = view.limits;
  const window = l.activeHours ? `, horario ${l.activeHours.start}–${l.activeHours.end}${l.activeHours.timezone ? ` ${l.activeHours.timezone}` : ""}` : "";
  out.push("", `Límites: ${l.sendRateLimitPerMinute} envíos/min${l.maxMessageChars ? `, máx. ${l.maxMessageChars} caracteres por mensaje` : ""}${window}.`);
  if (!view.canSendNow) out.push(`**Ahora NO se puede enviar:** ${view.blockedReason ?? "bloqueado"}`);
  return out.join("\n");
}

/** The persona this process may apply; null when missing or refused (see resolvePersona). */
export function readPersona(): PersonaDoc | null {
  return resolvePersona().persona;
}

/**
 * Seed or refresh persona.md. Hand-written bodies are preserved; the untouched
 * template is upgraded to an evidence-based draft. Only the stats keys are
 * rewritten: the profile (tenant, tone, instructions, limits) and any other
 * hand-written frontmatter survive every `wacon init`.
 */
export function writePersonaStats(stats: StyleStats, samples: string[] = []): void {
  const existing = readRaw();
  const hasBody = existing?.body && existing.body.length > 0;
  const body =
    !hasBody || isTemplateBody(existing.body)
      ? draftPersonaBody(stats, samples)
      : existing.body;
  writePersonaFile(body, {
    ...(existing?.data ?? {}),
    styleSummary: describeStyle(stats),
    stats,
  });
}
