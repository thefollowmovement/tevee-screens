// E-mail à l'équipe Tevee quand une alerte importante s'ouvre (T12).
//
// - Désactivé si l'envoi n'est pas réglé (aucune tentative, aucune écriture).
// - Une alerte n'est envoyée qu'une fois : elle est « réservée » en base
//   (`notified_at`, `FOR UPDATE SKIP LOCKED`) avant l'envoi ; deux workers ne
//   l'envoient pas tous les deux.
// - Regroupement : un seul e-mail par passage (au plus un passage par
//   minute) pour toutes les alertes ouvertes depuis le précédent.
// - Envoi en échec : les alertes sont remises « à envoyer », nouvel essai
//   plus tard (délai doublé à chaque échec, 1 h au plus). Jamais d'erreur
//   remontée à la boucle, jamais d'identifiants SMTP dans les journaux.
// - Arrêt du worker (T14d) : `drain` attend l'envoi en cours au plus
//   `SHUTDOWN_EMAIL_WAIT_MS`, puis l'abandonne (connexion SMTP fermée) et lève
//   notre réservation ; plus aucune écriture en base ensuite.
// - Chaque envoi terminé (réussi ou raté) est noté pour /admin (T66,
//   ./email-state.ts). L'e-mail d'essai est à part : ./email-test.ts.
import { and, asc, eq, gte, inArray, isNull, lt, lte, or } from "drizzle-orm";
import { alerts, clients } from "@/server/db/schema";
import { prepareSmtpRedaction, type AlertEmailConfig } from "@/server/alerts/email-config";
import {
  alertOpenedAtText,
  alertTypeLabel,
  EMAILED_ALERT_TYPES,
  teamAlertMessage,
  XIBO_UNREACHABLE_ALERT,
} from "@/server/alerts/types";
import type { WorkerDeps } from "./deps";
import { recordEmailFailure, recordEmailSuccess } from "./email-state";
import { logRedactedText, namedErrorText } from "./log-text";
import { removeLoneSurrogates, truncateGraphemes } from "./text";

export interface AlertMail {
  from: string;
  to: string[];
  subject: string;
  text: string;
  /** Version HTML (invitations, T107a) ; absente : texte seul. */
  html?: string;
}

/** Moyen d'envoi (SMTP en production, faux transport dans les tests). */
export interface AlertMailer {
  /**
   * Envoie l'e-mail. `signal` : abandon de l'envoi (limite dure dépassée) ; le
   * transport SMTP ferme alors sa connexion pour que l'envoi n'aboutisse jamais.
   * Aboutit dès qu'une adresse au moins est acceptée ; `rejected` : adresses
   * refusées par le serveur d'e-mail (T73).
   */
  send(mail: AlertMail, signal?: AbortSignal): Promise<{ rejected: string[] } | void>;
}

/** Adresses refusées, pour le journal et /admin (réglage de l'équipe Tevee), ou nul si aucune. */
export function rejectedAddresses(result: { rejected: string[] } | void): string | null {
  return result && result.rejected.length > 0 ? logRedactedText(result.rejected.join(", "), SAFE_MESSAGE_MAX_LENGTH, (t) => t) : null;
}

export interface AlertNotifier {
  /** Envoie (au plus) un e-mail regroupant les alertes importantes ouvertes et pas encore envoyées. */
  run(deps: Pick<WorkerDeps, "db" | "logger" | "now">): Promise<{ sent: number }>;
  /**
   * Arrêt du worker : plus aucun nouvel envoi ; l'envoi en cours est attendu
   * au plus `timeoutMs`, puis abandonné (sa connexion fermée, il ne peut plus
   * aboutir ni écrire en base) et seule notre réservation est levée. Une fois
   * la promesse résolue, le notificateur n'écrit plus jamais en base.
   */
  drain?(deps: Pick<WorkerDeps, "db" | "logger">, timeoutMs: number): Promise<void>;
}

