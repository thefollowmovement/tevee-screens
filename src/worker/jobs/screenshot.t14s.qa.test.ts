// QA T14s (critère 1) : pendant une capture, seule une IMAGE trop lourde donne
// « capture trop lourde ». Cas limites contre le Xibo simulé (client Xibo réel,
// PGlite) : image trop lourde après un token renouvelé normalement, token trop
// lourd jusqu'à épuisement des essais, token trop lourd puis image trop lourde
// (le message suit la vraie cause), isolation de la demande de capture.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { MOCK_XIBO_CLIENT_SECRET } from "../../../mock-xibo/defaults";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { jobs, screens } from "@/server/db/schema";
import { requestScreenshot } from "@/server/screens/screenshot";
import { MAX_SCREENSHOT_BYTES } from "@/server/storage";
import { closeSharedDatabase, createBench, type Bench } from "../test-utils";
import { syncScreens } from "../sync";
import { JOB_HANDLERS } from "./handlers";
import { runNextJob } from "./runner";
import { CAPTURE_TOO_LARGE } from "./screenshot";

let b: Bench;
let data: DataAccess;
async function demarrer(config: Parameters<typeof createBench>[0] = {}): Promise<void> {
  b = await createBench(config);
  data = createDataAccess(b.handle.db);
  await syncScreens(b.deps);
}
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const TOKEN_ROUTE = "/api/authorize/access_token";
const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const screen = async (id: string) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;
const tokenRequests = () => b.mock.requests().filter((r) => r.method === "POST" && r.path === TOKEN_ROUTE).length;

/** Réponse de token valide mais plus lourde que 128 Kio, avec le secret recopié dedans. */
const heavyToken = JSON.stringify({
  access_token: "jeton-lourd",
  expires_in: 3600,
  echo: `client_secret=${encodeURIComponent(MOCK_XIBO_CLIENT_SECRET)}`,
  pad: "p".repeat(200 * 1024),
});

/** Avant chaque téléchargement de l'image : token expiré côté Xibo, puis `then()` (pilotage). */
function avantTelechargement(then: () => void): void {
  const original = b.deps.xibo.getScreenshot.bind(b.deps.xibo);
  b.deps.xibo.getScreenshot = async (displayId, options) => {
    b.mock.control({ type: "expireTokens" });
    then();
    return original(displayId, options);
  };
}
const tokenTropLourd = (times?: number) =>
  b.mock.control({ type: "http", path: TOKEN_ROUTE, status: 200, contentType: "application/json", body: heavyToken, times });
const imageTropLourde = (times?: number, skip?: number) =>
  b.mock.control({
    type: "http",
    skip,
    path: "/api/display/screenshot/*",
    method: "GET",
    status: 200,
    contentType: "image/png",
    body: "x".repeat(MAX_SCREENSHOT_BYTES + 1),
    times,
  });

describe("QA T14s — capture : token trop lourd vs image trop lourde", () => {
  it("image trop lourde reçue APRÈS un token renouvelé normalement (401 → nouveau token) : CAPTURE_TOO_LARGE", async () => {
    await demarrer();
    const j = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    // skip: 1 : le premier GET passe au mock normal (401, token expiré) ; le
    // GET rejoué avec le nouveau token reçoit l'image trop lourde.
    avantTelechargement(() => imageTropLourde(1, 1));
    const avant = tokenRequests();
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    // Le token a bien été redemandé avant le téléchargement (scénario voulu).
    expect(tokenRequests()).toBeGreaterThan(avant);
    expect(await job(j.id)).toMatchObject({ status: "pending", attempts: 1, error: CAPTURE_TOO_LARGE });
    expect((await screen(b.ids.screen1)).lastScreenshotPath).toBeNull();
  });

  it("token trop lourd à chaque essai : la tâche finit en échec avec le message du token, jamais « capture trop lourde », sans secret", async () => {
    await demarrer({ jobMaxAttempts: 2 });
    const j = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    // Premier essai : panne au moment du téléchargement ; ensuite token toujours trop lourd.
    avantTelechargement(() => tokenTropLourd());
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    expect(await job(j.id)).toMatchObject({ status: "pending", attempts: 1 });
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    const r = await job(j.id);
    expect(r.status).toBe("failed");
    expect(r.error).toContain("demande de token");
    expect(r.error).not.toBe(CAPTURE_TOO_LARGE);
    expect(r.error).not.toContain("capture");
    for (const forme of [MOCK_XIBO_CLIENT_SECRET, encodeURIComponent(MOCK_XIBO_CLIENT_SECRET)]) {
      expect(r.error).not.toContain(forme);
      expect(JSON.stringify(r)).not.toContain(forme);
    }
    expect((await screen(b.ids.screen1)).lastScreenshotPath).toBeNull();
    // Rien du secret dans les journaux du worker non plus.
    for (const l of b.logs) expect(l.message).not.toContain(MOCK_XIBO_CLIENT_SECRET);
  });

  it("token trop lourd au 1er essai puis image trop lourde au 2e : le message suit la vraie cause à chaque fois", async () => {
    await demarrer();
    const j = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    let essai = 0;
    avantTelechargement(() => {
      essai++;
      if (essai === 1) tokenTropLourd(1);
      else imageTropLourde(1);
    });
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    const r1 = await job(j.id);
    expect(r1).toMatchObject({ status: "pending", attempts: 1 });
    expect(r1.error).toContain("demande de token");

    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    expect(await job(j.id)).toMatchObject({ status: "pending", attempts: 2, error: CAPTURE_TOO_LARGE });

    // 3e essai sans panne : réussite, image enregistrée.
    b.deps.xibo.getScreenshot = Object.getPrototypeOf(b.deps.xibo).getScreenshot.bind(b.deps.xibo);
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    expect(await job(j.id)).toMatchObject({ status: "succeeded", error: null });
    expect((await screen(b.ids.screen1)).lastScreenshotPath).not.toBeNull();
  });

  it("token trop lourd dès la demande de capture (avant tout téléchargement) : message du token, réessayable", async () => {
    await demarrer();
    const j = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    b.mock.control({ type: "expireTokens" });
    tokenTropLourd(1);
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    const r = await job(j.id);
    expect(r).toMatchObject({ status: "pending", attempts: 1 });
    expect(r.error).toContain("demande de token");
    expect(r.error).not.toContain(MOCK_XIBO_CLIENT_SECRET);
    expect(b.mock.requests().filter((q) => q.path.startsWith("/api/display/requestscreenshot/"))).toHaveLength(0);
  });

  it("isolation inchangée : le client B ne peut pas demander la capture de l'écran de A", async () => {
    await demarrer();
    await expect(requestScreenshot(b.ctx.b, b.ids.screen1, data)).rejects.toThrow();
    expect(await b.handle.db.select().from(jobs)).toHaveLength(0);
  });
});
