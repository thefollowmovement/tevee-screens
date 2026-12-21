// T83b — envoi d'un média : la ligne et sa tâche d'envoi sont créées ensemble.
// Une panne de la base ne laisse jamais un média « en cours d'envoi » sans
// tâche, ni un fichier sans nettoyage prévu.
import { readdir, utimes } from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess, NotFoundError, type AccessContext, type DataAccess } from "@/server/auth";
import { breakQueries } from "@/server/auth/auth-test-helpers";
import { auditLog, jobs, media } from "@/server/db/schema";
import { removeOrphanStoredFiles } from "@/worker/orphan-files-cleanup";
import { closeSharedDatabase, createBench, type Bench } from "@/worker/test-utils";
import { importMedia, StorageFullError, type MediaServiceDeps } from "./import";
import { MAGIC } from "./test-samples";
import { NO_MEDIA_TOOLS } from "./tools";

let b: Bench;
let data: DataAccess;
let deps: MediaServiceDeps;
let repair: (() => void) | undefined;
beforeEach(async () => {
  b = await createBench();
  data = createDataAccess(b.handle.db);
  deps = { data, storageDir: b.deps.config.storageDir, tools: async () => NO_MEDIA_TOOLS };
});
afterEach(async () => {
  repair?.();
  repair = undefined;
  await b.close();
});
afterAll(closeSharedDatabase);

const send = (ctx: AccessContext = b.ctx.a, d = deps) => importMedia(ctx, { fileName: "promo.png", buffer: MAGIC.png() }, d);
const rows = async () => ({
  media: (await b.handle.db.select().from(media)).length,
  jobs: (await b.handle.db.select().from(jobs)).length,
  audit: (await b.handle.db.select().from(auditLog)).length,
});
const files = async () =>
  (await readdir(path.join(b.deps.config.storageDir, "media"), { recursive: true, withFileTypes: true }).catch(() => [])).filter((e) => e.isFile()).map((e) => e.name);

describe("la ligne et sa tâche, ensemble ou pas du tout", () => {
  it("envoi réussi : une ligne, sa tâche, son fichier", async () => {
    const { media: row, job } = await send();
    expect(job).toMatchObject({ type: "upload_media", clientId: b.ids.A, status: "pending", payload: { mediaId: row.id }, createdByRole: "client" });
    expect(await files()).toEqual([`${row.id}.png`]);
    expect(await rows()).toMatchObject({ media: 1, jobs: 1 });
  });

  it("panne qui dure à partir de chaque requête : ni ligne, ni tâche, ni audit, ni fichier", async () => {
    const start = await rows();
    let at = 0;
    for (; ; at++) {
      const down = breakQueries(b.handle, (_text, index) => index >= at);
      repair = down.repair;
      const error = await send().then(() => null, (e: unknown) => e);
      down.repair();
      if (down.hits === 0) break;
      expect(error).toBeInstanceOf(Error);
      expect(await rows(), `requête ${at}`).toEqual(start);
      expect(await files(), `requête ${at}`).toEqual([]);
    }
    expect(at).toBeGreaterThanOrEqual(4);
    expect(await rows()).toMatchObject({ media: start.media + 1, jobs: start.jobs + 1 });
  });

  it("la tâche n'est créée que si le fichier est à sa place", async () => {
    const start = await rows();
    await expect(
      data.media.createWithUpload(b.ctx.a, { name: "promo", type: "image", sizeBytes: 10, mimeType: "image/png" }, async () => {
        throw Object.assign(new Error("disque"), { code: "EIO" });
      }),
    ).rejects.toThrow("disque");
    expect(await rows()).toEqual(start);
  });
});