/** Nombre maximal d'alertes par e-mail (les suivantes partent au passage suivant). */
export const MAX_ALERTS_PER_EMAIL = 50;
/** Une alerte plus ancienne que ceci n'est plus envoyée (ex. réglage SMTP ajouté bien après). */
export const NOTIFY_MAX_AGE_MS = 24 * 3_600_000;
/** Délai global d'un envoi SMTP : au-delà, échec et nouvel essai plus tard. */
export const SEND_TIMEOUT_MS = 60_000;
/** Réservation sans envoi abouti au-delà de ce délai : reprise (worker arrêté pendant l'envoi). */
export const CLAIM_STALE_MS = 5 * 60_000;
/**
 * Un envoi encore en cours au-delà de ce délai est abandonné et sa connexion
 * fermée : strictement avant la reprise (`CLAIM_STALE_MS`), pour qu'un envoi
 * abandonné ne puisse jamais aboutir après qu'un autre passage a repris l'alerte.
 */
export const SEND_HARD_LIMIT_MS = 4 * 60_000;
/**
 * Arrêt du worker : attente maximale de l'e-mail en cours avant de fermer la
 * base (au-delà, envoi abandonné ; il repartira au prochain démarrage). Plus
 * long que les délais SMTP de connexion et d'accueil (10 s), assez court pour
 * ne pas retenir un arrêt. Docker tue le processus 10 s après SIGTERM par
 * défaut, systemd 90 s : régler `stop_grace_period` (ou `docker stop -t`) /
 * `TimeoutStopSec` à au moins 30 s + la durée d'une tâche longue (README).
 */
export const SHUTDOWN_EMAIL_WAIT_MS = 20_000;
/** « Xibo injoignable » n'est envoyé que si la panne dure depuis plus que ceci. */
export const XIBO_UNREACHABLE_EMAIL_AFTER_MS = 10 * 60_000;
const BACKOFF_START_MS = 60_000;
const BACKOFF_MAX_MS = 3_600_000;

/** Notificateur inactif (envoi non réglé). */
export const disabledNotifier: AlertNotifier = { run: async () => ({ sent: 0 }) };

