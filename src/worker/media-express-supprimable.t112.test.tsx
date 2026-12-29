// T112 (décision de Mehdi du 2026-12-25) : un média qui a servi en diffusion
// express devient supprimable dès que TOUTES ses diffusions sont terminées ou
// annulées ET retirées de Xibo. Une diffusion en cours, à venir, dont le
// retrait est à faire ou en échec, ou « peut-être en cours » bloque toujours,
// nommée dans le refus. Après la suppression, la diffusion reste dans
// l'historique (page Diffusion express, planning, accueil) avec « Visuel
// supprimé », sans erreur. Vrai worker contre le Xibo simulé.
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { translate } from "@/i18n";
import { createDataAccess, MEDIA_BEING_DELETED, NotFoundError, type DataAccess, type Media } from "@/server/auth";
import { expressBroadcasts, expressBroadcastScreens, jobs, media as mediaTable } from "@/server/db/schema";
import { createExpressBroadcast } from "@/server/express/service";
import { expressOverview } from "@/server/express/overview";
import { importMedia, type MediaServiceDeps } from "@/server/media";
import { deleteMedia, MediaInUseError } from "@/server/media/delete";
import { MAGIC } from "@/server/media/test-samples";
import { NO_MEDIA_TOOLS } from "@/server/media/tools";
import { loadPlanningWeek } from "@/server/planning/load";
import { loadToday, TodaySlots } from "@/app/(client)/ecrans/today";
import { scheduleExpressCleanups, createSyncExpressHandler } from "./jobs/express";
import { createDeleteMediaHandler, createUploadMediaHandler } from "./jobs/media";
import { runNextJob } from "./jobs/runner";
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

let b: Bench;
let data: DataAccess;
let eventId = 90_000;
beforeEach(async () => {
  b = await createBench();
  state.handle = b.handle;
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  b.shift(0);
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

type Status = "pending" | "active" | "ended" | "cancelled" | "failed";
/**
 * Diffusion écrite en base, dans l'état que lui laisse le worker. `removed` :
 * retirée de Xibo (aucun événement enregistré) ; sinon l'événement est encore là.
 */
async function express(
  mediaId: string,
  startsAt: string,
  status: Status,
  { removed = true, hours = 1, clientId = b.ids.A, screenId = b.ids.screen1 } = {},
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
    })
    .returning();
  await b.handle.db.insert(expressBroadcastScreens).values({ broadcastId: row!.id, screenId });
  return row!;
}
/** Tâche `sync_express` de la diffusion (retrait), dans l'état donné. */
async function expressJob(broadcastId: string, status: "pending" | "running" | "failed" | "succeeded", payload: Record<string, unknown> = {}) {
  await b.handle.db.insert(jobs).values({
    type: "sync_express",
    clientId: b.ids.A,
    status,
    createdByRole: "system",
    payload: { broadcastId, syncRequests: 0, ...payload },
    ...(status === "failed" ? { error: "Xibo ne répond pas.", finishedAt: new Date() } : {}),
  });
}
async function refused(mediaId: string, who: "a" | "b" = "a"): Promise<MediaInUseError> {
  const error = await deleteMedia(b.ctx[who], mediaId, deps()).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(MediaInUseError);
  expect(await b.handle.db.select().from(jobs).where(eq(jobs.type, "delete_media"))).toEqual([]);
  expect((await mediaRow(mediaId))!.deletingAt).toBeNull();
  return error as MediaInUseError;
}
const inXibo = (mediaId: string) => [...b.mock.state.media.values()].some((m) => m.name === `tevee-media-${mediaId}`);

/** Suppression demandée, acceptée, puis faite par le worker : média parti de la base et de Xibo. */
async function deletedForGood(media: Media) {
  const job = await deleteMedia(b.ctx.a, media.id, deps());
  expect(job.type).toBe("delete_media");
  await run();
  const [row] = await b.handle.db.select().from(jobs).where(eq(jobs.id, job.id));
  expect(row!.status, row!.error ?? "").toBe("succeeded");
  expect(await mediaRow(media.id)).toBeUndefined();
  expect(inXibo(media.id)).toBe(false);
}

