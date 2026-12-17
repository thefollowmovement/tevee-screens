// QA T17 : parcours de préparation d'un écran contre le Xibo simulé, qui
// répond maintenant comme le vrai Xibo 4.5.6 quand la playlist n'est pas
// utilisée (200, X-Total-Count: 0, {"data":"Specified Playlist item is not in use."}).
// - 1er passage (playlist neuve) jusqu'à « Écran prêt » ;
// - relance (2e et 3e passage) : la playlist EST alors utilisée par le layout →
//   le layout existant est retrouvé, jamais un second ;
// - reprise après réponse perdue / panne à chaque endroit sensible de l'étape
//   « layout » ; écran hors ligne ; droits (seul l'admin global prépare).
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { prepareJobView } from "@/server/admin/prepare-status";
import { jobs, screens } from "@/server/db/schema";
import { assignScreen } from "@/server/screens/assignment";
import { JOB_HANDLERS } from "./jobs/handlers";
import { screenObjectName } from "./jobs/prepare-screen";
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

type Job = typeof jobs.$inferSelect;
const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const screen = async (id: string) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;
const req = (method: string, prefix: string) => b.mock.requests().filter((r) => r.method === method && r.path.startsWith(prefix));

async function runUntilDone(jobId: string, maxRuns = 12): Promise<Job> {
  for (let i = 0; i < maxRuns; i++) {
    const current = await job(jobId);
    if (current.status === "succeeded" || current.status === "failed") return current;
    // Nouvel essai programmé : on avance l'horloge du worker pour ne pas attendre.
    if (current.status === "pending" && current.runAfter) b.shift(current.runAfter.getTime() - Date.now() + 1000);
    if (!(await runNextJob(b.deps, JOB_HANDLERS))) break;
  }
  return job(jobId);
}

/** Nouvelle attribution (écran neuf, jamais préparé) ou relance (même client, même nom). */
async function prepare(screenId: string, clientId: string, name: string): Promise<Job> {
  const { job: created } = await assignScreen(b.ctx.admin, screenId, clientId, name, {
    data,
    storageDir: b.deps.config.storageDir,
  });
  return runUntilDone(created.id);
}

async function freshScreen1(): Promise<void> {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, b.ids.screen1));
}

function expectReady(done: Job) {
  expect(done).toMatchObject({ status: "succeeded", error: null });
  expect(done.steps.every((s) => s.status === "succeeded" || s.status === "skipped")).toBe(true);
  expect(done.steps.find((s) => s.key === "layout")?.status).toBe("succeeded");
  expect(prepareJobView(done).title).toBe("Écran prêt");
}

/** Objets Xibo de l'écran dans le Xibo simulé. */
function xiboObjects(screenId: string) {
  const name = screenObjectName(screenId);
  const playlists = [...b.mock.state.playlists.values()].filter((p) => p.name === name);
  const ids = playlists.map((p) => p.playlistId);
  const layouts = [...b.mock.state.layouts.values()].filter((l) => l.sourceType === "playlist" && ids.includes(l.sourceId));
  const groups = [...b.mock.state.displayGroups.values()].filter((g) => g.displayGroup === name);
  const groupIds = groups.map((g) => g.displayGroupId);
  const events = [...b.mock.state.events.values()].filter((e) => e.displayGroupIds.some((id) => groupIds.includes(id)));
  return { playlists, layouts, groups, events };
}

