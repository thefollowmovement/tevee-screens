// Limitation des tentatives de connexion, gardée en mémoire du processus (voir
// docs/decisions.md, T04) : remise à zéro au redémarrage, non partagée si l'app
// tourne un jour sur plusieurs instances.
//
// Chaque tentative est RÉSERVÉE (notée comme un échec) avant la vérification
// du mot de passe, de façon synchrone : des tentatives envoyées en même temps
// ne peuvent pas dépasser la limite. Une connexion réussie annule sa réservation.
//
// Table pleine (tour 3) : on n'oublie JAMAIS une entrée qui a encore un échec
// dans sa fenêtre (sinon un attaquant pourrait débloquer un compte en inondant
// la table). Seules les entrées expirées sont retirées ; si la table reste
// pleine, la nouvelle tentative est refusée.
import "server-only";

/**
 * Clé d'adresse IP quand celle du visiteur n'est pas connue
 * (`TRUSTED_PROXY_HOPS=0`, en-tête X-Forwarded-For absent ou trop court).
 * T14c : la limite par IP ne s'applique pas à cette clé (sinon tous les
 * visiteurs partageraient le même compteur) ; les limites par e-mail restent.
 */
export const UNKNOWN_IP = "inconnue";

/** Valeurs par défaut (documentées dans docs/decisions.md, T04 et T14c). */
export const LOGIN_LIMITS = {
  /** Échecs par couple (e-mail, IP). */
  perEmailAndIp: 5,
  /** Échecs par e-mail, quelle que soit l'IP. */
  perEmail: 20,
  /** Échecs par IP connue, toutes adresses e-mail confondues (pas pour la clé « inconnue », T14c). */
  perIp: 30,
  /** Fenêtre glissante. */
  windowMs: 15 * 60_000,
  /** Taille maximale de chaque table. */
  maxEntries: 10_000,
} as const;

export interface LoginRateLimitOptions {
  maxFailures?: number;
  windowMs?: number;
  now?: () => number;
  /** Taille maximale de la table : au-delà, les nouvelles clés sont refusées (`hasRoom`). */
  maxEntries?: number;
}

export type RateLimitCheck = { allowed: true } | { allowed: false; retryAfterMs: number };

export class LoginRateLimiter {
  readonly maxFailures: number;
  readonly windowMs: number;
  readonly maxEntries: number;
  readonly #now: () => number;
  /**
   * clé → instants des échecs (ou tentatives en cours) encore dans la fenêtre.
   * Ordre d'insertion de la Map = ordre de la dernière tentative notée : la
   * tête de table est la clé touchée il y a le plus longtemps.
   */
  readonly #failures = new Map<string, number[]>();

  constructor(options: LoginRateLimitOptions = {}) {
    this.maxFailures = options.maxFailures ?? LOGIN_LIMITS.perEmailAndIp;
    this.windowMs = options.windowMs ?? LOGIN_LIMITS.windowMs;
    this.maxEntries = options.maxEntries ?? LOGIN_LIMITS.maxEntries;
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
    else this.#failures.set(key, list); // même position dans la table
    return list;
  }

