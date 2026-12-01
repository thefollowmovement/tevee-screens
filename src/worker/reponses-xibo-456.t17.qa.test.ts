// QA T17 / T18 : parcours complets contre le Xibo simulé, cas limites.
// - Préparation d'un écran avec la réponse réelle « playlist non utilisée » :
//   token expiré, réponse de création perdue, layout d'un autre client sur la
//   playlist, réponse incohérente (texte + total ≠ 0).
// - Capture avec la réponse réelle `[]` : image jamais reçue (délai dépassé),
//   `[]` servi en texte, erreurs Xibo, isolation entre clients.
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
import {
  CAPTURE_TIMEOUT,
  clientCaptureFailure,
} from "@/server/screens/capture-errors";
import { requestScreenshot } from "@/server/screens/screenshot";
import { JOB_HANDLERS } from "./jobs/handlers";
import { screenObjectName } from "./jobs/prepare-screen";
import { runNextJob } from "./jobs/runner";
import { syncScreens } from "./sync";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench({ screenshotWaitMs: 200, screenshotPollMs: 20 });
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const CORPS_REEL = '{"data":"Specified Playlist item is not in use."}';
const JARGON =
  /xibo|playlist|layout|display|PUT |GET |requestscreenshot|\{|http|api/i;

const job = async (id: string) =>
  (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const screen = async (id: string) =>
  (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;
const opts = () => ({ data, storageDir: b.deps.config.storageDir });

async function runUntilDone(jobId: string, maxRuns = 8) {
  for (let i = 0; i < maxRuns; i++) {
    const current = await job(jobId);
    if (current.status === "succeeded" || current.status === "failed")
      return current;
    if (!(await runNextJob(b.deps, JOB_HANDLERS))) break;
  }
  return job(jobId);
}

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

const playlistOf = (screenId: string) =>
  [...b.mock.state.playlists.values()].find(
    (p) => p.name === screenObjectName(screenId),
  );
const layoutsUsing = (playlistId: number | undefined) =>
  [...b.mock.state.layouts.values()].filter(
    (l) => l.sourceType === "playlist" && l.sourceId === playlistId,
  );

describe("QA T17 — préparation d'un écran", () => {
  it("token expiré juste avant la préparation : renouvelé, réponse « non utilisée » comprise, « Écran prêt », un seul layout", async () => {
    const created = await assignScreen1ToA();
    b.mock.control({ type: "expireTokens" });
    const done = await runUntilDone(created.id);
    expect(done.status).toBe("succeeded");
    expect(prepareJobView(done).title).toBe("Écran prêt");
    expect(layoutsUsing(playlistOf(b.ids.screen1)?.playlistId)).toHaveLength(1);
  });

  it("réponse de création du layout perdue (Xibo l'a créé) : la reprise retrouve CE layout, jamais deux", async () => {
    b.mock.control({
      type: "http",
      method: "POST",
      path: "/api/layout/fullscreen",
      afterHandler: true,
      network: true,
      times: 1,
    });
    const created = await assignScreen1ToA();
    const done = await runUntilDone(created.id);
    expect(done.status).toBe("succeeded");
    expect(prepareJobView(done).title).toBe("Écran prêt");
    const layouts = layoutsUsing(playlistOf(b.ids.screen1)?.playlistId);
    expect(layouts).toHaveLength(1);
    expect((await screen(b.ids.screen1)).xiboLayoutId).toBe(
      layouts[0]!.layoutId,
    );
    // La perte a bien eu lieu : une seule création envoyée, au moins un nouvel essai de la tâche.
    expect(
      b.mock
        .requests()
        .filter(
          (r) => r.method === "POST" && r.path === "/api/layout/fullscreen",
        ),
    ).toHaveLength(1);
    expect(done.attempts).toBeGreaterThanOrEqual(1);
    const usage = b.mock
      .requests()
      .filter(
        (r) =>
          r.method === "GET" &&
          r.path.startsWith("/api/playlist/usage/layouts/"),
      );
    expect(usage.length).toBeGreaterThanOrEqual(2);
  });

  it("préparation relancée trois fois de suite : toujours un seul layout, toujours le même", async () => {
    expect((await runUntilDone((await assignScreen1ToA()).id)).status).toBe(
      "succeeded",
    );
    const layoutId = (await screen(b.ids.screen1)).xiboLayoutId;
    for (let i = 0; i < 2; i++) {
      const { job: again } = await assignScreen(
        b.ctx.admin,
        b.ids.screen1,
        b.ids.A,
        "Vitrine",
        opts(),
      );
      expect((await runUntilDone(again.id)).status).toBe("succeeded");
    }
    expect(layoutsUsing(playlistOf(b.ids.screen1)?.playlistId)).toHaveLength(1);
    expect((await screen(b.ids.screen1)).xiboLayoutId).toBe(layoutId);
  });

  it("playlist de l'écran utilisée par un layout au nom d'un AUTRE écran/client : jamais adopté, un layout propre est créé", async () => {
    expect((await runUntilDone((await assignScreen1ToA()).id)).status).toBe(
      "succeeded",
    );
    const playlistId = playlistOf(b.ids.screen1)!.playlistId;
    const ancien = (await screen(b.ids.screen1)).xiboLayoutId!;
    // Le layout de l'écran disparaît ; un layout au nom de l'écran du client B diffuse la playlist.
    const etranger = await b.xibo.createFullscreenLayout({
      id: playlistId,
      type: "playlist",
    });
    b.mock.state.layouts.get(etranger.layoutId)!.layout = screenObjectName(
      b.ids.screen2,
    );
    b.mock.state.layouts.delete(ancien);

    const { job: again } = await assignScreen(
      b.ctx.admin,
      b.ids.screen1,
      b.ids.A,
      "Vitrine",
      opts(),
    );
    const done = await runUntilDone(again.id);
    expect(done.status).toBe("succeeded");
    const nouveau = (await screen(b.ids.screen1)).xiboLayoutId;
    expect(nouveau).not.toBe(etranger.layoutId);
    expect(nouveau).not.toBe(ancien);
    expect(b.mock.state.layouts.get(nouveau!)?.layout).toBe(
      screenObjectName(b.ids.screen1),
    );
    // Le layout étranger n'est pas touché.
    expect(b.mock.state.layouts.get(etranger.layoutId)?.layout).toBe(
      screenObjectName(b.ids.screen2),
    );
  });

  it("réponse incohérente (texte « non utilisée » + X-Total-Count: 1) : aucun layout créé, tâche non réussie", async () => {
    b.mock.control({
      type: "http",
      method: "GET",
      path: "/api/playlist/usage/layouts/*",
      status: 200,
      body: CORPS_REEL,
      contentType: "application/json",
      headers: { "X-Total-Count": "1" },
    });
    const created = await assignScreen1ToA();
    await runNextJob(b.deps, JOB_HANDLERS);
    const after = await job(created.id);
    expect(after.status).not.toBe("succeeded");
    expect(prepareJobView(after).title).not.toBe("Écran prêt");
    expect(layoutsUsing(playlistOf(b.ids.screen1)?.playlistId)).toHaveLength(0);
  });

  it("rapport d'utilisation en panne (500) une fois : la reprise aboutit à « Écran prêt », un seul layout", async () => {
    b.mock.control({
      type: "http",
      method: "GET",
      path: "/api/playlist/usage/layouts/*",
      status: 500,
      times: 1,
    });
    const created = await assignScreen1ToA();
    const done = await runUntilDone(created.id);
    expect(done.status).toBe("succeeded");
    expect(layoutsUsing(playlistOf(b.ids.screen1)?.playlistId)).toHaveLength(1);
  });
});

describe("QA T18 — capture d'écran", () => {
  beforeEach(async () => {
    await syncScreens(b.deps);
  });

  it("`[]` puis l'écran n'envoie jamais l'image (screenShotRequested reste à 1) : pas de succès, message clair sans jargon, rien d'enregistré", async () => {
    const d = b.mock.state.displays.get(1)!;
    // L'écran ne répond jamais : le drapeau reste à 1 quoi que fasse le simulé.
    Object.defineProperty(d, "screenShotRequested", {
      get: () => 1,
      set: () => {},
      configurable: true,
    });
    const j = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    await runNextJob(b.deps, JOB_HANDLERS);
    const after = await job(j.id);
    expect(after.status).not.toBe("succeeded");
    expect(after.error).toBe(CAPTURE_TIMEOUT);
    expect(after.steps.find((s) => s.key === "request")?.status).toBe(
      "succeeded",
    );
    expect(after.steps.find((s) => s.key === "store")?.status).not.toBe(
      "succeeded",
    );
    const message = clientCaptureFailure(after.error);
    expect(message).not.toMatch(JARGON);
    expect(message.length).toBeGreaterThan(10);
    expect(clientCaptureFailure(after.error, "en")).not.toMatch(JARGON);
    expect((await screen(b.ids.screen1)).lastScreenshotPath).toBeNull();
  });

  it("`[]` servi avec un Content-Type texte : capture enregistrée", async () => {
    b.mock.control({
      type: "http",
      method: "PUT",
      path: "/api/display/requestscreenshot/*",
      afterHandler: true,
      status: 200,
      body: "[]",
      contentType: "text/html; charset=UTF-8",
      times: 1,
    });
    const j = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    await runNextJob(b.deps, JOB_HANDLERS);
    expect((await job(j.id)).status).toBe("succeeded");
    expect((await screen(b.ids.screen1)).lastScreenshotPath).toMatch(
      /^screenshots\//,
    );
  });

  it("demande refusée par Xibo (403 durable) : pas de succès, rien d'enregistré, message client générique sans jargon", async () => {
    b.mock.control({
      type: "http",
      method: "PUT",
      path: "/api/display/requestscreenshot/*",
      status: 403,
    });
    const j = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    await runNextJob(b.deps, JOB_HANDLERS);
    const after = await job(j.id);
    expect(after.status).not.toBe("succeeded");
    expect(after.steps.find((s) => s.key === "request")?.status).not.toBe(
      "succeeded",
    );
    expect(clientCaptureFailure(after.error)).not.toMatch(JARGON);
    expect((await screen(b.ids.screen1)).lastScreenshotPath).toBeNull();
  });

  it('réponse 200 inconnue (texte `"ok"`) : erreur, jamais « image enregistrée »', async () => {
    b.mock.control({
      type: "http",
      method: "PUT",
      path: "/api/display/requestscreenshot/*",
      status: 200,
      body: '"ok"',
      contentType: "application/json",
    });
    const j = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    await runNextJob(b.deps, JOB_HANDLERS);
    const after = await job(j.id);
    expect(after.status).not.toBe("succeeded");
    expect(clientCaptureFailure(after.error)).not.toMatch(JARGON);
    expect((await screen(b.ids.screen1)).lastScreenshotPath).toBeNull();
  });

  it("isolation : B ne peut ni demander la capture de l'écran de A, ni voir la demande de A", async () => {
    await expect(
      requestScreenshot(b.ctx.b, b.ids.screen1, data),
    ).rejects.toBeInstanceOf(NotFoundError);
    const j = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    const vusParB = await data.jobs.list(b.ctx.b, { type: "screenshot" });
    expect(vusParB.map((x) => x.id)).not.toContain(j.id);
    await runNextJob(b.deps, JOB_HANDLERS);
    expect((await job(j.id)).status).toBe("succeeded");
    // L'écran de B n'a pas reçu la capture de A.
    expect((await screen(b.ids.screen2)).lastScreenshotPath).toBeNull();
    const demandes = b.mock
      .requests()
      .filter(
        (r) =>
          r.method === "PUT" &&
          r.path.startsWith("/api/display/requestscreenshot/"),
      );
    expect(demandes.map((r) => r.path)).toEqual([
      "/api/display/requestscreenshot/1",
    ]);
  });
});
