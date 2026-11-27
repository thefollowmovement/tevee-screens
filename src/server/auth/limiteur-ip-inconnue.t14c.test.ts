// T14c — adresse IP « inconnue » (TRUSTED_PROXY_HOPS=0, en-tête absent ou mal
// formé) : pas de compteur par IP commun à tous les visiteurs ; la limite par
// compte (e-mail) s'applique toujours ; une IP connue garde sa limite.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, EMAILS, PASSWORDS, type AuthFixture } from "./auth-test-helpers";
import { authConfigWarnings } from "./config";
import { LOGIN_LIMITS, LoginAttemptGuard, UNKNOWN_IP } from "./login-rate-limit";
import { clientIp } from "./next";
import { createAuthService } from "./session";

const WRONG = "mauvais-mot-de-passe";

describe("clientIp : cas qui donnent l'adresse « inconnue »", () => {
  it.each([
    ["TRUSTED_PROXY_HOPS=0", 0, "203.0.113.5"],
    ["en-tête absent", 1, null],
    ["en-tête vide", 1, ""],
    ["en-tête trop court pour 2 proxys", 2, "203.0.113.5"],
    ["valeur vide à la position attendue", 1, "203.0.113.5, "],
  ])("%s → UNKNOWN_IP", (_nom, hops, entete) => {
    const h = new Headers();
    if (entete !== null) h.set("x-forwarded-for", entete);
    expect(clientIp(h, hops)).toBe(UNKNOWN_IP);
  });

  it("adresse connue avec un proxy de confiance", () => {
    expect(clientIp(new Headers({ "x-forwarded-for": "1.2.3.4, 203.0.113.5" }), 1)).toBe("203.0.113.5");
  });
});

describe("avertissement de démarrage (production, TRUSTED_PROXY_HOPS=0)", () => {
  it("dit que la limite par IP est désactivée et que la table des tentatives peut être remplie", () => {
    const texte = authConfigWarnings({ NODE_ENV: "production", TRUSTED_PROXY_HOPS: "0" }).join(" ");
    expect(texte).toMatch(/par adresse IP est alors désactivée/);
    expect(texte).toMatch(/remplir la table des tentatives/);
    expect(texte).toMatch(/refusées pendant 15 minutes/);
    expect(texte).toMatch(/TRUSTED_PROXY_HOPS=1/);
  });
});

