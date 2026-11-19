// T04 : connexion, session, désactivation, espace client ouvert par un admin.
import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { accounts, auditLog, clients, sessions, users } from "@/server/db/schema";
import { createAuthFixture, EMAILS, PASSWORDS, requestHeadersFrom, type AuthFixture } from "./auth-test-helpers";
import { COOKIE_PREFIX, resolveSecret } from "./better-auth";
import { AccessDeniedError, NotFoundError } from "./errors";
import { createDataAccess } from "./index";
import { homePathFor, LOGIN_ERROR } from "./session";

let f: AuthFixture;
beforeEach(async () => {
  f = await createAuthFixture();
});
afterEach(async () => {
  await f.close();
});

const IP = "198.51.100.7";

async function sessionCount(userId: string): Promise<number> {
  return (await f.handle.db.select().from(sessions).where(eq(sessions.userId, userId))).length;
}

describe("connexion", () => {
  it("client : connexion réussie, cookie de session httpOnly, contexte limité à son client", async () => {
    const result = await f.service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: IP });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.home).toBe("/ecrans");
    const [cookie] = result.headers.getSetCookie();
    expect(cookie).toMatch(new RegExp(`^${COOKIE_PREFIX}\\.session_token=`));
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("SameSite=Lax");

    const session = await f.service.getSession(requestHeadersFrom(result.headers));
    expect(session?.ctx).toEqual({ userId: f.ids.userA, role: "client", clientId: f.ids.A });
    expect(session?.client).toEqual({ id: f.ids.A, name: "Le Comptoir" });
    expect(session?.actingAs).toBe(false);
    expect(homePathFor(session)).toBe("/ecrans");
  });

  it("admin : connexion réussie, contexte global, accueil /admin", async () => {
    const result = await f.service.signIn({ email: EMAILS.admin, password: PASSWORDS.admin, ip: IP });
    expect(result.ok && result.home).toBe("/admin");
    const session = await f.service.getSession(await f.login("admin"));
    expect(session?.ctx).toEqual({ userId: f.ids.admin, role: "admin", clientId: null });
    expect(session?.client).toBeNull();
    expect(homePathFor(session)).toBe("/admin");
  });

  it("l'e-mail est insensible à la casse et aux espaces", async () => {
    const result = await f.service.signIn({ email: `  ${EMAILS.a.toUpperCase()} `, password: PASSWORDS.a, ip: IP });
    expect(result.ok).toBe(true);
  });

  it("mauvais mot de passe et e-mail inconnu : exactement le même message", async () => {
    const wrong = await f.service.signIn({ email: EMAILS.a, password: "pas-le-bon-mot-de-passe", ip: IP });
    const unknown = await f.service.signIn({ email: "inconnu@example.com", password: PASSWORDS.a, ip: IP });
    expect(wrong).toEqual({ ok: false, reason: "invalid", message: LOGIN_ERROR });
    expect(unknown).toEqual(wrong);
    expect(LOGIN_ERROR).toBe("E-mail ou mot de passe incorrect.");
  });

  it.each([
    ["champs vides", "", ""],
    ["e-mail mal formé", "pas-un-email", PASSWORDS.a],
    ["types inattendus", { email: EMAILS.a }, ["x"]],
    ["mot de passe démesuré", EMAILS.a, "x".repeat(10_000)],
  ])("%s : message générique, aucune session", async (_label, email, password) => {
    const result = await f.service.signIn({ email, password, ip: IP });
    expect(result).toEqual({ ok: false, reason: "invalid", message: LOGIN_ERROR });
    expect(await f.handle.db.select().from(sessions)).toHaveLength(0);
  });

  it("le mot de passe est stocké haché, jamais en clair", async () => {
    const rows = await f.handle.db.select({ password: accounts.password }).from(accounts);
    expect(rows).toHaveLength(3);
    for (const { password } of rows) {
      expect(password).toBeTruthy();
      for (const plain of Object.values(PASSWORDS)) expect(password).not.toContain(plain);
    }
  });

  it("pas d'inscription publique : better-auth refuse de créer un compte", async () => {
    const before = await f.handle.db.select().from(users);
    await expect(
      f.auth.api.signUpEmail({ body: { email: "pirate@example.com", password: "mot-de-passe-pirate", name: "Pirate" } }),
    ).rejects.toThrow();
    expect(await f.handle.db.select().from(users)).toHaveLength(before.length);
  });

  it("un cookie forgé, altéré ou vide ne donne aucune session", async () => {
    const real = (await f.login("a")).get("cookie")!;
    const token = real.split("=")[1]!;
    const forged = [
      `${COOKIE_PREFIX}.session_token=nimportequoi`,
      `${COOKIE_PREFIX}.session_token=${token.slice(0, -4)}AAAA`,
      `${COOKIE_PREFIX}.session_token=${decodeURIComponent(token).split(".")[0]}`, // jeton sans signature
      `${COOKIE_PREFIX}.session_token=`,
      `better-auth.session_token=${token}`, // mauvais nom de cookie
    ];
    for (const cookie of forged) {
      expect(await f.service.getSession(new Headers({ cookie }))).toBeNull();
    }
    expect(await f.service.getSession(new Headers())).toBeNull();
  });

  it("déconnexion : la session est supprimée en base", async () => {
    const headers = await f.login("a");
    await f.service.signOut(headers);
    expect(await f.service.getSession(headers)).toBeNull();
    expect(await sessionCount(f.ids.userA)).toBe(0);
  });
});