describe("T112 — quelles diffusions bloquent la suppression", () => {
  it("terminée et annulée, retirées de Xibo : acceptée ; les diffusions restent, sans média", async () => {
    const media = await uploaded();
    const ended = await express(media.id, "2026-11-26T09:00:00Z", "ended");
    const cancelled = await express(media.id, "2026-11-26T12:00:00Z", "cancelled");
    await expressJob(ended.id, "succeeded");
    await deletedForGood(media);
    for (const id of [ended.id, cancelled.id]) {
      const row = await broadcastRow(id);
      expect(row, "la diffusion reste dans l'historique").toBeDefined();
      expect(row!.mediaId).toBeNull();
    }
    expect((await broadcastRow(ended.id))!.status).toBe("ended");
  });

  it("« en échec » (jamais lancée) dont le retrait après échec a réussi : acceptée", async () => {
    const media = await uploaded();
    const failed = await express(media.id, "2026-11-26T09:00:00Z", "failed");
    await expressJob(failed.id, "failed");
    await new Promise((resolve) => setTimeout(resolve, 5));
    await expressJob(failed.id, "succeeded", { afterFailure: true });
    await deletedForGood(media);
  });

  it("en cours, à venir : refusée, chaque diffusion nommée par sa date (heure de Paris), dans les deux langues", async () => {
    const media = await uploaded();
    await express(media.id, "2026-11-26T09:00:00Z", "ended");
    await express(media.id, "2026-11-27T17:00:00Z", "active", { removed: false });
    await express(media.id, "2036-01-10T17:00:00Z", "pending");
    const error = await refused(media.id);
    expect(error.places.map(plain)).toEqual([
      "la diffusion express du 27 novembre 2026 à 18:00",
      "la diffusion express du 10 janvier 2036 à 18:00",
    ]);
    expect(error.placesIn("en").map(plain)).toEqual([
      "express broadcast of Nov 27, 2026, 6:00 PM",
      "express broadcast of Jan 10, 2036, 6:00 PM",
    ]);
    expect(error.message).toContain("attendez qu'elle soit terminée et retirée des écrans");
    expect(error.message).not.toContain("ne peut pas être supprimé");
  });

  it("terminée mais encore enregistrée dans Xibo, ou annulée en cours d'arrêt : refusée, « pas encore retirée des écrans »", async () => {
    const media = await uploaded();
    await express(media.id, "2026-11-26T09:00:00Z", "ended", { removed: false });
    await express(media.id, "2026-11-26T12:00:00Z", "cancelled", { removed: false });
    const error = await refused(media.id);
    expect(error.places.map(plain)).toEqual([
      "la diffusion express du 26 novembre 2026 à 10:00 (terminée, pas encore retirée des écrans)",
      "la diffusion express du 26 novembre 2026 à 13:00 (terminée, pas encore retirée des écrans)",
    ]);
    expect(error.placesIn("en").map(plain)).toEqual([
      "express broadcast of Nov 26, 2026, 10:00 AM (finished, not yet removed from screens)",
      "express broadcast of Nov 26, 2026, 1:00 PM (finished, not yet removed from screens)",
    ]);
  });

  it.each([
    ["retrait en attente", "pending"],
    ["retrait en cours", "running"],
    ["retrait en échec", "failed"],
  ] as const)("%s (dernière tâche) : refusée", async (_name, jobStatus) => {
    const media = await uploaded();
    const cancelled = await express(media.id, "2026-11-26T12:00:00Z", "cancelled");
    await expressJob(cancelled.id, jobStatus);
    expect((await refused(media.id)).places.map(plain)).toEqual([
      "la diffusion express du 26 novembre 2026 à 13:00 (terminée, pas encore retirée des écrans)",
    ]);
  });

  it("une ancienne tâche en échec suivie d'un retrait réussi ne bloque plus", async () => {
    const media = await uploaded();
    const ended = await express(media.id, "2026-11-26T09:00:00Z", "ended");
    await expressJob(ended.id, "failed");
    await new Promise((resolve) => setTimeout(resolve, 5));
    await expressJob(ended.id, "succeeded", { afterFailure: true, autoRetry: true });
    await deletedForGood(media);
  });

  it("« peut-être en cours » (passage peut-être créé sans confirmation) : refusée", async () => {
    const media = await uploaded();
    const maybe = await express(media.id, "2026-11-26T09:00:00Z", "failed", { hours: 24 * 365 * 20 });
    await expressJob(maybe.id, "failed", { eventMaybe: true });
    // T161 : une diffusion « en échec » (jamais lancée) est dite « en échec », plus « terminée ».
    expect((await refused(media.id)).places.map(plain)).toEqual([
      "la diffusion express du 26 novembre 2026 à 10:00 (en échec, pas encore retirée des écrans)",
    ]);
  });

  it("écrans et campagnes : règle inchangée, même quand les diffusions sont toutes finies et retirées", async () => {
    const media = await uploaded();
    await express(media.id, "2026-11-26T09:00:00Z", "ended");
    await data.screenItems.addOnce(b.ctx.a, b.ids.screen1, media.id);
    expect((await refused(media.id)).places).toEqual(["l'écran « Vitrine »"]);
  });
});

