// Job « prepare_screen » : prépare dans Xibo un écran attribué à un client, ou
// le nettoie quand il est libéré (job sans client).
//
// Préparation (job.clientId = client de l'écran), une étape visible par
// sous-tâche :
//   1. dossier Xibo du client          `tevee-client-<clientId>`
//   2. display group dédié à l'écran   `tevee-ecran-<screenId>`, l'écran dedans
//   3. playlist dédiée                 `tevee-ecran-<screenId>`, vidée de tout
//      contenu qui n'est pas celui du client actuel (réattribution)
//   4. layout plein écran qui contient la playlist, publié
//   5. événement « toujours » (daypart Always) sur le display group ; les
//      événements d'un autre client sur ce groupe sont supprimés
//   6. identifiants Xibo enregistrés dans `screens` (accès système)
//   7. collectNow (sauté si l'écran est hors ligne : la préparation dans le
//      CMS est faite quand même, l'écran la récupère à sa reconnexion)
//
// Libération (job.clientId = null) : playlist vidée, événements de l'ancien
// client retirés, collectNow. Les objets dédiés à l'écran sont conservés pour
// sa prochaine attribution.
//
// IDEMPOTENT ET REPRENABLE : à chaque étape on CHERCHE d'abord l'objet (par
// identifiant enregistré, sinon par nom stable) et on ne le crée que s'il est
// absent. Chaque identifiant est enregistré dès qu'il est connu. Après une
// erreur au « résultat incertain » (Xibo a peut-être créé l'objet sans que la
// réponse arrive), la tentative suivante commence donc par chercher : jamais
// de doublon.
import { and, eq, isNotNull, isNull } from "drizzle-orm";
import type { Screen } from "@/server/auth";
import { campaigns, campaignXiboEvents, expressBroadcasts, screens, type JobStep } from "@/server/db/schema";
import { isScreenOnline, parseXiboLastAccessed } from "@/server/screens/status";
import {
  XIBO_EVENT_TYPE,
  XiboConflictError,
  XiboNotFoundError,
  XiboValidationError,
  type XiboClient,
  type XiboDayPart,
  type XiboDisplayGroup,
  type XiboLayout,
  type XiboPlaylist,
  type XiboScheduleEvent,
} from "@/server/xibo";
import type { WorkerDeps } from "../deps";
import { JobRefusedError, type JobHandler, type JobRun } from "./runner";

/** Nom stable du dossier Xibo d'un client. */
export function clientFolderName(clientId: string): string {
  return `tevee-client-${clientId}`;
}

/** Nom stable du display group et de la playlist dédiés à un écran. */
export function screenObjectName(screenId: string): string {
  return `tevee-ecran-${screenId}`;
}

/**
 * Nom du layout plein écran créé à partir de la playlist. Le Xibo simulé lui
 * donne le nom de la playlist ; À VÉRIFIER sur le vrai Xibo (docs/xibo-api.md).
 * Sert seulement à retrouver un layout dont la création a eu une réponse
 * perdue : en temps normal, l'identifiant enregistré en base suffit.
 */
export function fullscreenLayoutName(playlistName: string): string {
  return playlistName;
}

const PREPARE_LABELS = {
  folder: "Dossier du client dans Xibo",
  displayGroup: "Groupe d'écrans dédié",
  playlist: "Playlist dédiée",
  layout: "Mise en page plein écran publiée",
  schedule: "Diffusion permanente planifiée",
  save: "Identifiants enregistrés",
  collect: "Synchronisation de l'écran",
} as const;

const RELEASE_LABELS = {
  playlist: "Playlist de l'écran vidée",
  schedule: "Événements de l'ancien client retirés",
  collect: "Synchronisation de l'écran",
} as const;

const COLLECT_SKIPPED_OFFLINE =
  "Synchronisation de l'écran : sautée, écran hors ligne (il récupérera son contenu à sa reconnexion)";

/** Étapes affichées dans l'interface, écrites au fil de l'eau. */
class StepTracker<K extends string> {
  #steps: JobStep[];

