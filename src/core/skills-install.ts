import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import matter from "gray-matter";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Installs the skills bundled with Wacon into the user's agent skills folder,
 * so a fresh `npm i -g wacon` leaves the agent already knowing how to drive it.
 * All bundled skills install together — one command, no per-skill hunting.
 */

export interface SkillInstallResult {
  installed: string[];
  target: string;
  skipped: string[];
}

/** Where the bundled skills live (works from src/ and from the flat dist/ bundle). */
export function bundledSkillsDir(): string | null {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const up of ["..", join("..", "..")]) {
    const candidate = join(here, up, "skills");
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/** Default agent skills directory (Claude Code convention), overridable. */
export function defaultSkillsTarget(): string {
  return process.env.WACON_SKILLS_DIR ?? join(homedir(), ".claude", "skills");
}

export function listBundledSkills(): string[] {
  const dir = bundledSkillsDir();
  if (!dir) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isDirectory() && existsSync(join(dir, e.name, "SKILL.md")))
    .map((e) => e.name);
}

export interface SkillMeta {
  name: string | null;
  description: string | null;
  /** `metadata.version` in the frontmatter: the package version the skill ships with. */
  version: string | null;
}

/** Frontmatter of a SKILL.md; null when the file is missing or its YAML does not parse. */
export function readSkillMeta(skillDir: string): SkillMeta | null {
  const file = join(skillDir, "SKILL.md");
  if (!existsSync(file)) return null;
  try {
    // An options object skips gray-matter's cache (results are shared by content otherwise).
    const data = (matter(readFileSync(file, "utf8"), {}).data ?? {}) as Record<string, unknown>;
    const meta = (data.metadata ?? {}) as Record<string, unknown>;
    const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : typeof v === "number" ? String(v) : null);
    return { name: str(data.name), description: str(data.description), version: str(meta.version) };
  } catch {
    return null;
  }
}

export type InstalledSkillState = "ok" | "missing" | "outdated" | "invalid";

export interface InstalledSkill {
  name: string;
  state: InstalledSkillState;
  bundledVersion: string | null;
  installedVersion: string | null;
}

/**
 * Compare what the package ships with what the agent actually has installed.
 * The doctor uses it: an agent running a skill from an older Wacon follows
 * instructions for tools and flags that may no longer exist.
 */
export function inspectInstalledSkills(target = defaultSkillsTarget()): { target: string; bundled: number; skills: InstalledSkill[] } {
  const source = bundledSkillsDir();
  const names = listBundledSkills();
  const skills = names.map((name): InstalledSkill => {
    const bundledVersion = source ? (readSkillMeta(join(source, name))?.version ?? null) : null;
    const dest = join(target, name);
    if (!existsSync(dest)) return { name, state: "missing", bundledVersion, installedVersion: null };
    const meta = readSkillMeta(dest);
    if (!meta || !meta.name || !meta.description) return { name, state: "invalid", bundledVersion, installedVersion: meta?.version ?? null };
    const state = bundledVersion && meta.version !== bundledVersion ? "outdated" : "ok";
    return { name, state, bundledVersion, installedVersion: meta.version };
  });
  return { target, bundled: names.length, skills };
}

/**
 * Copy every bundled skill into the target folder.
 * @param force overwrite existing installs (otherwise they're left untouched,
 *   so a user's local edits to a skill survive upgrades).
 */
export function installSkills(target = defaultSkillsTarget(), force = false): SkillInstallResult {
  const source = bundledSkillsDir();
  const result: SkillInstallResult = { installed: [], target, skipped: [] };
  if (!source) return result;

  mkdirSync(target, { recursive: true });
  for (const name of listBundledSkills()) {
    const dest = join(target, name);
    if (existsSync(dest) && !force) {
      result.skipped.push(name);
      continue;
    }
    cpSync(join(source, name), dest, { recursive: true });
    result.installed.push(name);
  }
  return result;
}
