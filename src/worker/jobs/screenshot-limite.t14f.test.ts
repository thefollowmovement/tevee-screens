// T14f (reprise T05a) : la capture est demandée à Xibo avec la limite de
// taille (coupure pendant le téléchargement) ; une réponse trop lourde garde
// le même effet qu'avant (échec réessayable, même message, rien d'enregistré).
import { describe, expect, it, vi } from "vitest";
import { MAX_SCREENSHOT_BYTES } from "@/server/storage";
import { XiboResponseTooLargeError, type XiboClient } from "@/server/xibo";
import { JobRetryableError, type JobRun } from "./runner";
import { CAPTURE_TOO_LARGE, captureAndStore, fetchScreenshotImage } from "./screenshot";

function fakeXibo(getScreenshot: XiboClient["getScreenshot"]): XiboClient {
  return {
    requestScreenshot: vi.fn(async () => ({})),
    listDisplays: vi.fn(async () => [{ displayId: 7, screenShotRequested: 0 }]),
    getScreenshot,
  } as unknown as XiboClient;
}

const deps = {
  config: { screenshotWaitMs: 1000, screenshotPollMs: 1, storageDir: "/dossier-jamais-utilise" },
  now: () => new Date("2026-03-29T01:30:00Z"),
  sleep: async () => undefined,
  db: new Proxy({}, { get: () => { throw new Error("la base ne doit pas être touchée"); } }),
} as unknown as JobRun["deps"];

const screen = { id: "ecran-1", clientId: "client-a", xiboDisplayId: 7 };

describe("capture : limite de taille transmise au client Xibo", () => {
  it("fetchScreenshotImage demande la limite MAX_SCREENSHOT_BYTES", async () => {
    const getScreenshot = vi.fn(async () => ({ contentType: "image/png", data: new Uint8Array([1]) }));
    await fetchScreenshotImage(fakeXibo(getScreenshot), 7);
    expect(getScreenshot).toHaveBeenCalledWith(7, { maxBytes: MAX_SCREENSHOT_BYTES });
  });

  it("réponse coupée car trop lourde → échec réessayable, message d'avant, base non touchée", async () => {
    const getScreenshot = vi.fn(async () => {
      throw new XiboResponseTooLargeError("trop gros", { operation: "GET /display/screenshot/{displayId}" });
    });
    const error = await captureAndStore(deps, fakeXibo(getScreenshot), screen).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JobRetryableError);
    expect((error as Error).message).toBe(CAPTURE_TOO_LARGE);
    expect(CAPTURE_TOO_LARGE).toMatch(/10 Mo/);
  });

  it("client qui ignorerait la limite : seconde barrière après lecture, même message", async () => {
    const getScreenshot = vi.fn(async () => ({ contentType: "image/png", data: new Uint8Array(MAX_SCREENSHOT_BYTES + 1) }));
    const error = await captureAndStore(deps, fakeXibo(getScreenshot), screen).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(JobRetryableError);
    expect((error as Error).message).toBe(CAPTURE_TOO_LARGE);
  });
});
