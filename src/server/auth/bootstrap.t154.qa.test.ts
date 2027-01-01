// T154 (QA) : cas limites de `npm run create-admin` sur un admin enregistré en
// base avec une adresse en majuscules (retouche à la main seulement). Toutes
// les adresses sont en `example.com` ; les caractères non ASCII sont écrits en
// séquences d'échappement, jamais en caractères bruts.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { asc, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { accounts, auditLog, clients, sessions, users } from "@/server/db/schema";
import { createDatabase, type DatabaseHandle } from "@/server/db/unsafe-system";
import { createAuth } from "./better-auth";
import { ADMIN_EMAIL_REFUSED, upsertAdmin, validateAdminInput } from "./bootstrap";
import { LoginRateLimiter } from "./login-rate-limit";
import { hashPassword, storePasswordHash } from "./passwords";
import { createAuthService } from "./session";

const PASSWORD = "un-mot-de-passe-solide";
const SECOND_PASSWORD = "deuxieme-mot-de-passe-42";
const OLD_PASSWORD = "ancien-mot-de-passe-2025";
const LEGACY = "Mehdi.Admin@Example.com";
const LOWER = "mehdi.admin@example.com";

describe("T154 QA — create-admin sur une adresse en majuscules (dans une base)", () => {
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

  let ipCounter = 0;
  async function login(email: string, password: string) {
    return service().signIn({ email, password, ip: `192.0.2.${(++ipCounter % 200) + 1}` });
  }

  let tokenCounter = 0;
  async function openSession(userId: string): Promise<void> {
    await handle.db
      .insert(sessions)
      .values({ userId, token: `jeton-t154qa-${++tokenCounter}`, expiresAt: new Date(Date.now() + 3_600_000) });
  }

  async function insertLegacyAdmin(values: Partial<typeof users.$inferInsert> = {}) {
    const [row] = await handle.db
      .insert(users)
      .values({ email: LEGACY, name: "Mehdi", role: "admin", ...values })
      .returning();
    return row!;
  }

  async function withPassword(userId: string, password: string) {
    await storePasswordHash(handle.db, userId, await hashPassword(createAuth(handle.db), password));
  }

  it("avant create-admin, l'ancien mot de passe ne connecte pas (le défaut) ; après, seul le nouveau connecte", async () => {
    const legacy = await insertLegacyAdmin();
    await withPassword(legacy.id, OLD_PASSWORD);
    // Constat du ticket : adresse en majuscules en base = connexion impossible.
    expect((await login(LOWER, OLD_PASSWORD)).ok).toBe(false);

    const result = await upsertAdmin(handle.db, { email: LOWER, password: PASSWORD });
    expect(result).toEqual({ userId: legacy.id, created: false, active: true, previousEmail: LEGACY });
    expect((await login(LOWER, OLD_PASSWORD)).ok).toBe(false);
    const ok = await login(LOWER, PASSWORD);
    expect(ok.ok && ok.userId).toBe(legacy.id);
    expect(ok.ok && ok.home).toBe("/admin");
    expect(await handle.db.select().from(accounts)).toHaveLength(1);
  });

  it.each([
    ["espaces autour + tout en majuscules", "   MEHDI.ADMIN@EXAMPLE.COM   "],
    ["casse mixte différente de la base", "mEhDi.aDmIn@eXaMpLe.CoM"],
    ["tabulation et espace insécable autour", "\t\u00a0Mehdi.Admin@Example.com \u00a0"],
    ["identique à la base", LEGACY],
  ])("adresse tapée (%s) : même compte, adresse remise en minuscules, connexion réussie", async (_label, typed) => {
    const legacy = await insertLegacyAdmin();
    const result = await upsertAdmin(handle.db, { email: typed, password: PASSWORD });
    expect(result).toEqual({ userId: legacy.id, created: false, active: true, previousEmail: LEGACY });
    const rows = await handle.db.select().from(users);
    expect(rows.map((r) => r.email)).toEqual([LOWER]);
    const ok = await login(typed, PASSWORD);
    expect(ok.ok && ok.home).toBe("/admin");
    const audit = await handle.db.select().from(auditLog);
    expect(audit.map((a) => a.details)).toEqual([{ via: "create-admin", previousEmail: LEGACY, email: LOWER }]);
  });

  it("admin désactivé en majuscules : adresse en minuscules, reste désactivé, sessions fermées, connexion toujours refusée", async () => {
    const legacy = await insertLegacyAdmin({ active: false, locale: "en" });
    await withPassword(legacy.id, OLD_PASSWORD);
    await openSession(legacy.id);
    const result = await upsertAdmin(handle.db, { email: LOWER, password: PASSWORD });
    expect(result).toEqual({ userId: legacy.id, created: false, active: false, previousEmail: LEGACY });
    const [row] = await handle.db.select().from(users).where(eq(users.id, legacy.id));
    expect(row).toEqual({ ...legacy, email: LOWER, updatedAt: row!.updatedAt });
    expect(await handle.db.select().from(sessions)).toEqual([]);
    expect((await login(LOWER, PASSWORD)).ok).toBe(false);
    expect((await login(LOWER, OLD_PASSWORD)).ok).toBe(false);
  });

  it("admin en majuscules sans mot de passe (ligne seule, aucun compte de connexion) : mot de passe créé, connexion réussie", async () => {
    const legacy = await insertLegacyAdmin();
    expect(await handle.db.select().from(accounts)).toHaveLength(0);
    await upsertAdmin(handle.db, { email: LOWER, password: PASSWORD });
    const account = await handle.db.select().from(accounts).where(eq(accounts.userId, legacy.id));
    expect(account).toHaveLength(1);
    expect((await login(LOWER, PASSWORD)).ok).toBe(true);
  });

  it("deux create-admin à la suite : un seul changement d'adresse dans l'audit, le second mot de passe gagne, aucun doublon", async () => {
    const legacy = await insertLegacyAdmin();
    await upsertAdmin(handle.db, { email: LOWER, password: PASSWORD });
    const [afterFirst] = await handle.db.select().from(users).where(eq(users.id, legacy.id));
    await upsertAdmin(handle.db, { email: " MEHDI.admin@example.COM", password: SECOND_PASSWORD });
    const [afterSecond] = await handle.db.select().from(users).where(eq(users.id, legacy.id));
    // Le second appel ne réécrit pas la ligne du compte (adresse déjà en minuscules).
    expect(afterSecond).toEqual(afterFirst);
    expect(await handle.db.select().from(users)).toHaveLength(1);
    expect(await handle.db.select().from(accounts)).toHaveLength(1);
    const audit = await handle.db.select().from(auditLog).orderBy(asc(auditLog.createdAt), asc(auditLog.id));
    expect(audit.map((a) => [a.action, a.targetId, a.details])).toEqual([
      ["user.password_reset", legacy.id, { via: "create-admin", previousEmail: LEGACY, email: LOWER }],
      ["user.password_reset", legacy.id, { via: "create-admin" }],
    ]);
    expect((await login(LOWER, PASSWORD)).ok).toBe(false);
    expect((await login(LOWER, SECOND_PASSWORD)).ok).toBe(true);
  });

  it("deux create-admin lancés en même temps : un seul compte, une seule remise en minuscules, l'un des deux mots de passe marche", async () => {
    const legacy = await insertLegacyAdmin();
    const results = await Promise.all([
      upsertAdmin(handle.db, { email: LOWER, password: PASSWORD }),
      upsertAdmin(handle.db, { email: "MEHDI.ADMIN@EXAMPLE.COM", password: SECOND_PASSWORD }),
    ]);
    expect(results.map((r) => r.userId)).toEqual([legacy.id, legacy.id]);
    expect((await handle.db.select().from(users)).map((u) => u.email)).toEqual([LOWER]);
    expect(await handle.db.select().from(accounts)).toHaveLength(1);
    const withAddressChange = (await handle.db.select().from(auditLog)).filter(
      (a) => (a.details as Record<string, unknown>).previousEmail !== undefined,
    );
    expect(withAddressChange).toHaveLength(1);
    const okFirst = (await login(LOWER, PASSWORD)).ok;
    const okSecond = (await login(LOWER, SECOND_PASSWORD)).ok;
    expect([okFirst, okSecond].filter(Boolean)).toHaveLength(1);
  });

  it("audit : acteur = le compte admin, aucun client, jamais le mot de passe ni son empreinte", async () => {
    const legacy = await insertLegacyAdmin();
    await upsertAdmin(handle.db, { email: LOWER, password: PASSWORD });
    const [entry] = await handle.db.select().from(auditLog);
    expect(entry).toMatchObject({
      action: "user.password_reset",
      targetType: "user",
      targetId: legacy.id,
      clientId: null,
    });
    const [account] = await handle.db.select().from(accounts);
    const dump = JSON.stringify(entry);
    expect(dump).not.toContain(PASSWORD);
    expect(dump).not.toContain(account!.password!);
  });

  it("autre admin en majuscules et client en majuscules dans la même base : seuls les comptes visés changent", async () => {
    const [client] = await handle.db.insert(clients).values({ name: "La Boulangerie" }).returning();
    const [otherAdmin] = await handle.db
      .insert(users)
      .values({ email: "Sarah.Admin@Example.com", name: "Sarah", role: "admin" })
      .returning();
    const [gerant] = await handle.db
      .insert(users)
      .values({ email: "Mehdi.Admin@Boulangerie.Example.com", name: "Homonyme", role: "client", clientId: client!.id })
      .returning();
    const legacy = await insertLegacyAdmin();
    await upsertAdmin(handle.db, { email: LOWER, password: PASSWORD });
    const rows = await handle.db.select().from(users).orderBy(asc(users.name));
    expect(rows).toEqual(
      [
        { ...legacy, email: LOWER, updatedAt: rows.find((r) => r.id === legacy.id)!.updatedAt },
        otherAdmin!,
        gerant!,
      ].sort((a, b) => a.name.localeCompare(b.name)),
    );
  });

  it("compte client en majuscules, adresse tapée en minuscules : refusé, la ligne et ses sessions ne bougent pas", async () => {
    const [client] = await handle.db.insert(clients).values({ name: "Le Comptoir" }).returning();
    const [gerant] = await handle.db
      .insert(users)
      .values({ email: "Gerant@Comptoir.Example.com", name: "G", role: "client", clientId: client!.id })
      .returning();
    await withPassword(gerant!.id, OLD_PASSWORD);
    await openSession(gerant!.id);
    const accountBefore = await handle.db.select().from(accounts);
    await expect(upsertAdmin(handle.db, { email: "  gerant@comptoir.example.com", password: PASSWORD })).rejects.toThrow(
      "Cet e-mail appartient déjà à un compte client\u00a0: choisissez une autre adresse.",
    );
    const [row] = await handle.db.select().from(users).where(eq(users.id, gerant!.id));
    expect(row).toEqual(gerant);
    expect(await handle.db.select().from(accounts)).toEqual(accountBefore);
    expect(await handle.db.select().from(sessions)).toHaveLength(1);
    expect(await handle.db.select().from(auditLog)).toHaveLength(0);
  });

  it("refus « compte client » : la transaction est annulée, un create-admin suivant sur une autre adresse marche", async () => {
    const [client] = await handle.db.insert(clients).values({ name: "Le Comptoir" }).returning();
    await handle.db
      .insert(users)
      .values({ email: "Gerant@Comptoir.Example.com", name: "G", role: "client", clientId: client!.id });
    await expect(upsertAdmin(handle.db, { email: "gerant@comptoir.example.com", password: PASSWORD })).rejects.toThrow(
      /compte client/,
    );
    const legacy = await insertLegacyAdmin();
    await upsertAdmin(handle.db, { email: LOWER, password: PASSWORD });
    const [row] = await handle.db.select().from(users).where(eq(users.id, legacy.id));
    expect(row?.email).toBe(LOWER);
    expect((await login(LOWER, PASSWORD)).ok).toBe(true);
  });

  it("adresse refusée par la règle (point double) alors qu'un admin en majuscules existe : rien n'est touché", async () => {
    const legacy = await insertLegacyAdmin();
    await expect(upsertAdmin(handle.db, { email: "Mehdi..Admin@Example.com", password: PASSWORD })).rejects.toThrow(
      ADMIN_EMAIL_REFUSED,
    );
    expect(await handle.db.select().from(users)).toEqual([legacy]);
    expect(await handle.db.select().from(auditLog)).toHaveLength(0);
  });

  it("mot de passe trop faible alors qu'un admin en majuscules existe : refusé, adresse PAS remise en minuscules", async () => {
    const legacy = await insertLegacyAdmin();
    await expect(upsertAdmin(handle.db, { email: LOWER, password: "court" })).rejects.toThrow(/Mot de passe trop faible/);
    expect(await handle.db.select().from(users)).toEqual([legacy]);
    expect(await handle.db.select().from(accounts)).toHaveLength(0);
    expect(await handle.db.select().from(auditLog)).toHaveLength(0);
  });

  it.each([
    ["\u0130 (I majuscule pointé, minuscule plus longue)", "MEHD\u0130.ADMIN@EXAMPLE.COM"],
    ["\u0130 au milieu d'une casse mixte", "Mehd\u0130.Admin@Example.com"],
    ["\u1E9E (eszett majuscule)", "STRA\u1E9EE@EXAMPLE.COM"],
  ])("adresse Unicode %s : refusée par la règle de l'adresse, rien n'est écrit", async (_label, typed) => {
    await insertLegacyAdmin();
    expect(() => validateAdminInput({ email: typed, password: PASSWORD })).toThrow(ADMIN_EMAIL_REFUSED);
    await expect(upsertAdmin(handle.db, { email: typed, password: PASSWORD })).rejects.toThrow(ADMIN_EMAIL_REFUSED);
    expect((await handle.db.select().from(users)).map((u) => u.email)).toEqual([LEGACY]);
    expect(await handle.db.select().from(auditLog)).toHaveLength(0);
  });

  it("la minuscule de \u0130 change bien la longueur (justifie le cas précédent)", () => {
    expect("\u0130".toLowerCase().length).toBe(2);
  });

  it.each([
    ["\u0130 (I majuscule pointé)", "Mehd\u0130.Admin@Example.com", LOWER],
    ["\u212A (signe kelvin)", "\u212Aevin.Admin@Example.com", "kevin.admin@example.com"],
  ])("ligne retouchée avec %s en base, adresse ASCII tapée : la connexion réussit, sans doublon pour l'index unique", async (_label, odd, typed) => {
    const [legacy] = await handle.db.insert(users).values({ email: odd, name: "Ancien", role: "admin" }).returning();
    // La base décide seule si les deux adresses sont « la même » (`lower` de
    // l'index unique, selon la langue de la base) ; create-admin doit suivre.
    const [lowered] = await handle.db
      .select({ value: sql<string>`lower(${users.email})` })
      .from(users)
      .where(eq(users.id, legacy!.id));
    const same = lowered?.value === typed;
    const result = await upsertAdmin(handle.db, { email: typed, password: PASSWORD });
    const rows = await handle.db.select().from(users).orderBy(asc(users.createdAt));
    if (same) {
      // Même compte pour l'index : retrouvé, adresse remise sous la forme tapée (ASCII).
      expect(result).toEqual({ userId: legacy!.id, created: false, active: true, previousEmail: odd });
      expect(rows.map((r) => [r.id, r.email])).toEqual([[legacy!.id, typed]]);
      const [entry] = await handle.db.select().from(auditLog);
      expect(entry?.details).toEqual({ via: "create-admin", previousEmail: odd, email: typed });
    } else {
      // Adresses différentes pour la base : la ligne ancienne n'est pas touchée, un nouvel admin est créé.
      expect(result.created).toBe(true);
      expect(rows.find((r) => r.id === legacy!.id)).toEqual(legacy);
    }
    const ok = await login(typed, PASSWORD);
    expect(ok.ok && ok.home).toBe("/admin");
    expect(ok.ok && ok.userId).toBe(result.userId);
  });
});

