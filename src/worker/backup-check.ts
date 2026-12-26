// Sauvegardes de nuit (T71) : le worker regarde dans BACKUP_DIR au premier tour
// puis toutes les 15 min, et note en base la dernière sauvegarde complète, pour
// /admin. Plus de 26 h sans sauvegarde : une alerte réservée à l'équipe Tevee,
// envoyée par e-mail ; elle se ferme seule dès qu'une sauvegarde récente existe.
// Une seule alerte par période (`backup_late_since`), même après « Marquer comme
// traitée », un redémarrage, ou avec deux workers.
// Dossier vide alors qu'une sauvegarde est connue (T75a, disque débranché) : la
// date connue est gardée et le délai de 26 h continue. Au premier contrôle après
// un démarrage, l'alerte attend le contrôle suivant : la sauvegarde manquée
// machine éteinte est peut-être sur le point d'être rattrapée.
import { and, eq, notInArray } from "drizzle-orm";
import { spaceSpellings } from "@/i18n/spaces";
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
    timer = setTimeout(() => reject(new BackupError(`ce dossier ne répond pas\u00a0: ${folder}`)), timeoutMs);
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

/** `afterStart` : premier contrôle depuis le démarrage du worker. */
export async function checkBackups(
  deps: Deps,
  readFolder: ReadBackups = readBackups,
  timeoutMs = READ_TIMEOUT_MS,
  afterStart = false,
): Promise<void> {
  const { config, logger } = deps;
  const folder = config.backupDir;
  const now = deps.now();
  if (!folder) {
    loggedError.delete(deps);
    return record(deps, now, afterStart, { status: "off" });
  }
  let seen: BackupsSeen;
  try {
    seen = await read(deps, folder, now, readFolder, timeoutMs);
  } catch (error) {
    const cause = readError(error, folder);
    if (loggedError.get(deps) !== cause) logger.warn(`Dossier des sauvegardes illisible\u00a0: ${cause}.`);
    loggedError.set(deps, cause);
    return record(deps, now, afterStart, { status: "unreadable", cause });
  }
  if (loggedError.delete(deps)) logger.info("Dossier des sauvegardes de nouveau lisible.");
  return record(deps, now, afterStart, { status: "seen", seen, folder });
}

type Result = { status: "off" } | { status: "unreadable"; cause: string } | { status: "seen"; seen: BackupsSeen; folder: string };

