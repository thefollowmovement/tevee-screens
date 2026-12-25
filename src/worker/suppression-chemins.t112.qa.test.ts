// T112 — QA tour 2 : tous les chemins qui suppriment une ligne `media`.
// Depuis T112, la clé `express_broadcasts.media_id` est `ON DELETE SET NULL` :
// la base ne retient plus un média encore utilisé par une diffusion vivante.
// Chemins recensés (`grep -rn "delete(media)" src scripts` et suppression
// d'un client) :
// 1. `data.media.delete` (dépôt, suppression brute) ;
// 2. la tâche `delete_media` du worker (dernier contrôle sous verrou) ;
// 3. la suppression d'un client (clés RESTRICT des médias et diffusions).
// Le ménage des fichiers orphelins, la restauration et les scripts ne
// suppriment aucune ligne `media` (aucun `DELETE` sur cette table).
// Chacun doit laisser intacte une diffusion en attente, en cours, ou au
// retrait inachevé (événement encore enregistré, tâche active, dernière tâche
// en échec). Dates fixes passées (2026) ou lointaines (2036) : le test passe
// aussi avec TEST_AVANCE_JOURS=366.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { translate } from "@/i18n";
import { createDataAccess, NotFoundError, ValidationError, type AccessContext, type DataAccess, type Media } from "@/server/auth";
import { clients, expressBroadcasts, expressBroadcastScreens, jobs, media as mediaTable, restaurants, screens } from "@/server/db/schema";
import { importMedia, type MediaServiceDeps } from "@/server/media";
import { deleteMedia, describeUsageIn } from "@/server/media/delete";
import { MAGIC } from "@/server/media/test-samples";
import { NO_MEDIA_TOOLS } from "@/server/media/tools";
import { createSyncExpressHandler } from "./jobs/express";
import { createDeleteMediaHandler, createUploadMediaHandler } from "./jobs/media";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const HOUR = 3_600_000;
const plain = (s: string) => s.replace(/[\u00a0\u202f]/g, " ");

let b: Bench;
let data: DataAccess;
let eventId = 81_000;
beforeEach(async () => {
  b = await createBench();
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  vi.restoreAllMocks();
  b.mock.clearFaults();
  await b?.close();
});
afterAll(closeSharedDatabase);

const deps = (): MediaServiceDeps => ({ data, storageDir: b.deps.config.storageDir, tools: async () => NO_MEDIA_TOOLS });
const handlers = () => ({
  upload_media: createUploadMediaHandler({ tools: async () => NO_MEDIA_TOOLS }),
  delete_media: createDeleteMediaHandler(),
  sync_express: createSyncExpressHandler(),
});
async function run(max = 8) {
  for (let i = 0; i < max && (await runNextJob(b.deps, handlers())); i++);
}

const mediaRow = async (id: string) => (await b.handle.db.select().from(mediaTable).where(eq(mediaTable.id, id)))[0];
const broadcastRow = async (id: string) => (await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0];
const jobRow = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;

/** Média seulement en base (jamais envoyé) : le dépôt n'a aucune raison « Xibo » de refuser. */
async function localMedia(clientId = b.ids.A, name = "Promo.png"): Promise<Media> {
  const [row] = await b.handle.db
    .insert(mediaTable)
    .values({ clientId, name, type: "image", sizeBytes: 10, mimeType: "image/png" })
    .returning();
  return row!;
}
/** Média envoyé dans le Xibo simulé par le vrai worker. */
async function uploaded(): Promise<Media> {
  const { media } = await importMedia(b.ctx.a, { fileName: "Promo.png", buffer: MAGIC.png() }, deps());
  await run();
  const row = await mediaRow(media.id);
  expect(row!.xiboMediaId).not.toBeNull();
  return row!;
}