  /**
   * Retire les entrées expirées en tête de table et s'arrête à la première
   * encore valide. Chaque entrée n'est retirée qu'une fois : coût constant en
   * moyenne par tentative, jamais un parcours complet. Une entrée expirée
   * derrière une entrée valide (cas rare : réservation annulée) sera retirée
   * plus tard ; elle ne peut que rendre la table pleine un peu plus tôt.
   */
  #purgeExpired(): void {
    const since = this.#now() - this.windowMs;
    for (const [key, list] of this.#failures) {
      // `some` plutôt que le dernier élément : robuste si l'horloge recule.
      if (list.some((t) => t > since)) break;
      this.#failures.delete(key);
    }
  }

  check(key: string): RateLimitCheck {
    const list = this.#recent(key);
    if (list.length < this.maxFailures) return { allowed: true };
    const oldest = list[list.length - this.maxFailures]!;
    return { allowed: false, retryAfterMs: Math.max(0, oldest + this.windowMs - this.#now()) };
  }

  /**
   * Vrai si un échec peut être noté pour cette clé : elle est déjà dans la
   * table, ou il reste de la place après le retrait des entrées expirées.
   */
  hasRoom(key: string): boolean {
    if (this.#failures.has(key)) return true;
    this.#purgeExpired();
    return this.#failures.size < this.maxEntries;
  }

  /**
   * Note un échec (ou réserve une tentative) ; renvoie l'instant noté, pour
   * `cancel`, ou `null` si la table est pleine d'entrées encore valides (rien
   * n'est noté ni oublié).
   */
  recordFailure(key: string): number | null {
    if (!this.hasRoom(key)) return null;
    this.#purgeExpired();
    const list = this.#recent(key);
    const stamp = this.#now();
    list.push(stamp);
    // Supprimer puis remettre : la clé passe en fin de table (la plus récente).
    this.#failures.delete(key);
    this.#failures.set(key, list);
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
}

export type AcquireResult =
  | { allowed: true; succeeded: () => void }
  /** `limit` : une des trois limites est atteinte ; `full` : table pleine d'entrées valides. */
  | { allowed: false; reason: "limit" | "full"; retryAfterMs: number };

/**
 * Trois limites combinées sur 15 minutes : 5 échecs par (e-mail, IP), 20 échecs
 * par e-mail quelle que soit l'IP, 30 échecs par IP toutes adresses e-mail
 * confondues. Quand l'IP est inconnue (`UNKNOWN_IP`), la limite par IP n'est
 * pas appliquée : restent 5 échecs par e-mail (couple e-mail + « inconnue »)
 * et 20 par e-mail.
 */
export class LoginAttemptGuard {
  readonly byEmailAndIp: LoginRateLimiter;
  readonly byEmail: LoginRateLimiter;
  readonly byIp: LoginRateLimiter;

  constructor(
    options: {
      now?: () => number;
      maxEntries?: number;
      perEmail?: number;
      perIp?: number;
      byEmailAndIp?: LoginRateLimiter;
    } = {},
  ) {
    const { now, maxEntries } = options;
    this.byEmailAndIp =
      options.byEmailAndIp ?? new LoginRateLimiter({ now, maxEntries, maxFailures: LOGIN_LIMITS.perEmailAndIp });
    this.byEmail = new LoginRateLimiter({ now, maxEntries, maxFailures: options.perEmail ?? LOGIN_LIMITS.perEmail });
    this.byIp = new LoginRateLimiter({ now, maxEntries, maxFailures: options.perIp ?? LOGIN_LIMITS.perIp });
  }

  /**
   * Vérifie les trois limites et réserve la tentative (synchrone : aucune autre
   * tentative ne peut s'intercaler). `succeeded()` annule la réservation.
   */
  acquire(email: string, ip: string): AcquireResult {
    const pairKey = LoginRateLimiter.key(email, ip);
    const emailKey = email.trim().toLowerCase();
    // IP inconnue : pas de compteur commun à tous les visiteurs.
    const limitIp = ip !== UNKNOWN_IP;
    const checks = [this.byEmailAndIp.check(pairKey), this.byEmail.check(emailKey)];
    if (limitIp) checks.push(this.byIp.check(ip));
    const blocked = checks.filter((c): c is { allowed: false; retryAfterMs: number } => !c.allowed);
    if (blocked.length > 0) {
      return { allowed: false, reason: "limit", retryAfterMs: Math.max(...blocked.map((c) => c.retryAfterMs)) };
    }
    // Place vérifiée dans les trois tables AVANT d'écrire dans l'une d'elles :
    // soit la tentative est notée partout, soit nulle part.
    if (!this.byEmailAndIp.hasRoom(pairKey) || !this.byEmail.hasRoom(emailKey) || (limitIp && !this.byIp.hasRoom(ip))) {
      return { allowed: false, reason: "full", retryAfterMs: this.byIp.windowMs };
    }
    this.byEmailAndIp.recordFailure(pairKey);
    const emailStamp = this.byEmail.recordFailure(emailKey);
    const ipStamp = limitIp ? this.byIp.recordFailure(ip) : null;
    return {
      allowed: true,
      succeeded: () => {
        this.byEmailAndIp.reset(pairKey);
        if (emailStamp !== null) this.byEmail.cancel(emailKey, emailStamp);
        if (ipStamp !== null) this.byIp.cancel(ip, ipStamp);
      },
    };
  }
}
