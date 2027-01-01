// T200 (QA, tour 2) : cas limites de la correction « adresse relue par ses
// octets » (`storedHex` dans `upsertAdmin`). La lecture de PGlite enlève un
// U+FEFF de tête d'une valeur texte : on vérifie donc toujours l'adresse EN
// BASE par ses octets (`encode(convert_to(email, 'UTF8'), 'hex')`), jamais par
// la valeur relue. Adresses en `example.com` ; caractères non ASCII écrits en
// séquences d'échappement. Aucune date fixe (règle T38).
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
import { ADMIN_EMAIL_DUPLICATE, ADMIN_EMAIL_REFUSED, describeEmailFix, upsertAdmin } from "./bootstrap";
import { ValidationError } from "./errors";
import { LoginRateLimiter } from "./login-rate-limit";
import { hashPassword, storePasswordHash } from "./passwords";
import { createAuthService } from "./session";

const PASSWORD = "un-mot-de-passe-solide";
const OLD_PASSWORD = "ancien-mot-de-passe-2025";
const CLEAN = "mehdi.admin@example.com";
const BOM = "\ufeff";
const CLIENT_REFUSED = "Cet e-mail appartient déjà à un compte client\u00a0: choisissez une autre adresse.";

const hexOf = (value: string) => Buffer.from(value, "utf8").toString("hex");

