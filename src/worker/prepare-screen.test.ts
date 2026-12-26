// T06a : attribution d'un écran et job « prepare_screen » contre le Xibo
// simulé — préparation complète, idempotence sous pannes injectées,
// réattribution, libération, écran hors ligne, isolation des clients.
import { mkdir, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MockFault } from "../../mock-xibo/server";
import { AccessDeniedError, createDataAccess, NotFoundError, ValidationError, type DataAccess } from "@/server/auth";
import { alerts, clients, jobs, screenItems, media, screens } from "@/server/db/schema";
import { assignScreen, unassignScreen } from "@/server/screens/assignment";
import { clientFolderName, XIBO_EVENT_TYPE } from "@/server/xibo";
import { JOB_HANDLERS } from "./jobs/handlers";
import { PREPARATION_BLOCKED, PREPARE_SCREEN_ALERT, screenObjectName } from "./jobs/prepare-screen";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench();
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const screen = async (id: string) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;
const opts = () => ({ data, storageDir: b.deps.config.storageDir });

/** Exécute les jobs jusqu'à ce que celui-ci soit terminé (réussi ou en échec). */
async function runUntilDone(jobId: string, maxRuns = 8) {
  for (let i = 0; i < maxRuns; i++) {
    const current = await job(jobId);
    if (current.status === "succeeded" || current.status === "failed") return current;
    if (!(await runNextJob(b.deps, JOB_HANDLERS))) break;
  }
  return job(jobId);
}

/** Écran « détecté, pas encore attribué ». */
async function makeUnassigned(screenId: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
}

/** Ce que contient le Xibo simulé pour un écran (pour compter les doublons). */
function xiboFor(screenId: string) {
  const s = b.mock.state;
  const name = screenObjectName(screenId);
  const groups = [...s.displayGroups.values()].filter((g) => g.displayGroup === name);
  const playlists = [...s.playlists.values()].filter((p) => p.name === name);
  const playlistIds = playlists.map((p) => p.playlistId);
  const layouts = [...s.layouts.values()].filter((l) => l.sourceType === "playlist" && playlistIds.includes(l.sourceId));
  const groupIds = groups.map((g) => g.displayGroupId);
  const events = [...s.events.values()].filter((e) => e.displayGroupIds.some((g) => groupIds.includes(g)));
  const widgets = [...s.widgets.values()].filter((w) => playlistIds.includes(w.playlistId));
  return { groups, playlists, layouts, events, widgets };
}

const foldersNamed = (name: string) => [...b.mock.state.folders.values()].filter((f) => f.text === name);
const collectNowCalls = (displayGroupId: number) =>
  b.mock.requests().filter((r) => r.path === `/api/displaygroup/${displayGroupId}/action/collectNow`).length;
const xiboWrites = () => b.mock.requests().filter((r) => r.method !== "GET" && !r.path.startsWith("/api/authorize")).length;

/** Attribue l'écran 1 (en ligne) au client A et exécute la préparation. */
async function prepareScreen1ForA() {
  await makeUnassigned(b.ids.screen1);
  const { job: j } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", opts());
  const done = await runUntilDone(j.id);
  expect(done.status).toBe("succeeded");
  return screen(b.ids.screen1);
}

/** Événement « à la main » (non enregistré en base) sur le display group d'un écran. */
async function strayEvent(displayGroupIds: number[], campaignId: number) {
  return b.xibo.createScheduleEvent({
    eventTypeId: XIBO_EVENT_TYPE.layout,
    campaignId,
    displayGroupIds,
    isPriority: 1,
    fromDt: "2026-12-01 08:00:00",
    toDt: "2026-12-01 20:00:00",
  });
}

