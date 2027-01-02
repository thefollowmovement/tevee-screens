// T04 — tests QA : cas limites de la connexion, de la session et de l'espace
// ouvert par un admin (niveau service : better-auth + base PGlite réelles).
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { auditLog, clients, restaurants, sessions, users } from "@/server/db/schema";
import { createAuthFixture, EMAILS, PASSWORDS, requestHeadersFrom, type AuthFixture } from "./auth-test-helpers";
import { upsertAdmin } from "./bootstrap";
import { COOKIE_PREFIX } from "./better-auth";
import { createDataAccess } from "./index";
import { LOGIN_ERROR } from "./session";

let f: AuthFixture;
beforeEach(async () => {
  f = await createAuthFixture();
});
afterEach(async () => {
  await f.close();
});

const IP = "192.0.2.44";
const WINDOW = 15 * 60_000;

async function sessionsOf(userId: string) {
  return f.handle.db.select().from(sessions).where(eq(sessions.userId, userId));
}

describe("QA connexion : e-mail", () => {
  it.each([
    ["majuscules", EMAILS.a.toUpperCase()],
    ["casse mélangée", "GeRaNt@CoMpToIr.Example.COM"],
    ["espaces, tabulation et retour à la ligne autour", `\t ${EMAILS.a} \n`],
    ["espace insécable autour", ` ${EMAILS.a} `],
  ])("%s : connexion acceptée", async (_label, email) => {
    const result = await f.service.signIn({ email, password: PASSWORDS.a, ip: IP });
    expect(result.ok).toBe(true);
  });

  it("espace AU MILIEU de l'e-mail : refusé (pas de normalisation abusive)", async () => {
    const result = await f.service.signIn({ email: "gerant @comptoir.example.com", password: PASSWORDS.a, ip: IP });
    expect(result).toEqual({ ok: false, reason: "invalid", message: LOGIN_ERROR });
  });

  it.each([
    ["apostrophe SQL", `${EMAILS.a}' OR '1'='1`],
    ["commentaire SQL", `' OR 1=1 --`],
    ["point-virgule + DROP", `${EMAILS.a}'; DROP TABLE users; --`],
    ["joker LIKE %", "%@comptoir.example.com"],
    ["joker LIKE _", "gerant@comptoir.example.co_"],
    ["octet nul", `${EMAILS.a}\u0000`],
    ["balise HTML", `<script>alert(1)</script>@x.fr`],
    ["e-mail géant", `${"a".repeat(10_000)}@example.com`],
  ])("injection dans l'e-mail (%s) : message générique, aucune session, base intacte", async (_label, email) => {
    const result = await f.service.signIn({ email, password: PASSWORDS.a, ip: IP });
    expect(result).toEqual({ ok: false, reason: "invalid", message: LOGIN_ERROR });
    expect(await f.handle.db.select().from(sessions)).toHaveLength(0);
    expect(await f.handle.db.select().from(users)).toHaveLength(3);
  });
});

describe("QA connexion : mot de passe", () => {
  it.each([
    ["vide", ""],
    ["espaces seulement", "            "],
    ["bon mot de passe + espace final", `${PASSWORDS.a} `],
    ["bon mot de passe en majuscules", PASSWORDS.a.toUpperCase()],
    ["10 000 caractères", "é".repeat(10_000)],
    ["octet nul AVANT la fin du bon mot de passe", `${PASSWORDS.a.slice(0, -1)}\u0000`],
  ])("%s : refusé avec le message générique", async (_label, password) => {
    const result = await f.service.signIn({ email: EMAILS.a, password, ip: IP });
    expect(result).toEqual({ ok: false, reason: "invalid", message: LOGIN_ERROR });
    expect(await sessionsOf(f.ids.userA)).toHaveLength(0);
  });

  it("octets nuls à la fin du bon mot de passe : acceptés (propriété connue de HMAC/scrypt, sans risque : il faut connaître le mot de passe)", async () => {
    const result = await f.service.signIn({ email: EMAILS.a, password: `${PASSWORDS.a}\u0000\u0000`, ip: IP });
    expect(result.ok).toBe(true);
  });

  it("Unicode : la forme décomposée (NFD) d'un mot de passe accentué est acceptée (normalisation NFKC de better-auth)", async () => {
    const password = "Crème-brûlée-été-2026";
    await upsertAdmin(f.handle.db, { email: "nfd@tevee.example.com", password: password.normalize("NFC") });
    const result = await f.service.signIn({ email: "nfd@tevee.example.com", password: password.normalize("NFD"), ip: IP });
    expect(result.ok).toBe(true);
  });

  it("10 000 caractères : la réponse reste rapide (pas de hachage d'un texte démesuré)", async () => {
    const start = performance.now();
    await f.service.signIn({ email: EMAILS.a, password: "x".repeat(10_000), ip: IP });
    expect(performance.now() - start).toBeLessThan(5_000);
  });

  it("mot de passe Unicode (accents, emoji, japonais) : enregistré puis accepté tel quel", async () => {
    const password = "Crème-brûlée-🔐-日本語-ÆØÅ";
    await upsertAdmin(f.handle.db, { email: "unicode@tevee.example.com", password });
    const ok = await f.service.signIn({ email: "unicode@tevee.example.com", password, ip: IP });
    expect(ok.ok).toBe(true);
    // Une variante (sans l'emoji) ne passe pas.
    const ko = await f.service.signIn({ email: "unicode@tevee.example.com", password: password.replace("🔐", ""), ip: IP });
    expect(ko.ok).toBe(false);
  });
});

