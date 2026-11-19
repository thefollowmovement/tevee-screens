// T06a — tests QA (cas limites) de l'attribution d'un écran et du job
// « prepare_screen », contre le Xibo simulé :
// - panne à chaque étape (500, action faite puis réponse perdue, coupure,
//   délai dépassé), une ou deux fois de suite, avec comptage de TOUS les objets
//   du mock après la reprise ;
// - objets mal nommés, en conflit ou supprimés à la main dans Xibo ;
// - réattributions enchaînées, concurrentes, pendant un job, libération ;
// - contenu de l'ancien client (y compris nettoyage interrompu puis repris) ;
// - événement partagé avec un autre écran ;
// - écran hors ligne puis en ligne, écran supprimé de Xibo ;
// - isolation (client, admin dans l'espace d'un client, jobs forgés).
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MockFault } from "../../mock-xibo/server";
import { AccessDeniedError, createDataAccess, NotFoundError, ValidationError, type DataAccess } from "@/server/auth";
import { alerts, jobs, media, screenItems, screens } from "@/server/db/schema";
import { assignScreen, unassignScreen } from "@/server/screens/assignment";
import { clientFolderName, XIBO_EVENT_TYPE } from "@/server/xibo";
import { JOB_HANDLERS } from "./jobs/handlers";
import { PREPARATION_BLOCKED, PREPARE_SCREEN_ALERT, screenObjectName } from "./jobs/prepare-screen";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";
import { assignScreenWithoutXiboJob } from "@/server/auth/internal/screens-assign";

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench();
  data = createDataAccess(b.handle.db);
}, 60_000); // 1re migration lente quand la machine est chargée
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const screen = async (id: string) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;
const opts = () => ({ data, storageDir: b.deps.config.storageDir });

async function runUntilDone(jobId: string, maxRuns = 10) {
  for (let i = 0; i < maxRuns; i++) {
    const current = await job(jobId);
    if (current.status === "succeeded" || current.status === "failed") return current;
    if (!(await runNextJob(b.deps, JOB_HANDLERS))) break;
  }
  return job(jobId);
}

async function makeUnassigned(screenId: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
}

/** Nombre de TOUS les objets du mock, par type. */
function totals() {
  const s = b.mock.state;
  return {
    folders: s.folders.size,
    groups: s.displayGroups.size,
    playlists: s.playlists.size,
    layouts: s.layouts.size,
    campaigns: s.campaigns.size,
    events: s.events.size,
    widgets: s.widgets.size,
  };
}
type Totals = ReturnType<typeof totals>;
const plus = (base: Totals, delta: Partial<Totals>): Totals => {
  const out = { ...base };
  for (const [k, v] of Object.entries(delta)) out[k as keyof Totals] += v;
  return out;
};
/** Ce qu'une première préparation ajoute dans Xibo : un objet de chaque. */
const ONE_PREPARATION = { folders: 1, groups: 1, playlists: 1, layouts: 1, campaigns: 1, events: 1 };

/** Objets du mock liés à l'écran (par nom stable). */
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

/** Tous les événements du mock qui touchent l'écran Xibo n° displayId (groupe dédié ou non). */
function eventsReachingDisplay(displayId: number) {
  const s = b.mock.state;
  const groupIds = [...s.displayGroups.values()].filter((g) => g.displayIds.includes(displayId)).map((g) => g.displayGroupId);
  return [...s.events.values()].filter((e) => e.displayGroupIds.some((g) => groupIds.includes(g)));
}

/** L'écran est-il dans un état « préparé » cohérent pour la base ? */
async function expectCoherent(screenId: string, displayId: number) {
  const x = xiboFor(screenId);
  const s = await screen(screenId);
  expect([x.groups.length, x.playlists.length, x.layouts.length]).toEqual([1, 1, 1]);
  expect(x.groups[0]!.displayIds).toEqual([displayId]);
  expect(x.layouts[0]!.publishedStatusId).toBe(1);
  expect(x.layouts[0]!.sourceId).toBe(x.playlists[0]!.playlistId);
  const always = x.events.filter((e) => e.dayPartId === 2);
  expect(always).toHaveLength(1);
  expect(always[0]!.campaignId).toBe(x.layouts[0]!.campaignId);
  expect(s).toMatchObject({
    xiboDisplayGroupId: x.groups[0]!.displayGroupId,
    xiboPlaylistId: x.playlists[0]!.playlistId,
    xiboLayoutId: x.layouts[0]!.layoutId,
    xiboCampaignId: x.layouts[0]!.campaignId,
  });
  return x;
}

async function prepare(screenId: string, clientId: string, name = "Vitrine") {
  const { job: j } = await assignScreen(b.ctx.admin, screenId, clientId, name, opts());
  const done = await runUntilDone(j.id);
  expect(done.status, done.error ?? "").toBe("succeeded");
  return screen(screenId);
}

/** Contenu « de A » sur l'écran : 2 widgets dans la playlist + 1 événement sur son groupe. */
async function addContentOf(screenId: string) {
  const s = await screen(screenId);
  const uploaded = [];
  for (const fileName of ["a1.png", "a2.png"]) {
    uploaded.push(await b.xibo.uploadMedia({ file: new Blob([new Uint8Array([1])]), fileName, playlistId: s.xiboPlaylistId! }));
  }
  const autre = await b.xibo.createFullscreenLayout({ id: uploaded[0]!.mediaId, type: "media" });
  const event = await b.xibo.createScheduleEvent({
    eventTypeId: XIBO_EVENT_TYPE.layout,
    campaignId: autre.campaignId,
    displayGroupIds: [s.xiboDisplayGroupId!],
    isPriority: 1,
    displayOrder: 0,
    fromDt: "2026-12-01 08:00:00",
    toDt: "2026-12-01 20:00:00",
  });
  return { event, uploaded };
}

