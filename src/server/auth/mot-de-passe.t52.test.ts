// T52 — nouveau mot de passe initial d'un utilisateur client : qui a le droit,
// sur qui, tout ou rien, et vérification par la VRAIE connexion better-auth.
import { eq, is, sql } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as schema from "@/server/db/schema";
import { createDataAccess, type AccessContext } from "./index";
import { createAuthFixture, EMAILS, PASSWORDS, requestHeadersFrom, type AuthFixture } from "./auth-test-helpers";
import { AccessDeniedError, NotFoundError, ValidationError } from "./errors";
import { hashPassword, storePasswordHash } from "./passwords";

const { accounts, auditLog, clients, sessions, userRestaurants, users } = schema;
const COLLEGUE = { email: "collegue@comptoir.example.com", password: "collegue-mot-de-passe" };

let f: AuthFixture;
let admin: AccessContext;
let collegue: string;
let ip = 0;

beforeEach(async () => {
  f = await createAuthFixture();
  admin = { userId: f.ids.admin, role: "admin", clientId: null };
  const [row] = await f.handle.db
    .insert(users)
    .values({ email: COLLEGUE.email, name: "Collègue", role: "client", clientId: f.ids.A })
    .returning();
  collegue = row!.id;
  await storePasswordHash(f.handle.db, collegue, await hashPassword(f.auth, COLLEGUE.password));
});
afterEach(() => f.close());

const signIn = (email: string, password: string) => f.service.signIn({ email, password, ip: `203.0.113.${(ip += 1) % 250}` });
const reset = (ctx: AccessContext, clientId: unknown, userId: unknown) =>
  f.service.resetClientUserPassword(ctx, { clientId, userId });
/** Moyens de connexion, sessions et journal : ce qui ne doit pas bouger après un refus. */
async function snapshot() {
  const { db } = f.handle;
  return {
    accounts: await db.select({ u: accounts.userId, p: accounts.password }).from(accounts).orderBy(accounts.userId),
    sessions: await db.select({ id: sessions.id, u: sessions.userId }).from(sessions).orderBy(sessions.id),
    audit: (await db.select().from(auditLog)).length,
  };
}