describe("T112 — fin de diffusion aux changements d'heure (vrai worker)", () => {
  /** Diffusion à l'antenne sur le Xibo simulé (son passage n'est plus enregistré : il sera retiré à la fin). */
  async function finishesAt(endsAt: string, before: string, after: string, expectedPlace: string) {
    const media = await uploaded();
    const end = new Date(endsAt);
    const live = await express(media.id, new Date(end.getTime() - HOUR).toISOString(), "active");

    // Juste avant la fin (heure de Paris trompeuse pendant l'heure répétée) : pas encore finie.
    b.shift(new Date(before).getTime() - Date.now());
    expect(await scheduleExpressCleanups(b.deps)).toBe(0);
    expect((await refused(media.id)).places.map(plain)).toEqual([expectedPlace]);

    // Juste après : le worker retire la diffusion, qui passe « terminée » ; le média se supprime.
    b.shift(new Date(after).getTime() - Date.now());
    expect(await scheduleExpressCleanups(b.deps)).toBe(1);
    await run();
    const row = await broadcastRow(live.id);
    expect(row!.status).toBe("ended");
    expect(row!.xiboEventId).toBeNull();
    await deletedForGood(media);
    expect((await broadcastRow(live.id))!.mediaId).toBeNull();
  }

  it("fin à 02:30 heure d'hiver le dernier dimanche d'octobre : à 02:45 heure d'été elle n'est pas finie", async () => {
    await finishesAt(
      "2026-10-25T01:30:00Z", // 02:30, heure d'hiver
      "2026-10-25T00:45:00Z", // 02:45, heure d'été : avant la fin
      "2026-10-25T01:31:00Z",
      "la diffusion express du 25 octobre 2026 à 02:30 (heure d'été)",
    );
  });

  it("fin à 03:00 le dernier dimanche de mars (l'heure 02:xx n'existe pas)", async () => {
    await finishesAt(
      "2027-03-28T01:00:00Z", // 03:00, heure d'été
      "2027-03-28T00:59:00Z", // 01:59, heure d'hiver
      "2027-03-28T01:01:00Z",
      "la diffusion express du 28 mars 2027 à 01:00",
    );
  });
});

describe("T112 — course entre la suppression et une nouvelle diffusion", () => {
  it("suppression demandée d'abord : la nouvelle diffusion est refusée, le média est supprimé", async () => {
    const media = await uploaded();
    await express(media.id, "2026-11-26T09:00:00Z", "ended");
    const job = await deleteMedia(b.ctx.a, media.id, deps());
    expect(job.type).toBe("delete_media");
    await expect(
      createExpressBroadcast(b.ctx.a, { mediaId: media.id, screenIds: [b.ids.screen1], endsAt: new Date(Date.now() + HOUR) }, { data }),
    ).rejects.toThrow(MEDIA_BEING_DELETED);
    expect(await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.status, "pending"))).toEqual([]);
    await run();
    expect(await mediaRow(media.id)).toBeUndefined();
  });

  it("diffusion glissée en base après la demande (garde contournée) : le worker revérifie, refuse et garde le média", async () => {
    const media = await uploaded();
    await express(media.id, "2026-11-26T09:00:00Z", "ended");
    const job = await deleteMedia(b.ctx.a, media.id, deps());
    await express(media.id, "2036-01-10T17:00:00Z", "pending");
    await run();
    const [row] = await b.handle.db.select().from(jobs).where(eq(jobs.id, job.id));
    expect(row!.status).toBe("failed");
    expect(row!.error).toContain("la diffusion express du 10 janvier 2036 à 18:00");
    expect(row!.error).not.toContain("26 novembre");
    expect(await mediaRow(media.id)).toBeDefined();
    expect(inXibo(media.id)).toBe(true);
  });

  it("demande et nouvelle diffusion en même temps : jamais les deux", async () => {
    const media = await uploaded();
    await express(media.id, "2026-11-26T09:00:00Z", "ended");
    const [deletion, creation] = await Promise.allSettled([
      deleteMedia(b.ctx.a, media.id, deps()),
      data.expressBroadcasts.create(b.ctx.admin, {
        clientId: b.ids.A,
        mediaId: media.id,
        startsAt: new Date("2036-01-10T17:00:00Z"),
        endsAt: new Date("2036-01-10T18:00:00Z"),
        status: "pending",
        screenIds: [b.ids.screen1],
      }),
    ]);
    expect([deletion.status, creation.status].filter((s) => s === "fulfilled")).toHaveLength(1);
    await run();
    const kept = await mediaRow(media.id);
    if (creation.status === "fulfilled") expect(kept).toBeDefined();
    else expect(kept).toBeUndefined();
  });
});