  constructor(
    private readonly run: JobRun,
    labels: Record<K, string>,
  ) {
    this.#steps = (Object.keys(labels) as K[]).map((key) => ({ key, label: labels[key], status: "pending" }));
  }

  async #set(key: K, status: JobStep["status"], label?: string): Promise<void> {
    this.#steps = this.#steps.map((s) => (s.key === key ? { ...s, status, label: label ?? s.label } : s));
    await this.run.setSteps(this.#steps, status === "running" ? key : null);
  }

  start(key: K) {
    return this.#set(key, "running");
  }

  done(key: K) {
    return this.#set(key, "succeeded");
  }

  skip(key: K, label: string) {
    return this.#set(key, "skipped", label);
  }
}

/** Plus petit identifiant (choix déterministe si Xibo contient déjà des doublons). */
function lowest<T>(items: T[], id: (item: T) => number): T | undefined {
  return [...items].sort((a, b) => id(a) - id(b))[0];
}

/** Ignore « introuvable » : l'objet a déjà disparu (ex. suppression faite, réponse perdue). */
async function ignoreNotFound(action: () => Promise<void>): Promise<void> {
  try {
    await action();
  } catch (error) {
    if (!(error instanceof XiboNotFoundError)) throw error;
  }
}

// --- Recherches (jamais de création ici) ---------------------------------------

async function findFolderId(xibo: XiboClient, name: string): Promise<number | undefined> {
  const found = (await xibo.listFolders({ folderName: name })).filter((f) => f.text === name);
  return lowest(found, (f) => f.id)?.id;
}

async function findDisplayGroup(
  xibo: XiboClient,
  storedId: number | null,
  name: string,
): Promise<XiboDisplayGroup | undefined> {
  const exact = (g: XiboDisplayGroup) => g.displayGroup === name && Number(g.isDisplaySpecific) !== 1;
  if (storedId !== null) {
    const byId = (await xibo.listDisplayGroups({ displayGroupId: storedId })).find(
      (g) => g.displayGroupId === storedId && exact(g),
    );
    if (byId) return byId;
  }
  return lowest((await xibo.listDisplayGroups({ displayGroup: name })).filter(exact), (g) => g.displayGroupId);
}

async function findPlaylist(xibo: XiboClient, storedId: number | null, name: string): Promise<XiboPlaylist | undefined> {
  if (storedId !== null) {
    const byId = (await xibo.listPlaylists({ playlistId: storedId, withWidgets: true })).find(
      (p) => p.playlistId === storedId && p.name === name,
    );
    if (byId) return byId;
  }
  const found = (await xibo.listPlaylists({ name, withWidgets: true })).filter((p) => p.name === name);
  return lowest(found, (p) => p.playlistId);
}

async function findLayout(xibo: XiboClient, storedId: number | null, playlistName: string): Promise<XiboLayout | undefined> {
  if (storedId !== null) {
    const byId = (await xibo.listLayouts({ layoutId: storedId })).find((l) => l.layoutId === storedId);
    if (byId) return byId;
  }
  const name = fullscreenLayoutName(playlistName);
  return lowest((await xibo.listLayouts({ layout: name })).filter((l) => l.layout === name), (l) => l.layoutId);
}

async function readAlwaysDayPart(xibo: XiboClient): Promise<XiboDayPart> {
  const always = (await xibo.listDayParts()).find((d) => Number(d.isAlways) === 1);
  if (!always) throw new JobRefusedError("Le créneau « Always » est introuvable dans Xibo : préparation impossible.");
  return always;
}

async function isDisplayOnline(deps: WorkerDeps, displayId: number): Promise<boolean> {
  const display = (await deps.xibo.listDisplays({ displayId })).find((d) => d.displayId === displayId);
  return (
    display !== undefined &&
    isScreenOnline(
      { loggedIn: Number(display.loggedIn) === 1, lastSeenAt: parseXiboLastAccessed(display.lastAccessed) },
      deps.now(),
      deps.config.offlineAfterMinutes,
    )
  );
}

