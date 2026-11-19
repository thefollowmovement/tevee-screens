// T04 tour 2 — tests QA de la limitation des tentatives (service réel :
// better-auth + PGlite) : tentatives simultanées, plafond par e-mail sur
// plusieurs IP, longueur de l'e-mail, table pleine.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sessions } from "@/server/db/schema";
import { createAuthFixture, EMAILS, PASSWORDS, type AuthFixture } from "./auth-test-helpers";
import { LoginAttemptGuard } from "./login-rate-limit";
import { createAuthService, LOGIN_ERROR } from "./session";

let f: AuthFixture;
beforeEach(async () => {
  f = await createAuthFixture();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await f.close();
});

const IP = "192.0.2.77";
const WINDOW = 15 * 60_000;

/** Service avec la double limite réelle (5 par e-mail + IP, 20 par e-mail) et l'horloge simulée. */
function guardedService(maxEntries?: number) {
  const guard = new LoginAttemptGuard({ now: () => f.clock.now, maxEntries });
  return { guard, service: createAuthService({ db: f.handle.db, auth: f.auth, limiter: guard }) };
}

describe("QA tour 2 : tentatives simultanées", () => {
  it.each([20, 50])("%i tentatives simultanées (même IP) : au plus 5 mots de passe vérifiés", async (n) => {
    const { service } = guardedService();
    const spy = vi.spyOn(f.auth.api, "signInEmail");
    const results = await Promise.all(
      Array.from({ length: n }, () => service.signIn({ email: EMAILS.a, password: "mauvais-mot-de-passe", ip: IP })),
    );
    expect(spy.mock.calls.length).toBeLessThanOrEqual(5);
    expect(results.filter((r) => !r.ok && r.reason === "invalid")).toHaveLength(5);
    expect(results.filter((r) => !r.ok && r.reason === "rate_limited")).toHaveLength(n - 5);
  });

  it("50 tentatives simultanées réparties sur 10 IP : au plus 20 vérifiées (plafond par e-mail)", async () => {
    const { service } = guardedService();
    const spy = vi.spyOn(f.auth.api, "signInEmail");
    await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        service.signIn({ email: EMAILS.a, password: "mauvais-mot-de-passe", ip: `198.51.100.${i % 10}` }),
      ),
    );
    expect(spy.mock.calls.length).toBeLessThanOrEqual(20);
  });

  it("49 échecs simultanés + le bon mot de passe en même temps : jamais de connexion", async () => {
    const { service } = guardedService();
    const attempts = Array.from({ length: 49 }, () =>
      service.signIn({ email: EMAILS.a, password: "mauvais-mot-de-passe", ip: IP }),
    );
    const good = service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: IP });
    await Promise.all(attempts);
    expect((await good).ok).toBe(false);
    expect(await f.handle.db.select().from(sessions)).toHaveLength(0);
  });

  it("une connexion réussie en parallèle d'échecs n'efface pas les échecs des AUTRES IP", async () => {
    const { service } = guardedService();
    for (let i = 0; i < 4; i++) {
      for (let k = 0; k < 4; k++) {
        await service.signIn({ email: EMAILS.a, password: "mauvais-mot-de-passe", ip: `198.51.100.${i}` });
      }
    }
    // 16 échecs sur 4 IP ; le vrai gérant se connecte depuis chez lui.
    expect((await service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: "203.0.113.1" })).ok).toBe(true);
    // Il reste 4 échecs possibles par e-mail avant le plafond de 20.
    const ips = Array.from({ length: 5 }, (_, i) => `198.51.100.${100 + i}`);
    const out = [];
    for (const ip of ips) out.push(await service.signIn({ email: EMAILS.a, password: "mauvais-mot-de-passe", ip }));
    expect(out.map((r) => (r.ok ? "ok" : r.reason))).toEqual(["invalid", "invalid", "invalid", "invalid", "rate_limited"]);
  });
});

describe("QA tour 2 : plafond par e-mail sur 10 IP différentes", () => {
  it("10 IP × 2 échecs = 20 : la 21e tentative est bloquée, même depuis une 11e IP et avec le bon mot de passe ; débloquée après 15 min", async () => {
    const { service } = guardedService();
    const start = f.clock.now;
    for (let ip = 0; ip < 10; ip++) {
      for (let k = 0; k < 2; k++) {
        const r = await service.signIn({ email: EMAILS.a, password: "mauvais-mot-de-passe", ip: `198.51.100.${ip}` });
        expect(r).toEqual({ ok: false, reason: "invalid", message: LOGIN_ERROR });
      }
    }
    expect(await service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: "198.51.100.200" })).toMatchObject({
      ok: false,
      reason: "rate_limited",
    });
    // Casse et espaces changés : même compteur.
    expect(await service.signIn({ email: ` ${EMAILS.a.toUpperCase()} `, password: PASSWORDS.a, ip: "198.51.100.201" })).toMatchObject({
      reason: "rate_limited",
    });
    // Un autre compte n'est pas touché.
    expect((await service.signIn({ email: EMAILS.b, password: PASSWORDS.b, ip: "198.51.100.0" })).ok).toBe(true);
    f.clock.now = start + WINDOW;
    expect((await service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: "198.51.100.200" })).ok).toBe(true);
  });
});

