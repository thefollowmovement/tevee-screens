// T67, partie B : un commerçant change SON mot de passe. Vérifié par la VRAIE
// connexion better-auth : qui, quoi, tout ou rien, limite d'essais, double
// appui, et personne d'autre n'est jamais touché.
import { inspect } from "node:util";
import { eq, is, sql } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as schema from "@/server/db/schema";
import { createDataAccess, type AccessContext } from "./index";
import { createAuthFixture, EMAILS, PASSWORDS, requestHeadersFrom, type AuthFixture } from "./auth-test-helpers";
import { AccessDeniedError } from "./errors";
import { hashPassword, storePasswordHash } from "./passwords";
import type { CurrentSession } from "./session";

const { accounts, auditLog, clients, sessions, users } = schema;
const NEW = "nouveau-mot-de-passe-7";
const COLLEGUE = { email: "collegue@comptoir.example.com", password: "collegue-mot-de-passe" };
const CHANGED = { ok: true };
const WRONG = { ok: false, reason: "refused", field: "current", message: "Ce n'est pas votre mot de passe actuel. Rien n'a été changé." };

let f: AuthFixture;
let collegue: string;
let ip = 0;

beforeEach(async () => {
  f = await createAuthFixture();
  const [row] = await f.handle.db
    .insert(users)
    .values({ email: COLLEGUE.email, name: "Collègue", role: "client", clientId: f.ids.A })
    .returning();
  collegue = row!.id;
  await storePasswordHash(f.handle.db, collegue, await hashPassword(f.auth, COLLEGUE.password));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await f.close();
});

const signIn = (email: string, password: string) => f.service.signIn({ email, password, ip: `203.0.113.${(ip += 1) % 250}` });
const open = async (headers: Headers) => (await f.service.getSession(headers))!;
const change = (session: CurrentSession, current: unknown, next: unknown = NEW, confirm: unknown = next) =>
  f.service.changeOwnPassword(session, { current, next, confirm });
/** Tout ce qui ne doit pas bouger après un refus. */
async function snapshot() {
  const { db } = f.handle;
  return {
    accounts: await db.select({ u: accounts.userId, p: accounts.password }).from(accounts).orderBy(accounts.userId),
    sessions: await db.select({ id: sessions.id, u: sessions.userId }).from(sessions).orderBy(sessions.id),
    audit: (await db.select().from(auditLog)).length,
  };
}

