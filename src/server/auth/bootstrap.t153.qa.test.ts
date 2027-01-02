// T153 (QA) : cas limites de `npm run create-admin` avec la règle d'adresse de
// la connexion (`parseUserEmail` / `isLoginEmail`). Toutes les adresses sont
// en `example.com` ; les caractères invisibles sont écrits en séquences
// d'échappement, jamais en caractères bruts.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { accounts, auditLog, clients, users } from "@/server/db/schema";
import { createDatabase, type DatabaseHandle } from "@/server/db/unsafe-system";
import { createAuth } from "./better-auth";
import { ADMIN_EMAIL_REFUSED, createAdmin, upsertAdmin, validateAdminInput } from "./bootstrap";
import { isLoginEmail } from "./email-format";
import { ValidationError } from "./errors";
import { LoginRateLimiter } from "./login-rate-limit";
import { createAuthService, EMAIL_MAX_LENGTH, parseUserEmail } from "./session";

const PASSWORD = "un-mot-de-passe-solide";

/** L'ancienne règle de create-admin (avant T153), gardée ici pour comparaison. */
const OLD_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Adresses que l'ancienne règle laissait passer, mais avec lesquelles on ne peut pas se connecter. */
const OLD_RULE_ONLY = [
  "a!b@example.com",
  "a#b@example.com",
  "a%b@example.com",
  "a&b@example.com",
  "a,b@example.com",
  "a(b)@example.com",
  "a\"b@example.com",
  "a\\b@example.com",
  "a@exa_mple.com",
  "a@-example.com",
  "a@example.123",
  "a@example.c",
  "a@example.com.",
  "a@example..com",
  "a@[192.0.2.1]",
  "a'@example.com",
  "<a@example.com>",
  "a<b>@example.com",
  "\u00e9lodie@example.com",
  "elodie@caf\u00e9.example.com",
] as const;

/** Caractères invisibles ou trompeurs au MILIEU de l'adresse : jamais retirés par le nettoyage. */
const INVISIBLE_INSIDE = [
  ["U+FEFF (indicateur d'ordre des octets)", "mehdi\ufeff@example.com"],
  ["U+00A0 (espace insécable)", "mehdi\u00a0admin@example.com"],
  ["U+2060 (gluon de mots)", "mehdi@exa\u2060mple.com"],
  ["U+200B (espace sans chasse)", "meh\u200bdi@example.com"],
  ["U+200C (antiliant sans chasse)", "mehdi@example\u200c.com"],
  ["U+200D (liant sans chasse)", "mehdi\u200d@example.com"],
  ["U+00AD (trait d'union conditionnel)", "meh\u00addi@example.com"],
  ["U+202E (inversion droite-gauche)", "mehdi@\u202eexample.com"],
  ["U+3000 (espace idéographique)", "mehdi\u3000@example.com"],
  ["U+0000 (caractère nul)", "mehdi\u0000@example.com"],
  ["tabulation au milieu", "mehdi\t@example.com"],
] as const;

/** Invisibles collés en fin d'adresse que `trim()` ne retire PAS (pas des espaces au sens de JavaScript). */
const INVISIBLE_TRAILING_KEPT = [
  ["U+2060 en fin", "mehdi@example.com\u2060"],
  ["U+200B en tête", "\u200bmehdi@example.com"],
  ["U+200D en fin", "mehdi@example.com\u200d"],
] as const;

function refusal(email: unknown): unknown {
  try {
    validateAdminInput({ email: email as string, password: PASSWORD });
    return null;
  } catch (error) {
    return error;
  }
}

describe("T153 QA — adresses qui passaient l'ancienne règle mais pas la connexion", () => {
  it("le jeu est bien choisi : ancienne règle OUI, connexion NON", () => {
    for (const email of OLD_RULE_ONLY) {
      const cleaned = email.trim().toLowerCase();
      expect({ email, old: OLD_EMAIL_RE.test(cleaned) }).toEqual({ email, old: true });
      expect({ email, login: isLoginEmail(cleaned) }).toEqual({ email, login: false });
    }
  });

  it.each(OLD_RULE_ONLY)("create-admin refuse %j avec le message clair", (email) => {
    const error = refusal(email);
    expect(error).toBeInstanceOf(ValidationError);
    expect((error as Error).message).toBe(ADMIN_EMAIL_REFUSED);
  });
});

