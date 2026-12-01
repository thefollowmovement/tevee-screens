// T17 / T18 : parcours complets contre le Xibo simulé avec les réponses réelles
// du Xibo 4.5.6 de Mehdi.
// - Préparation d'un écran : `GET /playlist/usage/layouts/{id}` répond
//   `{"data":"Specified Playlist item is not in use."}` + `X-Total-Count: 0`
//   pour une playlist neuve → la préparation va jusqu'à « Écran prêt ».
// - Capture : `PUT /display/requestscreenshot/{id}` répond `[]` → l'image est
//   enregistrée.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createDataAccess,
  NotFoundError,
  type DataAccess,
} from "@/server/auth";
import { prepareJobView } from "@/server/admin/prepare-status";
import { jobs, screens } from "@/server/db/schema";
import { assignScreen } from "@/server/screens/assignment";
import { requestScreenshot } from "@/server/screens/screenshot";
import { JOB_HANDLERS } from "./jobs/handlers";
import { screenObjectName } from "./jobs/prepare-screen";
import { runNextJob } from "./jobs/runner";
import { syncScreens } from "./sync";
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

const CORPS_REEL = '{"data":"Specified Playlist item is not in use."}';
const job = async (id: string) =>
  (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const screen = async (id: string) =>
  (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;
const opts = () => ({ data, storageDir: b.deps.config.storageDir });
const usageCalls = () =>
  b.mock
    .requests()
    .filter(
      (r) =>
        r.method === "GET" && r.path.startsWith("/api/playlist/usage/layouts/"),
    );

async function runUntilDone(jobId: string, maxRuns = 8) {
  for (let i = 0; i < maxRuns; i++) {
    const current = await job(jobId);
    if (current.status === "succeeded" || current.status === "failed")
      return current;
    if (!(await runNextJob(b.deps, JOB_HANDLERS))) break;
  }
  return job(jobId);
}

/** Écran 1 rendu « non attribué », puis attribué au client A : renvoie la tâche de préparation. */
async function assignScreen1ToA() {
  await b.handle.db
    .update(screens)
    .set({ clientId: null })
    .where(eq(screens.id, b.ids.screen1));
  const { job: created } = await assignScreen(
    b.ctx.admin,
    b.ids.screen1,
    b.ids.A,
    "Vitrine",
    opts(),
  );
  return created;
}

const layoutsOfScreen1 = () => {
  const playlistIds = [...b.mock.state.playlists.values()]
    .filter((p) => p.name === screenObjectName(b.ids.screen1))
    .map((p) => p.playlistId);
  return [...b.mock.state.layouts.values()].filter(
    (l) => l.sourceType === "playlist" && playlistIds.includes(l.sourceId),
  );
};

describe("T17 — préparation d'un écran avec la réponse réelle « playlist non utilisée »", () => {
  it("Xibo simulé (réponse réelle par défaut) : toutes les étapes faites, « Écran prêt »", async () => {
    const created = await assignScreen1ToA();
    const done = await runUntilDone(created.id);

    expect(done).toMatchObject({ status: "succeeded", error: null });
    expect(done.steps.every((s) => s.status === "succeeded")).toBe(true);
    expect(done.steps.find((s) => s.key === "layout")).toMatchObject({
      label: "Mise en page plein écran publiée",
      status: "succeeded",
    });
    expect(prepareJobView(done).title).toBe("Écran prêt");
    // Le rapport d'utilisation a bien été lu, sur une playlist neuve (donc avec la réponse « non utilisée »).
    expect(usageCalls().length).toBeGreaterThanOrEqual(1);
    expect(layoutsOfScreen1()).toHaveLength(1);
    expect((await screen(b.ids.screen1)).xiboLayoutId).toBe(
      layoutsOfScreen1()[0]!.layoutId,
    );
  });

  it("réponse réelle imposée octet pour octet (200, X-Total-Count: 0) : « Écran prêt », un seul layout", async () => {
    b.mock.control({
      type: "http",
      method: "GET",
      path: "/api/playlist/usage/layouts/*",
      status: 200,
      body: CORPS_REEL,
      contentType: "application/json",
      headers: { "X-Total-Count": "0" },
      times: 1,
    });
    const created = await assignScreen1ToA();
    const done = await runUntilDone(created.id);
    expect(done.status).toBe("succeeded");
    expect(prepareJobView(done).title).toBe("Écran prêt");
    expect(layoutsOfScreen1()).toHaveLength(1);
  });

  it("préparation relancée (le layout utilise déjà la playlist) : aucun nouveau layout", async () => {
    const first = await runUntilDone((await assignScreen1ToA()).id);
    expect(first.status).toBe("succeeded");
    const layoutId = (await screen(b.ids.screen1)).xiboLayoutId;
    const { job: again } = await assignScreen(
      b.ctx.admin,
      b.ids.screen1,
      b.ids.A,
      "Vitrine",
      opts(),
    );
    const done = await runUntilDone(again.id);
    expect(done.status).toBe("succeeded");
    expect(layoutsOfScreen1()).toHaveLength(1);
    expect((await screen(b.ids.screen1)).xiboLayoutId).toBe(layoutId);
  });

  it("même texte SANS X-Total-Count : jamais pris pour « aucun layout », aucun layout créé, étape non réussie", async () => {
    b.mock.control({
      type: "http",
      method: "GET",
      path: "/api/playlist/usage/layouts/*",
      status: 200,
      body: CORPS_REEL,
      contentType: "application/json",
    });
    const created = await assignScreen1ToA();
    await runNextJob(b.deps, JOB_HANDLERS);
    const after = await job(created.id);
    expect(after.status).not.toBe("succeeded");
    expect(after.error).toContain("GET /playlist/usage/layouts/{playlistId}");
    expect(after.steps.find((s) => s.key === "layout")?.status).not.toBe(
      "succeeded",
    );
    expect(layoutsOfScreen1()).toHaveLength(0);
  });
});

describe("T18 — capture avec la réponse réelle `[]` de la demande de capture", () => {
  beforeEach(async () => {
    await syncScreens(b.deps);
  });

  it("demande → attente → image enregistrée (le simulé répond `[]`)", async () => {
    const j = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);

    const done = await job(j.id);
    expect(done).toMatchObject({ status: "succeeded", error: null });
    expect(done.steps.map((s) => [s.key, s.status])).toEqual([
      ["request", "succeeded"],
      ["wait", "succeeded"],
      ["store", "succeeded"],
    ]);
    const s = await screen(b.ids.screen1);
    expect(s.lastScreenshotPath).toMatch(/^screenshots\/[0-9a-f-]{36}\.png$/);
    const file = await readFile(
      path.join(b.deps.config.storageDir, s.lastScreenshotPath!),
    );
    expect(
      [...file.subarray(1, 4)].map((c) => String.fromCharCode(c)).join(""),
    ).toBe("PNG");
    const demande = b.mock
      .requests()
      .filter(
        (r) =>
          r.method === "PUT" && r.path === "/api/display/requestscreenshot/1",
      );
    expect(demande).toHaveLength(1);
  });

  it("corps vide (200) : accepté aussi, image enregistrée", async () => {
    b.mock.control({
      type: "http",
      method: "PUT",
      path: "/api/display/requestscreenshot/*",
      afterHandler: true,
      status: 200,
      body: "",
      contentType: "application/json",
      times: 1,
    });
    const j = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    await runNextJob(b.deps, JOB_HANDLERS);
    expect((await job(j.id)).status).toBe("succeeded");
    expect((await screen(b.ids.screen1)).lastScreenshotPath).toMatch(
      /^screenshots\//,
    );
  });

  it("isolation : le client A ne peut pas demander la capture de l'écran du client B", async () => {
    await expect(
      requestScreenshot(b.ctx.a, b.ids.screen2, data),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(await b.handle.db.select().from(jobs)).toHaveLength(0);
  });
});
