// Intégration client ↔ Xibo simulé, pour chaque fonction métier.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { XIBO_EVENT_TYPE } from "./client";
import { XiboConflictError, XiboNotFoundError, XiboValidationError } from "./errors";
import { attendre, demarrerBanc, imageDeTest, PNG_1PX, videoDeTest, type Banc } from "./test-utils";

let banc: Banc;

beforeAll(async () => {
  banc = await demarrerBanc();
});
afterAll(async () => {
  await banc.mock.stop();
});
beforeEach(() => {
  banc.mock.reset();
});

const c = () => banc.client;

/** Prépare un écran comme le fera l'attribution à un client : dossier, groupe, playlist, layout. */
async function preparerEcran(displayId = 1) {
  const dossier = await c().createFolder({ text: `Client ${displayId}` });
  const groupe = await c().createDisplayGroup({ displayGroup: `Écran ${displayId}`, folderId: dossier.id });
  await c().assignDisplaysToGroup(groupe.displayGroupId, [displayId]);
  const playlist = await c().createPlaylist({ name: `Playlist écran ${displayId}`, folderId: dossier.id });
  const layout = await c().createFullscreenLayout({ id: playlist.playlistId, type: "playlist" });
  return { dossier, groupe, playlist, layout };
}

async function envoyerImage(nom = "promo.png", folderId?: number) {
  return c().uploadMedia({ file: imageDeTest(), fileName: nom, folderId });
}

describe("divers", () => {
  it("about : version du CMS", async () => {
    expect(await c().getAbout()).toMatchObject({ version: "4.0.13" });
  });

  it("clock : heure au format Y-m-d H:i:s", async () => {
    expect((await c().getClock()).time).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
  });

  it("daypart : retrouve « Always »", async () => {
    const dayparts = await c().listDayParts();
    expect(dayparts.find((d) => d.isAlways === 1)).toMatchObject({ name: "Always" });
    expect(await c().listDayParts({ name: "Always" })).toHaveLength(1);
  });
});

describe("écrans", () => {
  it("liste les 3 écrans de départ avec leurs états", async () => {
    const ecrans = await c().listDisplays();
    expect(ecrans.map((d) => [d.displayId, d.loggedIn, d.mediaInventoryStatus])).toEqual([
      [1, 1, 1],
      [2, 0, 3],
      [3, 1, 2],
    ]);
  });

  it("filtre par état et par groupe", async () => {
    expect((await c().listDisplays({ loggedIn: 0 })).map((d) => d.displayId)).toEqual([2]);
    expect((await c().listDisplays({ mediaInventoryStatus: 2 })).map((d) => d.displayId)).toEqual([3]);
    const { groupe } = await preparerEcran(3);
    expect((await c().listDisplays({ displayGroupId: groupe.displayGroupId })).map((d) => d.displayId)).toEqual([3]);
  });

  it("statut détaillé d'un écran ; écran inconnu → XiboNotFoundError", async () => {
    expect(await c().getDisplayStatus(1)).toBeTruthy();
    await expect(c().getDisplayStatus(999)).rejects.toBeInstanceOf(XiboNotFoundError);
  });

  it("capture d'écran : demandée puis récupérable (écran en ligne)", async () => {
    // T18 : la demande ne renvoie plus l'écran (le vrai Xibo répond `[]`) ;
    // l'image qui arrive ensuite prouve que la demande a été prise en compte.
    await expect(c().requestScreenshot(1)).resolves.toBeUndefined();
    await expect(c().getScreenshot(1)).rejects.toBeInstanceOf(XiboNotFoundError);
    let image: Awaited<ReturnType<ReturnType<typeof c>["getScreenshot"]>> | undefined;
    await attendre(async () => {
      image = await c().getScreenshot(1).catch(() => undefined);
      return image !== undefined;
    });
    expect(image?.contentType).toBe("image/png");
    expect([...(image?.data.slice(0, 4) ?? [])]).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });

  it("capture d'écran sur un écran hors ligne : jamais disponible", async () => {
    await c().requestScreenshot(2);
    await new Promise((r) => setTimeout(r, 80));
    await expect(c().getScreenshot(2)).rejects.toBeInstanceOf(XiboNotFoundError);
  });

  it("la demande de capture est un PUT en x-www-form-urlencoded", async () => {
    await c().requestScreenshot(1);
    const put = banc.mock.requests().find((r) => r.method === "PUT");
    expect(put?.contentType).toMatch(/^application\/x-www-form-urlencoded/);
  });
});