export function createAlertNotifier(options: {
  config: AlertEmailConfig;
  mailer: AlertMailer | null;
  /** Adresse de l'app, pour le lien vers /admin dans l'e-mail (facultatif). */
  appUrl?: string;
  /** Délai global d'un envoi (60 s par défaut). */
  sendTimeoutMs?: number;
  /** Réservation reprise par un autre passage au-delà de ce délai sans envoi (5 min par défaut). */
  claimStaleMs?: number;
  /** Envoi abandonné (connexion fermée) au-delà de ce délai (4 min par défaut, toujours < `claimStaleMs`). */
  hardLimitMs?: number;
}): AlertNotifier {
  const { config, mailer } = options;
  if (!config.enabled || !mailer) return disabledNotifier;
  const sendTimeoutMs = options.sendTimeoutMs ?? SEND_TIMEOUT_MS;
  const claimStaleMs = options.claimStaleMs ?? CLAIM_STALE_MS;
  // Limite dure toujours avant la reprise par un autre passage.
  const hardLimitMs = Math.min(options.hardLimitMs ?? SEND_HARD_LIMIT_MS, Math.max(1, claimStaleMs - 1));
  let backoffMs = 0;
  let notBefore = 0;
  /** Arrêt demandé (`drain`) : plus aucun nouvel envoi. */
  let closing = false;
  /** Envois partis et pas encore terminés (y compris au-delà du délai global). */
  const inFlight = new Set<InFlightSend>();

  return {
    async run(deps) {
      const now = deps.now();
      if (closing || now.getTime() < notBefore) return { sent: 0 };
      const { db, logger } = deps;

      let claimed: { id: string; type: string; message: string; level: string; createdAt: Date; clientName: string | null }[];
      try {
        // Réservation en deux temps dans une transaction (lecture verrouillée
        // puis écriture des identifiants lus) : une sous-requête avec LIMIT dans
        // l'UPDATE peut être réévaluée par PostgreSQL et dépasser la limite.
        // La réservation (`notify_claimed_at`) n'est PAS l'envoi : `notified_at`
        // n'est écrit qu'après le succès du SMTP. Une réservation plus vieille
        // que `claimStaleMs` sans envoi (worker arrêté en route) est reprise.
        const rows = await db.transaction(async (tx) => {
          const ids = (
            await tx
              .select({ id: alerts.id })
              .from(alerts)
              .where(
                and(
                  isNull(alerts.notifiedAt),
                  or(isNull(alerts.notifyClaimedAt), lt(alerts.notifyClaimedAt, new Date(now.getTime() - claimStaleMs))),
                  eq(alerts.resolved, false),
                  gte(alerts.createdAt, new Date(now.getTime() - NOTIFY_MAX_AGE_MS)),
                  or(
                    inArray(alerts.type, [...EMAILED_ALERT_TYPES]),
                    // « Xibo injoignable » : seulement si la panne dure depuis plus de 10 min.
                    and(
                      eq(alerts.type, XIBO_UNREACHABLE_ALERT),
                      lte(alerts.createdAt, new Date(now.getTime() - XIBO_UNREACHABLE_EMAIL_AFTER_MS)),
                    ),
                  ),
                ),
              )
              .orderBy(asc(alerts.createdAt), asc(alerts.id))
              .limit(MAX_ALERTS_PER_EMAIL)
              .for("update", { skipLocked: true })
          ).map((r) => r.id);
          if (ids.length === 0) return [];
          return tx
            .update(alerts)
            .set({ notifyClaimedAt: now })
            .where(and(inArray(alerts.id, ids), isNull(alerts.notifiedAt)))
            .returning({
              id: alerts.id,
              type: alerts.type,
              message: alerts.message,
              level: alerts.level,
              createdAt: alerts.createdAt,
              clientId: alerts.clientId,
            });
        });
        if (rows.length === 0) return { sent: 0 };
        const clientIds = [...new Set(rows.map((r) => r.clientId).filter((c): c is string => !!c))];
        const names = new Map(
          clientIds.length > 0
            ? (await db.select({ id: clients.id, name: clients.name }).from(clients).where(inArray(clients.id, clientIds))).map(
                (c) => [c.id, c.name] as const,
              )
            : [],
        );
        claimed = rows
          .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
          .map((r) => ({ ...r, clientName: r.clientId ? (names.get(r.clientId) ?? null) : null }));
      } catch (error) {
        logger.error(`E-mail d'alerte\u00a0: lecture des alertes impossible (${safeEmailError(error, config)}).`);
        return { sent: 0 };
      }
      const ids = claimed.map((a) => a.id);
      const claimedAt = now;
      if (closing) {
        // Arrêt demandé pendant la réservation : rien n'est envoyé, réservation levée.
        await releaseClaim(deps, ids, claimedAt);
        return { sent: 0 };
      }

      // L'envoi d'origine est suivi jusqu'au bout, même au-delà du délai global :
      // - abouti (même tard) : `notified_at` est écrit ;
      // - en échec (même tard) : NOTRE réservation est levée (nouvel essai) ;
      // - au-delà de la limite dure (< délai de reprise) : abandonné, la
      //   connexion SMTP est fermée, il ne peut plus aboutir après une reprise ;
      // - abandonné à l'arrêt du worker (`drain`) : plus aucune écriture.
      const abort = new AbortController();
      const hardTimer = setTimeout(() => abort.abort(), hardLimitMs);
      hardTimer.unref?.();
      let abandon!: () => void;
      const abandoned = new Promise<never>((_, reject) => {
        abandon = () => reject(new SendAbandonedError("envoi abandonné à l'arrêt du worker"));
      });
      const entry: InFlightSend = {
        state: "sending",
        done: Promise.resolve(),
        released: Promise.resolve(),
        abandon() {
          entry.state = "abandoned";
          clearTimeout(hardTimer);
          abort.abort();
          // Levée de la réservation lancée AVANT de régler l'envoi : `done` l'attend.
          entry.released = releaseClaim(deps, ids, claimedAt);
          abandon();
          return entry.released;
        },
      };
      const tracked = Promise.race([
        Promise.resolve().then(() => mailer.send(buildMail(config, claimed, options.appUrl), abort.signal)),
        abandoned,
      ]).then(
        async (result) => {
          clearTimeout(hardTimer);
          if (entry.state === "abandoned") return;
          entry.state = "writing";
          // Refus partiel : noté seulement ; renvoyer ferait des doublons chez ceux qui l'ont reçu.
          const rejected = rejectedAddresses(result);
          if (rejected) logger.warn(`E-mail d'alerte parti, sauf pour ces adresses, refusées par le serveur d'e-mail\u00a0: ${rejected}`);
          await markSent(deps, ids);
          await recordEmailSuccess(deps, deps.now());
        },
        async (error: unknown) => {
          clearTimeout(hardTimer);
          if (entry.state !== "abandoned") {
            entry.state = "writing";
            await releaseClaim(deps, ids, claimedAt);
            await recordEmailFailure(deps, deps.now(), safeEmailError(error, config));
          }
          throw error;
        },
      );
      // Terminé = envoi réglé ET écriture finie (y compris la levée faite par `abandon()`).
      entry.done = tracked
        .then(
          () => {},
          () => {},
        )
        .then(() => entry.released);
      inFlight.add(entry);
      void entry.done.then(() => inFlight.delete(entry));

      try {
        await withTimeout(tracked, sendTimeoutMs);
      } catch (error) {
        backoffMs = backoffMs === 0 ? BACKOFF_START_MS : Math.min(backoffMs * 2, BACKOFF_MAX_MS);
        notBefore = now.getTime() + backoffMs;
        if (error instanceof SendAbandonedError) {
          logger.warn(`E-mail d'alerte non envoyé\u00a0: ${error.message} (${claimed.length} alerte(s), envoi au prochain démarrage).`);
        } else if (error instanceof SendTimeoutError) {
          // Délai global dépassé : la réservation est GARDÉE (l'e-mail part peut-être
          // encore) ; l'issue de l'envoi d'origine décidera, sinon la reprise après
          // `claimStaleMs`.
          logger.error(
            `E-mail d'alerte\u00a0: ${error.message}, envoi laissé en cours (abandonné après ${Math.round(hardLimitMs / 60_000)} min)\u00a0; nouvel essai dans ${Math.round(backoffMs / 60_000)} min s'il échoue.`,
          );
          tracked.then(
            () => {
              if (entry.state !== "abandoned") logger.info(`E-mail d'alerte finalement envoyé (${claimed.length} alerte(s)).`);
            },
            (late: unknown) => logger.error(`E-mail d'alerte finalement non envoyé (${safeEmailError(late, config)}).`),
          );
        } else {
          logger.error(
            `E-mail d'alerte non envoyé (${safeEmailError(error, config)})\u00a0; nouvel essai dans ${Math.round(backoffMs / 60_000)} min.`,
          );
        }
        return { sent: 0 };
      }

      backoffMs = 0;
      notBefore = 0;
      logger.info(`E-mail d'alerte envoyé (${claimed.length} alerte(s)).`);
      return { sent: claimed.length };
    },

    async drain(deps, timeoutMs) {
      closing = true;
      if (inFlight.size === 0) return;
      deps.logger.info(
        `Arrêt\u00a0: un e-mail d'alerte est en cours d'envoi, attente de ${Math.round(timeoutMs / 1000)} s au plus avant de fermer la base…`,
      );
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finished = await Promise.race([
        Promise.all([...inFlight].map((e) => e.done)).then(() => true),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), timeoutMs);
          timer.unref?.();
        }),
      ]);
      clearTimeout(timer);
      if (finished) return;
      const pending = [...inFlight];
      // Envoi encore en cours : abandonné (connexion fermée), notre réservation levée.
      // Écriture en base déjà commencée (envoi abouti ou échoué juste avant) : on la laisse finir.
      // Course rare, acceptée : si le SMTP confirme dans le même tour que
      // l'échéance (avant que notre suite ne passe l'envoi en « écriture »),
      // l'envoi est abandonné quand même : réservation levée sans `notified_at`,
      // l'e-mail repartira une fois (doublon possible, voir docs/decisions.md).
      const toAbandon = pending.filter((e) => e.state === "sending");
      await Promise.all(toAbandon.map((e) => e.abandon()));
      await Promise.all(pending.map((e) => e.done));
      if (toAbandon.length > 0) {
        deps.logger.warn(
          `Arrêt\u00a0: l'e-mail d'alerte n'est pas parti en ${Math.round(timeoutMs / 1000)} s\u00a0: envoi abandonné, il repartira au prochain démarrage du worker.`,
        );
      }
    },
  };

  /** E-mail parti : noté envoyé (jamais écrasé). Ne lève pas d'erreur. */
  async function markSent(deps: Pick<WorkerDeps, "db" | "logger" | "now">, ids: string[]): Promise<void> {
    try {
      await deps.db
        .update(alerts)
        .set({ notifiedAt: deps.now() })
        .where(and(inArray(alerts.id, ids), isNull(alerts.notifiedAt)));
    } catch (dbError) {
      // L'e-mail est parti : au pire il repartira une fois après le délai de reprise.
      deps.logger.error(`E-mail d'alerte envoyé mais non noté en base (${safeEmailError(dbError, config)}).`);
    }
  }

  /** Envoi en échec : lève seulement NOTRE réservation (pas celle d'un autre worker qui aurait repris). */
  async function releaseClaim(deps: Pick<WorkerDeps, "db" | "logger">, ids: string[], claimedAt: Date): Promise<void> {
    try {
      await deps.db
        .update(alerts)
        .set({ notifyClaimedAt: null })
        .where(and(inArray(alerts.id, ids), eq(alerts.notifyClaimedAt, claimedAt), isNull(alerts.notifiedAt)));
    } catch (dbError) {
      deps.logger.error(`E-mail d'alerte\u00a0: remise « à envoyer » impossible (${safeEmailError(dbError, config)}).`);
    }
  }
}

