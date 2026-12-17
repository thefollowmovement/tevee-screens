// Sauvegardes de nuit (T71) : le worker regarde dans BACKUP_DIR au premier tour
// puis toutes les 15 min, et note en base la dernière sauvegarde complète, pour
// /admin. Plus de 26 h sans sauvegarde : une alerte réservée à l'équipe Tevee,
// envoyée par e-mail ; elle se ferme seule dès qu'une sauvegarde récente existe.
// Une seule alerte par période (`backup_late_since`), même après « Marquer comme
// traitée », un redémarrage, ou avec deux workers.
import { and, eq } from "drizzle-orm";
import { BACKUP_LATE_ALERT } from "@/server/alerts/types";
import { BackupError } from "@/server/db/backup/common";
import { readBackups, type BackupsSeen } from "@/server/db/backup/latest";
import { alerts, serviceState } from "@/server/db/schema";
import { isBackupLate } from "@/server/health/backup-state";
import { isFresh } from "@/server/health/rules";
import { formatPeriodDate } from "@/server/publish/period";
import type { WorkerDeps } from "./deps";

export const BACKUP_CHECK_INTERVAL_MS = 15 * 60_000;
/** Un disque réseau figé ne répond jamais : la boucle n'attend pas plus longtemps. */
const READ_TIMEOUT_MS = 10_000;

type Deps = Pick<WorkerDeps, "db" | "logger" | "now" | "config">;
type ReadBackups = typeof readBackups;

/** Lecture qui n'a pas encore répondu, par worker : jamais deux à la fois. */
const pending = new WeakMap<object, Promise<BackupsSeen>>();
/** Dernière erreur de lecture notée au journal, par worker : une seule ligne tant qu'elle ne change pas. */
const loggedError = new WeakMap<object, string>();

async function read(deps: Deps, folder: string, now: Date, readFolder: ReadBackups, timeoutMs: number): Promise<BackupsSeen> {
  let reading = pending.get(deps);
  if (!reading) {
    reading = readFolder(folder, now).finally(() => pending.delete(deps));
    pending.set(deps, reading);
  }
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new BackupError(`ce dossier ne répond pas : ${folder}`)), timeoutMs);
  });
  return Promise.race([reading, timeout]).finally(() => clearTimeout(timer));
}

/** Cause lisible, montrée à l'équipe Tevee seulement. */
function readError(error: unknown, folder: string): string {
  if (error instanceof BackupError) return error.message;
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "EACCES" || code === "EPERM") return `droits insuffisants pour lire ${folder}`;
  return `lecture impossible de ${folder}${typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code) ? ` (code ${code})` : ""}`;
}

export async function checkBackups(deps: Deps, readFolder: ReadBackups = readBackups, timeoutMs = READ_TIMEOUT_MS): Promise<void> {
  const { config, logger } = deps;
  const folder = config.backupDir;
  const now = deps.now();
  if (!folder) {
    loggedError.delete(deps);
    return record(deps, now, { status: "off" });
  }
  let seen: BackupsSeen;
  try {
    seen = await read(deps, folder, now, readFolder, timeoutMs);
  } catch (error) {
    const cause = readError(error, folder);
    if (loggedError.get(deps) !== cause) logger.warn(`Dossier des sauvegardes illisible : ${cause}.`);
    loggedError.set(deps, cause);
    return record(deps, now, { status: "unreadable", cause });
  }
  if (loggedError.delete(deps)) logger.info("Dossier des sauvegardes de nouveau lisible.");
  return record(deps, now, { status: "seen", seen, folder });
}

type Result = { status: "off" } | { status: "unreadable"; cause: string } | { status: "seen"; seen: BackupsSeen; folder: string };