describe("QA T17 — préparation puis relance (la playlist devient « utilisée »)", () => {
  it("1er passage « Écran prêt », 2e et 3e passage : même layout, aucun second layout, aucune création", async () => {
    await freshScreen1();
    const first = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    expectReady(first);
    const apres1 = await screen(b.ids.screen1);
    const objets1 = xiboObjects(b.ids.screen1);
    expect(objets1.playlists).toHaveLength(1);
    expect(objets1.layouts).toHaveLength(1);
    expect(apres1.xiboLayoutId).toBe(objets1.layouts[0]!.layoutId);
    expect(req("POST", "/api/layout/fullscreen")).toHaveLength(1);

    // Ce que le client lit maintenant : la playlist EST utilisée (liste, pas le texte « not in use »).
    expect(await b.xibo.listLayoutsUsingPlaylist(apres1.xiboPlaylistId!)).toEqual([
      expect.objectContaining({ layoutId: apres1.xiboLayoutId }),
    ]);

    for (const passage of [2, 3]) {
      const avantUsage = req("GET", "/api/playlist/usage/layouts/").length;
      const done = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
      expectReady(done);
      expect(req("GET", "/api/playlist/usage/layouts/").length, `passage ${passage} : rapport lu`).toBeGreaterThan(avantUsage);
      expect(req("POST", "/api/layout/fullscreen"), `passage ${passage} : aucune création`).toHaveLength(1);
      expect(req("DELETE", "/api/layout/"), `passage ${passage} : aucune suppression`).toHaveLength(0);
      const objets = xiboObjects(b.ids.screen1);
      expect(objets.playlists).toHaveLength(1);
      expect(objets.layouts).toHaveLength(1);
      expect(objets.groups).toHaveLength(1);
      expect(objets.events, `passage ${passage} : un seul événement « toujours »`).toHaveLength(1);
      expect(await screen(b.ids.screen1)).toMatchObject({
        xiboPlaylistId: apres1.xiboPlaylistId,
        xiboLayoutId: apres1.xiboLayoutId,
        xiboCampaignId: apres1.xiboCampaignId,
        xiboDisplayGroupId: apres1.xiboDisplayGroupId,
      });
    }
  });

  it("relance après perte de l'identifiant du layout en base : le layout existant est retrouvé par le rapport", async () => {
    await freshScreen1();
    expectReady(await prepare(b.ids.screen1, b.ids.A, "Vitrine"));
    const { xiboLayoutId } = await screen(b.ids.screen1);
    // Identifiant jamais enregistré (crash juste après la création, par ex.).
    await b.handle.db.update(screens).set({ xiboLayoutId: null, xiboCampaignId: null }).where(eq(screens.id, b.ids.screen1));
    expectReady(await prepare(b.ids.screen1, b.ids.A, "Vitrine"));
    expect(xiboObjects(b.ids.screen1).layouts).toHaveLength(1);
    expect(req("POST", "/api/layout/fullscreen")).toHaveLength(1);
    expect((await screen(b.ids.screen1)).xiboLayoutId).toBe(xiboLayoutId);
  });
});

describe("QA T17 — reprise de l'étape « layout » après une panne", () => {
  it("réponse de création du layout perdue (coupure APRÈS création) : reprise sans second layout", async () => {
    await freshScreen1();
    b.mock.control({ type: "http", path: "/api/layout/fullscreen", method: "POST", network: true, afterHandler: true, times: 1 });
    const done = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    expectReady(done);
    // La réponse de création a été perdue : la reprise retrouve le layout créé (un seul pour la playlist).
    expect(req("POST", "/api/layout/fullscreen")).toHaveLength(1);
    expect(done.attempts).toBeGreaterThanOrEqual(1);
    expect(xiboObjects(b.ids.screen1).layouts).toHaveLength(1);
    expect((await screen(b.ids.screen1)).xiboLayoutId).toBe(xiboObjects(b.ids.screen1).layouts[0]!.layoutId);
  });

  it("rapport « layouts qui utilisent la playlist » en 500 une fois : nouvel essai puis « Écran prêt »", async () => {
    await freshScreen1();
    b.mock.control({ type: "http", path: "/api/playlist/usage/layouts/*", method: "GET", status: 500, times: 1 });
    const done = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    expectReady(done);
    expect(xiboObjects(b.ids.screen1).layouts).toHaveLength(1);
  });

  it("rapport qui ne répond pas (délai) une fois : jamais « aucun layout » inventé, puis « Écran prêt »", async () => {
    await freshScreen1();
    b.mock.control({ type: "http", path: "/api/playlist/usage/layouts/*", method: "GET", delayMs: 1500, times: 1 });
    const done = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    expectReady(done);
    expect(xiboObjects(b.ids.screen1).layouts).toHaveLength(1);
  });

  it("publication du layout en 500 une fois : reprise, layout retrouvé (pas recréé), « Écran prêt »", async () => {
    await freshScreen1();
    b.mock.control({ type: "http", path: "/api/layout/publish/*", method: "PUT", status: 500, times: 1 });
    const done = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    expectReady(done);
    expect(xiboObjects(b.ids.screen1).layouts).toHaveLength(1);
    expect(req("POST", "/api/layout/fullscreen")).toHaveLength(1);
  });

  it("token expiré pendant la préparation (401 sur le rapport) : nouveau token, « Écran prêt »", async () => {
    await freshScreen1();
    b.mock.control({
      type: "http",
      path: "/api/playlist/usage/layouts/*",
      method: "GET",
      status: 401,
      body: '{"error":"access_denied"}',
      contentType: "application/json",
      times: 1,
    });
    expectReady(await prepare(b.ids.screen1, b.ids.A, "Vitrine"));
  });

  it("2e passage où le rapport échoue toujours : la relance échoue proprement, l'écran garde son layout", async () => {
    await freshScreen1();
    expectReady(await prepare(b.ids.screen1, b.ids.A, "Vitrine"));
    const avant = await screen(b.ids.screen1);
    b.mock.control({ type: "http", path: "/api/playlist/usage/layouts/*", method: "GET", status: 500 });
    const done = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    expect(done.status).not.toBe("succeeded");
    expect(prepareJobView(done).title).not.toBe("Écran prêt");
    b.mock.clearFaults();
    expect(xiboObjects(b.ids.screen1).layouts).toHaveLength(1);
    expect((await screen(b.ids.screen1)).xiboLayoutId).toBe(avant.xiboLayoutId);
  });
});

