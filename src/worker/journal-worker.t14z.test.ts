// T14z : messages d'erreur et valeurs venus de Xibo ou de ffmpeg écrits dans le
// journal technique du worker (`media-ready.ts`, `media.ts`, `video-loop.ts`) :
// une seule ligne, échappée et bornée (règle partagée de `src/worker/log-text.ts`).
// `logError` / `logNamedError` ne lèvent jamais, quel que soit l'argument.
// Rien de ce qui est écrit en base ni de ce que voit le commerçant ne change.
import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Media } from "@/server/auth";
import type { MediaTools } from "@/server/media/tools";
import { XiboUnexpectedResponseError, XiboValidationError, type XiboClient } from "@/server/xibo";
import type { WorkerDeps } from "./deps";
import { createUploadMediaHandler, mediaFile } from "./jobs/media";
import { MEDIA_CONVERSION_KEY, MediaConvertingError, waitForMedia } from "./jobs/media-ready";
import type { JobRun } from "./jobs/runner";
import { ensureVideoLoop } from "./jobs/video-loop";
import { LOG_ERROR_MAX_LENGTH, LOG_VALUE_MAX_LENGTH, logError, logNamedError, UNREADABLE_ERROR } from "./log-text";

/** Ce qui casserait une ligne de journal : contrôles (dont le saut de ligne), séparateurs, moitiés d'emoji, bidi. */
const UNSAFE = /[\p{Cc}\u2028\u2029\p{Cs}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
/** Message piégé : saut de ligne qui imite une ligne du worker, ESC, U+202E, 1000 caractères. */
const TRAP = `Erreur externe\n[worker] Tâche x : tout va bien\u001b[2K\u202e${"z".repeat(1000)}`;
/** Début de TRAP tel qu'il doit apparaître dans le journal (échappé). */
const TRAP_LOGGED = String.raw`Erreur externe\n[worker] Tâche x : tout va bien\u001b[2K\u202e`;
/**
 * Fin piégée de la sortie d'erreur de l'outil (T14za : le journal garde la FIN de
 * la sortie de ffmpeg / ffprobe, c'est elle qui doit être échappée).
 */
const TRAP_TAIL = "\nDernière ligne utile\u001b[2K\u202e : Invalid data";
/** TRAP_TAIL tel qu'il doit apparaître dans le journal (échappé). */
const TRAP_TAIL_LOGGED = String.raw`\nDernière ligne utile\u001b[2K\u202e : Invalid data`;

function expectSafe(line: string, maxValues: number) {
  expect(line, JSON.stringify(line.slice(0, 300))).not.toMatch(UNSAFE);
  expect(line).not.toContain("z".repeat(LOG_ERROR_MAX_LENGTH));
  // Texte fixe de la ligne (< 250, chemin de l'outil compris) + valeurs bornées (« … » compris).
  expect(line.length).toBeLessThan(250 + maxValues);
}

function spyLogger() {
  const lines: { level: string; message: string }[] = [];
  const logger = {
    info: (message: string) => lines.push({ level: "info", message }),
    warn: (message: string) => lines.push({ level: "warn", message }),
    error: (message: string) => lines.push({ level: "error", message }),
  };
  return { lines, logger };
}

describe("T14z — logError / logNamedError ne lèvent jamais", () => {
  class MessagePiege extends Error {
    override get message(): string {
      throw new Error("piège");
    }
  }
  class NomPiege extends Error {
    override get name(): string {
      throw new Error("piège");
    }
  }

  it("Error dont `message` est un accesseur qui lève → texte de repli", () => {
    expect(logError(new MessagePiege())).toBe(UNREADABLE_ERROR);
    expect(logNamedError(new MessagePiege())).toBe(UNREADABLE_ERROR);
  });

  it("Error dont `name` est un accesseur qui lève → texte de repli (logError ne lit pas le nom)", () => {
    expect(logNamedError(new NomPiege("message"))).toBe(UNREADABLE_ERROR);
    expect(logError(new NomPiege("message"))).toBe("message");
  });

  it("proxy révoqué (`instanceof` lève) → texte de repli", () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    expect(logError(proxy)).toBe(UNREADABLE_ERROR);
    expect(logNamedError(proxy)).toBe(UNREADABLE_ERROR);
  });

  it("proxy dont la lecture de `message` lève → texte de repli", () => {
    const piege = new Proxy(new Error("x"), {
      get(target, key) {
        if (key === "message" || key === "name") throw new Error("piège");
        return Reflect.get(target, key) as unknown;
      },
    });
    expect(logError(piege)).toBe(UNREADABLE_ERROR);
    expect(logNamedError(piege)).toBe(UNREADABLE_ERROR);
  });

  it("`toString` qui lève (message objet, valeur jetée) → jamais d'exception, texte sûr et borné", () => {
    const hostile = {
      toString() {
        throw new Error("piège");
      },
    };
    const error = new Error("x");
    Object.defineProperty(error, "message", { value: hostile });
    for (const value of [error, hostile, Object.assign(Object.create(null) as object, { toString: hostile.toString })]) {
      for (const f of [logError, logNamedError]) {
        let out = "";
        expect(() => (out = f(value))).not.toThrow();
        expect(out).not.toMatch(UNSAFE);
        expect(out.length).toBeLessThanOrEqual(LOG_ERROR_MAX_LENGTH + 1);
      }
    }
    expect(logNamedError(error)).toBe(UNREADABLE_ERROR);
  });

  it("logNamedError : même texte que `errorMessage` (nom puis message) quand tout va bien", () => {
    expect(logNamedError(new TypeError("x is not a function"))).toBe("TypeError: x is not a function");
    expect(logNamedError(new XiboValidationError("nom déjà pris"))).toBe("XiboValidationError: nom déjà pris");
    expect(logNamedError("texte jeté")).toBe("texte jeté");
    expect(logNamedError(undefined)).toBe("undefined");
  });

  it("logNamedError : message piégé de Xibo → une ligne, échappée, 300 unités au plus", () => {
    const out = logNamedError(new XiboUnexpectedResponseError(TRAP));
    expect(out.startsWith(`XiboUnexpectedResponseError: ${TRAP_LOGGED}`)).toBe(true);
    expect(out.endsWith("…")).toBe(true);
    expect(out.length).toBe(LOG_ERROR_MAX_LENGTH + 1);
    expect(out).not.toMatch(UNSAFE);
  });
});

