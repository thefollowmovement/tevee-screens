// T108b : « Supprimer l'écran » pour un écran sans client. Parcours contre le
// Xibo simulé avec le vrai worker (tâche `delete_screen`) : objets Xibo dédiés
// supprimés (jamais l'appareil), objets déjà absents, Xibo en panne puis
// revenu, refus (client, liens, tâche en cours), réattribution refusée
// pendant la suppression, isolation, et retour de l'appareil à la synchro.
// Aucune date fixe : rien ici ne dépend du jour (règle T38).
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { AccessDeniedError, createDataAccess, NotFoundError, ValidationError, type DataAccess } from "@/server/auth";
import {
  auditLog,
  campaignScreens,
  campaignXiboEvents,
  campaigns,
  expressBroadcasts,
  expressBroadcastScreens,
  jobs,
  media,
  screenItems,
  screens,
} from "@/server/db/schema";
import { assignScreen, unassignScreen } from "@/server/screens/assignment";
import { JOB_HANDLERS } from "./jobs/handlers";
import { DELETE_SCREEN_LABELS } from "./jobs/delete-screen";
import { runNextJob } from "./jobs/runner";
import { syncScreens } from "./sync";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;

beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0 });
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const storage = () => ({ data, storageDir: b.deps.config.storageDir });
const row = async (id: string) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0];

async function runAll(maxRuns = 100) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
  throw new Error("trop de tâches : boucle ?");
}

/** Écran 1 préparé chez A dans le Xibo simulé, puis retiré de A (libération faite) : prêt à supprimer. */
async function releasedScreen() {
  await b.handle.db.update(screens).set({ clientId: null, restaurantId: null }).where(eq(screens.id, b.ids.screen1));
  await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", storage());
  await runAll();
  await unassignScreen(b.ctx.admin, b.ids.screen1, storage());
  await runAll();
  const r = (await row(b.ids.screen1))!;
  expect(r.clientId).toBeNull();
  expect(r.xiboDisplayGroupId).not.toBeNull();
  expect(r.xiboPlaylistId).not.toBeNull();
  expect(r.xiboLayoutId).not.toBeNull();
  return r;
}

const deletionJobs = async () =>
  (await b.handle.db.select().from(jobs).where(eq(jobs.type, "delete_screen"))).sort(
    (x, y) => x.createdAt.getTime() - y.createdAt.getTime() || x.id.localeCompare(y.id),
  );

async function refusal(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => null,
    (e: unknown) => e,
  );
}

