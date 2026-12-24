import { describe, it, expect, beforeEach, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * deploy/wacon-tenant drives Docker; here `docker` is a stub on PATH that
 * records every call, so what is checked is exactly what the operator's
 * Docker would be asked to do. The real containers are exercised by the
 * tenant-packaging workflow (deploy/e2e-tenants.sh).
 */
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SCRIPT = join(ROOT, "deploy", "wacon-tenant");
const COMPOSE = join(ROOT, "deploy", "tenant", "compose.yaml");
const work = mkdtempSync(join(tmpdir(), "wacon-tenants-"));
const bin = join(work, "bin");
const log = join(work, "docker.log");
const registry = join(work, "tenants");

mkdirSync(bin, { recursive: true });
writeFileSync(
  join(bin, "docker"),
  `#!/usr/bin/env bash
echo "$*" >> "${log}"
case "$1" in
  inspect) echo "\${FAKE_HEALTH:-running healthy}" ;;
  exec)
    # exec -i <contenedor> ...: guarda lo que se le envía por stdin, por contenedor.
    if [[ "$2" == "-i" ]]; then
      cat > "${log}.stdin.$3"
      if [[ -n "\${FAKE_EXEC_FAIL:-}" ]]; then echo "error: rechazada" >&2; exit 1; fi
    fi
    echo '{"healthy":true,"state":"waiting_qr","needsLink":true}' ;;
esac
exit 0
`
);
chmodSync(join(bin, "docker"), 0o755);

function tenant(...args: string[]) {
  return tenantWith({}, ...args);
}
function tenantWith(extra: Record<string, string>, ...args: string[]) {
  const r = spawnSync("bash", [SCRIPT, ...args], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, WACON_TENANTS_DIR: registry, WACON_PORT_BASE: "19000", ...extra },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
/** What `docker exec -i wacon-<id>` received on stdin (null: nothing was sent to it). */
const sentTo = (id: string) => (existsSync(`${log}.stdin.wacon-${id}`) ? readFileSync(`${log}.stdin.wacon-${id}`, "utf8") : null);
const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : []);
const envOf = (id: string) => readFileSync(join(registry, id, "tenant.env"), "utf8");
const portOf = (id: string) => Number(/^WACON_TENANT_PORT=(\d+)$/m.exec(envOf(id))![1]);
const composeCall = (id: string, rest: string) => `compose -f ${COMPOSE} --env-file ${join(registry, id, "tenant.env")} -p wacon-${id} ${rest}`;

afterAll(() => rmSync(work, { recursive: true, force: true }));

describe.skipIf(process.platform === "win32")("wacon-tenant (provisioning)", () => {
  beforeEach(() => {
    rmSync(registry, { recursive: true, force: true });
    rmSync(log, { force: true });
    for (const f of readdirSync(work)) if (f.startsWith("docker.log.stdin.")) rmSync(join(work, f), { force: true });
  });

  it("create registra el tenant con puerto único y lo arranca como proyecto propio", () => {
    expect(tenant("create", "ana").code).toBe(0);
    expect(tenant("create", "beto").code).toBe(0);

    expect(portOf("ana")).toBe(19000);
    expect(portOf("beto")).toBe(19001);
    expect(envOf("ana")).toMatch(/^WACON_TENANT=ana$/m);
    expect(envOf("ana")).toMatch(/^WACON_MEMORY=512m$/m);
    expect(statSync(join(registry, "ana", "tenant.env")).mode & 0o077).toBe(0);
    expect(calls()).toEqual([composeCall("ana", "up -d"), composeCall("beto", "up -d")]);
  });

  it("los límites del entorno quedan fijados en el tenant.env", () => {
    const r = spawnSync("bash", [SCRIPT, "create", "carla", "--no-start"], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, WACON_TENANTS_DIR: registry, WACON_MEMORY: "1g", WACON_CPUS: "1" },
    });
    expect(r.status).toBe(0);
    expect(envOf("carla")).toMatch(/^WACON_MEMORY=1g$/m);
    expect(envOf("carla")).toMatch(/^WACON_CPUS=1$/m);
    expect(calls()).toEqual([]); // --no-start
  });

  it("rechaza ids inseguros, duplicados y puertos ya usados sin tocar Docker", () => {
    tenant("create", "ana");
    rmSync(log, { force: true });
    for (const bad of ["../x", "Ana", "-a", "a_b", "", "a".repeat(41)]) {
      const r = tenant("create", bad);
      expect(r.code, bad).not.toBe(0);
    }
    expect(tenant("create", "ana").err).toMatch(/ya existe/);
    expect(tenant("create", "otro", "--port", "19000").err).toMatch(/ya lo usa otro tenant/);
    expect(tenant("create", "otro", "--port", "99999").err).toMatch(/puerto inválido/);
    expect(existsSync(join(registry, "otro"))).toBe(false);
    expect(calls()).toEqual([]);
  });

  it("delete exige --yes y solo borra el proyecto, volumen y registro de ese tenant", () => {
    tenant("create", "ana");
    tenant("create", "beto");
    rmSync(log, { force: true });

    const refused = tenant("delete", "ana");
    expect(refused.code).not.toBe(0);
    expect(refused.err).toMatch(/--yes/);
    expect(calls()).toEqual([]);

    expect(tenant("delete", "ana", "--yes").code).toBe(0);
    expect(calls()).toEqual([composeCall("ana", "down -v --remove-orphans")]);
    expect(existsSync(join(registry, "ana"))).toBe(false);
    expect(portOf("beto")).toBe(19001);

    // The freed port is reused; the survivor keeps its own.
    tenant("create", "carla", "--no-start");
    expect(portOf("carla")).toBe(19000);
    expect(tenant("list").out.trim().split("\n").sort()).toEqual(["beto", "carla"]);
  });

  it("órdenes sobre un tenant inexistente fallan con un mensaje claro", () => {
    for (const cmd of ["start", "stop", "status", "token", "delete"]) {
      const r = tenant(cmd, "nadie");
      expect(r.code, cmd).not.toBe(0);
      expect(r.err, cmd).toMatch(/no existe el tenant 'nadie'/);
    }
  });

  it("wait vuelve cuando el contenedor está sano y falla si no llega a estarlo", () => {
    tenant("create", "ana", "--no-start");
    expect(tenant("wait", "ana", "4").code).toBe(0);
    const r = spawnSync("bash", [SCRIPT, "wait", "ana", "2"], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, WACON_TENANTS_DIR: registry, FAKE_HEALTH: "running unhealthy" },
    });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(/no está sano/);
  });

  it("status muestra todos los tenants con su puerto y salud, o el detalle de uno", () => {
    tenant("create", "ana", "--no-start");
    tenant("create", "beto", "--no-start");
    const all = tenant("status").out;
    expect(all).toMatch(/^ana\s+19000\s+running\s+healthy$/m);
    expect(all).toMatch(/^beto\s+19001\s+running\s+healthy$/m);
    const one = tenant("status", "beto").out;
    expect(one).toMatch(/puerto:\s+19001/);
    expect(one).toMatch(/"needsLink":true/);
  });

  describe("persona por tenant", () => {
    const personaFile = (name: string, content: string) => {
      const p = join(work, name);
      writeFileSync(p, content);
      return p;
    };
    const personaAna = () => personaFile("ana.md", "---\ntenant: ana\nname: Ana\ninstructions:\n  - MARCA-ANA\n---\nVOZ-ANA\n");
    const personaLibre = () => personaFile("libre.md", "---\nname: Beto\ninstructions:\n  - MARCA-BETO\n---\nVOZ-BETO\n");
    const exec = (id: string) => `exec -i wacon-${id} wacon persona --import -`;

    it("create --persona la envía solo al contenedor de ese tenant y guarda la copia", () => {
      const ana = personaAna();
      const beto = personaLibre();
      expect(tenant("create", "ana", "--persona", ana).code).toBe(0);
      expect(tenant("create", "beto", "--persona", beto).code).toBe(0);

      expect(calls()).toEqual([composeCall("ana", "up -d"), exec("ana"), composeCall("beto", "up -d"), exec("beto")]);
      expect(sentTo("ana")).toBe(readFileSync(ana, "utf8"));
      expect(sentTo("beto")).toBe(readFileSync(beto, "utf8"));
      expect(sentTo("ana")).not.toContain("MARCA-BETO");
      expect(sentTo("beto")).not.toContain("MARCA-ANA");

      expect(readFileSync(join(registry, "ana", "persona.md"), "utf8")).toContain("VOZ-ANA");
      expect(statSync(join(registry, "ana", "persona.md")).mode & 0o077).toBe(0);
      expect(existsSync(join(registry, "ana", "persona.pending"))).toBe(false);
    });

    it("una persona que declara otro tenant se rechaza sin crear nada ni tocar Docker", () => {
      const r = tenant("create", "beto", "--persona", personaAna());
      expect(r.code).not.toBe(0);
      expect(r.err).toMatch(/declara 'tenant: ana' y no es del tenant 'beto'/);
      expect(existsSync(join(registry, "beto"))).toBe(false);

      expect(tenant("create", "beto", "--persona", join(work, "no-existe.md")).err).toMatch(/no puedo leer/);
      expect(tenant("create", "beto", "--persona").err).toMatch(/--persona necesita un archivo/);
      expect(calls()).toEqual([]);

      tenant("create", "beto", "--no-start");
      const again = tenant("persona", "beto", personaAna());
      expect(again.code).not.toBe(0);
      expect(calls()).toEqual([]);
      expect(sentTo("beto")).toBeNull();
    });

    it("con --no-start la persona queda pendiente y se instala en el primer start", () => {
      expect(tenant("create", "ana", "--no-start", "--persona", personaAna()).code).toBe(0);
      expect(calls()).toEqual([]);
      expect(existsSync(join(registry, "ana", "persona.pending"))).toBe(true);

      expect(tenant("start", "ana").code).toBe(0);
      expect(calls()).toEqual([composeCall("ana", "up -d"), exec("ana")]);
      expect(sentTo("ana")).toContain("VOZ-ANA");
      expect(existsSync(join(registry, "ana", "persona.pending"))).toBe(false);

      // Later starts do not push it again (the volume already has it).
      rmSync(log, { force: true });
      tenant("start", "ana");
      expect(calls()).toEqual([composeCall("ana", "up -d")]);
    });

    it("persona <id> <archivo> la instala en un tenant en marcha; si está parado, al arrancar", () => {
      tenant("create", "beto", "--no-start");
      expect(tenant("persona", "beto", personaLibre()).code).toBe(0);
      expect(calls()).toEqual([`inspect -f {{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}-{{end}} wacon-beto`, exec("beto")]);
      expect(readFileSync(join(registry, "beto", "persona.md"), "utf8")).toContain("VOZ-BETO");

      rmSync(log, { force: true });
      const stopped = tenantWith({ FAKE_HEALTH: "ausente -" }, "persona", "beto", personaLibre());
      expect(stopped.code).toBe(0);
      expect(stopped.out).toMatch(/se instalará al arrancarlo/);
      expect(calls().filter((c) => c.startsWith("exec"))).toEqual([]);
      expect(existsSync(join(registry, "beto", "persona.pending"))).toBe(true);
    });

    it("si el contenedor rechaza la persona, falla y no la guarda en el registro", () => {
      tenant("create", "beto", "--no-start");
      const r = tenantWith({ FAKE_EXEC_FAIL: "1" }, "persona", "beto", personaLibre());
      expect(r.code).not.toBe(0);
      expect(r.err).toMatch(/rechazó la persona/);
      expect(existsSync(join(registry, "beto", "persona.md"))).toBe(false);
    });

    it("persona <id> sin archivo muestra la persona desde el contenedor de ese tenant", () => {
      tenant("create", "ana", "--no-start");
      expect(tenant("persona", "ana").code).toBe(0);
      expect(calls()).toEqual(["exec wacon-ana wacon persona"]);
    });
  });
});