/**
 * Événements Xibo enregistrés en base pour ce client (campagnes et diffusions
 * express) : ce sont les seuls, avec l'événement « toujours » de l'écran, qui
 * ont le droit de rester sur son display group.
 */
async function clientEventIds(deps: WorkerDeps, clientId: string | null): Promise<Set<number>> {
  if (clientId === null) return new Set();
  const fromCampaigns = await deps.db
    .select({ id: campaignXiboEvents.xiboEventId })
    .from(campaignXiboEvents)
    .innerJoin(campaigns, eq(campaigns.id, campaignXiboEvents.campaignId))
    .where(eq(campaigns.clientId, clientId));
  const fromExpress = await deps.db
    .select({ id: expressBroadcasts.xiboEventId })
    .from(expressBroadcasts)
    .where(and(eq(expressBroadcasts.clientId, clientId), isNotNull(expressBroadcasts.xiboEventId)));
  return new Set([...fromCampaigns, ...fromExpress].map((r) => r.id).filter((id): id is number => id !== null));
}

// --- Opérations communes -------------------------------------------------------

/**
 * Retire de la playlist tous les widgets qui ne correspondent pas à un élément
 * enregistré en base pour le client actuel de l'écran. À la réattribution (ou
 * à la libération) la liste de l'écran a été vidée : tout part. Le contenu
 * d'un autre client ne doit plus jamais passer sur cet écran.
 */
async function emptyPlaylist(run: JobRun, screen: Screen, playlist: XiboPlaylist): Promise<void> {
  const { xibo } = run.deps;
  const items = await run.data.screenItems.list(run.access, screen.id);
  const kept = new Set(items.map((i) => i.xiboWidgetId).filter((id): id is number => id !== null));
  for (const widget of playlist.widgets ?? []) {
    if (kept.has(widget.widgetId)) continue;
    await ignoreNotFound(() => xibo.deleteWidget(widget.widgetId));
  }
}

/** Groupes d'écrans visés par un événement (si Xibo ne les renvoie pas : le groupe cherché). */
function eventGroups(event: XiboScheduleEvent, displayGroupId: number): number[] {
  return Array.isArray(event.displayGroups) && event.displayGroups.length > 0
    ? event.displayGroups.map((g) => Number(g.displayGroupId))
    : [displayGroupId];
}

/**
 * Nettoie les événements du display group de l'écran et renvoie l'événement
 * « toujours » de l'écran s'il existe déjà (un seul est gardé). Supprime les
 * événements qui ne sont ni cet événement ni un événement enregistré pour le
 * client actuel. Un événement qui vise aussi d'autres écrans n'est pas
 * supprimé (on couperait la diffusion ailleurs) : la tâche échoue avec un
 * message clair pour une correction à la main.
 */
async function cleanEvents(
  run: JobRun,
  displayGroupId: number,
  always: { campaignId: number; dayPartId: number } | null,
): Promise<XiboScheduleEvent | undefined> {
  const { xibo } = run.deps;
  const allowed = await clientEventIds(run.deps, run.job.clientId);
  const events = (await xibo.listScheduleEvents({ displayGroupIds: [displayGroupId] })).filter((e) =>
    eventGroups(e, displayGroupId).includes(displayGroupId),
  );
  const isOwnAlways = (e: XiboScheduleEvent) =>
    always !== null &&
    Number(e.eventTypeId) === XIBO_EVENT_TYPE.layout &&
    Number(e.campaignId) === always.campaignId &&
    (Number(e.dayPartId) === always.dayPartId || Number(e.isAlways) === 1) &&
    Number(e.isPriority) === 0 &&
    eventGroups(e, displayGroupId).every((g) => g === displayGroupId);
  const own = lowest(events.filter(isOwnAlways), (e) => e.eventId);

  for (const event of events) {
    if (event.eventId === own?.eventId || allowed.has(event.eventId)) continue;
    if (eventGroups(event, displayGroupId).some((g) => g !== displayGroupId)) {
      throw new JobRefusedError(
        `L'événement Xibo n° ${event.eventId} vise cet écran et d'autres écrans : retirez cet écran de l'événement dans Xibo, puis relancez la préparation.`,
      );
    }
    await ignoreNotFound(() => xibo.deleteScheduleEvent(event.eventId));
  }
  return own;
}

