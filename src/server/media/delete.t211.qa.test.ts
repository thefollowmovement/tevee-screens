// QA T211 : reprises de la suppression d'un média (T161). Cas limites :
// - plusieurs diffusions express d'états différents qui bloquent le même média
//   (ordre chronologique, un libellé par état, FR + EN), lues en base ;
// - diffusion annulée à cheval sur un changement d'heure (mars et octobre,
//   heure de Paris), minuit du Nouvel An ;
// - isolation : un autre client ne lit ni ne supprime le média, avec et sans
//   verrou ; l'équipe Tevee dans l'espace d'un client n'atteint que lui ;
// - verrou réel (`xmax` de la ligne = la transaction) pendant
//   `data.media.delete` et `findVisibleMedia({ lock: "update" })` ;
// - média en cours de suppression (`deletingAt`) ;
// - anciens refus enregistrés (toutes les fins connues de `library.ts`)
//   affichés en FR et en EN ; aucun « Xibo » dans les textes du commerçant ;
// - parcours complet contre le Xibo simulé (refus immédiat, refus tardif du
//   worker, puis suppression une fois la diffusion retirée des écrans).
// Dates fixes seulement dans des lignes écrites par le test (aucune ne dépend
// de la vraie date : vert avec TEST_AVANCE_JOURS=366, règle T38).
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stateLabel } from "@/app/(client)/mediatheque/format";
import { translate } from "@/i18n";
import { en } from "@/i18n/en";
import { fr } from "@/i18n/fr";
import {
  AccessDeniedError,
  createDataAccess,
  findMediaUsage,
  localizedErrorMessage,
  NotFoundError,
  ValidationError,
  type AccessContext,
  type DataAccess,
  type Media,
} from "@/server/auth";
import type { Executor } from "@/server/auth/context";
import { findMediaForUse, findVisibleMedia, mediaRepository } from "@/server/auth/repositories/media";
import type { Database } from "@/server/db";
import { auditLog, expressBroadcasts, expressBroadcastScreens, jobs, media as mediaTable } from "@/server/db/schema";
import { findClientJargon } from "@/test-utils/jargon";
import { createDeleteMediaHandler, createUploadMediaHandler } from "@/worker/jobs/media";
import { runNextJob } from "@/worker/jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "@/worker/test-utils";
import { deleteMedia, describeUsageIn, MEDIA_IN_USE_ENDING, MediaInUseError, STILL_USED_PREFIX } from "./delete";
import { importMedia } from "./import";
import { clientMessageForJob, localizeMediaMessage, mediaStateById } from "./library";
import { MAGIC } from "./test-samples";
import { NO_MEDIA_TOOLS } from "./tools";