class SendTimeoutError extends Error {
  override name = "SendTimeoutError";
}

class SendAbandonedError extends Error {
  override name = "SendAbandonedError";
}

/** Envoi suivi par le notificateur (pour l'arrêt du worker). */
interface InFlightSend {
  /** `sending` : SMTP en cours ; `writing` : issue connue, écriture en base en cours ; `abandoned` : abandonné à l'arrêt. */
  state: "sending" | "writing" | "abandoned";
  /** Résolue quand l'envoi et son écriture en base (levée par `abandon()` comprise) sont terminés (jamais rejetée). */
  done: Promise<void>;
  /** Levée de la réservation lancée par `abandon()` (résolue sinon). */
  released: Promise<void>;
  /** Abandonne l'envoi (signal + fermeture SMTP) et lève notre réservation. */
  abandon(): Promise<void>;
}

/** Rejette si `promise` n'a pas abouti dans le délai (un SMTP très lent ne retient rien). */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new SendTimeoutError(`délai d'envoi dépassé (${Math.round(ms / 1000)} s)`)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/**
 * Objet et corps de l'e-mail d'alerte : une suite d'espaces devient une seule
 * espace (T102c1, même règle que les noms de fichiers) : elle reste insécable
 * (la première de la suite) si la suite n'est faite que d'espaces insécables
 * (U+00A0) ou fines insécables (U+202F) — l'e-mail montre « ; : ? ! » comme la
 * page des alertes ; toute autre suite (retour à la ligne, tabulation, suite
 * mélangée…) devient une espace ordinaire, comme avant. Pas pour le détail
 * d'erreur SMTP (`safeEmailError`), qui ramène toute espace à une espace
 * ordinaire (masquage des secrets, T102c1 tour 2).
 */