describe("QA limitation des tentatives", () => {
  const wrong = (ip = IP, email: string = EMAILS.a) =>
    f.service.signIn({ email, password: "mauvais-mot-de-passe", ip });

  it("6e tentative bloquée ; encore bloquée 1 ms avant 15 min ; débloquée à 15 min (horloge simulée)", async () => {
    const start = f.clock.now;
    for (let i = 0; i < 5; i++) expect(await wrong()).toMatchObject({ ok: false, reason: "invalid" });
    expect(await f.service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: IP })).toMatchObject({
      ok: false,
      reason: "rate_limited",
    });
    f.clock.now = start + WINDOW - 1;
    expect((await f.service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: IP })).ok).toBe(false);
    f.clock.now = start + WINDOW;
    expect((await f.service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: IP })).ok).toBe(true);
  });

  it("les tentatives bloquées ne prolongent pas le blocage", async () => {
    const start = f.clock.now;
    for (let i = 0; i < 5; i++) await wrong();
    for (let i = 0; i < 20; i++) {
      f.clock.now += 30_000;
      await wrong();
    }
    f.clock.now = start + WINDOW;
    expect((await f.service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: IP })).ok).toBe(true);
  });

  it("la casse et les espaces de l'e-mail ne donnent pas un nouveau compteur", async () => {
    for (const email of [EMAILS.a, EMAILS.a.toUpperCase(), ` ${EMAILS.a}`, `${EMAILS.a}\t`, "Gerant@Comptoir.example.com"]) {
      await wrong(IP, email);
    }
    expect(await f.service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: IP })).toMatchObject({ reason: "rate_limited" });
  });

  it("même e-mail depuis une autre IP : pas bloqué (comportement documenté, par couple e-mail + IP)", async () => {
    for (let i = 0; i < 5; i++) await wrong("192.0.2.1");
    expect((await f.service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: "192.0.2.2" })).ok).toBe(true);
  });

  it("20 tentatives SIMULTANÉES : au plus 5 mots de passe vérifiés (sinon la limite se contourne en parallèle)", async () => {
    const spy = vi.spyOn(f.auth.api, "signInEmail");
    const results = await Promise.all(Array.from({ length: 20 }, () => wrong()));
    const checked = results.filter((r) => !r.ok && r.reason === "invalid").length;
    expect(spy.mock.calls.length).toBeLessThanOrEqual(5);
    expect(checked).toBeLessThanOrEqual(5);
  });

  it("tentatives simultanées avec le bon mot de passe en dernier : bloqué après 5 échecs", async () => {
    const attempts = Array.from({ length: 10 }, () => wrong());
    const last = f.service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: IP });
    await Promise.all(attempts);
    expect((await last).ok).toBe(false);
  });
});