describe("T154 QA — npm run create-admin (script réel) sur une adresse en majuscules", () => {
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  const TSX = path.join(ROOT, "node_modules/.bin/tsx");
  const TIMEOUT = 240_000;
  let dir: string;
  let url: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "tevee-t154qa-script-"));
    url = `pglite:${dir}`;
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function run(args: string[], input?: string) {
    const r = spawnSync(TSX, ["--conditions=react-server", "scripts/create-admin.ts", ...args], {
      cwd: ROOT,
      env: { ...process.env, NODE_ENV: "development", DATABASE_URL: url },
      encoding: "utf8",
      input,
      timeout: TIMEOUT / 2,
    });
    return { status: r.status, out: `${r.stdout}\n${r.stderr}` };
  }

  async function withDb<T>(fn: (h: DatabaseHandle) => Promise<T>): Promise<T> {
    const h = createDatabase(url);
    try {
      return await fn(h);
    } finally {
      await h.close();
    }
  }

  async function seedLegacy(active: boolean): Promise<string> {
    return withDb(async (h) => {
      await h.migrate();
      const [row] = await h.db.insert(users).values({ email: LEGACY, name: "Mehdi", role: "admin", active }).returning();
      await storePasswordHash(h.db, row!.id, await hashPassword(createAuth(h.db), OLD_PASSWORD));
      await h.db
        .insert(sessions)
        .values({ userId: row!.id, token: "jeton-t154qa-script", expiresAt: new Date(Date.now() + 3_600_000) });
      return row!.id;
    });
  }

  async function signIn(email: string, password: string) {
    return withDb(async (h) => {
      const s = createAuthService({ db: h.db, auth: createAuth(h.db), limiter: new LoginRateLimiter() });
      return s.signIn({ email, password, ip: "192.0.2.40" });
    });
  }

  it(
    "admin en majuscules, adresse tapée à l'invite en minuscules : code 0, « existait déjà », adresse en minuscules, connexion réussie",
    async () => {
      const id = await seedLegacy(true);
      const r = run([], `${LOWER}\n${PASSWORD}\n${PASSWORD}\n`);
      expect(r.status).toBe(0);
      expect(r.out).toContain(`Le compte ${LOWER} existait déjà\u00a0: son mot de passe a été remplacé et ses sessions fermées.`);
      expect(r.out).not.toContain("Attention");
      expect(r.out).not.toContain(PASSWORD);
      await withDb(async (h) => {
        expect((await h.db.select().from(users)).map((u) => [u.id, u.email])).toEqual([[id, LOWER]]);
        expect(await h.db.select().from(sessions)).toEqual([]);
      });
      const ok = await signIn(LOWER, PASSWORD);
      expect(ok.ok && ok.home).toBe("/admin");
      expect((await signIn(LOWER, OLD_PASSWORD)).ok).toBe(false);
    },
    TIMEOUT,
  );

  it(
    "admin désactivé en majuscules, --email en casse mixte : code 0, avertissement « désactivé », adresse en minuscules, connexion refusée",
    async () => {
      const id = await seedLegacy(false);
      const r = run(["--email", " MEHDI.Admin@example.COM ", "--password", PASSWORD]);
      expect(r.status).toBe(0);
      expect(r.out).toContain(`Le compte ${LOWER} existait déjà`);
      expect(r.out).toContain("Attention\u00a0: ce compte est désactivé, il ne pourra pas se connecter.");
      await withDb(async (h) => {
        expect((await h.db.select().from(users)).map((u) => [u.id, u.email, u.active])).toEqual([[id, LOWER, false]]);
      });
      expect((await signIn(LOWER, PASSWORD)).ok).toBe(false);
    },
    TIMEOUT,
  );
});