describe("QA tour 2 : longueur de l'e-mail", () => {
  const local = (n: number) => `${"a".repeat(n - "@ex.fr".length)}@ex.fr`;

  it("254 caractères : traité normalement (compté, message générique)", async () => {
    const { service, guard } = guardedService();
    const email = local(254);
    expect(email).toHaveLength(254);
    const spy = vi.spyOn(f.auth.api, "signInEmail");
    for (let i = 0; i < 5; i++) {
      expect(await service.signIn({ email, password: "mauvais-mot-de-passe", ip: IP })).toEqual({
        ok: false,
        reason: "invalid",
        message: LOGIN_ERROR,
      });
    }
    expect(spy).toHaveBeenCalledTimes(5);
    expect(await service.signIn({ email, password: "mauvais-mot-de-passe", ip: IP })).toMatchObject({ reason: "rate_limited" });
    expect(guard.byEmail.size).toBe(1);
  });

  it("255 caractères : refus immédiat, ni better-auth ni limiteur (pas de remplissage possible)", async () => {
    const { service, guard } = guardedService();
    const spy = vi.spyOn(f.auth.api, "signInEmail");
    for (let i = 0; i < 50; i++) {
      expect(await service.signIn({ email: `${i}${local(254)}`, password: "x", ip: IP })).toEqual({
        ok: false,
        reason: "invalid",
        message: LOGIN_ERROR,
      });
    }
    expect(spy).not.toHaveBeenCalled();
    expect(guard.byEmail.size).toBe(0);
    expect(guard.byEmailAndIp.size).toBe(0);
  });

  it("254 caractères après suppression des espaces autour : accepté comme 254", async () => {
    const { service, guard } = guardedService();
    await service.signIn({ email: `   ${local(254)}   `, password: "mauvais-mot-de-passe", ip: IP });
    expect(guard.byEmail.size).toBe(1);
  });
});

describe("QA tour 2 : table du limiteur pleine (> 10 000 entrées)", () => {
  it("la taille reste plafonnée et une nouvelle clé est toujours bloquée à la 6e tentative", () => {
    const guard = new LoginAttemptGuard({ now: () => f.clock.now });
    for (let i = 0; i < 12_000; i++) guard.acquire(`rempli-${i}@ex.fr`, IP);
    expect(guard.byEmail.size).toBeLessThanOrEqual(10_000);
    expect(guard.byEmailAndIp.size).toBeLessThanOrEqual(10_000);
    // Tour 3 (décisions T04) : la limite par IP (30) bloque cette inondation et
    // une table pleine refuse au lieu d'oublier. La nouvelle clé peut donc être
    // refusée dès la 1re tentative ; l'exigence reste : jamais plus de 5, et la
    // 6e toujours refusée.
    const results = Array.from({ length: 6 }, () => guard.acquire("nouveau@ex.fr", IP));
    expect(results.filter((r) => r.allowed).length).toBeLessThanOrEqual(5);
    expect(results[5]!.allowed).toBe(false);
  });

  it("table pleine : une nouvelle tentative ne coûte pas beaucoup plus cher que table à moitié vide (pas de parcours complet à chaque requête)", () => {
    const time = (prefill: number) => {
      const guard = new LoginAttemptGuard({ now: () => f.clock.now });
      for (let i = 0; i < prefill; i++) guard.acquire(`rempli-${i}@ex.fr`, IP);
      const start = performance.now();
      for (let i = 0; i < 1_000; i++) guard.acquire(`nouveau-${i}@ex.fr`, IP);
      return performance.now() - start;
    };
    const halfEmpty = time(5_000); // 6 000 entrées au plus : pas d'éviction
    const full = time(10_000); // chaque tentative dépasse le plafond
    // Rapport mesuré relatif (indépendant de la vitesse de la machine).
    expect(full / Math.max(halfEmpty, 1)).toBeLessThan(10);
  });

  it("un e-mail BLOQUÉ n'est pas débloqué en inondant la table d'e-mails bidon (mot de passe vide, sans hachage)", async () => {
    const { service } = guardedService();
    // L'attaquant épuise le plafond de 20 échecs sur le compte visé (4 IP × 5).
    for (let ip = 0; ip < 4; ip++) {
      for (let k = 0; k < 5; k++) {
        await service.signIn({ email: EMAILS.a, password: "mauvais-mot-de-passe", ip: `198.51.100.${ip}` });
      }
    }
    expect((await service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: "198.51.100.50" })).ok).toBe(false);
    // Puis envoie 10 001 tentatives bon marché (e-mail inventé, mot de passe vide :
    // aucun hachage côté serveur) depuis une seule IP.
    const spy = vi.spyOn(f.auth.api, "signInEmail");
    const start = performance.now();
    for (let i = 0; i < 10_001; i++) {
      await service.signIn({ email: `bidon-${i}@ex.fr`, password: "", ip: "198.51.100.9" });
    }
    const elapsed = performance.now() - start;
    expect(spy).not.toHaveBeenCalled();
    // Moins d'une minute plus tard (horloge simulée inchangée), le compte visé
    // doit TOUJOURS être bloqué.
    const after = await service.signIn({ email: EMAILS.a, password: PASSWORDS.a, ip: "198.51.100.51" });
    expect({ ok: after.ok, elapsedUnder60s: elapsed < 60_000 }).toEqual({ ok: false, elapsedUnder60s: true });
  }, 120_000);
});