describe("attribution d'un écran non attribué", () => {
  it("prépare tout dans Xibo, enregistre les ids, collectNow, job réussi", async () => {
    await makeUnassigned(b.ids.screen1);
    const { job: created, screen: assigned } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "  Vitrine  ", opts());
    expect(assigned).toMatchObject({ clientId: b.ids.A, name: "Vitrine" });
    expect(created).toMatchObject({
      type: "prepare_screen",
      clientId: b.ids.A,
      createdByRole: "admin",
      status: "pending",
      payload: { screenId: b.ids.screen1 },
    });

    const done = await runUntilDone(created.id);
    expect(done).toMatchObject({ status: "succeeded", error: null, attempts: 0 });
    expect(done.steps.map((s) => [s.key, s.status])).toEqual([
      ["folder", "succeeded"],
      ["displayGroup", "succeeded"],
      ["playlist", "succeeded"],
      ["layout", "succeeded"],
      ["schedule", "succeeded"],
      ["save", "succeeded"],
      ["collect", "succeeded"],
    ]);

    const [folder] = foldersNamed(clientFolderName(b.ids.A));
    expect(folder).toBeDefined();
    const x = xiboFor(b.ids.screen1);
    expect(x.groups).toHaveLength(1);
    expect(x.playlists).toHaveLength(1);
    expect(x.layouts).toHaveLength(1);
    expect(x.events).toHaveLength(1);
    const [group] = x.groups;
    const [playlist] = x.playlists;
    const [layout] = x.layouts;
    const [event] = x.events;
    expect(group).toMatchObject({ displayIds: [1], folderId: folder!.id, isDisplaySpecific: 0 });
    expect(playlist!.folderId).toBe(folder!.id);
    expect(layout).toMatchObject({ publishedStatusId: 1 });
    expect(event).toMatchObject({
      eventTypeId: XIBO_EVENT_TYPE.layout,
      campaignId: layout!.campaignId,
      displayGroupIds: [group!.displayGroupId],
      dayPartId: 2, // « Always » dans le mock
      isPriority: 0,
      fromDt: null,
    });

    expect(await screen(b.ids.screen1)).toMatchObject({
      xiboFolderId: folder!.id,
      xiboDisplayGroupId: group!.displayGroupId,
      xiboPlaylistId: playlist!.playlistId,
      xiboLayoutId: layout!.layoutId,
      xiboCampaignId: layout!.campaignId,
    });
    expect(collectNowCalls(group!.displayGroupId)).toBe(1);
  });

  it("deux écrans du même client partagent le même dossier Xibo", async () => {
    await prepareScreen1ForA();
    await makeUnassigned(b.ids.screen3);
    const { job: j } = await assignScreen(b.ctx.admin, b.ids.screen3, b.ids.A, "Caisse", opts());
    expect((await runUntilDone(j.id)).status).toBe("succeeded");
    expect(foldersNamed(clientFolderName(b.ids.A))).toHaveLength(1);
    expect(xiboFor(b.ids.screen3).groups).toHaveLength(1);
  });

  it("écran hors ligne : préparation faite dans le CMS, collectNow sauté avec une note", async () => {
    await makeUnassigned(b.ids.screen2); // écran 2 du mock : hors ligne
    const { job: j } = await assignScreen(b.ctx.admin, b.ids.screen2, b.ids.B, "Comptoir", opts());
    const done = await runUntilDone(j.id);
    expect(done.status).toBe("succeeded");
    const collect = done.steps.find((s) => s.key === "collect")!;
    expect(collect.status).toBe("skipped");
    expect(collect.label).toMatch(/hors ligne/);
    expect(done.steps.filter((s) => s.key !== "collect").every((s) => s.status === "succeeded")).toBe(true);

    const x = xiboFor(b.ids.screen2);
    expect([x.groups.length, x.playlists.length, x.layouts.length, x.events.length]).toEqual([1, 1, 1, 1]);
    expect(b.mock.requests().filter((r) => r.path.endsWith("/action/collectNow"))).toHaveLength(0);
    expect((await screen(b.ids.screen2)).xiboDisplayGroupId).toBe(x.groups[0]!.displayGroupId);
  });

  it("nom affiché invalide ou client désactivé : refusé, rien n'est créé", async () => {
    await makeUnassigned(b.ids.screen1);
    await expect(assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "   ", opts())).rejects.toBeInstanceOf(ValidationError);
    await expect(assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "x".repeat(101), opts())).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(assignScreen(b.ctx.admin, b.ids.screen1, "client-inconnu", "Vitrine", opts())).rejects.toBeInstanceOf(
      NotFoundError,
    );
    await b.handle.db.update(clients).set({ active: false }).where(eq(clients.id, b.ids.A));
    await expect(assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", opts())).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect((await screen(b.ids.screen1)).clientId).toBeNull();
    expect(await b.handle.db.select().from(jobs)).toHaveLength(0);
  });
});

