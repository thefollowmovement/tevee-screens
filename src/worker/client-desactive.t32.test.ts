// T32 : désactiver un client coupe TOUT sur ses écrans (liste habituelle,
// campagnes, diffusion express) ; le réactiver remet sa liste et ses
// campagnes actives non terminées (pas celles en pause, pas l'express). Rien
// ne remet quoi que ce soit à l'écran pendant la désactivation : tâches déjà
// en file, reprises, migration T22, publication, réconciliation. Un autre
// client n'est jamais touché. Xibo simulé.
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import {
  AccessDeniedError,
  CLIENT_STATE_KEY,
  createDataAccess,
  type DataAccess,
} from "@/server/auth";
import { loadClientScreensState } from "@/server/admin/client-state";
import { setClientActive } from "@/server/admin/management";
import {
  createCampaign,
  pauseCampaign,
  type CampaignFormInput,
} from "@/server/campaigns/service";
import {
  alerts,
  auditLog,
  campaignXiboEvents,
  campaigns,
  clients,
  expressBroadcasts,
  jobs,
  media,
  screens,
} from "@/server/db/schema";
import { createExpressBroadcast } from "@/server/express/service";
import { addScreenItem, requestPublish } from "@/server/publish";
import { assignScreen } from "@/server/screens/assignment";
import { XIBO_EVENT_TYPE } from "@/server/xibo";
import { scheduleCampaignFormatMigrations } from "./jobs/campaign";
import { SUSPEND_NOT_CONCERNED } from "./jobs/prepare-screen";
import { JOB_HANDLERS } from "./jobs/handlers";
import { PUBLISH_CLIENT_INACTIVE } from "./jobs/publish";
import { runNextJob } from "./jobs/runner";
import { reconcileScreens } from "./reconcile";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0 });
  data = createDataAccess(b.handle.db);
  b.shift(NOW.getTime() - Date.now());
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

/** Jeudi 10 décembre 2026, 11:00 à Paris. */
const NOW = new Date("2026-12-10T10:00:00Z");
const HOUR = 3_600_000;
const opts = () => ({ data, now: NOW });

type ScreenRow = typeof screens.$inferSelect;
const job = async (id: string) =>
  (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const screenRow = async (id: string) =>
  (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;
const campaignRow = async (id: string) =>
  (await b.handle.db.select().from(campaigns).where(eq(campaigns.id, id)))[0]!;
const g = (s: ScreenRow) => s.xiboDisplayGroupId!;

async function runAll(maxRuns = 80) {
  for (let i = 0; i < maxRuns; i++)
    if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
}

/** Événements Xibo qui visent le groupe d'écrans. */
const eventsOn = (groupId: number) =>
  [...b.mock.state.events.values()].filter((e) =>
    e.displayGroupIds.includes(groupId),
  );
/** Événement « toujours » de l'écran (layout plein écran, sans priorité). */
const alwaysOf = (s: ScreenRow) =>
  eventsOn(g(s)).filter(
    (e) =>
      e.eventTypeId === XIBO_EVENT_TYPE.layout &&
      e.campaignId === s.xiboCampaignId &&
      e.isPriority === 0,
  );
const campaignEventsOn = (s: ScreenRow) =>
  eventsOn(g(s)).filter((e) => e.eventTypeId === XIBO_EVENT_TYPE.campaign);
const expressEventsOn = (s: ScreenRow) =>
  eventsOn(g(s)).filter(
    (e) => e.eventTypeId === XIBO_EVENT_TYPE.layout && e.isPriority > 0,
  );

const mark = () => b.mock.requests().length;
const collected = (from: number) =>
  b.mock
    .requests()
    .slice(from)
    .flatMap((r) => {
      const m =
        r.method === "POST"
          ? /^\/api\/displaygroup\/(\d+)\/action\/collectNow$/.exec(r.path)
          : null;
      return m ? [Number(m[1])] : [];
    });

async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db
    .update(screens)
    .set({ clientId: null })
    .where(eq(screens.id, screenId));
  const { job: j } = await assignScreen(b.ctx.admin, screenId, clientId, name, {
    data,
    storageDir: b.deps.config.storageDir,
  });
  await runAll();
  expect((await job(j.id)).status).toBe("succeeded");
  return screenRow(screenId);
}

async function makeMedia(name: string, clientId: string) {
  const s = b.mock.state;
  const xiboMediaId = nextId(s, "media");
  s.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: `tevee-media-${name}`,
    mediaType: "image",
    storedAs: `${xiboMediaId}.bin`,
    fileName: name,
    fileSize: 10,
    duration: 10,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: "image/png",
    bytes: new Uint8Array([1]),
  });
  const [m] = await b.handle.db
    .insert(media)
    .values({
      clientId,
      name,
      type: "image",
      sizeBytes: 10,
      mimeType: "image/png",
      xiboMediaId,
    })
    .returning();
  return m!;
}