describe("QA session", () => {
  it("session expirée en base : refusée", async () => {
    const headers = await f.login("a");
    await f.handle.db.update(sessions).set({ expiresAt: new Date(Date.now() - 1000) });
    expect(await f.service.getSession(headers)).toBeNull();
  });

  it("session supprimée en base alors que le cookie existe encore : refusée", async () => {
    const headers = await f.login("a");
    await f.handle.db.delete(sessions);
    expect(await f.service.getSession(headers)).toBeNull();
  });

  it("la ligne de session réattribuée à un autre utilisateur en base : le contexte suit la base, jamais un mélange", async () => {
    const headers = await f.login("a");
    await f.handle.db.update(sessions).set({ userId: f.ids.userB });
    const s = await f.service.getSession(headers);
    // Le cookie ne contient qu'un jeton : l'utilisateur vient de la base.
    expect(s?.ctx).toEqual({ userId: f.ids.userB, role: "client", clientId: f.ids.B });
    expect(s?.client?.id).toBe(f.ids.B);
  });

  it("jeton de A signé, mais cookie rejoué avec la signature de B : refusé", async () => {
    const a = decodeURIComponent((await f.login("a")).get("cookie")!.split("=")[1]!);
    const b = decodeURIComponent((await f.login("b")).get("cookie")!.split("=")[1]!);
    const mixed = `${a.split(".")[0]}.${b.split(".").slice(1).join(".")}`;
    const headers = new Headers({ cookie: `${COOKIE_PREFIX}.session_token=${encodeURIComponent(mixed)}` });
    expect(await f.service.getSession(headers)).toBeNull();
  });

  it("deux cookies de session (A et B) dans la même requête : un seul utilisateur, contexte cohérent", async () => {
    const a = (await f.login("a")).get("cookie")!;
    const b = (await f.login("b")).get("cookie")!;
    const s = await f.service.getSession(new Headers({ cookie: `${a}; ${b}` }));
    expect(s).not.toBeNull();
    const expected =
      s!.user.id === f.ids.userA
        ? { userId: f.ids.userA, role: "client", clientId: f.ids.A }
        : { userId: f.ids.userB, role: "client", clientId: f.ids.B };
    expect(s!.ctx).toEqual(expected);
  });

  it("déconnexion puis réutilisation de l'ancien cookie : refusée, et une 2e déconnexion ne plante pas", async () => {
    const headers = await f.login("a");
    await f.service.signOut(headers);
    expect(await f.service.getSession(headers)).toBeNull();
    await expect(f.service.signOut(headers)).resolves.toBeUndefined();
  });

  it("déconnexion d'un appareil : l'autre appareil reste connecté", async () => {
    const phone = await f.login("a", "192.0.2.10");
    const desk = await f.login("a", "192.0.2.11");
    await f.service.signOut(phone);
    expect(await f.service.getSession(phone)).toBeNull();
    expect((await f.service.getSession(desk))?.user.id).toBe(f.ids.userA);
  });

  it("utilisateur désactivé PENDANT la session : la requête suivante est refusée, toutes ses sessions supprimées", async () => {
    const one = await f.login("a", "192.0.2.10");
    const two = await f.login("a", "192.0.2.11");
    await f.handle.db.update(users).set({ active: false }).where(eq(users.id, f.ids.userA));
    expect(await f.service.getSession(one)).toBeNull();
    expect(await sessionsOf(f.ids.userA)).toHaveLength(0);
    expect(await f.service.getSession(two)).toBeNull();
    // L'autre client n'est pas touché.
    expect((await f.service.getSession(await f.login("b")))?.user.id).toBe(f.ids.userB);
  });

  it("client désactivé PENDANT la session : refusé ; réactivé : il faut se reconnecter", async () => {
    const headers = await f.login("a");
    await f.handle.db.update(clients).set({ active: false }).where(eq(clients.id, f.ids.A));
    expect(await f.service.getSession(headers)).toBeNull();
    await f.handle.db.update(clients).set({ active: true }).where(eq(clients.id, f.ids.A));
    expect(await f.service.getSession(headers)).toBeNull();
    expect((await f.service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: IP })).ok).toBe(true);
  });

  it("admin rétrogradé en client de A pendant qu'il est dans l'espace de B : plus aucun droit admin, espace effacé", async () => {
    const headers = await f.login("admin");
    await f.service.openClientSpace((await f.service.getSession(headers))!, f.ids.B);
    await f.handle.db.update(users).set({ role: "client", clientId: f.ids.A }).where(eq(users.id, f.ids.admin));
    const s = await f.service.getSession(headers);
    expect(s?.ctx).toEqual({ userId: f.ids.admin, role: "client", clientId: f.ids.A });
    expect(s?.actingAs).toBe(false);
    const [row] = await sessionsOf(f.ids.admin);
    expect(row?.actingAsClientId).toBeNull();
  });

  it("rôle incohérent (admin avec client, client sans client) : refusé par la base elle-même", async () => {
    await expect(
      f.handle.db.update(users).set({ role: "admin" }).where(eq(users.id, f.ids.userA)),
    ).rejects.toThrow();
    await expect(
      f.handle.db.update(users).set({ role: "client" }).where(eq(users.id, f.ids.admin)),
    ).rejects.toThrow();
  });
});

