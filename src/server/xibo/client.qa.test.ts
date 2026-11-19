// Tests QA (T02) : envoi de fichiers, dates autour des changements d'heure,
// doublons quand une création dépasse le délai, parcours complet contre le mock.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { parisDateToEpoch } from "../../../mock-xibo/state";
import { XIBO_EVENT_TYPE } from "./client";
import { formatXiboDate } from "./dates";
import {
  XiboError,
  XiboTimeoutError,
  XiboUnavailableError,
  XiboUnexpectedResponseError,
  XiboValidationError,
} from "./errors";
import { attendre, demarrerBanc, imageDeTest, PNG_1PX, portFerme, type Banc } from "./test-utils";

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
const epoch = (iso: string) => new Date(iso).getTime() / 1000;

async function erreurDe(promesse: Promise<unknown>): Promise<XiboError> {
  try {
    await promesse;
  } catch (e) {
    return e as XiboError;
  }
  throw new Error("Une erreur était attendue, l'appel a réussi.");
}

async function preparerEcran(displayId = 1) {
  const dossier = await c().createFolder({ text: `Client QA ${displayId}` });
  const groupe = await c().createDisplayGroup({ displayGroup: `Écran QA ${displayId}`, folderId: dossier.id });
  await c().assignDisplaysToGroup(groupe.displayGroupId, [displayId]);
  const playlist = await c().createPlaylist({ name: `Playlist QA ${displayId}`, folderId: dossier.id });
  const layout = await c().createFullscreenLayout({ id: playlist.playlistId, type: "playlist" });
  return { dossier, groupe, playlist, layout };
}

