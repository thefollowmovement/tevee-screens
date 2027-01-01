// T161 : reprises de T112 côté garde (base PGlite, sans Xibo).
// (2) `hasLiveExpress` (changement de client d'un écran) lit la même règle que
//     la suppression d'un média (`expressNotRemoved`), passage « peut-être
//     créé » (T72) compris ; une diffusion ou une tâche d'un autre client n'y
//     change rien.
// (5) `data.media.delete` lit les numéros Xibo du média sur la ligne verrouillée.
// Toutes les dates viennent de l'horloge réelle (règle T38).
import { and, eq, isNull } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { adminFr } from "@/i18n/admin/fr";
import type { Database } from "@/server/db";
import { auditLog, campaignScreens, expressBroadcastScreens, expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import type { Executor } from "./context";
import { EXPRESS_EVENT_MAYBE_KEY } from "./express-job-keys";
import { NotFoundError, ValidationError } from "./index";
import { hasLiveExpress } from "./repositories/express-release";
import { findMediaUsage, mediaRepository } from "./repositories/media";
import { createFixture, type Fixture } from "./test-fixtures";

const HOUR = 3_600_000;
const IN_EXPRESS = adminFr["admin.error.screenInExpress"];

let f: Fixture;
let now: number;

beforeEach(async () => {
  now = Date.now();
  f = await createFixture();
  const { db } = f.handle;
  await db.delete(expressBroadcasts);
  await db.delete(campaignScreens);
  await db.delete(auditLog);
});
afterEach(async () => {
  await f?.handle.close();
});

interface JobSpec {
  status: "pending" | "running" | "waiting" | "succeeded" | "failed";
  /** Passage demandé sans confirmation (marque T72). */
  maybe?: boolean;
  clientId?: string;
}

/** Diffusion finie (fin il y a une heure), sans événement enregistré, et ses tâches dans l'ordre. */
async function broadcast(
  spec: { status: "ended" | "cancelled" | "failed"; jobs: JobSpec[]; clientId?: string; screenId?: string },
): Promise<string> {
  const { db } = f.handle;
  const clientId = spec.clientId ?? f.ids.A;
  const endsAt = new Date(now - HOUR);
  const [b] = await db
    .insert(expressBroadcasts)
    .values({
      clientId,
      mediaId: clientId === f.ids.A ? f.ids.mediaA : f.ids.mediaB,
      status: spec.status,
      startsAt: new Date(endsAt.getTime() - HOUR),
      endsAt,
      xiboEventId: null,
    })
    .returning();
  await db.insert(expressBroadcastScreens).values({ broadcastId: b!.id, screenId: spec.screenId ?? f.ids.screenA });
  let order = 0;
  for (const j of spec.jobs) {
    await db.insert(jobs).values({
      type: "sync_express",
      clientId: j.clientId ?? clientId,
      status: j.status,
      payload: { broadcastId: b!.id, syncRequests: 0, ...(j.maybe ? { [EXPRESS_EVENT_MAYBE_KEY]: true } : {}) },
      createdAt: new Date(endsAt.getTime() + ++order * 60_000),
    });
  }
  return b!.id;
}

const owner = async () => (await f.handle.db.select().from(screens).where(eq(screens.id, f.ids.screenA)))[0]!.clientId;
const linksOf = async (broadcastId: string) =>
  (await f.handle.db.select().from(expressBroadcastScreens).where(eq(expressBroadcastScreens.broadcastId, broadcastId))).map(
    (l) => l.screenId,
  );
const release = () => f.data.screens.assignWithXiboJob(f.ctx.admin, f.ids.screenA, null);
const giveToB = () => f.data.screens.assignWithXiboJob(f.ctx.admin, f.ids.screenA, f.ids.B, { name: "Four" });
const live = (screenId = f.ids.screenA) => f.handle.db.transaction((tx) => hasLiveExpress(tx, screenId));
/** La diffusion bloque-t-elle la suppression de son média (même règle, T112) ? */
const blocksMedia = async (broadcastId: string, ctx = f.ctx.a, mediaId = f.ids.mediaA) =>
  (await f.handle.db.transaction((tx) => findMediaUsage(tx, ctx, mediaId))).some(
    (u) => u.kind === "express" && u.id === broadcastId,
  );

async function expectRefused(run: () => Promise<unknown>) {
  const error = await run().then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ValidationError);
  expect((error as Error).message).toBe(IN_EXPRESS);
  expect(await owner()).toBe(f.ids.A);
}

