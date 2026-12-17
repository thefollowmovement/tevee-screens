// Place libre sur le disque des fichiers (T66) : mesurée au premier tour de la
// boucle puis toutes les 5 min, notée en base pour /admin. Sous le seuil : une
// alerte réservée à l'équipe Tevee, envoyée par e-mail comme les autres ; elle
// se ferme seule quand la place revient nettement.
// Une seule alerte par période « place faible » (`disk_low_since`), même après
// « Marquer comme traitée », un redémarrage, ou avec deux workers.
import { and, eq, isNotNull, sql } from "drizzle-orm";
import { STORAGE_LOW_ALERT } from "@/server/alerts/types";
import { alerts, serviceState } from "@/server/db/schema";
import { measureFreeSpace, type MeasureFreeSpace } from "@/server/storage/free-space";
import { formatDiskSize, storageAlertThreshold, storageRecoveredAbove, type StorageLimits } from "@/server/storage/limits";
import type { WorkerDeps } from "./deps";
import { logNamedError } from "./log-text";

export const STORAGE_CHECK_INTERVAL_MS = 5 * 60_000;

type Deps = Pick<WorkerDeps, "db" | "logger" | "now" | "config">;

/** Workers (objet `deps` de leur boucle) dont la dernière mesure a échoué : noté au journal une seule fois. */
const measureFailed = new WeakSet<object>();

export async function checkStorageSpace(deps: Deps, measure: MeasureFreeSpace = measureFreeSpace): Promise<void> {
  const { db, logger, config } = deps;
  let free: number;
  try {
    free = await measure(config.storageDir);
    if (!Number.isFinite(free) || free < 0) throw new Error("valeur inattendue");
  } catch (error) {
    // Pas de mesure : ni alerte ouverte, ni alerte fermée ; /admin dira « inconnue ».
    if (!measureFailed.has(deps)) logger.warn(`Place libre sur le disque impossible à mesurer : ${logNamedError(error)}`);
    measureFailed.add(deps);
    return;
  }
  if (measureFailed.delete(deps)) logger.info("Place libre sur le disque de nouveau mesurée.");

  const now = deps.now();
  const measured = { diskFreeBytes: Math.floor(free), diskCheckedAt: now };
  await db
    .insert(serviceState)
    .values({ id: 1, ...measured })
    .onConflictDoUpdate({ target: serviceState.id, set: measured });

  const threshold = storageAlertThreshold(config.storageLimits);
  if (threshold === 0 || free >= storageRecoveredAbove(threshold)) await closeAlert(deps, now);
  else if (free < threshold) await openAlert(deps, now, free, threshold);
  // Entre les deux : rien ne change, l'alerte ne clignote pas.
}

async function openAlert(deps: Deps, now: Date, free: number, threshold: number): Promise<void> {
  const limits = deps.config.storageLimits;
  const opened = await deps.db.transaction(async (tx) => {
    const [row] = await tx
      .update(serviceState)
      .set({ diskLowSince: sql`coalesce(${serviceState.diskLowSince}, ${now.toISOString()}::timestamptz)` })
      .returning({ since: serviceState.diskLowSince });
    return tx
      .insert(alerts)
      .values({
        clientId: null,
        type: STORAGE_LOW_ALERT,
        level: free < limits.reserveBytes ? "critical" : "warning",
        adminOnly: true,
        targetType: "storage",
        targetId: "storage",
        episode: row!.since!.toISOString(),
        details: { freeBytes: Math.floor(free), thresholdBytes: threshold },
        message: alertMessage(free, threshold, limits),
      })
      .onConflictDoNothing()
      .returning({ id: alerts.id });
  });
  if (opened.length > 0) deps.logger.warn(`Place faible sur le disque : ${formatDiskSize("fr", free)} libres, alerte ouverte.`);
}

function alertMessage(free: number, threshold: number, { reserveBytes }: StorageLimits): string {
  const refusal =
    reserveBytes > 0
      ? `Sous ${formatDiskSize("fr", reserveBytes)}, les envois de fichiers des commerçants sont refusés. `
      : "";
  return (
    `Il restait ${formatDiskSize("fr", free)} de libre sur le disque du serveur (STORAGE_DIR) à l'ouverture de cette alerte, sous le seuil de ${formatDiskSize("fr", threshold)}. ` +
    refusal +
    "Si le disque se remplit, la base de données peut aussi s'arrêter. À faire : supprimer les plus anciennes sauvegardes ou d'autres fichiers inutiles sur le serveur, ou agrandir le disque (docs/installation.md, « Pannes courantes »). L'alerte se ferme seule quand la place revient."
  );
}

async function closeAlert(deps: Deps, now: Date): Promise<void> {
  const closed = await deps.db.transaction(async (tx) => {
    await tx.update(serviceState).set({ diskLowSince: null }).where(isNotNull(serviceState.diskLowSince));
    return tx
      .update(alerts)
      .set({ resolved: true, resolvedAt: now })
      .where(and(eq(alerts.type, STORAGE_LOW_ALERT), eq(alerts.resolved, false)))
      .returning({ id: alerts.id });
  });
  if (closed.length > 0) deps.logger.info("La place est revenue sur le disque : alerte fermée.");
}