const state = vi.hoisted(() => ({ handle: undefined as unknown }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

const HOUR = 3_600_000;
const NBSP = "\u00a0";
const plain = (s: string) => s.replace(/[\u00a0\u202f]/g, " ");
const STOPPED_FR = "(arrêtée, pas encore retirée des écrans)";
const STOPPED_EN = "(stopped, not yet removed from screens)";
const ENDED_FR = "(terminée, pas encore retirée des écrans)";
const ENDED_EN = "(finished, not yet removed from screens)";
const FAILED_FR = "(en échec, pas encore retirée des écrans)";
const FAILED_EN = "(failed, not yet removed from screens)";
const NOT_YET_REMOVED_FR = `Ce média n'est pas encore retiré des écrans${NBSP}: réessayez dans un instant.`;
const NOT_YET_REMOVED_EN = "This file hasn't been removed from screens yet: try again in a moment.";
const STILL_USED_EN = en["mediaError.stillUsed"];

let b: Bench;
let data: DataAccess;
let adminAsA: AccessContext;
let adminAsB: AccessContext;
let nextEventId = 211_000;

beforeEach(async () => {
  b = await createBench();
  state.handle = b.handle;
  data = createDataAccess(b.handle.db);
  adminAsA = { userId: b.ids.admin, role: "admin", clientId: null, actingAsClientId: b.ids.A };
  adminAsB = { userId: b.ids.admin, role: "admin", clientId: null, actingAsClientId: b.ids.B };
});
afterEach(async () => {
  b.shift(0);
  await b?.close();
});
afterAll(closeSharedDatabase);

const deps = () => ({ data, storageDir: b.deps.config.storageDir, tools: async () => NO_MEDIA_TOOLS });
async function runWorker(max = 8) {
  const handlers = {
    upload_media: createUploadMediaHandler({ tools: async () => NO_MEDIA_TOOLS }),
    delete_media: createDeleteMediaHandler(),
  };
  for (let i = 0; i < max && (await runNextJob(b.deps, handlers)); i++);
}

/** Média écrit directement en base (aucun envoi), avec des champs au choix. */
async function row(clientId: string, patch: Partial<typeof mediaTable.$inferInsert> = {}): Promise<Media> {
  const [inserted] = await b.handle.db
    .insert(mediaTable)
    .values({ clientId, name: "Affiche", type: "image", sizeBytes: 10, mimeType: "image/png", ...patch })
    .returning();
  return inserted!;
}
const mediaRow = async (id: string) => (await b.handle.db.select().from(mediaTable).where(eq(mediaTable.id, id)))[0];

type Status = "pending" | "active" | "ended" | "cancelled" | "failed";
/** Diffusion express en base ; `removed: false` = son passage est encore sur les écrans (bloque). */
async function express(mediaId: string, startsAt: string, status: Status, { removed = false, hours = 1, clientId = b.ids.A, screenId = b.ids.screen1 } = {}) {
  const start = new Date(startsAt);
  const [inserted] = await b.handle.db
    .insert(expressBroadcasts)
    .values({
      clientId,
      mediaId,
      startsAt: start,
      endsAt: new Date(start.getTime() + hours * HOUR),
      status,
      xiboEventId: removed ? null : nextEventId++,
    })
    .returning();
  await b.handle.db.insert(expressBroadcastScreens).values({ broadcastId: inserted!.id, screenId });
  return inserted!;
}

async function refused(ctx: AccessContext, mediaId: string): Promise<MediaInUseError> {
  const error = await deleteMedia(ctx, mediaId, deps()).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(MediaInUseError);
  expect(await b.handle.db.select().from(jobs).where(eq(jobs.type, "delete_media"))).toEqual([]);
  expect((await mediaRow(mediaId))!.deletingAt).toBeNull();
  return error as MediaInUseError;
}

/** La ligne du média est-elle verrouillée par la transaction en cours (`xmax` = numéro de la transaction) ? */
async function lockedByThisTransaction(tx: Executor, id: string): Promise<boolean> {
  const result = (await tx.execute(
    sql`select xmax::text as xmax, (txid_current() % 4294967296)::text as txid from media where id = ${id}`,
  )) as unknown as { rows: { xmax: string; txid: string }[] };
  const [r] = result.rows;
  if (!r) throw new Error("ligne absente");
  return r.xmax === r.txid;
}

interface Seen {
  /** Lectures de la table des médias faites dans la transaction : texte SQL et paramètres. */
  reads: { sql: string; params: unknown[] }[];
  /** Pour chaque suppression de ligne : la ligne était-elle déjà verrouillée par la transaction ? */
  lockedBeforeDelete: boolean[];
}

/**
 * Base qui observe les transactions sans rien changer à leur résultat : texte
 * et paramètres des lectures de `media`, et état du verrou de la ligne juste
 * avant sa suppression (`tx.delete(media).where(…).returning()`).
 */
function observed(db: Database, mediaId: string, seen: Seen): Database {
  const wrapQuery = <T extends object>(query: T): T =>
    new Proxy(query, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target) as unknown;
        if (typeof value !== "function") return value;
        if (prop === "then") {
          const q = (target as unknown as { toSQL: () => { sql: string; params: unknown[] } }).toSQL();
          if (/from "media"/.test(q.sql)) seen.reads.push(q);
          return (value as (...a: unknown[]) => unknown).bind(target);
        }
        return (...args: unknown[]) => {
          const result = (value as (...a: unknown[]) => unknown).apply(target, args);
          return result && typeof result === "object" ? wrapQuery(result) : result;
        };
      },
    });
  const wrapTx = (tx: Executor): Executor =>
    new Proxy(tx, {
      get(t, p) {
        const value = Reflect.get(t, p, t) as unknown;
        if (typeof value !== "function") return value;
        if (p === "select") return (...args: unknown[]) => wrapQuery((value as (...a: unknown[]) => object).apply(t, args));
        if (p === "delete") {
          return (table: unknown) => {
            const builder = (value as (x: unknown) => { where: (...w: unknown[]) => { returning: (...r: unknown[]) => PromiseLike<unknown> } }).call(t, table);
            if (table !== mediaTable) return builder;
            return {
              where: (...w: unknown[]) => {
                const filtered = builder.where(...w);
                return {
                  returning: (...r: unknown[]) => ({
                    then: (ok: (v: unknown) => unknown, ko: (e: unknown) => unknown) =>
                      lockedByThisTransaction(t, mediaId)
                        .then((locked) => {
                          seen.lockedBeforeDelete.push(locked);
                          return filtered.returning(...r);
                        })
                        .then(ok, ko),
                  }),
                };
              },
            };
          };
        }
        return (value as (...a: unknown[]) => unknown).bind(t);
      },
    });
  return new Proxy(db, {
    get(target, prop) {
      if (prop !== "transaction") return Reflect.get(target, prop, target) as unknown;
      return (run: (tx: Executor) => Promise<unknown>) => target.transaction((tx) => run(wrapTx(tx)));
    },
  });
}

