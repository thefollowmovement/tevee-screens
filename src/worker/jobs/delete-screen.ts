// Tâche « delete_screen » (T108b) : supprime un écran sans client, demandé par
// l'équipe Tevee (`screens.requestDeletion`, ligne marquée `deleting_at`).
//
// Étapes, dans cet ordre (comme les diffusions express : la mise en page
// avant la playlist qu'elle diffuse) :
//   1. mise en page plein écran de l'écran (Xibo supprime avec elle sa
//      campagne propre et l'événement « toujours ») ;
//   2. playlist dédiée `tevee-ecran-<screenId>` ;
//   3. groupe d'écrans dédié `tevee-ecran-<screenId>` (jamais le groupe propre
//      à l'appareil : `findDisplayGroup` ne renvoie que des groupes ordinaires) ;
//   4. ligne de l'écran (sa liste `screen_items` part en cascade), ligne
//      d'audit `screen.delete`, capture d'écran retirée du disque.
// L'APPAREIL (display Xibo) N'EST JAMAIS SUPPRIMÉ : s'il est encore branché,
// la synchro le recrée comme nouvel écran non attribué (voulu).
//
// Objets retrouvés comme la préparation les retrouve (identifiant enregistré,
// sinon nom stable : objet créé dont l'identifiant n'a pas pu être
// enregistré). Un objet déjà absent (404) compte comme supprimé. Chaque
// identifiant est oublié en base dès que son objet est supprimé : une reprise
// (Xibo en panne, résultat incertain) recommence sans risque. Tant que la
// tâche n'a pas fini, la ligne reste « suppression en cours » : jamais de
// faux « supprimé ».
//
// Une mise en page que l'application ne reconnaît pas et qui diffuse la
// playlist de l'écran (faite à la main dans Xibo) : rien n'est supprimé, la
// tâche échoue avec un message pour l'équipe Tevee (la supprimer dans Xibo,
// puis « Relancer la suppression »).
import { and, eq, isNotNull, isNull } from "drizzle-orm";
import { auditLog, screens, type JobStep } from "@/server/db/schema";
import { removeStoredFile } from "@/server/storage";
import { XiboNotFoundError } from "@/server/xibo";
import { findDisplayGroup, findPlaylist, isScreenLayout, screenObjectName } from "./prepare-screen";
import { JobRefusedError, type JobHandler } from "./runner";
import { assertScreenStillOwned, guardXiboWrites } from "./screen-guard";

export const DELETE_SCREEN_LABELS = {
  layout: "Mise en page plein écran supprimée",
  playlist: "Playlist dédiée supprimée",
  displayGroup: "Groupe d'écrans dédié supprimé",
  row: "Écran supprimé de l'application",
} as const;
type StepKey = keyof typeof DELETE_SCREEN_LABELS;

/** Message de la tâche quand une mise en page faite à la main diffuse encore la playlist de l'écran. */
export function foreignLayoutMessage(layoutIds: number[]): string {
  return `Une mise en page que l'application ne reconnaît pas (n° ${layoutIds.join(", ")}) diffuse encore la playlist de cet écran\u00a0: rien n'a été supprimé. Supprimez-la ou changez-la dans Xibo, puis relancez la suppression.`;
}

async function ignoreNotFound(action: () => Promise<void>): Promise<void> {
  try {
    await action();
  } catch (error) {
    if (!(error instanceof XiboNotFoundError)) throw error;
  }
}