describe("QA envoi de fichiers (POST /library)", () => {
  it("fichier vide : XiboValidationError qui nomme le fichier, aucun média créé", async () => {
    const erreur = await erreurDe(c().uploadMedia({ file: new Blob([], { type: "image/png" }), fileName: "vide.png" }));
    expect(erreur).toBeInstanceOf(XiboValidationError);
    expect(erreur.message).toContain("vide.png");
    expect(erreur.xiboMessage).toBeTruthy();
    expect(banc.mock.state.media.size).toBe(0);
  });

  it("nom avec accents, espaces, parenthèses et apostrophe : conservé tel quel", async () => {
    const nom = "Promo été 2026 – vitrine (n°1) l'Œuf.png";
    const media = await c().uploadMedia({ file: imageDeTest(), fileName: nom });
    expect(media.name).toBe(nom);
    const stocke = banc.mock.state.media.get(media.mediaId);
    expect(stocke?.fileName).toBe(nom);
    expect(stocke?.fileSize).toBe(PNG_1PX.length);
    expect((await c().listMedia({ media: "été 2026" })).map((m) => m.mediaId)).toEqual([media.mediaId]);
  });

  it("nom contenant des guillemets : l'envoi multipart reste valide", async () => {
    const nom = 'Affiche "soldes".png';
    const media = await c().uploadMedia({ file: imageDeTest(), fileName: nom, name: "Soldes d'été" });
    expect(media.name).toBe("Soldes d'été");
    expect(banc.mock.state.media.get(media.mediaId)?.fileName).toBe(nom);
  });

  it.each(["document.pdf", "virus.exe", "sans-extension"])("type refusé (%s) : XiboValidationError lisible", async (nom) => {
    const erreur = await erreurDe(c().uploadMedia({ file: new Blob(["contenu"]), fileName: nom }));
    expect(erreur).toBeInstanceOf(XiboValidationError);
    expect(erreur.status).toBe(200);
    expect(erreur.message).toContain(nom);
    expect(banc.mock.state.media.size).toBe(0);
  });

  it.each([
    ["files[0].error", JSON.stringify({ files: [{ name: "a.png", error: "File too large" }] }), XiboValidationError],
    ["files vide", JSON.stringify({ files: [] }), XiboUnexpectedResponseError],
    ["objet vide", "{}", XiboUnexpectedResponseError],
    ["mediaId absent", JSON.stringify({ files: [{ name: "a.png" }] }), XiboUnexpectedResponseError],
    ["mediaId non numérique", JSON.stringify({ files: [{ name: "a.png", mediaId: "abc" }] }), XiboUnexpectedResponseError],
    ["corps vide", "", XiboUnexpectedResponseError],
  ])("réponse 200 anormale (%s) : erreur typée", async (_cas, body, Classe) => {
    banc.mock.control({ type: "http", path: "/api/library", method: "POST", body, contentType: "application/json", times: 1 });
    await expect(c().uploadMedia({ file: imageDeTest(), fileName: "a.png" })).rejects.toBeInstanceOf(Classe);
  });

  it("token expiré au moment de l'envoi : renouvelé, fichier envoyé une seule fois et complet", async () => {
    await c().getAbout();
    banc.mock.control({ type: "expireTokens" });
    const media = await c().uploadMedia({ file: imageDeTest(), fileName: "apres-401.png" });
    expect(banc.mock.state.media.size).toBe(1);
    expect(banc.mock.state.media.get(media.mediaId)?.fileSize).toBe(PNG_1PX.length);
  });

  it("connexion coupée après envoi (décision 1) : pas de nouvel envoi, erreur « résultat incertain »", async () => {
    // Le client ne peut pas savoir si Xibo a traité le fichier : il ne le renvoie pas.
    banc.mock.control({ type: "http", path: "/api/library", method: "POST", network: true, times: 1 });
    const erreur = await erreurDe(banc.nouveauClient({ retries: 1 }).uploadMedia({ file: imageDeTest(), fileName: "retry.png" }));
    expect(erreur).toBeInstanceOf(XiboUnavailableError);
    expect(erreur.resultatIncertain).toBe(true);
    expect(erreur.message).toMatch(/peut-être été faite/);
    expect(banc.calls("/api/library", "POST")).toBe(1);
    expect(banc.mock.state.media.size).toBe(0);
  });

  it("Xibo injoignable (connexion refusée) : l'envoi est retenté, le fichier part complet une seule fois", async () => {
    let tentatives = 0;
    const port = await portFerme();
    const fetchPortFerme: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/api/library") && tentatives++ === 0) {
        return fetch(url.replace(/:\d+\//, `:${port}/`), init); // port fermé : ECONNREFUSED avant envoi
      }
      return fetch(input, init);
    };
    const media = await banc.nouveauClient({ retries: 1, fetch: fetchPortFerme }).uploadMedia({ file: imageDeTest(), fileName: "retry.png" });
    expect(tentatives).toBe(2);
    expect(banc.mock.state.media.size).toBe(1);
    expect(banc.mock.state.media.get(media.mediaId)?.fileSize).toBe(PNG_1PX.length);
  });
});

