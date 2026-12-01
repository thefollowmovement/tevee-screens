// T18 : tâche « screenshot » de bout en bout contre le Xibo simulé, avec la
// réponse EXACTE du vrai Xibo 4.5.6 à PUT /display/requestscreenshot/{id} :
// 200, application/json, corps `[]`. Avant T18, la tâche échouait
// (« un objet était attendu »).
import { readFile } from "node:fs/promises";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess, NotFoundError, type DataAccess } from "@/server/auth";
import { jobs, screens } from "@/server/db/schema";
import { requestScreenshot } from "@/server/screens/screenshot";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { syncScreens } from "./sync";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench();
  data = createDataAccess(b.handle.db);
  await syncScreens(b.deps);
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const screen = async (id: string) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;
const run = () => runNextJob(b.deps, JOB_HANDLERS);

async function expectImageStored(screenId: string) {
  const s = await screen(screenId);
  expect(s.lastScreenshotAt).toBeInstanceOf(Date);
  expect(s.lastScreenshotPath).toMatch(/^screenshots\/[0-9a-f-]{36}\.png$/);
  const file = await readFile(path.join(b.deps.config.storageDir, s.lastScreenshotPath!));
  expect([...file.subarray(1, 4)].map((c) => String.fromCharCode(c)).join("")).toBe("PNG");
}

describe("T18 — tâche de capture avec la réponse réelle de Xibo 4.5.6", () => {
  it("Xibo simulé tel quel (répond []) : capture demandée, image enregistrée, tâche réussie", async () => {
    const j = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    expect(await run()).toBe(true);
    const done = await job(j.id);
    expect(done).toMatchObject({ status: "succeeded", error: null, attempts: 0 });
    expect(done.steps.map((s) => s.status)).toEqual(["succeeded", "succeeded", "succeeded"]);
    await expectImageStored(b.ids.screen1);
  });

  it("octets exacts du vrai Xibo (200, application/json, []) injectés : image enregistrée", async () => {
    const displayId = (await screen(b.ids.screen1)).xiboDisplayId;
    // La panne remplace la réponse mais exécute d'abord la vraie demande (l'écran envoie l'image).
    b.mock.control({
      type: "http",
      path: `/api/display/requestscreenshot/${displayId}`,
      method: "PUT",
      status: 200,
      body: "[]",
      contentType: "application/json",
      afterHandler: true,
      times: 1,
    });
    const j = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    expect(await run()).toBe(true);
    expect(await job(j.id)).toMatchObject({ status: "succeeded", error: null });
    await expectImageStored(b.ids.screen1);
  });

  it("Xibo refuse la demande (403) : jamais « réussie », aucune image enregistrée", async () => {
    const displayId = (await screen(b.ids.screen1)).xiboDisplayId;
    b.mock.control({
      type: "http",
      path: `/api/display/requestscreenshot/${displayId}`,
      method: "PUT",
      status: 403,
      body: '{"error":{"message":"Forbidden"}}',
      contentType: "application/json",
    });
    const j = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    await run();
    expect((await job(j.id)).status).not.toBe("succeeded");
    const s = await screen(b.ids.screen1);
    expect(s.lastScreenshotPath).toBeNull();
  });

  it("isolation : un client ne peut pas demander la capture de l'écran d'un autre client", async () => {
    const avant = b.mock.requests().filter((r) => r.path.startsWith("/api/display/requestscreenshot/")).length;
    await expect(requestScreenshot(b.ctx.a, b.ids.screen2, data)).rejects.toBeInstanceOf(NotFoundError);
    while (await run());
    expect(b.mock.requests().filter((r) => r.path.startsWith("/api/display/requestscreenshot/"))).toHaveLength(avant);
  });
});