// -----------------------------------------------------------------------------

describe("QA — panne à chaque étape, une ou deux fois de suite : aucun doublon dans tout le mock", () => {
  // Identifiants d'un banc neuf : dossier 100, groupe 200, playlist 300, layout 600, événement 800.
  const etapes: { nom: string; fault: Omit<MockFault, "type"> }[] = [
    { nom: "lecture des dossiers", fault: { path: "/api/folders", method: "GET" } },
    { nom: "création du dossier", fault: { path: "/api/folders", method: "POST" } },
    { nom: "lecture des groupes", fault: { path: "/api/displaygroup", method: "GET" } },
    { nom: "création du groupe", fault: { path: "/api/displaygroup", method: "POST" } },
    { nom: "lecture des membres du groupe", fault: { path: "/api/display", method: "GET" } },
    { nom: "ajout de l'écran au groupe", fault: { path: "/api/displaygroup/200/display/assign", method: "POST" } },
    { nom: "création de la playlist", fault: { path: "/api/playlist", method: "POST" } },
    { nom: "lecture des layouts", fault: { path: "/api/layout", method: "GET" } },
    { nom: "création du layout", fault: { path: "/api/layout/fullscreen", method: "POST" } },
    { nom: "publication du layout", fault: { path: "/api/layout/publish/600", method: "PUT" } },
    { nom: "lecture des dayparts", fault: { path: "/api/daypart", method: "GET" } },
    { nom: "création de l'événement", fault: { path: "/api/schedule", method: "POST" } },
    { nom: "collectNow", fault: { path: "/api/displaygroup/200/action/collectNow", method: "POST" } },
  ];
  const pannes: { nom: string; fault: Partial<MockFault> }[] = [
    { nom: "500 avant l'action", fault: { status: 500 } },
    { nom: "coupure avant l'action", fault: { network: true } },
    { nom: "action faite, 500", fault: { status: 500, afterHandler: true } },
    { nom: "action faite, coupure", fault: { network: true, afterHandler: true } },
    { nom: "action faite, réponse tronquée", fault: { truncateBody: true, afterHandler: true } },
  ];

  for (const etape of etapes) {
    for (const panne of pannes) {
      for (const times of [1, 2]) {
        it(`${etape.nom} — ${panne.nom} — ${times} fois de suite`, async () => {
          await makeUnassigned(b.ids.screen1);
          const before = totals();
          b.mock.control({ type: "http", times, ...etape.fault, ...panne.fault } as MockFault);
          const { job: j } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", opts());
          const done = await runUntilDone(j.id);
          expect(done.status, done.error ?? "").toBe("succeeded");
          expect(totals()).toEqual(plus(before, ONE_PREPARATION));
          await expectCoherent(b.ids.screen1, 1);
        });
      }
    }
  }

  // Délai dépassé après l'action (client du banc : 1 s), pour chaque écriture.
  for (const etape of etapes.filter((e) => e.fault.method !== "GET")) {
    it(`${etape.nom} — délai dépassé, action faite`, async () => {
      await makeUnassigned(b.ids.screen1);
      const before = totals();
      b.mock.control({ type: "http", times: 1, delayMs: 1200, afterHandler: true, ...etape.fault } as MockFault);
      const { job: j } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", opts());
      const done = await runUntilDone(j.id);
      expect(done.status, done.error ?? "").toBe("succeeded");
      expect(totals()).toEqual(plus(before, ONE_PREPARATION));
      await expectCoherent(b.ids.screen1, 1);
    });
  }

  it("token expiré au milieu de la préparation : renouvelé, pas de doublon", async () => {
    await makeUnassigned(b.ids.screen1);
    const before = totals();
    // Les tokens sont invalidés juste après la création du groupe (action faite).
    b.mock.control({ type: "http", path: "/api/playlist", method: "POST", times: 1, delayMs: 50 });
    const { job: j } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", opts());
    const p = runUntilDone(j.id);
    b.mock.control({ type: "expireTokens" });
    const done = await p;
    expect(done.status, done.error ?? "").toBe("succeeded");
    expect(totals()).toEqual(plus(before, ONE_PREPARATION));
  });

  it("trois pannes de suite à la même étape : échec définitif visible, puis relance sans doublon", async () => {
    await makeUnassigned(b.ids.screen1);
    const before = totals();
    // 500 AVANT l'action, 3 fois (avec « action faite », la reprise retrouve le layout et réussit dès la 2e tentative).
    b.mock.control({ type: "http", path: "/api/layout/fullscreen", method: "POST", times: 3, status: 500 });
    const { job: first } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", opts());
    const failed = await runUntilDone(first.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toBeTruthy();
    expect(failed.steps.find((s) => s.key === "layout")!.status).toBe("failed");
    expect(b.mock.state.layouts.size).toBe(before.layouts);

    const { job: second } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", opts());
    expect((await runUntilDone(second.id)).status).toBe("succeeded");
    expect(totals()).toEqual(plus(before, ONE_PREPARATION));
    await expectCoherent(b.ids.screen1, 1);
  });
});

describe("QA — objets mal nommés, en conflit ou supprimés à la main dans Xibo", () => {
  it("groupe du même nom déjà présent dans un autre dossier : réutilisé, pas de doublon", async () => {
    await makeUnassigned(b.ids.screen1);
    const autreDossier = await b.xibo.createFolder({ text: "Rangé à la main" });
    const existant = await b.xibo.createDisplayGroup({
      displayGroup: screenObjectName(b.ids.screen1),
      description: "créé à la main",
      folderId: autreDossier.id,
    });
    const before = totals();
    await prepare(b.ids.screen1, b.ids.A);
    const x = await expectCoherent(b.ids.screen1, 1);
    expect(x.groups[0]!.displayGroupId).toBe(existant.displayGroupId);
    expect(totals()).toEqual(plus(before, { folders: 1, playlists: 1, layouts: 1, campaigns: 1, events: 1 }));
  });

  it("nom proche (casse différente, préfixe) : pas confondu avec l'objet de l'écran", async () => {
    await makeUnassigned(b.ids.screen1);
    const name = screenObjectName(b.ids.screen1);
    await b.xibo.createDisplayGroup({ displayGroup: name.toUpperCase(), description: "x", folderId: 1 });
    await b.xibo.createDisplayGroup({ displayGroup: `${name}-copie`, description: "x", folderId: 1 });
    await b.xibo.createPlaylist({ name: `${name}-copie`, folderId: 1 });
    await b.xibo.createFolder({ text: `${clientFolderName(b.ids.A)}-ancien` });
    await prepare(b.ids.screen1, b.ids.A);
    await expectCoherent(b.ids.screen1, 1);
    expect([...b.mock.state.folders.values()].filter((f) => f.text === clientFolderName(b.ids.A))).toHaveLength(1);
  });

  it("dossier du client en double dans Xibo (créé à la main) : le plus ancien est pris, aucun nouveau", async () => {
    await makeUnassigned(b.ids.screen1);
    const f1 = await b.xibo.createFolder({ text: clientFolderName(b.ids.A) });
    await b.xibo.createFolder({ text: clientFolderName(b.ids.A) });
    const before = totals();
    const s = await prepare(b.ids.screen1, b.ids.A);
    expect(s.xiboFolderId).toBe(f1.id);
    expect(totals().folders).toBe(before.folders);
  });

  it("groupe dédié déjà présent qui contient AUSSI un autre écran : l'écran de l'autre client ne doit pas recevoir le contenu", async () => {
    // Le display group « tevee-ecran-<écran 1> » existe déjà (création à la main,
    // ou reste d'une manipulation dans Xibo) et contient l'écran Xibo n° 2 (client B).
    await makeUnassigned(b.ids.screen1);
    const g = await b.xibo.createDisplayGroup({ displayGroup: screenObjectName(b.ids.screen1), description: "x", folderId: 1 });
    await b.xibo.assignDisplaysToGroup(g.displayGroupId, [2]);
    await prepare(b.ids.screen1, b.ids.A);
    // Groupe « dédié » : seulement l'écran 1. Sinon la playlist de A passe sur l'écran de B.
    expect(b.mock.state.displayGroups.get(g.displayGroupId)!.displayIds).toEqual([1]);
  });

  it("layout supprimé à la main (avec sa campagne et ses événements) : recréé, base remise à jour", async () => {
    const s = await prepare(b.ids.screen1, b.ids.A);
    const st = b.mock.state;
    st.layouts.delete(s.xiboLayoutId!);
    st.campaigns.delete(s.xiboCampaignId!);
    for (const e of [...st.events.values()]) if (e.campaignId === s.xiboCampaignId) st.events.delete(e.eventId);
    const before = totals();
    await prepare(b.ids.screen1, b.ids.A);
    const x = await expectCoherent(b.ids.screen1, 1);
    expect(x.layouts[0]!.layoutId).not.toBe(s.xiboLayoutId);
    expect(totals()).toEqual(plus(before, { layouts: 1, campaigns: 1, events: 1 }));
  });

  it("display group supprimé à la main (et ses événements) : recréé, écran remis dedans, base remise à jour", async () => {
    const s = await prepare(b.ids.screen1, b.ids.A);
    const st = b.mock.state;
    st.displayGroups.delete(s.xiboDisplayGroupId!);
    for (const e of [...st.events.values()]) {
      e.displayGroupIds = e.displayGroupIds.filter((id) => id !== s.xiboDisplayGroupId);
      if (e.displayGroupIds.length === 0) st.events.delete(e.eventId);
    }
    await prepare(b.ids.screen1, b.ids.A);
    const x = await expectCoherent(b.ids.screen1, 1);
    expect(x.groups[0]!.displayGroupId).not.toBe(s.xiboDisplayGroupId);
  });

  it("dossier du client supprimé à la main : recréé, rien d'autre en double", async () => {
    const s = await prepare(b.ids.screen1, b.ids.A);
    b.mock.state.folders.delete(s.xiboFolderId!);
    const before = totals();
    const again = await prepare(b.ids.screen1, b.ids.A);
    expect(again.xiboFolderId).not.toBe(s.xiboFolderId);
    expect(totals()).toEqual(plus(before, { folders: 1 }));
    await expectCoherent(b.ids.screen1, 1);
  });

  it("playlist supprimée à la main : recréée ET le layout diffusé contient la nouvelle playlist", async () => {
    const s = await prepare(b.ids.screen1, b.ids.A);
    const st = b.mock.state;
    for (const w of [...st.widgets.values()]) if (w.playlistId === s.xiboPlaylistId) st.widgets.delete(w.widgetId);
    st.playlists.delete(s.xiboPlaylistId!);
    await prepare(b.ids.screen1, b.ids.A);
    const after = await screen(b.ids.screen1);
    expect(after.xiboPlaylistId).not.toBe(s.xiboPlaylistId);
    // Le layout planifié « toujours » doit diffuser la playlist enregistrée en base,
    // sinon ce que le client publiera n'apparaîtra jamais à l'écran.
    const layout = st.layouts.get(after.xiboLayoutId!)!;
    expect(layout.sourceId).toBe(after.xiboPlaylistId);
  });
});

describe("QA — objets renommés à la main dans Xibo", () => {
  it("playlist renommée à la main : la playlist enregistrée en base est celle que diffuse le layout", async () => {
    const s = await prepare(b.ids.screen1, b.ids.A);
    b.mock.state.playlists.get(s.xiboPlaylistId!)!.name = "Vitrine (renommée par Mehdi)";
    await prepare(b.ids.screen1, b.ids.A);
    const after = await screen(b.ids.screen1);
    // Ce que le client publiera ira dans after.xiboPlaylistId : le layout diffusé doit la contenir.
    expect(b.mock.state.layouts.get(after.xiboLayoutId!)!.sourceId).toBe(after.xiboPlaylistId);
  });

  it("playlist renommée à la main puis réattribution A → B : aucun widget de A dans ce que diffuse l'écran", async () => {
    const s = await prepare(b.ids.screen1, b.ids.A);
    const { uploaded } = await addContentOf(b.ids.screen1);
    b.mock.state.playlists.get(s.xiboPlaylistId!)!.name = "Vitrine (renommée par Mehdi)";
    await prepare(b.ids.screen1, b.ids.B, "Comptoir");
    const st = b.mock.state;
    // Playlists diffusées sur l'écran 1 : sources des layouts des événements qui l'atteignent.
    const played = eventsReachingDisplay(1)
      .flatMap((e) => st.campaigns.get(e.campaignId!)?.layoutIds ?? [])
      .map((id) => st.layouts.get(id)!)
      .filter((l) => l.sourceType === "playlist")
      .map((l) => l.sourceId);
    const mediaOfA = new Set(uploaded.map((u) => u.mediaId));
    const leaked = [...st.widgets.values()].filter(
      (w) => played.includes(w.playlistId) && w.mediaIds.some((m) => mediaOfA.has(m)),
    );
    expect(leaked).toHaveLength(0);
  });

  it("display group renommé à la main puis réattribution A → B : aucun événement de A n'atteint encore l'écran", async () => {
    const s = await prepare(b.ids.screen1, b.ids.A);
    const { event } = await addContentOf(b.ids.screen1);
    b.mock.state.displayGroups.get(s.xiboDisplayGroupId!)!.displayGroup = "Vitrine (renommé par Mehdi)";
    await prepare(b.ids.screen1, b.ids.B, "Comptoir");
    const reaching = eventsReachingDisplay(1).map((e) => e.eventId);
    expect(reaching).not.toContain(event.eventId);
    expect(reaching).toHaveLength(1);
  });
});

describe("QA — réattributions", () => {
  it("A → B → A enchaînés : objets de l'écran réutilisés, un dossier par client, plus rien de B", async () => {
    await makeUnassigned(b.ids.screen1);
    const s = await prepare(b.ids.screen1, b.ids.A);
    const afterA = totals();
    await prepare(b.ids.screen1, b.ids.B, "Comptoir");
    await addContentOf(b.ids.screen1); // contenu « de B »
    await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const x = await expectCoherent(b.ids.screen1, 1);
    expect(x.widgets).toHaveLength(0);
    expect(x.events).toHaveLength(1);
    expect(eventsReachingDisplay(1)).toHaveLength(1);
    expect(x.groups[0]!.displayGroupId).toBe(s.xiboDisplayGroupId);
    expect([...b.mock.state.folders.values()].filter((f) => f.text === clientFolderName(b.ids.A))).toHaveLength(1);
    expect([...b.mock.state.folders.values()].filter((f) => f.text === clientFolderName(b.ids.B))).toHaveLength(1);
    const final = totals();
    expect(final.groups).toBe(afterA.groups);
    expect(final.playlists).toBe(afterA.playlists);
    expect(final.layouts).toBe(afterA.layouts + 1); // + le layout du média créé par addContentOf
    expect((await screen(b.ids.screen1)).xiboFolderId).toBe(s.xiboFolderId);
  });

  it("A → B → A sans exécuter les jobs intermédiaires : un seul job actif, et c'est celui de A", async () => {
    await makeUnassigned(b.ids.screen1);
    const { job: j1 } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", opts());
    const { job: j2 } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.B, "Comptoir", opts());
    const { job: j3 } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", opts());
    expect((await job(j1.id)).status).toBe("failed");
    expect((await job(j2.id)).status).toBe("failed");
    expect((await runUntilDone(j3.id)).status).toBe("succeeded");
    expect([...b.mock.state.folders.values()].filter((f) => f.text === clientFolderName(b.ids.B))).toHaveLength(0);
    await expectCoherent(b.ids.screen1, 1);
  });

  it("réattribution pendant qu'un job s'exécute réellement : refusée, puis acceptée une fois le job fini", async () => {
    await makeUnassigned(b.ids.screen1);
    b.mock.control({ type: "http", path: "/api/playlist", method: "POST", times: 1, delayMs: 400 });
    const { job: forA } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", opts());
    const running = runNextJob(b.deps, JOB_HANDLERS);
    for (let i = 0; i < 100 && (await job(forA.id)).status !== "running"; i++) await new Promise((r) => setTimeout(r, 5));
    expect((await job(forA.id)).status).toBe("running");
    await expect(assignScreen(b.ctx.admin, b.ids.screen1, b.ids.B, "Comptoir", opts())).rejects.toThrow(/en cours/);
    await expect(unassignScreen(b.ctx.admin, b.ids.screen1, opts())).rejects.toThrow(/en cours/);
    await running;
    expect((await job(forA.id)).status).toBe("succeeded");
    expect((await screen(b.ids.screen1)).clientId).toBe(b.ids.A);
    const { job: forB } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.B, "Comptoir", opts());
    expect((await runUntilDone(forB.id)).status).toBe("succeeded");
    await expectCoherent(b.ids.screen1, 1);
  });

  it("deux attributions simultanées du même écran : un seul job actif, cohérent avec le client final", async () => {
    await makeUnassigned(b.ids.screen1);
    const results = await Promise.allSettled([
      assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", opts()),
      assignScreen(b.ctx.admin, b.ids.screen1, b.ids.B, "Comptoir", opts()),
    ]);
    expect(results.some((r) => r.status === "fulfilled")).toBe(true);
    const final = await screen(b.ids.screen1);
    const all = await b.handle.db.select().from(jobs);
    const active = all.filter((j) => j.status === "pending");
    expect(active).toHaveLength(1);
    expect(active[0]!.clientId).toBe(final.clientId);
    expect((await runUntilDone(active[0]!.id)).status).toBe("succeeded");
    await expectCoherent(b.ids.screen1, 1);
    expect(xiboFor(b.ids.screen1).groups).toHaveLength(1);
  });

  it("libération puis réattribution à B (job de libération exécuté) : aucun contenu de A", async () => {
    await makeUnassigned(b.ids.screen1);
    await prepare(b.ids.screen1, b.ids.A);
    const { event } = await addContentOf(b.ids.screen1);
    const { job: rel } = await unassignScreen(b.ctx.admin, b.ids.screen1, opts());
    expect((await runUntilDone(rel.id)).status).toBe("succeeded");
    expect(b.mock.state.events.has(event.eventId)).toBe(false);
    await prepare(b.ids.screen1, b.ids.B, "Comptoir");
    const x = await expectCoherent(b.ids.screen1, 1);
    expect(x.widgets).toHaveLength(0);
    expect(eventsReachingDisplay(1)).toHaveLength(1);
  });

  it("libération puis réattribution avant que la libération ne tourne : libération remplacée, B nettoie tout", async () => {
    await makeUnassigned(b.ids.screen1);
    await prepare(b.ids.screen1, b.ids.A);
    const { event } = await addContentOf(b.ids.screen1);
    const { job: rel } = await unassignScreen(b.ctx.admin, b.ids.screen1, opts());
    const { job: forB } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.B, "Comptoir", opts());
    expect(await job(rel.id)).toMatchObject({ status: "failed", error: expect.stringMatching(/Remplacée/) });
    expect((await runUntilDone(forB.id)).status).toBe("succeeded");
    expect(b.mock.state.events.has(event.eventId)).toBe(false);
    expect(xiboFor(b.ids.screen1).widgets).toHaveLength(0);
  });

  it("libération d'un écran déjà libre : job sans effet, aucune écriture Xibo", async () => {
    await makeUnassigned(b.ids.screen1);
    const writes = b.mock.requests().filter((r) => r.method !== "GET").length;
    const { job: j } = await unassignScreen(b.ctx.admin, b.ids.screen1, opts());
    expect((await runUntilDone(j.id)).status).toBe("succeeded");
    expect(b.mock.requests().filter((r) => r.method !== "GET" && !r.path.startsWith("/api/authorize")).length).toBe(writes);
  });
});

