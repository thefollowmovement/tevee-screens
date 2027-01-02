// T04 — tests QA des scripts `npm run create-admin` et `npm run db:seed`,
// lancés pour de vrai (tsx) sur une base PGlite jetable.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { auditLog, users } from "@/server/db/schema";
import { createDatabase } from "@/server/db/unsafe-system";
import { DEMO_PASSWORD } from "@/server/db/seed";
import { createAuth } from "./better-auth";
import { LoginRateLimiter } from "./login-rate-limit";
import { createAuthService } from "./session";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const TSX = path.join(ROOT, "node_modules/.bin/tsx");
const TIMEOUT = 180_000;
const STRONG = "mot-de-passe-solide-2026";

function run(script: "create-admin" | "seed", args: string[], env: Record<string, string>, input?: string) {
  const result = spawnSync(TSX, ["--conditions=react-server", `scripts/${script}.ts`, ...args], {
    cwd: ROOT,
    env: { ...process.env, NODE_ENV: "development", ...env },
    input,
    encoding: "utf8",
    timeout: TIMEOUT,
  });
  return { code: result.status, out: `${result.stdout}\n${result.stderr}` };
}

let dir: string;
let url: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), "tevee-qa-scripts-"));
  url = `pglite:${dir}`;
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

async function withDb<T>(fn: (h: ReturnType<typeof createDatabase>) => Promise<T>): Promise<T> {
  const h = createDatabase(url);
  try {
    return await fn(h);
  } finally {
    await h.close();
  }
}

async function canLogin(email: string, password: string): Promise<boolean> {
  return withDb(async (h) => {
    const service = createAuthService({ db: h.db, auth: createAuth(h.db), limiter: new LoginRateLimiter() });
    return (await service.signIn({ email, password, ip: "192.0.2.1" })).ok;
  });
}

describe("QA create-admin (script réel)", () => {
  it.each([
    ["trop court", "court"],
    ["12 caractères identiques", "aaaaaaaaaaaa"],
    ["espaces autour d'un mot court", "   abc123   "],
  ])("mot de passe faible (%s) : refusé, code de sortie 1, mot de passe jamais affiché", (_label, password) => {
    const { code, out } = run("create-admin", ["--email", "a@tevee.example.com", "--password", password], { DATABASE_URL: url });
    expect(code).toBe(1);
    expect(out).toMatch(/Mot de passe trop faible/);
    expect(out).not.toContain(password.trim() || "§");
  }, TIMEOUT);

  it("deux lancements de suite : créé puis « existait déjà », un seul admin, l'ancien mot de passe ne marche plus", async () => {
    const first = run("create-admin", ["--email", "Mehdi@Tevee.example.com", "--password", STRONG, "--name", "Mehdi"], { DATABASE_URL: url });
    expect(first.code).toBe(0);
    expect(first.out).toContain("Compte admin créé pour mehdi@tevee.example.com");
    expect(first.out).not.toContain(STRONG);
    const second = run("create-admin", ["--email", "mehdi@tevee.example.com", "--password", `${STRONG}-bis`], { DATABASE_URL: url });
    expect(second.code).toBe(0);
    expect(second.out).toMatch(/existait déjà/);
    await withDb(async (h) => {
      expect(await h.db.select().from(users)).toHaveLength(1);
      expect((await h.db.select().from(auditLog)).map((r) => r.action)).toEqual(["user.create", "user.password_reset"]);
    });
    expect(await canLogin("mehdi@tevee.example.com", STRONG)).toBe(false);
    expect(await canLogin("mehdi@tevee.example.com", `${STRONG}-bis`)).toBe(true);
  }, TIMEOUT * 2);

  it("e-mail déjà utilisé par un client (après db:seed) : refusé, le compte client reste client", async () => {
    expect(run("seed", [], { DATABASE_URL: url }).code).toBe(0);
    const { code, out } = run(
      "create-admin",
      ["--email", "GERANT@lecomptoir.example.com", "--password", STRONG],
      { DATABASE_URL: url },
    );
    expect(code).toBe(1);
    expect(out).toMatch(/compte client/);
    await withDb(async (h) => {
      const [row] = await h.db.select().from(users).where(eq(users.email, "gerant@lecomptoir.example.com"));
      expect(row).toMatchObject({ role: "client" });
    });
    expect(await canLogin("gerant@lecomptoir.example.com", STRONG)).toBe(false);
    expect(await canLogin("gerant@lecomptoir.example.com", DEMO_PASSWORD)).toBe(true);
  }, TIMEOUT * 2);

  it("invite : confirmation différente → refus, rien n'est créé", async () => {
    const { code, out } = run("create-admin", [], { DATABASE_URL: url }, `x@tevee.example.com\n${STRONG}\n${STRONG}-autre\n`);
    expect(code).toBe(1);
    expect(out).toMatch(/ne correspondent pas/);
    expect(out).not.toContain(STRONG);
  }, TIMEOUT);

  it("invite : le mot de passe tapé (avec espaces autour) est exactement celui qui permet de se connecter", async () => {
    const typed = `  ${STRONG}  `;
    const { code } = run("create-admin", [], { DATABASE_URL: url }, `y@tevee.example.com\n${typed}\n${typed}\n`);
    expect(code).toBe(0);
    expect(await canLogin("y@tevee.example.com", typed)).toBe(true);
  }, TIMEOUT * 2);

  it.each([
    ["create-admin", ["--email", "a@tevee.example.com", "--password", STRONG]],
    ["seed", []],
  ] as const)("garde-fou PostgreSQL (%s) : refusé sans --force-postgres, sans se connecter", (script, args) => {
    const { code, out } = run(script, [...args], { DATABASE_URL: "postgres://qa:qa@127.0.0.1:1/tevee" });
    expect(code).toBe(1);
    expect(out).toMatch(/--force-postgres/);
    expect(out).not.toMatch(/ECONNREFUSED/);
  }, TIMEOUT);
});

describe("QA db:seed puis connexion avec le mot de passe de démo", () => {
  it("les 3 comptes de démo se connectent, chacun vers son accueil ; relancer le seed ne casse rien", async () => {
    const first = run("seed", [], { DATABASE_URL: url });
    expect(first.code).toBe(0);
    expect(first.out).not.toContain(DEMO_PASSWORD);
    expect(run("seed", [], { DATABASE_URL: url }).code).toBe(0);
    await withDb(async (h) => {
      const service = createAuthService({ db: h.db, auth: createAuth(h.db), limiter: new LoginRateLimiter() });
      const homes: Record<string, string | false> = {};
      for (const email of ["admin@example.com", "gerant@lecomptoir.example.com", "contact@boulangerie-martin.example.com"]) {
        const r = await service.signIn({ email, password: DEMO_PASSWORD, ip: "192.0.2.1" });
        homes[email] = r.ok && r.home;
      }
      expect(homes).toEqual({
        "admin@example.com": "/admin",
        "gerant@lecomptoir.example.com": "/ecrans",
        "contact@boulangerie-martin.example.com": "/ecrans",
      });
      expect((await h.db.select().from(users)).length).toBe(3);
    });
  }, TIMEOUT * 2);
});