describe("idempotence : job relancé après une panne à chaque étape, jamais de doublon", () => {
  // Identifiants attribués par le mock dans un banc neuf : dossier 100, groupe 200,
  // playlist 300, layout 600 (campagne 700), événement 800.
  const etapes: { nom: string; fault: Omit<MockFault, "type"> }[] = [
    { nom: "création du dossier", fault: { path: "/api/folders", method: "POST" } },
    { nom: "création du display group", fault: { path: "/api/displaygroup", method: "POST" } },
    { nom: "ajout de l'écran au groupe", fault: { path: "/api/displaygroup/200/display/assign", method: "POST" } },
    { nom: "création de la playlist", fault: { path: "/api/playlist", method: "POST" } },
    { nom: "création du layout", fault: { path: "/api/layout/fullscreen", method: "POST" } },
    { nom: "publication du layout", fault: { path: "/api/layout/publish/600", method: "PUT" } },
    { nom: "création de l'événement", fault: { path: "/api/schedule", method: "POST" } },
    { nom: "collectNow", fault: { path: "/api/displaygroup/200/action/collectNow", method: "POST" } },
    { nom: "lecture des playlists", fault: { path: "/api/playlist", method: "GET" } },
    { nom: "lecture des événements", fault: { path: "/api/schedule", method: "GET" } },
  ];
  const pannes: { nom: string; fault: Partial<MockFault> }[] = [
    { nom: "erreur 500", fault: { status: 500 } },
    { nom: "action faite puis réponse perdue (500)", fault: { status: 500, afterHandler: true } },
    { nom: "action faite puis connexion coupée", fault: { network: true, afterHandler: true } },
  ];

  for (const etape of etapes) {
    for (const panne of pannes) {
      it(`${etape.nom} — ${panne.nom}`, async () => {
        await makeUnassigned(b.ids.screen1);
        b.mock.control({ type: "http", times: 1, ...etape.fault, ...panne.fault } as MockFault);
        const { job: j } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", opts());
        const done = await runUntilDone(j.id);
        expect(done.status).toBe("succeeded");
        // Une tentative en erreur, puis la reprise réussie. Exception : la création
        // du dossier au résultat incertain est retrouvée dans la même tentative
        // (findOrCreateClientFolder, commun avec T07a).
        const recoveredInPlace = etape.fault.path === "/api/folders" && panne.fault.afterHandler === true;
        expect(done.attempts).toBe(recoveredInPlace ? 0 : 1);

        const x = xiboFor(b.ids.screen1);
        expect(foldersNamed(clientFolderName(b.ids.A))).toHaveLength(1);
        expect([x.groups.length, x.playlists.length, x.layouts.length, x.events.length]).toEqual([1, 1, 1, 1]);
        expect(x.groups[0]!.displayIds).toEqual([1]);
        expect(x.layouts[0]!.publishedStatusId).toBe(1);
        expect(await screen(b.ids.screen1)).toMatchObject({
          xiboDisplayGroupId: x.groups[0]!.displayGroupId,
          xiboPlaylistId: x.playlists[0]!.playlistId,
          xiboLayoutId: x.layouts[0]!.layoutId,
        });
      });
    }
  }

  for (const route of [
    { path: "/api/folders", method: "POST" },
    { path: "/api/schedule", method: "POST" },
  ]) {
    it(`délai dépassé après l'action (${route.method} ${route.path}) : pas de doublon`, async () => {
      await makeUnassigned(b.ids.screen1);
      // Le client du banc abandonne après 1 s ; le mock a déjà fait l'action.
      b.mock.control({ type: "http", times: 1, delayMs: 1300, afterHandler: true, ...route });
      const { job: j } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", opts());
      const done = await runUntilDone(j.id);
      expect(done.status).toBe("succeeded");
      const x = xiboFor(b.ids.screen1);
      expect(foldersNamed(clientFolderName(b.ids.A))).toHaveLength(1);
      expect([x.groups.length, x.playlists.length, x.layouts.length, x.events.length]).toEqual([1, 1, 1, 1]);
    });
  }

  it("job en échec définitif puis relancé (nouvelle attribution au même client) : reprend sans doublon", async () => {
    await makeUnassigned(b.ids.screen1);
    // Le daypart « Always » est illisible 3 fois de suite : le job échoue à l'étape 5.
    b.mock.control({ type: "http", path: "/api/daypart", status: 500, times: 3 });
    const { job: first } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", opts());
    const failed = await runUntilDone(first.id);
    expect(failed.status).toBe("failed");
    expect(failed.steps.find((s) => s.key === "schedule")!.status).toBe("failed");
    expect(failed.steps.find((s) => s.key === "layout")!.status).toBe("succeeded");

    const { job: second } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", opts());
    expect((await runUntilDone(second.id)).status).toBe("succeeded");
    const x = xiboFor(b.ids.screen1);
    expect([x.groups.length, x.playlists.length, x.layouts.length, x.events.length]).toEqual([1, 1, 1, 1]);
    expect(foldersNamed(clientFolderName(b.ids.A))).toHaveLength(1);
  });

  it("préparation relancée pour le même client : rien n'est recréé et son contenu publié reste", async () => {
    const s = await prepareScreen1ForA();
    const uploaded = await b.xibo.uploadMedia({
      file: new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" }),
      fileName: "promo-a.png",
      playlistId: s.xiboPlaylistId!,
    });
    const widget = [...b.mock.state.widgets.values()].find((w) => w.mediaIds.includes(uploaded.mediaId))!;
    const [m] = await b.handle.db
      .insert(media)
      .values({ clientId: b.ids.A, name: "Promo", type: "image", sizeBytes: 3, mimeType: "image/png", xiboMediaId: uploaded.mediaId })
      .returning();
    await b.handle.db.insert(screenItems).values({ screenId: s.id, mediaId: m!.id, position: 0, xiboWidgetId: widget.widgetId });
    const writesBefore = xiboWrites();

    const { job: again } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", opts());
    expect((await runUntilDone(again.id)).status).toBe("succeeded");
    const x = xiboFor(b.ids.screen1);
    expect(x.widgets.map((w) => w.widgetId)).toEqual([widget.widgetId]);
    expect([x.groups.length, x.playlists.length, x.layouts.length, x.events.length]).toEqual([1, 1, 1, 1]);
    // Seule écriture : le collectNow.
    expect(xiboWrites() - writesBefore).toBe(1);
  });
});

