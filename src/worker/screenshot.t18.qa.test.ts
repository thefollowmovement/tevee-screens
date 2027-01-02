// QA T18 : tâche « screenshot » de bout en bout contre le Xibo simulé, qui
// répond comme le vrai Xibo 4.5.6 : PUT /display/requestscreenshot → 200, `[]`
// (aucun objet écran) ; GET /display/screenshot → 200, image/jpeg (~4,8 Ko).
// - capture JPEG réelle (et remplacement d'une ancienne capture PNG) ;
// - `[]` puis `screenShotRequested` qui reste à 1 : délai dépassé, message
//   clair pour le commerçant, jamais un faux « réussi » ;
// - écran d'un autre client (tâche falsifiée), écran hors ligne, pannes 500.
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { jobs, screens } from "@/server/db/schema";
import { CAPTURE_FAILED_GENERIC, CAPTURE_TIMEOUT, clientCaptureFailure } from "@/server/screens/capture-errors";
import { requestScreenshot } from "@/server/screens/screenshot";
import { MAX_SCREENSHOT_BYTES } from "@/server/storage";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { syncScreens } from "./sync";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

/** Vrai JPEG 16×8 (ffmpeg, mjpeg), couleur rose Tevee. */
const JPEG_B64 =
  "/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYwLjMxLjEwMgD/2wBDAAgQEBMQExYWFhYWFhoYGhsbGxoaGhobGxsdHR0iIiIdHR0bGx0dICAiIiUmJSMjIiMmJigoKDAwLi44ODpFRVP/xABMAAEBAAAAAAAAAAAAAAAAAAAAAwEBAQAAAAAAAAAAAAAAAAAAAgcQAQAAAAAAAAAAAAAAAAAAAAARAQAAAAAAAAAAAAAAAAAAAAD/wAARCAAIABADASIAAhEAAxEA/9oADAMBAAIRAxEAPwCwBKu//9k=";
const JPEG = Buffer.from(JPEG_B64, "base64");

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench({ screenshotWaitMs: 300, screenshotPollMs: 20 });
  data = createDataAccess(b.handle.db);
  await syncScreens(b.deps);
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

type Job = typeof jobs.$inferSelect;
const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const screen = async (id: string) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;
const run = () => runNextJob(b.deps, JOB_HANDLERS);
const puts = () => b.mock.requests().filter((r) => r.method === "PUT" && r.path.startsWith("/api/display/requestscreenshot/"));

async function runUntilDone(jobId: string, maxRuns = 6): Promise<Job> {
  for (let i = 0; i < maxRuns; i++) {
    const current = await job(jobId);
    if (current.status === "succeeded" || current.status === "failed") return current;
    if (!(await run())) break;
  }
  return job(jobId);
}

async function screenshotFiles(): Promise<string[]> {
  try {
    return await readdir(path.join(b.deps.config.storageDir, "screenshots"));
  } catch {
    return [];
  }
}