describe("T52 — nouveau mot de passe initial", () => {
  it("l'ancien est refusé, le nouveau accepté ; toutes les sessions de l'utilisateur sont fermées, celles des autres non", async () => {
    const telephone = await f.login("a");
    const ordinateur = await f.login("a", "203.0.113.11");
    const autreClient = await f.login("b");
    const second = await signIn(COLLEGUE.email, COLLEGUE.password);
    if (!second.ok) throw new Error("connexion du collègue refusée");
    const sessionCollegue = requestHeadersFrom(second.headers);

    const { user, initialPassword } = await reset(admin, f.ids.A, f.ids.userA);
    expect(user).toMatchObject({ id: f.ids.userA, email: EMAILS.a });
    expect(initialPassword).toMatch(/^[a-zA-Z2-9]{5}(-[a-zA-Z2-9]{5}){3}$/);

    // Lignes supprimées tout de suite, et le cookie seul ne suffit plus (pas de session gardée dans un cookie).
    expect(await f.handle.db.select().from(sessions).where(eq(sessions.userId, f.ids.userA))).toEqual([]);
    for (const headers of [telephone, ordinateur]) expect(await f.service.getSession(headers)).toBeNull();
    expect((await f.service.getSession(autreClient))?.user.id).toBe(f.ids.userB);
    expect((await f.service.getSession(sessionCollegue))?.user.id).toBe(collegue);

    expect(await signIn(EMAILS.a, PASSWORDS.a)).toMatchObject({ ok: false, reason: "invalid" });
    expect(await signIn(EMAILS.a, initialPassword)).toMatchObject({ ok: true, userId: f.ids.userA, home: "/ecrans" });
    expect(await signIn(COLLEGUE.email, COLLEGUE.password)).toMatchObject({ ok: true });
    expect(await signIn(EMAILS.b, PASSWORDS.b)).toMatchObject({ ok: true });
  });

  it("haché comme à la création ; une ligne de journal ; le mot de passe n'est écrit nulle part en base", async () => {
    const created = await f.service.createClientUser(admin, { clientId: f.ids.A, email: "neuf@example.com", name: "Neuf" });
    const { initialPassword } = await reset(admin, f.ids.A, created.user.id);
    expect(initialPassword).not.toBe(created.initialPassword);
    const rows = await f.handle.db.select().from(accounts).where(eq(accounts.userId, created.user.id));
    expect(rows).toHaveLength(1);
    const hash = rows[0]!.password!;
    const ctx = await f.auth.$context;
    expect(await ctx.password.verify({ hash, password: initialPassword })).toBe(true);

    const log = await f.handle.db.select().from(auditLog).where(eq(auditLog.action, "user.password_reset"));
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({
      actorUserId: f.ids.admin,
      clientId: f.ids.A,
      targetType: "user",
      targetId: created.user.id,
      details: { email: "neuf@example.com", via: "admin" },
    });
    expect(JSON.stringify(log)).not.toContain(hash);
    let tables = 0;
    for (const table of Object.values(schema)) {
      if (!is(table, PgTable)) continue;
      tables++;
      expect(JSON.stringify(await f.handle.db.select().from(table))).not.toContain(initialPassword);
    }
    expect(tables).toBeGreaterThan(5);
  });

  it("compte gérant : ses restaurants ne changent pas", async () => {
    const data = createDataAccess(f.handle.db);
    const [restaurant] = await data.restaurants.list(admin, { clientId: f.ids.A });
    await data.users.setRestaurantAccess(admin, collegue, { limited: true, restaurantIds: [restaurant!.id] });
    const { user } = await reset(admin, f.ids.A, collegue);
    expect(user.limitedToRestaurants).toBe(true);
    expect(await f.handle.db.select().from(userRestaurants).where(eq(userRestaurants.userId, collegue))).toHaveLength(1);
  });

  it("refusé à un client, à un gérant et à un admin dans l'espace d'un client ; rien ne change", async () => {
    await f.login("a");
    const before = await snapshot();
    const data = createDataAccess(f.handle.db);
    const refused: AccessContext[] = [
      { userId: f.ids.userA, role: "client", clientId: f.ids.A },
      { userId: collegue, role: "client", clientId: f.ids.A, restaurantIds: [] },
      { userId: f.ids.admin, role: "admin", clientId: null, actingAsClientId: f.ids.A },
    ];
    for (const ctx of refused) {
      await expect(reset(ctx, f.ids.A, f.ids.userA)).rejects.toBeInstanceOf(AccessDeniedError);
      await expect(
        data.users.resetClientUserPasswordHash(ctx, { clientId: f.ids.A, userId: f.ids.userA }, "empreinte"),
      ).rejects.toBeInstanceOf(AccessDeniedError);
    }
    expect(await snapshot()).toEqual(before);
  });

  it("utilisateur d'un autre client, compte de l'équipe Tevee, identifiants inconnus ou forgés : introuvable", async () => {
    await f.login("a");
    await f.login("b");
    await f.login("admin");
    const before = await snapshot();
    const cases: [unknown, unknown][] = [
      [f.ids.A, f.ids.userB],
      [f.ids.B, f.ids.userA],
      [f.ids.A, f.ids.admin],
      ["", f.ids.admin],
      [null, f.ids.admin],
      ["inconnu", f.ids.userA],
      [f.ids.A, "inconnu"],
      [f.ids.A, ""],
      [f.ids.A, "a\0b"],
      [f.ids.A, { id: f.ids.userA }],
    ];
    for (const [clientId, userId] of cases) {
      const error = await reset(admin, clientId, userId).catch((e: unknown) => e);
      expect(error, JSON.stringify([clientId, userId])).toBeInstanceOf(NotFoundError);
      expect((error as NotFoundError).what).toBe("utilisateur");
    }
    expect(await snapshot()).toEqual(before);
  });

  it("utilisateur ou client désactivé : refus clair, rien ne change", async () => {
    const before = await snapshot();
    const { db } = f.handle;
    await db.update(users).set({ active: false }).where(eq(users.id, f.ids.userA));
    const userError = await reset(admin, f.ids.A, f.ids.userA).catch((e: unknown) => e);
    expect(userError).toBeInstanceOf(ValidationError);
    expect((userError as Error).message).toBe("Cet utilisateur est désactivé. Réactivez d'abord son compte, puis changez le mot de passe.");
    await db.update(users).set({ active: true });
    await db.update(clients).set({ active: false }).where(eq(clients.id, f.ids.A));
    const clientError = await reset(admin, f.ids.A, f.ids.userA).catch((e: unknown) => e);
    expect(clientError).toBeInstanceOf(ValidationError);
    expect((clientError as Error).message).toBe("Ce client est désactivé\u00a0: réactivez-le d'abord, puis changez le mot de passe.");
    expect(await snapshot()).toEqual(before);
  });

  it.each([
    ["la fermeture des sessions", "sessions", "DELETE"],
    ["l'écriture du journal", "audit_log", "INSERT"],
  ])("si %s échoue, rien n'est changé : l'ancien mot de passe et la session marchent toujours", async (_what, table, event) => {
    const { db } = f.handle;
    const headers = await f.login("a");
    const before = await snapshot();
    await db.execute(sql.raw(`create function t52_panne() returns trigger language plpgsql as $$ begin raise exception 'panne'; end $$`));
    await db.execute(sql.raw(`create trigger t52_panne before ${event} on ${table} for each row execute function t52_panne()`));
    await expect(reset(admin, f.ids.A, f.ids.userA)).rejects.toThrow();
    await db.execute(sql.raw(`drop trigger t52_panne on ${table}`));
    expect(await snapshot()).toEqual(before);
    expect((await f.service.getSession(headers))?.user.id).toBe(f.ids.userA);
    expect(await signIn(EMAILS.a, PASSWORDS.a)).toMatchObject({ ok: true });
  });

  it("deux demandes en même temps : un seul des deux mots de passe marche, deux lignes de journal", async () => {
    const results = await Promise.all([reset(admin, f.ids.A, f.ids.userA), reset(admin, f.ids.A, f.ids.userA)]);
    const accepted = [];
    for (const r of results) accepted.push((await signIn(EMAILS.a, r.initialPassword)).ok);
    expect(accepted.filter(Boolean)).toHaveLength(1);
    expect((await snapshot()).audit).toBe(2);
  });
});