/** Note le constat, puis ouvre ou ferme l'alerte, dans la même transaction (ligne verrouillée). */
async function record(deps: Deps, now: Date, result: Result): Promise<void> {
  const { db, logger } = deps;
  // Écrite quand l'horloge était en avance : une date dans le futur ne compte pas.
  const valid = (date: Date | null) => (date && isFresh(date, now, Number.POSITIVE_INFINITY) ? date : null);
  const change = await db.transaction(async (tx) => {
    await tx.insert(serviceState).values({ id: 1 }).onConflictDoNothing();
    const [row] = await tx.select().from(serviceState).for("update");
    const on = result.status !== "off";
    const seen = result.status === "seen" ? result.seen : null;
    // Dossier illisible : la dernière sauvegarde connue reste la référence.
    const lastAt = seen ? seen.lastAt : on ? valid(row!.backupLastAt) : null;
    const missingSince = on && !lastAt ? (valid(row!.backupMissingSince) ?? now) : null;
    const late = on && isBackupLate(lastAt ?? missingSince!, now);
    const closed = !on || (seen !== null && lastAt !== null && !late);
    // Sauvegarde peut-être en cours (longue, ou rattrapée au démarrage) : on attend avant d'alerter.
    const lateSince = closed ? null : (row!.backupLateSince ?? (late && !seen?.running ? now : null));
    await tx.update(serviceState).set({
      backupStatus: seen ? (lastAt ? "found" : "none") : on ? "unreadable" : "off",
      backupCheckedAt: now,
      backupLastAt: lastAt,
      backupMissingSince: missingSince,
      backupError: result.status === "unreadable" ? result.cause : null,
      backupLateSince: lateSince,
    });
    if (closed) {
      const rows = await tx
        .update(alerts)
        .set({ resolved: true, resolvedAt: now })
        .where(and(eq(alerts.type, BACKUP_LATE_ALERT), eq(alerts.resolved, false)))
        .returning({ id: alerts.id });
      return rows.length > 0 ? "closed" : null;
    }
    if (!lateSince) return null;
    const rows = await tx
      .insert(alerts)
      .values({
        clientId: null,
        type: BACKUP_LATE_ALERT,
        level: "warning",
        adminOnly: true,
        targetType: "backup",
        targetId: "backup",
        episode: lateSince.toISOString(),
        details: { lastBackupAt: lastAt?.toISOString() ?? null, ...(seen && { future: seen.future, unreadable: seen.unreadable }) },
        message: alertMessage(result, lastAt),
      })
      .onConflictDoNothing()
      .returning({ id: alerts.id });
    return rows.length > 0 ? "opened" : null;
  });
  if (change === "opened") logger.warn("Pas de sauvegarde complète depuis plus de 26 h : alerte ouverte.");
  if (change === "closed") logger.info(result.status === "off" ? "Sauvegarde automatique non réglée : alerte fermée." : "Sauvegarde récente trouvée : alerte fermée.");
}

function alertMessage(result: Result, lastAt: Date | null): string {
  const parts = ["Pas de sauvegarde complète depuis plus de 26 heures."];
  if (result.status === "unreadable") parts.push(`Le dossier des sauvegardes (BACKUP_DIR) ne peut pas être lu : ${result.cause}.`);
  parts.push(lastAt ? `Dernière sauvegarde connue : ${formatPeriodDate(lastAt)}, heure de Paris.` : "Aucune sauvegarde connue.");
  if (result.status === "seen") {
    const { future, unreadable } = result.seen;
    if (unreadable > 0) parts.push(`Sauvegardes au fichier de contrôle absent ou illisible, ignorées : ${unreadable}.`);
    if (future > 0) parts.push(`Sauvegardes datées dans le futur, ignorées : ${future}. Vérifiez l'heure du serveur (« timedatectl »).`);
  }
  parts.push(
    "À faire sur le serveur : lire le journal (« sudo journalctl -u tevee-sauvegarde -n 50 --no-pager ») et vérifier l'horaire (« systemctl list-timers tevee-sauvegarde.timer »), " +
      "corriger, puis lancer une sauvegarde (« sudo systemctl start tevee-sauvegarde.service »). Guide : docs/installation.md, « Sauvegarde automatique ». " +
      "L'alerte se ferme seule en 15 minutes environ après une sauvegarde réussie.",
  );
  return parts.join(" ");
}