describe("QA — contenu de l'ancien client, y compris nettoyage interrompu puis repris", () => {
  const coupures: { nom: string; fault: Omit<MockFault, "type"> }[] = [
    { nom: "suppression d'un widget, action faite puis coupure", fault: { path: "/api/playlist/widget/*", method: "DELETE", network: true, afterHandler: true } },
    { nom: "suppression d'un widget, 500", fault: { path: "/api/playlist/widget/*", method: "DELETE", status: 500 } },
    { nom: "suppression d'un événement, action faite puis 500", fault: { path: "/api/schedule/*", method: "DELETE", status: 500, afterHandler: true } },
    { nom: "suppression d'un événement, coupure", fault: { path: "/api/schedule/*", method: "DELETE", network: true } },
    { nom: "lecture de la playlist (widgets)", fault: { path: "/api/playlist", method: "GET", status: 500 } },
  ];
  for (const c of coupures) {
    for (const times of [1, 2]) {
      it(`réattribution A → B — ${c.nom} — ${times} fois : rien de A ne reste`, async () => {
        await makeUnassigned(b.ids.screen1);
        await prepare(b.ids.screen1, b.ids.A);
        const { event } = await addContentOf(b.ids.screen1);
        const before = totals();
        b.mock.control({ type: "http", times, ...c.fault } as MockFault);
        const { job: j } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.B, "Comptoir", opts());
        const done = await runUntilDone(j.id);
        expect(done.status, done.error ?? "").toBe("succeeded");
        const x = await expectCoherent(b.ids.screen1, 1);
        expect(x.widgets).toHaveLength(0);
        expect(b.mock.state.events.has(event.eventId)).toBe(false);
        expect(eventsReachingDisplay(1)).toHaveLength(1);
        // Seul ajout : le dossier de B ; deux widgets et un événement en moins.
        expect(totals()).toEqual(plus(before, { folders: 1, widgets: -2, events: -1 }));
      });

      it(`libération — ${c.nom} — ${times} fois : rien de A ne reste`, async () => {
        await makeUnassigned(b.ids.screen1);
        await prepare(b.ids.screen1, b.ids.A);
        const { event } = await addContentOf(b.ids.screen1);
        b.mock.control({ type: "http", times, ...c.fault } as MockFault);
        const { job: j } = await unassignScreen(b.ctx.admin, b.ids.screen1, opts());
        const done = await runUntilDone(j.id);
        expect(done.status, done.error ?? "").toBe("succeeded");
        expect(xiboFor(b.ids.screen1).widgets).toHaveLength(0);
        expect(b.mock.state.events.has(event.eventId)).toBe(false);
      });
    }
  }

  it("nettoyage en échec définitif puis relancé (même client B) : le contenu de A disparaît", async () => {
    await makeUnassigned(b.ids.screen1);
    await prepare(b.ids.screen1, b.ids.A);
    const { event } = await addContentOf(b.ids.screen1);
    b.mock.control({ type: "http", path: "/api/schedule/*", method: "DELETE", status: 500, times: 3 });
    const { job: first } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.B, "Comptoir", opts());
    const failed = await runUntilDone(first.id);
    expect(failed.status).toBe("failed");
    expect(failed.steps.find((s) => s.key === "schedule")!.status).toBe("failed");
    // Échec visible : l'écran est déjà à B, l'événement de A est encore là.
    expect(b.mock.state.events.has(event.eventId)).toBe(true);
    const { job: second } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.B, "Comptoir", opts());
    expect((await runUntilDone(second.id)).status).toBe("succeeded");
    expect(b.mock.state.events.has(event.eventId)).toBe(false);
    expect(xiboFor(b.ids.screen1).widgets).toHaveLength(0);
  });

  it("job interrompu (worker arrêté, bail expiré) pendant le nettoyage : repris, rien de A ne reste", async () => {
    await makeUnassigned(b.ids.screen1);
    await prepare(b.ids.screen1, b.ids.A);
    const { event } = await addContentOf(b.ids.screen1);
    const { job: j } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.B, "Comptoir", opts());
    // Simule un worker mort en plein job : statut « running », bail expiré.
    await b.handle.db
      .update(jobs)
      .set({ status: "running", runAfter: new Date(Date.now() - 1000), startedAt: new Date() })
      .where(eq(jobs.id, j.id));
    const done = await runUntilDone(j.id);
    expect(done.status, done.error ?? "").toBe("succeeded");
    expect(b.mock.state.events.has(event.eventId)).toBe(false);
    expect(xiboFor(b.ids.screen1).widgets).toHaveLength(0);
  });

  it("le contenu publié de B (enregistré en base) est gardé, celui de A retiré dans la même playlist", async () => {
    await makeUnassigned(b.ids.screen1);
    const s = await prepare(b.ids.screen1, b.ids.A);
    await addContentOf(b.ids.screen1);
    // B attribué, son élément enregistré en base AVANT que la préparation tourne.
    const { job: j } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.B, "Comptoir", opts());
    const up = await b.xibo.uploadMedia({ file: new Blob([new Uint8Array([2])]), fileName: "b.png", playlistId: s.xiboPlaylistId! });
    const widget = [...b.mock.state.widgets.values()].find((w) => w.mediaIds.includes(up.mediaId))!;
    const [m] = await b.handle.db
      .insert(media)
      .values({ clientId: b.ids.B, name: "B", type: "image", sizeBytes: 1, mimeType: "image/png", xiboMediaId: up.mediaId })
      .returning();
    await b.handle.db.insert(screenItems).values({ screenId: s.id, mediaId: m!.id, position: 0, xiboWidgetId: widget.widgetId });
    expect((await runUntilDone(j.id)).status).toBe("succeeded");
    expect(xiboFor(b.ids.screen1).widgets.map((w) => w.widgetId)).toEqual([widget.widgetId]);
  });
});