describe("T67 — changer son mot de passe", () => {
  it("ancien refusé, nouveau accepté ; la session en cours reste, ses autres sont fermées ; personne d'autre n'est touché", async () => {
    const ici = await f.login("a");
    const telephone = await f.login("a", "203.0.113.11");
    const autreClient = await f.login("b");
    const admin = await f.login("admin");
    const second = await signIn(COLLEGUE.email, COLLEGUE.password);
    if (!second.ok) throw new Error("connexion du collègue refusée");
    const before = await snapshot();

    expect(await change(await open(ici), PASSWORDS.a)).toEqual(CHANGED);

    expect((await open(ici)).user.id).toBe(f.ids.userA);
    expect(await f.service.getSession(telephone)).toBeNull();
    expect((await open(autreClient)).user.id).toBe(f.ids.userB);
    expect((await open(admin)).user.id).toBe(f.ids.admin);
    expect((await open(requestHeadersFrom(second.headers))).user.id).toBe(collegue);
    const after = await snapshot();
    const others = (s: typeof after) => ({
      accounts: s.accounts.filter((a) => a.u !== f.ids.userA),
      sessions: s.sessions.filter((a) => a.u !== f.ids.userA),
    });
    expect(others(after)).toEqual(others(before));

    expect(await signIn(EMAILS.a, PASSWORDS.a)).toMatchObject({ ok: false, reason: "invalid" });
    expect(await signIn(EMAILS.a, NEW)).toMatchObject({ ok: true, userId: f.ids.userA });
    expect(await signIn(COLLEGUE.email, COLLEGUE.password)).toMatchObject({ ok: true });
    expect(await signIn(EMAILS.b, PASSWORDS.b)).toMatchObject({ ok: true });
  });

  it("une ligne de journal, sans mot de passe ni empreinte ; rien en clair dans toute la base ni sur la console", async () => {
    const spies = (["log", "info", "warn", "error"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {}));
    const session = await open(await f.login("a"));
    await change(session, "pas-le-bon-mot-de-passe");
    await change(session, PASSWORDS.a);
    const log = await f.handle.db.select().from(auditLog);
    expect(log).toHaveLength(1);
    expect(log[0]).toMatchObject({
      action: "user.password_change",
      actorUserId: f.ids.userA,
      clientId: f.ids.A,
      targetType: "user",
      targetId: f.ids.userA,
      details: { email: EMAILS.a, via: "self" },
    });
    const [account] = await f.handle.db.select().from(accounts).where(eq(accounts.userId, f.ids.userA));
    expect(JSON.stringify(log)).not.toContain(account!.password!);
    const written = [JSON.stringify(spies.map((s) => s.mock.calls))];
    for (const table of Object.values(schema)) {
      if (is(table, PgTable)) written.push(JSON.stringify(await f.handle.db.select().from(table)));
    }
    expect(written.length).toBeGreaterThan(5);
    for (const secret of [NEW, PASSWORDS.a, "pas-le-bon-mot-de-passe"]) expect(written.join()).not.toContain(secret);
  });

  it("saisie refusée champ par champ, sans rien changer ni compter comme un essai", async () => {
    const session = await open(await f.login("a"));
    const before = await snapshot();
    const cases: [unknown, unknown, unknown, string, RegExp][] = [
      ["", NEW, NEW, "current", /mot de passe actuel/],
      [null, NEW, NEW, "current", /mot de passe actuel/],
      [PASSWORDS.a, "onze-carac.", "onze-carac.", "new", /trop court\u00a0: 12/],
      [PASSWORDS.a, null, null, "new", /trop court/],
      [PASSWORDS.a, "ab".repeat(65), "ab".repeat(65), "new", /trop long\u00a0: 128/],
      [PASSWORDS.a, "aaaaaaaaaaaaaa", "aaaaaaaaaaaaaa", "new", /trop simple/],
      [PASSWORDS.a, "   court-ab    ", "   court-ab    ", "new", /trop simple/],
      [PASSWORDS.a, PASSWORDS.a, PASSWORDS.a, "new", /différent de l'actuel/],
      [PASSWORDS.a, NEW, `${NEW}x`, "confirm", /pas identiques/],
      [PASSWORDS.a, NEW, null, "confirm", /pas identiques/],
    ];
    for (const [current, next, confirm, field, message] of cases) {
      const result = await f.service.changeOwnPassword(session, { current, next, confirm });
      expect(result).toEqual({ ok: false, reason: "refused", field, message: expect.stringMatching(message) });
    }
    expect(await snapshot()).toEqual(before);
    expect(await change(session, PASSWORDS.a)).toEqual(CHANGED);
  });

  it("5 mots de passe actuels faux : bloqué 15 minutes, même avec le bon ; la connexion et les autres comptes ne le sont pas", async () => {
    const headers = await f.login("a");
    const session = await open(headers);
    const before = await snapshot();
    // Envoyés en même temps : pas un essai de plus que la limite.
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => change(session, `essai-numero-${i}`)));
    expect(results.filter((r) => JSON.stringify(r) === JSON.stringify(WRONG))).toHaveLength(5);
    const blocked = { ok: false, reason: "refused", field: null, message: "Trop de tentatives. Réessayez dans 15 minutes." };
    expect(await change(session, PASSWORDS.a)).toEqual(blocked);
    // Même compte, autre appareil : même compteur.
    const second = await f.login("a", "203.0.113.12");
    expect(await change(await open(second), PASSWORDS.a)).toEqual(blocked);
    expect((await snapshot()).accounts).toEqual(before.accounts);
    const other = await signIn(COLLEGUE.email, COLLEGUE.password);
    if (!other.ok) throw new Error("connexion du collègue refusée");
    expect(await change(await open(requestHeadersFrom(other.headers)), COLLEGUE.password)).toEqual(CHANGED);

    f.clock.now += 15 * 60_000;
    expect(await change(session, PASSWORDS.a)).toEqual(CHANGED);
  });

  it("des connexions ratées par un tiers n'empêchent pas de changer son mot de passe", async () => {
    const session = await open(await f.login("a"));
    for (let i = 0; i < 20; i++) await signIn(EMAILS.a, `devine-encore-${i}`);
    expect(await signIn(EMAILS.a, PASSWORDS.a)).toMatchObject({ reason: "rate_limited" });
    expect(await change(session, PASSWORDS.a)).toEqual(CHANGED);
  });

  it("équipe Tevee, hors espace ou dans l'espace d'un client : refusé, son mot de passe et celui du client ne changent pas", async () => {
    const headers = await f.login("admin");
    const before = await snapshot();
    await expect(change(await open(headers), PASSWORDS.admin)).rejects.toBeInstanceOf(AccessDeniedError);
    await f.service.openClientSpace(await open(headers), f.ids.A);
    const acting = await open(headers);
    await expect(change(acting, PASSWORDS.admin)).rejects.toBeInstanceOf(AccessDeniedError);
    const { users: repository } = createDataAccess(f.handle.db);
    const input = { sessionId: acting.sessionId, expectedHash: "x", newHash: "y" };
    await expect(repository.changeOwnPasswordHash(acting.ctx, input)).rejects.toBeInstanceOf(AccessDeniedError);
    expect(await snapshot()).toEqual({ ...before, audit: 1 });
  });

  it("gérant limité : permis ; contexte d'un autre client : rien ne change", async () => {
    await f.handle.db.update(users).set({ limitedToRestaurants: true }).where(eq(users.id, f.ids.userA));
    const session = await open(await f.login("a"));
    expect(session.ctx.restaurantIds).toEqual([]);
    const before = await snapshot();
    const forged: AccessContext = { userId: f.ids.userA, role: "client", clientId: f.ids.B };
    expect(await f.service.changeOwnPassword({ ...session, ctx: forged }, { current: PASSWORDS.a, next: NEW, confirm: NEW })).toEqual({
      ok: false,
      reason: "signed_out",
    });
    expect(await snapshot()).toEqual(before);
    expect(await change(session, PASSWORDS.a)).toEqual(CHANGED);
  });

  it("utilisateur ou client désactivé, ou session fermée entre-temps : refusé, rien ne change", async () => {
    const { db } = f.handle;
    const headers = await f.login("a");
    const session = await open(headers);
    const before = await snapshot();
    const signedOut = { ok: false, reason: "signed_out" };
    await db.update(users).set({ active: false }).where(eq(users.id, f.ids.userA));
    expect(await change(session, PASSWORDS.a)).toEqual(signedOut);
    await db.update(users).set({ active: true });
    await db.update(clients).set({ active: false }).where(eq(clients.id, f.ids.A));
    expect(await change(session, PASSWORDS.a)).toEqual(signedOut);
    expect(await snapshot()).toEqual(before);
    await db.update(clients).set({ active: true });
    await f.service.signOut(headers);
    expect(await change(session, PASSWORDS.a)).toEqual(signedOut);
    expect((await snapshot()).accounts).toEqual(before.accounts);
  });

  it("double appui, en même temps ou à la suite : deux succès, un seul changement ; une minute plus tard, refus normal", async () => {
    const session = await open(await f.login("a"));
    expect(await Promise.all([change(session, PASSWORDS.a), change(session, PASSWORDS.a)])).toEqual([CHANGED, CHANGED]);
    const after = await snapshot();
    expect(after.audit).toBe(1);
    expect(await change(session, PASSWORDS.a)).toEqual(CHANGED);
    expect(await snapshot()).toEqual(after);
    // Autre nouveau mot de passe que celui enregistré : ce n'est pas un double appui.
    expect(await change(session, PASSWORDS.a, "encore-un-autre-mdp")).toEqual(WRONG);
    await f.handle.db.update(auditLog).set({ createdAt: sql`now() - interval '2 minutes'` });
    expect(await change(session, PASSWORDS.a)).toEqual(WRONG);
    expect(await signIn(EMAILS.a, NEW)).toMatchObject({ ok: true });
  });

  it("T72 : après 4 erreurs, double appui avec le bon mot de passe : deux succès, jamais « Trop de tentatives »", async () => {
    const session = await open(await f.login("a"));
    for (let i = 0; i < 4; i++) expect(await change(session, `essai-numero-${i}`)).toEqual(WRONG);
    expect(await Promise.all([change(session, PASSWORDS.a), change(session, PASSWORDS.a)])).toEqual([CHANGED, CHANGED]);
    expect((await snapshot()).audit).toBe(1);
  });

  it("T72 : 20 essais faux en même temps (deux appareils) : 5 vérifiés, pas un de plus ; le bon ensuite est refusé", async () => {
    const before = await snapshot();
    const devices = [await open(await f.login("a")), await open(await f.login("a", "203.0.113.21"))];
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => change(devices[i % 2]!, `essai-numero-${i}`)));
    expect(results.filter((r) => !r.ok && r.reason === "refused" && r.field === "current")).toHaveLength(5);
    expect(results.filter((r) => !r.ok && r.reason === "refused" && r.message.startsWith("Trop de tentatives"))).toHaveLength(15);
    expect(await change(devices[0]!, PASSWORDS.a)).toMatchObject({ ok: false, message: "Trop de tentatives. Réessayez dans 15 minutes." });
    expect((await snapshot()).accounts).toEqual(before.accounts);
  });

  it("T72 : une erreur interne sur un envoi ne bloque pas le suivant", async () => {
    const session = await open(await f.login("a"));
    const failed = { ...session, ctx: { ...session.ctx, clientId: undefined as unknown as string } };
    const [first, second] = await Promise.allSettled([change(failed, PASSWORDS.a), change(session, PASSWORDS.a)]);
    expect(first.status === "rejected" || !first.value.ok).toBe(true);
    expect(second).toEqual({ status: "fulfilled", value: CHANGED });
  });

  it("deux nouveaux mots de passe différents en même temps : un seul gagne, l'autre le dit", async () => {
    const session = await open(await f.login("a"));
    const autre = "encore-un-autre-mdp";
    const results = await Promise.all([change(session, PASSWORDS.a), change(session, PASSWORDS.a, autre)]);
    const won = results.findIndex((r) => r.ok);
    expect(results[1 - won]).toEqual(WRONG);
    expect((await signIn(EMAILS.a, [NEW, autre][won]!)).ok).toBe(true);
    expect((await signIn(EMAILS.a, [NEW, autre][1 - won]!)).ok).toBe(false);
    expect((await snapshot()).audit).toBe(1);
  });

  it.each([
    ["la fermeture des sessions", "sessions", "DELETE"],
    ["l'écriture du journal", "audit_log", "INSERT"],
  ])("si %s échoue, rien n'est changé", async (_what, table, event) => {
    const { db } = f.handle;
    const session = await open(await f.login("a"));
    await f.login("a", "203.0.113.13");
    const before = await snapshot();
    await db.execute(sql.raw(`create function t67_panne() returns trigger language plpgsql as $$ begin raise exception 'panne'; end $$`));
    await db.execute(sql.raw(`create trigger t67_panne before ${event} on ${table} for each row execute function t67_panne()`));
    await expect(change(session, PASSWORDS.a)).rejects.toThrow();
    await db.execute(sql.raw(`drop trigger t67_panne on ${table}`));
    expect(await snapshot()).toEqual(before);
    expect(await change(session, PASSWORDS.a)).toEqual(CHANGED);
  });

  it.each(["UPDATE", "INSERT"])("écriture refusée par la base (%s) : l'erreur ne contient ni empreinte ni mot de passe, seulement le code", async (event) => {
    const { db } = f.handle;
    const session = await open(await f.login("a"));
    const empreinte = await hashPassword(f.auth, NEW);
    await db.execute(sql.raw(`create function t67_refus() returns trigger language plpgsql as $$ begin raise exception 'refus %', new.password using errcode = '23514', detail = new.password; end $$`));
    await db.execute(sql.raw(`create trigger t67_refus before ${event} on accounts for each row execute function t67_refus()`));
    const failures = [
      event === "UPDATE"
        ? await storePasswordHash(db, f.ids.userA, empreinte).catch((e: unknown) => e)
        : await createDataAccess(db)
            .users.createClientUserWithPasswordHash(
              { userId: f.ids.admin, role: "admin", clientId: null },
              { email: "neuf.t67@example.com", name: "Neuf", clientId: f.ids.A },
              empreinte,
            )
            .catch((e: unknown) => e),
    ];
    if (event === "INSERT") {
      await db.delete(accounts).where(eq(accounts.userId, f.ids.userB));
      failures.push(await storePasswordHash(db, f.ids.userB, empreinte).catch((e: unknown) => e));
    } else {
      failures.push(await change(session, PASSWORDS.a).catch((e: unknown) => e));
    }
    for (const error of failures) {
      expect(error).toBeInstanceOf(Error);
      expect(error).toMatchObject({ code: "23514" });
      expect((error as Error).cause).toBeUndefined();
      const printed = inspect(error, { depth: 10, showHidden: true });
      expect(printed).toContain("Enregistrement du mot de passe impossible");
      expect(printed).not.toContain(empreinte);
      expect(printed).not.toMatch(/refus |[0-9a-f]{32}:/);
      expect(printed).not.toContain(NEW);
    }
  });

  it("messages en anglais pour un compte en anglais", async () => {
    await f.handle.db.update(users).set({ locale: "en" }).where(eq(users.id, f.ids.userA));
    const session = await open(await f.login("a"));
    expect(await change(session, "not-the-password")).toMatchObject({ message: "That's not your current password. Nothing was changed." });
    expect(await change(session, PASSWORDS.a, "short")).toMatchObject({ message: "New password too short: at least 12 characters." });
  });
});