describe("T108b : suppression d'un écran sans client, contre le Xibo simulé", () => {
  it("écran encore dans Xibo : groupe, playlist et mise en page supprimés, jamais l'appareil ; ligne, liste et audit ; la synchro le recrée non attribué", async () => {
    const r = await releasedScreen();
    const s = b.mock.state;
    expect(s.displayGroups.has(r.xiboDisplayGroupId!)).toBe(true);
    await b.handle.db.update(screens).set({ lastScreenshotPath: null }).where(eq(screens.id, r.id));

    const { job, alreadyRequested } = await data.screens.requestDeletion(b.ctx.admin, r.id);
    expect(alreadyRequested).toBe(false);
    expect(job.type).toBe("delete_screen");
    expect(job.clientId).toBeNull();
    expect((await row(r.id))!.deletingAt).not.toBeNull();
    // Double clic : la même tâche.
    const again = await data.screens.requestDeletion(b.ctx.admin, r.id);
    expect(again.alreadyRequested).toBe(true);
    expect(again.job.id).toBe(job.id);

    await runAll();
    expect(await row(r.id)).toBeUndefined();
    expect(s.displayGroups.has(r.xiboDisplayGroupId!)).toBe(false);
    expect(s.playlists.has(r.xiboPlaylistId!)).toBe(false);
    expect(s.layouts.has(r.xiboLayoutId!)).toBe(false);
    // L'appareil reste dans Xibo (avec son groupe propre).
    expect(s.displays.has(r.xiboDisplayId)).toBe(true);
    const [done] = await deletionJobs();
    expect(done!.status).toBe("succeeded");
    expect(done!.steps.map((x) => [x.key, x.status])).toEqual([
      ["layout", "succeeded"],
      ["playlist", "succeeded"],
      ["displayGroup", "succeeded"],
      ["row", "succeeded"],
    ]);
    expect(done!.steps.find((x) => x.key === "row")!.label).toBe(DELETE_SCREEN_LABELS.row);
    expect(await b.handle.db.select().from(screenItems).where(eq(screenItems.screenId, r.id))).toEqual([]);

    const audit = await b.handle.db.select().from(auditLog).where(eq(auditLog.targetId, r.id));
    const actions = audit.map((a) => a.action);
    expect(actions).toContain("screen.delete_requested");
    expect(actions).toContain("screen.delete");
    const final = audit.find((a) => a.action === "screen.delete")!;
    expect(final.actorUserId).toBe(b.ids.admin);
    expect(final.details).toMatchObject({ name: r.name, xiboDisplayId: r.xiboDisplayId });

    // Encore branché : la synchro le recrée comme nouvel écran non attribué.
    await syncScreens(b.deps);
    const [back] = await b.handle.db.select().from(screens).where(eq(screens.xiboDisplayId, r.xiboDisplayId));
    expect(back).toBeDefined();
    expect(back!.id).not.toBe(r.id);
    expect(back!.clientId).toBeNull();
    expect(back!.xiboDisplayGroupId).toBeNull();
    expect(back!.deletingAt).toBeNull();
  });

  it("écran introuvable dans Xibo et objets déjà supprimés (404) : comptés comme supprimés, ligne supprimée", async () => {
    const r = await releasedScreen();
    const s = b.mock.state;
    // Tout a déjà disparu de Xibo, l'appareil aussi.
    s.layouts.delete(r.xiboLayoutId!);
    s.playlists.delete(r.xiboPlaylistId!);
    s.displayGroups.delete(r.xiboDisplayGroupId!);
    s.displays.delete(r.xiboDisplayId);
    await b.handle.db.update(screens).set({ xiboMissingAt: new Date() }).where(eq(screens.id, r.id));

    await data.screens.requestDeletion(b.ctx.admin, r.id);
    await runAll();
    expect(await row(r.id)).toBeUndefined();
    const [done] = await deletionJobs();
    expect(done!.status).toBe("succeeded");
    // Mise en page enregistrée : supprimée (déjà absente = 404 ignoré) ; playlist et groupe introuvables : sautés.
    expect(done!.steps.map((x) => x.status)).toEqual(["succeeded", "skipped", "skipped", "succeeded"]);
  });

  it("aucun objet Xibo dédié : la ligne est supprimée par la tâche, rien n'est écrit dans Xibo", async () => {
    await b.handle.db.update(screens).set({ clientId: null, restaurantId: null }).where(eq(screens.id, b.ids.screen3));
    await data.screens.requestDeletion(b.ctx.admin, b.ids.screen3);
    await runAll();
    expect(await row(b.ids.screen3)).toBeUndefined();
    expect(b.mock.state.displays.has(3)).toBe(true);
  });

  it("Xibo en panne : la tâche réessaie, l'écran reste « suppression en cours » ; Xibo revenu : supprimé", async () => {
    const r = await releasedScreen();
    await fetch(`${b.mock.url}/__control/fault`, {
      method: "POST",
      body: JSON.stringify({ type: "http", path: "/api/playlist/*", method: "DELETE", status: 503, times: 1000 }),
    });
    await data.screens.requestDeletion(b.ctx.admin, r.id);
    await runNextJob(b.deps, JOB_HANDLERS);
    let [job] = await deletionJobs();
    expect(job!.status).toBe("pending");
    expect(job!.attempts).toBe(1);
    const during = (await row(r.id))!;
    expect(during.deletingAt).not.toBeNull();
    // Mise en page déjà supprimée et oubliée ; la playlist est encore là.
    expect(during.xiboLayoutId).toBeNull();
    expect(during.xiboPlaylistId).toBe(r.xiboPlaylistId);
    // Pas de réattribution pendant ce temps.
    const refused = await refusal(assignScreen(b.ctx.admin, r.id, b.ids.A, "Vitrine", storage()));
    expect(refused).toBeInstanceOf(ValidationError);

    await fetch(`${b.mock.url}/__control/fault`, { method: "DELETE" });
    await runAll();
    [job] = await deletionJobs();
    expect(job!.status).toBe("succeeded");
    expect(await row(r.id)).toBeUndefined();
    expect(b.mock.state.playlists.has(r.xiboPlaylistId!)).toBe(false);
  });

  it("Xibo en panne jusqu'au dernier essai : tâche en échec, écran pas supprimé ; « Relancer la suppression » crée une nouvelle tâche", async () => {
    const r = await releasedScreen();
    await fetch(`${b.mock.url}/__control/fault`, {
      method: "POST",
      body: JSON.stringify({ type: "http", path: "/api/displaygroup/*", method: "DELETE", status: 503, times: 1000 }),
    });
    await data.screens.requestDeletion(b.ctx.admin, r.id);
    await runAll();
    const [first] = await deletionJobs();
    expect(first!.status).toBe("failed");
    expect((await row(r.id))!.deletingAt).not.toBeNull();

    await fetch(`${b.mock.url}/__control/fault`, { method: "DELETE" });
    const retry = await data.screens.requestDeletion(b.ctx.admin, r.id);
    expect(retry.alreadyRequested).toBe(false);
    expect(retry.job.id).not.toBe(first!.id);
    await runAll();
    expect(await row(r.id)).toBeUndefined();
  });
});