describe("groupes d'écrans", () => {
  it("crée un groupe dans un dossier et y attribue un écran", async () => {
    const dossier = await c().createFolder({ text: "Boulangerie" });
    const groupe = await c().createDisplayGroup({ displayGroup: "Vitrine", description: "écran vitrine", folderId: dossier.id });
    expect(groupe).toMatchObject({ displayGroup: "Vitrine", isDynamic: 0, isDisplaySpecific: 0, folderId: dossier.id });
    await c().assignDisplaysToGroup(groupe.displayGroupId, [1, 3]);
    expect(banc.mock.state.displayGroups.get(groupe.displayGroupId)?.displayIds).toEqual([1, 3]);
  });

  it("nom en double → XiboConflictError ; groupe propre à un écran → XiboValidationError", async () => {
    await c().createDisplayGroup({ displayGroup: "Doublon" });
    await expect(c().createDisplayGroup({ displayGroup: "Doublon" })).rejects.toBeInstanceOf(XiboConflictError);
    await expect(c().assignDisplaysToGroup(1, [2])).rejects.toBeInstanceOf(XiboValidationError);
    await expect(c().assignDisplaysToGroup(9999, [1])).rejects.toBeInstanceOf(XiboNotFoundError);
  });

  it("collectNow : un écran en ligne passe « à jour » après un court délai", async () => {
    await c().collectNow(3); // groupe propre à l'écran 3 (en téléchargement)
    await attendre(async () => (await c().listDisplays({ displayId: 3 }))[0].mediaInventoryStatus === 1);
  });

  it("collectNow : un écran hors ligne ne bouge pas", async () => {
    await c().collectNow(2);
    await new Promise((r) => setTimeout(r, 80));
    expect((await c().listDisplays({ displayId: 2 }))[0].mediaInventoryStatus).toBe(3);
  });

  it("changeLayout puis revertToSchedule", async () => {
    const { groupe, layout } = await preparerEcran();
    await c().changeLayout(groupe.displayGroupId, { layoutId: layout.layoutId, duration: 60, downloadRequired: true, changeMode: "replace" });
    expect(banc.mock.state.displayGroups.get(groupe.displayGroupId)?.override).toMatchObject({ layoutId: layout.layoutId, duration: 60 });
    await c().revertToSchedule(groupe.displayGroupId);
    expect(banc.mock.state.displayGroups.get(groupe.displayGroupId)?.override).toBeNull();
    await expect(c().changeLayout(groupe.displayGroupId, { changeMode: "queue" })).rejects.toBeInstanceOf(XiboValidationError);
  });
});

describe("dossiers", () => {
  it("crée des dossiers (y compris imbriqués) et les retrouve par nom", async () => {
    const parent = await c().createFolder({ text: "Clients Tevee" });
    const enfant = await c().createFolder({ text: "Fleuriste", parentId: parent.id });
    expect(enfant.parentId).toBe(parent.id);
    expect((await c().listFolders({ folderName: "Fleuriste" })).map((f) => f.id)).toEqual([enfant.id]);
    expect((await c().listFolders()).length).toBe(3);
    await expect(c().createFolder({ text: "Orphelin", parentId: 9999 })).rejects.toBeInstanceOf(XiboNotFoundError);
  });
});