describe("QA T211 — plusieurs diffusions d'états différents bloquent le même média (base)", () => {
  it("ordre chronologique (pas l'ordre d'écriture), un libellé par état, FR + EN ; les diffusions retirées ne sont pas nommées", async () => {
    const m = await row(b.ids.A);
    // Écrites dans le désordre.
    await express(m.id, "2027-01-10T17:00:00Z", "pending");
    await express(m.id, "2026-11-26T15:00:00Z", "failed");
    await express(m.id, "2026-11-26T12:00:00Z", "cancelled");
    await express(m.id, "2026-12-29T08:00:00Z", "active");
    await express(m.id, "2026-11-26T09:00:00Z", "ended");
    // Finies ET retirées des écrans : ne bloquent plus, jamais nommées.
    await express(m.id, "2026-11-20T09:00:00Z", "cancelled", { removed: true });
    await express(m.id, "2026-11-21T09:00:00Z", "ended", { removed: true });

    const error = await refused(b.ctx.a, m.id);
    expect(error.placesIn("fr").map(plain)).toEqual([
      `la diffusion express du 26 novembre 2026 à 10:00 ${ENDED_FR}`,
      `la diffusion express du 26 novembre 2026 à 13:00 ${STOPPED_FR}`,
      `la diffusion express du 26 novembre 2026 à 16:00 ${FAILED_FR}`,
      "la diffusion express du 29 décembre 2026 à 09:00",
      "la diffusion express du 10 janvier 2027 à 18:00",
    ]);
    expect(error.placesIn("en").map(plain)).toEqual([
      `express broadcast of Nov 26, 2026, 10:00 AM ${ENDED_EN}`,
      `express broadcast of Nov 26, 2026, 1:00 PM ${STOPPED_EN}`,
      `express broadcast of Nov 26, 2026, 4:00 PM ${FAILED_EN}`,
      "express broadcast of Dec 29, 2026, 9:00 AM",
      "express broadcast of Jan 10, 2027, 6:00 PM",
    ]);
    expect(error.message.startsWith(STILL_USED_PREFIX)).toBe(true);
    expect(error.message.endsWith(MEDIA_IN_USE_ENDING)).toBe(true);
    expect(error.message).toBe(`${STILL_USED_PREFIX}${error.places.join(", ")}${MEDIA_IN_USE_ENDING}`);
    // Une seule diffusion annulée : un seul « arrêtée », jamais « terminée » pour elle.
    expect(error.places.filter((p) => p.includes("arrêtée"))).toHaveLength(1);
    expect(error.places.filter((p) => p.includes("terminée"))).toHaveLength(1);
  });

  it("annulée et terminée à la même heure : les deux nommées, chacune avec son libellé", async () => {
    const m = await row(b.ids.A);
    const cancelled = await express(m.id, "2026-11-26T12:00:00Z", "cancelled");
    const ended = await express(m.id, "2026-11-26T12:00:00Z", "ended");
    const error = await refused(b.ctx.a, m.id);
    // Même début : ordre par identifiant (stable), chaque libellé suit sa diffusion.
    const byId = [
      [cancelled.id, `la diffusion express du 26 novembre 2026 à 13:00 ${STOPPED_FR}`],
      [ended.id, `la diffusion express du 26 novembre 2026 à 13:00 ${ENDED_FR}`],
    ].sort(([x], [y]) => (x! < y! ? -1 : 1));
    expect(error.usage.map((u) => u.id)).toEqual(byId.map(([id]) => id));
    expect(error.places.map(plain)).toEqual(byId.map(([, text]) => text));
  });

  it("annulée retirée des écrans mais dont la dernière tâche de retrait a échoué : bloque, « arrêtée »", async () => {
    const m = await row(b.ids.A);
    const cancelled = await express(m.id, "2026-11-26T12:00:00Z", "cancelled", { removed: true });
    await b.handle.db.insert(jobs).values({
      type: "sync_express",
      clientId: b.ids.A,
      status: "failed",
      createdByRole: "system",
      payload: { broadcastId: cancelled.id, syncRequests: 0 },
      error: "Xibo ne répond pas.",
      finishedAt: new Date(),
    });
    const error = await refused(b.ctx.a, m.id);
    expect(error.places.map(plain)).toEqual([`la diffusion express du 26 novembre 2026 à 13:00 ${STOPPED_FR}`]);
    expect(error.placesIn("en").map(plain)).toEqual([`express broadcast of Nov 26, 2026, 1:00 PM ${STOPPED_EN}`]);
    // Le détail technique de la tâche (« Xibo ne répond pas. ») n'apparaît jamais dans le refus.
    expect(error.message).not.toMatch(/xibo/i);
  });
});

describe("QA T211 — diffusion annulée et changements d'heure (heure de Paris, base)", () => {
  it.each([
    ["mars 2026, juste avant le saut (01:59)", "2026-03-29T00:59:00Z", "29 mars 2026 à 01:59", "Mar 29, 2026, 1:59 AM"],
    ["mars 2026, juste après le saut (03:00)", "2026-03-29T01:00:00Z", "29 mars 2026 à 03:00", "Mar 29, 2026, 3:00 AM"],
    ["octobre 2026, 02:30 heure d'été", "2026-10-25T00:30:00Z", "25 octobre 2026 à 02:30 (heure d'été)", "Oct 25, 2026, 2:30 AM (summer time)"],
    ["octobre 2026, 02:30 heure d'hiver", "2026-10-25T01:30:00Z", "25 octobre 2026 à 02:30 (heure d'hiver)", "Oct 25, 2026, 2:30 AM (winter time)"],
    ["mars 2027, juste après le saut (03:00)", "2027-03-28T01:00:00Z", "28 mars 2027 à 03:00", "Mar 28, 2027, 3:00 AM"],
    ["octobre 2027, 02:00 heure d'été (début de l'heure répétée)", "2027-10-31T00:00:00Z", "31 octobre 2027 à 02:00 (heure d'été)", "Oct 31, 2027, 2:00 AM (summer time)"],
    ["octobre 2027, 02:59 heure d'hiver (fin de l'heure répétée)", "2027-10-31T01:59:00Z", "31 octobre 2027 à 02:59 (heure d'hiver)", "Oct 31, 2027, 2:59 AM (winter time)"],
    ["minuit du Nouvel An", "2026-12-31T23:00:00Z", "1 janvier 2027 à 00:00", "Jan 1, 2027, 12:00 AM"],
  ])("%s", async (_name, iso, frDate, enDate) => {
    const m = await row(b.ids.A);
    // Diffusion de 3 h : elle chevauche le changement d'heure ; seul son début est nommé.
    await express(m.id, iso, "cancelled", { hours: 3 });
    const error = await refused(b.ctx.a, m.id);
    expect(error.places.map(plain)).toEqual([`la diffusion express du ${frDate} ${STOPPED_FR}`]);
    expect(error.placesIn("en").map(plain)).toEqual([`express broadcast of ${enDate} ${STOPPED_EN}`]);
  });

  it("heure répétée d'octobre : annulée (été), terminée (hiver), en échec (après) — ordre réel, saison précisée", async () => {
    const m = await row(b.ids.A);
    await express(m.id, "2026-10-25T02:30:00Z", "failed");
    await express(m.id, "2026-10-25T01:30:00Z", "ended");
    await express(m.id, "2026-10-25T00:30:00Z", "cancelled");
    const error = await refused(b.ctx.a, m.id);
    expect(error.places.map(plain)).toEqual([
      `la diffusion express du 25 octobre 2026 à 02:30 (heure d'été) ${STOPPED_FR}`,
      `la diffusion express du 25 octobre 2026 à 02:30 (heure d'hiver) ${ENDED_FR}`,
      `la diffusion express du 25 octobre 2026 à 03:30 ${FAILED_FR}`,
    ]);
    expect(error.placesIn("en").map(plain)).toEqual([
      `express broadcast of Oct 25, 2026, 2:30 AM (summer time) ${STOPPED_EN}`,
      `express broadcast of Oct 25, 2026, 2:30 AM (winter time) ${ENDED_EN}`,
      `express broadcast of Oct 25, 2026, 3:30 AM ${FAILED_EN}`,
    ]);
  });
});