describe("QA — événement qui vise plusieurs écrans", () => {
  /** Alerte admin (sans client) qui donne le détail technique. */
  async function expectBlockedAlert(eventId: number) {
    const found = await b.handle.db.select().from(alerts).where(eq(alerts.type, PREPARE_SCREEN_ALERT));
    expect(found).toHaveLength(1);
    expect(found[0]!.clientId).toBeNull();
    expect(found[0]!.message).toContain(`n° ${eventId}`);
    expect(found[0]!.message).toMatch(/retirez cet écran/);
  }

  it("échec clair, rien de cassé sur l'autre écran, puis réussite après correction à la main", async () => {
    await makeUnassigned(b.ids.screen1);
    await makeUnassigned(b.ids.screen3);
    const s1 = await prepare(b.ids.screen1, b.ids.A);
    const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    const partage = await b.xibo.createScheduleEvent({
      eventTypeId: XIBO_EVENT_TYPE.layout,
      campaignId: s1.xiboCampaignId!,
      displayGroupIds: [s1.xiboDisplayGroupId!, s3.xiboDisplayGroupId!],
      isPriority: 1,
      displayOrder: 0,
      fromDt: "2026-12-01 08:00:00",
      toDt: "2026-12-01 20:00:00",
    });
    const x3Before = structuredClone(xiboFor(b.ids.screen3));
    const { job: j } = await assignScreen(b.ctx.admin, s1.id, b.ids.B, "Comptoir", opts());
    const done = await runUntilDone(j.id);
    expect(done.status).toBe("failed");
    // Décision T06a tour 2 : message neutre pour le client, détail dans une alerte admin.
    expect(done.error).toBe(PREPARATION_BLOCKED);
    await expectBlockedAlert(partage.eventId);
    expect(done.attempts).toBe(0); // pas de nouvelles tentatives inutiles
    expect(b.mock.state.events.get(partage.eventId)!.displayGroupIds).toEqual([s1.xiboDisplayGroupId, s3.xiboDisplayGroupId]);
    // L'écran 3 n'a pas bougé.
    expect(xiboFor(b.ids.screen3)).toEqual(x3Before);
    expect(await screen(b.ids.screen3)).toMatchObject({ xiboDisplayGroupId: s3.xiboDisplayGroupId, clientId: b.ids.A });

    // Correction à la main : on retire l'écran 1 de l'événement, puis on relance.
    b.mock.state.events.get(partage.eventId)!.displayGroupIds = [s3.xiboDisplayGroupId!];
    const { job: again } = await assignScreen(b.ctx.admin, s1.id, b.ids.B, "Comptoir", opts());
    expect((await runUntilDone(again.id)).status).toBe("succeeded");
    expect(b.mock.state.events.has(partage.eventId)).toBe(true);
    await expectCoherent(b.ids.screen1, 1);
  });

  it("libération avec un événement partagé : échec clair, l'événement reste", async () => {
    await makeUnassigned(b.ids.screen3);
    const s1 = await prepare(b.ids.screen1, b.ids.A);
    const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    const partage = await b.xibo.createScheduleEvent({
      eventTypeId: XIBO_EVENT_TYPE.layout,
      campaignId: s1.xiboCampaignId!,
      displayGroupIds: [s1.xiboDisplayGroupId!, s3.xiboDisplayGroupId!],
      isPriority: 1,
      displayOrder: 0,
      fromDt: "2026-12-01 08:00:00",
      toDt: "2026-12-01 20:00:00",
    });
    const { job: j } = await unassignScreen(b.ctx.admin, s1.id, opts());
    const done = await runUntilDone(j.id);
    expect(done.status).toBe("failed");
    expect(done.error).toBe(PREPARATION_BLOCKED);
    await expectBlockedAlert(partage.eventId);
    expect(b.mock.state.events.has(partage.eventId)).toBe(true);
  });
});