type Status = "pending" | "active" | "ended" | "cancelled" | "failed";
async function express(mediaId: string, startsAt: string, status: Status, { removed = true, screenId = b.ids.screen1 } = {}) {
  const start = new Date(startsAt);
  const [row] = await b.handle.db
    .insert(expressBroadcasts)
    .values({
      clientId: b.ids.A,
      mediaId,
      startsAt: start,
      endsAt: new Date(start.getTime() + HOUR),
      status,
      xiboEventId: removed ? null : eventId++,
    })
    .returning();
  await b.handle.db.insert(expressBroadcastScreens).values({ broadcastId: row!.id, screenId });
  return row!;
}
let jobClock = Date.parse("2026-11-01T00:00:00Z");
async function expressJob(broadcastId: string, status: "pending" | "running" | "failed" | "succeeded", payload: Record<string, unknown> = {}) {
  jobClock += 60_000;
  await b.handle.db.insert(jobs).values({
    type: "sync_express",
    clientId: b.ids.A,
    status,
    createdByRole: "system",
    createdAt: new Date(jobClock),
    payload: { broadcastId, syncRequests: 0, ...payload },
    ...(status === "failed" ? { error: "Xibo ne répond pas.", finishedAt: new Date(jobClock) } : {}),
  });
}

/** `data.media.delete` refuse avec « encore utilisé » ; le média et le lien de la diffusion restent. */
async function rawDeleteRefused(ctx: AccessContext, mediaId: string, broadcastId: string) {
  const error = await data.media.delete(ctx, mediaId).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(ValidationError);
  expect((error as ValidationError).messageRef?.key).toBe("mediaError.stillUsed");
  expect(await mediaRow(mediaId)).toBeDefined();
  expect((await broadcastRow(broadcastId))!.mediaId).toBe(mediaId);
}

describe("T112 QA tour 2 — data.media.delete (suppression brute) sous la nouvelle clé SET NULL", () => {
  it("refuse pour une diffusion future (en attente)", async () => {
    const m = await localMedia();
    const bc = await express(m.id, "2036-06-01T10:00:00Z", "pending");
    await rawDeleteRefused(b.ctx.a, m.id, bc.id);
  });

  it("refuse pour une diffusion « en cours », même vue par l'admin dans l'espace du client", async () => {
    const m = await localMedia();
    const bc = await express(m.id, "2026-12-25T09:00:00Z", "active", { removed: false });
    await rawDeleteRefused(b.ctx.a, m.id, bc.id);
    await rawDeleteRefused({ ...b.ctx.admin, actingAsClientId: b.ids.A }, m.id, bc.id);
    await rawDeleteRefused(b.ctx.admin, m.id, bc.id);
  });

  it("refuse pour une diffusion « en cours » dont l'heure de fin est passée (pas encore traitée par le worker)", async () => {
    const m = await localMedia();
    const bc = await express(m.id, "2026-03-29T00:30:00Z", "active");
    await rawDeleteRefused(b.ctx.a, m.id, bc.id);
  });

  it("refuse pour une diffusion terminée dont l'événement est encore enregistré", async () => {
    const m = await localMedia();
    const bc = await express(m.id, "2026-10-25T00:30:00Z", "ended", { removed: false });
    await rawDeleteRefused(b.ctx.a, m.id, bc.id);
  });

  it("refuse pour une diffusion terminée dont la dernière tâche de retrait a échoué (même après une réussite plus ancienne)", async () => {
    const m = await localMedia();
    const bc = await express(m.id, "2026-11-20T10:00:00Z", "ended");
    await expressJob(bc.id, "succeeded");
    await expressJob(bc.id, "failed");
    await rawDeleteRefused(b.ctx.a, m.id, bc.id);
  });

  it("refuse pour une diffusion annulée dont le retrait est en attente", async () => {
    const m = await localMedia();
    const bc = await express(m.id, "2026-11-20T10:00:00Z", "cancelled");
    await expressJob(bc.id, "pending");
    await rawDeleteRefused(b.ctx.a, m.id, bc.id);
  });

  it("refuse pour une diffusion au lancement échoué dont le retrait est en cours", async () => {
    const m = await localMedia();
    const bc = await express(m.id, "2026-11-20T10:00:00Z", "failed");
    await expressJob(bc.id, "failed");
    await expressJob(bc.id, "running", { afterFailure: true });
    await rawDeleteRefused(b.ctx.a, m.id, bc.id);
  });

  it("refuse pour un gérant quand la diffusion vivante est sur un écran d'un autre restaurant du client", async () => {
    const [annexe] = await b.handle.db.insert(restaurants).values({ clientId: b.ids.A, name: "Annexe" }).returning();
    await b.handle.db.update(screens).set({ restaurantId: annexe!.id }).where(eq(screens.id, b.ids.screen3));
    const gerant: AccessContext = { userId: "gerant-t112", role: "client", clientId: b.ids.A, restaurantIds: [b.ids.restaurantA] };
    const m = await localMedia();
    const bc = await express(m.id, "2036-06-01T10:00:00Z", "pending", { screenId: b.ids.screen3 });
    await rawDeleteRefused(gerant, m.id, bc.id);
  });

  it("un autre client ne peut ni supprimer ni deviner le média (introuvable), la diffusion reste", async () => {
    const m = await localMedia();
    const bc = await express(m.id, "2026-11-20T10:00:00Z", "ended");
    await expressJob(bc.id, "succeeded");
    await expect(data.media.delete(b.ctx.b, m.id)).rejects.toBeInstanceOf(NotFoundError);
    expect(await mediaRow(m.id)).toBeDefined();
    expect((await broadcastRow(bc.id))!.mediaId).toBe(m.id);
  });

  it("accepte une diffusion terminée et retirée (tâche réussie après un échec) : la diffusion reste, sans média", async () => {
    const m = await localMedia();
    const bc = await express(m.id, "2026-11-20T10:00:00Z", "ended");
    await expressJob(bc.id, "failed");
    await expressJob(bc.id, "succeeded");
    const cancelled = await express(m.id, "2026-11-21T10:00:00Z", "cancelled");
    await data.media.delete(b.ctx.a, m.id);
    expect(await mediaRow(m.id)).toBeUndefined();
    expect((await broadcastRow(bc.id))!.mediaId).toBeNull();
    expect((await broadcastRow(cancelled.id))!.mediaId).toBeNull();
    expect((await broadcastRow(bc.id))!.status).toBe("ended");
  });

  it("une seule diffusion vivante parmi plusieurs finies suffit à refuser (et aucune n'est détachée)", async () => {
    const m = await localMedia();
    const done = await express(m.id, "2026-11-20T10:00:00Z", "ended");
    await expressJob(done.id, "succeeded");
    const live = await express(m.id, "2036-06-01T10:00:00Z", "pending");
    await rawDeleteRefused(b.ctx.a, m.id, live.id);
    expect((await broadcastRow(done.id))!.mediaId).toBe(m.id);
  });
});