describe("limitation des tentatives (5 par 15 min, par e-mail + IP)", () => {
  async function fail(ip = IP, email: string = EMAILS.a) {
    return f.service.signIn({ email, password: "mauvais-mot-de-passe", ip });
  }

  it("bloque la 6e tentative, même avec le bon mot de passe", async () => {
    for (let i = 0; i < 5; i++) expect((await fail()).ok).toBe(false);
    const blocked = await f.service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: IP });
    expect(blocked).toEqual({ ok: false, reason: "rate_limited", message: "Trop de tentatives. Réessayez dans 15 minutes." });
    expect(await sessionCount(f.ids.userA)).toBe(0);
  });

  it("le blocage vaut aussi pour un e-mail inconnu, avec la casse changée", async () => {
    for (let i = 0; i < 5; i++) await fail(IP, "Inconnu@Example.com");
    expect((await fail(IP, "inconnu@example.com")).ok).toBe(false);
    expect(await fail(IP, "inconnu@example.com")).toMatchObject({ reason: "rate_limited" });
  });

  it("une autre IP ou un autre e-mail n'est pas bloqué", async () => {
    for (let i = 0; i < 5; i++) await fail();
    expect((await f.service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: "192.0.2.99" })).ok).toBe(true);
    expect((await f.service.signIn({ email: EMAILS.b, password: PASSWORDS.b, ip: IP })).ok).toBe(true);
  });

  it("débloqué 15 minutes après le premier échec compté", async () => {
    for (let i = 0; i < 5; i++) await fail();
    f.clock.now += 14 * 60_000;
    expect(await fail()).toMatchObject({ reason: "rate_limited", message: "Trop de tentatives. Réessayez dans 1 minute." });
    f.clock.now += 60_000 + 1;
    expect((await f.service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: IP })).ok).toBe(true);
  });

  it("une connexion réussie remet le compteur à zéro", async () => {
    for (let i = 0; i < 4; i++) await fail();
    expect((await f.service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: IP })).ok).toBe(true);
    for (let i = 0; i < 4; i++) await fail();
    expect((await f.service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: IP })).ok).toBe(true);
  });
});