describe("T200 QA tour 2 — adresse enregistrée avec des U+FEFF (octets exacts)", () => {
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
      ip: `198.51.100.${(++ipCounter % 200) + 1}`,
    });

  async function insertAdmin(email: string, values: Partial<typeof users.$inferInsert> = {}) {
    const [row] = await handle.db.insert(users).values({ email, name: "Mehdi", role: "admin", ...values }).returning();
    return row!;
  }

  /** Octets exacts de l'adresse en base (hex), sans passer par la lecture texte de PGlite. */
  async function storedHex(userId: string): Promise<string | undefined> {
    const [row] = await handle.db
      .select({ hex: sql<string>`encode(convert_to(${users.email}, 'UTF8'), 'hex')` })
      .from(users)
      .where(eq(users.id, userId));
    return row?.hex;
  }

  /** `details.previousEmail` de l'audit, relu par ses octets (jsonb -> texte -> octets). */
  async function auditPreviousHex(): Promise<string[]> {
    const rows = await handle.db
      .select({ hex: sql<string>`encode(convert_to(${auditLog.details} ->> 'previousEmail', 'UTF8'), 'hex')` })
      .from(auditLog)
      .orderBy(asc(auditLog.createdAt));
    return rows.map((r) => r.hex);
  }

  it("la lecture de PGlite enlève bien un U+FEFF de tête (raison de la correction ; si ce test change, la correction reste juste)", async () => {
    const row = await insertAdmin(`${BOM}${CLEAN}`);
    expect(await storedHex(row.id)).toBe(hexOf(`${BOM}${CLEAN}`));
    // Constat, pas une exigence : on note seulement ce que fait PGlite aujourd'hui.
    const [read] = await handle.db.select().from(users).where(eq(users.id, row.id));
    expect([`${BOM}${CLEAN}`, CLEAN]).toContain(read!.email);
  });

  it.each([
    ["deux U+FEFF devant", `${BOM}${BOM}${CLEAN}`, "sans espaces"],
    ["trois U+FEFF devant", `${BOM}${BOM}${BOM}${CLEAN}`, "sans espaces"],
    ["un U+FEFF derrière", `${CLEAN}${BOM}`, "sans espaces"],
    ["U+FEFF devant et derrière", `${BOM}${CLEAN}${BOM}`, "sans espaces"],
    ["U+FEFF, espace, insécable, tabulation et majuscules", `${BOM} \u00a0Mehdi.Admin@EXAMPLE.com${BOM}\t`, "en minuscules et sans espaces"],
    ["espace PUIS U+FEFF devant (le U+FEFF n'est pas en tête)", ` ${BOM}${CLEAN}`, "sans espaces"],
    ["U+FEFF puis majuscules seules", `${BOM}MEHDI.ADMIN@EXAMPLE.COM`, "en minuscules et sans espaces"],
  ])(
    "%s : même compte, octets en base = adresse propre, résultat et audit avec l'adresse EXACTE, phrase juste, connexion",
    async (_label, stored, how) => {
      const legacy = await insertAdmin(stored);
      await storePasswordHash(handle.db, legacy.id, await hashPassword(createAuth(handle.db), OLD_PASSWORD));
      expect(await storedHex(legacy.id)).toBe(hexOf(stored));

      const result = await upsertAdmin(handle.db, { email: "Mehdi.Admin@Example.com", password: PASSWORD });
      // Rien de plus dans le résultat (pas de `storedHex` qui fuirait).
      expect(result).toEqual({ userId: legacy.id, created: false, active: true, previousEmail: stored });
      expect(hexOf(result.previousEmail!)).toBe(hexOf(stored));
      expect(await storedHex(legacy.id)).toBe(hexOf(CLEAN));
      expect(await handle.db.select().from(users)).toHaveLength(1);

      const audit = await handle.db.select().from(auditLog);
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ action: "user.password_reset", targetId: legacy.id, clientId: null });
      expect(await auditPreviousHex()).toEqual([hexOf(stored)]);
      expect(JSON.stringify(audit)).not.toContain(PASSWORD);

      const phrase = describeEmailFix(result.previousEmail!, CLEAN);
      expect(phrase).toContain(`, avec des espaces autour\u00a0: elle a été remise ${how} (${CLEAN})`);
      expect(phrase).not.toContain(BOM);
      expect(phrase).not.toContain(PASSWORD);

      expect((await login(CLEAN, OLD_PASSWORD)).ok).toBe(false);
      const ok = await login(CLEAN, PASSWORD);
      expect(ok.ok && ok.userId).toBe(legacy.id);

      // Deuxième passage : l'adresse est propre, plus de « remise en forme ».
      const again = await upsertAdmin(handle.db, { email: CLEAN, password: PASSWORD });
      expect(again).toEqual({ userId: legacy.id, created: false, active: true });
      expect((await handle.db.select().from(auditLog).orderBy(asc(auditLog.createdAt)))[1]?.details).toEqual({
        via: "create-admin",
      });
    },
  );

  it("adresse déjà propre (octets identiques) : aucune remise en forme, audit sans ancienne adresse", async () => {
    const legacy = await insertAdmin(CLEAN);
    const result = await upsertAdmin(handle.db, { email: ` ${CLEAN}\t`, password: PASSWORD });
    expect(result).toEqual({ userId: legacy.id, created: false, active: true });
    const [audit] = await handle.db.select().from(auditLog);
    expect(audit?.details).toEqual({ via: "create-admin" });
  });

  it.each([
    ["U+FEFF au milieu", `mehdi.admin${BOM}@example.com`],
    ["accent, espaces autour", " m\u00e9hdi.admin@example.com\u00a0"],
    ["accent décomposé (e + U+0301), U+FEFF devant", `${BOM}me\u0301hdi.admin@example.com`],
    ["domaine accentué, U+FEFF et majuscules", `${BOM}Mehdi.Admin@Ex\u00e4mple.com `],
  ])("%s : pas la même adresse, un nouvel admin est créé, l'ancienne ligne intacte (octets compris)", async (_label, stored) => {
    const other = await insertAdmin(stored, { name: "Autre" });
    const result = await upsertAdmin(handle.db, { email: CLEAN, password: PASSWORD });
    expect(result.created).toBe(true);
    expect(result).not.toHaveProperty("previousEmail");
    expect(await storedHex(other.id)).toBe(hexOf(stored));
    expect(await handle.db.select().from(users)).toHaveLength(2);
  });

  it("adresse accentuée tapée (même avec U+FEFF et espaces) : refus ADMIN_EMAIL_REFUSED, la ligne accentuée intacte", async () => {
    const stored = `${BOM} m\u00e9hdi@example.com `;
    const other = await insertAdmin(stored);
    for (const typed of ["m\u00e9hdi@example.com", `${BOM}m\u00e9hdi@example.com `, stored]) {
      await expect(upsertAdmin(handle.db, { email: typed, password: PASSWORD })).rejects.toThrow(
        new ValidationError(ADMIN_EMAIL_REFUSED),
      );
    }
    expect(await storedHex(other.id)).toBe(hexOf(stored));
    expect(await handle.db.select().from(auditLog)).toHaveLength(0);
  });

  it.each([
    ["U+FEFF devant + adresse propre", [`${BOM}${CLEAN}`, CLEAN]],
    ["U+FEFF devant + deux U+FEFF devant", [`${BOM}${CLEAN}`, `${BOM}${BOM}${CLEAN}`]],
    ["U+FEFF devant + U+FEFF derrière en majuscules", [`${BOM}${CLEAN}`, `Mehdi.Admin@Example.com${BOM}`]],
  ])("doublons (%s) : refus « plusieurs comptes », octets, mots de passe, sessions et audit inchangés", async (_label, emails) => {
    const rows = [];
    for (const [i, email] of emails.entries()) rows.push(await insertAdmin(email, { name: `A${i}` }));
    await storePasswordHash(handle.db, rows[0]!.id, await hashPassword(createAuth(handle.db), OLD_PASSWORD));
    await handle.db
      .insert(sessions)
      .values({ userId: rows[0]!.id, token: "jeton-t200qa2-doublon", expiresAt: new Date(Date.now() + 3_600_000) });
    const accountsBefore = await handle.db.select().from(accounts);
    await expect(upsertAdmin(handle.db, { email: CLEAN, password: PASSWORD })).rejects.toThrow(
      new ValidationError(ADMIN_EMAIL_DUPLICATE),
    );
    for (const [i, row] of rows.entries()) expect(await storedHex(row.id)).toBe(hexOf(emails[i]!));
    expect(await handle.db.select().from(accounts)).toEqual(accountsBefore);
    expect(await handle.db.select().from(sessions)).toHaveLength(1);
    expect(await handle.db.select().from(auditLog)).toHaveLength(0);
  });

  it("admin U+FEFF devant + client à l'adresse propre : refus « plusieurs comptes », aucun des deux touché", async () => {
    const [client] = await handle.db.insert(clients).values({ name: "Le Comptoir" }).returning();
    const admin = await insertAdmin(`${BOM}${CLEAN}`);
    const [gerant] = await handle.db
      .insert(users)
      .values({ email: CLEAN, name: "G", role: "client", clientId: client!.id })
      .returning();
    await expect(upsertAdmin(handle.db, { email: CLEAN, password: PASSWORD })).rejects.toThrow(ADMIN_EMAIL_DUPLICATE);
    expect(await storedHex(admin.id)).toBe(hexOf(`${BOM}${CLEAN}`));
    expect(await storedHex(gerant!.id)).toBe(hexOf(CLEAN));
    expect(await handle.db.select().from(accounts)).toHaveLength(0);
  });

  it.each([
    ["un U+FEFF devant", `${BOM}gerant@example.com`],
    ["deux U+FEFF devant, majuscules, U+FEFF derrière", `${BOM}${BOM}Gerant@Example.com${BOM}`],
  ])("compte client %s : refus « compte client », octets inchangés, ni mot de passe ni audit", async (_label, stored) => {
    const [client] = await handle.db.insert(clients).values({ name: "Le Comptoir" }).returning();
    const [gerant] = await handle.db
      .insert(users)
      .values({ email: stored, name: "G", role: "client", clientId: client!.id })
      .returning();
    await expect(upsertAdmin(handle.db, { email: "gerant@example.com", password: PASSWORD })).rejects.toThrow(
      new ValidationError(CLIENT_REFUSED),
    );
    expect(await storedHex(gerant!.id)).toBe(hexOf(stored));
    const [row] = await handle.db.select().from(users);
    expect(row?.role).toBe("client");
    expect(await handle.db.select().from(accounts)).toHaveLength(0);
    expect(await handle.db.select().from(auditLog)).toHaveLength(0);
  });
});