describe("QA T211 — isolation : lecture sous verrou et data.media.delete", () => {
  it("B ne lit pas le média de A, avec ou sans verrou, et ne le verrouille pas", async () => {
    const m = await row(b.ids.A);
    await b.handle.db.transaction(async (tx) => {
      await expect(findVisibleMedia(tx, b.ctx.b, m.id)).rejects.toBeInstanceOf(NotFoundError);
      await expect(findVisibleMedia(tx, b.ctx.b, m.id, { lock: "update" })).rejects.toBeInstanceOf(NotFoundError);
      await expect(findVisibleMedia(tx, adminAsB, m.id, { lock: "update" })).rejects.toBeInstanceOf(NotFoundError);
      expect(await lockedByThisTransaction(tx, m.id)).toBe(false);
    });
  });

  it("verrou réel : seule la ligne demandée, et seulement avec `lock: \"update\"`", async () => {
    const m = await row(b.ids.A);
    const other = await row(b.ids.A);
    await b.handle.db.transaction(async (tx) => {
      expect((await findVisibleMedia(tx, b.ctx.a, m.id)).id).toBe(m.id);
      expect(await lockedByThisTransaction(tx, m.id)).toBe(false);
    });
    await b.handle.db.transaction(async (tx) => {
      expect((await findVisibleMedia(tx, b.ctx.a, m.id, { lock: "update" })).id).toBe(m.id);
      expect(await lockedByThisTransaction(tx, m.id)).toBe(true);
      expect(await lockedByThisTransaction(tx, other.id)).toBe(false);
    });
    // Équipe Tevee dans l'espace de A, et vue de tous les clients : même lecture, même verrou.
    for (const ctx of [adminAsA, b.ctx.admin]) {
      await b.handle.db.transaction(async (tx) => {
        expect((await findVisibleMedia(tx, ctx, m.id, { lock: "update" })).clientId).toBe(b.ids.A);
        expect(await lockedByThisTransaction(tx, m.id)).toBe(true);
      });
    }
  });

  it("B (et l'équipe Tevee dans l'espace de B) ne supprime pas le média de A, quel que soit son état : « introuvable », rien d'écrit", async () => {
    const cases: [string, Partial<typeof mediaTable.$inferInsert>, boolean][] = [
      ["libre", {}, false],
      ["encore dans la médiathèque des écrans", { xiboMediaId: 4_001 }, false],
      ["version longue encore là", { loopXiboMediaId: 4_002 }, false],
      ["en cours de suppression", { deletingAt: new Date("2026-11-26T12:00:00Z") }, false],
      ["diffusion annulée pas encore retirée", {}, true],
    ];
    for (const [name, patch, withExpress] of cases) {
      const m = await row(b.ids.A, patch);
      if (withExpress) await express(m.id, "2026-11-26T12:00:00Z", "cancelled");
      for (const ctx of [b.ctx.b, adminAsB]) {
        const error = await data.media.delete(ctx, m.id).catch((e: unknown) => e);
        expect(error, name).toBeInstanceOf(NotFoundError);
        expect(error, name).not.toBeInstanceOf(ValidationError);
        // Jamais un refus qui révélerait l'état du média de A.
        expect(localizedErrorMessage("fr", error as Error), name).not.toMatch(/retiré|utilisé|écrans/);
      }
      expect(await mediaRow(m.id), name).toEqual(m);
    }
    const audits = await b.handle.db.select().from(auditLog).where(eq(auditLog.action, "media.delete"));
    expect(audits).toEqual([]);
  });

  it("B demande la suppression du média de A bloqué par une diffusion annulée : « introuvable », aucun endroit révélé", async () => {
    const m = await row(b.ids.A);
    await express(m.id, "2026-11-26T12:00:00Z", "cancelled");
    for (const ctx of [b.ctx.b, adminAsB]) {
      const error = await deleteMedia(ctx, m.id, deps()).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(NotFoundError);
      expect(error).not.toBeInstanceOf(MediaInUseError);
      await b.handle.db.transaction(async (tx) => {
        await expect(findMediaUsage(tx, ctx, m.id)).rejects.toBeInstanceOf(NotFoundError);
      });
    }
    // A, lui, voit le refus avec l'endroit.
    expect((await refused(b.ctx.a, m.id)).places.map(plain)).toEqual([`la diffusion express du 26 novembre 2026 à 13:00 ${STOPPED_FR}`]);
  });

  it("équipe Tevee dans l'espace de A : supprime le média libre de A (audit au nom de l'espace), refus sans jargon sinon", async () => {
    const free = await row(b.ids.A);
    await data.media.delete(adminAsA, free.id);
    expect(await mediaRow(free.id)).toBeUndefined();
    const [audit] = await b.handle.db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "media.delete"), eq(auditLog.targetId, free.id)));
    expect(audit).toMatchObject({ clientId: b.ids.A, actingAsClientId: b.ids.A, actorUserId: b.ids.admin });

    const inScreens = await row(b.ids.A, { xiboMediaId: 4_003 });
    const error = await data.media.delete(adminAsA, inScreens.id).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ValidationError);
    expect(localizedErrorMessage("fr", error as ValidationError)).toBe(NOT_YET_REMOVED_FR);
    expect(localizedErrorMessage("en", error as ValidationError)).toBe(NOT_YET_REMOVED_EN);
    expect(await mediaRow(inScreens.id)).toBeDefined();
  });

  it("identifiant vide, trop long, avec caractère interdit ou inconnu : même refus avec et sans verrou, rien supprimé", async () => {
    const m = await row(b.ids.A);
    const all = async () => (await b.handle.db.select().from(mediaTable)).sort((x, y) => (x.id < y.id ? -1 : 1));
    const before = await all();
    for (const id of ["", "x".repeat(10_000), `${m.id}\u0000`, `${m.id}\u200b`, "' or 1=1 --", m.id.toUpperCase()]) {
      await b.handle.db.transaction(async (tx) => {
        const plainRead = await findVisibleMedia(tx, b.ctx.a, id).catch((e: unknown) => e);
        const lockedRead = await findVisibleMedia(tx, b.ctx.a, id, { lock: "update" }).catch((e: unknown) => e);
        expect(plainRead, JSON.stringify(id.slice(0, 40))).toBeInstanceOf(NotFoundError);
        expect(lockedRead, JSON.stringify(id.slice(0, 40))).toBeInstanceOf(NotFoundError);
      });
      await expect(data.media.delete(b.ctx.a, id)).rejects.toBeInstanceOf(NotFoundError);
    }
    expect(await all()).toEqual(before);
  });

  it("contexte sans personne ou compte client sans commerce : refusé avant toute lecture, avec ou sans verrou", async () => {
    const m = await row(b.ids.A);
    const bad = [
      { userId: "", role: "client", clientId: b.ids.A },
      { userId: b.ids.userA, role: "client", clientId: null },
      { userId: b.ids.userA, role: "client", clientId: b.ids.A, actingAsClientId: b.ids.B },
    ] as unknown as AccessContext[];
    for (const ctx of bad) {
      await b.handle.db.transaction(async (tx) => {
        await expect(findVisibleMedia(tx, ctx, m.id, { lock: "update" })).rejects.toBeInstanceOf(AccessDeniedError);
        expect(await lockedByThisTransaction(tx, m.id)).toBe(false);
      });
      await expect(data.media.delete(ctx, m.id)).rejects.toBeInstanceOf(AccessDeniedError);
    }
    expect(await mediaRow(m.id)).toBeDefined();
  });
});

