// T14s : pendant une capture, seule une IMAGE trop lourde devient « capture
// trop lourde ». Si c'est le nouveau token demandé juste avant le
// téléchargement (token expiré côté Xibo) qui dépasse son plafond, la tâche
// garde le message du token (sans secret) et suit la règle habituelle des
// erreurs Xibo (réessayable). Contre le Xibo simulé, client Xibo réel, PGlite.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MOCK_XIBO_CLIENT_SECRET } from "../../../mock-xibo/defaults";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { jobs, screens } from "@/server/db/schema";
import { requestScreenshot } from "@/server/screens/screenshot";
import { MAX_SCREENSHOT_BYTES } from "@/server/storage";
import { XiboResponseTooLargeError, XiboTokenResponseTooLargeError, XiboUnexpectedResponseError } from "@/server/xibo";
import { closeSharedDatabase, createBench, type Bench } from "../test-utils";
import { syncScreens } from "../sync";
import { JOB_HANDLERS } from "./handlers";
import { runNextJob, type JobRun } from "./runner";
import { CAPTURE_TOO_LARGE, captureAndStore } from "./screenshot";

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

const TOKEN_ROUTE = "/api/authorize/access_token";

/** Erreur levée par `promise` (le test échoue si elle réussit). */
async function failure(promise: Promise<unknown>): Promise<Error> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e as Error,
  );
  if (!error) throw new Error("une erreur était attendue");
  return error;
}
const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const screen = async (id: string) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;

/** Réponse de token valide mais plus lourde que `MAX_TOKEN_BODY_BYTES` (128 Kio), avec le secret dedans. */
const heavyToken = JSON.stringify({
  access_token: "jeton-lourd",
  expires_in: 3600,
  note: MOCK_XIBO_CLIENT_SECRET,
  pad: "p".repeat(200 * 1024),
});

/**
 * Juste avant le téléchargement de l'image : le token en cache expire côté
 * Xibo (401) et la nouvelle demande de token reçoit une réponse trop lourde.
 */
function expireTokenBeforeDownload(): void {
  const original = b.deps.xibo.getScreenshot.bind(b.deps.xibo);
  b.deps.xibo.getScreenshot = async (displayId, options) => {
    b.mock.control({ type: "expireTokens" });
    b.mock.control({
      type: "http",
      path: TOKEN_ROUTE,
      status: 200,
      contentType: "application/json",
      body: heavyToken,
      times: 1,
    });
    return original(displayId, options);
  };
}

describe("capture : token trop lourd ≠ capture trop lourde (T14s)", () => {
  it("captureAndStore : l'erreur du token remonte telle quelle, pas CAPTURE_TOO_LARGE", async () => {
    expireTokenBeforeDownload();
    const screen1 = await screen(b.ids.screen1);
    const error = await failure(captureAndStore(b.deps, b.deps.xibo, screen1));
    expect(error).toBeInstanceOf(XiboTokenResponseTooLargeError);
    // Sous-classe : les appelants qui attrapent `XiboResponseTooLargeError` la voient encore.
    expect(error).toBeInstanceOf(XiboResponseTooLargeError);
    expect(error.message).not.toBe(CAPTURE_TOO_LARGE);
    expect(error.message).toContain("demande de token");
    expect(error.message).not.toContain(MOCK_XIBO_CLIENT_SECRET);
    expect((error as XiboTokenResponseTooLargeError).operation).toBe("POST /authorize/access_token");
    // Le scénario est bien celui voulu : demande de capture faite, image jamais téléchargée.
    const paths = b.mock.requests().map((r) => `${r.method} ${r.path}`);
    expect(paths.filter((p) => p.startsWith("PUT /api/display/requestscreenshot/"))).toHaveLength(1);
    expect(paths.filter((p) => p === `POST ${TOKEN_ROUTE}`)).toHaveLength(2);
    expect((await screen(b.ids.screen1)).lastScreenshotPath).toBeNull();
  });

  it("tâche « screenshot » : message du token, réessayable (règle des erreurs Xibo), rien d'enregistré", async () => {
    const j = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    expireTokenBeforeDownload();
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    const r = await job(j.id);
    // XiboUnexpectedResponseError → réessayable : la tâche repasse « à faire ».
    expect(XiboTokenResponseTooLargeError.prototype).toBeInstanceOf(XiboUnexpectedResponseError);
    expect(r).toMatchObject({ status: "pending", attempts: 1 });
    expect(r.error).not.toBe(CAPTURE_TOO_LARGE);
    expect(r.error).toContain("demande de token");
    expect(r.error).not.toContain(MOCK_XIBO_CLIENT_SECRET);
    expect(r.steps.find((s) => s.key === "wait")!.status).toBe("failed");
    expect((await screen(b.ids.screen1)).lastScreenshotPath).toBeNull();

    // La panne était passagère : la nouvelle tentative réussit.
    b.deps.xibo.getScreenshot = Object.getPrototypeOf(b.deps.xibo).getScreenshot.bind(b.deps.xibo);
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    expect(await job(j.id)).toMatchObject({ status: "succeeded", error: null });
  });

  it("image trop lourde (client et Xibo simulé réels) : toujours CAPTURE_TOO_LARGE", async () => {
    const j = await requestScreenshot(b.ctx.a, b.ids.screen1, data);
    b.mock.control({
      type: "http",
      path: "/api/display/screenshot/*",
      method: "GET",
      status: 200,
      contentType: "image/png",
      body: "x".repeat(MAX_SCREENSHOT_BYTES + 1),
    });
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    const r = await job(j.id);
    expect(r).toMatchObject({ status: "pending", attempts: 1, error: CAPTURE_TOO_LARGE });
    expect((await screen(b.ids.screen1)).lastScreenshotPath).toBeNull();
  });

  it("un XiboResponseTooLargeError ordinaire reste CAPTURE_TOO_LARGE, le token trop lourd non (client simulé)", async () => {
    const screen1 = { id: b.ids.screen1, clientId: b.ids.A, xiboDisplayId: 1 };
    const fake = (error: Error) =>
      ({
        requestScreenshot: vi.fn(async () => ({})),
        listDisplays: vi.fn(async () => [{ displayId: 1, screenShotRequested: 0 }]),
        getScreenshot: vi.fn(async () => {
          throw error;
        }),
      }) as unknown as JobRun["deps"]["xibo"];
    const op = { operation: "POST /authorize/access_token" };
    const token = await failure(captureAndStore(b.deps, fake(new XiboTokenResponseTooLargeError("token lourd", op)), screen1));
    expect(token.message).toBe("token lourd");
    const image = await failure(captureAndStore(b.deps, fake(new XiboResponseTooLargeError("image lourde")), screen1));
    expect(image.message).toBe(CAPTURE_TOO_LARGE);
  });
});
