// T04 tour 2 — `npm run create-admin` et les espaces (script réel, tsx, PGlite jetable).
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { users } from "@/server/db/schema";
import { createDatabase } from "@/server/db/unsafe-system";
import { createAuth } from "./better-auth";
import { LoginRateLimiter } from "./login-rate-limit";
import { createAuthService } from "./session";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const TSX = path.join(ROOT, "node_modules/.bin/tsx");
const TIMEOUT = 180_000;

function createAdmin(args: string[], dbUrl: string, input?: string) {
  const r = spawnSync(TSX, ["--conditions=react-server", "scripts/create-admin.ts", ...args], {
    cwd: ROOT,
    env: { ...process.env, NODE_ENV: "development", DATABASE_URL: dbUrl },
    input,
    encoding: "utf8",
    timeout: TIMEOUT,
  });
  return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
}

let dir: string;
let url: string;
beforeEach(() => {
  // Sous-dossier qui n'existe pas encore : le script doit le créer.
  dir = mkdtempSync(path.join(os.tmpdir(), "tevee-qa-t2-"));
  url = `pglite:${path.join(dir, "sous", "base")}`;
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function login(email: string, password: string) {
  const h = createDatabase(url);
  try {
    const service = createAuthService({ db: h.db, auth: createAuth(h.db), limiter: new LoginRateLimiter() });
    const ok = (await service.signIn({ email, password, ip: "192.0.2.1" })).ok;
    const rows = await h.db.select().from(users);
    return { ok, rows };
  } finally {
    await h.close();
  }
}

describe("QA tour 2 : create-admin et les espaces", () => {
  it("invite : e-mail avec espaces et majuscules normalisé ; mot de passe avec espaces internes et autour gardé tel quel", async () => {
    const password = "  mot de passe   avec espaces  ";
    const r = createAdmin([], url, `   Zoe@Tevee.Example.com   \n${password}\n${password}\n`);
    expect(r.code).toBe(0);
    expect(r.out).toContain("zoe@tevee.example.com");
    expect(r.out).not.toContain(password.trim());
    const res = await login("zoe@tevee.example.com", password);
    expect(res.ok).toBe(true);
    expect(res.rows.map((u) => u.email)).toEqual(["zoe@tevee.example.com"]);
    expect((await login("zoe@tevee.example.com", password.trim())).ok).toBe(false);
  }, TIMEOUT * 2);

  it("mot de passe fait d'espaces, ou court entouré d'espaces : refusé (argument ET invite)", async () => {
    const spaces = " ".repeat(20);
    const padded = `      court1      `;
    expect(createAdmin(["--email", "a@tevee.example.com", "--password", spaces], url).code).toBe(1);
    expect(createAdmin(["--email", "a@tevee.example.com", "--password", padded], url).code).toBe(1);
    const viaPrompt = createAdmin([], url, `a@tevee.example.com\n${padded}\n${padded}\n`);
    expect(viaPrompt.code).toBe(1);
    expect(viaPrompt.out).toMatch(/trop faible/);
  }, TIMEOUT * 3);

  it("--name fait d'espaces : nom par défaut ; e-mail fait d'espaces : refusé", async () => {
    expect(createAdmin(["--email", "b@tevee.example.com", "--password", "mot-de-passe-solide-2026", "--name", "    "], url).code).toBe(0);
    const res = await login("b@tevee.example.com", "mot-de-passe-solide-2026");
    expect(res.rows[0]?.name).toBe("Admin Tevee");
    const bad = createAdmin(["--email", "    ", "--password", "mot-de-passe-solide-2026"], url);
    expect(bad.code).toBe(1);
    expect(bad.out).toMatch(/e-mail invalide/i);
  }, TIMEOUT * 3);
});
