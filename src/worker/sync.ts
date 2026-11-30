// Synchro des états des écrans : lit tous les écrans Xibo (GET /display,
// toutes les pages) et met à jour notre base.
//
// Règles :
// - Xibo injoignable ou réponse illisible : on ne modifie AUCUN écran, on
//   journalise et on garde au plus une alerte « Xibo injoignable » active,
//   résolue automatiquement quand Xibo répond de nouveau ;
// - un écran absent de la liste n'est déclaré « introuvable dans Xibo »
//   qu'après MISSING_READS_THRESHOLD lectures consécutives sans lui ;
// - un écran Xibo autorisé inconnu de notre base y est ajouté sans client
//   (« nouvel écran détecté », attribué plus tard par l'admin, T06) ;
// - un écran dont l'écriture en base échoue WRITE_FAILURES_ALERT_THRESHOLD
//   tours de suite ouvre une alerte réservée à l'équipe Tevee, fermée dès que
//   son écriture réussit (T14j, compteur en mémoire du worker).
import { and, eq, inArray, isNull } from "drizzle-orm";
import { SCREEN_WRITE_FAILED_ALERT, XIBO_UNREACHABLE_ALERT } from "@/server/alerts/types";
import { alerts, screens } from "@/server/db/schema";
import {
  isLastSeenInFuture,
  isScreenOnline,
  mediaStatusFromXibo,
  parseXiboLastAccessed,
} from "@/server/screens/status";
import type { XiboDisplay } from "@/server/xibo";
import { refreshScreenAlerts } from "./alerts";
import { errorMessage, type Logger, type WorkerDeps } from "./deps";

export const MISSING_READS_THRESHOLD = 3;
/** Au 3e tour de suite où l'écriture d'un même écran échoue, l'équipe Tevee est alertée (T14j). */
export const WRITE_FAILURES_ALERT_THRESHOLD = 3;

/** Échecs d'écriture consécutifs d'un écran, et alerte déjà ouverte (ou trouvée ouverte) pour cette série. */
interface WriteFailures {
  count: number;
  alerted: boolean;
}
/**
 * Compteurs par écran, en mémoire du processus worker (un seul worker depuis
 * T14d), rangés par base : perdus au redémarrage (il faut de nouveau 3 échecs
 * pour alerter ; une alerte déjà ouverte se ferme quand même à la prochaine
 * écriture réussie de l'écran).
 */
const writeFailuresByDb = new WeakMap<object, Map<string, WriteFailures>>();

/** Avertissement « horloge du CMS déréglée » déjà journalisé (une fois, jusqu'au retour à la normale). */
const clockSkewWarned = new WeakSet<Logger>();
export { XIBO_UNREACHABLE_ALERT };

export type SyncResult =
  | { ok: true; updated: number; created: number; newlyMissing: number }
  | { ok: false; error: string };

type SyncDeps = Pick<WorkerDeps, "db" | "xibo" | "config" | "logger" | "now">;

/** Caractères de contrôle C0, DEL et C1 : remplacés par une espace. */
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/g;
/**
 * Retirés : marques et contrôles de direction du texte (U+061C marque de
 * lettre arabe, LRM, RLM, LRE…RLO, LRI…PDI) et caractères invisibles sans
 * usage dans un nom (U+200B espace sans chasse, U+2060 word joiner, U+FEFF
 * BOM). U+200C et U+200D sont gardés : ils servent aux emojis composés et à
 * certaines écritures (persan…).
 */
