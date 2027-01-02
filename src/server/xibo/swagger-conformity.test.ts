// Conformité au contrat Xibo : chaque appel fait par le client (route,
// méthode, noms de paramètres, emplacement query/formulaire) doit exister dans
// docs/xibo/swagger.json. Toutes les fonctions publiques du client sont
// appelées, avec tous leurs paramètres optionnels remplis.
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { XiboClient, XIBO_EVENT_TYPE } from "./client";
import type { XiboRequestTrace } from "./config";
import { XiboNotFoundError } from "./errors";
import { demarrerBanc, imageDeTest, type Banc } from "./test-utils";

interface SwaggerParam {
  name: string;
  in: "query" | "formData" | "path" | "body" | "header";
  required?: boolean;
}
interface Swagger {
  basePath: string;
  securityDefinitions: { auth: { tokenUrl: string } };
  paths: Record<string, Record<string, { parameters?: SwaggerParam[] }>>;
}

const swagger = JSON.parse(readFileSync(path.join(process.cwd(), "docs/xibo/swagger.json"), "utf8")) as Swagger;

/** Routes propres au Xibo simulé, absentes du vrai Xibo : exclues explicitement. */
const ROUTES_DU_MOCK = new Set(["GET /display/screenshot/{displayId}"]);
/** Demande de token : le swagger ne décrit que le flux accessCode (voir docs/xibo-api.md). */
const ROUTE_TOKEN = "POST /authorize/access_token";
/** Paramètres de pagination acceptés par toutes les listes du CMS mais non décrits dans le swagger. */
const PAGINATION = new Set(["start", "length"]);
/**
 * Paramètres marqués « required » dans le swagger que le client peut ne pas envoyer, avec la raison.
 * Toute autre absence d'un paramètre obligatoire fait échouer le test.
 */
const OBLIGATOIRES_NON_ENVOYES: Record<string, Record<string, string>> = {
  // Événement « toujours » (daypart Always) : Xibo ignore les dates, on n'envoie pas fromDt.
  // À vérifier sur le vrai Xibo (docs/xibo-api.md).
  "POST /schedule": { fromDt: "événement « toujours » sans date" },
  "PUT /schedule/{eventId}": { fromDt: "événement « toujours » sans date" },
};

function verifierTrace(t: XiboRequestTrace): string[] {
  const cle = `${t.method} ${t.route}`;
  if (ROUTES_DU_MOCK.has(cle)) return [];
  if (cle === ROUTE_TOKEN) {
    const fautes: string[] = [];
    if (`${swagger.basePath}${t.route}` !== swagger.securityDefinitions.auth.tokenUrl) fautes.push(`${cle} : tokenUrl différent`);
    if ([...t.formParams].sort().join(",") !== "client_id,client_secret,grant_type") fautes.push(`${cle} : paramètres ${t.formParams}`);
    return fautes;
  }
  const operation = swagger.paths[t.route]?.[t.method.toLowerCase()];
  if (!operation) return [`${cle} : route absente du swagger`];
  const params = operation.parameters ?? [];
  const existe = (nom: string, lieu: SwaggerParam["in"]) => params.some((p) => p.name === nom && p.in === lieu);
  const fautes: string[] = [];
  for (const nom of t.queryParams) {
    if (t.method === "GET" && PAGINATION.has(nom)) continue;
    if (!existe(nom, "query")) fautes.push(`${cle} : paramètre query « ${nom} » absent du swagger`);
  }
  for (const nom of t.formParams) {
    if (!existe(nom, "formData")) fautes.push(`${cle} : paramètre formulaire « ${nom} » absent du swagger`);
  }
  const envoyes = new Set([...t.queryParams, ...t.formParams]);
  for (const p of params) {
    if (!p.required || (p.in !== "query" && p.in !== "formData")) continue;
    if (envoyes.has(p.name) || OBLIGATOIRES_NON_ENVOYES[cle]?.[p.name]) continue;
    fautes.push(`${cle} : paramètre obligatoire « ${p.name} » non envoyé`);
  }
  for (const segment of t.route.matchAll(/\{(\w+)\}/g)) {
    if (!existe(segment[1], "path")) fautes.push(`${cle} : segment « ${segment[1]} » absent du swagger`);
  }
  if (t.method === "PUT" && t.contentType !== "application/x-www-form-urlencoded") {
    fautes.push(`${cle} : un PUT doit être en application/x-www-form-urlencoded`);
  }
  return fautes;
}

let banc: Banc;
const appelees = new Set<string>();

/**
 * T209 : délai de capture (et de collecte) du Xibo simulé volontairement long.
 * Le scénario demande une capture puis vérifie qu'elle n'est « pas encore
 * prête » (404) ; avec le délai court du banc (30 ms), une machine chargée
 * dépassait ce délai entre les deux appels. Le scénario ne lit jamais de
 * capture prête ni l'état « à jour » d'une collecte : rien d'autre n'en dépend.
 * Les minuteries du simulé sont `unref` et effacées à l'arrêt.
 */
const DELAI_CAPTURE_MS = 60_000;

