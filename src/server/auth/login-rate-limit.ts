// Limitation des tentatives de connexion, gardée en mémoire du processus (voir
// docs/decisions.md, T04) : remise à zéro au redémarrage, non partagée si l'app
// tourne un jour sur plusieurs instances.
//
// Chaque tentative est RÉSERVÉE (notée comme un échec) avant la vérification
// du mot de passe, de façon synchrone : des tentatives envoyées en même temps
// ne peuvent pas dépasser la limite. Une connexion réussie annule sa réservation.
import "server-only";

export interface LoginRateLimitOptions {
  maxFailures?: number;
  windowMs?: number;
  now?: () => number;
  /** Taille maximale de la table : au-delà, les entrées les plus anciennes sont oubliées. */
  maxEntries?: number;
}

export type RateLimitCheck = { allowed: true } | { allowed: false; retryAfterMs: number };

export class LoginRateLimiter {
  readonly maxFailures: number;
  readonly windowMs: number;
  readonly maxEntries: number;
  readonly #now: () => number;
  /** clé → instants des échecs (ou tentatives en cours) encore dans la fenêtre. */
  readonly #failures = new Map<string, number[]>();

  constructor(options: LoginRateLimitOptions = {}) {
    this.maxFailures = options.maxFailures ?? 5;
    this.windowMs = options.windowMs ?? 15 * 60_000;
    this.maxEntries = options.maxEntries ?? 10_000;
    this.#now = options.now ?? Date.now;
  }

  /** Clé « e-mail + IP ». */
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

  /** Note un échec (ou réserve une tentative) ; renvoie l'instant noté, pour `cancel`. */
  recordFailure(key: string): number {
    const list = this.#recent(key);
    const stamp = this.#now();
    list.push(stamp);
    // Supprimer puis remettre : la clé passe en fin de table (la plus récente).
    this.#failures.delete(key);
    this.#failures.set(key, list);
    if (this.#failures.size > this.maxEntries) this.#evict();
    return stamp;
  }

  /** Annule une réservation (tentative finalement réussie). */
  cancel(key: string, stamp: number): void {
    const list = this.#failures.get(key);
    if (!list) return;
    const i = list.indexOf(stamp);
    if (i !== -1) list.splice(i, 1);
    if (list.length === 0) this.#failures.delete(key);
  }

  /** Après une connexion réussie, le compteur de cette clé repart de zéro. */
  reset(key: string): void {
    this.#failures.delete(key);
  }

  get size(): number {
    return this.#failures.size;
  }

  #evict(): void {
    for (const key of [...this.#failures.keys()]) this.#recent(key);
    // Encore trop d'entrées : on oublie les plus anciennes (début de la table).
    for (const key of this.#failures.keys()) {
      if (this.#failures.size <= this.maxEntries) break;
      this.#failures.delete(key);
    }
  }
}

/**
 * Deux limites combinées : 5 échecs par (e-mail, IP) et 20 échecs par e-mail
 * quelle que soit l'IP, sur 15 minutes.
 */
export class LoginAttemptGuard {
  readonly byEmailAndIp: LoginRateLimiter;
  readonly byEmail: LoginRateLimiter;

  constructor(
    options: { now?: () => number; maxEntries?: number; perEmail?: number; byEmailAndIp?: LoginRateLimiter } = {},
  ) {
    const { now, maxEntries } = options;
    this.byEmailAndIp = options.byEmailAndIp ?? new LoginRateLimiter({ now, maxEntries, maxFailures: 5 });
    this.byEmail = new LoginRateLimiter({ now, maxEntries, maxFailures: options.perEmail ?? 20 });
  }

  /**
   * Vérifie les deux limites et réserve la tentative (synchrone : aucune autre
   * tentative ne peut s'intercaler). `succeeded()` annule la réservation.
   */
  acquire(email: string, ip: string): { allowed: true; succeeded: () => void } | { allowed: false; retryAfterMs: number } {
    const ipKey = LoginRateLimiter.key(email, ip);
    const emailKey = email.trim().toLowerCase();
    const checks = [this.byEmailAndIp.check(ipKey), this.byEmail.check(emailKey)];
    const blocked = checks.filter((c): c is { allowed: false; retryAfterMs: number } => !c.allowed);
    if (blocked.length > 0) {
      return { allowed: false, retryAfterMs: Math.max(...blocked.map((c) => c.retryAfterMs)) };
    }
    this.byEmailAndIp.recordFailure(ipKey);
    const emailStamp = this.byEmail.recordFailure(emailKey);
    return {
      allowed: true,
      succeeded: () => {
        this.byEmailAndIp.reset(ipKey);
        this.byEmail.cancel(emailKey, emailStamp);
      },
    };
  }
}