// --- Préparation ---------------------------------------------------------------

async function prepare(run: JobRun, screen: Screen, saveIds: (patch: Partial<typeof screens.$inferInsert>) => Promise<void>) {
  const { deps } = run;
  const { xibo } = deps;
  const clientId = run.job.clientId!;
  const name = screenObjectName(screen.id);
  const steps = new StepTracker(run, PREPARE_LABELS);

  // 1. Dossier du client.
  await steps.start("folder");
  const folderName = clientFolderName(clientId);
  const folderId = (await findFolderId(xibo, folderName)) ?? (await xibo.createFolder({ text: folderName })).id;
  await saveIds({ xiboFolderId: folderId });
  await steps.done("folder");

  // 2. Display group dédié, avec l'écran dedans.
  await steps.start("displayGroup");
  let group = await findDisplayGroup(xibo, screen.xiboDisplayGroupId, name);
  if (!group) {
    try {
      group = await xibo.createDisplayGroup({ displayGroup: name, description: "Géré par Tevee Screens", folderId });
    } catch (error) {
      // Nom déjà pris : le groupe existe (créé juste avant, réponse perdue) ; on le reprend.
      if (!(error instanceof XiboConflictError)) throw error;
      group = await findDisplayGroup(xibo, null, name);
      if (!group) throw error;
    }
  }
  const displayGroupId = group.displayGroupId;
  await saveIds({ xiboDisplayGroupId: displayGroupId });
  const members = await xibo.listDisplays({ displayGroupId });
  if (!members.some((d) => d.displayId === screen.xiboDisplayId)) {
    await xibo.assignDisplaysToGroup(displayGroupId, [screen.xiboDisplayId]);
  }
  await steps.done("displayGroup");

  // 3. Playlist dédiée, vidée du contenu d'un autre client.
  await steps.start("playlist");
  let playlist = await findPlaylist(xibo, screen.xiboPlaylistId, name);
  if (!playlist) playlist = await xibo.createPlaylist({ name, folderId });
  const playlistId = playlist.playlistId;
  await saveIds({ xiboPlaylistId: playlistId });
  await emptyPlaylist(run, screen, playlist);
  await steps.done("playlist");

  // 4. Layout plein écran qui contient la playlist, publié.
  await steps.start("layout");
  let layout = await findLayout(xibo, screen.xiboLayoutId, playlist.name);
  if (!layout) {
    layout = await xibo.createFullscreenLayout({ id: playlistId, type: "playlist", backgroundColor: "#000000" });
  }
  await saveIds({ xiboLayoutId: layout.layoutId, xiboCampaignId: layout.campaignId });
  if (Number(layout.publishedStatusId) !== 1) {
    try {
      layout = await xibo.publishLayout(layout.layoutId);
    } catch (error) {
      // « Pas un brouillon » : déjà publié (publication faite, réponse perdue).
      if (!(error instanceof XiboValidationError)) throw error;
      const current = await findLayout(xibo, layout.layoutId, playlist.name);
      if (!current || Number(current.publishedStatusId) !== 1) throw error;
      layout = current;
    }
    await saveIds({ xiboLayoutId: layout.layoutId, xiboCampaignId: layout.campaignId });
  }
  await steps.done("layout");

  // 5. Événement « toujours » ; événements d'un autre client supprimés.
  await steps.start("schedule");
  const always = await readAlwaysDayPart(xibo);
  const existing = await cleanEvents(run, displayGroupId, { campaignId: layout.campaignId, dayPartId: always.dayPartId });
  if (!existing) {
    await xibo.createScheduleEvent({
      eventTypeId: XIBO_EVENT_TYPE.layout,
      campaignId: layout.campaignId,
      displayGroupIds: [displayGroupId],
      isPriority: 0,
      displayOrder: 0,
      dayPartId: always.dayPartId,
    });
  }
  await steps.done("schedule");

  // 6. Identifiants enregistrés (tous ensemble, pour confirmation).
  await steps.start("save");
  await saveIds({
    xiboFolderId: folderId,
    xiboDisplayGroupId: displayGroupId,
    xiboPlaylistId: playlistId,
    xiboLayoutId: layout.layoutId,
    xiboCampaignId: layout.campaignId,
  });
  await steps.done("save");

  // 7. collectNow, seulement si l'écran est en ligne.
  await steps.start("collect");
  if (await isDisplayOnline(deps, screen.xiboDisplayId)) {
    await xibo.collectNow(displayGroupId);
    await steps.done("collect");
  } else {
    await steps.skip("collect", COLLECT_SKIPPED_OFFLINE);
  }
}

