// QA T83a : cas limites des tests rouges au hasard.
// 1. Horloge de la base de test à la microseconde : exacte (changements d'heure,
//    minuit, 2037), et l'ordre de création tient aussi par la garde, pour deux
//    clients, dans des transactions, avec des identifiants défavorables.
// 2. Défaut cherché dans l'APPLICATION : quel que soit l'instant où l'écran finit
//    de télécharger (avant, pendant ou après l'attente sur place du worker), la
//    publication finit « réussie », avec un seul envoi, et n'est jamais dite
//    « Publié » avant.
import { asc, eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { jobs, media, screens } from "@/server/db/schema";
import { createDatabase } from "@/server/db/unsafe-system";
import { xiboMediaName } from "@/server/media/paths";
import { addScreenItem, getPublicationState, requestPublish } from "@/server/publish";
import { assignScreen } from "@/server/screens/assignment";
import { reglerHorlogeBase } from "@/test-utils/horloge-base";
import { JOB_HANDLERS } from "./jobs/handlers";
import { claimNextJob, runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench | undefined;
let data: DataAccess;
afterEach(async () => {
  await b?.close();
  b = undefined;
});
afterAll(closeSharedDatabase);

describe("QA T83a : horloge de la base à la microseconde", () => {
  it("changements d'heure, minuit, 2037 : chaque requête avance d'une microseconde exactement, sans changer la milliseconde", async () => {
    const handle = createDatabase("pglite:memory");
    try {
      let instant = 0;
      reglerHorlogeBase(handle.db, () => instant);
      const micros = async () => {
        const { rows } = (await handle.db.execute(
          sql`select (extract(epoch from now()) * 1000000)::bigint::text as us`,
        )) as unknown as { rows: { us: string }[] };
        return Number(rows[0]!.us); // exact : moins de 2^53
      };
      await micros(); // démarrage du moteur (requêtes internes) : hors du compte
      for (const iso of [
        "2026-10-25T00:59:59.999Z", // dernière milliseconde avant le retour à l'heure d'hiver
        "2026-10-25T01:00:00.000Z",
        "2027-03-28T00:59:59.999Z", // et avant le passage à l'heure d'été
        "2026-12-31T22:59:59.999Z", // minuit à Paris, nouvel an
        "2037-10-25T01:00:00.123Z",
      ]) {
        instant = Date.parse(iso);
        const base = instant * 1000;
        const seen: number[] = [];
        for (let i = 0; i < 60; i++) seen.push((await micros()) - base);
        expect(seen[0]).toBe(0);
        for (let i = 1; i < seen.length; i++) expect(seen[i]! - seen[i - 1]!, `${iso} n° ${i}`).toBe(1);
      }
    } finally {
      await handle.close();
    }
  });

  it("par la garde, deux clients en alternance, même milliseconde, identifiants à l'envers : le worker suit l'ordre de création", async () => {
    b = await createBench();
    data = createDataAccess(b.handle.db);
    const fixed = Date.now() + 60_000;
    reglerHorlogeBase(b.handle.db, () => fixed); // horloge arrêtée, par-dessus celle du banc
    const made: string[] = [];
    for (let i = 0; i < 8; i++) {
      const ctx = i % 2 === 0 ? b.ctx.a : b.ctx.b;
      made.push((await data.jobs.create(ctx, { type: "upload_media", payload: { mediaId: `media-${i}` } })).id);
    }
    // Identifiant défavorable : le premier créé a le plus grand.
    const renamed: string[] = [];
    for (const [i, id] of made.entries()) {
      const next = `t-${String(99 - i)}`;
      await b.handle.db.update(jobs).set({ id: next }).where(eq(jobs.id, id));
      renamed.push(next);
    }
    const rows = await b.handle.db.select().from(jobs).where(inArray(jobs.id, renamed)).orderBy(asc(jobs.createdAt), asc(jobs.id));
    expect(new Set(rows.map((r) => r.createdAt.getTime()))).toEqual(new Set([fixed]));
    expect(rows.map((r) => r.id)).toEqual(renamed);
    const taken: string[] = [];
    const deps = { ...b.deps, now: () => new Date(fixed) };
    for (let j = await claimNextJob(deps); j; j = await claimNextJob(deps)) taken.push(j.id);
    expect(taken).toEqual(renamed);
    await closeSharedDatabase(); // horloge arrêtée : cette base ne sert plus
  });
});

describe("QA T83a : l'écran finit de télécharger à n'importe quel instant de l'attente", () => {
  const isSend = (r: { method: string; path: string }) => r.method === "POST" && /collectNow$/i.test(r.path);
  const isWrite = (r: { method: string; path: string }) =>
    r.method !== "GET" && !/authorize|collectNow|requestscreenshot/i.test(r.path);

  async function oneImage(bench: Bench): Promise<string> {
    const [row] = await bench.handle.db
      .insert(media)
      .values({ clientId: bench.ids.A, name: "Affiche", type: "image", sizeBytes: 12_000, mimeType: "image/png" })
      .returning();
    const xiboMediaId = nextId(bench.mock.state, "media");
    bench.mock.state.media.set(xiboMediaId, {
      mediaId: xiboMediaId, name: xiboMediaName(row!.id), mediaType: "image", storedAs: `${xiboMediaId}.bin`, fileName: "x",
      fileSize: 12_000, duration: 10, retired: 0, folderId: 1, tags: null, contentType: "image/png", bytes: new Uint8Array([1]), released: 1,
    });
    await bench.handle.db.update(media).set({ xiboMediaId }).where(eq(media.id, row!.id));
    return row!.id;
  }

  // Autour des 30 ms d'attente sur place : avant, au même instant, juste après, bien après.
  it.each([0, 10, 20, 25, 30, 35, 45, 120])("écran prêt en %i ms, attente sur place de 30 ms : un seul envoi, réussie à la fin", async (collectDelayMs) => {
    const bench = (b = await createBench(
      { publishPollMs: 10, publishInlineWaitMs: 30, publishRecheckMs: 60_000, offlineAfterMinutes: 7 * 24 * 60 },
      { collectDelayMs },
    ));
    data = createDataAccess(bench.handle.db);
    const drain = async () => {
      for (let i = 0; i < 30; i++) if (!(await runNextJob(bench.deps, JOB_HANDLERS))) return;
      throw new Error("La file ne se vide pas.");
    };
    await bench.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, bench.ids.screen1));
    await assignScreen(bench.ctx.admin, bench.ids.screen1, bench.ids.A, "Vitrine", { data, storageDir: bench.deps.config.storageDir });
    await drain();
    // La préparation demande aussi un téléchargement ; le Xibo simulé le finit à part : qu'il soit passé.
    await bench.deps.sleep(collectDelayMs + 20);
    await addScreenItem(bench.ctx.a, bench.ids.screen1, { mediaId: await oneImage(bench) }, data);

    const from = bench.mock.requests().length;
    const { job } = await requestPublish(bench.ctx.a, bench.ids.screen1, data);
    await drain();
    const row = async () => (await bench.handle.db.select().from(jobs).where(eq(jobs.id, job.id)))[0]!;
    const state = () => getPublicationState(bench.ctx.a, bench.ids.screen1, data);
    let current = await row();
    expect(["waiting", "succeeded"]).toContain(current.status); // les deux sont justes ; jamais « échec »
    if (collectDelayMs === 0) expect(current.status).toBe("succeeded");
    if (collectDelayMs === 120) expect(current.status).toBe("waiting");
    expect((await state()).status === "succeeded").toBe(current.status === "succeeded");
    const writes = bench.mock.requests().slice(from).filter(isWrite).length;

    for (let i = 1; i <= 10 && current.status === "waiting"; i++) {
      await bench.deps.sleep(50);
      bench.shift(i * 61_000);
      await drain();
      current = await row();
    }
    expect(current).toMatchObject({ status: "succeeded", attempts: 0, error: null });
    expect((await state()).status).toBe("succeeded");
    const since = bench.mock.requests().slice(from);
    expect(since.filter(isSend)).toHaveLength(1);
    expect(since.filter(isWrite)).toHaveLength(writes); // la reprise ne renvoie rien
  });
});
