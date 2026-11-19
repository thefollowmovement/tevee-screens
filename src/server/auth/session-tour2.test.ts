// T04 (tour 2) : limitation (e-mail seul, concurrence, e-mail démesuré),
// cookie Secure en production, ancienne session fermée à la connexion, audit
// des espaces (concurrence, client désactivé).
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { auditLog, clients, sessions } from "@/server/db/schema";
import { createAuthFixture, EMAILS, PASSWORDS, requestHeadersFrom, type AuthFixture } from "./auth-test-helpers";
import { createAuth } from "./better-auth";
import { createAuthService, LOGIN_ERROR } from "./session";

let f: AuthFixture;
beforeEach(async () => {
  f = await createAuthFixture();
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await f.close();
});

const wrong = (ip: string, email: string = EMAILS.a) =>
  f.service.signIn({ email, password: "mauvais-mot-de-passe", ip });

describe("limitation : contournements", () => {
  it("changer d'IP ne remet pas à zéro le compteur de l'e-mail (20 échecs max, toutes IP confondues)", async () => {
    for (let i = 0; i < 20; i++) {
      expect(await wrong(`10.0.${Math.floor(i / 4)}.${i}`)).toMatchObject({ reason: "invalid" });
    }
    const result = await f.service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: "192.0.2.200" });
    expect(result).toMatchObject({ ok: false, reason: "rate_limited" });
    expect(result.ok === false && result.message).toMatch(/^Trop de tentatives/);
    // L'autre client se connecte normalement.
    expect((await f.service.signIn({ email: EMAILS.b, password: PASSWORDS.b, ip: "192.0.2.200" })).ok).toBe(true);
  });

  it("10 échecs simultanés + le bon mot de passe : 5 vérifications au plus, pas de connexion", async () => {
    const spy = vi.spyOn(f.auth.api, "signInEmail");
    const all = [...Array.from({ length: 10 }, () => wrong("192.0.2.7")), f.service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: "192.0.2.7" })];
    const results = await Promise.all(all);
    expect(spy.mock.calls.length).toBeLessThanOrEqual(5);
    expect(results.at(-1)).toMatchObject({ ok: false, reason: "rate_limited" });
    expect(await f.handle.db.select().from(sessions)).toHaveLength(0);
  });

  it("e-mail de plus de 254 caractères : message générique, ni limiteur ni better-auth", async () => {
    const spy = vi.spyOn(f.auth.api, "signInEmail");
    const email = `${"a".repeat(250)}@example.com`;
    for (let i = 0; i < 10; i++) {
      expect(await f.service.signIn({ email, password: "x", ip: "192.0.2.8" })).toEqual({ ok: false, reason: "invalid", message: LOGIN_ERROR });
    }
    expect(spy).not.toHaveBeenCalled();
    expect(f.limiter.byEmail.size).toBe(0);
    expect(f.limiter.byEmailAndIp.size).toBe(0);
  });
});

describe("connexion sur un appareil qui a déjà une session", () => {
  it("l'ancienne session (autre compte) est supprimée, il n'en reste qu'une", async () => {
    const old = await f.login("b");
    const result = await f.service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: "1", headers: old });
    expect(result.ok).toBe(true);
    expect(await f.service.getSession(old)).toBeNull();
    expect(await f.handle.db.select().from(sessions).where(eq(sessions.userId, f.ids.userB))).toHaveLength(0);
    expect(await f.handle.db.select().from(sessions)).toHaveLength(1);
  });

  it("admin dans un espace qui se reconnecte : l'ancienne session est fermée et l'espace aussi dans l'audit", async () => {
    const old = await f.login("admin");
    await f.service.openClientSpace((await f.service.getSession(old))!, f.ids.A);
    const result = await f.service.signIn({ email: EMAILS.admin, password: PASSWORDS.admin, ip: "1", headers: old });
    expect(result.ok).toBe(true);
    expect(await f.service.getSession(old)).toBeNull();
    const fresh = await f.service.getSession(requestHeadersFrom(result.ok ? result.headers : new Headers()));
    expect(fresh?.actingAs).toBe(false);
    const actions = (await f.handle.db.select().from(auditLog).orderBy(auditLog.createdAt)).map((r) => r.action);
    expect(actions).toEqual(["space.open", "space.close"]);
  });
});

describe("audit des espaces", () => {
  it("ouvertures concurrentes (A puis B, plusieurs fois) : une ouverture de plus que les fermetures, la dernière = l'espace réel", async () => {
    const headers = await f.login("admin");
    const s = (await f.service.getSession(headers))!;
    await Promise.allSettled([
      f.service.openClientSpace(s, f.ids.A),
      f.service.openClientSpace(s, f.ids.B),
      f.service.openClientSpace(s, f.ids.A),
      f.service.openClientSpace(s, f.ids.B),
    ]);
    const final = (await f.service.getSession(headers))!;
    const rows = await f.handle.db.select().from(auditLog).orderBy(auditLog.createdAt);
    const opens = rows.filter((r) => r.action === "space.open");
    const closes = rows.filter((r) => r.action === "space.close");
    expect(opens.length - closes.length).toBe(1);
    expect(opens.at(-1)?.clientId).toBe(final.client?.id);
    // Chaque fermeture ferme bien l'espace ouvert juste avant.
    let open: string | null = null;
    for (const r of rows) {
      if (r.action === "space.open") {
        expect(open).toBeNull();
        open = r.clientId;
      } else {
        expect(r.clientId).toBe(open);
        open = null;
      }
    }
  });

  it("client désactivé pendant que l'admin y est : space.close écrit une seule fois (raison « client désactivé »)", async () => {
    const headers = await f.login("admin");
    await f.service.openClientSpace((await f.service.getSession(headers))!, f.ids.A);
    await f.handle.db.update(clients).set({ active: false }).where(eq(clients.id, f.ids.A));
    await Promise.all([f.service.getSession(headers), f.service.getSession(headers)]);
    await f.service.getSession(headers);
    const closes = await f.handle.db.select().from(auditLog).where(eq(auditLog.action, "space.close"));
    expect(closes).toHaveLength(1);
    expect(closes[0]).toMatchObject({ actorUserId: f.ids.admin, clientId: f.ids.A, actingAsClientId: f.ids.A, details: { reason: "client désactivé" } });
  });
});

describe("cookie de session en production", () => {
  it("toujours « Secure » (préfixe __Secure-), même si l'adresse est locale", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("AUTORISER_HTTP_LOCAL", "1");
    const auth = createAuth(f.handle.db, { secret: "x".repeat(16) + "y".repeat(16), baseURL: "http://localhost:3106" });
    const service = createAuthService({ db: f.handle.db, auth });
    const result = await service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: "1" });
    expect(result.ok).toBe(true);
    const cookie = result.ok ? result.headers.getSetCookie()[0]! : "";
    expect(cookie).toMatch(/^__Secure-tevee\.session_token=/);
    expect(cookie).toMatch(/; Secure/i);
  });

  it("production avec une adresse http : refusé à la création", () => {
    vi.stubEnv("NODE_ENV", "production");
    expect(() => createAuth(f.handle.db, { secret: "x".repeat(16) + "y".repeat(16), baseURL: "http://ecrans.example.com" })).toThrow(/https/);
  });
});