// --- Libération ----------------------------------------------------------------

async function release(run: JobRun, screen: Screen) {
  const { deps } = run;
  const { xibo } = deps;
  const name = screenObjectName(screen.id);
  const steps = new StepTracker(run, RELEASE_LABELS);

  await steps.start("playlist");
  const playlist = await findPlaylist(xibo, screen.xiboPlaylistId, name);
  if (playlist) {
    await emptyPlaylist(run, screen, playlist);
    await steps.done("playlist");
  } else {
    await steps.skip("playlist", "Playlist de l'écran : aucune dans Xibo, rien à vider");
  }

  await steps.start("schedule");
  const group = await findDisplayGroup(xibo, screen.xiboDisplayGroupId, name);
  if (group) {
    const layout = playlist ? await findLayout(xibo, screen.xiboLayoutId, playlist.name) : undefined;
    const always = layout ? { campaignId: layout.campaignId, dayPartId: (await readAlwaysDayPart(xibo)).dayPartId } : null;
    await cleanEvents(run, group.displayGroupId, always);
    await steps.done("schedule");
  } else {
    await steps.skip("schedule", "Événements : aucun groupe d'écrans dans Xibo, rien à retirer");
  }

  await steps.start("collect");
  if (group && (await isDisplayOnline(deps, screen.xiboDisplayId))) {
    await xibo.collectNow(group.displayGroupId);
    await steps.done("collect");
  } else {
    await steps.skip("collect", group ? COLLECT_SKIPPED_OFFLINE : "Synchronisation de l'écran : rien à synchroniser");
  }
}

export const prepareScreenHandler: JobHandler = {
  // Chaque étape commence par chercher l'objet dans Xibo avant de le créer :
  // après un résultat incertain, refaire la tâche ne crée pas de doublon.
  verifyUncertain: async () => "retry",

  async run(run: JobRun) {
    const { job, access, data, deps } = run;
    const screenId = job.payload.screenId;
    if (typeof screenId !== "string" || screenId === "") {
      throw new JobRefusedError("Préparation invalide : écran non précisé.");
    }
    // Relecture via la garde, limitée au client du job (payload non fiable).
    const screen = await data.screens.get(access, screenId);
    if (screen.clientId !== job.clientId) {
      throw new JobRefusedError(
        job.clientId === null
          ? "L'écran a été attribué entre-temps : nettoyage annulé."
          : "L'écran n'est plus attribué à ce client : préparation annulée.",
      );
    }

    // Écriture système, seulement si l'écran a toujours le même client.
    const saveIds = async (patch: Partial<typeof screens.$inferInsert>) => {
      const rows = await deps.db
        .update(screens)
        .set(patch)
        .where(
          and(
            eq(screens.id, screen.id),
            job.clientId === null ? isNull(screens.clientId) : eq(screens.clientId, job.clientId),
          ),
        )
        .returning({ id: screens.id });
      if (rows.length === 0) throw new JobRefusedError("L'écran a été réattribué pendant la préparation : arrêt.");
    };

    if (job.clientId === null) await release(run, screen);
    else await prepare(run, screen, saveIds);
    return { status: "succeeded" };
  },
};