describe("T161 : passage peut-être resté dans Xibo, au départ de l'écran", () => {
  const maybeLeft: [string, JobSpec[]][] = [
    ["terminée, passage peut-être créé, tâche en échec", [{ status: "failed", maybe: true }]],
    ["terminée, passage peut-être créé, nouvel essai en attente", [{ status: "failed", maybe: true }, { status: "pending" }]],
    ["terminée, passage peut-être créé, tâche en pause", [{ status: "waiting", maybe: true }]],
    ["terminée, réussite AVANT le passage incertain", [{ status: "succeeded" }, { status: "failed", maybe: true }]],
  ];

  it.each(maybeLeft)("%s : retrait et changement de client refusés, lien gardé ; même règle que le média", async (_name, spec) => {
    const id = await broadcast({ status: "ended", jobs: spec });
    expect(await live()).toBe(true);
    expect(await blocksMedia(id)).toBe(true);
    await expectRefused(release);
    await expectRefused(giveToB);
    expect(await linksOf(id)).toEqual([f.ids.screenA]);
  });

  it("en échec (jamais lancée), passage peut-être créé, nettoyage échoué : refusé", async () => {
    const id = await broadcast({ status: "failed", jobs: [{ status: "failed", maybe: true }, { status: "failed" }] });
    expect(await live()).toBe(true);
    expect(await blocksMedia(id)).toBe(true);
    await expectRefused(release);
  });

  it.each(["ended", "cancelled", "failed"] as const)(
    "%s, passage peut-être créé puis tâche réussie depuis : l'écran part, le lien est supprimé ; le média n'est plus bloqué",
    async (status) => {
      const id = await broadcast({ status, jobs: [{ status: "failed", maybe: true }, { status: "succeeded" }] });
      expect(await live()).toBe(false);
      expect(await blocksMedia(id)).toBe(false);
      await giveToB();
      expect(await owner()).toBe(f.ids.B);
      expect(await linksOf(id)).toEqual([]);
    },
  );

  it("libération (sans nouveau client) acceptée de la même façon après la réussite", async () => {
    const id = await broadcast({ status: "ended", jobs: [{ status: "failed", maybe: true }, { status: "failed" }, { status: "succeeded" }] });
    await release();
    expect(await owner()).toBeNull();
    expect(await linksOf(id)).toEqual([]);
  });
});

describe("T161 : isolation, un autre client n'y change rien", () => {
  it("diffusion de B, passage peut-être resté sur l'écran de B : l'écran de A part quand même", async () => {
    const ofB = await broadcast({ status: "ended", clientId: f.ids.B, screenId: f.ids.screenB, jobs: [{ status: "failed", maybe: true }] });
    expect(await live(f.ids.screenB)).toBe(true);
    expect(await live()).toBe(false);
    await giveToB();
    expect(await owner()).toBe(f.ids.B);
    // La diffusion de B garde son lien sur l'écran de B.
    expect(await linksOf(ofB)).toEqual([f.ids.screenB]);
  });

  it("tâche de B qui nomme la diffusion de A, passage « peut-être créé » et en échec : ignorée", async () => {
    const ofA = await broadcast({
      status: "ended",
      jobs: [{ status: "succeeded" }, { status: "failed", maybe: true, clientId: f.ids.B }],
    });
    expect(await live()).toBe(false);
    expect(await blocksMedia(ofA)).toBe(false);
    await release();
    expect(await owner()).toBeNull();
    expect(await linksOf(ofA)).toEqual([]);
  });

  it("le refus ne dit rien de la diffusion (texte fixe, sans date ni nom)", async () => {
    await broadcast({ status: "ended", jobs: [{ status: "failed", maybe: true }] });
    await expectRefused(giveToB);
    expect(IN_EXPRESS).not.toMatch(/\d{1,2}:\d{2}|Promo café/);
  });
});

/**
 * Base dont chaque transaction voit une écriture « concurrente » validée juste
 * après chaque lecture NON verrouillée de la table des médias (une autre
 * transaction peut valider à ce moment-là). Après un `FOR UPDATE` sur la
 * ligne, elle ne le pourrait plus : l'écriture attend la fin de la transaction.
 */