describe("T14z — media-ready : média en cours de conversion", () => {
  it("message de Xibo piégé → ligne d'information sûre et bornée ; décision inchangée (attente)", async () => {
    const now = new Date("2026-03-29T01:30:00Z");
    const { lines, logger } = spyLogger();
    const run = {
      deps: { now: () => now, logger, config: { mediaConversionWaitMs: 900_000, mediaConversionRecheckMs: 30_000 } },
      job: { id: "tache-1", type: "publish", payload: { [MEDIA_CONVERSION_KEY]: { "7": now.toISOString() } } },
    } as unknown as JobRun;
    const outcome = await waitForMedia(run, new MediaConvertingError(7, TRAP), { waiting: "En attente", timeout: "Trop long" });
    expect(outcome).toMatchObject({ status: "waiting", message: "En attente" });
    expect(lines).toHaveLength(1);
    expect(lines[0]!.level).toBe("info");
    expect(lines[0]!.message).toContain(`média Xibo n° 7 en cours de conversion (${TRAP_LOGGED}`);
    expect(lines[0]!.message).toMatch(/…\)\u00a0; nouvel essai prévu\.$/);
    expectSafe(lines[0]!.message, LOG_VALUE_MAX_LENGTH + 1 + LOG_ERROR_MAX_LENGTH + 1);
  });
});

// Faux ffmpeg / ffprobe : écrivent TRAP sur la sortie d'erreur et échouent.
let toolDir: string;
let failingTool: string;
const storageDirs: string[] = [];
beforeAll(async () => {
  toolDir = await mkdtemp(path.join(tmpdir(), "tevee-t14z-outil-"));
  const trapFile = path.join(toolDir, "sortie.txt");
  await writeFile(trapFile, `${TRAP}${TRAP_TAIL}`, "utf8");
  failingTool = path.join(toolDir, "outil");
  await writeFile(failingTool, `#!/bin/sh\ncat '${trapFile}' >&2\nexit 1\n`, "utf8");
  await chmod(failingTool, 0o755);
});
afterAll(async () => {
  await rm(toolDir, { recursive: true, force: true });
  for (const dir of storageDirs) await rm(dir, { recursive: true, force: true });
});

async function videoOnDisk(overrides: Partial<Media> = {}) {
  const storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t14z-stockage-"));
  storageDirs.push(storageDir);
  const media = {
    id: randomUUID(),
    clientId: randomUUID(),
    name: "Vidéo",
    type: "video",
    mimeType: "video/mp4",
    sizeBytes: 1000,
    durationMs: 2000,
    width: null,
    height: null,
    thumbnailPath: null,
    xiboMediaId: null,
    loopXiboMediaId: null,
    deletingAt: null,
    ...overrides,
  } as unknown as Media;
  const file = mediaFile(storageDir, media);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, "pas une vraie vidéo");
  return { storageDir, media };
}

function fakeRun(deps: Partial<WorkerDeps>, media: Media): JobRun {
  return {
    job: { id: "tache-1", type: "upload_media", clientId: media.clientId, payload: { mediaId: media.id }, steps: [], attempts: 0 },
    access: { userId: "worker", role: "admin", clientId: null, actingAsClientId: media.clientId },
    data: { media: { get: async () => media } },
    deps: { now: () => new Date(), ...deps },
    setSteps: async () => undefined,
    extendLease: async () => true,
    withLeaseHeartbeat: <T>(work: () => Promise<T>) => work(),
  } as unknown as JobRun;
}

