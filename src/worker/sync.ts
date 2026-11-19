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
//   (« nouvel écran détecté », attribué plus tard par l'admin, T06).
import { and, eq, isNull } from "drizzle-orm";
import { alerts, screens } from "@/server/db/schema";
import { isScreenOnline, mediaStatusFromXibo, parseXiboLastAccessed } from "@/server/screens/status";
import type { XiboDisplay } from "@/server/xibo";
import { errorMessage, type WorkerDeps } from "./deps";

export const MISSING_READS_THRESHOLD = 3;
export const XIBO_UNREACHABLE_ALERT = "xibo_unreachable";

export type SyncResult =
  | { ok: true; updated: number; created: number; newlyMissing: number }
  | { ok: false; error: string };

type SyncDeps = Pick<WorkerDeps, "db" | "xibo" | "config" | "logger" | "now">;

/** Écran Xibo exploitable (identifiant entier positif) ; les autres sont ignorés. */
function validDisplay(d: unknown): d is XiboDisplay {
  if (!d || typeof d !== "object") return false;
  const id = (d as { displayId?: unknown }).displayId;
  return typeof id === "number" && Number.isInteger(id) && id > 0;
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

  const result = await db.transaction(async (tx) => {
    const known = await tx
      .select({
        id: screens.id,
        xiboDisplayId: screens.xiboDisplayId,
        xiboMissingReads: screens.xiboMissingReads,
        xiboMissingAt: screens.xiboMissingAt,
      })
      .from(screens);
    let updated = 0;
    let newlyMissing = 0;
    const knownIds = new Set<number>();

    for (const screen of known) {
      knownIds.add(screen.xiboDisplayId);
      const display = seen.get(screen.xiboDisplayId);
      if (display) {
        const lastSeenAt = parseXiboLastAccessed(display.lastAccessed);
        await tx
          .update(screens)
          .set({
            online: isScreenOnline(
              { loggedIn: Number(display.loggedIn) === 1, lastSeenAt },
              now,
              config.offlineAfterMinutes,
            ),
            mediaStatus: mediaStatusFromXibo(display.mediaInventoryStatus),
            lastSeenAt,
            xiboMissingReads: 0,
            xiboMissingAt: null,
          })
          .where(eq(screens.id, screen.id));
        updated++;
        continue;
      }
      // Absent de cette lecture : on compte, on ne conclut qu'au 3e tour.
      const reads = screen.xiboMissingReads + 1;
      const nowMissing = reads >= MISSING_READS_THRESHOLD;
      if (nowMissing && !screen.xiboMissingAt) newlyMissing++;
      await tx
        .update(screens)
        .set(
          nowMissing
            ? { xiboMissingReads: reads, xiboMissingAt: screen.xiboMissingAt ?? now, online: false }
            : { xiboMissingReads: reads },
        )
        .where(eq(screens.id, screen.id));
    }

    let created = 0;
    for (const display of seen.values()) {
      if (knownIds.has(display.displayId)) continue;
      // Champ `licensed` dans la réponse (le filtre s'appelle `authorised`).
      const authorised = Number(display.licensed ?? (display as { authorised?: unknown }).authorised) === 1;
      if (!authorised) continue;
      const lastSeenAt = parseXiboLastAccessed(display.lastAccessed);
      const name =
        typeof display.display === "string" && display.display.trim()
          ? display.display.trim().slice(0, 200)
          : `Écran Xibo ${display.displayId}`;
      const inserted = await tx
        .insert(screens)
        .values({
          clientId: null,
          name,
          xiboDisplayId: display.displayId,
          online: isScreenOnline(
            { loggedIn: Number(display.loggedIn) === 1, lastSeenAt },
            now,
            config.offlineAfterMinutes,
          ),
          mediaStatus: mediaStatusFromXibo(display.mediaInventoryStatus),
          lastSeenAt,
        })
        .onConflictDoNothing({ target: screens.xiboDisplayId })
        .returning({ id: screens.id });
      created += inserted.length;
    }
    return { updated, created, newlyMissing };
  });

  await resolveXiboUnreachable(deps);
  if (result.created > 0) logger.info(`${result.created} nouvel(aux) écran(s) détecté(s) dans Xibo, à attribuer.`);
  if (result.newlyMissing > 0) {
    logger.warn(`${result.newlyMissing} écran(s) introuvable(s) dans Xibo depuis ${MISSING_READS_THRESHOLD} lectures.`);
  }
  return { ok: true, ...result };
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
