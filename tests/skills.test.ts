import { describe, it, expect } from "vitest";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import matter from "gray-matter";
import { DOCTOR_CHECK_IDS } from "../src/core/doctor.js";

/**
 * The skills ship inside the package and agents follow them literally, so
 * they get the same treatment as code: structure, version and every claim
 * they make about Wacon (doctor ids, tests, files) must hold.
 */
const ROOT = resolve(__dirname, "..");
const SKILLS = join(ROOT, "skills");
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string; files: string[] };
const names = readdirSync(SKILLS, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
const read = (name: string) => matter(readFileSync(join(SKILLS, name, "SKILL.md"), "utf8"), {});

describe("skills incluidas", () => {
  it("vienen las tres: la enrutadora y las dos de trabajo", () => {
    expect(names.sort()).toEqual(["wacon", "wacon-knowledge", "wacon-whatsapp"]);
    expect(pkg.files).toContain("skills");
  });

  it.each(names)("%s cumple el formato de skill (nombre = carpeta, description acotada, cuerpo < 500 líneas)", (name) => {
    const { data, content } = read(name);
    expect(data.name).toBe(name);
    expect(data.name).toMatch(/^[a-z0-9-]{1,64}$/);
    expect(typeof data.description).toBe("string");
    expect((data.description as string).length).toBeGreaterThan(50);
    expect((data.description as string).length).toBeLessThanOrEqual(1024);
    expect(content.split("\n").length).toBeLessThan(500);
  });

  it.each(names)("%s está versionada con el paquete (metadata.version = package.json)", (name) => {
    expect((read(name).data.metadata as { version?: string } | undefined)?.version).toBe(pkg.version);
  });

  it.each(names.filter((n) => n !== "wacon"))("%s remite a la enrutadora y su contrato", (name) => {
    expect(read(name).content).toContain("../wacon/SKILL.md");
  });
});

describe("skill enrutadora /wacon", () => {
  const router = read("wacon").content;

  it("enruta a cada skill de trabajo y a referencias que existen", () => {
    for (const other of names.filter((n) => n !== "wacon")) expect(router).toContain(`../${other}/SKILL.md`);
    const links = [...router.matchAll(/\]\((references\/[^)]+)\)/g)].map((m) => m[1]);
    expect(links.length).toBeGreaterThanOrEqual(2);
    for (const link of links) expect(existsSync(join(SKILLS, "wacon", link)), link).toBe(true);
  });

  it("las referencias enlazan de vuelta y no apuntan a archivos inexistentes", () => {
    for (const file of readdirSync(join(SKILLS, "wacon", "references"))) {
      const text = readFileSync(join(SKILLS, "wacon", "references", file), "utf8");
      expect(text, file).toContain("../SKILL.md");
      for (const m of text.matchAll(/`(deploy\/[\w./-]+|docs\/[\w./-]+)`/g)) {
        expect(existsSync(join(ROOT, m[1])), `${file}: ${m[1]}`).toBe(true);
      }
    }
  });

  // The contract: numbered rules 1..N, each saying how it is verified.
  const section = router.slice(router.indexOf("## Contrato de seguridad"), router.indexOf("## Bucle de trabajo"));
  const rules = section.split(/\n(?=\d+\. \*\*)/).filter((r) => /^\d+\. \*\*/.test(r));

  it("el contrato está numerado sin huecos y cubre lo innegociable", () => {
    expect(rules.length).toBeGreaterThanOrEqual(6);
    rules.forEach((rule, i) => expect(rule.startsWith(`${i + 1}. **`)).toBe(true));
    const text = section.toLowerCase();
    for (const must of ["confirmación", "tenant", "persona", "datos", "límites", "auth/"]) expect(text).toContain(must);
  });

  it("cada regla dice cómo se comprueba, y lo que cita existe", () => {
    for (const rule of rules) {
      const head = rule.slice(0, 60);
      expect(rule, head).toMatch(/Se comprueba:/);
      const how = rule.slice(rule.indexOf("Se comprueba:"));
      const doctorIds = [...how.matchAll(/doctor:\s*((?:`[^`]+`(?:,\s*|\s+y\s+)?)+)/g)].flatMap((m) => [...m[1].matchAll(/`([^`]+)`/g)].map((x) => x[1]));
      const tests = [...how.matchAll(/`(tests\/[\w.-]+\.ts)`/g)].map((m) => m[1]);
      expect(doctorIds.length + tests.length > 0 || /conducta/.test(how), `${head}: sin verificación`).toBe(true);
      for (const id of doctorIds) expect(DOCTOR_CHECK_IDS, `${head}: doctor ${id}`).toContain(id);
      for (const t of tests) expect(existsSync(join(ROOT, t)), `${head}: ${t}`).toBe(true);
    }
  });

  it("el bucle de trabajo empieza por el diagnóstico sin efectos y dice cuándo parar", () => {
    expect(router).toContain("wacon doctor --offline --json");
    expect(router).toMatch(/\*\*Para y pregunta\*\*/);
  });

  it("la referencia del doctor documenta todos los chequeos", () => {
    const ref = readFileSync(join(SKILLS, "wacon", "references", "doctor.md"), "utf8");
    for (const id of DOCTOR_CHECK_IDS) expect(ref, id).toContain(`\`${id}\``);
  });

  it("los comandos wacon que citan las skills existen en la CLI", () => {
    const cli = readFileSync(join(ROOT, "src", "index.ts"), "utf8");
    const commands = new Set([...cli.matchAll(/\.command\("([\w-]+)/g)].map((m) => m[1]));
    const cited = new Set<string>();
    for (const name of names) {
      const dir = join(SKILLS, name);
      const files = [join(dir, "SKILL.md"), ...(existsSync(join(dir, "references")) ? readdirSync(join(dir, "references")).map((f) => join(dir, "references", f)) : [])];
      for (const f of files) for (const m of readFileSync(f, "utf8").matchAll(/`wacon ([a-z][\w-]*)/g)) cited.add(m[1]);
    }
    for (const c of cited) expect(commands, `wacon ${c}`).toContain(c);
    expect(dirname(SKILLS)).toBe(ROOT);
  });
});