describe("QA dates autour des changements d'heure (Europe/Paris)", () => {
  it("29/03/2026 02:30 (heure qui n'existe pas) en texte : transmise telle quelle, lue par le mock comme 03:30 heure d'été", async () => {
    expect(formatXiboDate("2026-03-29 02:30:00")).toBe("2026-03-29 02:30:00");
    // Comme PHP : l'heure inexistante est décalée vers l'avant (01:30 UTC = 03:30 CEST).
    expect(parisDateToEpoch("2026-03-29 02:30:00")).toBe(epoch("2026-03-29T01:30:00Z"));
  });

  it("aucun objet Date ne peut produire une heure inexistante le 29/03/2026", () => {
    for (let minutes = 0; minutes <= 180; minutes += 15) {
      const d = new Date(Date.UTC(2026, 2, 29, 0, minutes));
      expect(formatXiboDate(d)).not.toMatch(/^2026-03-29 02:/);
    }
  });

  it("25/10/2026 02:30 (heure ambiguë) : les deux instants donnent le même texte ; le mock retient la 2e occurrence (heure d'hiver)", () => {
    const premiere = new Date("2026-10-25T00:30:00Z"); // 02:30 CEST
    const seconde = new Date("2026-10-25T01:30:00Z"); // 02:30 CET
    expect(formatXiboDate(premiere)).toBe("2026-10-25 02:30:00");
    expect(formatXiboDate(seconde)).toBe("2026-10-25 02:30:00");
    // Constat : la 1re occurrence est décalée d'une heure une fois relue (comportement réel de Xibo à vérifier).
    expect(parisDateToEpoch("2026-10-25 02:30:00")).toBe(seconde.getTime() / 1000);
  });

  it("événement qui traverse le passage à l'heure d'été (00:00 → 05:00 le 29/03) : durée réelle de 4 h conservée", async () => {
    const { groupe, layout } = await preparerEcran();
    const fromDt = new Date("2026-03-28T23:00:00Z"); // 29/03 00:00 CET
    const toDt = new Date("2026-03-29T03:00:00Z"); // 29/03 05:00 CEST
    const ev = await c().createScheduleEvent({
      eventTypeId: XIBO_EVENT_TYPE.layout,
      campaignId: layout.campaignId,
      displayGroupIds: [groupe.displayGroupId],
      isPriority: 1,
      fromDt,
      toDt,
    });
    expect(banc.mock.state.events.get(ev.eventId)).toMatchObject({ fromDt: "2026-03-29 00:00:00", toDt: "2026-03-29 05:00:00" });
    expect(ev.fromDt).toBe(fromDt.getTime() / 1000);
    expect(ev.toDt).toBe(toDt.getTime() / 1000);
    expect(((ev.toDt as number) - (ev.fromDt as number)) / 3600).toBe(4);
  });

  it("événement qui traverse le passage à l'heure d'hiver (00:00 → 05:00 le 25/10) : durée réelle de 6 h conservée", async () => {
    const { groupe, layout } = await preparerEcran();
    const fromDt = new Date("2026-10-24T22:00:00Z"); // 25/10 00:00 CEST
    const toDt = new Date("2026-10-25T04:00:00Z"); // 25/10 05:00 CET
    const ev = await c().createScheduleEvent({
      eventTypeId: XIBO_EVENT_TYPE.layout,
      campaignId: layout.campaignId,
      displayGroupIds: [groupe.displayGroupId],
      isPriority: 1,
      fromDt,
      toDt,
    });
    expect(ev.fromDt).toBe(fromDt.getTime() / 1000);
    expect(ev.toDt).toBe(toDt.getTime() / 1000);
    expect(((ev.toDt as number) - (ev.fromDt as number)) / 3600).toBe(6);
  });

  it("constat : un créneau entièrement dans l'heure répétée (02:30 CEST → 02:15 CET, 45 min réelles) est refusé par une erreur typée", async () => {
    const { groupe, layout } = await preparerEcran();
    const erreur = await erreurDe(
      c().createScheduleEvent({
        eventTypeId: XIBO_EVENT_TYPE.layout,
        campaignId: layout.campaignId,
        displayGroupIds: [groupe.displayGroupId],
        isPriority: 1,
        fromDt: new Date("2026-10-25T00:30:00Z"),
        toDt: new Date("2026-10-25T01:15:00Z"),
      }),
    );
    expect(erreur).toBeInstanceOf(XiboValidationError);
    expect(erreur.property).toBe("toDt");
  });

  it("minuit et réveillon : 31/12 23:00 UTC → 2027-01-01 00:00:00", () => {
    expect(formatXiboDate(new Date("2026-12-31T23:00:00Z"))).toBe("2027-01-01 00:00:00");
    expect(formatXiboDate(new Date("2026-06-30T22:00:00Z"))).toBe("2026-07-01 00:00:00");
  });

  it("période d'un widget sur la nuit du changement d'heure d'été : relue à l'identique", async () => {
    const { playlist } = await preparerEcran();
    const media = await c().uploadMedia({ file: imageDeTest(), fileName: "nuit.png" });
    const pl = await c().assignMediaToPlaylist(playlist.playlistId, { mediaIds: [media.mediaId] });
    const widgetId = (pl as { widgets: { widgetId: number }[] }).widgets[0].widgetId;
    const w = await c().setWidgetExpiry(widgetId, {
      fromDt: new Date("2026-03-29T00:30:00Z"),
      toDt: new Date("2026-03-29T01:30:00Z"),
    });
    expect(banc.mock.state.widgets.get(widgetId)).toMatchObject({ fromDt: "2026-03-29 01:30:00", toDt: "2026-03-29 03:30:00" });
    expect(w.fromDt).toBe(epoch("2026-03-29T00:30:00Z"));
    expect(w.toDt).toBe(epoch("2026-03-29T01:30:00Z"));
  });

  it.each(["2026-02-30 10:00:00", "2026-13-01 00:00:00", "2026-01-01 24:00:00", "2026-01-01 10:60:00", "0000-00-00 00:00:00"])(
    "date texte au bon format mais impossible (%s) : refusée avant l'envoi",
    (valeur) => {
      expect(() => formatXiboDate(valeur)).toThrow(XiboValidationError);
    },
  );
});