describe("QA T211 — data.media.delete lit la ligne sous verrou, par la garde commune", () => {
  it("une seule lecture de `media`, FOR UPDATE, filtrée par le bon client ; ligne verrouillée avant sa suppression", async () => {
    for (const [ctx, clientId] of [
      [b.ctx.a, b.ids.A],
      [adminAsA, b.ids.A],
    ] as const) {
      const m = await row(b.ids.A);
      const seen: Seen = { reads: [], lockedBeforeDelete: [] };
      await mediaRepository(observed(b.handle.db, m.id, seen)).delete(ctx, m.id);
      expect(seen.reads).toHaveLength(1);
      expect(seen.reads[0]!.sql).toMatch(/for update$/i);
      expect(seen.reads[0]!.sql).toMatch(/"media"\."client_id"/);
      expect(seen.reads[0]!.params).toEqual(expect.arrayContaining([m.id, clientId]));
      expect(seen.lockedBeforeDelete).toEqual([true]);
      expect(await mediaRow(m.id)).toBeUndefined();
    }
  });

  it("équipe Tevee (tous les clients) : lecture sous verrou sans filtre par client, mais par identifiant", async () => {
    const m = await row(b.ids.B);
    const seen: Seen = { reads: [], lockedBeforeDelete: [] };
    await mediaRepository(observed(b.handle.db, m.id, seen)).delete(b.ctx.admin, m.id);
    expect(seen.reads).toHaveLength(1);
    expect(seen.reads[0]!.sql).toMatch(/for update$/i);
    expect(seen.reads[0]!.params).toContain(m.id);
    expect(seen.lockedBeforeDelete).toEqual([true]);
  });

  it("refus (encore sur les écrans, diffusion annulée) : rien n'est supprimé, la ligne et son état restent", async () => {
    const inScreens = await row(b.ids.A, { xiboMediaId: 4_010, loopXiboMediaId: 4_011 });
    const blocked = await row(b.ids.A);
    await express(blocked.id, "2026-11-26T12:00:00Z", "cancelled");
    for (const m of [inScreens, blocked]) {
      const seen: Seen = { reads: [], lockedBeforeDelete: [] };
      const error = await mediaRepository(observed(b.handle.db, m.id, seen))
        .delete(b.ctx.a, m.id)
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ValidationError);
      expect(seen.reads).toHaveLength(1);
      expect(seen.reads[0]!.sql).toMatch(/for update$/i);
      expect(seen.lockedBeforeDelete).toEqual([]);
      expect(await mediaRow(m.id)).toEqual(m);
    }
    // Diffusion pas finie : refus « encore utilisé » (aucun endroit nommé ici), traduit.
    const error = (await data.media.delete(b.ctx.a, blocked.id).catch((e: unknown) => e)) as ValidationError;
    expect(localizedErrorMessage("fr", error)).toBe(fr["mediaError.stillUsed"]);
    expect(localizedErrorMessage("en", error)).toBe(STILL_USED_EN);
  });
});