describe("T112 QA tour 2 — tâche delete_media : diffusion devenue vivante pendant la suppression dans Xibo", () => {
  /** Pendant le premier appel de suppression à Xibo (après le premier contrôle), `meanwhile` est joué. */
  async function deleteWithRace(m: Media, ctx: AccessContext, meanwhile: () => Promise<void>) {
    const real = b.xibo.deleteMedia.bind(b.xibo);
    let done = false;
    vi.spyOn(b.xibo, "deleteMedia").mockImplementation(async (...args) => {
      if (!done) {
        done = true;
        await meanwhile();
      }
      return real(...args);
    });
    const job = await deleteMedia(ctx, m.id, deps());
    expect(job.type).toBe("delete_media");
    expect(await runNextJob(b.deps, handlers())).toBe(true);
    expect(done).toBe(true);
    return jobRow(job.id);
  }

  it("événement enregistré entre-temps : refus, le média reste en base et la diffusion garde son média", async () => {
    const m = await uploaded();
    const bc = await express(m.id, "2026-11-20T10:00:00Z", "ended");
    await expressJob(bc.id, "succeeded");
    const job = await deleteWithRace(m, b.ctx.a, async () => {
      await b.handle.db.update(expressBroadcasts).set({ xiboEventId: eventId++ }).where(eq(expressBroadcasts.id, bc.id));
    });
    expect(job.status).toBe("failed");
    expect(plain(job.error ?? "")).toMatch(/vient d'être ajouté/);
    expect(await mediaRow(m.id)).toBeDefined();
    expect((await broadcastRow(bc.id))!.mediaId).toBe(m.id);
  });

  it("retrait relancé et en échec entre-temps : refus, la diffusion garde son média", async () => {
    const m = await uploaded();
    const bc = await express(m.id, "2026-11-20T10:00:00Z", "cancelled");
    await expressJob(bc.id, "succeeded");
    const job = await deleteWithRace(m, b.ctx.a, () => expressJob(bc.id, "failed"));
    expect(job.status).toBe("failed");
    expect(await mediaRow(m.id)).toBeDefined();
    expect((await broadcastRow(bc.id))!.mediaId).toBe(m.id);
  });

  it("tâche demandée par un gérant : le dernier contrôle voit aussi les diffusions des autres restaurants", async () => {
    const [annexe] = await b.handle.db.insert(restaurants).values({ clientId: b.ids.A, name: "Annexe" }).returning();
    await b.handle.db.update(screens).set({ restaurantId: annexe!.id }).where(eq(screens.id, b.ids.screen3));
    const gerant: AccessContext = { userId: b.ids.userA, role: "client", clientId: b.ids.A, restaurantIds: [b.ids.restaurantA] };
    const m = await uploaded();
    const bc = await express(m.id, "2026-11-20T10:00:00Z", "ended", { screenId: b.ids.screen3 });
    await expressJob(bc.id, "succeeded");
    const job = await deleteWithRace(m, gerant, async () => {
      await b.handle.db.update(expressBroadcasts).set({ xiboEventId: eventId++ }).where(eq(expressBroadcasts.id, bc.id));
    });
    expect(job.createdByRole).toBe("client");
    expect(job.status).toBe("failed");
    expect(await mediaRow(m.id)).toBeDefined();
    expect((await broadcastRow(bc.id))!.mediaId).toBe(m.id);
  });

  it("sans rien entre-temps, une diffusion finie et retirée n'empêche pas la suppression (témoin)", async () => {
    const m = await uploaded();
    const bc = await express(m.id, "2026-11-20T10:00:00Z", "ended");
    await expressJob(bc.id, "succeeded");
    const job = await deleteWithRace(m, b.ctx.a, async () => undefined);
    expect(job.status, job.error ?? "").toBe("succeeded");
    expect(await mediaRow(m.id)).toBeUndefined();
    expect((await broadcastRow(bc.id))!.mediaId).toBeNull();
  });
});

describe("T112 QA tour 2 — suppression d'un client", () => {
  it("refusée par la base tant que le client a des médias : la diffusion vivante garde son média", async () => {
    const m = await localMedia();
    const bc = await express(m.id, "2036-06-01T10:00:00Z", "pending");
    await expect(data.clients.delete(b.ctx.admin, b.ids.A)).rejects.toThrow();
    expect(await b.handle.db.select().from(clients).where(eq(clients.id, b.ids.A))).toHaveLength(1);
    expect(await mediaRow(m.id)).toBeDefined();
    expect((await broadcastRow(bc.id))!.mediaId).toBe(m.id);
  });
});

describe("T112 QA tour 2 — libellé anglais", () => {
  it("« (finished, not yet removed from screens) », sans article ; le français est inchangé", () => {
    const startsAt = new Date("2026-11-20T17:00:00Z");
    const usage = { kind: "express" as const, id: "x", startsAt, endsAt: new Date(startsAt.getTime() + HOUR), status: "ended" as const };
    const en = plain(describeUsageIn("en", usage));
    expect(en).toMatch(/^express broadcast of .+ \(finished, not yet removed from screens\)$/);
    expect(en).not.toMatch(/from the screens/);
    expect(plain(describeUsageIn("fr", usage))).toMatch(/\(terminée, pas encore retirée des écrans\)$/);
    expect(plain(translate("en", "mediaPlace.expressEnded", { date: "D" }))).toBe(
      "express broadcast of D (finished, not yet removed from screens)",
    );
    for (const status of ["pending", "active"] as const) {
      expect(plain(describeUsageIn("en", { ...usage, status }))).not.toMatch(/finished/);
    }
  });
});