describe("réattribution A → B", () => {
  it("playlist vidée dans Xibo, événements de A supprimés, nom et capture remis à zéro", async () => {
    const s = await prepareScreen1ForA();
    // Contenu de A sur l'écran : deux médias dans la playlist, un événement de A sur le groupe.
    const uploaded = [];
    for (const fileName of ["a1.png", "a2.mp4"]) {
      uploaded.push(
        await b.xibo.uploadMedia({ file: new Blob([new Uint8Array([1])]), fileName, playlistId: s.xiboPlaylistId! }),
      );
    }
    const autreLayout = await b.xibo.createFullscreenLayout({ id: uploaded[0]!.mediaId, type: "media" });
    const evenementA = await strayEvent([s.xiboDisplayGroupId!], autreLayout.campaignId);
    expect(xiboFor(b.ids.screen1).widgets).toHaveLength(2);
    const alwaysEventId = xiboFor(b.ids.screen1).events.find((e) => e.dayPartId === 2)!.eventId;

    // Capture de A sur disque.
    const capture = `screenshots/${randomUUID()}.png`;
    await mkdir(path.join(b.deps.config.storageDir, "screenshots"), { recursive: true });
    await writeFile(path.join(b.deps.config.storageDir, capture), new Uint8Array([1]));
    await b.handle.db
      .update(screens)
      .set({ lastScreenshotAt: new Date(), lastScreenshotPath: capture })
      .where(eq(screens.id, s.id));

    const { job: j, screen: assigned } = await assignScreen(b.ctx.admin, s.id, b.ids.B, "Comptoir Martin", opts());
    expect(assigned).toMatchObject({
      clientId: b.ids.B,
      name: "Comptoir Martin",
      lastScreenshotAt: null,
      lastScreenshotPath: null,
    });
    await expect(stat(path.join(b.deps.config.storageDir, capture))).rejects.toThrow();
    expect(j.clientId).toBe(b.ids.B);
    // A ne voit plus l'écran, B le voit.
    await expect(data.screens.get(b.ctx.a, s.id)).rejects.toBeInstanceOf(NotFoundError);
    expect((await data.screens.get(b.ctx.b, s.id)).name).toBe("Comptoir Martin");

    expect((await runUntilDone(j.id)).status).toBe("succeeded");
    const x = xiboFor(b.ids.screen1);
    expect(x.widgets).toHaveLength(0);
    expect(b.mock.state.events.has(evenementA.eventId)).toBe(false);
    expect(x.events.map((e) => e.eventId)).toEqual([alwaysEventId]);
    // Objets dédiés à l'écran réutilisés (pas de doublon), nouveau dossier pour B.
    expect([x.groups.length, x.playlists.length, x.layouts.length]).toEqual([1, 1, 1]);
    expect(foldersNamed(clientFolderName(b.ids.B))).toHaveLength(1);
    const after = await screen(s.id);
    expect(after).toMatchObject({
      xiboDisplayGroupId: s.xiboDisplayGroupId,
      xiboPlaylistId: s.xiboPlaylistId,
      xiboLayoutId: s.xiboLayoutId,
      xiboFolderId: foldersNamed(clientFolderName(b.ids.B))[0]!.id,
    });
  });

  it("refusée tant que l'écran est dans une campagne de A : rien ne change", async () => {
    const s = await prepareScreen1ForA();
    const c = await data.campaigns.create(b.ctx.a, {
      name: "Soldes",
      frequency: "daily",
      allDay: true,
      startDate: "2026-12-01",
      mode: "rotation",
    });
    await data.campaigns.setScreens(b.ctx.a, c.id, [s.id]);
    const jobsBefore = (await b.handle.db.select().from(jobs)).length;
    await expect(assignScreen(b.ctx.admin, s.id, b.ids.B, "Comptoir", opts())).rejects.toBeInstanceOf(ValidationError);
    await expect(unassignScreen(b.ctx.admin, s.id, opts())).rejects.toBeInstanceOf(ValidationError);
    expect(await screen(s.id)).toMatchObject({ clientId: b.ids.A, name: "Vitrine" });
    expect(await b.handle.db.select().from(jobs)).toHaveLength(jobsBefore);
  });

  it("préparation pour A pas encore commencée : remplacée par celle de B, jamais exécutée", async () => {
    await makeUnassigned(b.ids.screen1);
    const { job: forA } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", opts());
    const { job: forB } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.B, "Comptoir", opts());
    expect(await job(forA.id)).toMatchObject({ status: "failed", error: expect.stringMatching(/Remplacée/) });
    expect((await runUntilDone(forB.id)).status).toBe("succeeded");
    expect(foldersNamed(clientFolderName(b.ids.A))).toHaveLength(0);
    expect(foldersNamed(clientFolderName(b.ids.B))).toHaveLength(1);
  });

  it("préparation en cours d'exécution : nouvelle attribution refusée", async () => {
    await makeUnassigned(b.ids.screen1);
    const { job: forA } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", opts());
    await b.handle.db.update(jobs).set({ status: "running" }).where(eq(jobs.id, forA.id));
    await expect(assignScreen(b.ctx.admin, b.ids.screen1, b.ids.B, "Comptoir", opts())).rejects.toThrow(/en cours/);
    expect((await screen(b.ids.screen1)).clientId).toBe(b.ids.A);
  });

  it("job de A exécuté alors que l'écran est à B (base modifiée à la main) : refusé, rien dans Xibo", async () => {
    await makeUnassigned(b.ids.screen1);
    const { job: forA } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", opts());
    await b.handle.db.update(screens).set({ clientId: b.ids.B }).where(eq(screens.id, b.ids.screen1));
    const writes = xiboWrites();
    expect((await runUntilDone(forA.id)).status).toBe("failed");
    expect(xiboWrites()).toBe(writes);
  });

  it("événement qui vise aussi un autre écran : pas supprimé, job en échec (message neutre, détail dans l'alerte admin)", async () => {
    const s = await prepareScreen1ForA();
    await makeUnassigned(b.ids.screen3);
    const { job: j3 } = await assignScreen(b.ctx.admin, b.ids.screen3, b.ids.A, "Caisse", opts());
    await runUntilDone(j3.id);
    const s3 = await screen(b.ids.screen3);
    const partage = await strayEvent([s.xiboDisplayGroupId!, s3.xiboDisplayGroupId!], s.xiboCampaignId!);

    const { job: j } = await assignScreen(b.ctx.admin, s.id, b.ids.B, "Comptoir", opts());
    const done = await runUntilDone(j.id);
    expect(done.status).toBe("failed");
    expect(done.error).toBe(PREPARATION_BLOCKED);
    const [alert] = await b.handle.db.select().from(alerts).where(eq(alerts.type, PREPARE_SCREEN_ALERT));
    expect(alert!.message).toMatch(new RegExp(`n° ${partage.eventId}.*d'autres écrans`));
    expect(b.mock.state.events.has(partage.eventId)).toBe(true);
  });
});