describe("médiathèque", () => {
  it("envoie une image (multipart) et la retrouve dans la liste du dossier", async () => {
    const dossier = await c().createFolder({ text: "Médias client" });
    const media = await c().uploadMedia({ file: imageDeTest(), fileName: "promo.png", name: "Promo été", folderId: dossier.id, tags: "client-1" });
    expect(media).toMatchObject({ name: "Promo été", mediaType: "image" });
    expect(media.mediaId).toBeGreaterThan(0);
    const envoi = banc.mock.requests().find((r) => r.path === "/api/library" && r.method === "POST");
    expect(envoi?.contentType).toMatch(/^multipart\/form-data/);
    const liste = await c().listMedia({ folderId: dossier.id });
    expect(liste.map((m) => m.mediaId)).toEqual([media.mediaId]);
    expect(await c().listMedia({ type: "video" })).toEqual([]);
  });

  it("fichier refusé par Xibo (réponse 200 avec erreur) → XiboValidationError lisible", async () => {
    const erreur = (await c()
      .uploadMedia({ file: new Blob(["bonjour"], { type: "text/plain" }), fileName: "notes.txt" })
      .catch((e: unknown) => e)) as XiboValidationError;
    expect(erreur).toBeInstanceOf(XiboValidationError);
    expect(erreur.message).toContain("notes.txt");
    expect(erreur.xiboMessage).toMatch(/not supported/);
  });

  it("envoi directement dans une playlist avec période d'affichage", async () => {
    const { playlist } = await preparerEcran();
    const media = await c().uploadMedia({
      file: imageDeTest(),
      fileName: "soldes.png",
      playlistId: playlist.playlistId,
      widgetFromDt: new Date("2026-03-29T01:00:00Z"), // 03:00 heure de Paris, jour du passage à l'heure d'été
      widgetToDt: "2026-04-05 23:59:59",
      deleteOnExpiry: true,
    });
    const widget = [...banc.mock.state.widgets.values()].find((w) => w.mediaIds.includes(media.mediaId));
    expect(widget).toMatchObject({ fromDt: "2026-03-29 03:00:00", toDt: "2026-04-05 23:59:59", deleteOnExpiry: 1 });
  });

  it("vignette d'une image et d'une vidéo", async () => {
    const image = await envoyerImage();
    const vignette = await c().getMediaThumbnail(image.mediaId);
    expect(vignette.contentType).toBe("image/png");
    expect([...vignette.data]).toEqual([...PNG_1PX]);
    const video = await c().uploadMedia({ file: videoDeTest(), fileName: "clip.mp4" });
    expect((await c().getMediaThumbnail(video.mediaId)).contentType).toBe("image/png");
  });

  it("suppression protégée si utilisé, forcée sur demande", async () => {
    const { playlist } = await preparerEcran();
    const media = await envoyerImage();
    expect(await c().isMediaUsed(media.mediaId)).toBe(false);
    await c().assignMediaToPlaylist(playlist.playlistId, { mediaIds: [media.mediaId] });
    expect(await c().isMediaUsed(media.mediaId)).toBe(true);
    await expect(c().deleteMedia(media.mediaId)).rejects.toBeInstanceOf(XiboValidationError);
    await c().deleteMedia(media.mediaId, { forceDelete: true });
    expect(await c().listMedia({ mediaId: media.mediaId })).toEqual([]);
    expect([...banc.mock.state.widgets.values()]).toEqual([]);
    await expect(c().isMediaUsed(media.mediaId)).rejects.toBeInstanceOf(XiboNotFoundError);
  });

  it("supprime un média inutilisé", async () => {
    const media = await envoyerImage();
    await c().deleteMedia(media.mediaId, { purge: true });
    expect(banc.mock.state.media.size).toBe(0);
  });
});