describe("QA doublons : création exécutée par Xibo mais réponse perdue", () => {
  async function contexteEvenement() {
    const { groupe, layout } = await preparerEcran();
    return {
      eventTypeId: XIBO_EVENT_TYPE.layout,
      campaignId: layout.campaignId,
      displayGroupIds: [groupe.displayGroupId],
      isPriority: 10,
      fromDt: "2026-05-01 10:00:00",
      toDt: "2026-05-01 12:00:00",
    };
  }

  it("décision 1 — POST /schedule qui dépasse le délai, retries=1 : pas de nouvel essai, pas de doublon, erreur incertaine", async () => {
    const entree = await contexteEvenement();
    banc.mock.control({ type: "http", path: "/api/schedule", method: "POST", afterHandler: true, delayMs: 400, times: 1 });
    const client = banc.nouveauClient({ timeoutMs: 150, retries: 1 });
    const erreur = await erreurDe(client.createScheduleEvent(entree));
    expect(erreur).toBeInstanceOf(XiboTimeoutError);
    expect(erreur.resultatIncertain).toBe(true);
    expect(banc.calls("/api/schedule", "POST")).toBe(1);
    expect(banc.mock.state.events.size).toBe(1);
  });

  it("décision 1 — POST /schedule qui dépasse le délai, retries=0 : erreur marquée incertaine (l'événement existe dans Xibo)", async () => {
    const entree = await contexteEvenement();
    banc.mock.control({ type: "http", path: "/api/schedule", method: "POST", afterHandler: true, delayMs: 400, times: 1 });
    const erreur = await erreurDe(banc.nouveauClient({ timeoutMs: 150, retries: 0 }).createScheduleEvent(entree));
    expect(erreur).toBeInstanceOf(XiboTimeoutError);
    expect(erreur.resultatIncertain).toBe(true);
    expect(erreur.message).toMatch(/vérifier avant de recommencer/);
    expect(banc.mock.state.events.size).toBe(1); // le job devra réconcilier avant de recréer
  });

  it("décision 1 — POST /library exécuté puis 500 : pas de nouvel envoi, pas de média en double", async () => {
    banc.mock.control({ type: "http", path: "/api/library", method: "POST", afterHandler: true, status: 500, times: 1 });
    const erreur = await erreurDe(banc.nouveauClient({ retries: 1 }).uploadMedia({ file: imageDeTest(), fileName: "double.png" }));
    expect(erreur).toBeInstanceOf(XiboUnavailableError);
    expect(erreur.resultatIncertain).toBe(true);
    expect(banc.calls("/api/library", "POST")).toBe(1);
    expect(banc.mock.state.media.size).toBe(1);
  });

  it("décision 1 — POST /displaygroup exécuté puis coupure : pas de nouvel essai, erreur incertaine (et non un faux 409)", async () => {
    banc.mock.control({ type: "http", path: "/api/displaygroup", method: "POST", afterHandler: true, network: true, times: 1 });
    const erreur = await erreurDe(banc.nouveauClient({ retries: 1 }).createDisplayGroup({ displayGroup: "Groupe unique" }));
    expect(erreur).toBeInstanceOf(XiboUnavailableError);
    expect(erreur.resultatIncertain).toBe(true);
    expect(banc.calls("/api/displaygroup", "POST")).toBe(1);
    expect([...banc.mock.state.displayGroups.values()].filter((g) => g.displayGroup === "Groupe unique")).toHaveLength(1);
  });

  it("PUT (idempotent) exécuté puis coupure : le retry ne crée rien de plus", async () => {
    const { playlist } = await preparerEcran();
    const media = await c().uploadMedia({ file: imageDeTest(), fileName: "p.png" });
    const pl = await c().assignMediaToPlaylist(playlist.playlistId, { mediaIds: [media.mediaId] });
    const widgetId = (pl as { widgets: { widgetId: number }[] }).widgets[0].widgetId;
    banc.mock.control({ type: "http", path: `/api/playlist/widget/${widgetId}`, method: "PUT", afterHandler: true, network: true, times: 1 });
    await banc.nouveauClient({ retries: 1 }).editWidget(widgetId, { duration: 12, useDuration: true });
    expect(banc.mock.state.widgets.size).toBe(1);
    expect(banc.mock.state.widgets.get(widgetId)?.duration).toBe(12);
  });
});