describe("LoginAttemptGuard : IP inconnue", () => {
  function guard() {
    const clock = { now: 1_000_000 };
    return { clock, g: new LoginAttemptGuard({ now: () => clock.now }) };
  }

  it("deux visiteurs à IP inconnue ne se bloquent pas l'un l'autre via le compteur par IP", () => {
    const { g } = guard();
    // Le visiteur 1 enchaîne bien plus d'échecs que la limite par IP, sur des comptes variés.
    for (let i = 0; i < LOGIN_LIMITS.perIp * 2; i++) {
      expect(g.acquire(`essai-${i}@ex.fr`, UNKNOWN_IP).allowed).toBe(true);
    }
    // Le visiteur 2 (autre compte) n'est pas bloqué.
    expect(g.acquire("visiteur2@ex.fr", UNKNOWN_IP).allowed).toBe(true);
    expect(g.byIp.size).toBe(0);
  });

  it("la limite par compte s'applique toujours : 5 échecs sur un e-mail → bloqué (même e-mail en majuscules)", () => {
    const { g, clock } = guard();
    for (let k = 0; k < LOGIN_LIMITS.perEmailAndIp; k++) {
      expect(g.acquire("victime@ex.fr", UNKNOWN_IP).allowed).toBe(true);
    }
    const refus = g.acquire(" Victime@EX.fr ", UNKNOWN_IP);
    expect(refus).toMatchObject({ allowed: false, reason: "limit" });
    expect(!refus.allowed && refus.retryAfterMs).toBe(LOGIN_LIMITS.windowMs);
    // Un autre compte, à IP inconnue aussi, passe.
    expect(g.acquire("autre@ex.fr", UNKNOWN_IP).allowed).toBe(true);
    clock.now += LOGIN_LIMITS.windowMs;
    expect(g.acquire("victime@ex.fr", UNKNOWN_IP).allowed).toBe(true);
  });

  it("la limite par e-mail toutes IP confondues compte aussi les essais à IP inconnue", () => {
    const { g } = guard();
    // 15 échecs depuis 3 IP connues + 5 à IP inconnue = 20 → bloqué partout.
    for (let ip = 0; ip < 3; ip++) for (let k = 0; k < 5; k++) g.acquire("cible@ex.fr", `192.0.2.${ip}`);
    for (let k = 0; k < 5; k++) expect(g.acquire("cible@ex.fr", UNKNOWN_IP).allowed).toBe(true);
    expect(g.acquire("cible@ex.fr", "192.0.2.99")).toMatchObject({ allowed: false, reason: "limit" });
  });

  it("une IP connue garde sa limite de 30 échecs, sans effet sur les visiteurs à IP inconnue", () => {
    const { g } = guard();
    for (let i = 0; i < LOGIN_LIMITS.perIp; i++) expect(g.acquire(`x-${i}@ex.fr`, "198.51.100.7").allowed).toBe(true);
    expect(g.acquire("encore@ex.fr", "198.51.100.7")).toMatchObject({ allowed: false, reason: "limit" });
    expect(g.acquire("encore@ex.fr", UNKNOWN_IP).allowed).toBe(true);
  });

  it("succès à IP inconnue : la réservation par e-mail est annulée, rien n'est noté par IP", () => {
    const { g } = guard();
    const essai = g.acquire("gerant@ex.fr", UNKNOWN_IP);
    expect(essai.allowed).toBe(true);
    if (essai.allowed) essai.succeeded();
    expect([g.byEmailAndIp.size, g.byEmail.size, g.byIp.size]).toEqual([0, 0, 0]);
  });
});

describe("service de connexion (better-auth + PGlite) : IP inconnue", () => {
  let f: AuthFixture;
  beforeEach(async () => {
    f = await createAuthFixture();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await f.close();
  });

  function service() {
    const guard = new LoginAttemptGuard({ now: () => f.clock.now });
    return { guard, service: createAuthService({ db: f.handle.db, auth: f.auth, limiter: guard }) };
  }

  it("un attaquant à IP inconnue (40 échecs) ne bloque pas un gérant à IP inconnue ; le compte visé, lui, est bloqué", async () => {
    const { service: s } = service();
    for (let i = 0; i < 35; i++) {
      expect(await s.signIn({ email: `w${i}@ex.fr`, password: WRONG, ip: UNKNOWN_IP })).toMatchObject({ reason: "invalid" });
    }
    for (let k = 0; k < LOGIN_LIMITS.perEmailAndIp; k++) {
      await s.signIn({ email: EMAILS.b, password: WRONG, ip: UNKNOWN_IP });
    }
    // Autre visiteur, IP inconnue aussi : il se connecte.
    expect(await s.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: UNKNOWN_IP })).toMatchObject({ ok: true });
    // Le compte B, visé 5 fois, est bloqué même avec le bon mot de passe.
    expect(await s.signIn({ email: EMAILS.b, password: PASSWORDS.b, ip: UNKNOWN_IP })).toMatchObject({
      ok: false,
      reason: "rate_limited",
    });
  });

  it("IP connue : 30 échecs bloquent cette IP, même avec le bon mot de passe ; une IP inconnue passe", async () => {
    const { service: s } = service();
    for (let i = 0; i < LOGIN_LIMITS.perIp; i++) {
      await s.signIn({ email: `w${i}@ex.fr`, password: WRONG, ip: "198.51.100.8" });
    }
    expect(await s.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: "198.51.100.8" })).toMatchObject({
      reason: "rate_limited",
    });
    expect(await s.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: UNKNOWN_IP })).toMatchObject({ ok: true });
  });
});