describe("comptes et clients désactivés", () => {
  it("utilisateur désactivé : connexion refusée (message générique)", async () => {
    await f.handle.db.update(users).set({ active: false }).where(eq(users.id, f.ids.userA));
    const result = await f.service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: IP });
    expect(result).toEqual({ ok: false, reason: "invalid", message: LOGIN_ERROR });
    expect(await sessionCount(f.ids.userA)).toBe(0);
  });

  it("utilisateur désactivé : sa session existante est refusée et toutes ses sessions supprimées", async () => {
    const phone = await f.login("a");
    const laptop = await f.login("a", "192.0.2.1");
    expect(await sessionCount(f.ids.userA)).toBe(2);
    await f.handle.db.update(users).set({ active: false }).where(eq(users.id, f.ids.userA));
    expect(await f.service.getSession(phone)).toBeNull();
    expect(await sessionCount(f.ids.userA)).toBe(0);
    // Réactivé : l'ancien cookie ne revient pas à la vie.
    await f.handle.db.update(users).set({ active: true }).where(eq(users.id, f.ids.userA));
    expect(await f.service.getSession(laptop)).toBeNull();
  });

  it("client désactivé : connexion refusée et session existante invalidée", async () => {
    const existing = await f.login("a");
    await f.handle.db.update(clients).set({ active: false }).where(eq(clients.id, f.ids.A));
    expect(await f.service.getSession(existing)).toBeNull();
    expect(await sessionCount(f.ids.userA)).toBe(0);
    const result = await f.service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: IP });
    expect(result).toMatchObject({ ok: false, message: LOGIN_ERROR });
    // L'autre client n'est pas touché.
    expect((await f.service.getSession(await f.login("b")))?.ctx.clientId).toBe(f.ids.B);
  });

  it("admin désactivé : refusé aussi", async () => {
    const existing = await f.login("admin");
    await f.handle.db.update(users).set({ active: false }).where(eq(users.id, f.ids.admin));
    expect(await f.service.getSession(existing)).toBeNull();
    expect((await f.service.signIn({ email: EMAILS.admin, password: PASSWORDS.admin, ip: IP })).ok).toBe(false);
  });
});

