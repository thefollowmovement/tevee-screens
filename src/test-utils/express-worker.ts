// Aides des tests du worker sur la diffusion express (T97b) : mises en commun
// depuis les tests T95 et T96b (marque « passage peut-être créé », retrait
// après échec), qui en avaient chacun une copie identique.
// T98a : aussi par d'autres tests du worker (T53, T88, T89, T92, T94), là où
// leur copie était strictement la même ; les copies qui diffèrent restent.
//
// RÉSERVÉ AUX TESTS. Les fonctions lisent le banc et la garde du fichier de
// test au moment de l'appel (`bench()`, `access()`), car ils sont recréés
// avant chaque test :
//   const { runAll, flashOn, seen } = expressWorkerHelpers(() => b, () => data);
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { expect, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import type { AccessContext, DataAccess } from "@/server/auth";
import { jobs, media, screens } from "@/server/db/schema";
import { expressOverview } from "@/server/express/overview";
import { scheduleExpressCleanups } from "@/worker/jobs/express";
import { JOB_HANDLERS } from "@/worker/jobs/handlers";
import { runNextJob } from "@/worker/jobs/runner";
import type { Bench } from "@/worker/test-utils";

/** Aucun jargon technique dans un texte montré au commerçant. */
export const JARGON = /xibo|\bapi\b|\/api|\bhttp\b|\b[45]\d\d\b|layout|playlist|display ?group|schedule|event/i;

export function expressWorkerHelpers(bench: () => Bench, access: () => DataAccess) {
  const db = () => bench().handle.db;
  const now = () => bench().deps.now();

  /** Lance toutes les tâches prêtes ; renvoie leur nombre. */
  async function runAll() {
    let n = 0;
    while (await runNextJob(bench().deps, JOB_HANDLERS)) if (++n > 300) throw new Error("boucle ?");
    return n;
  }
  /** Crée les retraits express à faire et lance les tâches, jusqu'à ce qu'il n'y ait plus rien. */
  async function settle() {
    for (let i = 0; i < 10; i++) {
      const created = await scheduleExpressCleanups(bench().deps);
      if ((await runAll()) === 0 && created === 0) return;
    }
    throw new Error("boucle ?");
  }
  /** Image déjà envoyée au Xibo simulé, enregistrée en base pour `clientId`. */
  async function makeMedia(clientId: string, name: string) {
    const b = bench();
    const id = nextId(b.mock.state, "media");
    b.mock.state.media.set(id, {
      mediaId: id, name: `tevee-media-${name}`, mediaType: "image", storedAs: `${id}.bin`, fileName: `${name}.png`, fileSize: 10,
      duration: 10, retired: 0, folderId: 1, tags: null, contentType: "image/png", bytes: new Uint8Array([1]),
    });
    const [row] = await db().insert(media).values({ clientId, name, type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId: id }).returning();
    return row!.id;
  }
  /** Tâches `sync_express` d'une diffusion, de la plus ancienne à la plus récente. */
  const jobsOf = async (broadcastId: string) =>
    db().select().from(jobs).where(and(eq(jobs.type, "sync_express"), sql`${jobs.payload} ->> 'broadcastId' = ${broadcastId}`)).orderBy(jobs.createdAt, jobs.id);
  /** Dernière tâche de préparation d'un écran (peut manquer). */
  async function lastPrepare(screenId: string) {
    const [j] = await db()
      .select()
      .from(jobs)
      .where(and(eq(jobs.type, "prepare_screen"), sql`${jobs.payload} ->> 'screenId' = ${screenId}`))
      .orderBy(desc(jobs.createdAt), desc(jobs.id))
      .limit(1);
    return j;
  }
  /** Passages express (prioritaires) présents dans le Xibo simulé sur ces écrans. */
  async function flashOn(ids: string[]) {
    const groups = (await db().select().from(screens).where(inArray(screens.id, ids))).map((s) => s.xiboDisplayGroupId!);
    return [...bench().mock.state.events.values()].filter((e) => Number(e.isPriority) > 0 && e.displayGroupIds.some((g) => groups.includes(g)));
  }
  /** La diffusion `id` telle que `ctx` la voit dans la page express (absente si invisible). */
  async function seen(ctx: AccessContext, id: string) {
    const all = await expressOverview(ctx, { data: access(), now: now(), locale: "fr" });
    return [...all.current, ...all.upcoming, ...all.recent].find((x) => x.id === id);
  }
  /** Xibo ne montre plus les passages express (relecture « passage perdu ? ») tant que `hidden.on`. */
  function hideExpressEvents() {
    const hidden = { on: true };
    const { xibo } = bench();
    const list = xibo.listScheduleEvents.bind(xibo);
    vi.spyOn(xibo, "listScheduleEvents").mockImplementation(async (filter) => (hidden.on && filter?.campaignId !== undefined ? [] : list(filter)));
    return hidden;
  }
  function expectNoJargon(v: { statusLabel: string; message: string | null; warning: string | null } | undefined) {
    expect(v).toBeDefined();
    for (const text of [v!.statusLabel, v!.message, v!.warning]) expect(text ?? "").not.toMatch(JARGON);
  }

  return { runAll, settle, makeMedia, jobsOf, lastPrepare, flashOn, seen, hideExpressEvents, expectNoJargon };
}