/** Note le constat, puis ouvre ou ferme l'alerte, dans la même transaction (ligne verrouillée). */
async function record(deps: Deps, now: Date, afterStart: boolean, result: Result): Promise<void> {
  const { db, logger } = deps;
  // Écrite quand l'horloge était en avance : une date dans le futur ne compte pas.
  const valid = (date: Date | null) => (date && isFresh(date, now, Number.POSITIVE_INFINITY) ? date : null);
  const change = await db.transaction(async (tx) => {
    await tx.insert(serviceState).values({ id: 1 }).onConflictDoNothing();
    const [row] = await tx.select().from(serviceState).for("update");
    const on = result.status !== "off";
    const seen = result.status === "seen" ? result.seen : null;
    // Dossier illisible ou vide : la dernière sauvegarde connue reste la référence.
    const lastAt = on ? (seen?.lastAt ?? valid(row!.backupLastAt)) : null;
    const missingSince = on && !lastAt ? (valid(row!.backupMissingSince) ?? now) : null;
    const reference = lastAt ?? missingSince;
    const late = reference !== null && isBackupLate(reference, now);
    // Seule une sauvegarde vue dans le dossier ferme l'alerte, pas une date gardée.
    const closed = !on || (!!seen?.lastAt && !late);
    // Démarrage : attendre, sauf si ce même retard a déjà été constaté il y a 15 min
    // ou plus. Un worker qui redémarre sans cesse garde la date de ce constat.
    const checkedAt = valid(row!.backupCheckedAt);
    const knownReference = row!.backupLastAt ?? row!.backupMissingSince;
    const lateSeenAt =
      checkedAt && reference && knownReference?.getTime() === reference.getTime() && isBackupLate(reference, checkedAt) ? checkedAt : null;
    const waiting =
      afterStart && late && !row!.backupLateSince && !(lateSeenAt && now.getTime() - lateSeenAt.getTime() >= BACKUP_CHECK_INTERVAL_MS);
    // Sauvegarde peut-être en cours (longue, ou rattrapée au démarrage) : on attend avant d'alerter.
    const lateSince = closed ? null : (row!.backupLateSince ?? (late && !waiting && !seen?.running ? now : null));
    await tx.update(serviceState).set({
      backupStatus: seen ? seenStatus(seen) : on ? "unreadable" : "off",
      backupCheckedAt: waiting && lateSeenAt ? lateSeenAt : now,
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
    const details = { lastBackupAt: lastAt?.toISOString() ?? null, ...(seen && { future: seen.future, unreadable: seen.unreadable }) };
    const message = alertMessage(result, lastAt);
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
        details,
        message,
      })
      .onConflictDoNothing()
      .returning({ id: alerts.id });
    if (rows.length > 0) return "opened";
    // T79a : alerte déjà ouverte pour ce retard, mais la cause a changé (disque
    // débranché, puis horloge…) : son texte est réécrit. Pas de nouvelle alerte,
    // ni de nouvel e-mail (la date d'envoi n'est pas touchée).
    const rewritten = await tx
      .update(alerts)
      .set({ message, details })
      .where(
        and(
          eq(alerts.type, BACKUP_LATE_ALERT),
          eq(alerts.resolved, false),
          eq(alerts.episode, lateSince.toISOString()),
          // T102c2 : même texte à la sorte d'espace près avant « ; : ? ! » (ancien texte
          // en base à espace ordinaire) : rien à réécrire.
          notInArray(alerts.message, [...new Set([message, ...spaceSpellings(message)])]),
        ),
      )
      .returning({ id: alerts.id });
    return rewritten.length > 0 ? "rewritten" : null;
  });
  if (change === "opened") logger.warn("Pas de sauvegarde complète depuis plus de 26 h\u00a0: alerte ouverte.");
  if (change === "rewritten") logger.info("Sauvegardes toujours en retard, cause changée\u00a0: texte de l'alerte mis à jour.");
  if (change === "closed") logger.info(result.status === "off" ? "Sauvegarde automatique non réglée\u00a0: alerte fermée." : "Sauvegarde récente trouvée\u00a0: alerte fermée.");
}

/** Ce que le dossier contient (T77a : que des sauvegardes datées dans le futur ; T79a : et aussi des illisibles). */
function seenStatus(seen: BackupsSeen): "found" | "future" | "future_unreadable" | "none" {
  if (seen.lastAt) return "found";
  if (seen.future > 0) return seen.unreadable > 0 ? "future_unreadable" : "future";
  return "none";
}

function alertMessage(result: Result, lastAt: Date | null): string {
  const parts = ["Pas de sauvegarde complète depuis plus de 26 heures."];
  if (result.status === "unreadable") parts.push(`Le dossier des sauvegardes (BACKUP_DIR) ne peut pas être lu\u00a0: ${result.cause}.`);
  parts.push(lastAt ? `Dernière sauvegarde connue\u00a0: ${formatPeriodDate(lastAt)}, heure de Paris.` : "Aucune sauvegarde connue.");
  if (result.status === "seen") {
    const { future, unreadable } = result.seen;
    // Des sauvegardes datées dans le futur : le disque est là, c'est l'horloge (T77a).
    if (lastAt && !result.seen.lastAt && future === 0) {
      parts.push("Le dossier des sauvegardes (BACKUP_DIR) ne contient plus cette sauvegarde\u00a0: vérifiez d'abord que le disque des sauvegardes est branché, ou si ce dossier a été changé.");
    }
    if (unreadable > 0) parts.push(`Sauvegardes au fichier de contrôle absent ou illisible, ignorées\u00a0: ${unreadable}.`);
    if (future > 0) parts.push(`Sauvegardes datées dans le futur, ignorées\u00a0: ${future}. Vérifiez l'heure du serveur (« timedatectl »).`);
  }
  parts.push(
    "À faire sur le serveur\u00a0: lire le journal (« sudo journalctl -u tevee-sauvegarde -n 50 --no-pager ») et vérifier l'horaire (« systemctl list-timers tevee-sauvegarde.timer »), " +
      "corriger, puis lancer une sauvegarde (« sudo systemctl start tevee-sauvegarde.service »). Guide\u00a0: docs/installation.md, « Sauvegarde automatique ». " +
      "L'alerte se ferme seule en 15 minutes environ après une sauvegarde réussie.",
  );
  return parts.join(" ");
}