describe("T153 QA — caractères invisibles", () => {
  it.each(INVISIBLE_INSIDE)("refuse %s au milieu de l'adresse", (_label, email) => {
    expect(refusal(email)).toEqual(new ValidationError(ADMIN_EMAIL_REFUSED));
  });

  it.each(INVISIBLE_TRAILING_KEPT)("refuse %s (non retiré par le nettoyage)", (_label, email) => {
    expect(refusal(email)).toEqual(new ValidationError(ADMIN_EMAIL_REFUSED));
  });

  it("U+FEFF / U+00A0 / U+3000 autour de l'adresse : retirés comme à la connexion, adresse acceptée", () => {
    for (const around of ["\ufeff", "\u00a0", "\u3000", " \t"]) {
      const typed = `${around}Mehdi@Example.com${around}`;
      expect(validateAdminInput({ email: typed, password: PASSWORD })).toBe("mehdi@example.com");
      // Même nettoyage que la connexion : la forme gardée est celle que la connexion cherchera.
      expect(typed.trim().toLowerCase()).toBe("mehdi@example.com");
    }
  });
});

describe("T153 QA — entrées vides, absentes, mauvais type, trop longues", () => {
  it.each([
    ["vide", ""],
    ["espaces seuls", "   \t  "],
    ["arobase seule", "@"],
    ["sans domaine", "mehdi@"],
    ["sans partie locale", "@example.com"],
    ["deux arobases", "mehdi@admin@example.com"],
    ["retour à la ligne au milieu", "mehdi\n@example.com"],
    ["deux adresses", "a@example.com,b@example.com"],
    ["nom et adresse", "Mehdi <mehdi@example.com>"],
    ["arobase pleine chasse U+FF20", "mehdi\uff20example.com"],
  ])("refuse l'adresse %s", (_label, email) => {
    expect(refusal(email)).toEqual(new ValidationError(ADMIN_EMAIL_REFUSED));
  });

  it.each([
    ["undefined", undefined],
    ["null", null],
    ["nombre", 42],
    ["objet", { toString: () => "mehdi@example.com" }],
    ["tableau", ["mehdi@example.com"]],
  ])("adresse de mauvais type (%s) : ValidationError claire, pas de TypeError", (_label, email) => {
    expect(refusal(email)).toEqual(new ValidationError(ADMIN_EMAIL_REFUSED));
  });

  it(`${EMAIL_MAX_LENGTH} caractères : acceptée ; ${EMAIL_MAX_LENGTH + 1} : refusée`, () => {
    const domain = "@example.com";
    const atMax = "a".repeat(EMAIL_MAX_LENGTH - domain.length) + domain;
    expect(atMax).toHaveLength(EMAIL_MAX_LENGTH);
    expect(validateAdminInput({ email: atMax, password: PASSWORD })).toBe(atMax);
    const tooLong = "a" + atMax;
    expect(isLoginEmail(tooLong)).toBe(true); // la forme seule passerait : c'est la longueur qui bloque
    expect(refusal(tooLong)).toEqual(new ValidationError(ADMIN_EMAIL_REFUSED));
    // Espaces autour : comptés après nettoyage, comme à la connexion.
    expect(validateAdminInput({ email: `   ${atMax}   `, password: PASSWORD })).toBe(atMax);
  });

  it("adresse refusée ET mot de passe faible : c'est l'adresse qui est signalée", () => {
    expect(() => validateAdminInput({ email: "a..b@example.com", password: "court" })).toThrow(ADMIN_EMAIL_REFUSED);
  });

  it("verdict identique à parseUserEmail (création de compte, changement d'adresse)", () => {
    const candidates: string[] = [
      ...OLD_RULE_ONLY,
      ...INVISIBLE_INSIDE.map(([, e]) => e),
      ...INVISIBLE_TRAILING_KEPT.map(([, e]) => e),
      "mehdi@example.com",
      " MEHDI@EXAMPLE.COM ",
      "a+b@sous.example.com",
      "x".repeat(EMAIL_MAX_LENGTH - 12) + "@example.com",
      "x".repeat(EMAIL_MAX_LENGTH - 11) + "@example.com",
    ];
    const differ = candidates.filter((email) => {
      let user: string | null;
      try {
        user = parseUserEmail(email);
      } catch {
        user = null;
      }
      let admin: string | null;
      try {
        admin = validateAdminInput({ email, password: PASSWORD });
      } catch {
        admin = null;
      }
      return user !== admin;
    });
    expect(differ).toEqual([]);
  });
});