describe("T112 — isolation entre clients", () => {
  it("un autre client ne peut pas supprimer le média, et son propre refus ne dit rien des diffusions de A", async () => {
    const mediaA = await uploaded("a", "Secret de A.png");
    await express(mediaA.id, "2026-11-26T09:00:00Z", "ended");
    await expect(deleteMedia(b.ctx.b, mediaA.id, deps())).rejects.toBeInstanceOf(NotFoundError);
    expect(await mediaRow(mediaA.id)).toBeDefined();
    expect(await b.handle.db.select().from(jobs).where(eq(jobs.type, "delete_media"))).toEqual([]);

    const mediaB = await uploaded("b", "Pain.png");
    await express(mediaA.id, "2036-02-10T17:00:00Z", "pending");
    await express(mediaB.id, "2036-03-10T17:00:00Z", "pending", { clientId: b.ids.B, screenId: b.ids.screen2 });
    const error = await refused(mediaB.id, "b");
    expect(error.places.map(plain)).toEqual(["la diffusion express du 10 mars 2036 à 18:00"]);
    expect(error.message).not.toMatch(/février|26 novembre|Secret de A/);
  });
});

describe("T112 — diffusion dont le visuel a été supprimé : affichage propre", () => {
  const NOW = new Date("2026-11-26T12:00:00Z"); // jeudi 26 novembre 2026, 13:00 à Paris

  async function deletedAfterBroadcast() {
    const media = await uploaded("a", "Brunch.png");
    const broadcast = await express(media.id, "2026-11-26T09:00:00Z", "ended"); // 10:00 → 11:00 à Paris
    await deletedForGood(media);
    return broadcast;
  }

  it("page Diffusion express (historique) : la diffusion reste, « Visuel supprimé », dans les deux langues", async () => {
    const broadcast = await deletedAfterBroadcast();
    const fr = await expressOverview(b.ctx.a, { data, now: NOW, locale: "fr" });
    const line = fr.recent.find((x) => x.id === broadcast.id);
    expect(line).toMatchObject({ mediaId: null, mediaName: GONE_FR, status: "ended" });
    const en = await expressOverview(b.ctx.a, { data, now: NOW, locale: "en" });
    expect(en.recent.find((x) => x.id === broadcast.id)?.mediaName).toBe(GONE_EN);
    // Un autre client ne la voit pas.
    const other = await expressOverview(b.ctx.b, { data, now: NOW });
    expect([...other.current, ...other.upcoming, ...other.recent].map((x) => x.id)).not.toContain(broadcast.id);
  });

  it("planning de la semaine : créneau « Diffusion express : Visuel supprimé »", async () => {
    await deletedAfterBroadcast();
    const week = await loadPlanningWeek(b.ctx.a, {}, NOW, data, "fr");
    const names = week.days.flatMap((d) => d.blocks.map((x) => plain(x.name)));
    expect(names).toContain(plain(translate("fr", "planning.expressName", { name: GONE_FR })));
    const en = await loadPlanningWeek(b.ctx.a, {}, NOW, data, "en");
    expect(en.days.flatMap((d) => d.blocks.map((x) => x.name))).toContain(translate("en", "planning.expressName", { name: GONE_EN }));
  });

  it("accueil « Aujourd'hui » : la ligne s'affiche avec « Visuel supprimé », sans erreur", async () => {
    await deletedAfterBroadcast();
    const errors = vi.spyOn(console, "error");
    const today = await loadToday(b.ctx.a, NOW, "fr");
    expect(today).not.toBeNull();
    const html = renderToStaticMarkup(TodaySlots({ today, locale: "fr" }) as ReactElement);
    expect(plain(html.replace(/<[^>]*>/g, " "))).toContain(GONE_FR);
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });
});