describe("QA T211 — média en cours de suppression (`deletingAt`)", () => {
  it("retiré des écrans : A le supprime (dernière étape) ; encore sur les écrans : refus sans jargon, état gardé", async () => {
    const deletingAt = new Date("2026-11-26T12:00:00Z");
    const gone = await row(b.ids.A, { deletingAt });
    await data.media.delete(b.ctx.a, gone.id);
    expect(await mediaRow(gone.id)).toBeUndefined();

    for (const patch of [{ xiboMediaId: 4_020 }, { loopXiboMediaId: 4_021 }]) {
      const still = await row(b.ids.A, { deletingAt, ...patch });
      const error = await data.media.delete(b.ctx.a, still.id).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ValidationError);
      expect((error as ValidationError).message).toBe(NOT_YET_REMOVED_FR);
      expect(localizedErrorMessage("en", error as ValidationError)).toBe(NOT_YET_REMOVED_EN);
      expect((await mediaRow(still.id))!.deletingAt).toEqual(deletingAt);
    }
  });

  it("la lecture sous verrou rend le média en cours de suppression (pas de refus) ; la lecture pour utilisation le refuse toujours", async () => {
    const m = await row(b.ids.A, { deletingAt: new Date("2026-11-26T12:00:00Z") });
    await b.handle.db.transaction(async (tx) => {
      expect((await findVisibleMedia(tx, b.ctx.a, m.id, { lock: "update" })).deletingAt).not.toBeNull();
      await expect(findMediaForUse(tx, b.ctx.a, m.id)).rejects.toMatchObject({ message: fr["mediaError.beingDeleted"] });
      await expect(findVisibleMedia(tx, b.ctx.b, m.id, { lock: "update" })).rejects.toBeInstanceOf(NotFoundError);
    });
  });
});

