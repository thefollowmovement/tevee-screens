// QA T07a, tour 2 (côté serveur) : limites exactes des dimensions (vidéo
// 4096×2304, image de 100 Mpx), fichiers coupés à l'import, identifiants
// piégés sur toutes les fonctions publiques de la médiathèque, état « en
// cours de suppression » vu par l'admin dans l'espace d'un client.
// Tests uniquement.
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  AccessDeniedError,
  createDataAccess,
  MEDIA_BEING_DELETED,
  NotFoundError,
  ValidationError,
  type AccessContext,
  type DataAccess,
} from "@/server/auth";
import { campaigns, jobs, media as mediaTable } from "@/server/db/schema";
import { closeSharedDatabase, createBench, type Bench } from "@/worker/test-utils";
import { deleteMedia } from "./delete";
import { openMediaFile } from "./files";
import { VIDEO_TOO_LARGE_DIMENSIONS } from "./formats";
import { importMedia, MediaRejectedError, TOO_MANY_PIXELS, UNREADABLE_FILE, type MediaServiceDeps } from "./import";
import { HAS_FFMPEG, MAGIC, TEST_FFMPEG } from "./test-samples";
import { detectMediaTools, NO_MEDIA_TOOLS, type MediaTools } from "./tools";

let b: Bench;
let data: DataAccess;
let deps: MediaServiceDeps;
let realTools: MediaTools;
let scratch: string;

beforeAll(async () => {
  realTools = await detectMediaTools();
  scratch = await mkdtemp(path.join(tmpdir(), "tevee-qa-t07a-t2-"));
}, 60_000);
beforeEach(async () => {
  b = await createBench();
  data = createDataAccess(b.handle.db);
  deps = { data, storageDir: b.deps.config.storageDir, tools: async () => NO_MEDIA_TOOLS };
}, 60_000);
afterEach(async () => {
  await b?.close();
}, 60_000);
afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
  await closeSharedDatabase();
});

const allMedia = () => b.handle.db.select().from(mediaTable);
const allJobs = () => b.handle.db.select().from(jobs);
const filesIn = (folder: string) => readdir(path.join(b.deps.config.storageDir, folder)).catch(() => [] as string[]);

async function expectRejected(promise: Promise<unknown>, message: string) {
  const error = await promise.catch((e: unknown) => e);
  expect(error, String(error)).toBeInstanceOf(MediaRejectedError);
  expect((error as Error).message).toBe(message);
  expect(await allMedia()).toHaveLength(0);
  expect(await allJobs()).toHaveLength(0);
  expect(await filesIn("media/incoming")).toEqual([]);
}

/** Fichier produit par ffmpeg (sortie dans le dossier de travail). */
async function generated(name: string, args: string[]): Promise<Uint8Array> {
  const out = path.join(scratch, name);
  const r = spawnSync(TEST_FFMPEG, ["-v", "error", "-y", ...args, out], { stdio: ["ignore", "ignore", "pipe"] });
  if (r.status !== 0) throw new Error(`ffmpeg : ${r.stderr?.toString()}`);
  return new Uint8Array(await readFile(out));
}

/** Vidéo d'une image, aux dimensions exactes demandées (4:4:4 : dimensions impaires possibles). */
function videoOf(width: number, height: number): Promise<Uint8Array> {
  return generated(`v-${width}x${height}.mp4`, [
    // La source « color » arrondit aux dimensions paires : on recadre à la taille exacte.
    "-f", "lavfi", "-i", `color=c=blue:s=${width + 2}x${height + 2}:r=1`,
    "-vf", `format=yuv444p,crop=${width}:${height}:0:0`,
    "-frames:v", "1", "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv444p", "-f", "mp4",
  ]);
}

// ─── Limites exactes ──────────────────────────────────────────────────────