const INVISIBLE_CHARACTERS = /[\u061c\u200b\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g;
/**
 * Moitié d'emoji isolée (substitut UTF-16 haut ou bas sans sa paire) : retirée
 * avant le reste du nettoyage (T14l), sinon PostgreSQL l'écrit « � ». Avec le
 * drapeau `u`, une paire complète est un seul point de code et n'est pas visée.
 */
const LONE_SURROGATES = /[\ud800-\udfff]/gu;
/** Longueur maximale en unités UTF-16 (comme `String.length`). */
const MAX_SCREEN_NAME_LENGTH = 200;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * Coupe à `max` unités UTF-16 au plus, sur une frontière de graphème : jamais
 * un emoji (ni une paire de substitution) coupé en deux. Seul cas où aucun
 * graphème entier ne tient (le premier dépasse à lui seul la limite, ex. une
 * lettre suivie de centaines d'accents) : coupe sur un point de code.
 */
function truncateOnGrapheme(text: string, max: number): string {
  if (text.length <= max) return text;
  let end = 0;
  for (const { index, segment } of graphemes.segment(text)) {
    if (index + segment.length > max) break;
    end = index + segment.length;
  }
  if (end === 0) {
    end = max;
    const high = text.charCodeAt(end - 1);
    const low = text.charCodeAt(end);
    if (high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff) end -= 1;
  }
  return text.slice(0, end);
}

/**
 * Nom d'écran venu de Xibo, nettoyé avant d'être enregistré (T14f, T14k,
 * T14l) : sans moitié d'emoji isolée, sans caractère de contrôle, de
 * direction ni invisible (qui pourraient
 * retourner ou masquer le texte affiché dans l'admin), espaces resserrées,
 * 200 unités UTF-16 au plus, coupé entre deux graphèmes.
 * Chaîne vide si rien d'utilisable (l'appelant met alors un nom de repli).
 */
export function cleanXiboScreenName(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const cleaned = raw
    .replace(LONE_SURROGATES, "")
    .replace(INVISIBLE_CHARACTERS, "")
    .replace(CONTROL_CHARACTERS, " ")
    .replace(/\s+/g, " ")
    .trim();
  return truncateOnGrapheme(cleaned, MAX_SCREEN_NAME_LENGTH).trim();
}

/** Écran Xibo exploitable (identifiant entier positif, dans les limites de la colonne) ; les autres sont ignorés. */
function validDisplay(d: unknown): d is XiboDisplay {
  try {
    if (!d || typeof d !== "object") return false;
    const id = (d as { displayId?: unknown }).displayId;
    return typeof id === "number" && Number.isInteger(id) && id > 0 && id <= 2_147_483_647;
  } catch {
    return false;
  }
}

export async function syncScreens(deps: SyncDeps): Promise<SyncResult> {
  const { db, xibo, logger, config } = deps;
  let displays: XiboDisplay[];
  try {
    displays = await xibo.listDisplays();
    if (!Array.isArray(displays)) throw new Error("liste des écrans illisible");
  } catch (error) {
    const message = errorMessage(error);
    logger.error(`Synchro des écrans impossible, rien n'est modifié ; nouvel essai au prochain tour. ${message}`);
    await raiseXiboUnreachable(deps, error);
    return { ok: false, error: message };
  }

  const now = deps.now();
  const seen = new Map<number, XiboDisplay>();
  for (const d of displays) {
    if (validDisplay(d)) seen.set(d.displayId, d);
    else logger.warn("Écran ignoré : identifiant absent ou invalide dans la réponse de Xibo.");
  }

  // Valeurs calculées écran par écran : une valeur aberrante ne bloque jamais les autres.
  let inFuture = 0;
  const stateOf = (display: XiboDisplay) => {
    try {
      const lastSeenAt = parseXiboLastAccessed(display.lastAccessed);
      if (isLastSeenInFuture(lastSeenAt, now)) inFuture++;
      return {
        online: isScreenOnline({ loggedIn: Number(display.loggedIn) === 1, lastSeenAt }, now, config.offlineAfterMinutes),
        mediaStatus: mediaStatusFromXibo(display.mediaInventoryStatus),
        lastSeenAt,
      };
    } catch (error) {
      logger.warn(`Écran Xibo ${display.displayId} : valeurs illisibles (${errorMessage(error)}), état inconnu.`);
      return { online: false, mediaStatus: null, lastSeenAt: null };
    }
  };

  const result = await db.transaction(async (tx) => {
    const known = await tx
      .select({
        id: screens.id,
        clientId: screens.clientId,
        name: screens.name,
        xiboDisplayId: screens.xiboDisplayId,
        xiboMissingReads: screens.xiboMissingReads,
        xiboMissingAt: screens.xiboMissingAt,
        xiboMissingCountedAt: screens.xiboMissingCountedAt,
      })
      .from(screens);
    let updated = 0;
    let newlyMissing = 0;
    /** Écrans dont l'état vient d'être écrit d'après cette lecture : leurs alertes sont mises à jour ensuite. */
    const evaluated: string[] = [];
    const knownIds = new Set<number>(known.map((s) => s.xiboDisplayId));
    /** Écrans connus écrits avec succès / en échec à ce tour (compteur d'échecs consécutifs, T14j). */
    const written: string[] = [];
    const writeFailures: FailedWrite[] = [];

    /**
     * Écriture d'un écran isolée (point de sauvegarde) : son échec n'annule pas
     * les autres. `screen` : écran connu, dont le résultat est compté.
     */
    const isolated = async (
      displayId: number,
      write: (sp: typeof tx) => Promise<void>,
      screen?: Omit<FailedWrite, "error">,
    ) => {
      try {
        await tx.transaction(async (sp) => write(sp as typeof tx));
        if (screen) written.push(screen.id);
        return true;
      } catch (error) {
        const message = errorMessage(error);
        logger.warn(`Écran Xibo ${displayId} : mise à jour impossible (${message}), les autres continuent.`);
        if (screen) writeFailures.push({ ...screen, error: writeErrorDetail(error) });
        return false;
      }
    };

    for (const screen of known) {
      const display = seen.get(screen.xiboDisplayId);
      const counted = { id: screen.id, clientId: screen.clientId, name: screen.name, xiboDisplayId: screen.xiboDisplayId };
      if (display) {
        const ok = await isolated(
          screen.xiboDisplayId,
          async (sp) => {
            await sp
              .update(screens)
              .set({ ...stateOf(display), xiboMissingReads: 0, xiboMissingCountedAt: null, xiboMissingAt: null })
              .where(eq(screens.id, screen.id));
          },
          counted,
        );
        if (ok) {
          updated++;
          evaluated.push(screen.id);
        }
        continue;
      }
      // Absent de cette lecture : on compte (une fois par intervalle de synchro au plus :
      // une synchro manuelle n'accélère pas la conclusion), on ne conclut qu'au 3e tour.
      const last = screen.xiboMissingCountedAt?.getTime();
      if (last !== undefined && now.getTime() - last < config.syncIntervalMs / 2) continue;
      const reads = screen.xiboMissingReads + 1;
      const nowMissing = reads >= MISSING_READS_THRESHOLD;
      const ok = await isolated(
        screen.xiboDisplayId,
        async (sp) => {
          await sp
            .update(screens)
            .set(
              nowMissing
                ? { xiboMissingReads: reads, xiboMissingCountedAt: now, xiboMissingAt: screen.xiboMissingAt ?? now, online: false }
                : { xiboMissingReads: reads, xiboMissingCountedAt: now },
            )
            .where(eq(screens.id, screen.id));
        },
        counted,
      );
      if (ok && nowMissing && !screen.xiboMissingAt) newlyMissing++;
      // Seul « introuvable » (3 lectures) compte pour les alertes ; une lecture isolée sans l'écran ne change rien.
      if (ok && nowMissing) evaluated.push(screen.id);
    }

    let created = 0;
    for (const display of seen.values()) {
      if (knownIds.has(display.displayId)) continue;
      // Champ `licensed` dans la réponse (le filtre s'appelle `authorised`).
      const authorised = Number(display.licensed ?? (display as { authorised?: unknown }).authorised) === 1;
      if (!authorised) continue;
      const name = cleanXiboScreenName(display.display) || `Écran Xibo ${display.displayId}`;
      await isolated(display.displayId, async (sp) => {
        const inserted = await sp
          .insert(screens)
          .values({ clientId: null, name, xiboDisplayId: display.displayId, ...stateOf(display) })
          .onConflictDoNothing({ target: screens.xiboDisplayId })
          .returning({ id: screens.id });
        created += inserted.length;
      });
    }
    return { updated, created, newlyMissing, evaluated, written, writeFailures };
  });

  if (inFuture > 0 && !clockSkewWarned.has(logger)) {
    clockSkewWarned.add(logger);
    logger.warn(
      `Horloge du CMS Xibo déréglée : ${inFuture} écran(s) ont un dernier contact de plus de 5 min dans le futur (affichés hors ligne).`,
    );
  } else if (inFuture === 0) {
    clockSkewWarned.delete(logger);
  }

  await resolveXiboUnreachable(deps);
  await trackScreenWriteFailures(deps, result.written, result.writeFailures);
  // Alertes des écrans : jamais bloquantes pour la synchro.
  try {
    const { opened } = await refreshScreenAlerts(deps, result.evaluated);
    if (opened > 0) logger.warn(`${opened} nouvelle(s) alerte(s) d'écran ouverte(s).`);
  } catch (error) {
    logger.error(`Alertes des écrans non mises à jour : ${errorMessage(error)}`);
  }
  if (result.created > 0) logger.info(`${result.created} nouvel(aux) écran(s) détecté(s) dans Xibo, à attribuer.`);
  if (result.newlyMissing > 0) {
    logger.warn(`${result.newlyMissing} écran(s) introuvable(s) dans Xibo depuis ${MISSING_READS_THRESHOLD} lectures.`);
  }
  return { ok: true, updated: result.updated, created: result.created, newlyMissing: result.newlyMissing };
}

/** Erreur d'écriture pour l'équipe Tevee : la cause (erreur de PostgreSQL) d'abord, puis la requête. */
function writeErrorDetail(error: unknown): string {
  const cause = error instanceof Error ? error.cause : undefined;
  return cause instanceof Error ? `${errorMessage(cause)} — ${errorMessage(error)}` : errorMessage(error);
}

interface FailedWrite {
  id: string;
  clientId: string | null;
  name: string;
  xiboDisplayId: number;
  error: string;
}

/**
 * Compte les échecs d'écriture consécutifs de chaque écran (T14j) : au
 * WRITE_FAILURES_ALERT_THRESHOLD-ième, une alerte réservée à l'équipe Tevee
 * (une seule ouverte par écran : index unique partiel + ON CONFLICT DO
 * NOTHING) ; une écriture réussie remet le compteur à zéro et ferme l'alerte.
 * Ne lève jamais d'erreur.
 */
async function trackScreenWriteFailures(
  deps: Pick<SyncDeps, "db" | "logger" | "now">,
  written: readonly string[],
  failed: readonly FailedWrite[],
): Promise<void> {
  let counters = writeFailuresByDb.get(deps.db);
  if (!counters) {
    counters = new Map();
    writeFailuresByDb.set(deps.db, counters);
  }
  for (const id of written) counters.delete(id);
  if (written.length > 0) {
    try {
      // Aussi après un redémarrage du worker (compteur perdu) : l'alerte encore ouverte se ferme.
      await deps.db
        .update(alerts)
        .set({ resolved: true, resolvedAt: deps.now() })
        .where(
          and(
            eq(alerts.type, SCREEN_WRITE_FAILED_ALERT),
            eq(alerts.resolved, false),
            eq(alerts.targetType, "screen"),
            inArray(alerts.targetId, [...written]),
          ),
        );
    } catch (error) {
      deps.logger.error(`Alertes « écran non mis à jour » non fermées : ${errorMessage(error)}`);
    }
  }
  for (const f of failed) {
    const state = counters.get(f.id) ?? { count: 0, alerted: false };
    state.count++;
    counters.set(f.id, state);
    if (state.count < WRITE_FAILURES_ALERT_THRESHOLD || state.alerted) continue;
    try {
      await deps.db
        .insert(alerts)
        .values({
          clientId: f.clientId,
          type: SCREEN_WRITE_FAILED_ALERT,
          level: "warning",
          adminOnly: true,
          targetType: "screen",
          targetId: f.id,
          details: { screenId: f.id, xiboDisplayId: f.xiboDisplayId, failures: state.count },
          message: `Écran Xibo ${f.xiboDisplayId} (« ${f.name} ») : mise à jour en base impossible pendant la synchro depuis ${state.count} tours de suite, son état affiché n'est plus à jour. Dernière erreur : ${f.error}`.slice(
            0,
            1000,
          ),
        })
        .onConflictDoNothing();
      // Créée, ou déjà ouverte (worker redémarré) : pas de nouvel essai pour cette série.
      state.alerted = true;
    } catch (error) {
      deps.logger.error(`Impossible d'enregistrer l'alerte de l'écran Xibo ${f.xiboDisplayId} : ${errorMessage(error)}`);
    }
  }
}

/** Une seule alerte active (index unique partiel en base : pas de doublon, même avec deux workers). */
async function raiseXiboUnreachable(deps: Pick<SyncDeps, "db" | "logger">, error: unknown): Promise<void> {
  const detail = error instanceof Error ? error.message : "erreur inconnue";
  try {
    await deps.db
      .insert(alerts)
      .values({
        clientId: null,
        type: XIBO_UNREACHABLE_ALERT,
        level: "critical",
        adminOnly: true,
        message: `Xibo est injoignable : l'état des écrans n'est plus mis à jour. Détail : ${detail}`.slice(0, 1000),
      })
      .onConflictDoNothing();
  } catch (dbError) {
    deps.logger.error(`Impossible d'enregistrer l'alerte « Xibo injoignable » : ${errorMessage(dbError)}`);
  }
}

async function resolveXiboUnreachable(deps: Pick<SyncDeps, "db" | "logger" | "now">): Promise<void> {
  const resolved = await deps.db
    .update(alerts)
    .set({ resolved: true, resolvedAt: deps.now() })
    .where(
      and(eq(alerts.type, XIBO_UNREACHABLE_ALERT), eq(alerts.resolved, false), isNull(alerts.clientId)),
    )
    .returning({ id: alerts.id });
  if (resolved.length > 0) deps.logger.info("Xibo répond de nouveau : alerte « Xibo injoignable » résolue.");
}
