// Tests QA (T08c) : cas limites contre le Xibo simulé — version des réglages
// d'un élément (saisie refusée gardée) à travers déplacement, publication
// vers un écran hors ligne puis reconnecté, refus du worker ; raisons de refus
// lisibles ; publication « démarrée » ou non ; bornes exactes des dates
// (formulaire + garde, changements d'heure) ; colonne admin « Dernière
// publication » ; filtre `ids` des médias (isolation).
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { PERIOD_TOO_EARLY, PERIOD_TOO_LATE } from "@/server/auth/period-limits";
import { loadAdminOverview } from "@/server/admin/overview";
import { jobs, media, screenItems, screens } from "@/server/db/schema";
import {
  addScreenItem,
  discardScreenChanges,
  getPublicationState,
  getScreenContent,
  reorderScreenItems,
  requestPublish,
  updateScreenItem,
} from "@/server/publish";
import { parseParisInput, toParisInputValue } from "@/server/publish/period";
import { PUBLISH_MEDIA_NOT_READY, publicationState, readableRefusal, SCREEN_NOT_READY } from "@/server/publish/state";
import { assignScreen } from "@/server/screens/assignment";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench({ publishDownloadTimeoutMs: 400, publishPollMs: 20, screenshotWaitMs: 300 });
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const JARGON = /xibo|widget|playlist|\/api\/|\bHTTP\b|\b(?:500|502|503|404)\b|JobRefusedError/i;

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const screen = async (id: string) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;

async function runUntilDone(jobId: string, maxRuns = 12) {
  for (let i = 0; i < maxRuns; i++) {
    const current = await job(jobId);
    if (current.status === "succeeded" || current.status === "failed" || current.status === "waiting") return current;
    if (!(await runNextJob(b.deps, JOB_HANDLERS))) break;
  }
  return job(jobId);
}

async function prepareScreen1() {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, b.ids.screen1));
  const { job: j } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", {
    data,
    storageDir: b.deps.config.storageDir,
  });
  expect((await runUntilDone(j.id)).status).toBe("succeeded");
  return screen(b.ids.screen1);
}

async function makeMedia(clientId: string, name: string) {
  const s = b.mock.state;
  const xiboMediaId = nextId(s, "media");
  s.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: `tevee-media-${name}`,
    mediaType: "image",
    storedAs: `${xiboMediaId}.bin`,
    fileName: name,
    fileSize: 10,
    duration: 10,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: "image/png",
    bytes: new Uint8Array([1]),
  });
  const [row] = await b.handle.db
    .insert(media)
    .values({ clientId, name, type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId })
    .returning();
  return row!;
}