describe("admin : ouvrir l'espace d'un client", () => {
  async function adminSession() {
    const headers = await f.login("admin");
    return { headers, session: (await f.service.getSession(headers))! };
  }

  it("ouvre l'espace : contexte limité au client, bandeau, choix gardé en base (pas dans le navigateur)", async () => {
    const { headers, session } = await adminSession();
    await f.service.openClientSpace(session, f.ids.A);
    const after = await f.service.getSession(headers);
    expect(after?.ctx).toEqual({ userId: f.ids.admin, role: "admin", clientId: null, actingAsClientId: f.ids.A });
    expect(after?.client).toEqual({ id: f.ids.A, name: "Le Comptoir" });
    expect(after?.actingAs).toBe(true);
    expect(homePathFor(after)).toBe("/ecrans");
    // Le cookie n'a pas changé : le choix est dans la ligne de session.
    const [row] = await f.handle.db.select().from(sessions).where(eq(sessions.id, session.sessionId));
    expect(row?.actingAsClientId).toBe(f.ids.A);
    // Avec ce contexte, la garde ne montre que les données du client A.
    const data = createDataAccess(f.handle.db);
    expect((await data.clients.list(after!.ctx)).map((c) => c.id)).toEqual([f.ids.A]);
  });

  it("client inexistant ou désactivé : refusé, rien n'est enregistré", async () => {
    const { headers, session } = await adminSession();
    await f.handle.db.update(clients).set({ active: false }).where(eq(clients.id, f.ids.B));
    for (const target of ["client-inexistant", f.ids.B, "", null, undefined, 42, { id: f.ids.A }]) {
      await expect(f.service.openClientSpace(session, target)).rejects.toBeInstanceOf(NotFoundError);
    }
    expect((await f.service.getSession(headers))?.actingAs).toBe(false);
    expect(await f.handle.db.select().from(auditLog)).toHaveLength(0);
  });

  it("client désactivé PENDANT que l'admin est dans son espace : refusé et choix effacé", async () => {
    const { headers, session } = await adminSession();
    await f.service.openClientSpace(session, f.ids.A);
    await f.handle.db.update(clients).set({ active: false }).where(eq(clients.id, f.ids.A));
    const after = await f.service.getSession(headers);
    expect(after?.ctx).toEqual({ userId: f.ids.admin, role: "admin", clientId: null });
    expect(after?.actingAs).toBe(false);
    expect(homePathFor(after)).toBe("/admin");
    const [row] = await f.handle.db.select().from(sessions).where(eq(sessions.id, session.sessionId));
    expect(row?.actingAsClientId).toBeNull();
  });

  it("l'espace ouvert ne vaut que pour cette session (autre appareil de l'admin : non)", async () => {
    const { session } = await adminSession();
    const other = await f.login("admin", "192.0.2.50");
    await f.service.openClientSpace(session, f.ids.A);
    expect((await f.service.getSession(other))?.actingAs).toBe(false);
  });

  it("audit : ouverture puis fermeture, avec l'admin réel et le client ouvert", async () => {
    const { headers, session } = await adminSession();
    await f.service.openClientSpace(session, f.ids.A);
    await f.service.leaveClientSpace((await f.service.getSession(headers))!);
    expect((await f.service.getSession(headers))?.actingAs).toBe(false);

    const rows = await f.handle.db.select().from(auditLog).orderBy(auditLog.createdAt);
    expect(rows.map((r) => r.action)).toEqual(["space.open", "space.close"]);
    for (const r of rows) {
      expect(r).toMatchObject({
        actorUserId: f.ids.admin,
        actingAsClientId: f.ids.A,
        clientId: f.ids.A,
        targetType: "client",
        targetId: f.ids.A,
      });
    }
    // Le client voit ces lignes dans son propre journal (garde).
    const data = createDataAccess(f.handle.db);
    const clientCtx = (await f.service.getSession(await f.login("a")))!.ctx;
    expect((await data.auditLog.list(clientCtx)).map((r) => r.action).sort()).toEqual(["space.close", "space.open"]);
    const otherCtx = (await f.service.getSession(await f.login("b")))!.ctx;
    expect(await data.auditLog.list(otherCtx)).toEqual([]);
  });

  it("passer directement d'un espace à un autre ferme le premier dans l'audit", async () => {
    const { headers, session } = await adminSession();
    await f.service.openClientSpace(session, f.ids.A);
    await f.service.openClientSpace((await f.service.getSession(headers))!, f.ids.B);
    expect((await f.service.getSession(headers))?.client?.id).toBe(f.ids.B);
    const rows = await f.handle.db.select().from(auditLog).orderBy(auditLog.createdAt);
    expect(rows.map((r) => [r.action, r.clientId])).toEqual([
      ["space.open", f.ids.A],
      ["space.close", f.ids.A],
      ["space.open", f.ids.B],
    ]);
  });

  it("rouvrir le même espace n'écrit pas de doublon ; quitter sans espace ouvert non plus", async () => {
    const { headers, session } = await adminSession();
    await f.service.leaveClientSpace(session);
    await f.service.openClientSpace(session, f.ids.A);
    await f.service.openClientSpace((await f.service.getSession(headers))!, f.ids.A);
    expect(await f.handle.db.select().from(auditLog)).toHaveLength(1);
  });

  it("se déconnecter dans l'espace d'un client ferme l'espace dans l'audit", async () => {
    const { headers, session } = await adminSession();
    await f.service.openClientSpace(session, f.ids.A);
    await f.service.signOut(headers);
    const rows = await f.handle.db.select().from(auditLog).where(eq(auditLog.action, "space.close"));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.details).toEqual({ reason: "déconnexion" });
  });
});