function collapseSpaces(text: string): string {
  return text.replace(/\s+/g, (run) => (/^[\u00a0\u202f]+$/.test(run) ? run[0]! : " "));
}

/**
 * Une seule ligne, sans caractère de contrôle (rien d'injectable dans le sujet
 * ni le corps) : C0, DEL et, depuis T144, C1 (U+0080 à U+009F, dont NEL U+0085
 * et U+009B) deviennent une espace.
 */
function oneLine(text: string): string {
  return collapseSpaces(text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ")).trim();
}

/**
 * Séquences lues de gauche à droite : `\\` (barre oblique échappée, gardée),
 * paire `\ud83d\ude00` (emoji complet écrit en JSON, gardée), moitié isolée
 * `\ud800` ou `\udc00` (retirée). Lire les `\\` d'abord garde la parité : le
 * texte `\\ud800` (barre oblique puis « ud800 ») n'est pas une moitié.
 */
const SURROGATE_ESCAPES =
  /\\\\|\\u[dD][89abAB][0-9a-fA-F]{2}\\u[dD][c-fC-F][0-9a-fA-F]{2}|\\u[dD][89abAB][0-9a-fA-F]{2}|\\u[dD][c-fC-F][0-9a-fA-F]{2}/g;

/**
 * Retire les moitiés d'emoji isolées déjà écrites sous forme d'échappement
 * (`\ud800`, 6 caractères), comme `JSON.stringify` les écrit pour une valeur
 * levée qui n'est pas une `Error` (T14zc). Seulement pour le masquage de
 * `safeEmailError` : le texte n'est gardé sans elles que si cela fait apparaître
 * un identifiant à masquer (même règle que les vraies moitiés, T14zb).
 */
function removeLoneSurrogateEscapes(text: string): string {
  return text.replace(SURROGATE_ESCAPES, (match) => (match === "\\\\" || match.length === 12 ? match : ""));
}

/** Longueur maximale d'un détail d'erreur dans les journaux de l'e-mail, en unités UTF-16. */
const SAFE_MESSAGE_MAX_LENGTH = 500;

/**
 * Message d'erreur sans pile ni identifiants SMTP, sur une seule ligne, coupé
 * sans casser un emoji ni une séquence d'échappement (T14n, T14zb). Dans
 * l'ordre :
 * 1. identifiants masqués, espaces resserrées (une suite d'insécables seules
 *    devient une insécable), identifiants masqués, puis toute suite d'espaces,
 *    insécables comprises, devient une espace ordinaire (T102c1 tour 2) et les
 *    identifiants sont masqués une dernière fois
 *    (un identifiant coupé par un retour à la ligne dans le texte d'origine ;
 *    le premier masquage couvre ceux qui contiennent plusieurs espaces de
 *    suite) ; ce masquage est fait AVANT tout échappement ;
 * 2. moitiés d'emoji isolées : gardées (puis échappées) si elles ne cachent
 *    aucun identifiant ; si les retirer fait apparaître un identifiant au
 *    masquage (moitié glissée au milieu), elles sont toutes retirées, comme en
 *    T14n, et l'identifiant est masqué ;
 * 3. échappement visible comme le reste du journal (`logRedactedText` : ESC
 *    et autres caractères de contrôle, caractères bidirectionnels, moitiés
 *    d'emoji isolées, barre oblique doublée), masquage du texte échappé, puis
 *    coupe à 500 unités sans « … ».
 * Texte de l'erreur lu par `namedErrorText` (T14za) : ne lève jamais, erreur
 * d'un autre contexte JavaScript comprise (« TypeError: … »).
 * `extraSecrets` (T107a : lien et jeton d'invitation…) : remplacés par « … »
 * à chaque masquage, donc AVANT la coupe (un secret coupé en deux par la
 * limite n'est jamais enregistré en partie) ; vide par défaut (alertes).
 */
export function safeEmailError(error: unknown, config: AlertEmailConfig, extraSecrets: readonly string[] = []): string {
  // Plus longs d'abord : le lien complet est masqué d'un seul tenant, avant le jeton qu'il contient.
  const extras = extraSecrets.filter((s) => s.length > 0).sort((a, b) => b.length - a.length);
  const maskExtras = (text: string) => extras.reduce((t, s) => t.split(s).join("…"), text);
  // Formes du secret SMTP calculées une seule fois pour tout l'appel (T191),
  // pas à chaque masquage : même résultat que `redactSmtpSecrets`.
  const redactSmtp = config.enabled ? prepareSmtpRedaction(config.smtpUrl) : undefined;
  const mask = (text: string) => {
    const masked = maskExtras(text);
    return redactSmtp ? redactSmtp(masked) : masked;
  };
  // Toute suite d'espaces (insécables comprises) → une espace ordinaire (T102c1
  // tour 2) : un secret renvoyé avec une autre sorte d'espace est retrouvé au
  // dernier masquage. Avant, un masquage après le resserrage qui garde une
  // insécable seule (`collapseSpaces`) : un secret qui contient lui-même une
  // insécable, renvoyé avec plusieurs, est retrouvé lui aussi.
  const collapseAllSpaces = (text: string) => text.replace(/\s+/g, " ");
  const clean = (text: string) => mask(collapseAllSpaces(mask(collapseSpaces(mask(text)))));
  // Moitiés d'emoji isolées, vraies ou déjà écrites `\ud800` par `JSON.stringify` (T14zc).
  const removeHalves = (text: string) => removeLoneSurrogateEscapes(removeLoneSurrogates(text));
  const raw = namedErrorText(error);
  const kept = clean(raw);
  const withoutHalves = clean(removeHalves(raw));
  // Même texte une fois les moitiés retirées : elles ne cachaient aucun identifiant.
  const harmless = collapseAllSpaces(removeHalves(kept)) === withoutHalves;
  return logRedactedText(harmless ? kept : withoutHalves, SAFE_MESSAGE_MAX_LENGTH, mask);
}

function buildMail(
  config: Extract<AlertEmailConfig, { enabled: true }>,
  list: { type: string; message: string; level: string; createdAt: Date; clientName: string | null }[],
  appUrl: string | undefined,
): AlertMail {
  const first = list[0]!;
  const subject =
    list.length === 1
      ? `[Tevee Screens] ${alertTypeLabel(first.type)}${first.clientName ? ` — ${oneLine(first.clientName)}` : ""}`
      : `[Tevee Screens] ${list.length} nouvelles alertes`;
  // Nom du client, nom de l'écran (dans le détail) et détail technique : aplatis sur une ligne.
  const lines = list.map((a) =>
    [
      `• ${alertTypeLabel(a.type)}${a.level === "critical" ? " (critique)" : ""} — ${a.clientName ? oneLine(a.clientName) : "Équipe Tevee"}`,
      `  ${alertOpenedAtText(a.createdAt)}`,
      `  ${oneLine(teamAlertMessage(a.message))}`,
    ].join("\n"),
  );
  const link = appUrl ? `\n\nVoir les alertes\u00a0: ${appUrl.replace(/\/+$/, "")}/admin` : "";
  return {
    from: config.from,
    to: config.to,
    // Nom du client coupé entre deux graphèmes : jamais un emoji cassé dans le sujet (T14m).
    subject: truncateGraphemes(oneLine(subject), 200),
    text: `${list.length === 1 ? "Une nouvelle alerte" : `${list.length} nouvelles alertes`} sur Tevee Screens\u00a0:\n\n${lines.join("\n\n")}${link}\n`,
  };
}