describe.runIf(HAS_FFMPEG)("QA T07a tour 2 — dimensions maximales des vidéos", () => {
  const cases: [number, number, boolean][] = [
    [4096, 2304, true],
    [2304, 4096, true],
    [4097, 2304, false],
    [4096, 2305, false],
    [2304, 4097, false],
    [2305, 4096, false],
  ];
  for (const [w, h, accepted] of cases) {
    it(`${w}×${h} : ${accepted ? "acceptée" : "refusée"}`, async () => {
      deps.tools = async () => realTools;
      const video = await videoOf(w, h);
      const promise = importMedia(b.ctx.a, { fileName: `v-${w}x${h}.mp4`, buffer: video }, deps);
      if (accepted) {
        const { media, job } = await promise;
        expect(media).toMatchObject({ type: "video", mimeType: "video/mp4" });
        expect(job.type).toBe("upload_media");
      } else {
        await expectRejected(promise, VIDEO_TOO_LARGE_DIMENSIONS);
      }
    }, 60_000);
  }
});

describe.runIf(HAS_FFMPEG)("QA T07a tour 2 — image de 100 millions de pixels", () => {
  it("10000×10000 (100 Mpx pile) acceptée ; 10000×10001 refusée", async () => {
    deps.tools = async () => realTools;
    const exact = await generated("100mpx.png", [
      "-f", "lavfi", "-i", "color=c=white:s=10000x10000:r=1", "-vf", "format=gray", "-frames:v", "1", "-pix_fmt", "gray",
    ]);
    const { media } = await importMedia(b.ctx.a, { fileName: "grande.png", buffer: exact }, deps);
    expect(media).toMatchObject({ type: "image", mimeType: "image/png" });

    await b.handle.db.delete(jobs);
    await b.handle.db.delete(mediaTable);
    const over = await generated("100mpx-plus.png", [
      "-f", "lavfi", "-i", "color=c=white:s=10000x10002:r=1", "-vf", "format=gray,crop=10000:10001:0:0", "-frames:v", "1", "-pix_fmt", "gray",
    ]);
    await expectRejected(importMedia(b.ctx.a, { fileName: "trop.png", buffer: over }, deps), TOO_MANY_PIXELS);
  }, 120_000);
});

// ─── Fichiers coupés à l'import ───────────────────────────────────────────

describe.runIf(HAS_FFMPEG)("QA T07a tour 2 — fichiers coupés à l'import", () => {
  it("MP4 non « faststart » coupé (index à la fin, perdu) : refusé, fichier illisible", async () => {
    deps.tools = async () => realTools;
    const full = await generated("long.mp4", [
      "-f", "lavfi", "-i", "testsrc=size=320x240:rate=25", "-t", "3",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    ]);
    const cut = full.subarray(0, Math.floor(full.length * 0.8));
    await expectRejected(importMedia(b.ctx.a, { fileName: "coupe.mp4", buffer: cut }, deps), UNREADABLE_FILE);
  }, 60_000);

  for (const ratio of [0.5, 0.9]) {
    it(`JPEG coupé à ${ratio * 100} % : refusé, fichier illisible`, async () => {
      deps.tools = async () => realTools;
      const full = await generated(`photo-${ratio}.jpg`, ["-f", "lavfi", "-i", "testsrc=size=1280x720:rate=1", "-frames:v", "1", "-q:v", "2"]);
      const cut = full.subarray(0, Math.floor(full.length * ratio));
      await expectRejected(importMedia(b.ctx.a, { fileName: "photo.jpg", buffer: cut }, deps), UNREADABLE_FILE);
    }, 60_000);
  }
});

// ─── Identifiants piégés sur toutes les fonctions publiques ──────────────