/** Même calcul que la page « Modifier un écran » (révision + valeurs visibles). */
async function versions(ctx: AccessContext, screenId: string): Promise<Map<string, string>> {
  const content = await getScreenContent(ctx, screenId, data);
  return new Map(
    content.items.map((i) => [
      i.id,
      [i.settingsUpdatedAt.toISOString(), i.durationSeconds ?? "", toParisInputValue(i.fromAt), toParisInputValue(i.toAt)].join("|"),
    ]),
  );
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

describe("QA T08c : saisie refusée gardée (version des réglages stable)", () => {
  it("déplacement, publication vers un écran hors ligne (en attente), reconnexion et fin réelle : version inchangée ; changement de période : nouvelle version pour CET élément seulement", async () => {
    const s1 = await prepareScreen1();
    const a = await addScreenItem(b.ctx.a, s1.id, { mediaId: (await makeMedia(b.ids.A, "a.png")).id, durationSeconds: 8 }, data);
    const c = await addScreenItem(b.ctx.a, s1.id, { mediaId: (await makeMedia(b.ids.A, "c.png")).id }, data);
    const v0 = await versions(b.ctx.a, s1.id);
    await tick();

    await reorderScreenItems(b.ctx.a, s1.id, [c.id, a.id], data);
    expect(await versions(b.ctx.a, s1.id)).toEqual(v0);

    // Écran hors ligne : la publication attend.
    const d = b.mock.state.displays.get(1)!;
    d.loggedIn = 0;
    d.lastAccessed = Math.floor(Date.now() / 1000) - 3600;
    const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
    const first = await runUntilDone(j.id);
    expect(first.status).toBe("waiting");
    expect(await versions(b.ctx.a, s1.id)).toEqual(v0);
    const waitingState = await getPublicationState(b.ctx.a, s1.id, data);
    expect(waitingState.started).toBe(true);

    // Reconnexion : la publication se termine pour de vrai.
    d.loggedIn = 1;
    d.lastAccessed = Math.floor(Date.now() / 1000);
    await b.handle.db.update(jobs).set({ status: "pending", runAfter: new Date(0) }).where(eq(jobs.id, j.id));
    expect((await runUntilDone(j.id, 20)).status).toBe("succeeded");
    expect((await screen(s1.id)).publishedAt).not.toBeNull();
    expect(await versions(b.ctx.a, s1.id)).toEqual(v0);

    await tick();
    await updateScreenItem(b.ctx.a, c.id, { toAt: new Date("2030-06-01T10:00:00+02:00") }, data);
    const v1 = await versions(b.ctx.a, s1.id);
    expect(v1.get(c.id)).not.toBe(v0.get(c.id));
    expect(v1.get(a.id)).toBe(v0.get(a.id));
  });

  it("publication refusée par le worker (média pas prêt) : version inchangée", async () => {
    const s1 = await prepareScreen1();
    const m = await makeMedia(b.ids.A, "a.png");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: m.id }, data);
    const v0 = await versions(b.ctx.a, s1.id);
    const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
    await b.handle.db.update(media).set({ xiboMediaId: null }).where(eq(media.id, m.id));
    expect((await runUntilDone(j.id)).status).toBe("failed");
    expect(await versions(b.ctx.a, s1.id)).toEqual(v0);
  });
});

describe("QA T08c : raisons de refus lisibles", () => {
  it("média redevenu « pas prêt » après la demande : message précis, sans jargon", async () => {
    const s1 = await prepareScreen1();
    const m = await makeMedia(b.ids.A, "Carte des desserts");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: m.id }, data);
    const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
    await b.handle.db.update(media).set({ xiboMediaId: null }).where(eq(media.id, m.id));
    expect((await runUntilDone(j.id)).status).toBe("failed");
    const state = await getPublicationState(b.ctx.a, s1.id, data);
    expect(state.message).toBe(PUBLISH_MEDIA_NOT_READY("Carte des desserts"));
    expect(state.message).not.toMatch(JARGON);
  });

  it("readableRefusal : refus connus seulement ; nom vide, texte tronqué ou jargon → null", () => {
    expect(readableRefusal(SCREEN_NOT_READY)).toBe(SCREEN_NOT_READY);
    expect(readableRefusal(PUBLISH_MEDIA_NOT_READY("x"))).toBe(PUBLISH_MEDIA_NOT_READY("x"));
    expect(readableRefusal(PUBLISH_MEDIA_NOT_READY(""))).toBeNull();
    expect(readableRefusal(PUBLISH_MEDIA_NOT_READY("x").slice(0, -1))).toBeNull();
    expect(readableRefusal("Erreur 500 sur /api/playlist/widget")).toBeNull();
    expect(readableRefusal(null)).toBeNull();
    expect(readableRefusal("")).toBeNull();
  });

  it("refus connu mais tâche pas en échec (en attente, à faire) : pas de message de refus", () => {
    const steps = [{ key: "sent", label: "Envoyée au serveur", status: "pending" as const }];
    const base = { id: "j", steps, createdAt: new Date(), finishedAt: null, error: SCREEN_NOT_READY };
    expect(publicationState({ ...base, status: "pending", startedAt: null }).message).not.toBe(SCREEN_NOT_READY);
    expect(publicationState({ ...base, status: "waiting", startedAt: new Date() }).message).not.toBe(SCREEN_NOT_READY);
  });
});