export const deleteScreenHandler: JobHandler = {
  // Chaque étape relit Xibo et ignore un objet déjà absent : refaire est sans risque.
  verifyUncertain: async () => "retry",

  async run(run) {
    const { job, deps } = run;
    const screenId = job.payload.screenId;
    if (typeof screenId !== "string" || screenId === "" || job.clientId !== null) {
      throw new JobRefusedError("Suppression invalide\u00a0: écran non précisé.");
    }
    let steps: JobStep[] = (Object.keys(DELETE_SCREEN_LABELS) as StepKey[]).map((key) => ({
      key,
      label: DELETE_SCREEN_LABELS[key],
      status: "pending",
    }));
    const set = async (key: StepKey, status: JobStep["status"], label?: string) => {
      steps = steps.map((s) => (s.key === key ? { ...s, status, label: label ?? s.label } : s));
      await run.setSteps(steps, status === "running" ? key : null);
    };

    const [screen] = await deps.db.select().from(screens).where(eq(screens.id, screenId));
    if (!screen) {
      // Déjà supprimé (tâche reprise après la dernière étape) : rien à faire.
      await run.setSteps(steps.map((s) => ({ ...s, status: "skipped" as const })));
      return { status: "succeeded" };
    }
    if (screen.clientId !== null) throw new JobRefusedError("L'écran a été attribué entre-temps\u00a0: suppression arrêtée.");
    if (screen.deletingAt === null) throw new JobRefusedError("La suppression de cet écran n'est plus demandée\u00a0: arrêt.");

    // Avant chaque écriture dans Xibo : l'écran existe et n'a toujours pas de client.
    const xibo = guardXiboWrites(deps.xibo, () => assertScreenStillOwned(run, screen.id));
    const name = screenObjectName(screen.id);
    const forget = async (patch: Partial<typeof screens.$inferInsert>) => {
      const rows = await deps.db
        .update(screens)
        .set(patch)
        .where(and(eq(screens.id, screen.id), isNull(screens.clientId), isNotNull(screens.deletingAt)))
        .returning({ id: screens.id });
      if (rows.length === 0) throw new JobRefusedError("L'écran a changé pendant la suppression\u00a0: arrêt.");
    };

    // 1. Mise en page (enregistrée, et celles de l'écran qui diffusent sa playlist).
    await set("layout", "running");
    const playlist = await findPlaylist(xibo, screen.xiboPlaylistId, name);
    const layoutIds = new Set<number>(screen.xiboLayoutId !== null ? [screen.xiboLayoutId] : []);
    if (playlist) {
      const foreign: number[] = [];
      for (const row of await xibo.listLayoutsUsingPlaylist(playlist.playlistId)) {
        if (isScreenLayout(row, screen.xiboLayoutId, name, playlist.name)) layoutIds.add(row.layoutId);
        else foreign.push(row.layoutId);
      }
      if (foreign.length > 0) throw new JobRefusedError(foreignLayoutMessage(foreign));
    }
    for (const id of layoutIds) await ignoreNotFound(() => xibo.deleteLayout(id));
    if (screen.xiboLayoutId !== null || screen.xiboCampaignId !== null) await forget({ xiboLayoutId: null, xiboCampaignId: null });
    if (layoutIds.size > 0) await set("layout", "succeeded");
    else await set("layout", "skipped", "Mise en page plein écran\u00a0: aucune dans Xibo");

    // 2. Playlist dédiée.
    await set("playlist", "running");
    if (playlist) await ignoreNotFound(() => xibo.deletePlaylist(playlist.playlistId));
    if (screen.xiboPlaylistId !== null) await forget({ xiboPlaylistId: null });
    if (playlist) await set("playlist", "succeeded");
    else await set("playlist", "skipped", "Playlist dédiée\u00a0: aucune dans Xibo");

    // 3. Groupe d'écrans dédié (jamais le groupe propre à l'appareil).
    await set("displayGroup", "running");
    const group = await findDisplayGroup(xibo, screen.xiboDisplayGroupId, name);
    if (group) await ignoreNotFound(() => xibo.deleteDisplayGroup(group.displayGroupId));
    if (screen.xiboDisplayGroupId !== null) await forget({ xiboDisplayGroupId: null });
    if (group) await set("displayGroup", "succeeded");
    else await set("displayGroup", "skipped", "Groupe d'écrans dédié\u00a0: aucun dans Xibo");

    // 4. La ligne (et l'audit), sous verrou, seulement si l'écran est toujours sans client et à supprimer.
    await set("row", "running");
    const deleted = await deps.db.transaction(async (tx) => {
      const [row] = await tx.select().from(screens).where(eq(screens.id, screen.id)).for("update");
      if (!row) return null;
      if (row.clientId !== null || row.deletingAt === null) {
        throw new JobRefusedError("L'écran a changé pendant la suppression\u00a0: arrêt.");
      }
      await tx.delete(screens).where(eq(screens.id, row.id));
      if (job.requestedByUserId) {
        await tx.insert(auditLog).values({
          actorUserId: job.requestedByUserId,
          clientId: null,
          action: "screen.delete",
          targetType: "screen",
          targetId: row.id,
          details: { name: row.name, xiboDisplayId: row.xiboDisplayId, deletedBy: "worker" },
        });
      } else {
        deps.logger.warn(`Tâche ${job.id}\u00a0: écran « ${row.name} » supprimé, auteur de la demande inconnu\u00a0: pas d'entrée d'audit.`);
      }
      return row;
    });
    // Capture de l'écran : plus référencée ; retirée du disque (sinon, le ménage des fichiers orphelins s'en charge).
    if (deleted?.lastScreenshotPath) {
      try {
        await removeStoredFile(deps.config.storageDir, deleted.lastScreenshotPath);
      } catch {
        // Fichier déjà absent ou disque indisponible : laissé au ménage des fichiers orphelins (T35).
      }
    }
    await set("row", "succeeded");
    return { status: "succeeded" };
  },
};