describe("QA T18 — capture JPEG (format du vrai Xibo 4.5.6)", () => {
  it("le Xibo simulé sert une image JPEG en image/jpeg (comme le vrai Xibo)", async () => {
    b.mock.control({ type: "screenshotImage", displayId: 1, base64: JPEG_B64 });
    await b.xibo.requestScreenshot(1);
    await new Promise((r) => setTimeout(r, 80));
    const image = await b.xibo.getScreenshot(1);
    expect(image.contentType).toBe("image/jpeg");
    expect(Buffer.from(image.data).equals(JPEG)).toBe(true);
  });

  it("PUT → [] puis image JPEG : tâche réussie, fichier .jpg identique octet pour octet", async () => {
    b.mock.control({ type: "screenshotImage", displayId: 1, base64: JPEG_B64 });
    const j = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    const done = await runUntilDone(j.id);
    expect(done).toMatchObject({ status: "succeeded", error: null });
    const s = await screen(b.ids.screen1);
    expect(s.lastScreenshotPath).toMatch(/^screenshots\/[0-9a-f-]{36}\.jpg$/);
    const file = await readFile(path.join(b.deps.config.storageDir, s.lastScreenshotPath!));
    expect(file.equals(JPEG)).toBe(true);
  });

  it("ancienne capture PNG puis nouvelle capture JPEG : la PNG est remplacée et supprimée du disque", async () => {
    const j1 = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    expect((await runUntilDone(j1.id)).status).toBe("succeeded");
    const png = (await screen(b.ids.screen1)).lastScreenshotPath!;
    expect(png).toMatch(/\.png$/);

    b.mock.control({ type: "screenshotImage", displayId: 1, base64: JPEG_B64 });
    const j2 = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    expect((await runUntilDone(j2.id)).status).toBe("succeeded");
    const jpg = (await screen(b.ids.screen1)).lastScreenshotPath!;
    expect(jpg).toMatch(/\.jpg$/);
    expect(await screenshotFiles()).toEqual([path.basename(jpg)]);
  });

  it("JPEG trop lourd (> 10 Mo) : jamais enregistré, jamais « réussi »", async () => {
    const lourd = Buffer.concat([JPEG.subarray(0, JPEG.length - 2), Buffer.alloc(MAX_SCREENSHOT_BYTES), Buffer.from([0xff, 0xd9])]);
    b.mock.control({ type: "screenshotImage", displayId: 1, base64: lourd.toString("base64") });
    const j = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    const done = await runUntilDone(j.id);
    expect(done.status).toBe("failed");
    expect((await screen(b.ids.screen1)).lastScreenshotPath).toBeNull();
    expect(await screenshotFiles()).toEqual([]);
  });

  it.each([
    ["GIF", Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00;", "latin1")],
    ["WebP", Buffer.from("RIFF\x1a\x00\x00\x00WEBPVP8 ", "latin1")],
    ["page HTML", Buffer.from("<html>Login</html>")],
    ["JPEG coupé à 2 octets", JPEG.subarray(0, 2)],
  ])("image illisible (%s) : jamais « réussi », rien d'enregistré", async (_titre, octets) => {
    b.mock.control({ type: "screenshotImage", displayId: 1, base64: octets.toString("base64") });
    const j = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    const done = await runUntilDone(j.id);
    expect(done.status).toBe("failed");
    expect((await screen(b.ids.screen1)).lastScreenshotPath).toBeNull();
  });
});

describe("QA T18 — [] mais l'image n'arrive jamais (screenShotRequested reste à 1)", () => {
  /** Xibo répond `[]` (vrai format) mais l'écran n'envoie jamais son image. */
  function demandeSansImage(displayId: number) {
    b.mock.control({
      type: "http",
      path: `/api/display/requestscreenshot/${displayId}`,
      method: "PUT",
      status: 200,
      body: "[]",
      contentType: "application/json",
    });
    b.mock.state.displays.get(displayId)!.screenShotRequested = 1;
  }

  it("délai dépassé à chaque essai : tâche « en échec » avec le message du délai, aucun faux « réussi »", async () => {
    demandeSansImage(1);
    const j = await requestScreenshot(b.ctx.a, b.ids.screen1, data);

    expect(await run()).toBe(true);
    const apres1 = await job(j.id);
    expect(apres1.status).toBe("pending"); // nouvel essai prévu
    expect(apres1.error).toBe(CAPTURE_TIMEOUT);
    expect(apres1.steps.find((s) => s.key === "store")?.status).not.toBe("succeeded");

    const done = await runUntilDone(j.id);
    expect(done.status).toBe("failed");
    expect(done.error).toBe(CAPTURE_TIMEOUT);
    expect(done.attempts).toBe(b.deps.config.jobMaxAttempts);
    expect(puts().length).toBe(b.deps.config.jobMaxAttempts);
    const s = await screen(b.ids.screen1);
    expect(s.lastScreenshotPath).toBeNull();
    expect(s.lastScreenshotAt).toBeNull();
    expect(await screenshotFiles()).toEqual([]);
  });

  it("message montré au commerçant : explication du délai (fr et en), pas le texte générique ni le jargon", async () => {
    const fr = clientCaptureFailure(CAPTURE_TIMEOUT, "fr");
    const en = clientCaptureFailure(CAPTURE_TIMEOUT, "en");
    expect(fr).not.toBe(CAPTURE_FAILED_GENERIC);
    expect(en).not.toBe(clientCaptureFailure(null, "en"));
    for (const texte of [fr, en]) {
      expect(texte.length).toBeGreaterThan(10);
      expect(texte).not.toMatch(/xibo|screenShotRequested|requestscreenshot|PUT|GET|\[\]/i);
    }
  });

  it("ancienne capture conservée telle quelle (date et fichier) quand la nouvelle n'arrive pas", async () => {
    const j1 = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    expect((await runUntilDone(j1.id)).status).toBe("succeeded");
    const avant = await screen(b.ids.screen1);

    demandeSansImage(1);
    const j2 = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    expect((await runUntilDone(j2.id)).status).toBe("failed");
    const apres = await screen(b.ids.screen1);
    expect(apres.lastScreenshotPath).toBe(avant.lastScreenshotPath);
    expect(apres.lastScreenshotAt?.getTime()).toBe(avant.lastScreenshotAt?.getTime());
  });

  it("l'écran se déconnecte juste après la demande ([] reçu) : pas de faux « réussi »", async () => {
    b.mock.control({
      type: "http",
      path: "/api/display/requestscreenshot/1",
      method: "PUT",
      status: 200,
      body: "[]",
      contentType: "application/json",
      afterHandler: true,
    });
    const j = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    // Déconnexion avant que l'image ne parte (délai de collecte du mock : 30 ms).
    const origine = b.deps.xibo.requestScreenshot.bind(b.deps.xibo);
    b.deps.xibo.requestScreenshot = async (id: number) => {
      await origine(id);
      b.mock.control({ type: "displayOffline", displayId: id });
    };
    await run();
    const s = await screen(b.ids.screen1);
    expect((await job(j.id)).status).not.toBe("succeeded");
    expect(s.lastScreenshotPath).toBeNull();
  });
});

describe("QA T18 — pannes de la demande et isolation", () => {
  it("500 sur la demande puis [] : la tâche réessaie et finit « réussie » avec l'image", async () => {
    b.mock.control({ type: "http", path: "/api/display/requestscreenshot/1", method: "PUT", status: 500, times: 1 });
    const j = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    const done = await runUntilDone(j.id);
    expect(done.status).toBe("succeeded");
    expect((await screen(b.ids.screen1)).lastScreenshotPath).toMatch(/\.png$/);
  });

  it("500 persistant : « en échec », jamais « réussi », rien d'enregistré", async () => {
    b.mock.control({ type: "http", path: "/api/display/requestscreenshot/1", method: "PUT", status: 500 });
    const j = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    const done = await runUntilDone(j.id);
    expect(done.status).toBe("failed");
    expect((await screen(b.ids.screen1)).lastScreenshotPath).toBeNull();
  });

  it("délai de la demande dépassé (Xibo ne répond pas) : pas de faux « réussi »", async () => {
    b.mock.control({ type: "http", path: "/api/display/requestscreenshot/1", method: "PUT", delayMs: 1500, body: "[]", contentType: "application/json" });
    const j = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    await run();
    expect((await job(j.id)).status).not.toBe("succeeded");
    expect((await screen(b.ids.screen1)).lastScreenshotPath).toBeNull();
  });

  it("tâche falsifiée (client A, écran du client B dans la charge) : refusée, aucune demande envoyée à Xibo", async () => {
    const j = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    await b.handle.db.update(jobs).set({ payload: { screenId: b.ids.screen2 } }).where(eq(jobs.id, j.id));
    const avant = puts().length;
    await runUntilDone(j.id);
    expect((await job(j.id)).status).toBe("failed");
    expect(puts().length).toBe(avant);
    expect((await screen(b.ids.screen2)).lastScreenshotPath).toBeNull();
  });

  it("client B ne peut pas demander la capture de l'écran 1 (client A) ni de l'écran 3 (client A)", async () => {
    await expect(requestScreenshot(b.ctx.b, b.ids.screen1, data)).rejects.toThrow();
    await expect(requestScreenshot(b.ctx.b, b.ids.screen3, data)).rejects.toThrow();
    while (await run());
    expect(puts()).toHaveLength(0);
  });

  it("écran hors ligne (écran 2, client B) : tâche « en attente », aucune demande envoyée, pas de faux « réussi »", async () => {
    const j = await requestScreenshot(b.ctx.b, b.ids.screen2, data);
    await run();
    const current = await job(j.id);
    expect(current.status).toBe("waiting");
    expect(puts()).toHaveLength(0);
  });
});