describe("QA — écran hors ligne, en ligne, supprimé de Xibo", () => {
  it("hors ligne à l'attribution puis en ligne avant l'exécution : collectNow envoyé", async () => {
    await makeUnassigned(b.ids.screen2);
    const { job: j } = await assignScreen(b.ctx.admin, b.ids.screen2, b.ids.B, "Comptoir", opts());
    b.mock.control({ type: "displayOnline", displayId: 2 });
    b.mock.state.displays.get(2)!.lastAccessed = Math.floor(Date.now() / 1000);
    const done = await runUntilDone(j.id);
    expect(done.steps.find((s) => s.key === "collect")!.status).toBe("succeeded");
    expect(b.mock.requests().filter((r) => r.path.endsWith("/action/collectNow"))).toHaveLength(1);
  });

  it("en ligne puis hors ligne : préparation réussie, collectNow sauté ; revenu en ligne, une relance l'envoie", async () => {
    await makeUnassigned(b.ids.screen1);
    b.mock.control({ type: "displayOffline", displayId: 1 });
    const { job: j } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", opts());
    const done = await runUntilDone(j.id);
    expect(done.status).toBe("succeeded");
    expect(done.steps.find((s) => s.key === "collect")!.status).toBe("skipped");
    await expectCoherent(b.ids.screen1, 1);
    b.mock.control({ type: "displayOnline", displayId: 1 });
    b.mock.state.displays.get(1)!.lastAccessed = Math.floor(Date.now() / 1000);
    const before = totals();
    await prepare(b.ids.screen1, b.ids.A);
    expect(totals()).toEqual(before);
    expect(b.mock.requests().filter((r) => r.path.endsWith("/action/collectNow"))).toHaveLength(1);
  });

  it("écran supprimé de Xibo avant la préparation : échec avec un message, aucun objet orphelin en double à la relance", async () => {
    await makeUnassigned(b.ids.screen1);
    const st = b.mock.state;
    st.displays.delete(1);
    st.displayGroups.delete(1); // son groupe propre
    const { job: j } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", opts());
    const done = await runUntilDone(j.id);
    expect(done.status).toBe("failed");
    expect(done.error).toBeTruthy();
    expect(done.steps.find((s) => s.key === "displayGroup")!.status).toBe("failed");
    const afterFail = totals();
    // Relancer sans l'écran : toujours en échec, rien de plus créé.
    const { job: again } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", opts());
    expect((await runUntilDone(again.id)).status).toBe("failed");
    expect(totals()).toEqual(afterFail);
  });

  it("écran supprimé de Xibo pendant la préparation (après l'ajout au groupe) : pas de doublon", async () => {
    await makeUnassigned(b.ids.screen1);
    const before = totals();
    b.mock.control({ type: "http", path: "/api/playlist", method: "POST", times: 1, delayMs: 300 });
    const { job: j } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", opts());
    const p = runUntilDone(j.id);
    await new Promise((r) => setTimeout(r, 150));
    const st = b.mock.state;
    st.displays.delete(1);
    st.displayGroups.delete(1);
    for (const g of st.displayGroups.values()) g.displayIds = g.displayIds.filter((id) => id !== 1);
    const done = await p;
    // Comportement constaté : la préparation dans le CMS se termine, collectNow sauté.
    expect(["succeeded", "failed"]).toContain(done.status);
    const t = totals();
    expect(t.playlists - before.playlists).toBeLessThanOrEqual(1);
    expect(t.layouts - before.layouts).toBeLessThanOrEqual(1);
    expect(t.events - before.events).toBeLessThanOrEqual(1);
    expect(t.groups - (before.groups - 1)).toBeLessThanOrEqual(1);
  });
});