describe("QA parcours complet contre le Xibo simulé, avec pannes", () => {
  it("préparer un écran, envoyer un média, publier la playlist, planifier, avec token expiré et 503 en cours de route", async () => {
    const client = banc.nouveauClient({ retries: 2, retryBaseDelayMs: 5 });
    const always = (await client.listDayParts()).find((d) => d.isAlways === 1)!.dayPartId;
    const dossier = await client.createFolder({ text: "Boulangerie Dupont" });
    banc.mock.control({ type: "expireTokens" });
    const groupe = await client.createDisplayGroup({ displayGroup: "Vitrine Dupont", folderId: dossier.id });
    await client.assignDisplaysToGroup(groupe.displayGroupId, [1]);
    // Décision 1 : un 503 n'est rejoué que sur une lecture (GET), pas sur une création.
    banc.mock.control({ type: "http", path: "/api/daypart", method: "GET", status: 503, times: 1 });
    expect((await client.listDayParts()).length).toBe(2);
    const playlist = await client.createPlaylist({ name: "Vitrine Dupont", folderId: dossier.id });
    const layout = await client.createFullscreenLayout({ id: playlist.playlistId, type: "playlist" });
    await client.publishLayout(layout.layoutId);
    await client.createScheduleEvent({
      eventTypeId: XIBO_EVENT_TYPE.layout,
      campaignId: layout.campaignId,
      displayGroupIds: [groupe.displayGroupId],
      isPriority: 0,
      dayPartId: always,
    });
    const media = await client.uploadMedia({ file: imageDeTest(), fileName: "croissant été.png", folderId: dossier.id });
    await client.assignMediaToPlaylist(playlist.playlistId, { mediaIds: [media.mediaId], duration: 8, useDuration: true });
    await client.collectNow(groupe.displayGroupId);
    await attendre(async () => (await client.listDisplays({ displayId: 1 }))[0].mediaInventoryStatus === 1);
    await client.requestScreenshot(1);
    await attendre(async () => {
      try {
        await client.getScreenshot(1);
        return true;
      } catch {
        return false;
      }
    });
    expect([...banc.mock.state.playlists.values()].filter((p) => p.name === "Vitrine Dupont")).toHaveLength(1);
    expect(banc.mock.state.events.size).toBe(1);
  });

  it("écran hors ligne : collectNow accepté mais l'écran reste « pas à jour », capture jamais disponible", async () => {
    banc.mock.control({ type: "displayOffline", displayId: 1 });
    const { groupe } = await preparerEcran(1);
    await c().collectNow(groupe.displayGroupId);
    await c().requestScreenshot(1);
    await new Promise((r) => setTimeout(r, 120));
    const [ecran] = await c().listDisplays({ displayId: 1 });
    expect(ecran.loggedIn).toBe(0);
    await expect(c().getScreenshot(1)).rejects.toBeInstanceOf(XiboError);
  });

  it("Xibo totalement indisponible pendant le parcours : erreur typée dès la 1re étape", async () => {
    banc.mock.control({ type: "http", path: "/api/*", status: 502 });
    await expect(banc.nouveauClient({ retries: 1 }).createFolder({ text: "X" })).rejects.toBeInstanceOf(XiboUnavailableError);
  });
});