describe("un client ne peut pas se faire passer pour un admin ou pour un autre client", () => {
  it("ouvrir l'espace d'un autre client : refusé, rien d'enregistré", async () => {
    const headers = await f.login("a");
    const session = (await f.service.getSession(headers))!;
    await expect(f.service.openClientSpace(session, f.ids.B)).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(f.service.leaveClientSpace(session)).rejects.toBeInstanceOf(AccessDeniedError);
    expect((await f.service.getSession(headers))?.ctx).toEqual({ userId: f.ids.userA, role: "client", clientId: f.ids.A });
    expect(await f.handle.db.select().from(auditLog)).toHaveLength(0);
  });

  it("un objet de session modifié côté appelant (rôle « admin ») ne trompe pas le service", async () => {
    const headers = await f.login("a");
    const session = (await f.service.getSession(headers))!;
    const forged = { ...session, user: { ...session.user, role: "admin" as const } };
    // Le rôle est revérifié en base : refusé, rien d'écrit.
    await expect(f.service.openClientSpace(forged, f.ids.B)).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(f.service.leaveClientSpace(forged)).rejects.toBeInstanceOf(AccessDeniedError);
    expect(await f.handle.db.select().from(auditLog)).toHaveLength(0);
    const after = await f.service.getSession(headers);
    expect(after?.ctx).toEqual({ userId: f.ids.userA, role: "client", clientId: f.ids.A });
    expect(after?.client?.id).toBe(f.ids.A);
  });

  it("une ligne de session client avec un espace ouvert (base trafiquée) est ignorée et nettoyée", async () => {
    const headers = await f.login("a");
    await f.handle.db.update(sessions).set({ actingAsClientId: f.ids.B }).where(eq(sessions.userId, f.ids.userA));
    const session = await f.service.getSession(headers);
    expect(session?.ctx).toEqual({ userId: f.ids.userA, role: "client", clientId: f.ids.A });
    expect(session?.actingAs).toBe(false);
    const [row] = await f.handle.db.select().from(sessions).where(eq(sessions.userId, f.ids.userA));
    expect(row?.actingAsClientId).toBeNull();
  });

  it("des en-têtes inventés (rôle, client) n'ont aucun effet", async () => {
    const headers = await f.login("a");
    headers.set("x-role", "admin");
    headers.set("x-client-id", f.ids.B);
    headers.append("cookie", `actingAsClientId=${f.ids.B}; role=admin`);
    const session = await f.service.getSession(headers);
    expect(session?.ctx).toEqual({ userId: f.ids.userA, role: "client", clientId: f.ids.A });
  });

  it("le cookie d'un client ne donne jamais accès aux données d'un autre client (garde)", async () => {
    const data = createDataAccess(f.handle.db);
    const ctx = (await f.service.getSession(await f.login("a")))!.ctx;
    await expect(data.clients.get(ctx, f.ids.B)).rejects.toBeInstanceOf(NotFoundError);
    expect((await data.users.list(ctx)).map((u) => u.id)).toEqual([f.ids.userA]);
  });
});

describe("better-auth n'écrit pas les champs protégés de users", () => {
  it("la session ne modifie ni le rôle, ni le client, ni l'état actif", async () => {
    await f.login("a");
    const [row] = await f.handle.db.select().from(users).where(and(eq(users.id, f.ids.userA)));
    expect(row).toMatchObject({ role: "client", clientId: f.ids.A, active: true, email: EMAILS.a });
  });
});

describe("clé de signature (BETTER_AUTH_SECRET)", () => {
  it("production : refuse une clé absente, courte ou d'exemple", () => {
    for (const value of [undefined, "", "change-moi", "trop-court"]) {
      expect(() => resolveSecret(value, "production")).toThrow(/BETTER_AUTH_SECRET/);
    }
    const strong = "x".repeat(16) + "y".repeat(16);
    expect(resolveSecret(strong, "production")).toBe(strong);
  });

  it("dev : valeur de secours si absente", () => {
    expect(resolveSecret(undefined, "development").length).toBeGreaterThanOrEqual(32);
  });
});