describe("T200 QA tour 2 — npm run create-admin (script réel) sur une adresse avec U+FEFF", () => {
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  const TSX = path.join(ROOT, "node_modules/.bin/tsx");
  const TIMEOUT = 180_000;
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "tevee-t200qa2-"));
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
      timeout: TIMEOUT / 4,
    });
    return { status: r.status, stdout: r.stdout, out: `${r.stdout}\n${r.stderr}` };
  }

  async function withDb<T>(url: string, fn: (h: DatabaseHandle) => Promise<T>): Promise<T> {
    const h = createDatabase(url);
    try {
      return await fn(h);
    } finally {
      await h.close();
    }
  }

  const hexEmails = (h: DatabaseHandle) =>
    h.db
      .select({ hex: sql<string>`encode(convert_to(${users.email}, 'UTF8'), 'hex')` })
      .from(users)
      .then((rows) => rows.map((r) => r.hex));

  it(
    "deux U+FEFF devant (retouche à la main) puis U+FEFF + majuscules : phrase « sans espaces » puis « en minuscules et sans espaces », base propre, audit exact",
    async () => {
      const url = `pglite:${path.join(dir, "base")}`;
      const first = run(url, [`--email=${CLEAN}`, `--password=${PASSWORD}`]);
      expect(first.status).toBe(0);

      const stored1 = `${BOM}${BOM}${CLEAN}`;
      await withDb(url, (h) => h.db.update(users).set({ email: stored1 }));
      const second = run(url, ["--email", CLEAN], `${PASSWORD}\n${PASSWORD}\n`);
      expect(second.status).toBe(0);
      expect(second.stdout).toContain(
        `Le compte ${CLEAN} existait déjà\u00a0: son mot de passe a été remplacé et ses sessions fermées.\n` +
          `L'adresse enregistrée pour ce compte était «\u00a0${CLEAN}\u00a0», avec des espaces autour\u00a0: elle a été remise sans espaces (${CLEAN}) pour que la connexion marche.\n`,
      );
      expect(second.out).not.toContain(BOM);
      expect(second.out).not.toContain(PASSWORD);

      const stored2 = `${BOM}Mehdi.Admin@Example.com${BOM} `;
      await withDb(url, (h) => h.db.update(users).set({ email: stored2 }));
      const third = run(url, [], ` Mehdi.Admin@Example.com\n${PASSWORD}\n${PASSWORD}\n`);
      expect(third.status).toBe(0);
      expect(third.stdout).toContain(
        `L'adresse enregistrée pour ce compte était «\u00a0Mehdi.Admin@Example.com\u00a0», avec des espaces autour\u00a0: elle a été remise en minuscules et sans espaces (${CLEAN}) pour que la connexion marche.\n`,
      );
      expect(third.out).not.toContain(BOM);

      // Quatrième passage : plus de phrase de remise en forme.
      const fourth = run(url, ["--email", CLEAN, "--password", PASSWORD]);
      expect(fourth.status).toBe(0);
      expect(fourth.stdout).not.toContain("L'adresse enregistrée");

      await withDb(url, async (h) => {
        expect(await hexEmails(h)).toEqual([hexOf(CLEAN)]);
        const audit = await h.db
          .select({
            action: auditLog.action,
            prevHex: sql<string | null>`encode(convert_to(${auditLog.details} ->> 'previousEmail', 'UTF8'), 'hex')`,
          })
          .from(auditLog)
          .orderBy(asc(auditLog.createdAt));
        expect(audit).toEqual([
          { action: "user.create", prevHex: null },
          { action: "user.password_reset", prevHex: hexOf(stored1) },
          { action: "user.password_reset", prevHex: hexOf(stored2) },
          { action: "user.password_reset", prevHex: null },
        ]);
      });
    },
    TIMEOUT,
  );
});