describe("QA T08c : publication « démarrée » (avertissement d'« Annuler »)", () => {
  const steps = [
    { key: "sent", label: "Envoyée au serveur", status: "succeeded" as const },
    { key: "downloaded", label: "Téléchargée par l'écran", status: "pending" as const },
    { key: "confirmed", label: "Affichage confirmé par capture", status: "pending" as const },
  ];
  const base = { id: "j", steps, createdAt: new Date(), finishedAt: null };
  it.each([
    ["à faire, jamais prise", "pending", null, false],
    ["à faire, startedAt absent", "pending", undefined, false],
    ["à faire après un essai", "pending", new Date(), true],
    ["en cours", "running", new Date(), true],
    ["en attente de l'écran", "waiting", new Date(), true],
  ] as const)("%s → started=%s", (_n, status, startedAt, expected) => {
    const s = publicationState({ ...base, status, startedAt });
    expect(s.started).toBe(expected);
    if (status === "pending") expect(s.steps.map((x) => x.state)).toEqual(["todo", "todo", "todo"]);
  });

  it("vraie demande pas encore prise par le worker : started=false ; après passage du worker : true", async () => {
    const s1 = await prepareScreen1();
    await addScreenItem(b.ctx.a, s1.id, { mediaId: (await makeMedia(b.ids.A, "a.png")).id }, data);
    const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
    let state = await getPublicationState(b.ctx.a, s1.id, data);
    expect(state.status).toBe("in_progress");
    expect(state.started).toBe(false);
    await runUntilDone(j.id);
    // Nouvelle demande sur la même tâche terminée → nouvelle tâche ou reprise : déjà prise ou non, jamais d'erreur.
    state = await getPublicationState(b.ctx.a, s1.id, data);
    expect(state.started).toBe(true);
  });
});

