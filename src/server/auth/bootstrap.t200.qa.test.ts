// T200 (QA) : cas limites de `npm run create-admin` après T200 (adresse
// vérifiée tout de suite, adresse enregistrée remise en forme, doublons aux
// espaces près). Adresses en `example.com` ; les caractères non ASCII sont
// écrits en séquences d'échappement, jamais en caractères bruts. Aucune date
// fixe : les seules dates viennent de la vraie horloge (règle T38).
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { asc, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { accounts, auditLog, clients, sessions, users } from "@/server/db/schema";
import { createDatabase, type DatabaseHandle } from "@/server/db/unsafe-system";
import { createAuth } from "./better-auth";
import {
  ADMIN_EMAIL_DUPLICATE,
  ADMIN_EMAIL_REFUSED,
  describeEmailFix,
  STORED_EMAIL_TRIM_CHARS,
  upsertAdmin,
} from "./bootstrap";
import { ValidationError } from "./errors";
import { LoginRateLimiter } from "./login-rate-limit";
import { hashPassword, storePasswordHash } from "./passwords";
import { createAuthService } from "./session";

const PASSWORD = "un-mot-de-passe-solide";
const OLD_PASSWORD = "ancien-mot-de-passe-2025";
const CLEAN = "mehdi.admin@example.com";
const CLIENT_REFUSED = "Cet e-mail appartient déjà à un compte client\u00a0: choisissez une autre adresse.";

describe("T200 QA — upsertAdmin dans une base", () => {
  let handle: DatabaseHandle;
  beforeEach(async () => {
    handle = createDatabase("pglite:memory");
    await handle.migrate();
  });
  afterEach(async () => {
    await handle.close();
  });

  let ipCounter = 0;
  const login = (email: string, password: string) =>
    createAuthService({ db: handle.db, auth: createAuth(handle.db), limiter: new LoginRateLimiter() }).signIn({
      email,
      password,
      ip: `192.0.2.${(++ipCounter % 200) + 1}`,
    });

  let tokenCounter = 0;
  async function openSession(userId: string): Promise<void> {
    await handle.db
      .insert(sessions)
      .values({ userId, token: `jeton-t200qa-${++tokenCounter}`, expiresAt: new Date(Date.now() + 3_600_000) });
  }

  async function insertAdmin(email: string, values: Partial<typeof users.$inferInsert> = {}) {
    const [row] = await handle.db.insert(users).values({ email, name: "Mehdi", role: "admin", ...values }).returning();
    return row!;
  }

  /** Longueur en octets de l'adresse EN BASE (la lecture par PGlite enlève un U+FEFF de tête). */
  async function storedBytes(userId: string): Promise<number | undefined> {
    const [row] = await handle.db
      .select({ n: sql<number>`octet_length(${users.email})` })
      .from(users)
      .where(eq(users.id, userId));
    return row ? Number(row.n) : undefined;
  }

  it("chaque caractère de STORED_EMAIL_TRIM_CHARS, devant (deux fois) et derrière, est bien enlevé par la base (btrim multi-octets), connexion ensuite", async () => {
    const chars = [...STORED_EMAIL_TRIM_CHARS];
    expect(chars.length).toBeGreaterThan(20);
    for (const [i, c] of chars.entries()) {
      const code = c.charCodeAt(0).toString(16);
      const email = `admin${i}@example.com`;
      const legacy = await insertAdmin(`${c}${c}${email}${c}`, { name: `Admin ${i}` });
      const result = await upsertAdmin(handle.db, { email, password: PASSWORD });
      expect({ code, userId: result.userId, created: result.created, fixed: result.previousEmail?.trim() }).toEqual({
        code,
        userId: legacy.id,
        created: false,
        fixed: email,
      });
      expect({ code, bytes: await storedBytes(legacy.id) }).toEqual({ code, bytes: email.length });
      const ok = await login(email, PASSWORD);
      expect({ code, ok: ok.ok }).toEqual({ code, ok: true });
    }
    expect(await handle.db.select().from(users)).toHaveLength(chars.length);
  });

  it("un seul U+FEFF devant une adresse déjà en minuscules (retouche à la main) : remise propre en base, connexion possible ensuite", async () => {
    // U+FEFF fait partie des « espaces autour » retenus par T200 (STORED_EMAIL_TRIM_CHARS).
    expect(STORED_EMAIL_TRIM_CHARS).toContain("\ufeff");
    const legacy = await insertAdmin(`\ufeff${CLEAN}`);
    expect(await storedBytes(legacy.id)).toBe(CLEAN.length + 3);
    const result = await upsertAdmin(handle.db, { email: CLEAN, password: PASSWORD });
    expect(result.userId).toBe(legacy.id);
    expect(result.created).toBe(false);
    // Constat QA : en base, l'adresse doit être exactement l'adresse propre…
    expect(await storedBytes(legacy.id)).toBe(CLEAN.length);
    // … et la connexion doit marcher, comme pour les autres espaces autour.
    const ok = await login(CLEAN, PASSWORD);
    expect(ok.ok && ok.userId).toBe(legacy.id);
    // Le script doit pouvoir dire que l'adresse a été remise en forme.
    expect(result.previousEmail).toBeDefined();
  });

  it("espaces Unicode variés mêlés (U+3000, U+FEFF, U+2028, tabulation) et majuscules : retrouvé, connexion ensuite", async () => {
    const stored = "\u3000\ufeff\tMehdi.ADMIN@Example.Com\u2028 ";
    const legacy = await insertAdmin(stored);
    const result = await upsertAdmin(handle.db, { email: CLEAN, password: PASSWORD });
    expect(result).toEqual({ userId: legacy.id, created: false, active: true, previousEmail: stored });
    const ok = await login(CLEAN, PASSWORD);
    expect(ok.ok && ok.userId).toBe(legacy.id);
    expect(describeEmailFix(stored, CLEAN)).toBe(
      "L'adresse enregistrée pour ce compte était «\u00a0Mehdi.ADMIN@Example.Com\u00a0», avec des espaces autour\u00a0: elle a été remise en minuscules et sans espaces (mehdi.admin@example.com) pour que la connexion marche.",
    );
  });

  it("avant create-admin, l'ancien mot de passe ne connecte pas (adresse avec espaces) ; après : ancien refusé, sessions fermées, nouveau accepté", async () => {
    const legacy = await insertAdmin(` ${CLEAN} `);
    await storePasswordHash(handle.db, legacy.id, await hashPassword(createAuth(handle.db), OLD_PASSWORD));
    expect((await login(CLEAN, OLD_PASSWORD)).ok).toBe(false);
    await openSession(legacy.id);
    await openSession(legacy.id);

    const result = await upsertAdmin(handle.db, { email: CLEAN, password: PASSWORD });
    expect(result.previousEmail).toBe(` ${CLEAN} `);
    expect(await handle.db.select().from(sessions)).toEqual([]);
    expect(await handle.db.select().from(accounts)).toHaveLength(1);
    expect((await login(CLEAN, OLD_PASSWORD)).ok).toBe(false);
    const ok = await login(CLEAN, PASSWORD);
    expect(ok.ok && ok.home).toBe("/admin");
  });

  it("compte admin désactivé avec des espaces : retrouvé, adresse remise propre, reste désactivé, audit avec l'ancienne adresse", async () => {
    const stored = `\t${CLEAN}\u00a0`;
    const legacy = await insertAdmin(stored, { active: false });
    const result = await upsertAdmin(handle.db, { email: CLEAN, password: PASSWORD });
    expect(result).toEqual({ userId: legacy.id, created: false, active: false, previousEmail: stored });
    const [row] = await handle.db.select().from(users).where(eq(users.id, legacy.id));
    expect(row).toEqual({ ...legacy, email: CLEAN, updatedAt: row!.updatedAt });
    expect((await login(CLEAN, PASSWORD)).ok).toBe(false);
    const audit = await handle.db.select().from(auditLog);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      action: "user.password_reset",
      targetId: legacy.id,
      clientId: null,
      details: { via: "create-admin", previousEmail: stored, email: CLEAN },
    });
  });

  it("le nom passé à create-admin ne renomme pas un compte retrouvé par ses espaces", async () => {
    const legacy = await insertAdmin(` ${CLEAN}`, { name: "Nom d'origine" });
    await upsertAdmin(handle.db, { email: CLEAN, password: PASSWORD, name: "Autre nom" });
    const [row] = await handle.db.select().from(users).where(eq(users.id, legacy.id));
    expect(row?.name).toBe("Nom d'origine");
  });

  it.each([
    ["souligné tapé, lettre enregistrée", "mehdiXadmin@example.com", "mehdi_admin@example.com"],
    ["lettre tapée, souligné enregistré", "mehdi_admin@example.com", "mehdiXadmin@example.com"],
    ["pourcentage enregistré", "mehdi@example.com", "mehdi%@example.com"],
    ["pourcentage seul", "mehdi@example.com", "%"],
    ["barre oblique inverse", "mehdi_a@example.com", "mehdi\\_a@example.com"],
    ["préfixe", "mehdi@example.com", " mehdi@example.co"],
  ])("pas de motif LIKE (%s) : l'autre ligne n'est pas retrouvée ni touchée", async (_label, typed, stored) => {
    const other = await insertAdmin(stored, { name: "Autre" });
    const result = await upsertAdmin(handle.db, { email: typed, password: PASSWORD });
    expect(result.created).toBe(true);
    const rows = await handle.db.select().from(users);
    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.id === other.id)).toEqual(other);
  });

  it("apostrophe, plus et souligné dans l'adresse enregistrée avec des espaces : retrouvée exactement", async () => {
    const stored = "  O'Brien+Tevee_1@Example.com ";
    const legacy = await insertAdmin(stored);
    const result = await upsertAdmin(handle.db, { email: "o'brien+tevee_1@example.com", password: PASSWORD });
    expect(result).toEqual({ userId: legacy.id, created: false, active: true, previousEmail: stored });
    const [row] = await handle.db.select().from(users);
    expect(row?.email).toBe("o'brien+tevee_1@example.com");
  });

  it.each([
    ["espace au milieu", "mehdi.admin @example.com"],
    ["retour à la ligne au milieu", "mehdi.admin\n@example.com"],
    ["U+200B devant", "\u200bmehdi.admin@example.com"],
    ["U+00AD (trait d'union conditionnel) derrière", "mehdi.admin@example.com\u00ad"],
    ["U+180E (ancien espace mongol) derrière", "mehdi.admin@example.com\u180e"],
  ])("%s : non enlevé, un nouvel admin est créé, l'ancienne ligne intacte", async (_label, stored) => {
    const other = await insertAdmin(stored, { name: "Autre" });
    const result = await upsertAdmin(handle.db, { email: CLEAN, password: PASSWORD });
    expect(result.created).toBe(true);
    expect(result).not.toHaveProperty("previousEmail");
    const rows = await handle.db.select().from(users);
    expect(rows.find((r) => r.id === other.id)).toEqual(other);
  });

  it("trois comptes aux espaces près : refus « plusieurs comptes », rien n'est changé (ni compte, ni mot de passe, ni session, ni audit)", async () => {
    const a = await insertAdmin(CLEAN, { name: "A" });
    const b = await insertAdmin(` ${CLEAN}`, { name: "B" });
    const c = await insertAdmin(`${CLEAN}\t`, { name: "C" });
    await storePasswordHash(handle.db, a.id, await hashPassword(createAuth(handle.db), OLD_PASSWORD));
    await openSession(a.id);
    const accountsBefore = await handle.db.select().from(accounts);
    const sessionsBefore = await handle.db.select().from(sessions);
    await expect(upsertAdmin(handle.db, { email: CLEAN, password: PASSWORD })).rejects.toThrow(
      new ValidationError(ADMIN_EMAIL_DUPLICATE),
    );
    expect(await handle.db.select().from(users).orderBy(asc(users.name))).toEqual([a, b, c]);
    expect(await handle.db.select().from(accounts)).toEqual(accountsBefore);
    expect(await handle.db.select().from(sessions)).toEqual(sessionsBefore);
    expect(await handle.db.select().from(auditLog)).toHaveLength(0);
    expect((await login(CLEAN, OLD_PASSWORD)).ok).toBe(true);
  });

  it("deux comptes client aux espaces près : refus « plusieurs comptes », aucun touché", async () => {
    const [client] = await handle.db.insert(clients).values({ name: "Le Comptoir" }).returning();
    const twins = await handle.db
      .insert(users)
      .values([
        { email: "gerant@example.com", name: "G1", role: "client" as const, clientId: client!.id },
        { email: " Gerant@example.com", name: "G2", role: "client" as const, clientId: client!.id },
      ])
      .returning();
    await expect(upsertAdmin(handle.db, { email: "gerant@example.com", password: PASSWORD })).rejects.toThrow(
      ADMIN_EMAIL_DUPLICATE,
    );
    expect(await handle.db.select().from(users).orderBy(asc(users.name))).toEqual(twins);
  });

  it("compte client désactivé enregistré avec des espaces : refus « compte client », rien n'est changé", async () => {
    const [client] = await handle.db.insert(clients).values({ name: "Le Comptoir" }).returning();
    const [gerant] = await handle.db
      .insert(users)
      .values({ email: "\u3000gerant@example.com ", name: "G", role: "client", clientId: client!.id, active: false })
      .returning();
    await expect(upsertAdmin(handle.db, { email: "GERANT@example.com", password: PASSWORD })).rejects.toThrow(
      new ValidationError(CLIENT_REFUSED),
    );
    expect(await handle.db.select().from(users)).toEqual([gerant]);
    expect(await handle.db.select().from(accounts)).toHaveLength(0);
    expect(await handle.db.select().from(auditLog)).toHaveLength(0);
  });

  it("isolation : un admin créé ou corrigé ne touche aucun compte client, ni leurs mots de passe ni leurs sessions", async () => {
    const [c1] = await handle.db.insert(clients).values({ name: "Le Comptoir" }).returning();
    const [c2] = await handle.db.insert(clients).values({ name: "La Fabrique" }).returning();
    const clientRows = await handle.db
      .insert(users)
      .values([
        { email: " gerant@comptoir.example.com ", name: "G1", role: "client" as const, clientId: c1!.id },
        { email: "Employe@Comptoir.Example.com", name: "E1", role: "client" as const, clientId: c1!.id },
        { email: "gerant@fabrique.example.com", name: "G2", role: "client" as const, clientId: c2!.id },
        { email: "mehdi.admin@example.co", name: "Presque", role: "client" as const, clientId: c2!.id },
      ])
      .returning();
    for (const row of clientRows) {
      await storePasswordHash(handle.db, row.id, await hashPassword(createAuth(handle.db), OLD_PASSWORD));
      await openSession(row.id);
    }
    const accountsBefore = await handle.db.select().from(accounts).orderBy(asc(accounts.id));
    const sessionsBefore = await handle.db.select().from(sessions).orderBy(asc(sessions.id));
    const legacy = await insertAdmin(` Mehdi.Admin@Example.com\t`);

    const fixed = await upsertAdmin(handle.db, { email: CLEAN, password: PASSWORD });
    expect(fixed.userId).toBe(legacy.id);
    const created = await upsertAdmin(handle.db, { email: "autre.admin@example.com", password: PASSWORD });
    expect(created.created).toBe(true);

    const clientIds = new Set(clientRows.map((r) => r.id));
    const after = (await handle.db.select().from(users)).filter((r) => clientIds.has(r.id));
    expect(after.sort((x, y) => x.name.localeCompare(y.name))).toEqual(
      [...clientRows].sort((x, y) => x.name.localeCompare(y.name)),
    );
    const accountsAfter = (await handle.db.select().from(accounts).orderBy(asc(accounts.id))).filter((a) =>
      clientIds.has(a.userId),
    );
    expect(accountsAfter).toEqual(accountsBefore);
    const sessionsAfter = (await handle.db.select().from(sessions).orderBy(asc(sessions.id))).filter((s) =>
      clientIds.has(s.userId),
    );
    expect(sessionsAfter).toEqual(sessionsBefore);
    const audit = await handle.db.select().from(auditLog);
    expect(audit.every((e) => e.clientId === null && !clientIds.has(e.targetId ?? ""))).toBe(true);
    const admins = await handle.db.select().from(users).where(eq(users.role, "admin"));
    expect(admins.every((r) => r.clientId === null)).toBe(true);
  });
});

