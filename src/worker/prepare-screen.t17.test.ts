// T17 : préparation complète d'un écran (playlist neuve, jamais utilisée)
// avec la réponse EXACTE du vrai Xibo 4.5.6 pour « layouts qui utilisent la
// playlist » : 200, X-Total-Count: 0, {"data":"Specified Playlist item is not in use."}.
// Avant T17, la préparation échouait à l'étape « layout ».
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

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const screen = async (id: string) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;
const usageCalls = () => b.mock.requests().filter((r) => r.method === "GET" && r.path.startsWith("/api/playlist/usage/layouts/"));

async function runUntilDone(jobId: string, maxRuns = 8) {
  for (let i = 0; i < maxRuns; i++) {
    const current = await job(jobId);
    if (current.status === "succeeded" || current.status === "failed") return current;
    if (!(await runNextJob(b.deps, JOB_HANDLERS))) break;
  }
  return job(jobId);
}

async function prepareNewScreen() {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, b.ids.screen1));
  const { job: created } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", {
    data,
    storageDir: b.deps.config.storageDir,
  });
  return runUntilDone(created.id);
}

function expectReady(done: Awaited<ReturnType<typeof job>>) {
  expect(done).toMatchObject({ status: "succeeded", error: null });
  expect(done.steps.map((s) => [s.key, s.status])).toEqual([
    ["folder", "succeeded"],
    ["displayGroup", "succeeded"],
    ["playlist", "succeeded"],
    ["layout", "succeeded"],
    ["schedule", "succeeded"],
    ["save", "succeeded"],
    ["collect", "succeeded"],
  ]);
  expect(prepareJobView(done).title).toBe("Écran prêt");
}

describe("T17 — préparation d'un écran avec une playlist neuve", () => {
  it("Xibo simulé tel quel (réponse « not in use ») : jusqu'à « Écran prêt », un seul layout", async () => {
    const done = await prepareNewScreen();
    expectReady(done);
    expect(usageCalls().length).toBeGreaterThanOrEqual(1);

    const name = screenObjectName(b.ids.screen1);
    const playlists = [...b.mock.state.playlists.values()].filter((p) => p.name === name);
    expect(playlists).toHaveLength(1);
    const layouts = [...b.mock.state.layouts.values()].filter(
      (l) => l.sourceType === "playlist" && l.sourceId === playlists[0]!.playlistId,
    );
    expect(layouts).toHaveLength(1);
    expect(await screen(b.ids.screen1)).toMatchObject({
      xiboPlaylistId: playlists[0]!.playlistId,
      xiboLayoutId: layouts[0]!.layoutId,
    });
  });

  it("octets exacts relevés sur le vrai Xibo 4.5.6 (réponse brute injectée) : jusqu'à « Écran prêt »", async () => {
    b.mock.control({
      type: "http",
      path: "/api/playlist/usage/layouts/*",
      method: "GET",
      status: 200,
      body: '{"data":"Specified Playlist item is not in use."}',
      contentType: "application/json",
      headers: { "X-Total-Count": "0" },
      times: 1,
    });
    const done = await prepareNewScreen();
    expectReady(done);
    expect(usageCalls()).toHaveLength(1);
    expect((await screen(b.ids.screen1)).xiboLayoutId).not.toBeNull();
  });

  it("même corps mais X-Total-Count absent : la préparation n'invente pas « aucun layout » (pas d'« Écran prêt »)", async () => {
    b.mock.control({
      type: "http",
      path: "/api/playlist/usage/layouts/*",
      method: "GET",
      status: 200,
      body: '{"data":"Specified Playlist item is not in use."}',
      contentType: "application/json",
    });
    const done = await prepareNewScreen();
    expect(done.status).not.toBe("succeeded");
    expect(done.steps.find((s) => s.key === "layout")?.status).not.toBe("succeeded");
    expect(prepareJobView(done).title).not.toBe("Écran prêt");
    const name = screenObjectName(b.ids.screen1);
    const playlistIds = [...b.mock.state.playlists.values()].filter((p) => p.name === name).map((p) => p.playlistId);
    expect([...b.mock.state.layouts.values()].filter((l) => l.sourceType === "playlist" && playlistIds.includes(l.sourceId))).toHaveLength(0);
  });
});