describe("QA T07a tour 2 — identifiants piégés", () => {
  const stringTraps = [
    "",
    " ",
    "..",
    "../../etc/passwd",
    "' OR '1'='1",
    "%",
    "_",
    "*",
    "a\u0000b",
    "x".repeat(10_000),
    "00000000-0000-0000-0000-000000000000",
  ];
  const nonStringTraps: unknown[] = [null, undefined, 42, {}, [], ["x"], { $ne: null }, true];

  /** Le média de A et son état d'origine (rien ne doit bouger). */
  async function mediaOfA() {
    const { media } = await importMedia(b.ctx.a, { fileName: "a.png", buffer: MAGIC.png() }, deps);
    await b.handle.db.delete(jobs);
    return media;
  }

  /** Refus attendus mais non conformes (accepté, ou erreur technique), relevés pour un seul message lisible. */
  let problems: string[] = [];
  beforeEach(() => {
    problems = [];
  });
  const expectSafeRefusal = async (label: string, promise: Promise<unknown>) => {
    const error = await promise.then(
      () => new Error("accepté"),
      (e: unknown) => e,
    );
    const ok = error instanceof NotFoundError || error instanceof ValidationError || error instanceof AccessDeniedError;
    if (!ok) problems.push(`${label} → ${String(error).split("\n")[0]!.slice(0, 80)}`);
  };

  it("id piégé (chaîne) ou id existant d'un autre client : refus propre partout, rien n'est modifié", async () => {
    const media = await mediaOfA();
    const [campaign] = await b.handle.db
      .insert(campaigns)
      .values({ clientId: b.ids.B, name: "Promo B", frequency: "once", allDay: true, startDate: "2026-10-25", mode: "replace" })
      .returning();
    const ids = [...stringTraps, media.id.toUpperCase(), ` ${media.id}`, `${media.id}\n`, media.id];
    const ctx: AccessContext = b.ctx.b; // B : aucun de ces identifiants n'est à lui
    for (const id of ids) {
      const l = JSON.stringify(id.slice(0, 40));
      await expectSafeRefusal(`openMediaFile ${l}`, openMediaFile(ctx, id, "original", deps));
      await expectSafeRefusal(`openMediaFile vignette ${l}`, openMediaFile(ctx, id, "thumbnail", deps));
      await expectSafeRefusal(`deleteMedia ${l}`, deleteMedia(ctx, id, deps));
      // Caractère NUL : refusé par la garde depuis T05b (assertIdentifier).
      await expectSafeRefusal(`media.get ${l}`, data.media.get(ctx, id));
      await expectSafeRefusal(`media.usage ${l}`, data.media.usage(ctx, id));
      await expectSafeRefusal(`media.update ${l}`, data.media.update(ctx, id, { name: "volé" }));
      await expectSafeRefusal(`media.requestDeletion ${l}`, data.media.requestDeletion(ctx, id));
      await expectSafeRefusal(`media.unmarkDeleting ${l}`, data.media.unmarkDeleting(ctx, id));
      await expectSafeRefusal(`media.delete ${l}`, data.media.delete(ctx, id));
      await expectSafeRefusal(`screenItems.add ${l}`, data.screenItems.add(ctx, b.ids.screen2, { mediaId: id, position: 0 }));
      await expectSafeRefusal(`campaigns.setMedia ${l}`, data.campaigns.setMedia(ctx, campaign!.id, [id]));
      // T10b1 : le client passe par le service (l'écriture brute lui est refusée d'office).
      await expectSafeRefusal(
        `expressBroadcasts.createWithSyncJob ${l}`,
        data.expressBroadcasts.createWithSyncJob(ctx, {
          mediaId: id,
          startsAt: new Date("2026-10-25T00:30:00Z"),
          endsAt: new Date("2026-10-25T02:30:00Z"),
          screenIds: [b.ids.screen2],
        }),
      );
    }
    expect(problems, problems.join("\n")).toEqual([]);
    const [row] = await b.handle.db.select().from(mediaTable).where(eq(mediaTable.id, media.id));
    expect(row).toMatchObject({ name: media.name, deletingAt: null, clientId: b.ids.A });
    expect(await allMedia()).toHaveLength(1);
    expect(await allJobs()).toHaveLength(0);
  }, 120_000);

  // Défaut connu, ANTÉRIEUR à T07a (même chose pour data.screens.get) : un
  // identifiant contenant le caractère NUL fait échouer la requête SQL
  // (« Failed query … ») au lieu de « introuvable ». Les points d'entrée de
  // T07a (openMediaFile, deleteMedia) le filtrent ; les routes de T07b/T08/T09
  // devront valider l'identifiant avant d'appeler la garde (ou la garde le
  // fera, T14). Ce test passera au rouge le jour où la garde sera corrigée :
  // il suffira alors d'enlever « .fails ».
  // Défaut corrigé par T05b (assertIdentifier dans la garde) : ce test était
  // un « it.fails » tant que la garde laissait passer le caractère NUL.
  it("garde : identifiant contenant NUL → « introuvable » (corrigé en T05b)", async () => {
    await mediaOfA();
    const id = "a\u0000b";
    await expectSafeRefusal("media.get", data.media.get(b.ctx.b, id));
    await expectSafeRefusal("media.requestDeletion", data.media.requestDeletion(b.ctx.b, id));
    await expectSafeRefusal("screenItems.add", data.screenItems.add(b.ctx.b, b.ids.screen2, { mediaId: id, position: 0 }));
    expect(problems, problems.join("\n")).toEqual([]);
  });

  it("id qui n'est pas une chaîne (null, nombre, objet, tableau) : refus propre, jamais une erreur technique", async () => {
    await mediaOfA();
    for (const id of nonStringTraps) {
      const l = JSON.stringify(id) ?? "undefined";
      const anyId = id as string;
      await expectSafeRefusal(`openMediaFile ${l}`, openMediaFile(b.ctx.a, anyId, "original", deps));
      await expectSafeRefusal(`deleteMedia ${l}`, deleteMedia(b.ctx.a, anyId, deps));
    }
    expect(problems, problems.join("\n")).toEqual([]);
    expect(await allJobs()).toHaveLength(0);
    expect((await allMedia())[0]!.deletingAt).toBeNull();
  });
});

