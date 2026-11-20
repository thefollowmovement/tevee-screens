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
import { and, asc, eq, gte, inArray, isNull, lt, lte, or } from "drizzle-orm";
import { alerts, clients } from "@/server/db/schema";
import { redactSmtpSecrets, type AlertEmailConfig } from "@/server/alerts/email-config";
import { alertTypeLabel, EMAILED_ALERT_TYPES, XIBO_UNREACHABLE_ALERT } from "@/server/alerts/types";
import { BUSINESS_TIME_ZONE } from "@/server/screens/format";
import type { WorkerDeps } from "./deps";

export interface AlertMail {
  from: string;
  to: string[];
  subject: string;
  text: string;
}

/** Moyen d'envoi (SMTP en production, faux transport dans les tests). */
export interface AlertMailer {
  send(mail: AlertMail): Promise<void>;
}

export interface AlertNotifier {
  /** Envoie (au plus) un e-mail regroupant les alertes importantes ouvertes et pas encore envoyées. */
  run(deps: Pick<WorkerDeps, "db" | "logger" | "now">): Promise<{ sent: number }>;
}

/** Nombre maximal d'alertes par e-mail (les suivantes partent au passage suivant). */
export const MAX_ALERTS_PER_EMAIL = 50;
/** Une alerte plus ancienne que ceci n'est plus envoyée (ex. réglage SMTP ajouté bien après). */
export const NOTIFY_MAX_AGE_MS = 24 * 3_600_000;
/** Délai global d'un envoi SMTP : au-delà, échec et nouvel essai plus tard. */
export const SEND_TIMEOUT_MS = 60_000;
/** Réservation sans envoi abouti au-delà de ce délai : reprise (worker arrêté pendant l'envoi). */
export const CLAIM_STALE_MS = 5 * 60_000;
/** « Xibo injoignable » n'est envoyé que si la panne dure depuis plus que ceci. */
export const XIBO_UNREACHABLE_EMAIL_AFTER_MS = 10 * 60_000;
const BACKOFF_START_MS = 60_000;
const BACKOFF_MAX_MS = 3_600_000;

const dateTime = new Intl.DateTimeFormat("fr-FR", {
  timeZone: BUSINESS_TIME_ZONE,
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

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
}): AlertNotifier {
  const { config, mailer } = options;
  if (!config.enabled || !mailer) return disabledNotifier;
  const sendTimeoutMs = options.sendTimeoutMs ?? SEND_TIMEOUT_MS;
  const claimStaleMs = options.claimStaleMs ?? CLAIM_STALE_MS;
  let backoffMs = 0;
  let notBefore = 0;

  return {
    async run(deps) {
      const now = deps.now();
      if (now.getTime() < notBefore) return { sent: 0 };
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
        logger.error(`E-mail d'alerte : lecture des alertes impossible (${safeMessage(error, config)}).`);
        return { sent: 0 };
      }
      const ids = claimed.map((a) => a.id);

      try {
        await withTimeout(mailer.send(buildMail(config, claimed, options.appUrl)), sendTimeoutMs);
      } catch (error) {
        backoffMs = backoffMs === 0 ? BACKOFF_START_MS : Math.min(backoffMs * 2, BACKOFF_MAX_MS);
        notBefore = now.getTime() + backoffMs;
        logger.error(
          `E-mail d'alerte non envoyé (${safeMessage(error, config)}) ; nouvel essai dans ${Math.round(backoffMs / 60_000)} min.`,
        );
        try {
          await db
            .update(alerts)
            .set({ notifyClaimedAt: null })
            .where(and(inArray(alerts.id, ids), eq(alerts.notifyClaimedAt, now), isNull(alerts.notifiedAt)));
        } catch (dbError) {
          logger.error(`E-mail d'alerte : remise « à envoyer » impossible (${safeMessage(dbError, config)}).`);
        }
        return { sent: 0 };
      }

      backoffMs = 0;
      notBefore = 0;
      try {
        await db
          .update(alerts)
          .set({ notifiedAt: deps.now() })
          .where(and(inArray(alerts.id, ids), isNull(alerts.notifiedAt)));
      } catch (dbError) {
        // L'e-mail est parti : au pire il repartira une fois après le délai de reprise.
        logger.error(`E-mail d'alerte envoyé mais non noté en base (${safeMessage(dbError, config)}).`);
      }
      logger.info(`E-mail d'alerte envoyé (${claimed.length} alerte(s)).`);
      return { sent: claimed.length };
    },
  };
}

/** Rejette si `promise` n'a pas abouti dans le délai (un SMTP très lent ne retient rien). */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`délai d'envoi dépassé (${Math.round(ms / 1000)} s)`)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Une seule ligne, sans caractère de contrôle (rien d'injectable dans le sujet ni le corps). */
function oneLine(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
}

/** Message d'erreur sans pile ni identifiants SMTP. */
function safeMessage(error: unknown, config: AlertEmailConfig): string {
  const raw = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  const cleaned = config.enabled ? redactSmtpSecrets(raw, config.smtpUrl) : raw;
  return cleaned.replace(/\s+/g, " ").slice(0, 500);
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
      `  Ouverte le ${dateTime.format(a.createdAt)} (heure de Paris)`,
      `  ${oneLine(a.message)}`,
    ].join("\n"),
  );
  const link = appUrl ? `\n\nVoir les alertes : ${appUrl.replace(/\/+$/, "")}/admin` : "";
  return {
    from: config.from,
    to: config.to,
    subject: oneLine(subject).slice(0, 200),
    text: `${list.length === 1 ? "Une nouvelle alerte" : `${list.length} nouvelles alertes`} sur Tevee Screens :\n\n${lines.join("\n\n")}${link}\n`,
  };
}