describe("QA T211 — anciens refus enregistrés : affichés en FR et en EN (médiathèque)", () => {
  const OLD_CANCELLED_PLACE = `la diffusion express du 27 novembre 2026 à 18:00 ${ENDED_FR}`;
  const NEW_CANCELLED_PLACE = `la diffusion express du 27 novembre 2026 à 18:00 ${STOPPED_FR}`;
  const head = (space: string, places: string) => `Ce média est encore utilisé${space}: ${places}`;
  const T39_END_ORDINARY =
    ". Retirez-le d'abord des écrans et des campagnes ; s'il a servi à une diffusion express, même terminée, il ne peut pas être supprimé.";
  const T39_END_NBSP = T39_END_ORDINARY.replace(" ;", `${NBSP};`);
  const T40_END = `. Retirez-le d'abord des écrans et des campagnes, même terminées${NBSP}; s'il a servi à une diffusion express, même terminée, il ne peut pas être supprimé.`;
  const PRE_T39_END = ". Retirez-le d'abord de ces endroits.";

  async function failedDeletion(mediaId: string, error: string, clientId = b.ids.A) {
    await b.handle.db.insert(jobs).values({
      type: "delete_media",
      clientId,
      status: "failed",
      payload: { mediaId },
      error,
      finishedAt: new Date(),
    });
  }

  it.each([
    ["ancien libellé « terminée » pour une annulée, fin T39 (espace ordinaire)", head(" ", OLD_CANCELLED_PLACE) + T39_END_ORDINARY, head(" ", OLD_CANCELLED_PLACE) + MEDIA_IN_USE_ENDING],
    ["ancien libellé, fin T39 (espace insécable)", head(NBSP, OLD_CANCELLED_PLACE) + T39_END_NBSP, head(NBSP, OLD_CANCELLED_PLACE) + MEDIA_IN_USE_ENDING],
    ["ancien libellé, fin T40", head(NBSP, OLD_CANCELLED_PLACE) + T40_END, head(NBSP, OLD_CANCELLED_PLACE) + MEDIA_IN_USE_ENDING],
    ["ancien libellé, fin actuelle (T112 à T211)", head(NBSP, OLD_CANCELLED_PLACE) + MEDIA_IN_USE_ENDING, head(NBSP, OLD_CANCELLED_PLACE) + MEDIA_IN_USE_ENDING],
    ["ancien libellé, fin d'avant T39 (toujours vraie)", head(" ", OLD_CANCELLED_PLACE) + PRE_T39_END, head(" ", OLD_CANCELLED_PLACE) + PRE_T39_END],
    ["nouveau libellé « arrêtée »", STILL_USED_PREFIX + NEW_CANCELLED_PLACE + MEDIA_IN_USE_ENDING, STILL_USED_PREFIX + NEW_CANCELLED_PLACE + MEDIA_IN_USE_ENDING],
    ["ancien et nouveau libellés mêlés, plusieurs endroits", `${STILL_USED_PREFIX}l'écran « Vitrine », ${OLD_CANCELLED_PLACE}, ${NEW_CANCELLED_PLACE}${T40_END}`, `${STILL_USED_PREFIX}l'écran « Vitrine », ${OLD_CANCELLED_PLACE}, ${NEW_CANCELLED_PLACE}${MEDIA_IN_USE_ENDING}`],
  ])("%s : A et l'équipe Tevee dans son espace lisent le texte en FR, la traduction en EN ; B ne lit rien", async (_name, stored, shownFr) => {
    const m = await row(b.ids.A);
    await failedDeletion(m.id, stored);
    for (const ctx of [b.ctx.a, adminAsA]) {
      const { state: s } = await mediaStateById(ctx, m.id, { data });
      expect(s).toEqual({ kind: "delete_failed", message: shownFr, technical: stored, blocked: false });
      expect(stateLabel(s, "fr")).toBe(`Échec de la suppression${NBSP}: ${shownFr}`);
      expect(stateLabel(s, "en")).toBe(`Deletion failed: ${STILL_USED_EN}`);
      expect(stateLabel(s, "fr")).not.toMatch(/ne peut pas être supprimé/);
    }
    await expect(mediaStateById(b.ctx.b, m.id, { data })).rejects.toBeInstanceOf(NotFoundError);
  });

  it("ancien texte du refus de data.media.delete (« encore dans Xibo ») s'il était en base : jamais montré, message générique sans « Xibo »", async () => {
    const OLD = `Ce média est encore dans Xibo${NBSP}: il doit d'abord y être supprimé.`;
    const m = await row(b.ids.A);
    await failedDeletion(m.id, OLD);
    const { state: s } = await mediaStateById(b.ctx.a, m.id, { data });
    expect(s).toMatchObject({ kind: "delete_failed", message: fr["mediaError.deleteFailedGeneric"], technical: OLD });
    for (const locale of ["fr", "en"] as const) expect(stateLabel(s, locale)).not.toMatch(/xibo/i);
    expect(stateLabel(s, "en")).toBe(`Deletion failed: ${en["mediaError.deleteFailedGeneric"]}`);
  });

  it("ancien texte d'envoi MOV (alias de `library.ts`) : texte actuel en FR, traduit en EN", () => {
    const FORMER_MOV =
      "Les vidéos MOV (iPhone) ne peuvent pas être converties sur le serveur pour le moment : exportez-la en MP4, puis réessayez.";
    const shown = clientMessageForJob({ type: "upload_media", error: FORMER_MOV });
    expect(shown).toBe(fr["mediaError.movNeedsConversion"]);
    expect(localizeMediaMessage("en", shown)).toBe(en["mediaError.movNeedsConversion"]);
  });

  it("refus de Xibo « encore utilisé chez lui » : message « équipe Tevee », sans « Xibo », dans les deux langues", async () => {
    const m = await row(b.ids.A);
    await failedDeletion(m.id, "Xibo indique que ce média est encore utilisé (HTTP 409 : layout 12).");
    const { state: s } = await mediaStateById(b.ctx.a, m.id, { data });
    expect(s).toMatchObject({ kind: "delete_failed", message: fr["mediaError.deleteNeedsTevee"] });
    expect(stateLabel(s, "fr")).toBe(`Échec de la suppression${NBSP}: ${fr["mediaError.deleteNeedsTevee"]}`);
    expect(stateLabel(s, "en")).toBe(`Deletion failed: ${en["mediaError.deleteNeedsTevee"]}`);
    for (const locale of ["fr", "en"] as const) expect(stateLabel(s, locale)).not.toMatch(/xibo|http|layout/i);
  });

  it("le même texte enregistré par une tâche de B citant le média de A : jamais associé au média de A", async () => {
    const m = await row(b.ids.A);
    await failedDeletion(m.id, STILL_USED_PREFIX + NEW_CANCELLED_PLACE + MEDIA_IN_USE_ENDING, b.ids.B);
    const { state: s } = await mediaStateById(b.ctx.a, m.id, { data });
    expect(s.kind).not.toBe("delete_failed");
    expect(JSON.stringify(s)).not.toContain("arrêtée");
  });
});

describe("QA T211 — aucun « Xibo » ni jargon dans les textes du commerçant", () => {
  const keys = (Object.keys(fr) as (keyof typeof fr)[]).filter((k) => k.startsWith("mediaPlace.") || k.startsWith("mediaError."));

  it("chaque clé `mediaPlace.*` / `mediaError.*` existe en anglais ; aucune ne contient « Xibo » ni un mot de jargon", () => {
    expect(keys.length).toBeGreaterThan(20);
    expect(keys).toContain("mediaPlace.expressCancelled");
    expect(keys).toContain("mediaError.notYetRemoved");
    for (const key of keys) {
      const texts = [fr[key], en[key as keyof typeof en]];
      for (const text of texts) {
        expect(typeof text, key).toBe("string");
        expect(text, key).not.toMatch(/xibo/i);
        expect(findClientJargon(text as string), `${key} : ${text}`).toBeNull();
      }
    }
  });

  it("libellés fabriqués pour chaque état et refus `notYetRemoved` : sans « Xibo » ni jargon, dans les deux langues", () => {
    const at = new Date("2026-10-25T00:30:00Z");
    for (const status of ["pending", "active", "ended", "cancelled", "failed", "", "inconnu"]) {
      for (const locale of ["fr", "en"] as const) {
        const text = describeUsageIn(locale, { kind: "express", id: "x", startsAt: at, endsAt: new Date(at.getTime() + HOUR), status });
        expect(findClientJargon(text), text).toBeNull();
      }
    }
    // Statut inattendu : libellé neutre, jamais « arrêtée ».
    expect(describeUsageIn("fr", { kind: "express", id: "x", startsAt: at, endsAt: at, status: "CANCELLED" })).not.toMatch(/arrêtée/);
    const error = new ValidationError({ key: "mediaError.notYetRemoved" });
    for (const locale of ["fr", "en"] as const) {
      expect(findClientJargon(localizedErrorMessage(locale, error))).toBeNull();
    }
    expect(translate("en", "mediaError.notYetRemoved")).toBe(NOT_YET_REMOVED_EN);
  });
});

