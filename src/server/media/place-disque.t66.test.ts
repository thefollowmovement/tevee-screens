// T66 : envoi d'un fichier quand le serveur manque de place. Mesure injectée et
// écritures simulées : le vrai disque n'est jamais rempli.
import { readdir } from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDataAccess } from "@/server/auth";
import type { CurrentSession } from "@/server/auth/session";
import { jobs, media } from "@/server/db/schema";
import { measureFreeSpace } from "@/server/storage/free-space";
import { closeSharedDatabase, createBench, type Bench } from "@/worker/test-utils";
import { handleUploadRequest, SPACE_HEADER } from "./http";
import { defaultMediaDeps, type MediaServiceDeps } from "./import";
import { chunkedStream, MAGIC, padded } from "./test-samples";

const MB = 1024 * 1024;
const FR =
  "Il n'y a plus assez de place sur le serveur pour l'instant\u00a0: l'envoi n'a pas abouti. Votre fichier n'est pas en cause, réessayez plus tard.";

/** Panne simulée à l'écriture : code d'erreur, et nombre d'octets acceptés avant. */
const disk = vi.hoisted(() => ({ code: null as string | null, accepted: 0, opened: 0 }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const open: typeof real.open = async (...args) => {
    const handle = await real.open(...args);
    if (args[1] !== "wx") return handle;
    disk.opened++;
    if (!disk.code) return handle;
    const write = handle.writeFile.bind(handle);
    let written = 0;
    handle.writeFile = async (data, options) => {
      written += (data as Uint8Array).length;
      if (written > disk.accepted) throw Object.assign(new Error(`${disk.code}: write`), { code: disk.code });
      return write(data, options);
    };
    return handle;
  };
  return { ...real, open, default: { ...real, open } };
});

let b: Bench;
let free: () => number;
let deps: MediaServiceDeps;
beforeEach(async () => {
  Object.assign(disk, { code: null, accepted: 0, opened: 0 });
  vi.spyOn(console, "error").mockImplementation(() => {});
  b = await createBench();
  free = () => 2000 * MB;
  deps = {
    data: createDataAccess(b.handle.db),
    storageDir: b.deps.config.storageDir,
    tools: async () => ({ ffmpeg: null, ffprobe: null, canEncodeH264: false }),
    diskReserve: { bytes: 1024 * MB, measure: async () => free() },
  };
});
afterEach(async () => {
  vi.restoreAllMocks();
  await b.close();
});
afterAll(closeSharedDatabase);

async function post(data: Uint8Array, options: { announced?: number | null; locale?: "fr" | "en" } = {}) {
  const announced = options.announced === undefined ? data.length : options.announced;
  const session = {
    ctx: b.ctx.a,
    client: { id: b.ids.A },
    user: { locale: options.locale ?? "fr" },
  } as unknown as CurrentSession;
  const request = new Request("http://localhost:3000/api/medias?nom=menu.png", {
    method: "POST",
    headers: {
      host: "localhost:3000",
      origin: "http://localhost:3000",
      [SPACE_HEADER]: b.ids.A,
      ...(announced === null ? {} : { "content-length": String(announced) }),
    },
    body: chunkedStream(data, MB).stream,
    duplex: "half",
  } as RequestInit);
  const response = await handleUploadRequest(request, session, deps);
  return { status: response.status, body: (await response.json()) as { error?: string } };
}

async function expectNothingKept() {
  expect(await b.handle.db.select().from(media)).toEqual([]);
  expect(await b.handle.db.select().from(jobs)).toEqual([]);
  for (const folder of ["media", "media/incoming"]) {
    const names = await readdir(path.join(deps.storageDir, folder)).catch(() => []);
    expect(names.filter((n) => n !== "incoming")).toEqual([]);
  }
}

describe("avant d'écrire", () => {
  it("la taille annoncée entamerait la réserve : 507, message clair, rien d'ouvert sur le disque", async () => {
    free = () => 1024 * MB + 100;
    const r = await post(padded(MAGIC.png(), 101));
    expect(r).toEqual({ status: 507, body: { ok: false, error: FR } });
    expect(disk.opened).toBe(0);
    await expectNothingKept();
  });

  it("juste assez de place : accepté", async () => {
    free = () => 1024 * MB + 101;
    expect((await post(padded(MAGIC.png(), 101))).status).toBe(201);
  });

  it("taille non annoncée, réserve déjà entamée : même refus, en anglais aussi", async () => {
    free = () => 1024 * MB - 1;
    const r = await post(MAGIC.png(), { announced: null, locale: "en" });
    expect(r.status).toBe(507);
    expect(r.body.error).toMatch(/^There isn't enough space on the server right now/);
    expect(disk.opened).toBe(0);
  });

  it("réserve à 0, ou mesure impossible : pas de refus", async () => {
    deps.diskReserve = { bytes: 0, measure: async () => 0 };
    expect((await post(MAGIC.png())).status).toBe(201);
    deps.diskReserve = { bytes: 1024 * MB, measure: () => Promise.reject(new Error("EIO")) };
    expect((await post(MAGIC.png())).status).toBe(201);
  });

  it("l'application mesure le vrai disque, avec le réglage ; dossier pas encore créé accepté", async () => {
    vi.stubEnv("STORAGE_RESERVE_MB", "7");
    expect(defaultMediaDeps().diskReserve).toEqual({ bytes: 7 * MB, measure: measureFreeSpace });
    vi.unstubAllEnvs();
    expect(await measureFreeSpace(path.join(deps.storageDir, "pas", "encore"))).toBeGreaterThan(0);
  });
});

describe("pendant l'écriture", () => {
  it.each(["ENOSPC", "EDQUOT"])("%s au milieu : 507, même message, fichier provisoire supprimé, aucune ligne", async (code) => {
    Object.assign(disk, { code, accepted: 2 * MB });
    expect(await post(padded(MAGIC.mp4(), 5 * MB))).toEqual({ status: 507, body: { ok: false, error: FR } });
    expect(disk.opened).toBe(1);
    await expectNothingKept();
  });

  it("la place fond pendant la réception (autres envois en même temps) : arrêt avant d'entamer la réserve", async () => {
    let measures = 0;
    free = () => (++measures === 1 ? 2000 * MB : 1000 * MB);
    expect((await post(padded(MAGIC.mp4(), 40 * MB), { announced: null })).status).toBe(507);
    expect(measures).toBe(2);
    await expectNothingKept();
  });

  it("base de données sans place (même disque) : même refus, fichier supprimé", async () => {
    deps.data = {
      ...deps.data,
      media: {
        ...deps.data.media,
        createWithUpload: async () => {
          throw new Error("Failed query", { cause: Object.assign(new Error("disk full"), { code: "53100" }) });
        },
      },
    };
    expect((await post(MAGIC.png())).status).toBe(507);
    await expectNothingKept();
  });

  it("autre erreur d'écriture : toujours une erreur du serveur, pas « plus de place »", async () => {
    Object.assign(disk, { code: "EIO" });
    expect((await post(MAGIC.png())).status).toBe(500);
    await expectNothingKept();
  });
});
