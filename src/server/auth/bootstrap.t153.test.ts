// T153 : `npm run create-admin` refuse une adresse avec laquelle on ne
// pourrait pas se connecter (même règle que `parseUserEmail` / `isLoginEmail`).
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { accounts, auditLog, users } from "@/server/db/schema";
import { createDatabase, type DatabaseHandle } from "@/server/db/unsafe-system";
import { createAuth } from "./better-auth";
import { ADMIN_EMAIL_REFUSED, upsertAdmin, validateAdminInput } from "./bootstrap";
import { isLoginEmail } from "./email-format";
import { ValidationError } from "./errors";
import { LoginRateLimiter } from "./login-rate-limit";
import { createAuthService } from "./session";

const PASSWORD = "un-mot-de-passe-solide";

const REFUSED = [
  ["accent", "élodie@comptoir.example.com"],
  ["accent dans le domaine", "elodie@café.example.com"],
  ["espace invisible U+200B collé", "elodie@comptoir.example.com\u200b"],
  ["espace invisible U+200B au milieu", "elo\u200bdie@comptoir.example.com"],
  ["deux points de suite", "elodie..martin@comptoir.example.com"],
  ["chevrons", "<elodie@comptoir.example.com>"],
] as const;

/** Adresse acceptée par create-admin (normalisée), ou null si refusée. */
function adminAccepts(email: string): string | null {
  try {
    return validateAdminInput({ email, password: PASSWORD });
  } catch (error) {
    if (error instanceof ValidationError) return null;
    throw error;
  }
}

describe("T153 — validateAdminInput suit la règle de la connexion", () => {
  it.each(REFUSED)("refuse l'adresse (%s) avec un message clair", (_label, email) => {
    expect(() => validateAdminInput({ email, password: PASSWORD })).toThrow(new ValidationError(ADMIN_EMAIL_REFUSED));
  });

  it("le message dit qu'on ne pourrait pas se connecter et donne un exemple valide", () => {
    expect(ADMIN_EMAIL_REFUSED).toMatch(/e-mail invalide/i);
    expect(ADMIN_EMAIL_REFUSED).toContain("on ne pourrait pas se connecter");
    const example = /par exemple (\S+@\S+?)\.?$/.exec(ADMIN_EMAIL_REFUSED)?.[1];
    expect(example).toBeDefined();
    expect(adminAccepts(example!)).toBe(example);
  });

  it("espaces autour et majuscules : acceptée et nettoyée", () => {
    expect(validateAdminInput({ email: "   Mehdi.Admin@Tevee.Example.COM \t", password: PASSWORD })).toBe(
      "mehdi.admin@tevee.example.com",
    );
  });

  it("le mot de passe faible reste refusé avec une adresse valide", () => {
    expect(() => validateAdminInput({ email: "a@tevee.example.com", password: "court" })).toThrow(ValidationError);
  });

  it("même verdict que isLoginEmail sur un petit jeu d'adresses", () => {
    const candidates = [
      "mehdi@tevee.example.com",
      "prenom.nom@example.com",
      "a+tag@sous.domaine.example.com",
      "o'brien@example.com",
      "x_y-z@example.com",
      ...REFUSED.map(([, email]) => email),
      "pas-un-email",
      "a@b",
      "a@example.c",
      ".a@example.com",
      "a.@example.com",
      "a@@example.com",
      "a b@example.com",
      "a@example.com\u00a0",
      "",
    ];
    const verdicts = candidates.map((email) => ({
      email,
      admin: adminAccepts(email) !== null,
      login: isLoginEmail(email.trim().toLowerCase()),
    }));
    expect(verdicts.filter((v) => v.admin !== v.login)).toEqual([]);
    // Le jeu contient bien des deux : sinon le test ne prouverait rien.
    expect(verdicts.some((v) => v.admin)).toBe(true);
    expect(verdicts.some((v) => !v.admin)).toBe(true);
  });
});

describe("T153 — upsertAdmin dans une base", () => {
  let handle: DatabaseHandle;
  beforeEach(async () => {
    handle = createDatabase("pglite:memory");
    await handle.migrate();
  });
  afterEach(async () => {
    await handle.close();
  });

  const service = () =>
    createAuthService({ db: handle.db, auth: createAuth(handle.db), limiter: new LoginRateLimiter() });

  it("adresse banale acceptée, puis connexion réussie avec elle", async () => {
    const result = await upsertAdmin(handle.db, { email: " Prenom.Nom@Tevee.Example.com ", password: PASSWORD });
    expect(result).toMatchObject({ created: true, active: true });
    const [row] = await handle.db.select().from(users);
    expect(row?.email).toBe("prenom.nom@tevee.example.com");
    const login = await service().signIn({ email: "prenom.nom@tevee.example.com", password: PASSWORD, ip: "192.0.2.1" });
    expect(login.ok && login.home).toBe("/admin");
  });

  it.each(REFUSED)("adresse refusée (%s) : rien n'est créé", async (_label, email) => {
    await expect(upsertAdmin(handle.db, { email, password: PASSWORD })).rejects.toThrow(ADMIN_EMAIL_REFUSED);
    expect(await handle.db.select().from(users)).toHaveLength(0);
    expect(await handle.db.select().from(accounts)).toHaveLength(0);
    expect(await handle.db.select().from(auditLog)).toHaveLength(0);
  });

  it("une adresse déjà en base n'est ni réécrite ni touchée", async () => {
    const odd = "élodie@comptoir.example.com";
    const [before] = await handle.db.insert(users).values({ email: odd, name: "Élodie", role: "admin" }).returning();
    await upsertAdmin(handle.db, { email: "autre@tevee.example.com", password: PASSWORD });
    await expect(upsertAdmin(handle.db, { email: odd, password: PASSWORD })).rejects.toThrow(ADMIN_EMAIL_REFUSED);
    const rows = await handle.db.select().from(users);
    expect(rows.find((u) => u.id === before!.id)).toEqual(before);
    expect(rows.map((u) => u.email).sort()).toEqual(["autre@tevee.example.com", odd]);
    // Aucun mot de passe posé sur l'ancien compte.
    const owners = (await handle.db.select().from(accounts)).map((a) => a.userId);
    expect(owners).not.toContain(before!.id);
  });
});

describe("T153 — npm run create-admin (script réel)", () => {
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  const TSX = path.join(ROOT, "node_modules/.bin/tsx");
  const TIMEOUT = 180_000;
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "tevee-t153-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("adresse refusée : message clair en français, pas de pile, code de sortie non nul", () => {
    const r = spawnSync(
      TSX,
      ["--conditions=react-server", "scripts/create-admin.ts", "--email", "mehdi@tevee.example.com\u200b", "--password", PASSWORD],
      {
        cwd: ROOT,
        env: { ...process.env, NODE_ENV: "development", DATABASE_URL: `pglite:${path.join(dir, "base")}` },
        encoding: "utf8",
        timeout: TIMEOUT,
      },
    );
    const out = `${r.stdout}\n${r.stderr}`;
    expect(r.status).toBe(1);
    expect(out).toContain(`Échec\u00a0: ${ADMIN_EMAIL_REFUSED}`);
    expect(out).not.toMatch(/^\s+at /m);
    expect(out).not.toContain("ValidationError");
    expect(out).not.toContain("Compte admin créé");
  }, TIMEOUT);
});
