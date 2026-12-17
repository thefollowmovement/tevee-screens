import { describe, expect, it } from "vitest";
import { LoginAttemptGuard, LoginRateLimiter } from "./login-rate-limit";

describe("LoginRateLimiter", () => {
  function limiter(max = 5) {
    const clock = { now: 1_000_000 };
    return { clock, l: new LoginRateLimiter({ maxFailures: max, windowMs: 15 * 60_000, now: () => clock.now, maxEntries: 3 }) };
  }

  it("clé insensible à la casse et aux espaces de l'e-mail, distincte par IP", () => {
    expect(LoginRateLimiter.key(" A@B.fr ", "1.2.3.4")).toBe("a@b.fr|1.2.3.4");
    expect(LoginRateLimiter.key("a@b.fr", "1.2.3.4")).not.toBe(LoginRateLimiter.key("a@b.fr", "1.2.3.5"));
  });

  it("autorise 5 échecs, bloque ensuite et indique le délai restant", () => {
    const { l, clock } = limiter();
    for (let i = 0; i < 5; i++) {
      expect(l.check("k").allowed).toBe(true);
      l.recordFailure("k");
      clock.now += 60_000;
    }
    const blocked = l.check("k");
    expect(blocked.allowed).toBe(false);
    // Premier échec il y a 5 min : encore 10 min à attendre.
    expect(!blocked.allowed && blocked.retryAfterMs).toBe(10 * 60_000);
  });

  it("fenêtre glissante : un vieil échec sort de la fenêtre", () => {
    const { l, clock } = limiter();
    for (let i = 0; i < 5; i++) l.recordFailure("k");
    clock.now += 15 * 60_000;
    expect(l.check("k").allowed).toBe(true);
  });

  it("reset efface le compteur", () => {
    const { l } = limiter();
    for (let i = 0; i < 5; i++) l.recordFailure("k");
    l.reset("k");
    expect(l.check("k").allowed).toBe(true);
  });

  it("purge les entrées expirées quand la table grossit (pas de fuite de mémoire)", () => {
    const { l, clock } = limiter();
    l.recordFailure("a");
    l.recordFailure("b");
    l.recordFailure("c");
    clock.now += 16 * 60_000;
    l.recordFailure("d");
    expect(l.size).toBe(1);
  });
});

describe("LoginRateLimiter : réservation et taille maximale", () => {
  it("cancel retire une seule réservation", () => {
    const l = new LoginRateLimiter({ maxFailures: 2, now: () => 1 });
    const a = l.recordFailure("k")!;
    l.recordFailure("k");
    expect(l.check("k").allowed).toBe(false);
    l.cancel("k", a);
    expect(l.check("k").allowed).toBe(true);
  });

  it("au-delà de maxEntries, les entrées encore valides ne sont JAMAIS oubliées : la nouvelle clé est refusée (tour 3)", () => {
    const l = new LoginRateLimiter({ maxEntries: 3, now: () => 1 });
    for (const k of ["a", "b", "c"]) expect(l.recordFailure(k)).toBe(1);
    expect(l.hasRoom("d")).toBe(false);
    expect(l.recordFailure("d")).toBeNull();
    expect(l.size).toBe(3);
    // Une clé déjà présente peut toujours être notée (jusqu'au blocage).
    for (let i = 0; i < 4; i++) expect(l.recordFailure("a")).not.toBeNull();
    expect(l.check("a").allowed).toBe(false);
  });

  it("une clé réutilisée devient la plus récente ; table pleine : refus plutôt qu'oubli", () => {
    const clock = { now: 0 };
    const l = new LoginRateLimiter({ maxEntries: 2, maxFailures: 2, now: () => clock.now, windowMs: 100 });
    l.recordFailure("a");
    clock.now = 5;
    l.recordFailure("b");
    clock.now = 10;
    l.recordFailure("a"); // « a » passe en fin de table, « b » devient la tête
    expect(l.check("a").allowed).toBe(false);
    expect(l.recordFailure("c")).toBeNull();
    // t = 106 : « b » (tête, t = 5) a expiré et laisse sa place ; « a » garde son échec de t = 10.
    clock.now = 106;
    expect(l.recordFailure("c")).not.toBeNull();
    expect(l.size).toBe(2);
    l.recordFailure("a");
    expect(l.check("a").allowed).toBe(false);
  });
});

describe("LoginAttemptGuard (5 par e-mail + IP, 20 par e-mail, 30 par IP)", () => {
  function guard() {
    const clock = { now: 1_000_000 };
    return { clock, g: new LoginAttemptGuard({ now: () => clock.now }) };
  }

  it("réserve de façon synchrone : 20 demandes d'affilée → 5 autorisées", () => {
    const { g } = guard();
    const allowed = Array.from({ length: 20 }, () => g.acquire("a@b.fr", "1.1.1.1")).filter((r) => r.allowed);
    expect(allowed).toHaveLength(5);
  });

  it("changer d'IP ne remet pas à zéro le compteur de l'e-mail : bloqué au 21e échec", () => {
    const { g } = guard();
    for (let i = 0; i < 20; i++) expect(g.acquire("a@b.fr", `10.0.0.${i}`).allowed).toBe(true);
    expect(g.acquire("A@b.fr", "10.0.1.1").allowed).toBe(false);
    // Un autre e-mail n'est pas touché.
    expect(g.acquire("c@d.fr", "10.0.1.1").allowed).toBe(true);
  });

  it("une réussite annule sa réservation et vide le compteur e-mail + IP", () => {
    const { g } = guard();
    for (let i = 0; i < 4; i++) g.acquire("a@b.fr", "1.1.1.1");
    const ok = g.acquire("a@b.fr", "1.1.1.1");
    expect(ok.allowed).toBe(true);
    if (ok.allowed) ok.succeeded();
    for (let i = 0; i < 5; i++) expect(g.acquire("a@b.fr", "1.1.1.1").allowed).toBe(true);
    expect(g.acquire("a@b.fr", "1.1.1.1").allowed).toBe(false);
  });

  it("indique le délai le plus long des deux limites", () => {
    const { g, clock } = guard();
    for (let i = 0; i < 5; i++) {
      g.acquire("a@b.fr", "1.1.1.1");
      clock.now += 60_000;
    }
    const r = g.acquire("a@b.fr", "1.1.1.1");
    expect(!r.allowed && r.retryAfterMs).toBe(10 * 60_000);
  });
});