describe("libération d'un écran", () => {
  it("écran libéré : playlist vidée et événements de l'ancien client retirés dans Xibo", async () => {
    const s = await prepareScreen1ForA();
    await b.xibo.uploadMedia({ file: new Blob([new Uint8Array([1])]), fileName: "a.png", playlistId: s.xiboPlaylistId! });
    const evenementA = await strayEvent([s.xiboDisplayGroupId!], s.xiboCampaignId!);
    const collectBefore = collectNowCalls(s.xiboDisplayGroupId!);

    const { job: j, screen: released } = await unassignScreen(b.ctx.admin, s.id, opts());
    expect(released).toMatchObject({ clientId: null, lastScreenshotPath: null });
    expect(j).toMatchObject({ type: "prepare_screen", clientId: null, createdByRole: "admin" });
    await expect(data.screens.get(b.ctx.a, s.id)).rejects.toBeInstanceOf(NotFoundError);

    const done = await runUntilDone(j.id);
    expect(done.status).toBe("succeeded");
    expect(done.steps.map((st) => [st.key, st.status])).toEqual([
      ["playlist", "succeeded"],
      ["schedule", "succeeded"],
      ["collect", "succeeded"],
    ]);
    const x = xiboFor(s.id);
    expect(x.widgets).toHaveLength(0);
    expect(b.mock.state.events.has(evenementA.eventId)).toBe(false);
    expect(x.events).toHaveLength(1); // l'événement « toujours » de l'écran (playlist vide)
    expect(x.groups).toHaveLength(1); // objets conservés pour la prochaine attribution
    expect(collectNowCalls(s.xiboDisplayGroupId!)).toBe(collectBefore + 1);
  });

  it("écran jamais préparé : rien à nettoyer, job réussi sans écriture dans Xibo", async () => {
    const { job: j } = await unassignScreen(b.ctx.admin, b.ids.screen3, opts());
    const writes = xiboWrites();
    const done = await runUntilDone(j.id);
    expect(done.status).toBe("succeeded");
    expect(done.steps.every((st) => st.status === "skipped")).toBe(true);
    expect(xiboWrites()).toBe(writes);
  });
});