describe("QA — isolation", () => {
  it("un client ne peut pas créer de job prepare_screen via la garde, même pour son écran", async () => {
    await expect(
      data.jobs.create(b.ctx.a, { type: "prepare_screen", payload: { screenId: b.ids.screen1 } }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(
      data.jobs.create(b.ctx.a, { type: "prepare_screen", clientId: b.ids.B, payload: { screenId: b.ids.screen2 } }),
    ).rejects.toThrow();
    expect(await b.handle.db.select().from(jobs)).toHaveLength(0);
  });

  it("un client ne peut pas appeler directement screens.assignWithXiboJob ni screens.assign", async () => {
    for (const ctx of [b.ctx.a, b.ctx.b]) {
      await expect(data.screens.assignWithXiboJob(ctx, b.ids.screen1, b.ids.A, { name: "x" })).rejects.toBeInstanceOf(
        AccessDeniedError,
      );
      await expect(data.screens.assignWithXiboJob(ctx, b.ids.screen2, ctx.clientId, { name: "x" })).rejects.toBeInstanceOf(
        AccessDeniedError,
      );
      await expect(assignScreenWithoutXiboJob(b.handle.db, ctx, b.ids.screen2, ctx.clientId)).rejects.toBeInstanceOf(AccessDeniedError);
    }
    expect(await b.handle.db.select().from(jobs)).toHaveLength(0);
    expect((await screen(b.ids.screen1)).clientId).toBe(b.ids.A);
    expect((await screen(b.ids.screen2)).clientId).toBe(b.ids.B);
  });

  it("admin dans l'espace de A : ne peut ni attribuer l'écran de B à A, ni libérer, ni attribuer à B", async () => {
    const actingAsA = { ...b.ctx.admin, actingAsClientId: b.ids.A };
    await expect(assignScreen(actingAsA, b.ids.screen2, b.ids.A, "Vol", opts())).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(assignScreen(actingAsA, b.ids.screen1, b.ids.A, "Vitrine", opts())).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(unassignScreen(actingAsA, b.ids.screen2, opts())).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(data.screens.assignWithXiboJob(actingAsA, b.ids.screen2, b.ids.A)).rejects.toBeInstanceOf(AccessDeniedError);
    expect(await b.handle.db.select().from(jobs)).toHaveLength(0);
  });

  it("admin dans l'espace de A crée un job prepare_screen visant l'écran de B : refusé à l'exécution, rien dans Xibo", async () => {
    const actingAsA = { ...b.ctx.admin, actingAsClientId: b.ids.A };
    const forged = await data.jobs.create(actingAsA, { type: "prepare_screen", payload: { screenId: b.ids.screen2 } });
    expect(forged.clientId).toBe(b.ids.A);
    const writes = b.mock.requests().filter((r) => r.method !== "GET" && !r.path.startsWith("/api/authorize")).length;
    const done = await runUntilDone(forged.id);
    expect(done.status).toBe("failed");
    expect(b.mock.requests().filter((r) => r.method !== "GET" && !r.path.startsWith("/api/authorize")).length).toBe(writes);
    expect(xiboFor(b.ids.screen2).groups).toHaveLength(0);
  });

  it("jobs forgés : payload absent, vide, non textuel, écran inconnu → refusés sans appel Xibo", async () => {
    const payloads: Record<string, unknown>[] = [
      {},
      { screenId: "" },
      { screenId: 42 },
      { screenId: ["x"] },
      { screenId: { $ne: null } },
      { screenId: "écran-inexistant" },
      { screenId: "' OR '1'='1" },
    ];
    for (const payload of payloads) {
      const [forged] = await b.handle.db
        .insert(jobs)
        .values({ type: "prepare_screen", clientId: b.ids.A, createdByRole: "admin", payload })
        .returning();
      const before = b.mock.requests().length;
      const done = await runUntilDone(forged!.id);
      expect(done.status, JSON.stringify(payload)).toBe("failed");
      expect(done.error).toBeTruthy();
      expect(b.mock.requests().length).toBe(before);
    }
    expect(await b.handle.db.select().from(jobs).where(eq(jobs.status, "succeeded"))).toHaveLength(0);
  });

  it("job de libération (sans client) forgé pour un écran encore attribué : refusé, rien n'est vidé", async () => {
    const s = await prepare(b.ids.screen1, b.ids.A);
    await addContentOf(b.ids.screen1);
    const forged = await data.jobs.create(b.ctx.admin, { type: "prepare_screen", clientId: null, payload: { screenId: s.id } });
    const done = await runUntilDone(forged.id);
    expect(done.status).toBe("failed");
    expect(xiboFor(b.ids.screen1).widgets).toHaveLength(2);
  });

  it("identifiants farfelus à l'attribution : refus propre (pas d'erreur SQL brute)", async () => {
    for (const id of ["", "pas-un-id", "' OR '1'='1", "x".repeat(500)]) {
      await expect(assignScreen(b.ctx.admin, id, b.ids.A, "Vitrine", opts())).rejects.toSatisfy(
        (e: unknown) => e instanceof NotFoundError || e instanceof ValidationError,
      );
      await expect(assignScreen(b.ctx.admin, b.ids.screen1, id, "Vitrine", opts())).rejects.toSatisfy(
        (e: unknown) => e instanceof NotFoundError || e instanceof ValidationError,
      );
    }
    expect(await b.handle.db.select().from(jobs)).toHaveLength(0);
  });

  it("nom affiché : caractères de contrôle et balises gardés tels quels (pas d'exécution), 100 caractères acceptés", async () => {
    await makeUnassigned(b.ids.screen1);
    const { screen: s } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "x".repeat(100), opts());
    expect(s.name).toHaveLength(100);
    // Le nom affiché n'est jamais envoyé à Xibo (noms stables tevee-…).
    const { job: j } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "<script>alert(1)</script>", opts());
    expect((await runUntilDone(j.id)).status).toBe("succeeded");
    expect([...b.mock.state.displayGroups.values()].some((g) => g.displayGroup.includes("<script>"))).toBe(false);
  });
});