describe("QA T211 — parcours complet contre le Xibo simulé", () => {
  const inXibo = (mediaId: string) => [...b.mock.state.media.values()].some((m) => m.name === `tevee-media-${mediaId}`);

  it("refus immédiat « arrêtée », refus tardif du worker lu en FR/EN, puis suppression une fois la diffusion retirée", async () => {
    const { media } = await importMedia(b.ctx.a, { fileName: "Promo.png", buffer: MAGIC.png() }, deps());
    await runWorker();
    expect((await mediaRow(media.id))!.xiboMediaId).not.toBeNull();
    expect(inXibo(media.id)).toBe(true);

    // 1. Diffusion annulée dont le passage est encore sur les écrans : refus immédiat, rien demandé.
    const first = await express(media.id, "2026-10-25T00:30:00Z", "cancelled");
    const immediate = await refused(b.ctx.a, media.id);
    expect(immediate.places.map(plain)).toEqual([`la diffusion express du 25 octobre 2026 à 02:30 (heure d'été) ${STOPPED_FR}`]);
    // B ne peut rien demander sur ce média.
    await expect(deleteMedia(b.ctx.b, media.id, deps())).rejects.toBeInstanceOf(NotFoundError);

    // 2. Retirée : la suppression est acceptée… mais une autre diffusion annulée non retirée apparaît avant le worker.
    await b.handle.db.update(expressBroadcasts).set({ xiboEventId: null }).where(eq(expressBroadcasts.id, first.id));
    const job = await deleteMedia(b.ctx.a, media.id, deps());
    expect(job.type).toBe("delete_media");
    const late = await express(media.id, "2026-03-29T01:00:00Z", "cancelled");
    await runWorker();
    const [failed] = await b.handle.db.select().from(jobs).where(eq(jobs.id, job.id));
    expect(failed!.status).toBe("failed");
    const lateFr = `${STILL_USED_PREFIX}la diffusion express du 29 mars 2026 à 03:00 ${STOPPED_FR}${MEDIA_IN_USE_ENDING}`;
    expect(plain(failed!.error!)).toBe(plain(lateFr));
    expect(inXibo(media.id)).toBe(true);
    const after = await mediaRow(media.id);
    expect(after!.deletingAt).toBeNull();
    expect(after!.xiboMediaId).not.toBeNull();
    const { state: s } = await mediaStateById(b.ctx.a, media.id, { data });
    expect(s.kind).toBe("delete_failed");
    expect(plain(stateLabel(s, "fr"))).toBe(plain(`Échec de la suppression${NBSP}: ${lateFr}`));
    expect(stateLabel(s, "en")).toBe(`Deletion failed: ${STILL_USED_EN}`);
    await expect(mediaStateById(b.ctx.b, media.id, { data })).rejects.toBeInstanceOf(NotFoundError);

    // 3. Suppression de la ligne seule : refusée tant que la diffusion n'est pas retirée, puis tant que
    //    le média est dans la médiathèque des écrans ; textes sans jargon, ligne intacte.
    const direct = await data.media.delete(b.ctx.a, media.id).catch((e: unknown) => e);
    expect(direct).toBeInstanceOf(ValidationError);
    expect(localizedErrorMessage("fr", direct as ValidationError)).toBe(fr["mediaError.stillUsed"]);
    expect(localizedErrorMessage("en", direct as ValidationError)).toBe(STILL_USED_EN);
    await b.handle.db.update(expressBroadcasts).set({ xiboEventId: null }).where(eq(expressBroadcasts.id, late.id));
    const notRemoved = await data.media.delete(b.ctx.a, media.id).catch((e: unknown) => e);
    expect(notRemoved).toBeInstanceOf(ValidationError);
    expect(localizedErrorMessage("fr", notRemoved as ValidationError)).toBe(NOT_YET_REMOVED_FR);
    expect(localizedErrorMessage("en", notRemoved as ValidationError)).toBe(NOT_YET_REMOVED_EN);
    expect(await mediaRow(media.id)).toEqual(after);
    await expect(data.media.delete(b.ctx.b, media.id)).rejects.toBeInstanceOf(NotFoundError);

    // 4. Diffusion retirée : nouvelle demande acceptée, le worker supprime partout ; les diffusions restent, sans média.
    const again = await deleteMedia(b.ctx.a, media.id, deps());
    await runWorker();
    const [done] = await b.handle.db.select().from(jobs).where(eq(jobs.id, again.id));
    expect(done!.status, done!.error ?? "").toBe("succeeded");
    expect(await mediaRow(media.id)).toBeUndefined();
    expect(inXibo(media.id)).toBe(false);
    for (const id of [first.id, late.id]) {
      const [broadcast] = await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id));
      expect(broadcast!.mediaId).toBeNull();
    }
  });
});