describe("réponse de la base perdue au moment de valider", () => {
  /** La validation est faite (ou non), puis la réponse se perd ; `silent` : la base ne répond plus du tout ensuite. */
  function lostAnswer({ committed, silent, answer = { code: "ECONNRESET" } }: { committed: boolean; silent: boolean; answer?: object }): MediaServiceDeps {
    const lost = () => Object.assign(new Error("connexion coupée"), answer);
    const createWithUpload: DataAccess["media"]["createWithUpload"] = async (ctx, input, placeFile) => {
      await data.media.createWithUpload(ctx, input, async (created) => {
        await placeFile(created);
        if (!committed) throw lost();
      });
      throw lost();
    };
    const get: DataAccess["media"]["get"] = silent ? async () => Promise.reject(lost()) : data.media.get;
    return { ...deps, data: { ...data, media: { ...data.media, createWithUpload, get } } };
  }

  it("validée : l'envoi est bien annoncé réussi, tout est gardé", async () => {
    const { media: row, job } = await send(b.ctx.a, lostAnswer({ committed: true, silent: false }));
    expect((await data.media.get(b.ctx.a, row.id)).id).toBe(row.id);
    expect((await data.jobs.list(b.ctx.a)).map((j) => j.id)).toEqual([job.id]);
    expect(await files()).toEqual([`${row.id}.png`]);
  });

  it.each([
    ["règle de la base", { code: "23514", severity: "ERROR" }],
    ["annulée par la base", { code: "57014" }],
    ["délai de l'app dépassé, annulation confirmée", { code: "QUERY_TIMEOUT", cause: { code: "57014" } }],
    ["erreur enveloppée par Drizzle", { cause: { code: "P0001" } }],
    ["base pleine", { code: "53100" }],
  ])("refusée par la base (%s) : tout est retiré", async (_case, answer) => {
    const error = await send(b.ctx.a, lostAnswer({ committed: false, silent: false, answer })).then(() => null, (e: unknown) => e);
    if ("code" in answer && answer.code === "53100") expect(error).toBeInstanceOf(StorageFullError);
    else expect(error).toMatchObject(answer);
    expect(await rows()).toMatchObject({ media: 0, jobs: 0 });
    expect(await files()).toEqual([]);
  });

  // La base dit « introuvable », mais elle peut valider juste après : le fichier ne doit pas être perdu.
  it.each([
    ["connexion coupée", { code: "ECONNRESET" }],
    ["codes de Node à cinq caractères", { code: "EPIPE" }],
    ["codes de Node à cinq caractères", { code: "E2BIG" }],
    ["connexion fermée par le pilote", { code: "CONNECTION_CLOSED" }],
    ["délai dépassé, annulation sans réponse", { code: "QUERY_TIMEOUT", cause: { code: "CANCEL_UNANSWERED" } }],
    ["serveur qui s'arrête", { code: "57P01" }],
    ["perte de connexion vue par la base", { code: "08006" }],
    ["résultat inconnu", { code: "40003" }],
    ["arrêt brutal du serveur", { code: "58030", severity: "PANIC" }],
    ["erreur sans code", {}],
  ])("doute (%s, %o) : échec annoncé, le fichier reste jusqu'au nettoyage du worker", async (_case, answer) => {
    await expect(send(b.ctx.a, lostAnswer({ committed: false, silent: false, answer }))).rejects.toMatchObject(answer);
    expect(await rows()).toMatchObject({ media: 0, jobs: 0 });
    expect(await files()).toHaveLength(1);
  });

  it.each([true, false])("base muette ensuite (validée : %s) : le fichier reste, le nettoyage du worker (T35) ne garde que l'utile", async (committed) => {
    const { media: other } = await send();
    await expect(send(b.ctx.a, lostAnswer({ committed, silent: true }))).rejects.toMatchObject({ code: "ECONNRESET" });
    expect(await files()).toHaveLength(2);
    const now = new Date();
    const old = new Date(now.getTime() - 8 * 24 * 60 * 60 * 1000);
    for (const file of await files()) await utimes(path.join(b.deps.config.storageDir, "media", file), old, old);
    expect(await removeOrphanStoredFiles(b.deps.config.storageDir, b.handle.db, now)).toMatchObject({ removed: committed ? 0 : 1, failed: 0 });
    const kept = (await b.handle.db.select().from(media)).map((m) => `${m.id}.png`).sort();
    expect((await files()).sort()).toEqual(kept);
    expect(kept).toContain(`${other.id}.png`);
    // Chaque média gardé a sa tâche : aucun n'est bloqué « en cours d'envoi ».
    expect(await b.handle.db.select().from(jobs)).toHaveLength(kept.length);
  });
});

describe("isolation des clients", () => {
  const input = { name: "promo", type: "image", sizeBytes: 10, mimeType: "image/png" } as const;

  it("la ligne et la tâche sont celles du client du contexte, invisibles d'un autre client", async () => {
    const { media: row, job } = await send();
    await expect(data.media.get(b.ctx.b, row.id)).rejects.toBeInstanceOf(NotFoundError);
    expect((await data.jobs.list(b.ctx.b)).map((j) => j.id)).not.toContain(job.id);
  });

  it("client imposé par le contexte : viser un autre client est refusé avant de toucher au fichier", async () => {
    let placed = 0;
    await expect(data.media.createWithUpload(b.ctx.a, { ...input, clientId: b.ids.B }, async () => void placed++)).rejects.toThrow();
    // Champs réservés au serveur : refusés comme avant.
    await expect(data.media.createWithUpload(b.ctx.a, { ...input, xiboMediaId: 1 }, async () => void placed++)).rejects.toThrow();
    expect(placed).toBe(0);
    expect(await rows()).toMatchObject({ media: 0, jobs: 0 });
  });
});