describe("T108b : refus de la demande de suppression", () => {
  it("écran avec un client : refusé, rien n'est marqué ni créé", async () => {
    const e = await refusal(data.screens.requestDeletion(b.ctx.admin, b.ids.screen1));
    expect(e).toBeInstanceOf(ValidationError);
    expect((e as Error).message).toBe("Cet écran est attribué à un client\u00a0: retirez-le d'abord du client.");
    expect((await row(b.ids.screen1))!.deletingAt).toBeNull();
    expect(await deletionJobs()).toEqual([]);
  });

  // T150 : un lien vers une campagne (forcément d'un autre client : l'écran n'en a
  // pas) ne refuse plus que si la campagne a un passage enregistré sur le groupe
  // de l'écran ; sans passage, le lien est retiré (voir campaigns.t150.test.ts).
  it("lien restant vers une campagne (passage enregistré sur l'écran) ou une diffusion express : refusé", async () => {
    const { db } = b.handle;
    const group = (await row(b.ids.screen1))!.xiboDisplayGroupId ?? 4_242;
    await db.update(screens).set({ clientId: null, restaurantId: null, xiboDisplayGroupId: group }).where(eq(screens.id, b.ids.screen1));
    const [c] = await db
      .insert(campaigns)
      .values({ clientId: b.ids.A, name: "Promo", frequency: "daily", allDay: true, startDate: "2026-01-01", mode: "replace", status: "active" })
      .returning();
    await db.insert(campaignScreens).values({ campaignId: c!.id, screenId: b.ids.screen1 });
    await db.insert(campaignXiboEvents).values({ campaignId: c!.id, xiboEventId: 90_001, displayGroupId: group });
    let e = await refusal(data.screens.requestDeletion(b.ctx.admin, b.ids.screen1));
    expect(e).toBeInstanceOf(ValidationError);
    expect((e as ValidationError).message).toContain("campagne");
    await db.delete(campaignScreens).where(eq(campaignScreens.screenId, b.ids.screen1));

    const [m] = await db
      .insert(media)
      .values({ clientId: b.ids.A, name: "Promo", type: "image", sizeBytes: 10, mimeType: "image/png" })
      .returning();
    const [x] = await db
      .insert(expressBroadcasts)
      .values({ clientId: b.ids.A, mediaId: m!.id, startsAt: new Date(Date.now() - 7_200_000), endsAt: new Date(Date.now() - 3_600_000), status: "ended" })
      .returning();
    await db.insert(expressBroadcastScreens).values({ broadcastId: x!.id, screenId: b.ids.screen1 });
    e = await refusal(data.screens.requestDeletion(b.ctx.admin, b.ids.screen1));
    expect(e).toBeInstanceOf(ValidationError);
    expect((e as ValidationError).message).toContain("diffusion express");
    expect((await row(b.ids.screen1))!.deletingAt).toBeNull();
    expect(await deletionJobs()).toEqual([]);
  });

  it("tâche en attente ou en cours sur l'écran : refusé", async () => {
    const { db } = b.handle;
    await db.update(screens).set({ clientId: null, restaurantId: null }).where(eq(screens.id, b.ids.screen1));
    for (const status of ["pending", "running", "waiting"] as const) {
      const [j] = await db
        .insert(jobs)
        .values({ clientId: null, type: "screenshot", status, createdByRole: "admin", payload: { screenId: b.ids.screen1 } })
        .returning();
      const e = await refusal(data.screens.requestDeletion(b.ctx.admin, b.ids.screen1));
      expect(e).toBeInstanceOf(ValidationError);
      expect((e as Error).message).toContain("tâche");
      await db.update(jobs).set({ status: "succeeded" }).where(eq(jobs.id, j!.id));
    }
    expect((await row(b.ids.screen1))!.deletingAt).toBeNull();
    // Plus rien en cours : accepté.
    await data.screens.requestDeletion(b.ctx.admin, b.ids.screen1);
    expect((await row(b.ids.screen1))!.deletingAt).not.toBeNull();
  });

  it("réattribution pendant la suppression : refusée (attribution et retrait), la tâche de suppression n'est pas annulée", async () => {
    await b.handle.db.update(screens).set({ clientId: null, restaurantId: null }).where(eq(screens.id, b.ids.screen1));
    const { job } = await data.screens.requestDeletion(b.ctx.admin, b.ids.screen1);
    const e = await refusal(assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", storage()));
    expect(e).toBeInstanceOf(ValidationError);
    expect((e as Error).message).toBe("Cet écran est en cours de suppression\u00a0: il ne peut plus être attribué.");
    const [still] = await b.handle.db.select().from(jobs).where(eq(jobs.id, job.id));
    expect(still!.status).toBe("pending");
    expect((await row(b.ids.screen1))!.clientId).toBeNull();
  });

  it("deux demandes en même temps (attribution et suppression) : une seule passe", async () => {
    await b.handle.db.update(screens).set({ clientId: null, restaurantId: null }).where(eq(screens.id, b.ids.screen1));
    const results = await Promise.allSettled([
      data.screens.requestDeletion(b.ctx.admin, b.ids.screen1),
      assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", storage()),
    ]);
    const r = (await row(b.ids.screen1))!;
    const ok = results.filter((x) => x.status === "fulfilled").length;
    expect(ok).toBe(1);
    // Jamais les deux : un écran attribué n'est jamais « en cours de suppression ».
    expect(r.clientId !== null && r.deletingAt !== null).toBe(false);
  });
});

describe("T108b : isolation", () => {
  it("un utilisateur client, un compte gérant limité et un admin dans l'espace d'un client ne peuvent pas demander la suppression", async () => {
    await b.handle.db.update(screens).set({ clientId: null, restaurantId: null }).where(eq(screens.id, b.ids.screen1));
    const restricted = { ...b.ctx.a, restaurantIds: [b.ids.restaurantA] };
    const adminInSpace = { ...b.ctx.admin, actingAsClientId: b.ids.A };
    for (const ctx of [b.ctx.a, b.ctx.b, restricted, adminInSpace]) {
      const e = await refusal(data.screens.requestDeletion(ctx, b.ids.screen1));
      expect(e instanceof AccessDeniedError || e instanceof NotFoundError).toBe(true);
    }
    // Écran d'un client : un autre client ne le voit même pas.
    const e = await refusal(data.screens.requestDeletion(b.ctx.b, b.ids.screen3));
    expect(e instanceof AccessDeniedError || e instanceof NotFoundError).toBe(true);
    expect(
      await b.handle.db
        .select()
        .from(screens)
        .where(and(eq(screens.id, b.ids.screen1))),
    ).toHaveLength(1);
    expect((await row(b.ids.screen1))!.deletingAt).toBeNull();
    expect(await deletionJobs()).toEqual([]);
  });
});

// Compléments aux tests QA des garde-fous (mise en page étrangère, groupe propre à l'appareil).
type Recorded = { method: string; path: string };
const xiboDeletes = async (): Promise<Recorded[]> =>
  ((await (await fetch(`${b.mock.url}/__control/requests`)).json()) as Recorded[]).filter((q) => q.method === "DELETE");

describe("T108b : garde-fous, jamais un objet Xibo qui n'est pas celui de l'écran", () => {
  it("mise en page faite à la main sur la playlist dédiée : aucune requête de suppression envoyée à Xibo ; après son retrait, « Relancer » supprime mise en page, playlist et groupe", async () => {
    const r = await releasedScreen();
    const s = b.mock.state;
    const template = s.layouts.get(r.xiboLayoutId!)!;
    const foreign = s.nextId.layout++;
    const campaignId = s.nextId.campaign++;
    s.campaigns.set(campaignId, { campaignId, isLayoutSpecific: 1, layoutIds: [foreign] });
    s.layouts.set(foreign, { ...structuredClone(template), layoutId: foreign, campaignId, layout: "Faite à la main", sourceType: "playlist", sourceId: r.xiboPlaylistId! });
    const deletesBefore = (await xiboDeletes()).length;

    await data.screens.requestDeletion(b.ctx.admin, r.id);
    await runAll();

    const [first] = await deletionJobs();
    expect(first!.status).toBe("failed");
    expect((await xiboDeletes()).length).toBe(deletesBefore);
    const during = (await row(r.id))!;
    expect(during.deletingAt).not.toBeNull();
    expect(during.xiboPlaylistId).toBe(r.xiboPlaylistId);
    expect(during.xiboDisplayGroupId).toBe(r.xiboDisplayGroupId);

    s.layouts.delete(foreign);
    await data.screens.requestDeletion(b.ctx.admin, r.id);
    await runAll();
    const [, second] = await deletionJobs();
    expect(second!.status).toBe("succeeded");
    expect(await row(r.id)).toBeUndefined();
    expect(s.layouts.has(r.xiboLayoutId!)).toBe(false);
    expect(s.playlists.has(r.xiboPlaylistId!)).toBe(false);
    expect(s.displayGroups.has(r.xiboDisplayGroupId!)).toBe(false);
    expect(s.displays.has(r.xiboDisplayId)).toBe(true);
  });

  it("groupe dédié déjà absent et identifiant enregistré qui désigne le groupe propre à l'appareil : aucun groupe supprimé, étape sautée, appareil intact", async () => {
    const r = await releasedScreen();
    const s = b.mock.state;
    const own = s.displayGroups.get(s.displays.get(r.xiboDisplayId)!.displayGroupId);
    expect(Number(own?.isDisplaySpecific)).toBe(1);
    s.displayGroups.delete(r.xiboDisplayGroupId!);
    await b.handle.db.update(screens).set({ xiboDisplayGroupId: own!.displayGroupId }).where(eq(screens.id, r.id));

    await data.screens.requestDeletion(b.ctx.admin, r.id);
    await runAll();

    const [job] = await deletionJobs();
    expect(job!.status).toBe("succeeded");
    expect(job!.steps.find((x) => x.key === "displayGroup")!.status).toBe("skipped");
    expect(await row(r.id)).toBeUndefined();
    expect(s.displayGroups.has(own!.displayGroupId)).toBe(true);
    expect(s.displays.has(r.xiboDisplayId)).toBe(true);
    expect((await xiboDeletes()).filter((q) => q.path.startsWith("/api/displaygroup/") || q.path.startsWith("/api/display/"))).toEqual([]);
  });
});