describe("QA T08c : bornes exactes des dates (formulaire + garde)", () => {
  const ok = (raw: string, label: "début" | "fin" = "fin") => {
    const r = parseParisInput(raw, label);
    if (!r.ok) throw new Error(`refusé : ${raw} → ${r.message}`);
    return r.date!;
  };
  const refused = (raw: string, label: "début" | "fin" = "fin") => {
    const r = parseParisInput(raw, label);
    if (r.ok) throw new Error(`accepté à tort : ${raw}`);
    return r.message;
  };

  it("31/12/2037 23:59 accepté (formulaire et garde) ; 01/01/2038 00:00 refusé avec le message « 31 décembre 2037 »", async () => {
    const s1 = await prepareScreen1();
    const m = await makeMedia(b.ids.A, "a.png");
    const last = ok("2037-12-31T23:59");
    expect(last.toISOString()).toBe("2037-12-31T22:59:00.000Z");
    expect(ok("2037-12-31T23:59:00").getTime()).toBe(last.getTime());
    const it1 = await addScreenItem(b.ctx.a, s1.id, { mediaId: m.id, toAt: last }, data);
    expect(toParisInputValue((await getScreenContent(b.ctx.a, s1.id, data)).items[0]!.toAt)).toBe("2037-12-31T23:59");
    expect(refused("2038-01-01T00:00")).toBe(PERIOD_TOO_LATE);
    expect(refused("2099-06-15T12:00", "début")).toBe(PERIOD_TOO_LATE);
    // Garde : dernière milliseconde du 31/12/2037 (Paris) acceptée, minuit refusé.
    await updateScreenItem(b.ctx.a, it1.id, { toAt: new Date("2037-12-31T23:59:59.999+01:00") }, data);
    await expect(updateScreenItem(b.ctx.a, it1.id, { toAt: new Date("2037-12-31T23:00:00.000Z") }, data)).rejects.toThrow(PERIOD_TOO_LATE);
    // Instant UTC encore en 2037 mais déjà en 2038 à Paris : refusé.
    await expect(updateScreenItem(b.ctx.a, it1.id, { toAt: new Date("2037-12-31T23:30:00.000Z") }, data)).rejects.toThrow(PERIOD_TOO_LATE);
  });

  it("01/01/2000 00:00 accepté ; 31/12/1999 23:59 refusé ; garde à la milliseconde près (heure de Paris)", async () => {
    const s1 = await prepareScreen1();
    const m = await makeMedia(b.ids.A, "a.png");
    const first = ok("2000-01-01T00:00", "début");
    expect(first.toISOString()).toBe("1999-12-31T23:00:00.000Z");
    const it1 = await addScreenItem(b.ctx.a, s1.id, { mediaId: m.id, fromAt: first }, data);
    expect(refused("1999-12-31T23:59", "début")).toMatch(/à partir du 1er janvier 2000/);
    expect(refused("1970-01-01T01:00", "début")).toMatch(/1er janvier 2000/);
    expect(refused("0026-05-01T10:00", "début")).toMatch(/1er janvier 2000/);
    await expect(
      updateScreenItem(b.ctx.a, it1.id, { fromAt: new Date(first.getTime() - 1) }, data),
    ).rejects.toThrow(PERIOD_TOO_EARLY);
    // Instant déjà en 2000 à Paris mais encore en 1999 en UTC : accepté.
    await updateScreenItem(b.ctx.a, it1.id, { fromAt: new Date("1999-12-31T23:30:00.000Z") }, data);
  });

  it("dates inexistantes : message « n'existe pas » sans citer 2000/2037 ; 29 février bissextile accepté", () => {
    for (const [raw, expected] of [
      ["2026-02-30T10:00", "le 30/02/2026 à 10:00 n'existe pas"],
      ["2027-02-29T08:15", "le 29/02/2027 à 08:15 n'existe pas"],
      ["2026-04-31T00:00", "le 31/04/2026 à 00:00 n'existe pas"],
      ["2026-13-01T00:00", "le 01/13/2026 à 00:00 n'existe pas"],
      ["2026-06-10T24:00", "le 10/06/2026 à 24:00 n'existe pas"],
    ] as const) {
      const message = refused(raw);
      expect(message).toContain(expected);
      expect(message).not.toMatch(/2000|2037/);
    }
    expect(ok("2028-02-29T12:00").toISOString()).toBe("2028-02-29T11:00:00.000Z");
    // Saisies illisibles : message générique.
    for (const raw of ["demain", "2026-06-10", "2026-06-10T10:00:30", "20260-06-10T10:00"]) {
      expect(refused(raw)).toMatch(/n'est pas valide/);
    }
    expect(parseParisInput("   ", "fin")).toEqual({ ok: true, date: null });
  });

  it("changements d'heure : mars (heure sautée) inchangé, octobre (heure répétée) = première (heure d'été), minuit", () => {
    expect(refused("2026-03-29T02:30", "début")).toBe(
      "Le 29/03/2026 à 02:30 n'existe pas à Paris (passage à l'heure d'été, les horloges sautent de 02:00 à 03:00)\u00a0: choisissez 03:00 ou plus tard pour le début de la période.",
    );
    expect(refused("2037-03-29T02:00")).toMatch(/n'existe pas à Paris/);
    expect(ok("2026-03-29T03:00").toISOString()).toBe("2026-03-29T01:00:00.000Z");
    expect(ok("2026-03-29T01:59").toISOString()).toBe("2026-03-29T00:59:00.000Z");
    expect(ok("2026-10-25T02:30").toISOString()).toBe("2026-10-25T00:30:00.000Z");
    expect(ok("2026-10-25T03:00").toISOString()).toBe("2026-10-25T02:00:00.000Z");
    expect(ok("2026-12-31T00:00").toISOString()).toBe("2026-12-30T23:00:00.000Z");
    expect(ok("2037-10-25T02:30").toISOString()).toBe("2037-10-25T00:30:00.000Z");
  });
});

describe("QA T08c : colonne admin « Dernière publication »", () => {
  it("la plus récente des écrans du client ; « Jamais » (null) sinon ; écran réattribué : remis à null ; refusée au client et à l'admin dans l'espace d'un client", async () => {
    const s1 = await prepareScreen1();
    await addScreenItem(b.ctx.a, s1.id, { mediaId: (await makeMedia(b.ids.A, "a.png")).id }, data);
    const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
    expect((await runUntilDone(j.id)).status).toBe("succeeded");
    const published = (await screen(s1.id)).publishedAt!;
    const older = new Date("2026-10-25T00:30:00.000Z");
    await b.handle.db.update(screens).set({ publishedAt: older }).where(eq(screens.id, b.ids.screen3));

    let overview = await loadAdminOverview(b.ctx.admin, new Date(), { data });
    const row = (id: string) => overview.clients.find((c) => c.id === id)!;
    expect(row(b.ids.A).lastPublishedAt!.getTime()).toBe(published.getTime());
    expect(row(b.ids.B).lastPublishedAt).toBeNull();

    // Écran publié par A réattribué à B : B ne doit pas hériter de la date de A.
    await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, s1.id));
    const { job: reassign } = await assignScreen(b.ctx.admin, s1.id, b.ids.B, "Vitrine B", {
      data,
      storageDir: b.deps.config.storageDir,
    });
    await runUntilDone(reassign.id);
    overview = await loadAdminOverview(b.ctx.admin, new Date(), { data });
    expect(row(b.ids.B).lastPublishedAt).toBeNull();
    expect(row(b.ids.A).lastPublishedAt!.getTime()).toBe(older.getTime());

    await expect(loadAdminOverview(b.ctx.a, new Date(), { data })).rejects.toThrow();
    await expect(loadAdminOverview({ ...b.ctx.admin, actingAsClientId: b.ids.A }, new Date(), { data })).rejects.toThrow();
  });
});