describe("T153 QA — dans une base", () => {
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

  it("majuscules + espaces + U+FEFF autour : créé sous la forme nettoyée ; connexion avec la forme nettoyée ET la forme tapée", async () => {
    const typed = "\ufeff  Prenom.NOM+Ecran@Sous.Example.COM \u00a0";
    const result = await upsertAdmin(handle.db, { email: typed, password: PASSWORD });
    expect(result.created).toBe(true);
    const [row] = await handle.db.select().from(users);
    expect(row?.email).toBe("prenom.nom+ecran@sous.example.com");
    const s = service();
    const clean = await s.signIn({ email: "prenom.nom+ecran@sous.example.com", password: PASSWORD, ip: "192.0.2.10" });
    expect(clean.ok && clean.home).toBe("/admin");
    const asTyped = await s.signIn({ email: typed, password: PASSWORD, ip: "192.0.2.11" });
    expect(asTyped.ok && asTyped.home).toBe("/admin");
  });

  it(`adresse de ${EMAIL_MAX_LENGTH} caractères : créée, puis connexion réussie`, async () => {
    const email = "b".repeat(EMAIL_MAX_LENGTH - 12) + "@example.com";
    await upsertAdmin(handle.db, { email, password: PASSWORD });
    const login = await service().signIn({ email, password: PASSWORD, ip: "192.0.2.12" });
    expect(login.ok && login.home).toBe("/admin");
  });

  /** Ligne ancienne en casse mixte : aucun chemin de l'application n'en écrit, seule une retouche à la main de la base. */
  async function insertMixedCaseAdmin() {
    const [legacy] = await handle.db
      .insert(users)
      .values({ email: "Mehdi.Admin@Example.com", name: "Mehdi", role: "admin" })
      .returning();
    return legacy!;
  }

  // T154 : l'adresse n'est plus gardée telle quelle mais remise en minuscules
  // (sinon la connexion, qui cherche l'adresse en minuscules, échouait).
  it("admin déjà en base en casse différente : retrouvé (pas de doublon), adresse remise en minuscules", async () => {
    const legacy = await insertMixedCaseAdmin();
    const result = await upsertAdmin(handle.db, { email: "  MEHDI.ADMIN@EXAMPLE.COM ", password: PASSWORD });
    expect(result).toEqual({ userId: legacy.id, created: false, active: true, previousEmail: "Mehdi.Admin@Example.com" });
    const rows = await handle.db.select().from(users);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.email).toBe("mehdi.admin@example.com");
    expect(await handle.db.select().from(accounts)).toHaveLength(1);
  });

  // Défaut trouvé par la QA de T153, corrigé par T154 : create-admin retrouve
  // le compte sans tenir compte de la casse (`lower(email)`) et better-auth
  // cherche l'adresse exacte en minuscules. create-admin remet donc l'adresse
  // de ce compte en minuscules : la connexion réussit.
  it("admin déjà en base en casse différente : connexion réussie après create-admin", async () => {
    await insertMixedCaseAdmin();
    await upsertAdmin(handle.db, { email: "mehdi.admin@example.com", password: PASSWORD });
    const login = await service().signIn({ email: "mehdi.admin@example.com", password: PASSWORD, ip: "192.0.2.13" });
    expect(login.ok && login.home).toBe("/admin");
  });

  it("compte client en casse différente : toujours refusé avec le message « compte client »", async () => {
    const [client] = await handle.db.insert(clients).values({ name: "Le Comptoir" }).returning();
    await handle.db
      .insert(users)
      .values({ email: "gerant@comptoir.example.com", name: "G", role: "client", clientId: client!.id });
    await expect(
      upsertAdmin(handle.db, { email: " GERANT@Comptoir.Example.com ", password: PASSWORD }),
    ).rejects.toThrow(/compte client/);
    expect(await handle.db.select().from(accounts)).toHaveLength(0);
  });

  it("admin existant avec une adresse ancienne (non conforme) : relancer avec elle est refusé, rien n'est touché", async () => {
    const odd = "a#b@example.com";
    const [legacy] = await handle.db.insert(users).values({ email: odd, name: "Ancien", role: "admin" }).returning();
    await expect(upsertAdmin(handle.db, { email: odd, password: PASSWORD })).rejects.toThrow(ADMIN_EMAIL_REFUSED);
    const [row] = await handle.db.select().from(users).where(eq(users.id, legacy!.id));
    expect(row).toEqual(legacy);
    expect(await handle.db.select().from(accounts)).toHaveLength(0);
    expect(await handle.db.select().from(auditLog)).toHaveLength(0);
  });

  it.each([...OLD_RULE_ONLY.slice(0, 4), ...INVISIBLE_INSIDE.slice(0, 3).map(([, e]) => e)])(
    "adresse refusée %j : ni compte, ni mot de passe, ni journal",
    async (email) => {
      await expect(upsertAdmin(handle.db, { email, password: PASSWORD })).rejects.toThrow(ADMIN_EMAIL_REFUSED);
      expect(await handle.db.select().from(users)).toHaveLength(0);
      expect(await handle.db.select().from(accounts)).toHaveLength(0);
      expect(await handle.db.select().from(auditLog)).toHaveLength(0);
    },
  );
});

