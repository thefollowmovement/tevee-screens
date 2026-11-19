// Limitation des tentatives de connexion : 5 échecs par 15 minutes pour un même
// couple (e-mail, adresse IP). Gardé en mémoire du processus pour l'instant
// (voir docs/decisions.md, T04) : remis à zéro au redémarrage, et non partagé
// si l'app tourne un jour sur plusieurs instances.
import "server-only";

export interface LoginRateLimitOptions {
  maxFailures?: number;
  windowMs?: number;
  now?: () => number;
  /** Au-delà de ce nombre d'entrées, les entrées expirées sont purgées. */
  maxEntries?: number;
}

export type RateLimitCheck = { allowed: true } | { allowed: false; retryAfterMs: number };

export class LoginRateLimiter {
  readonly maxFailures: number;
  readonly windowMs: number;
  readonly #now: () => number;
  readonly #maxEntries: number;
  /** clé → instants des échecs encore dans la fenêtre. */
  readonly #failures = new Map<string, number[]>();

  constructor(options: LoginRateLimitOptions = {}) {
    this.maxFailures = options.maxFailures ?? 5;
    this.windowMs = options.windowMs ?? 15 * 60_000;
    this.#now = options.now ?? Date.now;
    this.#maxEntries = options.maxEntries ?? 10_000;
  }

  static key(email: string, ip: string): string {
    return `${email.trim().toLowerCase()}|${ip}`;
  }

  #recent(key: string): number[] {
    const since = this.#now() - this.windowMs;
    const list = (this.#failures.get(key) ?? []).filter((t) => t > since);
    if (list.length === 0) this.#failures.delete(key);
    else this.#failures.set(key, list);
    return list;
  }

  check(key: string): RateLimitCheck {
    const list = this.#recent(key);
    if (list.length < this.maxFailures) return { allowed: true };
    const oldest = list[list.length - this.maxFailures]!;
    return { allowed: false, retryAfterMs: Math.max(0, oldest + this.windowMs - this.#now()) };
  }

  recordFailure(key: string): void {
    const list = this.#recent(key);
    list.push(this.#now());
    this.#failures.set(key, list);
    if (this.#failures.size > this.#maxEntries) this.#purge();
  }

  /** Après une connexion réussie, le compteur de ce couple repart de zéro. */
  reset(key: string): void {
    this.#failures.delete(key);
  }

  get size(): number {
    return this.#failures.size;
  }

  #purge(): void {
    for (const key of [...this.#failures.keys()]) this.#recent(key);
  }
}