describe("QA escalade : espace d'un client", () => {
  async function adminSession(ip = "192.0.2.20") {
    const headers = await f.login("admin", ip);
    return { headers, session: (await f.service.getSession(headers))! };
  }

  it("un client qui appelle openClientSpace / leaveClientSpace avec sa vraie session : refusé, rien d'écrit", async () => {
    const headers = await f.login("a");
    const session = (await f.service.getSession(headers))!;
    await expect(f.service.openClientSpace(session, f.ids.B)).rejects.toThrow();
    await expect(f.service.openClientSpace(session, f.ids.A)).rejects.toThrow();
    await expect(f.service.leaveClientSpace(session)).rejects.toThrow();
    expect(await f.handle.db.select().from(auditLog)).toHaveLength(0);
    expect((await f.service.getSession(headers))?.ctx).toEqual({ userId: f.ids.userA, role: "client", clientId: f.ids.A });
  });

  it("un client qui forge un objet session avec l'id de session d'un admin : refusé", async () => {
    const admin = await adminSession();
    const client = (await f.service.getSession(await f.login("a")))!;
    const forged = { ...client, sessionId: admin.session.sessionId, user: { ...client.user, role: "admin" as const } };
    await expect(f.service.openClientSpace(forged, f.ids.B)).rejects.toThrow();
    expect((await f.service.getSession(admin.headers))?.actingAs).toBe(false);
    expect(await f.handle.db.select().from(auditLog)).toHaveLength(0);
  });

  it("admin : identifiant de client non textuel (File, nombre, objet, null) → introuvable", async () => {
    const { session } = await adminSession();
    for (const id of [new File(["x"], f.ids.A), 42, { id: f.ids.A }, null, undefined, [f.ids.A]]) {
      await expect(f.service.openClientSpace(session, id)).rejects.toThrow();
    }
    expect(await f.handle.db.select().from(auditLog)).toHaveLength(0);
  });

  it("admin dans l'espace de A, A supprimé (ligne effacée) : retour à l'espace admin, plus aucun accès à A", async () => {
    const { headers, session } = await adminSession();
    await f.service.openClientSpace(session, f.ids.A);
    await f.handle.db.delete(auditLog);
    await f.handle.db.delete(users).where(eq(users.clientId, f.ids.A));
    // T15a1 : le restaurant de A (clé étrangère RESTRICT) part avec lui.
    await f.handle.db.delete(restaurants).where(eq(restaurants.clientId, f.ids.A));
    await f.handle.db.delete(clients).where(eq(clients.id, f.ids.A));
    const after = await f.service.getSession(headers);
    expect(after?.actingAs).toBe(false);
    expect(after?.ctx).toEqual({ userId: f.ids.admin, role: "admin", clientId: null });
  });

  it("admin désactivé PENDANT qu'il est dans un espace : refusé", async () => {
    const { headers, session } = await adminSession();
    await f.service.openClientSpace(session, f.ids.A);
    await f.handle.db.update(users).set({ active: false }).where(eq(users.id, f.ids.admin));
    expect(await f.service.getSession(headers)).toBeNull();
    await expect(f.service.openClientSpace(session, f.ids.B)).rejects.toThrow();
  });

  it("deux onglets (même cookie) : le dernier espace ouvert vaut pour les deux, bandeau = vrai contexte, audit cohérent", async () => {
    const { headers } = await adminSession();
    const ongletA = (await f.service.getSession(headers))!;
    await f.service.openClientSpace(ongletA, f.ids.A);
    const ongletB = (await f.service.getSession(headers))!;
    await f.service.openClientSpace(ongletB, f.ids.B);
    // L'onglet A recharge : il voit l'espace de B (bandeau B), jamais un mélange A/B.
    const reload = (await f.service.getSession(headers))!;
    expect(reload.client).toEqual({ id: f.ids.B, name: "Boulangerie Martin" });
    expect(reload.ctx).toEqual({ userId: f.ids.admin, role: "admin", clientId: null, actingAsClientId: f.ids.B });
    // Données : seulement B.
    const data = createDataAccess(f.handle.db);
    expect((await data.clients.list(reload.ctx)).map((c) => c.id)).toEqual([f.ids.B]);
    // Un objet de session périmé (onglet A, resté sur A) ne permet pas d'agir sur A.
    await expect(data.clients.get(reload.ctx, f.ids.A)).rejects.toThrow();
    const audit = await f.handle.db.select().from(auditLog).orderBy(auditLog.createdAt);
    expect(audit.map((r) => [r.action, r.actingAsClientId])).toEqual([
      ["space.open", f.ids.A],
      ["space.close", f.ids.A],
      ["space.open", f.ids.B],
    ]);
  });

  it("onglet périmé : « Quitter » avec l'objet de session de l'onglet A ferme l'espace réellement ouvert (B) et l'écrit", async () => {
    const { headers } = await adminSession();
    const ongletA = (await f.service.getSession(headers))!;
    await f.service.openClientSpace(ongletA, f.ids.A);
    const staleA = (await f.service.getSession(headers))!;
    await f.service.openClientSpace((await f.service.getSession(headers))!, f.ids.B);
    await f.service.leaveClientSpace(staleA);
    expect((await f.service.getSession(headers))?.actingAs).toBe(false);
    const last = (await f.handle.db.select().from(auditLog).orderBy(auditLog.createdAt)).at(-1)!;
    expect([last.action, last.actingAsClientId]).toEqual(["space.close", f.ids.B]);
  });

  it("ouverture concurrente de A et B depuis deux onglets : un seul espace à la fin, l'audit ne laisse pas d'espace « ouvert » fantôme", async () => {
    const { headers } = await adminSession();
    const s = (await f.service.getSession(headers))!;
    await Promise.allSettled([f.service.openClientSpace(s, f.ids.A), f.service.openClientSpace(s, f.ids.B)]);
    const final = (await f.service.getSession(headers))!;
    expect(final.actingAs).toBe(true);
    const audit = await f.handle.db.select().from(auditLog).orderBy(auditLog.createdAt);
    const opens = audit.filter((r) => r.action === "space.open").length;
    const closes = audit.filter((r) => r.action === "space.close").length;
    // Chaque ouverture non suivie d'une fermeture doit correspondre à l'espace réellement ouvert.
    expect(opens - closes).toBe(1);
    expect(audit.filter((r) => r.action === "space.open").at(-1)?.actingAsClientId).toBe(final.client?.id);
  });

  it("session d'un client créée avant sa désactivation : ne peut plus servir à l'admin non plus (pas d'effet de bord)", async () => {
    const { headers, session } = await adminSession();
    await f.handle.db.update(clients).set({ active: false }).where(eq(clients.id, f.ids.A));
    await expect(f.service.openClientSpace(session, f.ids.A)).rejects.toThrow();
    expect((await f.service.getSession(headers))?.actingAs).toBe(false);
  });
});

describe("QA session : le cookie de session", () => {
  it("cookie posé : HttpOnly, SameSite=Lax, Path=/, durée ≤ 7 jours", async () => {
    const result = await f.service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: IP });
    if (!result.ok) throw new Error("connexion refusée");
    const cookie = result.headers.getSetCookie().find((c) => c.startsWith(`${COOKIE_PREFIX}.session_token=`))!;
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
    expect(cookie).toMatch(/Path=\//);
    const maxAge = Number(cookie.match(/Max-Age=(\d+)/)?.[1]);
    expect(maxAge).toBeGreaterThan(0);
    expect(maxAge).toBeLessThanOrEqual(7 * 24 * 3600);
    // Une seule session pour cette connexion.
    expect(await sessionsOf(f.ids.userA)).toHaveLength(1);
    expect(requestHeadersFrom(result.headers).get("cookie")).toContain(`${COOKIE_PREFIX}.session_token=`);
  });
});
