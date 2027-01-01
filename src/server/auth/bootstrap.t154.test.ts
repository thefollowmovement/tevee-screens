// T154 : `create-admin` sur un admin enregistré en base avec une adresse en
// majuscules (retouche à la main seulement). better-auth cherche l'adresse
// tapée mise en minuscules, telle quelle : create-admin remet donc l'adresse
// de CE compte en minuscules, sans toucher aux autres comptes.
import { asc, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { accounts, auditLog, clients, sessions, users } from "@/server/db/schema";
import { createDatabase, type DatabaseHandle } from "@/server/db/unsafe-system";
import { createAuth } from "./better-auth";
import { upsertAdmin } from "./bootstrap";
import { LoginRateLimiter } from "./login-rate-limit";
import { hashPassword, storePasswordHash } from "./passwords";
import { createAuthService } from "./session";

const PASSWORD = "un-mot-de-passe-solide";
const OTHER_PASSWORD = "autre-mot-de-passe-42";

describe("T154 — create-admin sur une adresse enregistrée en majuscules", () => {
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

  let tokenCounter = 0;
  async function openSession(userId: string): Promise<string> {
    const [row] = await handle.db
      .insert(sessions)
      .values({ userId, token: `jeton-t154-${++tokenCounter}`, expiresAt: new Date(Date.now() + 3_600_000) })
      .returning();
    return row!.id;
  }

  async function snapshotOf(userId: string) {
    const [user] = await handle.db.select().from(users).where(eq(users.id, userId));
    const account = await handle.db.select().from(accounts).where(eq(accounts.userId, userId));
    const userSessions = await handle.db.select().from(sessions).where(eq(sessions.userId, userId)).orderBy(asc(sessions.id));
    return { user, account, sessions: userSessions };
  }

  it("critère 1 : admin « Mehdi.Admin@Example.com », create-admin en minuscules, puis connexion réussie", async () => {
    await handle.db.insert(users).values({ email: "Mehdi.Admin@Example.com", name: "Mehdi", role: "admin" });
    await upsertAdmin(handle.db, { email: "mehdi.admin@example.com", password: PASSWORD });
    const s = service();
    const login = await s.signIn({ email: "mehdi.admin@example.com", password: PASSWORD, ip: "192.0.2.20" });
    expect(login.ok && login.home).toBe("/admin");
    // Tapée comme avant la correction : la connexion la met en minuscules, elle passe aussi.
    const typed = await s.signIn({ email: "Mehdi.Admin@Example.com", password: PASSWORD, ip: "192.0.2.21" });
    expect(typed.ok && typed.home).toBe("/admin");
    expect((await s.signIn({ email: "mehdi.admin@example.com", password: OTHER_PASSWORD, ip: "192.0.2.22" })).ok).toBe(false);
  });

  it("critère 4 : adresse en minuscules ; nom, rôle, état et langue inchangés ; ses sessions fermées ; trace dans l'audit", async () => {
    const [legacy] = await handle.db
      .insert(users)
      .values({ email: "Mehdi.Admin@Example.com", name: "Mehdi", role: "admin", locale: "en" })
      .returning();
    await openSession(legacy!.id);
    await upsertAdmin(handle.db, { email: "mehdi.admin@example.com", password: PASSWORD, name: "Autre nom ignoré" });
    const [row] = await handle.db.select().from(users).where(eq(users.id, legacy!.id));
    expect(row).toEqual({ ...legacy, email: "mehdi.admin@example.com", updatedAt: row!.updatedAt });
    // Règle existante : remplacer le mot de passe ferme toutes les sessions du compte.
    expect(await handle.db.select().from(sessions).where(eq(sessions.userId, legacy!.id))).toEqual([]);
    const audit = await handle.db.select().from(auditLog);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      action: "user.password_reset",
      targetId: legacy!.id,
      details: { via: "create-admin", previousEmail: "Mehdi.Admin@Example.com", email: "mehdi.admin@example.com" },
    });
    expect(JSON.stringify(audit)).not.toContain(PASSWORD);
  });

  it("adresse déjà en minuscules : la ligne du compte n'est pas réécrite, audit sans changement d'adresse", async () => {
    const first = await upsertAdmin(handle.db, { email: "mehdi@example.com", password: PASSWORD });
    const [before] = await handle.db.select().from(users).where(eq(users.id, first.userId));
    await upsertAdmin(handle.db, { email: "MEHDI@example.com", password: OTHER_PASSWORD });
    const [after] = await handle.db.select().from(users).where(eq(users.id, first.userId));
    expect(after).toEqual(before);
    const resets = await handle.db.select().from(auditLog).where(eq(auditLog.action, "user.password_reset"));
    expect(resets.map((r) => r.details)).toEqual([{ via: "create-admin" }]);
  });

  it("critère 3 : les autres comptes (autre admin, comptes clients, même en majuscules) ne bougent pas", async () => {
    const [client] = await handle.db.insert(clients).values({ name: "Le Comptoir" }).returning();
    const [otherAdmin] = await handle.db
      .insert(users)
      .values({ email: "Autre.Admin@Example.com", name: "Autre", role: "admin" })
      .returning();
    const [gerant] = await handle.db
      .insert(users)
      .values({ email: "Gerant@Comptoir.Example.com", name: "Gérant", role: "client", clientId: client!.id })
      .returning();
    const [employe] = await handle.db
      .insert(users)
      .values({ email: "employe@comptoir.example.com", name: "Employé", role: "client", clientId: client!.id })
      .returning();
    const auth = createAuth(handle.db);
    for (const u of [otherAdmin!, gerant!, employe!]) {
      await storePasswordHash(handle.db, u.id, await hashPassword(auth, OTHER_PASSWORD));
      await openSession(u.id);
    }
    const before = await Promise.all([otherAdmin!, gerant!, employe!].map((u) => snapshotOf(u.id)));

    await handle.db.insert(users).values({ email: "Mehdi.Admin@Example.com", name: "Mehdi", role: "admin" });
    await upsertAdmin(handle.db, { email: "mehdi.admin@example.com", password: PASSWORD });

    const after = await Promise.all([otherAdmin!, gerant!, employe!].map((u) => snapshotOf(u.id)));
    expect(after).toEqual(before);
    expect(after.every((s) => s.sessions.length === 1 && s.account.length === 1)).toBe(true);
    // L'employé (adresse déjà en minuscules) se connecte toujours avec SON mot de passe, pas avec celui de l'admin.
    const s = service();
    expect((await s.signIn({ email: "employe@comptoir.example.com", password: PASSWORD, ip: "192.0.2.30" })).ok).toBe(false);
    const employeLogin = await s.signIn({ email: "employe@comptoir.example.com", password: OTHER_PASSWORD, ip: "192.0.2.31" });
    expect(employeLogin.ok && employeLogin.userId).toBe(employe!.id);
    expect(employeLogin.ok && employeLogin.home).toBe("/ecrans");
  });

  it("compte client en majuscules : refusé, son adresse n'est PAS remise en minuscules, rien n'est écrit", async () => {
    const [client] = await handle.db.insert(clients).values({ name: "Le Comptoir" }).returning();
    const [gerant] = await handle.db
      .insert(users)
      .values({ email: "Gerant@Comptoir.Example.com", name: "G", role: "client", clientId: client!.id })
      .returning();
    await expect(upsertAdmin(handle.db, { email: "gerant@comptoir.example.com", password: PASSWORD })).rejects.toThrow(
      /compte client/,
    );
    const [row] = await handle.db.select().from(users).where(eq(users.id, gerant!.id));
    expect(row).toEqual(gerant);
    expect(await handle.db.select().from(accounts)).toHaveLength(0);
    expect(await handle.db.select().from(auditLog)).toHaveLength(0);
  });

  it("deux comptes à la casse près (impossible avec l'index unique, simulé sans lui) : refus clair, aucun des deux n'est touché", async () => {
    await handle.db.execute(sql`drop index users_email_lower_idx`);
    const twins = await handle.db
      .insert(users)
      .values([
        { email: "Mehdi.Admin@Example.com", name: "Un", role: "admin" },
        { email: "mehdi.admin@example.com", name: "Deux", role: "admin" },
      ])
      .returning();
    await expect(upsertAdmin(handle.db, { email: "mehdi.admin@example.com", password: PASSWORD })).rejects.toThrow(
      "Plusieurs comptes ont déjà cette adresse (aux majuscules ou aux espaces près)\u00a0: rien n'a été changé. Supprimez ou renommez l'un de ces comptes dans la base, puis relancez la commande.",
    );
    expect(await handle.db.select().from(users).orderBy(asc(users.name))).toEqual(
      [...twins].sort((a, b) => a.name.localeCompare(b.name)),
    );
    expect(await handle.db.select().from(accounts)).toHaveLength(0);
    expect(await handle.db.select().from(auditLog)).toHaveLength(0);
  });

  it("l'index unique empêche bien deux comptes à la casse près (la remise en minuscules ne peut pas créer de doublon)", async () => {
    await handle.db.insert(users).values({ email: "Mehdi.Admin@Example.com", name: "Un", role: "admin" });
    await expect(
      handle.db.insert(users).values({ email: "mehdi.admin@example.com", name: "Deux", role: "admin" }),
    ).rejects.toThrow();
  });
});
