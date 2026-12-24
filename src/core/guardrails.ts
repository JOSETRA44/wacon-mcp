import type { WaconConfig } from "./config.js";
import type { Store } from "./store.js";
import type { ActiveHours, PersonaDoc, PersonaResolution } from "../memory/persona.js";

export interface SendCheck {
  allowed: boolean;
  reason?: string;
  dryRun: boolean;
}

/** The limits that actually govern sends: config.json tightened by the active persona. */
export interface EffectiveLimits {
  sendRateLimitPerMinute: number;
  maxMessageChars: number | null;
  activeHours: ActiveHours | null;
}

export interface SendContext {
  /**
   * The persona of the tenant this process serves (resolvePersona()). Omitted:
   * only config.json applies, as before personas carried limits.
   */
  persona?: PersonaResolution;
  /** Text about to go out (message, caption, voice note script) for maxMessageChars. */
  text?: string;
  now?: Date;
}

/** A persona can only tighten config.json, never loosen it. */
export function effectiveLimits(config: WaconConfig, persona: PersonaDoc | null | undefined): EffectiveLimits {
  const limits = persona?.limits ?? {};
  return {
    sendRateLimitPerMinute: Math.min(config.sendRateLimitPerMinute, limits.sendRateLimitPerMinute ?? Number.POSITIVE_INFINITY),
    maxMessageChars: limits.maxMessageChars ?? null,
    activeHours: limits.activeHours ?? null,
  };
}

/** Minutes after midnight and "HH:MM" of `now` in `timeZone` (default: the process zone). */
function clockIn(now: Date, timeZone?: string): { minutes: number; text: string } {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now);
  const hour = Number(parts.find((p) => p.type === "hour")?.value ?? 0) % 24;
  const minute = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  return { minutes: hour * 60 + minute, text: `${String(hour).padStart(2, "0")}:${String(minute).padStart(2, "0")}` };
}

const toMinutes = (hhmm: string): number => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/** Is `now` inside the window? start is inclusive, end exclusive; the window may cross midnight. */
export function sendWindow(hours: ActiveHours, now: Date = new Date()): { open: boolean; localTime: string } {
  const { minutes, text } = clockIn(now, hours.timezone);
  const start = toMinutes(hours.start);
  const end = toMinutes(hours.end);
  const open = start < end ? minutes >= start && minutes < end : minutes >= start || minutes < end;
  return { open, localTime: text };
}

/**
 * Every outgoing message passes through here, no matter whether it came from
 * the CLI, an MCP tool, or the internal API. Protects the user's account
 * (WhatsApp bans spammy numbers) and protects contacts from runaway agents.
 * With a persona, also enforces that tenant's own limits, and blocks
 * everything when the persona on disk belongs to another tenant or is broken.
 */
export function checkSend(config: WaconConfig, store: Store, chatJid: string, ctx: SendContext = {}): SendCheck {
  const deny = (reason: string): SendCheck => ({ allowed: false, dryRun: config.dryRun, reason });
  if (ctx.persona?.status === "refused") {
    return deny(`Envíos bloqueados: ${ctx.persona.reason ?? "la persona de este tenant no es válida"}. Corrige persona.md (wacon persona --import).`);
  }
  if (config.blockedChats.includes(chatJid)) {
    return deny(`Chat ${chatJid} is in blockedChats (config.json)`);
  }
  if (config.allowedChats.length > 0 && !config.allowedChats.includes(chatJid)) {
    return deny(`allowedChats is set in config.json and ${chatJid} is not in it`);
  }
  const limits = effectiveLimits(config, ctx.persona?.persona);
  if (limits.activeHours) {
    const window = sendWindow(limits.activeHours, ctx.now ?? new Date());
    if (!window.open) {
      const h = limits.activeHours;
      return deny(
        `Fuera del horario de envío de esta persona (${h.start}–${h.end}${h.timezone ? ` ${h.timezone}` : ""}; ahora son las ${window.localTime}). No envíes ahora: espera al horario o deja la respuesta para después.`
      );
    }
  }
  if (limits.maxMessageChars !== null && ctx.text !== undefined && ctx.text.length > limits.maxMessageChars) {
    return deny(`Mensaje demasiado largo para esta persona (${ctx.text.length} caracteres; máximo ${limits.maxMessageChars}). Acórtalo o divídelo.`);
  }
  const sentLastMinute = store.recentSends(60_000);
  if (sentLastMinute >= limits.sendRateLimitPerMinute) {
    return deny(`Rate limit reached (${limits.sendRateLimitPerMinute}/min). Wait before sending again.`);
  }
  return { allowed: true, dryRun: config.dryRun };
}
