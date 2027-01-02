// T112 — QA tour 1 : cas limites de la suppression d'un média qui a servi en
// diffusion express (décision de Mehdi du 2026-12-25). Plusieurs diffusions du
// même média dont une seule bloque ; diffusion remplacée ; heure répétée
// d'octobre ; fin passée mais pas encore traitée par le worker ; panne du Xibo
// simulé pendant la suppression ; parcours complet avec la version longue
// (T19b1) ; lecteurs après la suppression (page express vue par l'admin,
// worker, vérification des écarts, désactivation du client, annulation) ;
// isolation entre clients. Vrai worker contre le Xibo simulé.
// Dates fixes : passées (2026) ou lointaines (2036) : le test passe aussi avec
// TEST_AVANCE_JOURS=366.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { translate } from "@/i18n";
import { createDataAccess, NotFoundError, ValidationError, type AccessContext, type DataAccess, type Media } from "@/server/auth";
import { auditLog, expressBroadcasts, expressBroadcastScreens, jobs, media as mediaTable, screens } from "@/server/db/schema";
import { cancelExpressBroadcast } from "@/server/express/service";
import { expressOverview } from "@/server/express/overview";
import { importMedia, type MediaServiceDeps } from "@/server/media";
import { deleteMedia, MediaInUseError } from "@/server/media/delete";
import { xiboLoopMediaName } from "@/server/media/paths";
import { MAGIC } from "@/server/media/test-samples";
import { NO_MEDIA_TOOLS } from "@/server/media/tools";
import { loadPlanningWeek } from "@/server/planning/load";
import { setClientActive } from "@/server/admin/management";
import { createSyncExpressHandler, scheduleExpressCleanups } from "./jobs/express";
import { createDeleteMediaHandler, createUploadMediaHandler } from "./jobs/media";
import { runNextJob } from "./jobs/runner";
import { readExpected } from "./reconcile";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const state = vi.hoisted(() => ({ handle: undefined as unknown }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

const HOUR = 3_600_000;
const plain = (s: string) => s.replace(/[\u00a0\u202f]/g, " ");
const GONE_FR = "Visuel supprimé";
const GONE_EN = "Deleted design";
const NOT_REMOVED = "(terminée, pas encore retirée des écrans)";
/** T211 : diffusion annulée qui bloque encore. */
const STOPPED_NOT_REMOVED = "(arrêtée, pas encore retirée des écrans)";

let b: Bench;
let data: DataAccess;
let eventId = 70_000;
beforeEach(async () => {
  b = await createBench();
  state.handle = b.handle;
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  b.shift(0);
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

async function uploaded(who: "a" | "b" = "a", fileName = "Promo.png"): Promise<Media> {
  const { media } = await importMedia(b.ctx[who], { fileName, buffer: MAGIC.png() }, deps());
  await run();
  const row = await mediaRow(media.id);
  expect(row!.xiboMediaId).not.toBeNull();
  return row!;
}
const mediaRow = async (id: string) => (await b.handle.db.select().from(mediaTable).where(eq(mediaTable.id, id)))[0];
const broadcastRow = async (id: string) => (await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0];
const jobRow = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const inXibo = (mediaId: string) => [...b.mock.state.media.values()].some((m) => m.name === `tevee-media-${mediaId}`);

type Status = "pending" | "active" | "ended" | "cancelled" | "failed";
async function express(
  mediaId: string,
  startsAt: string,
  status: Status,
  { removed = true, hours = 1, clientId = b.ids.A, screenId = b.ids.screen1, replaced = false } = {},
) {
  const start = new Date(startsAt);
  const [row] = await b.handle.db
    .insert(expressBroadcasts)
    .values({
      clientId,
      mediaId,
      startsAt: start,
      endsAt: new Date(start.getTime() + hours * HOUR),
      status,
      xiboEventId: removed ? null : eventId++,
      ...(replaced ? { cancelReason: "replaced" as const } : {}),
    })
    .returning();
  await b.handle.db.insert(expressBroadcastScreens).values({ broadcastId: row!.id, screenId });
  return row!;
}
/** Tâche `sync_express` de la diffusion, avec une date de création explicite (ordre sûr, PGlite date à la milliseconde). */
let jobClock = Date.parse("2026-11-01T00:00:00Z");
async function expressJob(
  broadcastId: string,
  status: "pending" | "running" | "failed" | "succeeded",
  payload: Record<string, unknown> = {},
  clientId = b.ids.A,
) {
  jobClock += 60_000;
  await b.handle.db.insert(jobs).values({
    type: "sync_express",
    clientId,
    status,
    createdByRole: "system",
    createdAt: new Date(jobClock),
    payload: { broadcastId, syncRequests: 0, ...payload },
    ...(status === "failed" ? { error: "Xibo ne répond pas.", finishedAt: new Date(jobClock) } : {}),
  });
}
async function refused(mediaId: string, who: "a" | "b" = "a"): Promise<MediaInUseError> {
  const error = await deleteMedia(b.ctx[who], mediaId, deps()).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(MediaInUseError);
  expect((await mediaRow(mediaId))!.deletingAt).toBeNull();
  return error as MediaInUseError;
}
async function deletedForGood(media: Media, who: "a" | "b" = "a") {
  const job = await deleteMedia(b.ctx[who], media.id, deps());
  expect(job.type).toBe("delete_media");
  await run();
  const row = await jobRow(job.id);
  expect(row.status, row.error ?? "").toBe("succeeded");
  expect(await mediaRow(media.id)).toBeUndefined();
  expect(inXibo(media.id)).toBe(false);
  return job;
}

describe("T112 QA — plusieurs diffusions, une seule bloque", () => {
  it("cinq diffusions finies et retirées + une annulée au retrait en échec : refus qui ne nomme QUE celle-là ; une fois retirée, suppression, les six lignes restent", async () => {
    const media = await uploaded();
    const finished = [
      await express(media.id, "2026-11-02T09:00:00Z", "ended"),
      await express(media.id, "2026-11-03T09:00:00Z", "cancelled"),
      await express(media.id, "2026-11-04T09:00:00Z", "cancelled", { replaced: true }),
      await express(media.id, "2026-11-05T09:00:00Z", "failed"),
      await express(media.id, "2026-11-06T09:00:00Z", "ended"),
    ];
    // Ancienne tâche en échec puis réussite : ne bloque plus.
    await expressJob(finished[4]!.id, "failed");
    await expressJob(finished[4]!.id, "succeeded", { afterFailure: true });
    const blocking = await express(media.id, "2026-11-07T09:00:00Z", "cancelled");
    await expressJob(blocking.id, "failed");

    const error = await refused(media.id);
    expect(error.places.map(plain)).toEqual([`la diffusion express du 7 novembre 2026 à 10:00 ${STOPPED_NOT_REMOVED}`]);
    expect(error.placesIn("en").map(plain)).toEqual([
      "express broadcast of Nov 7, 2026, 10:00 AM (stopped, not yet removed from screens)",
    ]);

    // Le retrait finit par réussir (relance) : plus rien ne bloque.
    await expressJob(blocking.id, "succeeded", { afterFailure: true });
    await deletedForGood(media);
    for (const row of [...finished, blocking]) {
      const kept = await broadcastRow(row.id);
      expect(kept, "la diffusion reste dans l'historique").toBeDefined();
      expect(kept!.mediaId).toBeNull();
      expect(kept!.status).toBe(row.status);
    }
    expect((await broadcastRow(finished[2]!.id))!.cancelReason).toBe("replaced");
  });

  it("diffusion remplacée (`cancelReason = replaced`) dont le passage est encore enregistré : bloque ; retirée : ne bloque plus", async () => {
    const media = await uploaded();
    const replaced = await express(media.id, "2026-11-10T09:00:00Z", "cancelled", { replaced: true, removed: false });
    expect((await refused(media.id)).places.map(plain)).toEqual([`la diffusion express du 10 novembre 2026 à 10:00 ${STOPPED_NOT_REMOVED}`]);
    await b.handle.db.update(expressBroadcasts).set({ xiboEventId: null }).where(eq(expressBroadcasts.id, replaced.id));
    await deletedForGood(media);
    expect((await broadcastRow(replaced.id))!.mediaId).toBeNull();
  });

  it("fin passée mais le worker n'est pas encore passé (encore « en cours » ou « en attente » en base, sans passage) : bloque, sans dire « terminée »", async () => {
    const media = await uploaded();
    await express(media.id, "2026-11-12T09:00:00Z", "active");
    await express(media.id, "2026-11-13T09:00:00Z", "pending");
    expect((await refused(media.id)).places.map(plain)).toEqual([
      "la diffusion express du 12 novembre 2026 à 10:00",
      "la diffusion express du 13 novembre 2026 à 10:00",
    ]);
  });

  it("« peut-être en cours » suivi d'une nouvelle tâche en échec sans marque : bloque toujours ; une réussite ensuite : débloque", async () => {
    const media = await uploaded();
    const maybe = await express(media.id, "2026-11-14T09:00:00Z", "failed");
    await expressJob(maybe.id, "failed", { eventMaybe: true });
    await expressJob(maybe.id, "failed");
    await refused(media.id);
    await expressJob(maybe.id, "succeeded", { afterFailure: true });
    await deletedForGood(media);
  });

  it("« peut-être en cours » dont la dernière tâche (sans marque) a réussi AVANT la tâche marquée : bloque (seule une réussite postérieure compte)", async () => {
    const media = await uploaded();
    const maybe = await express(media.id, "2026-11-15T09:00:00Z", "failed");
    await expressJob(maybe.id, "succeeded");
    await expressJob(maybe.id, "failed", { eventMaybe: true });
    await refused(media.id);
  });
});

describe("T112 QA — heure répétée d'octobre", () => {
  it("diffusion commencée à 02:15 heure d'hiver le 25 octobre 2026, terminée mais pas retirée : nommée « (heure d'hiver) » dans les deux langues ; retirée : supprimable", async () => {
    const media = await uploaded();
    // 01:15 UTC = 02:15 à Paris, heure d'hiver (la seconde fois) ; fin 02:45 heure d'hiver.
    const row = await express(media.id, "2026-10-25T01:15:00Z", "ended", { removed: false, hours: 0.5 });
    // Et une autre dans la première 02:xx (heure d'été), finie et retirée : ne bloque pas.
    await express(media.id, "2026-10-25T00:15:00Z", "ended", { hours: 0.5 });
    const error = await refused(media.id);
    expect(error.places.map(plain)).toEqual([`la diffusion express du 25 octobre 2026 à 02:15 (heure d'hiver) ${NOT_REMOVED}`]);
    expect(error.placesIn("en").map(plain)).toEqual([
      "express broadcast of Oct 25, 2026, 2:15 AM (winter time) (finished, not yet removed from screens)",
    ]);
    await b.handle.db.update(expressBroadcasts).set({ xiboEventId: null }).where(eq(expressBroadcasts.id, row.id));
    await deletedForGood(media);
  });
});

describe("T112 QA — panne du Xibo simulé pendant la suppression", () => {
  it("500 sur la suppression dans Xibo : le média reste, la diffusion GARDE son média ; après la panne, la relance supprime et vide le lien", async () => {
    const media = await uploaded();
    const ended = await express(media.id, "2026-11-20T09:00:00Z", "ended");
    b.mock.control({ type: "http", path: "/api/library/*", method: "DELETE", status: 500, times: 50 });
    const job = await deleteMedia(b.ctx.a, media.id, deps());
    await run(3);
    expect(await mediaRow(media.id)).toBeDefined();
    expect((await broadcastRow(ended.id))!.mediaId).toBe(media.id);
    expect((await jobRow(job.id)).status).not.toBe("succeeded");

    b.mock.clearFaults();
    // Relance (ou nouvelle demande) une fois Xibo revenu.
    for (let i = 0; i < 6 && (await mediaRow(media.id)) !== undefined; i++) {
      const current = await jobRow(job.id);
      if (current.status === "failed") {
        const again = await deleteMedia(b.ctx.a, media.id, deps()).catch((e: unknown) => e);
        if (again instanceof Error) throw again;
      }
      b.shift((i + 1) * 10 * 60_000);
      await run();
    }
    expect(await mediaRow(media.id)).toBeUndefined();
    expect(inXibo(media.id)).toBe(false);
    const kept = await broadcastRow(ended.id);
    expect(kept).toBeDefined();
    expect(kept!.mediaId).toBeNull();
  });
});

describe("T112 QA — parcours complet avec la version longue", () => {
  it("demande → worker → média ET version longue absents du Xibo simulé → diffusion gardée avec « Visuel supprimé »", async () => {
    const media = await uploaded("a", "Brunch.png");
    // Version longue (T19b1) déjà fabriquée pour ce média (copie du média dans le Xibo simulé).
    const original = [...b.mock.state.media.values()].find((m) => m.mediaId === media.xiboMediaId)!;
    const loopId = nextId(b.mock.state, "media");
    b.mock.state.media.set(loopId, { ...original, mediaId: loopId, name: xiboLoopMediaName(media.id) });
    await b.handle.db.update(mediaTable).set({ loopXiboMediaId: loopId }).where(eq(mediaTable.id, media.id));
    const ended = await express(media.id, "2026-11-26T09:00:00Z", "ended");
    await expressJob(ended.id, "succeeded");

    await deletedForGood(media);
    expect(b.mock.state.media.has(loopId), "version longue retirée").toBe(false);
    expect(b.mock.state.media.has(media.xiboMediaId!)).toBe(false);
    expect([...b.mock.state.media.values()].some((m) => m.name === xiboLoopMediaName(media.id))).toBe(false);

    const kept = await broadcastRow(ended.id);
    expect(kept).toMatchObject({ mediaId: null, status: "ended" });
    const NOW = new Date("2026-11-26T12:00:00Z");
    const fr = await expressOverview(b.ctx.a, { data, now: NOW, locale: "fr" });
    expect(fr.recent.find((x) => x.id === ended.id)).toMatchObject({ mediaId: null, mediaName: GONE_FR });
    // Journal d'audit : la demande de suppression est tracée avec le nom.
    const audit = await b.handle.db.select().from(auditLog).where(eq(auditLog.action, "media.delete_requested"));
    expect(audit.map((r) => r.details)).toEqual([{ name: "Brunch.png" }]);
  });
});

describe("T112 QA — lecteurs après la suppression du visuel", () => {
  const NOW = new Date("2026-11-26T12:00:00Z");
  async function deletedAfterBroadcast() {
    const media = await uploaded("a", "Brunch.png");
    const broadcast = await express(media.id, "2026-11-26T09:00:00Z", "ended");
    await expressJob(broadcast.id, "succeeded");
    await deletedForGood(media);
    return broadcast;
  }

  it("admin dans l'espace du client (page express et planning) : « Visuel supprimé », en français et en anglais", async () => {
    const broadcast = await deletedAfterBroadcast();
    const acting: AccessContext = { ...b.ctx.admin, actingAsClientId: b.ids.A };
    const fr = await expressOverview(acting, { data, now: NOW, locale: "fr" });
    expect(fr.recent.find((x) => x.id === broadcast.id)?.mediaName).toBe(GONE_FR);
    const en = await expressOverview(acting, { data, now: NOW, locale: "en" });
    expect(en.recent.find((x) => x.id === broadcast.id)?.mediaName).toBe(GONE_EN);
    const week = await loadPlanningWeek(acting, {}, NOW, data, "fr");
    expect(week.days.flatMap((d) => d.blocks.map((x) => plain(x.name)))).toContain(
      plain(translate("fr", "planning.expressName", { name: GONE_FR })),
    );
    // Vue globale de l'admin (sans espace) : la diffusion reste listée.
    expect((await data.expressBroadcasts.list(b.ctx.admin)).map((x) => x.id)).toContain(broadcast.id);
  });

  it("worker : tâche de synchro sur la diffusion sans visuel, ménage des fins, sans erreur ; la diffusion ne bouge pas", async () => {
    const broadcast = await deletedAfterBroadcast();
    expect(await scheduleExpressCleanups(b.deps)).toBe(0);
    await b.handle.db.insert(jobs).values({
      type: "sync_express",
      clientId: b.ids.A,
      status: "pending",
      createdByRole: "system",
      payload: { broadcastId: broadcast.id, syncRequests: 0 },
    });
    await run();
    const syncs = await b.handle.db.select().from(jobs).where(eq(jobs.type, "sync_express"));
    const last = syncs.sort((x, y) => x.createdAt.getTime() - y.createdAt.getTime()).at(-1)!;
    expect(last.status, last.error ?? "").toBe("succeeded");
    expect(b.logs.filter((l) => l.level === "error")).toEqual([]);
    expect(await broadcastRow(broadcast.id)).toMatchObject({ mediaId: null, status: "ended", xiboEventId: null });
  });

  it.each([
    ["annulée", "cancelled", {}],
    ["en échec (retrait après échec relancé par l'équipe)", "failed", { afterFailure: true }],
  ] as const)("worker : synchro relancée sur une diffusion %s sans visuel : réussie, sans erreur technique", async (_name, status, payload) => {
    const media = await uploaded();
    const row = await express(media.id, "2026-11-26T09:00:00Z", status);
    await deletedForGood(media);
    await b.handle.db.insert(jobs).values({
      type: "sync_express",
      clientId: b.ids.A,
      status: "pending",
      createdByRole: "admin",
      payload: { broadcastId: row.id, syncRequests: 0, ...payload },
    });
    await run();
    const [last] = await b.handle.db.select().from(jobs).where(eq(jobs.type, "sync_express"));
    expect(last!.status, last!.error ?? "").toBe("succeeded");
    expect(last!.error ?? "").not.toMatch(/null|undefined|TypeError/);
    expect(await broadcastRow(row.id)).toMatchObject({ mediaId: null, status, xiboEventId: null });
  });

  /** Écran « préparé » (identifiants Xibo posés, préparation réussie) : la vérification des écarts le lit. */
  async function preparedScreen() {
    await b.handle.db
      .update(screens)
      .set({ xiboDisplayGroupId: 501, xiboPlaylistId: 502, xiboLayoutId: 503, xiboCampaignId: 504 })
      .where(eq(screens.id, b.ids.screen1));
    await b.handle.db.insert(jobs).values({
      type: "prepare_screen",
      clientId: b.ids.A,
      status: "succeeded",
      createdByRole: "system",
      payload: { screenId: b.ids.screen1 },
    });
  }

  it("vérification des écarts (lecture attendue de l'écran) : sans erreur après la suppression", async () => {
    await deletedAfterBroadcast();
    await preparedScreen();
    const expected = await readExpected(b.handle.db, b.ids.screen1, NOW);
    expect(expected).not.toBeNull();
    expect(expected!.express).toEqual([]);
  });

  it("vérification des écarts, cas défensif : diffusion encore enregistrée dont le média a disparu de la base → toujours vérifiée, nommée « Visuel supprimé »", async () => {
    const media = await uploaded();
    await preparedScreen();
    const live = await express(media.id, "2036-01-10T17:00:00Z", "pending", { removed: false });
    // Anomalie simulée (ne devrait pas arriver par l'application) : lien vidé en base.
    await b.handle.db.update(expressBroadcasts).set({ mediaId: null }).where(eq(expressBroadcasts.id, live.id));
    const expected = await readExpected(b.handle.db, b.ids.screen1, new Date("2026-11-26T12:00:00Z"));
    expect(expected!.express.map((x) => [x.broadcastId, x.mediaName])).toEqual([[live.id, GONE_FR]]);
  });

  it("désactivation puis réactivation du client, annulation et suppression de la ligne : messages propres, jamais d'erreur technique", async () => {
    const broadcast = await deletedAfterBroadcast();
    await setClientActive(b.ctx.admin, b.ids.A, false, { data });
    await setClientActive(b.ctx.admin, b.ids.A, true, { data });
    expect(await broadcastRow(broadcast.id)).toMatchObject({ mediaId: null, status: "ended" });

    const cancel = await cancelExpressBroadcast(b.ctx.a, broadcast.id, { data, now: NOW }).catch((e: unknown) => e);
    expect(cancel).toBeInstanceOf(ValidationError);
    expect(cancel).not.toBeInstanceOf(TypeError);

    // Effacement de la ligne (réservé à l'équipe Tevee) : possible sans visuel.
    await data.expressBroadcasts.delete(b.ctx.admin, broadcast.id);
    expect(await broadcastRow(broadcast.id)).toBeUndefined();
  });
});

describe("T112 QA — isolation entre clients", () => {
  it("B ne peut ni supprimer le média de A (même devenu supprimable) ni lire, annuler ou effacer ses diffusions, avant comme après la suppression", async () => {
    const mediaA = await uploaded("a", "Secret de A.png");
    const ended = await express(mediaA.id, "2026-11-26T09:00:00Z", "ended");
    await expect(deleteMedia(b.ctx.b, mediaA.id, deps())).rejects.toBeInstanceOf(NotFoundError);
    expect((await mediaRow(mediaA.id))!.deletingAt).toBeNull();

    const probe = async () => {
      await expect(data.expressBroadcasts.listScreens(b.ctx.b, ended.id)).rejects.toBeInstanceOf(NotFoundError);
      await expect(cancelExpressBroadcast(b.ctx.b, ended.id, { data })).rejects.toBeInstanceOf(NotFoundError);
      await expect(data.expressBroadcasts.delete(b.ctx.b, ended.id)).rejects.toBeInstanceOf(NotFoundError);
      const other = await expressOverview(b.ctx.b, { data, now: new Date("2026-11-26T12:00:00Z") });
      expect([...other.current, ...other.upcoming, ...other.recent].map((x) => x.id)).not.toContain(ended.id);
      expect((await data.expressBroadcasts.list(b.ctx.b)).map((x) => x.id)).not.toContain(ended.id);
    };
    await probe();
    await deletedForGood(mediaA);
    await probe();
    expect(await broadcastRow(ended.id)).toMatchObject({ mediaId: null });
  });

  it("une diffusion bloquante de A n'empêche pas B de supprimer son propre média, et inversement le refus de A ne dit rien de B", async () => {
    const mediaA = await uploaded("a", "A.png");
    const mediaB = await uploaded("b", "B.png");
    await express(mediaA.id, "2036-02-10T17:00:00Z", "pending");
    await express(mediaB.id, "2026-11-26T09:00:00Z", "ended", { clientId: b.ids.B, screenId: b.ids.screen2 });
    await express(mediaB.id, "2036-03-10T17:00:00Z", "cancelled", { clientId: b.ids.B, screenId: b.ids.screen2 });
    const refusalA = await refused(mediaA.id, "a");
    expect(refusalA.places.map(plain)).toEqual(["la diffusion express du 10 février 2036 à 18:00"]);
    expect(refusalA.message).not.toMatch(/mars|26 novembre|B\.png/);
    await deletedForGood(mediaB, "b");
    expect(await mediaRow(mediaA.id)).toBeDefined();
    expect(inXibo(mediaA.id)).toBe(true);
  });

  it("tâche de retrait en échec d'un AUTRE client portant le même identifiant de diffusion : ne bloque pas le média de A", async () => {
    const mediaA = await uploaded("a", "A.png");
    const ended = await express(mediaA.id, "2026-11-26T09:00:00Z", "ended");
    // Tâche piégée chez B qui vise la diffusion de A (ne doit pas compter).
    await expressJob(ended.id, "failed", {}, b.ids.B);
    await deletedForGood(mediaA);
  });
});