describe("playlists et widgets", () => {
  it("crée une playlist, ajoute des médias, insère à une position, réordonne", async () => {
    const playlist = await c().createPlaylist({ name: "Vitrine" });
    expect(playlist).toMatchObject({ name: "Vitrine", isDynamic: 0, widgets: [] });
    const a = await envoyerImage("a.png");
    const b = await envoyerImage("b.png");
    const v = await c().uploadMedia({ file: videoDeTest(), fileName: "v.mp4" });

    let resultat = await c().assignMediaToPlaylist(playlist.playlistId, { mediaIds: [a.mediaId, b.mediaId], duration: 8, useDuration: true });
    expect(resultat.widgets?.map((w) => [w.mediaIds?.[0], w.duration, w.useDuration])).toEqual([
      [a.mediaId, 8, 1],
      [b.mediaId, 8, 1],
    ]);
    resultat = await c().assignMediaToPlaylist(playlist.playlistId, { mediaIds: [v.mediaId], displayOrder: 1 });
    expect(resultat.widgets?.map((w) => w.mediaIds?.[0])).toEqual([v.mediaId, a.mediaId, b.mediaId]);

    const ids = resultat.widgets?.map((w) => w.widgetId) ?? [];
    const inverse = [...ids].reverse();
    const reordonnee = await c().orderPlaylist(playlist.playlistId, inverse);
    expect(reordonnee.widgets?.map((w) => w.widgetId)).toEqual(inverse);
    expect(reordonnee.widgets?.map((w) => w.displayOrder)).toEqual([1, 2, 3]);
  });

  it("réordonner sans tous les widgets est refusé", async () => {
    const playlist = await c().createPlaylist({ name: "Incomplète" });
    const a = await envoyerImage("a.png");
    const b = await envoyerImage("b.png");
    const p = await c().assignMediaToPlaylist(playlist.playlistId, { mediaIds: [a.mediaId, b.mediaId] });
    await expect(c().orderPlaylist(playlist.playlistId, [p.widgets?.[0].widgetId ?? 0])).rejects.toBeInstanceOf(XiboValidationError);
  });

  it("modifie la durée d'un widget (PUT formulaire), le supprime", async () => {
    const playlist = await c().createPlaylist({ name: "Durées" });
    const a = await envoyerImage();
    const p = await c().assignMediaToPlaylist(playlist.playlistId, { mediaIds: [a.mediaId] });
    const widgetId = p.widgets?.[0].widgetId ?? 0;
    await c().editWidget(widgetId, { duration: 15, useDuration: true, name: "Promo" });
    expect(banc.mock.state.widgets.get(widgetId)).toMatchObject({ duration: 15, useDuration: 1, name: "Promo" });
    const put = banc.mock.requests().filter((r) => r.method === "PUT").at(-1);
    expect(put?.contentType).toMatch(/^application\/x-www-form-urlencoded/);
    expect(put?.formParams.sort()).toEqual(["duration", "name", "useDuration"]);

    await expect(c().editWidget(widgetId, { duration: 0, useDuration: true })).rejects.toBeInstanceOf(XiboValidationError);
    await c().deleteWidget(widgetId);
    expect(banc.mock.state.widgets.has(widgetId)).toBe(false);
    await expect(c().deleteWidget(widgetId)).rejects.toBeInstanceOf(XiboNotFoundError);
  });

  it("période d'affichage d'un widget en heure de Paris (changement d'heure d'octobre)", async () => {
    const playlist = await c().createPlaylist({ name: "Périodes" });
    const a = await envoyerImage();
    const p = await c().assignMediaToPlaylist(playlist.playlistId, { mediaIds: [a.mediaId] });
    const widgetId = p.widgets?.[0].widgetId ?? 0;
    const debut = new Date("2026-10-24T22:00:00Z"); // 25/10 00:00 (heure d'été)
    const fin = new Date("2026-10-25T23:00:00Z"); // 26/10 00:00 (heure d'hiver)
    const widget = await c().setWidgetExpiry(widgetId, { fromDt: debut, toDt: fin, deleteOnExpiry: false });
    expect(banc.mock.state.widgets.get(widgetId)).toMatchObject({ fromDt: "2026-10-25 00:00:00", toDt: "2026-10-26 00:00:00" });
    expect(widget.fromDt).toBe(debut.getTime() / 1000);
    expect(widget.toDt).toBe(fin.getTime() / 1000);
    // La journée du 25 octobre dure 25 heures.
    expect(((widget.toDt ?? 0) - (widget.fromDt ?? 0)) / 3600).toBe(25);

    await expect(c().setWidgetExpiry(widgetId, { fromDt: fin, toDt: debut })).rejects.toBeInstanceOf(XiboValidationError);
    await c().setWidgetExpiry(widgetId, { fromDt: null, toDt: null });
    expect(banc.mock.state.widgets.get(widgetId)).toMatchObject({ fromDt: null, toDt: null });
  });
});

describe("layouts", () => {
  it("layout plein écran depuis une playlist puis publication", async () => {
    const playlist = await c().createPlaylist({ name: "Plein écran" });
    const layout = await c().createFullscreenLayout({ id: playlist.playlistId, type: "playlist", resolutionId: 1, backgroundColor: "#0D060B" });
    expect(layout).toMatchObject({ width: 1920, height: 1080, publishedStatusId: 2 });
    expect(layout.campaignId).toBeGreaterThan(0);
    const publie = await c().publishLayout(layout.layoutId);
    expect(publie.publishedStatusId).toBe(1);
    await expect(c().publishLayout(layout.layoutId)).rejects.toBeInstanceOf(XiboValidationError);
  });

  it("layout plein écran depuis un média, publication programmée", async () => {
    const media = await envoyerImage();
    const layout = await c().createFullscreenLayout({ id: media.mediaId, type: "media", layoutDuration: 12 });
    expect(layout.duration).toBe(12);
    expect(await c().isMediaUsed(media.mediaId)).toBe(true);
    const programme = await c().publishLayout(layout.layoutId, { publishDate: new Date("2026-12-01T08:00:00Z") });
    expect(programme.publishedStatusId).toBe(2);
    expect(banc.mock.state.layouts.get(layout.layoutId)?.publishedDate).toBe("2026-12-01 09:00:00");
    await expect(c().createFullscreenLayout({ id: 9999, type: "media" })).rejects.toBeInstanceOf(XiboNotFoundError);
  });
});