describe("QA T17 — écran hors ligne, droits", () => {
  it("écran hors ligne (écran 2) attribué à neuf : layout créé une seule fois, envoi à l'écran sauté, pas d'échec", async () => {
    await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, b.ids.screen2));
    const done = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    expect(done.status).toBe("succeeded");
    expect(done.steps.find((s) => s.key === "layout")?.status).toBe("succeeded");
    expect(xiboObjects(b.ids.screen2).layouts).toHaveLength(1);
    // Relance hors ligne : toujours un seul layout.
    const again = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    expect(again.status).toBe("succeeded");
    expect(xiboObjects(b.ids.screen2).layouts).toHaveLength(1);
  });

  it("un client ne peut ni préparer ni relancer la préparation d'un écran (le sien ou celui d'un autre)", async () => {
    const avant = (await b.handle.db.select().from(jobs)).length;
    for (const [ctx, ecran, client] of [
      [b.ctx.a, b.ids.screen1, b.ids.A],
      [b.ctx.a, b.ids.screen2, b.ids.B],
      [b.ctx.b, b.ids.screen1, b.ids.A],
      [b.ctx.b, b.ids.screen1, b.ids.B],
    ] as const) {
      await expect(assignScreen(ctx, ecran, client, "Pirate", { data, storageDir: b.deps.config.storageDir })).rejects.toThrow();
    }
    expect((await b.handle.db.select().from(jobs)).length).toBe(avant);
    expect(req("GET", "/api/playlist/usage/layouts/")).toHaveLength(0);
  });

  it("préparations de deux écrans de deux clients : chaque playlist a son propre layout, aucun croisement", async () => {
    await freshScreen1();
    await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, b.ids.screen2));
    expectReady(await prepare(b.ids.screen1, b.ids.A, "Vitrine"));
    expect((await prepare(b.ids.screen2, b.ids.B, "Comptoir")).status).toBe("succeeded");
    const s1 = await screen(b.ids.screen1);
    const s2 = await screen(b.ids.screen2);
    expect(s1.xiboLayoutId).not.toBe(s2.xiboLayoutId);
    expect(s1.xiboPlaylistId).not.toBe(s2.xiboPlaylistId);
    expect((await b.xibo.listLayoutsUsingPlaylist(s1.xiboPlaylistId!)).map((l) => l.layoutId)).toEqual([s1.xiboLayoutId]);
    expect((await b.xibo.listLayoutsUsingPlaylist(s2.xiboPlaylistId!)).map((l) => l.layoutId)).toEqual([s2.xiboLayoutId]);
  });
});