describe("QA T08c : filtre `ids` des médias (isolation)", () => {
  it("seulement des identifiants d'un autre client → rien ; admin dans l'espace de A → médias de B ignorés ; doublons ; identifiant mal formé refusé", async () => {
    const mineA = await makeMedia(b.ids.A, "a.png");
    const secretB = await makeMedia(b.ids.B, "secret.png");
    expect(await data.media.list(b.ctx.a, { ids: [secretB.id] })).toEqual([]);
    const inSpace = { ...b.ctx.admin, actingAsClientId: b.ids.A };
    expect((await data.media.list(inSpace, { ids: [mineA.id, secretB.id] })).map((m) => m.id)).toEqual([mineA.id]);
    expect((await data.media.list(b.ctx.a, { ids: [mineA.id, mineA.id] })).map((m) => m.id)).toEqual([mineA.id]);
    // Combiné avec la recherche : les deux filtres s'appliquent.
    expect(await data.media.list(b.ctx.a, { ids: [mineA.id], search: "zzz" })).toEqual([]);
    // Texte piège : requête paramétrée, rien de lu ; identifiant vide ou avec caractère de contrôle : refusé.
    expect(await data.media.list(b.ctx.a, { ids: ["x' OR 1=1 --"] })).toEqual([]);
    await expect(data.media.list(b.ctx.a, { ids: [""] })).rejects.toThrow();
    await expect(data.media.list(b.ctx.a, { ids: [mineA.id, "a\u0000b"] })).rejects.toThrow();
  });

  it("écran d'un autre client : getScreenContent refusé (client et admin dans l'espace de B)", async () => {
    const s1 = await prepareScreen1();
    await addScreenItem(b.ctx.a, s1.id, { mediaId: (await makeMedia(b.ids.A, "a.png")).id }, data);
    await expect(getScreenContent(b.ctx.b, s1.id, data)).rejects.toThrow();
    await expect(getScreenContent({ ...b.ctx.admin, actingAsClientId: b.ids.B }, s1.id, data)).rejects.toThrow();
    const inA = await getScreenContent({ ...b.ctx.admin, actingAsClientId: b.ids.A }, s1.id, data);
    expect(inA.items.map((i) => i.mediaName)).toEqual(["a.png"]);
  });

  it("écran sans élément : aucun média lu, contenu vide", async () => {
    const s1 = await prepareScreen1();
    await makeMedia(b.ids.A, "pas utilisé.png");
    const content = await getScreenContent(b.ctx.a, s1.id, data);
    expect(content.items).toEqual([]);
  });
});

describe("QA T08c : « Annuler » réécrit la version (saisie oubliée, voulu)", () => {
  it("après publication, modification puis « Annuler » : nouvelle version pour l'élément remis", async () => {
    const s1 = await prepareScreen1();
    const a = await addScreenItem(b.ctx.a, s1.id, { mediaId: (await makeMedia(b.ids.A, "a.png")).id, durationSeconds: 8 }, data);
    const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
    expect((await runUntilDone(j.id)).status).toBe("succeeded");
    await tick();
    await updateScreenItem(b.ctx.a, a.id, { durationSeconds: 20 }, data);
    const v1 = await versions(b.ctx.a, s1.id);
    await tick();
    await discardScreenChanges(b.ctx.a, s1.id, data);
    const v2 = await versions(b.ctx.a, s1.id);
    expect(v2.get(a.id)).not.toBe(v1.get(a.id));
    expect((await b.handle.db.select().from(screenItems).where(eq(screenItems.id, a.id)))[0]!.durationSeconds).toBe(8);
  });
});