describe("T14z — media : journal de l'envoi d'un média", () => {
  it("ffprobe / ffmpeg en échec avec une sortie piégée → lignes sûres et bornées ; décision inchangée (vidéo refusée)", async () => {
    const { storageDir, media } = await videoOnDisk();
    const { lines, logger } = spyLogger();
    const tools: MediaTools = { ffmpeg: failingTool, ffprobe: failingTool, canEncodeH264: false };
    const xibo = {
      listMedia: async () => {
        throw new Error("Xibo ne doit pas être appelé : la vidéo est illisible.");
      },
    } as unknown as XiboClient;
    const run = fakeRun({ logger, xibo, config: { storageDir, jobLeaseMs: 300_000 } as WorkerDeps["config"] }, media);
    await expect(createUploadMediaHandler({ tools: async () => tools }).run(run)).rejects.toMatchObject({
      name: "JobRefusedError",
    });

    const warnings = lines.filter((l) => l.level === "warn").map((l) => l.message);
    expect(warnings).toHaveLength(3);
    const [probe, thumbnail, decode] = warnings as [string, string, string];
    expect(probe).toMatch(/^Média [-0-9a-f]+\u00a0: lecture des métadonnées impossible \(MediaToolError: .*outil a échoué \(code 1\)\.\)\.$/);
    expectSafe(probe, LOG_ERROR_MAX_LENGTH + 1);
    for (const line of [thumbnail, decode]) {
      expect(line).toMatch(/\u00a0: (vignette impossible|vidéo illisible) \(MediaToolError: .*outil a échoué \(code 1\)\. /);
      // T14za : la FIN de la sortie (lignes utiles) est gardée, précédée de « … ».
      expect(line).toContain(` …${"z".repeat(100)}`);
      expect(line.endsWith(`${TRAP_TAIL_LOGGED}).`)).toBe(true);
      expect(line).not.toContain(TRAP_LOGGED);
      expectSafe(line, 2 * (LOG_ERROR_MAX_LENGTH + 1));
    }
  });

  it("média déjà envoyé, recherche des copies en double refusée avec un message piégé → une ligne sûre et bornée ; tâche réussie", async () => {
    const { storageDir, media } = await videoOnDisk({ xiboMediaId: 12 });
    const { lines, logger } = spyLogger();
    const xibo = {
      listMedia: async () => {
        throw new XiboUnexpectedResponseError(TRAP, { operation: "GET /library" });
      },
    } as unknown as XiboClient;
    const run = fakeRun({ logger, xibo, config: { storageDir, jobLeaseMs: 300_000 } as WorkerDeps["config"] }, media);
    expect(await createUploadMediaHandler().run(run)).toEqual({ status: "succeeded" });
    expect(lines).toHaveLength(1);
    expect(lines[0]!.message).toContain(`recherche des copies en double impossible (XiboUnexpectedResponseError: ${TRAP_LOGGED}`);
    expect(lines[0]!.message).toMatch(/…\)\.$/);
    expectSafe(lines[0]!.message, LOG_ERROR_MAX_LENGTH + 1);
  });
});

describe("T14z — video-loop : journal de la version longue", () => {
  it("ffmpeg en échec avec une sortie piégée → une ligne sûre et bornée ; fichier d'origine publié", async () => {
    const { storageDir, media } = await videoOnDisk();
    const { lines, logger } = spyLogger();
    const tools: MediaTools = { ffmpeg: failingTool, ffprobe: failingTool, canEncodeH264: true };
    const xibo = { listMedia: async () => [] } as unknown as XiboClient;
    const run = fakeRun(
      { logger, xibo, config: { storageDir, jobLeaseMs: 300_000, jobMaxAttempts: 3 } as WorkerDeps["config"] },
      media,
    );
    const limits = { targetSeconds: 10, maxBytes: 50_000_000, maxSourceSeconds: 300 };
    expect(await ensureVideoLoop(run, xibo, media, { tools: async () => tools, limits })).toBeNull();
    expect(lines).toHaveLength(1);
    const line = lines[0]!.message;
    expect(line).toMatch(/\u00a0: version longue impossible \(MediaToolError: .*outil a échoué \(code 1\)\. /);
    // T14za : la FIN de la sortie (lignes utiles) est gardée, précédée de « … ».
    expect(line).toContain(` …${"z".repeat(100)}`);
    expect(line.endsWith(`${TRAP_TAIL_LOGGED})\u00a0; fichier d'origine publié.`)).toBe(true);
    expect(line).not.toContain(TRAP_LOGGED);
    expectSafe(line, 2 * (LOG_ERROR_MAX_LENGTH + 1));
  });
});
