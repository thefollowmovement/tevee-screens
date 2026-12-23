// Place libre sur le disque des fichiers (T66) : mesurée au premier tour de la
// boucle puis toutes les 5 min, notée en base pour /admin. Sous le seuil : une
// alerte réservée à l'équipe Tevee, envoyée par e-mail comme les autres ; elle
// se ferme seule quand la place revient nettement.
// Une seule alerte par période « place faible » (`disk_low_since`), même après
// « Marquer comme traitée », un redémarrage, ou avec deux workers. Elle
// s'aggrave au plus une fois par période (T73) : sous la réserve, une alerte
// critique la remplace, donc un e-mail de plus.
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { STORAGE_LOW_ALERT } from "@/server/alerts/types";
import { alerts, serviceState } from "@/server/db/schema";
import { measureFreeSpace, type MeasureFreeSpace } from "@/server/storage/free-space";
import { formatDiskSize, storageAlertThreshold, storageRecoveredAbove, type StorageLimits } from "@/server/storage/limits";
import type { WorkerDeps } from "./deps";
import { scheduleThumbnailRetries } from "./jobs/media";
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
    if (!measureFailed.has(deps)) logger.warn(`Place libre sur le disque impossible à mesurer\u00a0: ${logNamedError(error)}`);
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

  // Place revenue, même alerte éteinte : vignettes ratées faute de place (T73).
  if (free >= storageRecoveredAbove(Math.max(threshold, config.storageLimits.reserveBytes))) {
    await scheduleThumbnailRetries(deps);
  }
}

/**
 * Ouvre l'alerte de la période, ou l'aggrave. Aggraver = fermer l'alerte
 * « attention » et en ouvrir une critique (autre épisode) : elle part par
 * e-mail comme toute nouvelle alerte, même si la première est ancienne, a déjà
 * été envoyée ou a été marquée comme traitée. Elle reste critique jusqu'à la
 * fin de la période : remonter un peu puis redescendre n'envoie rien de plus.
 */
async function openAlert(deps: Deps, now: Date, free: number, threshold: number): Promise<void> {
  const limits = deps.config.storageLimits;
  const critical = free < limits.reserveBytes;
  const opened = await deps.db.transaction(async (tx) => {
    // Ligne unique verrouillée jusqu'à la fin : deux workers passent l'un après l'autre.
    const [row] = await tx
      .update(serviceState)
      .set({ diskLowSince: sql`coalesce(${serviceState.diskLowSince}, ${now.toISOString()}::timestamptz)` })
      .returning({ since: serviceState.diskLowSince });
    const since = row!.since!.toISOString();
    const worse = `${since} critical`;
    const ofPeriod = and(eq(alerts.type, STORAGE_LOW_ALERT), inArray(alerts.episode, [since, worse]));
    const known = await tx.select({ level: alerts.level }).from(alerts).where(ofPeriod);
    if (known.some((a) => a.level === "critical") || (known.length > 0 && !critical)) return [];
    if (known.length > 0) {
      await tx.update(alerts).set({ resolved: true, resolvedAt: now }).where(and(ofPeriod, eq(alerts.resolved, false)));
    }
    return tx
      .insert(alerts)
      .values({
        clientId: null,
        type: STORAGE_LOW_ALERT,
        level: critical ? "critical" : "warning",
        adminOnly: true,
        targetType: "storage",
        targetId: "storage",
        episode: known.length > 0 ? worse : since,
        details: { freeBytes: Math.floor(free), thresholdBytes: threshold },
        message: alertMessage(free, threshold, limits),
      })
      .onConflictDoNothing()
      .returning({ id: alerts.id });
  });
  if (opened.length > 0) {
    deps.logger.warn(
      `Place faible sur le disque\u00a0: ${formatDiskSize("fr", free)} libres, alerte ${critical ? "critique " : ""}ouverte.`,
    );
  }
}

function alertMessage(free: number, threshold: number, { reserveBytes }: StorageLimits): string {
  const reserve = formatDiskSize("fr", reserveBytes);
  let refusal = "";
  if (free < reserveBytes) {
    refusal = `C'est aussi moins que la réserve de ${reserve}\u00a0: les envois de fichiers des commerçants sont refusés. `;
  } else if (reserveBytes > 0) {
    refusal = `Sous ${reserve}, les envois de fichiers des commerçants sont refusés. `;
  }
  return (
    `Il restait ${formatDiskSize("fr", free)} de libre sur le disque du serveur (STORAGE_DIR) à l'ouverture de cette alerte, sous le seuil de ${formatDiskSize("fr", threshold)}. ` +
    refusal +
    "Si le disque se remplit, la base de données peut aussi s'arrêter. À faire\u00a0: agrandir le disque, ou supprimer d'autres gros fichiers inutiles sur le serveur (docs/installation.md, « Pannes courantes »). Supprimer d'anciennes sauvegardes libère peu de place\u00a0: elles partagent leurs fichiers. L'alerte se ferme seule quand la place revient."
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
  if (closed.length > 0) deps.logger.info("La place est revenue sur le disque\u00a0: alerte fermée.");
}