beforeAll(async () => {
  banc = await demarrerBanc({}, { collectDelayMs: DELAI_CAPTURE_MS });
});
afterAll(async () => {
  await banc.mock.stop();
});

/** Enveloppe le client pour noter les méthodes appelées. */
function espionner(client: XiboClient): XiboClient {
  return new Proxy(client, {
    get(cible, nom, recepteur) {
      const valeur = Reflect.get(cible, nom, recepteur) as unknown;
      if (typeof valeur === "function" && typeof nom === "string") {
        return (...args: unknown[]) => {
          appelees.add(nom);
          return (valeur as (...a: unknown[]) => unknown).apply(cible, args);
        };
      }
      return valeur;
    },
  });
}

async function scenarioComplet(c: XiboClient): Promise<void> {
  await c.getAbout();
  await c.getClock();
  const always = (await c.listDayParts({ dayPartId: 2, name: "Always" }))[0];
  await c.listDisplays({ displayId: 1, displayGroupId: 1, display: "démo", authorised: 1, loggedIn: 1, mediaInventoryStatus: 1, folderId: 1 });
  await c.getDisplayStatus(1);
  await c.requestScreenshot(1);
  // Capture pas encore prête : 404 attendu (et non un 400 de paramètre inconnu).
  await expect(c.getScreenshot(1)).rejects.toBeInstanceOf(XiboNotFoundError);

  const dossier = await c.createFolder({ text: "Conformité", parentId: 1 });
  await c.listFolders({ folderId: dossier.id, folderName: "Conformité" });
  const groupe = await c.createDisplayGroup({ displayGroup: "Conformité", description: "test", folderId: dossier.id, tags: "tevee" });
  await c.assignDisplaysToGroup(groupe.displayGroupId, [1]);
  await c.listDisplayGroups({ displayGroupId: groupe.displayGroupId, displayGroup: "Conformité", displayId: 1, isDisplaySpecific: 0, folderId: dossier.id });
  await c.editDisplayGroup(groupe.displayGroupId, { displayGroup: "Conformité", description: "test", folderId: dossier.id });
  await c.assignDisplaysToGroup(groupe.displayGroupId, [3]);
  await c.unassignDisplaysFromGroup(groupe.displayGroupId, [3]);
  await c.collectNow(groupe.displayGroupId);

  const playlist = await c.createPlaylist({ name: "Conformité", folderId: dossier.id, tags: "tevee" });
  await c.listPlaylists({ playlistId: playlist.playlistId, name: "Conformité", folderId: dossier.id, withWidgets: true });
  await c.editPlaylist(playlist.playlistId, { name: "Conformité", folderId: dossier.id });
  const media = await c.uploadMedia({
    file: imageDeTest(),
    fileName: "conformite.png",
    name: "Conformité",
    folderId: dossier.id,
    tags: "tevee",
    playlistId: playlist.playlistId,
    widgetFromDt: "2026-01-01 00:00:00",
    widgetToDt: "2026-12-31 23:59:59",
    deleteOnExpiry: false,
  });
  await c.listMedia({ mediaId: media.mediaId, media: "Conformité", type: "image", folderId: dossier.id, retired: 0 });
  await c.getMediaThumbnail(media.mediaId);
  const p = await c.assignMediaToPlaylist(playlist.playlistId, { mediaIds: [media.mediaId], duration: 10, useDuration: true, displayOrder: 1 });
  const widgetIds = (p.widgets ?? []).map((w) => w.widgetId);
  await c.orderPlaylist(playlist.playlistId, [...widgetIds].reverse());
  await c.editWidget(widgetIds[0], { duration: 12, useDuration: true, name: "Conformité" });
  await c.setWidgetExpiry(widgetIds[0], { fromDt: "2026-02-01 00:00:00", toDt: "2026-03-01 00:00:00", deleteOnExpiry: true });
  await c.deleteWidget(widgetIds[1]);

  const layout = await c.createFullscreenLayout({ id: playlist.playlistId, type: "playlist", resolutionId: 1, backgroundColor: "#000000", layoutDuration: 10 });
  await c.publishLayout(layout.layoutId);
  await c.listLayouts({ layoutId: layout.layoutId, layout: "Conformité", campaignId: layout.campaignId, publishedStatusId: 1, retired: 0, folderId: dossier.id });
  await c.listCampaigns({ campaignId: layout.campaignId, name: "Conformité", isLayoutSpecific: 1, folderId: dossier.id });
  expect((await c.listLayoutsUsingPlaylist(playlist.playlistId)).map((l) => l.layoutId)).toEqual([layout.layoutId]);
  expect(await c.isLayoutPresent(layout.layoutId)).toBe(true);
  await c.editLayout(layout.layoutId, { name: "Conformité", folderId: dossier.id });
  const layout2 = await c.createFullscreenLayout({ id: media.mediaId, type: "media" });
  await c.publishLayout(layout2.layoutId, { publishDate: "2026-12-01 08:00:00" });
  await c.changeLayout(groupe.displayGroupId, { layoutId: layout.layoutId, campaignId: layout.campaignId, duration: 30, downloadRequired: true, changeMode: "replace" });
  await c.revertToSchedule(groupe.displayGroupId);

  const evenement = await c.createScheduleEvent({
    eventTypeId: XIBO_EVENT_TYPE.layout,
    campaignId: layout.campaignId,
    displayGroupIds: [groupe.displayGroupId],
    isPriority: 1,
    displayOrder: 1,
    dayPartId: 1,
    syncTimezone: false,
    fromDt: "2026-05-02 18:00:00",
    toDt: "2026-05-02 20:00:00",
    recurrenceType: "Week",
    recurrenceDetail: 1,
    recurrenceRange: "2026-06-30 23:59:59",
    recurrenceRepeatsOn: [6],
  });
  await c.updateScheduleEvent(evenement.eventId, {
    eventTypeId: XIBO_EVENT_TYPE.layout,
    campaignId: layout.campaignId,
    displayGroupIds: [groupe.displayGroupId],
    isPriority: 0,
    dayPartId: always.dayPartId,
    recurrenceType: "Day",
    recurrenceDetail: 1,
  });
  await c.listScheduleEvents({ displayGroupIds: [groupe.displayGroupId], campaignId: layout.campaignId, eventTypeId: XIBO_EVENT_TYPE.layout });
  await c.getScheduleEvents({ displayGroupIds: [groupe.displayGroupId], from: "2026-05-01 00:00:00", to: "2026-06-01 00:00:00" });
  const ponctuel = await c.createScheduleEvent({
    eventTypeId: XIBO_EVENT_TYPE.layout,
    campaignId: layout.campaignId,
    displayGroupIds: [groupe.displayGroupId],
    isPriority: 10,
    fromDt: "2026-05-03 10:00:00",
    toDt: "2026-05-03 11:00:00",
  });
  await c.deleteScheduleRecurrence(evenement.eventId);
  await c.deleteScheduleEvent(ponctuel.eventId);

  const campagne = await c.createCampaign({ name: "Conformité campagne", folderId: dossier.id, layoutIds: [layout2.layoutId] });
  expect(await c.getCampaignLayoutIds(campagne.campaignId)).toEqual([layout2.layoutId]);
  await c.setCampaignLayouts(campagne.campaignId, {
    name: "Conformité campagne",
    folderId: dossier.id,
    layoutIds: [layout2.layoutId, layout.layoutId],
  });
  expect(await c.getCampaignLayoutIds(campagne.campaignId)).toEqual([layout2.layoutId, layout.layoutId]);
  await c.deleteCampaign(campagne.campaignId);
  expect((await c.listLayoutsUsingMedia(media.mediaId)).map((l) => l.layoutId)).toContain(layout2.layoutId);
  await c.deleteLayout(layout2.layoutId);
  await c.deleteLayout(layout.layoutId);
  expect(await c.isLayoutPresent(layout.layoutId)).toBe(false);
  await c.deletePlaylist(playlist.playlistId);
  await c.isMediaUsed(media.mediaId);
  await c.deleteMedia(media.mediaId, { forceDelete: true, purge: true });
  // T108b : groupe d'écrans dédié supprimé (jamais l'écran).
  await c.deleteDisplayGroup(groupe.displayGroupId);
}