function withConcurrentWrite(db: Database, write: (tx: Executor) => Promise<void>): Database {
  const wrap = <T extends object>(tx: Executor, query: T): T =>
    new Proxy(query, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target) as unknown;
        if (typeof value !== "function") return value;
        if (prop === "then") {
          return (ok: (v: unknown) => unknown, ko: (e: unknown) => unknown) =>
            (value as (a: (v: unknown) => unknown) => Promise<unknown>)
              .call(target, async (rows: unknown) => {
                const text = (target as unknown as { toSQL: () => { sql: string } }).toSQL().sql;
                if (/from "media"/.test(text) && !/for update/i.test(text)) await write(tx);
                return rows;
              })
              .then(ok, ko);
        }
        return (...args: unknown[]) => {
          const result = (value as (...a: unknown[]) => unknown).apply(target, args);
          return result && typeof result === "object" ? wrap(tx, result) : result;
        };
      },
    });
  return new Proxy(db, {
    get(target, prop) {
      if (prop !== "transaction") return Reflect.get(target, prop, target) as unknown;
      return (run: (tx: Executor) => Promise<unknown>) =>
        target.transaction((tx) =>
          run(
            new Proxy(tx, {
              get(t, p) {
                const value = Reflect.get(t, p, t) as unknown;
                if (p !== "select" || typeof value !== "function") return typeof value === "function" ? value.bind(t) : value;
                return (...args: unknown[]) => wrap(t as Executor, (value as (...a: unknown[]) => object).apply(t, args));
              },
            }),
          ),
        );
    },
  });
}

describe("T161 : data.media.delete lit les numéros Xibo sous le verrou", () => {
  async function newVideo(clientId = f.ids.A) {
    const [row] = await f.handle.db
      .insert(media)
      .values({ clientId, name: "Vidéo d'essai", type: "video", sizeBytes: 10, mimeType: "video/mp4" })
      .returning();
    return row!.id;
  }
  /** Ce que fait l'enregistrement d'une version longue (`saveLoop`, src/worker/jobs/video-loop.ts). */
  const saveLoop = async (db: Executor, id: string) =>
    (
      await db
        .update(media)
        .set({ loopXiboMediaId: 4_242 })
        .where(and(eq(media.id, id), isNull(media.loopXiboMediaId), isNull(media.deletingAt)))
        .returning({ id: media.id })
    ).length === 1;

  it("version longue enregistrée pendant la suppression : jamais une ligne supprimée alors qu'elle est dans Xibo", async () => {
    const id = await newVideo();
    let saved = false;
    let during = false;
    const repo = mediaRepository(
      withConcurrentWrite(f.handle.db, async (tx) => {
        if (during) return;
        during = true;
        saved = await saveLoop(tx, id);
      }),
    );
    const outcome = await repo.delete(f.ctx.a, id).then(
      () => "deleted",
      (e: unknown) => (e instanceof ValidationError ? e.message : e),
    );
    // L'écriture qui n'a pas pu passer avant le verrou passe après (elle attendait).
    if (!during) saved = await saveLoop(f.handle.db, id);
    const [row] = await f.handle.db.select().from(media).where(eq(media.id, id));
    // Ligne lue sous verrou : l'écriture concurrente arrive après, sur une ligne déjà supprimée.
    expect({ outcome, saved, row }).toEqual({ outcome: "deleted", saved: false, row: undefined });
  });

  it("version longue déjà enregistrée : refus, ligne intacte", async () => {
    const id = await newVideo();
    expect(await saveLoop(f.handle.db, id)).toBe(true);
    await expect(f.data.media.delete(f.ctx.a, id)).rejects.toThrow("Ce média n'est pas encore retiré des écrans\u00a0: réessayez dans un instant.");
    const [row] = await f.handle.db.select().from(media).where(eq(media.id, id));
    expect(row?.loopXiboMediaId).toBe(4_242);
  });

  it("isolation : B ne supprime pas le média de A (« introuvable »), qui reste ; A supprime le sien", async () => {
    const id = await newVideo();
    await expect(f.data.media.delete(f.ctx.b, id)).rejects.toBeInstanceOf(NotFoundError);
    expect(await f.handle.db.select({ id: media.id }).from(media).where(eq(media.id, id))).toEqual([{ id }]);
    await f.data.media.delete(f.ctx.a, id);
    expect(await f.handle.db.select({ id: media.id }).from(media).where(eq(media.id, id))).toEqual([]);
  });
});