describe("plantilla por tenant", () => {
  const compose = readFileSync(COMPOSE, "utf8");
  const dockerfile = readFileSync(join(ROOT, "Dockerfile"), "utf8");

  it("aísla cada tenant: proyecto, contenedor, puerto y volumen propios", () => {
    expect(compose).toMatch(/^name: wacon-\$\{WACON_TENANT:\?/m);
    expect(compose).toMatch(/container_name: wacon-\$\{WACON_TENANT\}/);
    expect(compose).toContain('"${WACON_BIND_ADDR:-127.0.0.1}:${WACON_TENANT_PORT:?falta WACON_TENANT_PORT}:8317"');
    expect(compose).toMatch(/- data:\/data/);
  });

  it("reinicia sola, tiene healthcheck real y límites de CPU, memoria, procesos, /tmp y logs", () => {
    for (const needle of [
      "restart: unless-stopped",
      "/app/deploy/healthcheck.mjs",
      "cpus: ${WACON_CPUS:-0.5}",
      "mem_limit: ${WACON_MEMORY:-512m}",
      "pids_limit: ${WACON_PIDS:-256}",
      "/tmp:size=${WACON_TMP_SIZE:-256m}",
      "max-size: ${WACON_LOG_SIZE:-10m}",
      "read_only: true",
    ]) {
      expect(compose, needle).toContain(needle);
    }
  });

  it("la imagen guarda el estado en /data, escucha para el puerto publicado y no corre como root", () => {
    expect(dockerfile).toMatch(/WACON_HOME=\/data/);
    expect(dockerfile).toMatch(/WACON_BIND_HOST=0\.0\.0\.0/);
    expect(dockerfile).toMatch(/^USER node$/m);
    expect(dockerfile).toMatch(/^HEALTHCHECK .*/m);
  });
});