describe("conformité du client au swagger", () => {
  it("toutes les fonctions du client réussissent contre le mock et respectent le swagger", async () => {
    await scenarioComplet(espionner(banc.client));

    const fautes = banc.traces.flatMap(verifierTrace);
    expect(fautes).toEqual([]);
    // Chaque appel tracé a bien été reçu par le mock (mode strict : un paramètre
    // inconnu y aurait été rejeté et le scénario aurait échoué).
    const recues = banc.mock.requests().map((r) => r.method).sort();
    expect(recues).toEqual(banc.traces.map((t) => t.method).sort());
  });

  it("chaque fonction publique du client a été vérifiée", () => {
    const methodes = Object.getOwnPropertyNames(XiboClient.prototype).filter((nom) => nom !== "constructor");
    expect(methodes.length).toBeGreaterThanOrEqual(30);
    expect(methodes.filter((m) => !appelees.has(m))).toEqual([]);
  });

  it("le vérificateur détecte bien une route ou un paramètre inventé", () => {
    expect(verifierTrace({ method: "GET", route: "/display", queryParams: ["inventé"], formParams: [] })).toHaveLength(1);
    expect(verifierTrace({ method: "POST", route: "/inexistante", queryParams: [], formParams: [] })).toHaveLength(1);
    expect(
      verifierTrace({ method: "PUT", route: "/playlist/widget/{id}", queryParams: [], formParams: ["duration"], contentType: "multipart/form-data" }),
    ).toHaveLength(1);
    // fromDt en query au lieu du formulaire, et les obligatoires eventTypeId, displayOrder, isPriority, displayGroupIds manquants.
    expect(verifierTrace({ method: "POST", route: "/schedule", queryParams: ["fromDt"], formParams: [] })).toHaveLength(5);
    expect(verifierTrace({ method: "POST", route: "/folders", queryParams: [], formParams: ["parentId"] })).toEqual([
      "POST /folders : paramètre obligatoire « text » non envoyé",
    ]);
  });
});