const form = (
  mediaId: string,
  screenIds: string[],
  patch: Partial<CampaignFormInput> = {},
): CampaignFormInput => ({
  name: "Happy hour",
  frequency: "daily",
  allDay: false,
  startTime: "17:00",
  endTime: "19:00",
  startDate: "2026-12-01",
  endDate: "2027-01-31",
  mode: "replace",
  mediaIds: [mediaId],
  screenIds,
  ...patch,
});

interface World {
  s1: ScreenRow;
  s3: ScreenRow;
  s2: ScreenRow;
  mA: typeof media.$inferSelect;
  mB: typeof media.$inferSelect;
}
let w: World;
beforeEach(async () => {
  const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
  const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
  const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir B");
  w = {
    s1,
    s3,
    s2,
    mA: await makeMedia("Promo café", b.ids.A),
    mB: await makeMedia("Baguette", b.ids.B),
  };
});

/** Campagnes de A : en cours « tous les jours », programmée, en pause ; campagne de B ; express de A en cours. */
async function fullSetup() {
  const running = (
    await createCampaign(
      b.ctx.a,
      form(w.mA.id, [w.s1.id, w.s3.id], {
        allDay: true,
        startTime: null,
        endTime: null,
      }),
      opts(),
    )
  ).campaign;
  const scheduled = (
    await createCampaign(
      b.ctx.a,
      form(w.mA.id, [w.s1.id], { name: "Janvier", startDate: "2027-01-04" }),
      opts(),
    )
  ).campaign;
  const paused = (
    await createCampaign(
      b.ctx.a,
      form(w.mA.id, [w.s3.id], { name: "En pause" }),
      opts(),
    )
  ).campaign;
  const ofB = (
    await createCampaign(
      b.ctx.b,
      form(w.mB.id, [w.s2.id], { name: "Chez B" }),
      opts(),
    )
  ).campaign;
  await runAll();
  await pauseCampaign(b.ctx.a, paused.id, opts());
  const { broadcast } = await createExpressBroadcast(
    b.ctx.a,
    {
      mediaId: w.mA.id,
      screenIds: [w.s1.id],
      endsAt: new Date(NOW.getTime() + 2 * HOUR),
    },
    { data, now: NOW },
  );
  await runAll();
  expect(campaignEventsOn(w.s1)).toHaveLength(2);
  expect(campaignEventsOn(w.s3)).toHaveLength(1);
  expect(expressEventsOn(w.s1)).toHaveLength(1);
  return { running, scheduled, paused, ofB, broadcast };
}

const deactivate = () =>
  setClientActive(b.ctx.admin, b.ids.A, false, { data, now: NOW });
const reactivate = () =>
  setClientActive(b.ctx.admin, b.ids.A, true, { data, now: NOW });