// ─── État « en cours de suppression » : admin dans l'espace du client ────

describe("QA T07a tour 2 — en cours de suppression : l'admin non plus ne peut pas l'utiliser", () => {
  it("admin dans l'espace de A : ajout à un écran, à une campagne, à une diffusion refusés", async () => {
    const { media } = await importMedia(b.ctx.a, { fileName: "a.png", buffer: MAGIC.png() }, deps);
    await b.handle.db.delete(jobs);
    await deleteMedia(b.ctx.a, media.id, deps);
    const admin: AccessContext = { ...b.ctx.admin, actingAsClientId: b.ids.A };
    await expect(data.screenItems.add(admin, b.ids.screen1, { mediaId: media.id, position: 0 })).rejects.toThrow(
      MEDIA_BEING_DELETED,
    );
    const [campaign] = await b.handle.db
      .insert(campaigns)
      .values({ clientId: b.ids.A, name: "Soldes", frequency: "once", allDay: true, startDate: "2026-10-25", mode: "replace" })
      .returning();
    await expect(data.campaigns.setMedia(admin, campaign!.id, [media.id])).rejects.toThrow(MEDIA_BEING_DELETED);
    await expect(data.campaigns.setMedia(b.ctx.admin, campaign!.id, [media.id])).rejects.toThrow(MEDIA_BEING_DELETED);
    // T10b1 : dans l'espace du client, la diffusion passe par le service ; l'écriture brute de l'admin global est refusée aussi.
    const express = {
      mediaId: media.id,
      startsAt: new Date("2026-10-25T00:30:00Z"),
      endsAt: new Date("2026-10-25T02:30:00Z"),
      screenIds: [b.ids.screen1],
    };
    await expect(data.expressBroadcasts.createWithSyncJob(admin, express)).rejects.toThrow(MEDIA_BEING_DELETED);
    await expect(
      data.expressBroadcasts.create(b.ctx.admin, { ...express, clientId: b.ids.A }),
    ).rejects.toThrow(MEDIA_BEING_DELETED);
    expect(await data.campaigns.listMedia(b.ctx.a, campaign!.id)).toEqual([]);
  });

  it("deuxième demande pendant que la première est en attente : même tâche, l'état reste posé", async () => {
    const { media } = await importMedia(b.ctx.a, { fileName: "a.png", buffer: MAGIC.png() }, deps);
    await b.handle.db.delete(jobs);
    const [first, second] = await Promise.all([deleteMedia(b.ctx.a, media.id, deps), deleteMedia(b.ctx.a, media.id, deps)]);
    expect(second.id).toBe(first.id);
    expect((await allJobs()).filter((j) => j.type === "delete_media")).toHaveLength(1);
    expect((await allMedia())[0]!.deletingAt).not.toBeNull();
  });
});
