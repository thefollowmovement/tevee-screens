// Jobs de la médiathèque contre le Xibo simulé : envoi (vignette,
// recompression, dossier du client, pas de doublon), pannes, suppression.
import { readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess, MEDIA_BEING_DELETED, NotFoundError, type DataAccess } from "@/server/auth";
import { campaigns, jobs, media as mediaTable, screenItems } from "@/server/db/schema";
import { importMedia, type MediaServiceDeps } from "@/server/media";
import { deleteMedia } from "@/server/media/delete";
import { HAS_FFMPEG, MAGIC, makeSamples, type Samples } from "@/server/media/test-samples";
import { detectMediaTools, NO_MEDIA_TOOLS, probeMedia, type MediaTools } from "@/server/media/tools";
import { clientFolderName, createXiboClient, findOrCreateClientFolder } from "@/server/xibo";
import { createDeleteMediaHandler, createUploadMediaHandler, NO_FFMPEG_NOTE } from "./jobs/media";
import { runNextJob, type JobHandlers } from "./jobs/runner";
import { MOCK_XIBO_CLIENT_SECRET } from "../../mock-xibo/defaults";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
let tools: MediaTools;
let realTools: MediaTools;
let samples: Samples | undefined;

beforeAll(async () => {
  realTools = await detectMediaTools();
  if (HAS_FFMPEG) samples = await makeSamples();
}, 60_000);
beforeEach(async () => {
  b = await createBench();
  data = createDataAccess(b.handle.db);
  tools = NO_MEDIA_TOOLS;
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const handlers = (): JobHandlers => ({
  upload_media: createUploadMediaHandler({ tools: async () => tools }),
  delete_media: createDeleteMediaHandler(),
});
const run = () => runNextJob(b.deps, handlers());
const serviceDeps = (): MediaServiceDeps => ({ data, storageDir: b.deps.config.storageDir, tools: async () => tools });
const jobRow = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const mediaRow = async (id: string) => (await b.handle.db.select().from(mediaTable).where(eq(mediaTable.id, id)))[0];
const xiboMedia = () => [...b.mock.state.media.values()];
const uploads = () => b.mock.requests().filter((r) => r.method === "POST" && r.path === "/api/library").length;

async function importAs(ctx = b.ctx.a, fileName = "Promo.png", buffer: Uint8Array = MAGIC.png()) {
  return importMedia(ctx, { fileName, buffer }, serviceDeps());
}

describe("envoi d'un média vers Xibo", () => {
  it("succès : dans le dossier Xibo du client, nom stable, id Xibo enregistré, étapes visibles", async () => {
    const { media, job } = await importAs();
    expect(await run()).toBe(true);
    const done = await jobRow(job.id);
    expect(done.status).toBe("succeeded");
    expect(done.steps.map((s) => s.key)).toEqual(["thumbnail", "upload"]);
    expect(done.steps.find((s) => s.key === "upload")?.status).toBe("succeeded");

    const [inXibo] = xiboMedia();
    expect(xiboMedia()).toHaveLength(1);
    expect(inXibo!.name).toBe(`tevee-media-${media.id}`);
    expect(inXibo!.fileName).toBe(`tevee-media-${media.id}.png`);
    const folder = b.mock.state.folders.get(inXibo!.folderId)!;
    expect(folder.text).toBe(clientFolderName(b.ids.A));
    expect((await mediaRow(media.id))!.xiboMediaId).toBe(inXibo!.mediaId);
    // Le nom donné par le client ne part jamais dans Xibo.
    expect(JSON.stringify(b.mock.requests())).not.toContain("Promo.png");
  });

  it("deux clients : deux dossiers Xibo distincts ; le dossier existant est réutilisé", async () => {
    await importAs(b.ctx.a, "a1.png");
    await importAs(b.ctx.a, "a2.png");
    await importAs(b.ctx.b, "b1.png");
    while (await run()) {
      // tous les envois
    }
    const folders = [...b.mock.state.folders.values()].filter((f) => f.text.startsWith("tevee-client-"));
    expect(folders.map((f) => f.text).sort()).toEqual([clientFolderName(b.ids.A), clientFolderName(b.ids.B)].sort());
    const folderB = folders.find((f) => f.text === clientFolderName(b.ids.B))!;
    expect(xiboMedia().filter((m) => m.folderId === folderB.id)).toHaveLength(1);
  });

  it("relancé après réussite : aucun nouvel envoi", async () => {
    const { media } = await importAs();
    await run();
    // Nouvelle demande d'envoi du même média (ex. relance manuelle par l'équipe).
    await data.jobs.create(b.ctx.a, { type: "upload_media", clientId: b.ids.A, payload: { mediaId: media.id } });
    await run();
    expect(uploads()).toBe(1);
    expect(xiboMedia()).toHaveLength(1);
  });

  it("Xibo en 500 : nouvelles tentatives sans doublon, puis job en échec visible", async () => {
    const { media, job } = await importAs();
    b.mock.control({ type: "http", path: "/api/library", method: "POST", status: 500, times: 10 });
    for (let i = 0; i < 3; i++) await run();
    const failed = await jobRow(job.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toMatch(/Xibo est en erreur \(code 500\)/);
    expect(failed.steps.find((s) => s.key === "upload")?.status).toBe("failed");
    expect(xiboMedia()).toHaveLength(0);
    expect((await mediaRow(media.id))!.xiboMediaId).toBeNull();
    // Avant chaque nouvel essai, on a cherché le média dans Xibo (résultat incertain).
    expect(b.mock.requests().filter((r) => r.method === "GET" && r.path === "/api/library").length).toBe(3);
  });

  it("délai dépassé (Xibo a fini par enregistrer le fichier) : retrouvé, pas de doublon", async () => {
    b.deps.xibo = createXiboClient({
      url: b.mock.url,
      clientId: "exemple",
      clientSecret: MOCK_XIBO_CLIENT_SECRET,
      retries: 0,
      retryBaseDelayMs: 0,
      timeoutMs: 2000,
      uploadTimeoutMs: 300,
    });
    const { media, job } = await importAs();
    b.mock.control({ type: "http", path: "/api/library", method: "POST", delayMs: 800, times: 1 });
    await run();
    const afterTimeout = await jobRow(job.id);
    expect(afterTimeout.status).toBe("pending");
    expect(afterTimeout.resultUncertain).toBe(true);
    expect(afterTimeout.error).toMatch(/n'a pas répondu à temps/);
    // Xibo termine l'enregistrement après coup.
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect(xiboMedia()).toHaveLength(1);
    await run();
    expect((await jobRow(job.id)).status).toBe("succeeded");
    expect(xiboMedia()).toHaveLength(1);
    expect(uploads()).toBe(1);
    expect((await mediaRow(media.id))!.xiboMediaId).toBe(xiboMedia()[0]!.mediaId);
  });

  it("envoi fait mais réponse perdue (afterHandler) : aucun doublon", async () => {
    const { media, job } = await importAs();
    b.mock.control({ type: "http", path: "/api/library", method: "POST", status: 500, afterHandler: true, times: 1 });
    await run();
    expect((await jobRow(job.id)).resultUncertain).toBe(true);
    await run();
    expect((await jobRow(job.id)).status).toBe("succeeded");
    expect(xiboMedia()).toHaveLength(1);
    expect(uploads()).toBe(1);
    expect((await mediaRow(media.id))!.xiboMediaId).toBe(xiboMedia()[0]!.mediaId);
  });

  it("fichier refusé par Xibo : échec définitif avec le message de Xibo", async () => {
    const { job } = await importAs();
    b.mock.control({ type: "http", path: "/api/library", method: "POST", status: 400, times: 1 });
    await run();
    const failed = await jobRow(job.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toMatch(/Xibo a refusé/);
  });

  it("job d'un client qui vise le média d'un autre client : refusé, rien envoyé", async () => {
    const { media } = await importAs(b.ctx.a);
    await b.handle.db.update(jobs).set({ status: "succeeded" }).where(eq(jobs.type, "upload_media"));
    // Ligne forgée en contournant la garde : client B, média de A.
    const [forged] = await b.handle.db
      .insert(jobs)
      .values({ type: "upload_media", clientId: b.ids.B, createdByRole: "client", payload: { mediaId: media.id } })
      .returning();
    await run();
    const failed = await jobRow(forged!.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toMatch(/introuvable/i);
    expect(uploads()).toBe(0);
  });

  it("payload invalide (pas un identifiant) : refusé", async () => {
    const created = await data.jobs.create(b.ctx.a, { type: "upload_media", clientId: b.ids.A, payload: { mediaId: "../x" } });
    await run();
    expect((await jobRow(created.id)).status).toBe("failed");
  });

  it("ffmpeg absent : vidéo d'origine envoyée telle quelle, avec une note dans les étapes", async () => {
    const original = HAS_FFMPEG ? samples!.mp4 : MAGIC.mp4();
    const { media, job } = await importAs(b.ctx.a, "film.mp4", original);
    await run();
    const done = await jobRow(job.id);
    expect(done.status).toBe("succeeded");
    const optimize = done.steps.find((s) => s.key === "optimize")!;
    expect(optimize.status).toBe("skipped");
    expect(optimize.label).toContain(NO_FFMPEG_NOTE);
    expect(optimize.label).toContain("fichier d'origine envoyé");
    expect(done.steps.find((s) => s.key === "thumbnail")!.status).toBe("skipped");
    expect(xiboMedia()[0]!.bytes).toEqual(original);
    expect((await mediaRow(media.id))!.thumbnailPath).toBeNull();
  });

  it.runIf(HAS_FFMPEG)("image : vignette JPEG générée côté serveur, dimensions enregistrées", async () => {
    tools = realTools;
    const { media, job } = await importAs(b.ctx.a, "a.png", samples!.png);
    await run();
    expect((await jobRow(job.id)).status).toBe("succeeded");
    const row = (await mediaRow(media.id))!;
    expect(row.thumbnailPath).toMatch(/^thumbnails\/[0-9a-f-]{36}\.jpg$/);
    const thumb = await readFile(path.join(b.deps.config.storageDir, row.thumbnailPath!));
    expect([...thumb.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
    expect(row).toMatchObject({ width: 64, height: 48, durationMs: null });
  });

  it.runIf(HAS_FFMPEG)("vidéo recompressée (H.264/AAC, 1080p au plus) avant l'envoi", async () => {
    tools = realTools;
    const { media, job } = await importAs(b.ctx.a, "grande.mp4", samples!.bigMp4);
    await run();
    const done = await jobRow(job.id);
    expect(done.status).toBe("succeeded");
    expect(done.steps.map((s) => [s.key, s.status])).toEqual([
      ["thumbnail", "succeeded"],
      ["optimize", "succeeded"],
      ["upload", "succeeded"],
    ]);
    const file = path.join(b.deps.config.storageDir, `media/${media.id}.mp4`);
    const probe = await probeMedia(realTools.ffprobe!, file, "video");
    expect(probe.videoCodec).toBe("h264");
    expect(probe.width).toBeLessThanOrEqual(1920);
    expect(probe.height).toBeLessThanOrEqual(1080);
    expect(probe.width! / probe.height!).toBeCloseTo(2000 / 1200, 1);
    const row = (await mediaRow(media.id))!;
    expect(row).toMatchObject({ width: probe.width, height: probe.height });
    expect(row.durationMs).toBeGreaterThan(500);
    const { size } = await stat(file);
    expect(row.sizeBytes).toBe(size);
    // C'est bien le fichier recompressé qui est parti dans Xibo.
    expect(xiboMedia()[0]!.bytes.length).toBe(size);
    expect(await readdir(path.join(b.deps.config.storageDir, "media/incoming"))).toEqual([]);
  }, 60_000);

  it.runIf(HAS_FFMPEG)("vidéo déjà recompressée : pas recompressée une seconde fois après une panne d'envoi", async () => {
    tools = realTools;
    const { media, job } = await importAs(b.ctx.a, "v.mp4", samples!.mp4);
    b.mock.control({ type: "http", path: "/api/library", method: "POST", status: 500, times: 1 });
    await run();
    const file = path.join(b.deps.config.storageDir, `media/${media.id}.mp4`);
    const afterFirst = await stat(file);
    await run();
    expect((await jobRow(job.id)).status).toBe("succeeded");
    expect((await stat(file)).mtimeMs).toBe(afterFirst.mtimeMs);
  }, 60_000);
});

describe("dossier Xibo du client", () => {
  it("création au résultat incertain : le dossier est retrouvé, pas de doublon", async () => {
    b.mock.control({ type: "http", path: "/api/folders", method: "POST", status: 500, afterHandler: true, times: 1 });
    const folder = await findOrCreateClientFolder(b.xibo, b.ids.A);
    expect(folder.text).toBe(clientFolderName(b.ids.A));
    const again = await findOrCreateClientFolder(b.xibo, b.ids.A);
    expect(again.id).toBe(folder.id);
    expect([...b.mock.state.folders.values()].filter((f) => f.text === folder.text)).toHaveLength(1);
  });

  it("un nom qui ne fait que contenir celui du client n'est pas pris pour son dossier", async () => {
    await b.xibo.createFolder({ text: `${clientFolderName(b.ids.A)}-copie` });
    const folder = await findOrCreateClientFolder(b.xibo, b.ids.A);
    expect(folder.text).toBe(clientFolderName(b.ids.A));
  });
});

describe("suppression d'un média", () => {
  it("tâche relancée alors que le média est déjà supprimé : réussie sans rien faire", async () => {
    const media = await uploaded();
    const job = await deleteMedia(b.ctx.a, media.id, serviceDeps());
    await run();
    await b.handle.db.update(jobs).set({ status: "pending", finishedAt: null }).where(eq(jobs.id, job.id));
    await run();
    expect((await jobRow(job.id)).status).toBe("succeeded");
  });

  async function uploaded() {
    const imported = await importAs();
    await run();
    return (await mediaRow(imported.media.id))!;
  }

  it("suppression complète : Xibo, base et fichiers (média et vignette)", async () => {
    if (HAS_FFMPEG) tools = realTools;
    const { media } = await importAs(b.ctx.a, "a.png", HAS_FFMPEG ? samples!.png : MAGIC.png());
    await run();
    const before = (await mediaRow(media.id))!;
    expect(before.xiboMediaId).not.toBeNull();
    if (HAS_FFMPEG) expect(before.thumbnailPath).not.toBeNull();

    const job = await deleteMedia(b.ctx.a, media.id, serviceDeps());
    await run();
    const done = await jobRow(job.id);
    expect(done.status).toBe("succeeded");
    expect(done.steps.every((s) => s.status === "succeeded")).toBe(true);
    expect(xiboMedia()).toHaveLength(0);
    expect(await mediaRow(media.id)).toBeUndefined();
    expect(await readdir(path.join(b.deps.config.storageDir, "media"))).toEqual(["incoming"]);
    expect(await readdir(path.join(b.deps.config.storageDir, "thumbnails")).catch(() => [])).toEqual([]);
  });

  it("supprime aussi une copie laissée dans Xibo par un envoi à la réponse perdue", async () => {
    const { media, job } = await importAs();
    b.mock.control({ type: "http", path: "/api/library", method: "POST", status: 500, afterHandler: true, times: 1 });
    await run();
    await b.handle.db.update(jobs).set({ status: "failed" }).where(eq(jobs.id, job.id));
    expect(xiboMedia()).toHaveLength(1);
    expect((await mediaRow(media.id))!.xiboMediaId).toBeNull();
    await deleteMedia(b.ctx.a, media.id, serviceDeps());
    await run();
    expect(xiboMedia()).toHaveLength(0);
    expect(await mediaRow(media.id)).toBeUndefined();
  });

  it("média en cours de suppression : la garde refuse de l'utiliser (écran, campagne, diffusion)", async () => {
    const media = await uploaded();
    await deleteMedia(b.ctx.a, media.id, serviceDeps());
    expect((await mediaRow(media.id))!.deletingAt).not.toBeNull();
    await expect(data.screenItems.add(b.ctx.a, b.ids.screen1, { mediaId: media.id, position: 0 })).rejects.toThrow(
      MEDIA_BEING_DELETED,
    );
    const [campaign] = await b.handle.db
      .insert(campaigns)
      .values({ clientId: b.ids.A, name: "Soldes", frequency: "once", allDay: true, startDate: "2026-10-25", mode: "replace" })
      .returning();
    await expect(data.campaigns.setMedia(b.ctx.a, campaign!.id, [media.id])).rejects.toThrow(MEDIA_BEING_DELETED);
    // T10b1 : le client crée une diffusion par le service (l'écriture brute lui est refusée).
    await expect(
      data.expressBroadcasts.createWithSyncJob(b.ctx.a, {
        mediaId: media.id,
        startsAt: new Date("2026-10-25T00:30:00Z"),
        endsAt: new Date("2026-10-25T02:30:00Z"),
        screenIds: [b.ids.screen1],
      }),
    ).rejects.toThrow(MEDIA_BEING_DELETED);
    // Un autre client ne peut ni demander la suppression ni démarquer ce média.
    await expect(data.media.requestDeletion(b.ctx.b, media.id)).rejects.toThrow(NotFoundError);
    await expect(data.media.unmarkDeleting(b.ctx.b, media.id)).rejects.toThrow(NotFoundError);
    expect((await mediaRow(media.id))!.deletingAt).not.toBeNull();
  });

  it("utilisation glissée en base malgré la garde : la tâche échoue avec la liste, rien n'est supprimé, l'état est levé", async () => {
    const media = await uploaded();
    const job = await deleteMedia(b.ctx.a, media.id, serviceDeps());
    // Contournement de la garde (défense en profondeur : le worker revérifie sous verrou).
    await b.handle.db.insert(screenItems).values({ screenId: b.ids.screen1, mediaId: media.id, position: 0 });
    await run();
    const failed = await jobRow(job.id);
    expect(failed.status).toBe("failed");
    // T112 : décision de Mehdi du 2026-12-25 (nouvelle fin du texte pour la diffusion express).
    expect(failed.error).toBe("Ce média est encore utilisé\u00a0: l'écran « Vitrine ». Retirez-le d'abord des écrans et des campagnes, même terminées\u00a0; s'il sert à une diffusion express, attendez qu'elle soit terminée et retirée des écrans.");
    expect(xiboMedia()).toHaveLength(1);
    const row = (await mediaRow(media.id))!;
    expect(row.xiboMediaId).toBe(media.xiboMediaId);
    expect(row.deletingAt).toBeNull();
  });

  it("Xibo en panne pendant la suppression mais média supprimé : vérifié par une lecture, suppression terminée", async () => {
    const media = await uploaded();
    const job = await deleteMedia(b.ctx.a, media.id, serviceDeps());
    b.mock.control({ type: "http", path: `/api/library/${media.xiboMediaId}`, method: "DELETE", status: 500, afterHandler: true, times: 1 });
    // Tour 3 : la réponse incertaine est vérifiée tout de suite (GET) ; le
    // média a disparu de Xibo, la suppression continue sans nouvelle tentative.
    await run();
    expect((await jobRow(job.id)).status).toBe("succeeded");
    expect(xiboMedia()).toHaveLength(0);
    expect(await mediaRow(media.id)).toBeUndefined();
  });

  it("Xibo dit le média utilisé : échec lisible, la ligne reste", async () => {
    const media = await uploaded();
    const job = await deleteMedia(b.ctx.a, media.id, serviceDeps());
    b.mock.control({ type: "http", path: `/api/library/${media.xiboMediaId}`, method: "DELETE", status: 422, times: 1 });
    await run();
    const failed = await jobRow(job.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toMatch(/encore utilisé sur un écran/);
    expect(await mediaRow(media.id)).toBeDefined();
  });

  it("tâche de suppression forgée par un autre client : rien n'est supprimé", async () => {
    const media = await uploaded();
    const [forged] = await b.handle.db
      .insert(jobs)
      .values({ type: "delete_media", clientId: b.ids.B, createdByRole: "client", payload: { mediaId: media.id } })
      .returning();
    await run();
    const failed = await jobRow(forged!.id);
    expect(failed.status).toBe("failed");
    expect(failed.error).toMatch(/introuvable/i);
    expect(xiboMedia()).toHaveLength(1);
    expect(await mediaRow(media.id)).toBeDefined();
  });
});
