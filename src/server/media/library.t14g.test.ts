// T14g : la médiathèque ne lit plus TOUTES les tâches d'envoi et de
// suppression du client à chaque affichage, seulement la dernière tâche et la
// tâche active de chaque média listé (`jobs.latestMediaJobs`, via la garde).
// L'état affiché reste exactement celui de l'ancien calcul ; isolation A/B.
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess, NotFoundError, type AccessContext, type DataAccess, type Job, type Media } from "@/server/auth";
import { jobs, media as mediaTable } from "@/server/db/schema";
import { closeSharedDatabase, createBench, type Bench } from "@/worker/test-utils";
import { listLibrary, mediaState, type MediaState } from "./library";
import { NO_MEDIA_TOOLS } from "./tools";

let b: Bench;
let data: DataAccess;

beforeEach(async () => {
  b = await createBench();
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const deps = () => ({ data, storageDir: b.deps.config.storageDir, tools: async () => NO_MEDIA_TOOLS });
const actingAs = (clientId: string): AccessContext => ({ ...b.ctx.admin, actingAsClientId: clientId });
const T0 = new Date("2026-03-01T10:00:00+01:00").getTime();
const MIN = 60_000;

async function addMedia(clientId: string, name: string, extra: Partial<Media> = {}): Promise<Media> {
  const [row] = await b.handle.db
    .insert(mediaTable)
    .values({ clientId, name, type: "image", sizeBytes: 10, mimeType: "image/png", ...extra })
    .returning();
  return row!;
}

type JobSeed = {
  clientId: string;
  type: Job["type"];
  status: Job["status"];
  mediaId: unknown;
  at: number;
  error?: string | null;
};
async function addJobs(seeds: JobSeed[]): Promise<void> {
  for (let i = 0; i < seeds.length; i += 200) {
    await b.handle.db.insert(jobs).values(
      seeds.slice(i, i + 200).map((s) => ({
        clientId: s.clientId,
        type: s.type,
        status: s.status,
        payload: { mediaId: s.mediaId },
        error: s.error ?? null,
        createdAt: new Date(s.at),
        createdByRole: "client" as const,
      })),
    );
  }
}
/** `n` vieilles tâches terminées (alternativement réussies et en échec), toutes avant `T0`. */
const history = (clientId: string, mediaId: string, type: Job["type"], n: number): JobSeed[] =>
  Array.from({ length: n }, (_, i) => ({
    clientId,
    type,
    mediaId,
    status: i % 2 === 0 ? ("succeeded" as const) : ("failed" as const),
    error: i % 2 === 0 ? null : "Xibo est en erreur (code 500).",
    at: T0 - (n - i) * MIN,
  }));

/** Ancien calcul (avant T14g) : toutes les tâches d'envoi et de suppression du contexte. */
async function oldStates(ctx: AccessContext): Promise<Map<string, MediaState>> {
  const [rows, uploads, deletions] = await Promise.all([
    data.media.list(ctx),
    data.jobs.list(ctx, { type: "upload_media" }),
    data.jobs.list(ctx, { type: "delete_media" }),
  ]);
  const all = [...uploads, ...deletions].sort((x, y) => y.createdAt.getTime() - x.createdAt.getTime());
  const latest = new Map<string, Job>();
  const active = new Map<string, Job>();
  for (const job of all) {
    const id = job.payload.mediaId;
    if (typeof id !== "string") continue;
    if (!latest.has(id)) latest.set(id, job);
    if (["pending", "running", "waiting"].includes(job.status) && !active.has(id)) active.set(id, job);
  }
  return new Map(rows.map((m) => [m.id, mediaState(m, latest.get(m.id), active.get(m.id))]));
}

async function newStates(ctx: AccessContext): Promise<Map<string, MediaState>> {
  return new Map((await listLibrary(ctx, {}, deps())).map((item) => [item.id, item.state]));
}

/** Médiathèque de A avec un long historique et tous les états possibles. */
async function seedClientA() {
  const A = b.ids.A;
  const m = {
    ready: await addMedia(A, "Prêt", { xiboMediaId: 7 }),
    uploading: await addMedia(A, "En envoi"),
    uploadFailed: await addMedia(A, "Échec envoi"),
    deleting: await addMedia(A, "En suppression", { deletingAt: new Date(T0) }),
    deleteFailed: await addMedia(A, "Échec suppression", { xiboMediaId: 8 }),
    blocked: await addMedia(A, "Bloqué", { deletingAt: new Date(T0) }),
    activeNotLatest: await addMedia(A, "Active plus ancienne"),
    none: await addMedia(A, "Sans tâche"),
  };
  await addJobs([
    ...history(A, m.ready.id, "upload_media", 300),
    { clientId: A, type: "upload_media", status: "succeeded", mediaId: m.ready.id, at: T0 + MIN },
    ...history(A, m.uploading.id, "upload_media", 200),
    { clientId: A, type: "upload_media", status: "running", mediaId: m.uploading.id, at: T0 + MIN },
    ...history(A, m.uploadFailed.id, "upload_media", 100),
    { clientId: A, type: "upload_media", status: "failed", mediaId: m.uploadFailed.id, at: T0 + MIN, error: "Le fichier de ce média est introuvable sur le serveur : importez-le de nouveau." },
    ...history(A, m.deleting.id, "upload_media", 50),
    { clientId: A, type: "delete_media", status: "pending", mediaId: m.deleting.id, at: T0 + MIN },
    ...history(A, m.deleteFailed.id, "upload_media", 50),
    { clientId: A, type: "delete_media", status: "failed", mediaId: m.deleteFailed.id, at: T0 + MIN, error: "Xibo n'a pas supprimé le média (code 503)" },
    ...history(A, m.blocked.id, "delete_media", 50),
    { clientId: A, type: "delete_media", status: "failed", mediaId: m.blocked.id, at: T0 + 2 * MIN, error: "Xibo indique que ce média est encore utilisé (layout 4)." },
    // Tâche active plus ancienne qu'une tâche terminée du même média.
    { clientId: A, type: "upload_media", status: "waiting", mediaId: m.activeNotLatest.id, at: T0 },
    { clientId: A, type: "delete_media", status: "failed", mediaId: m.activeNotLatest.id, at: T0 + MIN },
    // Autres types de tâches qui citent un média : sans effet.
    { clientId: A, type: "publish", status: "running", mediaId: m.none.id, at: T0 + 5 * MIN },
    // Identifiant de média qui n'est pas du texte : ignoré.
    { clientId: A, type: "upload_media", status: "failed", mediaId: 12, at: T0 + 5 * MIN },
  ]);
  return m;
}

describe("médiathèque : lecture bornée des tâches (T14g)", () => {
  it("une ligne par média (+ la tâche active) malgré des centaines d'anciennes tâches ; états identiques à l'ancien calcul", async () => {
    const m = await seedClientA();
    const ids = Object.values(m).map((x) => x.id);
    const rows = await data.jobs.latestMediaJobs(b.ctx.a, ids);
    const perMedia = (id: string) => rows.filter((j) => j.payload.mediaId === id);
    expect(perMedia(m.ready.id)).toHaveLength(1);
    expect(perMedia(m.uploading.id)).toHaveLength(1);
    expect(perMedia(m.blocked.id)).toHaveLength(1);
    expect(perMedia(m.activeNotLatest.id).map((j) => j.status)).toEqual(["failed", "waiting"]);
    expect(perMedia(m.none.id)).toHaveLength(0);
    expect(rows.length).toBeLessThanOrEqual(ids.length * 2);
    expect(rows.every((j) => j.type === "upload_media" || j.type === "delete_media")).toBe(true);
    // Triées de la plus récente à la plus ancienne.
    const times = rows.map((j) => j.createdAt.getTime());
    expect(times).toEqual([...times].sort((x, y) => y - x));

    const now = await newStates(b.ctx.a);
    expect(now).toEqual(await oldStates(b.ctx.a));
    expect(Object.fromEntries(Object.entries(m).map(([k, v]) => [k, now.get(v.id)?.kind]))).toEqual({
      ready: "ready",
      uploading: "uploading",
      uploadFailed: "upload_failed",
      deleting: "deleting",
      deleteFailed: "delete_failed",
      blocked: "delete_failed",
      activeNotLatest: "uploading",
      none: "not_sent",
    });
    expect(now.get(m.blocked.id)).toMatchObject({ blocked: true });
    expect(now.get(m.deleteFailed.id)).toMatchObject({ blocked: false });
    // Admin global (tous les clients) : même résultat qu'avant aussi.
    expect(await newStates(b.ctx.admin)).toEqual(await oldStates(b.ctx.admin));
  });

  it("la médiathèque ne lit plus la liste complète des tâches", async () => {
    await seedClientA();
    const expected = await oldStates(b.ctx.a);
    const real = data;
    data = {
      ...real,
      jobs: {
        ...real.jobs,
        list: async () => {
          throw new Error("lecture de tout l'historique des tâches");
        },
      },
    };
    expect(await newStates(b.ctx.a)).toEqual(expected);
  });

  it("aucun média listé (recherche sans résultat) : aucune lecture des tâches", async () => {
    await seedClientA();
    expect(await data.jobs.latestMediaJobs(b.ctx.a, [])).toEqual([]);
    expect(await listLibrary(b.ctx.a, { search: "introuvable-zz" }, deps())).toEqual([]);
  });
});

describe("médiathèque : isolation de la lecture bornée (T14g)", () => {
  it("A ne voit jamais l'état venu d'une tâche de B, même avec l'identifiant de son média ; admin dans l'espace = ce client seulement", async () => {
    const m = await seedClientA();
    const mediaB = await addMedia(b.ids.B, "Média de B");
    // Tâches de B qui citent (identifiant forgé) des médias de A, plus récentes que tout.
    await addJobs([
      { clientId: b.ids.B, type: "delete_media", status: "pending", mediaId: m.none.id, at: T0 + 10 * MIN },
      { clientId: b.ids.B, type: "upload_media", status: "failed", mediaId: m.ready.id, at: T0 + 10 * MIN, error: "x" },
      { clientId: b.ids.B, type: "upload_media", status: "running", mediaId: m.uploadFailed.id, at: T0 + 10 * MIN },
      { clientId: b.ids.B, type: "upload_media", status: "running", mediaId: mediaB.id, at: T0 + 10 * MIN },
    ]);
    const idsA = Object.values(m).map((x) => x.id);

    const seenByA = await data.jobs.latestMediaJobs(b.ctx.a, [...idsA, mediaB.id]);
    expect(seenByA.every((j) => j.clientId === b.ids.A)).toBe(true);
    expect(seenByA.some((j) => j.payload.mediaId === mediaB.id)).toBe(false);
    const statesA = await newStates(b.ctx.a);
    expect(statesA.get(m.none.id)?.kind).toBe("not_sent");
    expect(statesA.get(m.ready.id)?.kind).toBe("ready");
    expect(statesA.get(m.uploadFailed.id)?.kind).toBe("upload_failed");
    expect(statesA.has(mediaB.id)).toBe(false);
    expect(statesA).toEqual(await oldStates(b.ctx.a));

    // B ne voit que ses propres tâches, jamais celles de A.
    const seenByB = await data.jobs.latestMediaJobs(b.ctx.b, [...idsA, mediaB.id]);
    expect(seenByB.length).toBeGreaterThan(0);
    expect(seenByB.every((j) => j.clientId === b.ids.B)).toBe(true);
    const statesB = await newStates(b.ctx.b);
    expect([...statesB.keys()]).toEqual([mediaB.id]);
    expect(statesB.get(mediaB.id)?.kind).toBe("uploading");

    // Admin dans l'espace de A : exactement ce que voit A.
    const seenActingA = await data.jobs.latestMediaJobs(actingAs(b.ids.A), [...idsA, mediaB.id]);
    expect(seenActingA.every((j) => j.clientId === b.ids.A)).toBe(true);
    expect(await newStates(actingAs(b.ids.A))).toEqual(statesA);
    // Admin dans l'espace de B : rien de A.
    const seenActingB = await data.jobs.latestMediaJobs(actingAs(b.ids.B), idsA);
    expect(seenActingB.every((j) => j.clientId === b.ids.B)).toBe(true);
    expect(await newStates(actingAs(b.ids.B))).toEqual(statesB);
  });

  it("identifiants piégés : « introuvable », jamais une erreur SQL ; contexte invalide refusé", async () => {
    for (const bad of ["", "a\0b", "x".repeat(10_000)]) {
      await expect(data.jobs.latestMediaJobs(b.ctx.a, [bad])).rejects.toBeInstanceOf(NotFoundError);
    }
    // Identifiant bien formé mais inconnu ou avec des caractères SQL : simplement rien.
    expect(await data.jobs.latestMediaJobs(b.ctx.a, ["' OR 1=1 --", "%", "inconnu"])).toEqual([]);
    await expect(data.jobs.latestMediaJobs(null as unknown as AccessContext, ["x"])).rejects.toThrow();
  });
});