describe("isolation des clients", () => {
  it("un client ne peut ni attribuer ni libérer un écran, même le sien", async () => {
    for (const ctx of [b.ctx.a, b.ctx.b]) {
      await expect(assignScreen(ctx, b.ids.screen1, b.ids.A, "Vitrine", opts())).rejects.toBeInstanceOf(AccessDeniedError);
      await expect(assignScreen(ctx, b.ids.screen2, b.ids.A, "Vitrine", opts())).rejects.toBeInstanceOf(AccessDeniedError);
      await expect(unassignScreen(ctx, b.ids.screen1, opts())).rejects.toBeInstanceOf(AccessDeniedError);
      await expect(unassignScreen(ctx, b.ids.screen2, opts())).rejects.toBeInstanceOf(AccessDeniedError);
    }
    expect(await b.handle.db.select().from(jobs)).toHaveLength(0);
    expect((await screen(b.ids.screen2)).clientId).toBe(b.ids.B);
  });

  it("un admin dans l'espace d'un client ne peut ni attribuer ni libérer", async () => {
    const actingAsA = { ...b.ctx.admin, actingAsClientId: b.ids.A };
    await expect(assignScreen(actingAsA, b.ids.screen1, b.ids.B, "Vitrine", opts())).rejects.toBeInstanceOf(
      AccessDeniedError,
    );
    await expect(unassignScreen(actingAsA, b.ids.screen1, opts())).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(data.screens.assignWithXiboJob(actingAsA, b.ids.screen1, null)).rejects.toBeInstanceOf(
      AccessDeniedError,
    );
    expect(await b.handle.db.select().from(jobs)).toHaveLength(0);
    expect((await screen(b.ids.screen1)).clientId).toBe(b.ids.A);
  });

  it("un job prepare_screen créé par un client (inséré en contournant la garde) n'est jamais exécuté", async () => {
    for (const clientId of [b.ids.A, null]) {
      const [forged] = await b.handle.db
        .insert(jobs)
        .values({ type: "prepare_screen", clientId, createdByRole: "client", payload: { screenId: b.ids.screen1 } })
        .returning();
      const before = b.mock.requests().length;
      const done = await runUntilDone(forged!.id);
      expect(done.status).toBe("failed");
      expect(b.mock.requests().length).toBe(before);
    }
    expect(xiboFor(b.ids.screen1).groups).toHaveLength(0);
  });

  it("job dont le payload vise l'écran d'un autre client : refusé, rien dans Xibo", async () => {
    // Job « pour A » (créé par l'admin) qui vise l'écran 2 de B.
    const forged = await data.jobs.create(b.ctx.admin, {
      type: "prepare_screen",
      clientId: b.ids.A,
      payload: { screenId: b.ids.screen2 },
    });
    const before = xiboWrites();
    const done = await runUntilDone(forged.id);
    expect(done.status).toBe("failed");
    expect(xiboWrites()).toBe(before);
  });
});
