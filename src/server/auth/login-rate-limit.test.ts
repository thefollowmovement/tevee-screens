import { describe, expect, it } from "vitest";
import { LoginRateLimiter } from "./login-rate-limit";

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