describe("T200 QA — npm run create-admin (script réel, cas limites)", () => {
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  const TSX = path.join(ROOT, "node_modules/.bin/tsx");
  const TIMEOUT = 180_000;
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "tevee-t200qa-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function run(databaseUrl: string, args: string[], input = "") {
    const r = spawnSync(TSX, ["--conditions=react-server", "scripts/create-admin.ts", ...args], {
      cwd: ROOT,
      env: { ...process.env, NODE_ENV: "development", DATABASE_URL: databaseUrl },
      encoding: "utf8",
      input,
      timeout: TIMEOUT / 6,
    });
    return { status: r.status, stdout: r.stdout, out: `${r.stdout}\n${r.stderr}` };
  }

  const noPasswordQuestion = (out: string) => !out.includes("Mot de passe") && !out.includes("Confirmez");

  it(
    "entrée redirigée : vide, ligne vide, espaces seuls, adresse invalide sans retour à la ligne, --email= ; adresse valide puis fin de l'entrée",
    () => {
      const base = path.join(dir, "entrees", "base");
      const url = `pglite:${base}`;

      // Rien du tout : la question de l'adresse est posée, puis « Entrée terminée ».
      const empty = run(url, [], "");
      expect(empty.status).toBe(1);
      expect(empty.stdout).toContain("E-mail de l'admin\u00a0: ");
      expect(empty.out).toContain("\u00c9chec\u00a0: Entrée terminée avant la fin des questions.");
      expect(noPasswordQuestion(empty.out)).toBe(true);

      for (const input of ["\n", "   \t \n", "mehdi..admin@example.com", "\u00e9lodie@example.com\r\n"]) {
        const r = run(url, [], input);
        expect({ input, status: r.status }).toEqual({ input, status: 1 });
        expect(r.out).toContain(`\u00c9chec\u00a0: ${ADMIN_EMAIL_REFUSED}`);
        expect(noPasswordQuestion(r.out)).toBe(true);
        expect(r.out).not.toContain("Entrée terminée");
      }

      const inline = run(url, ["--email="]);
      expect(inline.status).toBe(1);
      expect(inline.stdout).not.toContain("E-mail de l'admin");
      expect(inline.out).toContain(`\u00c9chec\u00a0: ${ADMIN_EMAIL_REFUSED}`);
      expect(noPasswordQuestion(inline.out)).toBe(true);

      const inlineBad = run(url, ["--email=mehdi admin@example.com", "--password", PASSWORD]);
      expect(inlineBad.status).toBe(1);
      expect(inlineBad.out).toContain(`\u00c9chec\u00a0: ${ADMIN_EMAIL_REFUSED}`);

      // Adresse valide (sans retour à la ligne final) puis fin : le mot de passe est demandé, rien n'est créé.
      const cut = run(url, [], CLEAN);
      expect(cut.status).toBe(1);
      expect(cut.stdout).toContain("E-mail de l'admin\u00a0: Mot de passe (12 caractères minimum)\u00a0: ");
      expect(cut.out).toContain("\u00c9chec\u00a0: Entrée terminée avant la fin des questions.");
      expect(cut.out).not.toContain(ADMIN_EMAIL_REFUSED);
      expect(existsSync(path.join(dir, "entrees"))).toBe(false);
    },
    TIMEOUT,
  );

  it(
    "la base est refusée avant l'adresse : mémoire, PostgreSQL sans --force-postgres, PostgreSQL injoignable ; aucune question",
    () => {
      const memory = run("pglite:memory", ["--email", "mehdi..admin@example.com"]);
      expect(memory.status).toBe(1);
      expect(memory.out).toContain("DATABASE_URL désigne une base en mémoire");
      expect(memory.out).not.toContain(ADMIN_EMAIL_REFUSED);

      const pgAsked = run("postgres://u:p@127.0.0.1:1/tevee", [], "mehdi..admin@example.com\n");
      expect(pgAsked.status).toBe(1);
      expect(pgAsked.out).toContain("DATABASE_URL ne désigne pas une base PGlite");
      expect(pgAsked.stdout).not.toContain("E-mail de l'admin");
      expect(pgAsked.out).not.toContain(ADMIN_EMAIL_REFUSED);

      const pgFlag = run("postgres://u:p@127.0.0.1:1/tevee", ["--email", "<mehdi@example.com>"]);
      expect(pgFlag.status).toBe(1);
      expect(pgFlag.out).toContain("DATABASE_URL ne désigne pas une base PGlite");
      expect(pgFlag.out).not.toContain(ADMIN_EMAIL_REFUSED);

      // Base PostgreSQL injoignable : c'est la base qui est signalée (ordre T63 inchangé), sans pile ni adresse.
      const down = run("postgres://u:p@127.0.0.1:1/tevee", ["--force-postgres", "--email", "a..b@example.com"]);
      expect(down.status).toBe(1);
      expect(down.out).toContain("\u00c9chec\u00a0: ");
      expect(down.out).not.toContain(ADMIN_EMAIL_REFUSED);
      expect(down.out).not.toContain("a..b@example.com");
      expect(down.out).not.toMatch(/^\s+at /m);
      expect(noPasswordQuestion(down.out)).toBe(true);
    },
    TIMEOUT,
  );

  it(
    "compte désactivé retouché avec des espaces : phrase « remise en forme » puis « Attention » ; --email=… en ligne ; base ensuite propre",
    async () => {
      const url = `pglite:${path.join(dir, "base")}`;
      const first = run(url, [`--email=${CLEAN}`, `--password=${PASSWORD}`]);
      expect(first.status).toBe(0);
      expect(first.stdout).toContain(`Compte admin créé pour ${CLEAN}.`);

      const stored = "\u3000Mehdi.Admin@Example.com ";
      let h = createDatabase(url);
      try {
        await h.db.update(users).set({ email: stored, active: false });
      } finally {
        await h.close();
      }

      const second = run(url, [], `  MEHDI.admin@example.com\n${PASSWORD}\n${PASSWORD}\n`);
      expect(second.status).toBe(0);
      expect(second.stdout).toContain(
        `Le compte ${CLEAN} existait déjà\u00a0: son mot de passe a été remplacé et ses sessions fermées.\n` +
          `${describeEmailFix(stored, CLEAN)}\n` +
          "Attention\u00a0: ce compte est désactivé, il ne pourra pas se connecter.\n",
      );
      expect(second.stdout).toContain("«\u00a0Mehdi.Admin@Example.com\u00a0», avec des espaces autour");
      expect(second.out).not.toContain(PASSWORD);
      expect(second.out).not.toContain("\u3000");

      h = createDatabase(url);
      try {
        const rows = await h.db.select().from(users);
        expect(rows.map((u) => [u.email, u.active])).toEqual([[CLEAN, false]]);
        const audit = await h.db.select().from(auditLog).orderBy(asc(auditLog.createdAt));
        expect(audit.map((e) => e.action)).toEqual(["user.create", "user.password_reset"]);
        expect(audit[1]?.details).toEqual({ via: "create-admin", previousEmail: stored, email: CLEAN });
        expect(JSON.stringify(audit)).not.toContain(PASSWORD);
      } finally {
        await h.close();
      }
    },
    TIMEOUT,
  );
});