describe("T153 QA — createAdmin (base de DATABASE_URL)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "tevee-t153qa-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("adresse refusée : la base PGlite n'est même pas créée sur le disque", async () => {
    const base = path.join(dir, "sous", "base");
    await expect(
      createAdmin(`pglite:${base}`, { email: "mehdi@exa\u2060mple.com", password: PASSWORD }),
    ).rejects.toThrow(ADMIN_EMAIL_REFUSED);
    expect(existsSync(path.join(dir, "sous"))).toBe(false);
  });

  it("adresse refusée sur PostgreSQL avec --force-postgres : refusée avant toute connexion", async () => {
    // Port 1 : aucune base n'y répond ; une tentative de connexion donnerait une autre erreur.
    await expect(
      createAdmin("postgres://u:p@127.0.0.1:1/tevee", { email: "a..b@example.com", password: PASSWORD }, { forcePostgres: true }),
    ).rejects.toThrow(ADMIN_EMAIL_REFUSED);
  });
});

describe("T153 QA — npm run create-admin (script réel)", () => {
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  const TSX = path.join(ROOT, "node_modules/.bin/tsx");
  const TIMEOUT = 240_000;
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "tevee-t153qa-script-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function run(databaseUrl: string, args: string[], input?: string) {
    const r = spawnSync(TSX, ["--conditions=react-server", "scripts/create-admin.ts", ...args], {
      cwd: ROOT,
      env: { ...process.env, NODE_ENV: "development", DATABASE_URL: databaseUrl },
      encoding: "utf8",
      input,
      timeout: TIMEOUT / 2,
    });
    return { status: r.status, out: `${r.stdout}\n${r.stderr}` };
  }

  function expectCleanRefusal(r: { status: number | null; out: string }) {
    expect(r.status).toBe(1);
    expect(r.out).toContain(`\u00c9chec\u00a0: ${ADMIN_EMAIL_REFUSED}`);
    expect(r.out).not.toMatch(/^\s+at /m);
    expect(r.out).not.toMatch(/ValidationError|ZodError|Error:/);
    expect(r.out).not.toContain("Compte admin créé");
    expect(r.out).not.toContain("existait déjà");
    expect(r.out).not.toContain(PASSWORD);
  }

  it(
    "adresse banale acceptée (code 0, connexion réussie), puis adresse piégée refusée : code 1, message sans pile, base inchangée",
    async () => {
      const url = `pglite:${path.join(dir, "base")}`;
      const ok = run(url, ["--email", " Mehdi.Admin@Example.COM ", "--password", PASSWORD]);
      expect(ok.status).toBe(0);
      expect(ok.out).toContain("Compte admin créé pour mehdi.admin@example.com.");

      const bad = run(url, ["--email", "mehdi.admin@example.com\ufeffx", "--password", PASSWORD]);
      expectCleanRefusal(bad);

      const h = createDatabase(url);
      try {
        const rows = await h.db.select().from(users);
        expect(rows.map((u) => u.email)).toEqual(["mehdi.admin@example.com"]);
        expect(await h.db.select().from(accounts)).toHaveLength(1);
        expect(await h.db.select().from(auditLog)).toHaveLength(1);
        const s = createAuthService({ db: h.db, auth: createAuth(h.db), limiter: new LoginRateLimiter() });
        const login = await s.signIn({ email: "mehdi.admin@example.com", password: PASSWORD, ip: "192.0.2.20" });
        expect(login.ok && login.home).toBe("/admin");
      } finally {
        await h.close();
      }
    },
    TIMEOUT,
  );

  it(
    "adresse tapée à l'invite (deux points de suite) : code 1, message sans pile, aucune base créée",
    () => {
      const base = path.join(dir, "invite", "base");
      const r = run(`pglite:${base}`, [], `mehdi..admin@example.com\n${PASSWORD}\n${PASSWORD}\n`);
      expectCleanRefusal(r);
      expect(existsSync(path.join(dir, "invite"))).toBe(false);
    },
    TIMEOUT,
  );
});