describe("planning", () => {
  async function always() {
    return (await c().listDayParts()).find((d) => d.isAlways === 1)?.dayPartId ?? 0;
  }

  it("événement « toujours » pour le layout d'un écran", async () => {
    const { groupe, layout } = await preparerEcran();
    const evenement = await c().createScheduleEvent({
      eventTypeId: XIBO_EVENT_TYPE.layout,
      campaignId: layout.campaignId,
      displayGroupIds: [groupe.displayGroupId],
      isPriority: 0,
      dayPartId: await always(),
    });
    expect(evenement).toMatchObject({ isAlways: 1, campaignId: layout.campaignId, isPriority: 0 });
    const lus = await c().getScheduleEvents({ displayGroupIds: [groupe.displayGroupId] });
    expect(lus.map((e) => e.event.eventId)).toEqual([evenement.eventId]);
  });

  it("campagne récurrente « certains jours » : création, modification, lecture, suppression", async () => {
    const { groupe, layout } = await preparerEcran();
    const base = {
      eventTypeId: XIBO_EVENT_TYPE.layout,
      campaignId: layout.campaignId,
      displayGroupIds: [groupe.displayGroupId],
      isPriority: 1,
      displayOrder: 1,
      syncTimezone: false,
      fromDt: new Date("2026-03-28T17:00:00Z"), // samedi 18:00 (heure d'hiver)
      toDt: new Date("2026-03-28T19:00:00Z"), // samedi 20:00
      recurrenceType: "Week" as const,
      recurrenceDetail: 1,
      recurrenceRange: new Date("2026-04-30T21:59:59Z"),
      recurrenceRepeatsOn: [6, 7],
    };
    const evenement = await c().createScheduleEvent(base);
    expect(banc.mock.state.events.get(evenement.eventId)).toMatchObject({
      fromDt: "2026-03-28 18:00:00",
      toDt: "2026-03-28 20:00:00",
      recurrenceType: "Week",
      recurrenceRepeatsOn: "6,7",
      recurrenceRange: "2026-04-30 23:59:59",
    });

    // Après le passage à l'heure d'été : 18:00 Paris = 16:00 UTC.
    const modifie = await c().updateScheduleEvent(evenement.eventId, {
      ...base,
      fromDt: new Date("2026-04-04T16:00:00Z"),
      toDt: new Date("2026-04-04T18:00:00Z"),
      isPriority: 0,
    });
    // T21 : comme le vrai Xibo 4.5.6, le simulé ne renvoie plus l'événement
    // modifié (corps `[]`) : le client renvoie l'eventId envoyé, et l'heure
    // enregistrée se vérifie en relisant l'événement dans Xibo.
    expect(modifie.eventId).toBe(evenement.eventId);
    const relu = (await c().listScheduleEvents({ displayGroupIds: [groupe.displayGroupId] })).find(
      (e) => e.eventId === evenement.eventId,
    );
    expect(relu?.fromDt).toBe(new Date("2026-04-04T16:00:00Z").getTime() / 1000);
    expect(banc.mock.state.events.get(evenement.eventId)?.fromDt).toBe("2026-04-04 18:00:00");

    const lus = await c().getScheduleEvents({
      displayGroupIds: [groupe.displayGroupId],
      from: new Date("2026-04-01T00:00:00Z"),
      to: "2026-05-01 00:00:00",
    });
    expect(lus).toHaveLength(1);
    expect(await c().getScheduleEvents({ displayGroupIds: [groupe.displayGroupId], from: "2026-06-01 00:00:00", to: "2026-07-01 00:00:00" })).toEqual([]);

    await c().deleteScheduleRecurrence(evenement.eventId);
    expect(banc.mock.state.events.has(evenement.eventId)).toBe(false);
  });

  it("diffusion express ponctuelle puis suppression ; données invalides refusées", async () => {
    const { groupe, layout } = await preparerEcran();
    const express = await c().createScheduleEvent({
      eventTypeId: XIBO_EVENT_TYPE.layout,
      campaignId: layout.campaignId,
      displayGroupIds: [groupe.displayGroupId],
      isPriority: 10,
      fromDt: "2026-05-01 10:00:00",
      toDt: "2026-05-01 12:00:00",
    });
    await expect(c().deleteScheduleRecurrence(express.eventId)).rejects.toBeInstanceOf(XiboValidationError);
    await c().deleteScheduleEvent(express.eventId);
    await expect(c().deleteScheduleEvent(express.eventId)).rejects.toBeInstanceOf(XiboNotFoundError);

    const invalide = (await c()
      .createScheduleEvent({
        eventTypeId: XIBO_EVENT_TYPE.layout,
        campaignId: layout.campaignId,
        displayGroupIds: [groupe.displayGroupId],
        isPriority: 0,
        fromDt: "2026-05-01 12:00:00",
        toDt: "2026-05-01 10:00:00",
      })
      .catch((e: unknown) => e)) as XiboValidationError;
    expect(invalide).toBeInstanceOf(XiboValidationError);
    expect(invalide.property).toBe("toDt");
  });
});