describe("T32 — désactivation d'un client : tout s'arrête sur ses écrans", () => {
  it("liste habituelle, campagnes (en cours, programmée, « tous les jours ») et express retirées ; objets Xibo et statuts gardés ; B intact", async () => {
    const { running, scheduled, paused, ofB, broadcast } = await fullSetup();
    const bEvents = JSON.stringify(eventsOn(g(w.s2)));
    const groups = b.mock.state.displayGroups.size;
    const before = mark();

    await deactivate();
    await runAll();

    // Plus rien sur les écrans de A : ni « toujours », ni campagne, ni express.
    expect(eventsOn(g(w.s1))).toEqual([]);
    expect(eventsOn(g(w.s3))).toEqual([]);
    // B : exactement comme avant.
    expect(JSON.stringify(eventsOn(g(w.s2)))).toBe(bEvents);
    expect(alwaysOf(w.s2)).toHaveLength(1);
    // Objets gardés (groupes, playlists, layout enregistré).
    expect(b.mock.state.displayGroups.size).toBe(groups);
    expect(b.mock.state.playlists.has(w.s1.xiboPlaylistId!)).toBe(true);
    expect(b.mock.state.playlists.has(w.s3.xiboPlaylistId!)).toBe(true);
    expect(await screenRow(w.s1.id)).toMatchObject({
      xiboDisplayGroupId: w.s1.xiboDisplayGroupId,
      xiboPlaylistId: w.s1.xiboPlaylistId,
      xiboLayoutId: w.s1.xiboLayoutId,
      xiboCampaignId: w.s1.xiboCampaignId,
    });
    // Statuts choisis par le commerçant gardés ; passages oubliés en base.
    expect((await campaignRow(running.id)).status).toBe("active");
    expect((await campaignRow(scheduled.id)).status).toBe("active");
    expect((await campaignRow(paused.id)).status).toBe("paused");
    expect((await campaignRow(ofB.id)).status).toBe("active");
    for (const id of [running.id, scheduled.id, paused.id]) {
      expect(
        await b.handle.db
          .select()
          .from(campaignXiboEvents)
          .where(eq(campaignXiboEvents.campaignId, id)),
      ).toEqual([]);
    }
    expect(
      await b.handle.db
        .select()
        .from(campaignXiboEvents)
        .where(eq(campaignXiboEvents.campaignId, ofB.id)),
    ).toHaveLength(1);
    // Express : arrêtée, retirée.
    const [x] = await b.handle.db
      .select()
      .from(expressBroadcasts)
      .where(eq(expressBroadcasts.id, broadcast.id));
    expect(x).toMatchObject({ status: "cancelled", xiboEventId: null });
    // Écran en ligne prévenu ; jamais le groupe de B.
    expect(collected(before)).toContain(g(w.s1));
    expect(collected(before)).not.toContain(g(w.s2));
    // Toutes les tâches marquées ont réussi ; suivi « tout est arrêté ».
    const marked = (await b.handle.db.select().from(jobs)).filter(
      (j) => j.payload[CLIENT_STATE_KEY] === "inactive",
    );
    expect(marked.map((j) => j.clientId).every((c) => c === b.ids.A)).toBe(
      true,
    );
    expect(marked).toHaveLength(2 + 2 + 1); // 2 écrans, 2 campagnes avec passages, 1 express
    expect(marked.every((j) => j.status === "succeeded")).toBe(true);
    const state = await loadClientScreensState(
      b.ctx.admin,
      { id: b.ids.A, active: false },
      NOW,
      { data },
    );
    expect(state).toMatchObject({ kind: "stopped", active: false });
    expect(state.suspendedText).toBe(
      "2 campagnes suspendues (client désactivé)\u00a0: elles reviendront à la réactivation.",
    );
  });

  it("réactivation : liste et campagnes actives non terminées reviennent ; la pause reste en pause ; l'express ne revient pas", async () => {
    const { running, scheduled, paused, broadcast } = await fullSetup();
    await deactivate();
    await runAll();
    const before = mark();

    await reactivate();
    await runAll();

    expect(alwaysOf(w.s1)).toHaveLength(1);
    expect(alwaysOf(w.s3)).toHaveLength(1);
    const recorded = async (id: string) =>
      (
        await b.handle.db
          .select()
          .from(campaignXiboEvents)
          .where(eq(campaignXiboEvents.campaignId, id))
      ).length;
    expect(await recorded(running.id)).toBe(2);
    expect(await recorded(scheduled.id)).toBe(1);
    expect(await recorded(paused.id)).toBe(0);
    expect((await campaignRow(paused.id)).status).toBe("paused");
    expect(campaignEventsOn(w.s1)).toHaveLength(2);
    expect(campaignEventsOn(w.s3)).toHaveLength(1);
    expect(expressEventsOn(w.s1)).toEqual([]);
    const [x] = await b.handle.db
      .select()
      .from(expressBroadcasts)
      .where(eq(expressBroadcasts.id, broadcast.id));
    expect(x!.status).toBe("cancelled");
    expect(collected(before)).toContain(g(w.s1));
    const state = await loadClientScreensState(
      b.ctx.admin,
      { id: b.ids.A, active: true },
      NOW,
      { data, locale: "en" },
    );
    expect(state).toMatchObject({ kind: "resumed", suspendedText: null });
    expect(state.text).toBe(
      "Usual list and running campaigns are back on the client's screens.",
    );
  });

  it("une campagne terminée ne revient pas ; fin le jour du passage à l'heure d'hiver (25 octobre 2026), heure de Paris", async () => {
    const created = await createCampaign(
      b.ctx.a,
      form(w.mA.id, [w.s1.id], {
        startDate: "2026-10-20",
        endDate: "2026-10-25",
      }),
      { data, now: new Date("2026-10-20T08:00:00Z") },
    );
    await b.handle.db
      .update(clients)
      .set({ active: false })
      .where(eq(clients.id, b.ids.A));
    // 25/10 18:59 à Paris (UTC+1 après le changement d'heure) : dernier créneau en cours.
    const live = await data.clients.setActive(
      b.ctx.admin,
      b.ids.A,
      true,
      new Date("2026-10-25T17:59:00Z"),
    );
    expect(live.campaigns).toBe(1);
    await b.handle.db
      .update(clients)
      .set({ active: false })
      .where(eq(clients.id, b.ids.A));
    // 19:00 à Paris : terminée, pas reprogrammée.
    const over = await data.clients.setActive(
      b.ctx.admin,
      b.ids.A,
      true,
      new Date("2026-10-25T18:00:00Z"),
    );
    expect(over.campaigns).toBe(0);
    expect(created.campaign.id).toBeTruthy();
  });

  it("panne de Xibo pendant le retrait : nouvel essai, puis tout est retiré", async () => {
    await fullSetup();
    b.mock.control({
      type: "http",
      path: "/api/schedule/*",
      method: "DELETE",
      status: 503,
      times: 3,
    });
    await deactivate();
    await runAll();
    expect(eventsOn(g(w.s1))).toEqual([]);
    expect(eventsOn(g(w.s3))).toEqual([]);
    expect(alwaysOf(w.s2)).toHaveLength(1);
    const marked = (await b.handle.db.select().from(jobs)).filter(
      (j) => j.payload[CLIENT_STATE_KEY] === "inactive",
    );
    expect(marked.every((j) => j.status === "succeeded")).toBe(true);
    expect(marked.some((j) => j.attempts > 0)).toBe(true);
  });

  it("deux clients : désactiver A ne crée aucune tâche pour B ; un compte client ne peut pas désactiver", async () => {
    await fullSetup();
    await expect(
      data.clients.setActive(b.ctx.a, b.ids.B, false, NOW),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(
      data.clients.setActive(b.ctx.b, b.ids.B, false, NOW),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    const jobsBefore = (
      await b.handle.db.select().from(jobs).where(eq(jobs.clientId, b.ids.B))
    ).length;
    const change = await data.clients.setActive(
      b.ctx.admin,
      b.ids.A,
      false,
      NOW,
    );
    // Campagne en pause déjà retirée (aucun passage enregistré) : pas de tâche.
    expect(change).toMatchObject({
      changed: true,
      screens: 2,
      campaigns: 2,
      express: 1,
    });
    expect(
      (await b.handle.db.select().from(jobs).where(eq(jobs.clientId, b.ids.B)))
        .length,
    ).toBe(jobsBefore);
    expect(
      (
        await b.handle.db.select().from(clients).where(eq(clients.id, b.ids.B))
      )[0]!.active,
    ).toBe(true);
    // `active` ne passe jamais par la modification simple (sans tâches) : refusé, rien changé.
    await expect(
      data.clients.update(b.ctx.admin, b.ids.B, { active: false }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    expect(
      (
        await b.handle.db.select().from(clients).where(eq(clients.id, b.ids.B))
      )[0]!.active,
    ).toBe(true);
    // Déjà désactivé : aucune nouvelle tâche.
    expect(
      await data.clients.setActive(b.ctx.admin, b.ids.A, false, NOW),
    ).toMatchObject({ changed: false, screens: 0 });
  });
});

describe("T32 — rien ne remet le client désactivé à l'écran", () => {
  it("course : tâche de campagne déjà en file à la désactivation → elle retire au lieu de programmer", async () => {
    const { campaign, job: queued } = await createCampaign(
      b.ctx.a,
      form(w.mA.id, [w.s1.id]),
      opts(),
    );
    await deactivate();
    await runAll();
    expect(campaignEventsOn(w.s1)).toEqual([]);
    expect((await job(queued.id)).status).toBe("succeeded");
    expect((await job(queued.id)).steps.map((s) => s.label)).toEqual([
      "Passages retirés des écrans (client désactivé)",
    ]);
    expect((await campaignRow(campaign.id)).status).toBe("active");
    expect(b.logs.some((l) => l.message.includes("client désactivé"))).toBe(
      true,
    );
  });

  it("course : désactivation PENDANT le passage d'une campagne → la tâche recommence et retire", async () => {
    const { job: queued } = await createCampaign(
      b.ctx.a,
      form(w.mA.id, [w.s1.id]),
      opts(),
    );
    // La création de l'événement prend du temps : la désactivation arrive pendant le passage.
    b.mock.control({
      type: "http",
      path: "/api/schedule",
      method: "POST",
      delayMs: 400,
      times: 1,
    });
    const running = runNextJob(b.deps, JOB_HANDLERS);
    await new Promise((r) => setTimeout(r, 150));
    expect((await job(queued.id)).status).toBe("running");
    await deactivate();
    await running;
    await runAll();
    expect(campaignEventsOn(w.s1)).toEqual([]);
    expect(eventsOn(g(w.s1))).toEqual([]);
    expect((await job(queued.id)).status).toBe("succeeded");
  });

  it("course : diffusion express en file (pas encore lancée) → jamais lancée, arrêtée", async () => {
    const { broadcast } = await createExpressBroadcast(
      b.ctx.a,
      {
        mediaId: w.mA.id,
        screenIds: [w.s1.id],
        endsAt: new Date(NOW.getTime() + HOUR),
      },
      { data, now: NOW },
    );
    await deactivate();
    await runAll();
    expect(expressEventsOn(w.s1)).toEqual([]);
    const [x] = await b.handle.db
      .select()
      .from(expressBroadcasts)
      .where(eq(expressBroadcasts.id, broadcast.id));
    expect(x).toMatchObject({ status: "cancelled", xiboEventId: null });
  });

  it("express créée pendant la désactivation (course avec la transaction) : arrêtée par sa tâche, jamais lancée", async () => {
    const { broadcast, job: j } = await createExpressBroadcast(
      b.ctx.a,
      {
        mediaId: w.mA.id,
        screenIds: [w.s1.id],
        endsAt: new Date(NOW.getTime() + HOUR),
      },
      { data, now: NOW },
    );
    // Client désactivé sans passer par la garde (la transaction n'a pas vu la diffusion).
    await b.handle.db
      .update(clients)
      .set({ active: false })
      .where(eq(clients.id, b.ids.A));
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect(expressEventsOn(w.s1)).toEqual([]);
    const [x] = await b.handle.db
      .select()
      .from(expressBroadcasts)
      .where(eq(expressBroadcasts.id, broadcast.id));
    expect(x!.status).toBe("cancelled");
  });

  // T117 : la liste n'est plus envoyée dans Xibo pour un client désactivé (avant : envoyée,
  // sans être remise à l'écran) ; la publication est arrêtée, « Publier » la remet ensuite.
  it("course : publication de la liste déjà en file → rien n'est envoyé ni remis à l'écran ; « Publier » après la réactivation", async () => {
    await addScreenItem(b.ctx.a, w.s1.id, { mediaId: w.mA.id }, data);
    const { job: publish } = await requestPublish(b.ctx.a, w.s1.id, data);
    await deactivate();
    await runAll();
    expect(await job(publish.id)).toMatchObject({ status: "failed", error: PUBLISH_CLIENT_INACTIVE });
    expect(alwaysOf(w.s1)).toEqual([]);
    const widgets = [...b.mock.state.widgets.values()].filter(
      (x) => x.playlistId === w.s1.xiboPlaylistId,
    );
    expect(widgets).toHaveLength(0);
    // Réactivation, puis « Publier » : la liste revient avec son contenu.
    await reactivate();
    await runAll();
    expect(alwaysOf(w.s1)).toHaveLength(1);
    await requestPublish(b.ctx.a, w.s1.id, data);
    await runAll();
    expect(
      [...b.mock.state.widgets.values()].filter(
        (x) => x.playlistId === w.s1.xiboPlaylistId,
      ),
    ).toHaveLength(1);
  });

  it("préparation demandée pendant la désactivation (tâche en file, reprise) : ne recrée jamais la liste", async () => {
    await deactivate();
    await runAll();
    // Une préparation créée par l'équipe Tevee avant la désactivation et relancée après.
    const [again] = await b.handle.db
      .insert(jobs)
      .values({
        type: "prepare_screen",
        clientId: b.ids.A,
        createdByRole: "admin",
        payload: { screenId: w.s1.id },
      })
      .returning();
    await runAll();
    expect((await job(again!.id)).status).toBe("succeeded");
    expect(alwaysOf(w.s1)).toEqual([]);
    // L'équipe Tevee ne peut pas relancer la préparation d'un écran d'un client désactivé.
    await expect(
      assignScreen(b.ctx.admin, w.s1.id, b.ids.A, "Vitrine", { data }),
    ).rejects.toThrow();
  });

  it("migration T22 : aucune tâche pour une campagne d'un client désactivé (B, lui, migre)", async () => {
    const a = (await createCampaign(b.ctx.a, form(w.mA.id, [w.s1.id]), opts()))
      .campaign;
    const ofB = (
      await createCampaign(b.ctx.b, form(w.mB.id, [w.s2.id]), opts())
    ).campaign;
    await runAll();
    await deactivate();
    await runAll();
    await b.handle.db
      .update(campaigns)
      .set({ xiboContentKey: "1" })
      .where(eq(campaigns.id, a.id));
    await b.handle.db
      .update(campaigns)
      .set({ xiboContentKey: "2" })
      .where(eq(campaigns.id, ofB.id));
    expect(await scheduleCampaignFormatMigrations(b.deps)).toBe(1);
    const migrations = (await b.handle.db.select().from(jobs)).filter(
      (j) => j.payload.formatMigration === true,
    );
    expect(migrations.map((j) => j.clientId)).toEqual([b.ids.B]);
  });

  it("réconciliation pendant la désactivation : ni « diffusion permanente absente » ni campagne manquante pour A ; B toujours vérifié", async () => {
    await fullSetup();
    await deactivate();
    await runAll();
    const result = await reconcileScreens(b.deps);
    const ofScreen = (id: string) =>
      result.outcomes.find((o) => o.screenId === id);
    expect(ofScreen(w.s1.id)).toMatchObject({ status: "checked", drifts: 0 });
    expect(ofScreen(w.s3.id)).toMatchObject({ status: "checked", drifts: 0 });
    expect(ofScreen(w.s2.id)).toMatchObject({ status: "checked", drifts: 0 });
    // Lecture seule : rien n'a été remis.
    expect(eventsOn(g(w.s1))).toEqual([]);
    // B : un « toujours » manquant est toujours signalé.
    for (const e of alwaysOf(w.s2)) b.mock.state.events.delete(e.eventId);
    const again = await reconcileScreens(b.deps, { screenIds: [w.s2.id] });
    expect(again.outcomes[0]).toMatchObject({ status: "checked", drifts: 1 });
  });
});

describe("T32 — bascules rapides avec une diffusion express", () => {
  it("désactiver puis réactiver avant le passage du worker : liste et campagnes reviennent, l'express jamais ; suivi « remis »", async () => {
    const { running, broadcast } = await fullSetup();
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: NOW });
    await setClientActive(b.ctx.admin, b.ids.A, true, {
      data,
      now: new Date(NOW.getTime() + 1000),
    });
    await runAll();
    expect(alwaysOf(w.s1)).toHaveLength(1);
    expect(alwaysOf(w.s3)).toHaveLength(1);
    expect(
      (
        await b.handle.db
          .select()
          .from(campaignXiboEvents)
          .where(eq(campaignXiboEvents.campaignId, running.id))
      ).length,
    ).toBe(2);
    expect(expressEventsOn(w.s1)).toEqual([]);
    const [x] = await b.handle.db
      .select()
      .from(expressBroadcasts)
      .where(eq(expressBroadcasts.id, broadcast.id));
    expect(x).toMatchObject({ status: "cancelled", xiboEventId: null });
    const state = await loadClientScreensState(
      b.ctx.admin,
      { id: b.ids.A, active: true },
      NOW,
      { data },
    );
    expect(state).toMatchObject({ kind: "resumed", active: false });
  });

  it("client désactivé, réactivé puis désactivé avant le passage du worker : rien ne revient ; suivi « tout est arrêté »", async () => {
    await fullSetup();
    await deactivate();
    await runAll();
    await setClientActive(b.ctx.admin, b.ids.A, true, {
      data,
      now: new Date(NOW.getTime() + 1000),
    });
    await setClientActive(b.ctx.admin, b.ids.A, false, {
      data,
      now: new Date(NOW.getTime() + 2000),
    });
    await runAll();
    expect(eventsOn(g(w.s1))).toEqual([]);
    expect(eventsOn(g(w.s3))).toEqual([]);
    expect(alwaysOf(w.s2)).toHaveLength(1);
    const state = await loadClientScreensState(
      b.ctx.admin,
      { id: b.ids.A, active: false },
      NOW,
      { data },
    );
    expect(state).toMatchObject({ kind: "stopped", active: false });
  });

  it("express lancée après la désactivation (requête déjà partie) : arrêtée par le worker, avec sa ligne d'audit", async () => {
    await deactivate();
    await runAll();
    const { broadcast } = await createExpressBroadcast(
      b.ctx.a,
      {
        mediaId: w.mA.id,
        screenIds: [w.s1.id],
        endsAt: new Date(NOW.getTime() + HOUR),
      },
      { data, now: NOW },
    );
    await runAll();
    expect(expressEventsOn(w.s1)).toEqual([]);
    const cancels = (await b.handle.db.select().from(auditLog)).filter(
      (l) => l.action === "express.cancel" && l.targetId === broadcast.id,
    );
    expect(cancels).toHaveLength(1);
    expect(cancels[0]).toMatchObject({
      actorUserId: b.ids.admin,
      clientId: b.ids.A,
      details: {
        previousStatus: "pending",
        reason: "client_inactive",
        stoppedBy: "worker",
      },
    });
  });
});

describe("T32 — réconciliation : une diffusion restée chez un client désactivé est signalée", () => {
  it("« toujours » et passage de campagne remis à la main dans Xibo : écarts « client désactivé, diffusion encore présente » ; B sans écart", async () => {
    const { running } = await fullSetup();
    const always = alwaysOf(w.s1)[0]!;
    const campaignEvent = campaignEventsOn(w.s1).find(() => true)!;
    await deactivate();
    await runAll();
    // Remis à la main dans Xibo (et le passage encore enregistré chez nous).
    b.mock.state.events.set(always.eventId, always);
    b.mock.state.events.set(campaignEvent.eventId, campaignEvent);
    await b.handle.db
      .insert(campaignXiboEvents)
      .values({
        campaignId: running.id,
        xiboEventId: campaignEvent.eventId,
        displayGroupId: g(w.s1),
      });
    const result = await reconcileScreens(b.deps);
    expect(result.outcomes.find((o) => o.screenId === w.s1.id)).toMatchObject({
      status: "checked",
      drifts: 2,
    });
    expect(result.outcomes.find((o) => o.screenId === w.s2.id)).toMatchObject({
      status: "checked",
      drifts: 0,
    });
    const kinds = (await b.handle.db.select().from(alerts))
      .filter((a) => a.type === "reconcile_drift" && a.resolved === false)
      .map((a) => [a.clientId, (a.details as { kind?: string }).kind]);
    expect(kinds).toEqual([
      [b.ids.A, "inactive_client_still_showing"],
      [b.ids.A, "inactive_client_still_showing"],
    ]);
  });
});

describe("T32 — écran retiré ou réattribué pendant la désactivation : pas concerné", () => {
  it("écran attribué à un autre client avant le passage de la tâche de retrait : sa liste (de B) reste ; A réactivé ne le touche pas", async () => {
    await deactivate();
    // L'écran 3 passe à B avant que le worker ne passe (la tâche en file est annulée par l'attribution).
    const { job: toB } = await assignScreen(
      b.ctx.admin,
      w.s3.id,
      b.ids.B,
      "Caisse B",
      { data },
    );
    await runAll();
    expect((await job(toB.id)).status).toBe("succeeded");
    const s3 = await screenRow(w.s3.id);
    expect(alwaysOf(s3)).toHaveLength(1);
    expect(alwaysOf(w.s1)).toEqual([]);
    const state = await loadClientScreensState(
      b.ctx.admin,
      { id: b.ids.A, active: false },
      NOW,
      { data },
    );
    expect(state.kind).toBe("stopped");

    const change = await data.clients.setActive(
      b.ctx.admin,
      b.ids.A,
      true,
      NOW,
    );
    expect(change.screens).toBe(1);
    await runAll();
    expect(alwaysOf(s3)).toHaveLength(1);
    const prepares = (await b.handle.db.select().from(jobs)).filter(
      (j) =>
        j.type === "prepare_screen" &&
        j.payload.screenId === w.s3.id &&
        j.clientId === b.ids.A &&
        j.payload[CLIENT_STATE_KEY] === "active",
    );
    expect(prepares).toEqual([]);
  });

  it("écran changé de client entre la demande et le passage (tâche non annulée) : rien touché, tâche réussie", async () => {
    await deactivate();
    // La tâche de retrait de l'écran 1 (marquée « inactive », encore en file), pas une préparation quelconque.
    const [pending, ...others] = (
      await b.handle.db
        .select()
        .from(jobs)
        .where(
          and(
            eq(jobs.type, "prepare_screen"),
            eq(jobs.clientId, b.ids.A),
            eq(jobs.status, "pending"),
          ),
        )
    ).filter(
      (j) =>
        j.payload[CLIENT_STATE_KEY] === "inactive" &&
        j.payload.screenId === w.s1.id,
    );
    expect(pending).toBeDefined();
    expect(others).toEqual([]);
    const target = pending!.payload.screenId as string;
    const row = await screenRow(target);
    // Changement de client fait sans annuler la tâche (cas extrême) : l'écran n'est plus à A.
    await b.handle.db
      .update(screens)
      .set({ clientId: b.ids.B, restaurantId: b.ids.restaurantB })
      .where(eq(screens.id, target));
    const before = alwaysOf(row).length;
    await runAll();
    const done = await job(pending!.id);
    expect(done.status).toBe("succeeded");
    expect(done.steps).toEqual([
      { key: "unschedule", label: SUSPEND_NOT_CONCERNED, status: "skipped" },
    ]);
    expect(alwaysOf(row)).toHaveLength(before);
    expect(before).toBe(1);
  });
});
