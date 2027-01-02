// T32 — QA : cas limites de la désactivation d'un client (tout s'arrête sur ses
// écrans) et de sa réactivation. Xibo simulé, base PGlite, worker réel
// (runNextJob). Complète `client-desactive.t32.test.ts` sans le modifier.
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId, type MockEvent } from "../../mock-xibo/state";
import {
  AccessDeniedError,
  CLIENT_STATE_KEY,
  createDataAccess,
  type AccessContext,
  type DataAccess,
} from "@/server/auth";
import { loadClientScreensState } from "@/server/admin/client-state";
import { setClientActive } from "@/server/admin/management";
import {
  createCampaign,
  pauseCampaign,
  resumeCampaign,
  updateCampaign,
  type CampaignFormInput,
} from "@/server/campaigns/service";
import {
  alerts,
  campaignXiboEvents,
  campaigns,
  clients,
  expressBroadcastScreens,
  expressBroadcasts,
  jobs,
  media,
  screens,
} from "@/server/db/schema";
import { createExpressBroadcast } from "@/server/express/service";
import { addScreenItem, requestPublish } from "@/server/publish";
import { assignScreen, unassignScreen } from "@/server/screens/assignment";
import { XIBO_EVENT_TYPE } from "@/server/xibo";
import { scheduleExpressCleanups } from "./jobs/express";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { reconcileScreens } from "./reconcile";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
/** Jeudi 10 décembre 2026, 11:00 à Paris. */
const NOW = new Date("2026-12-10T10:00:00Z");
const HOUR = 3_600_000;

beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0 });
  data = createDataAccess(b.handle.db);
  at(NOW);
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

/** Horloge du worker à la date donnée. */
function at(date: Date) {
  b.shift(date.getTime() - Date.now());
}

type ScreenRow = typeof screens.$inferSelect;
const job = async (id: string) =>
  (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const screenRow = async (id: string) =>
  (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;
const campaignRow = async (id: string) =>
  (await b.handle.db.select().from(campaigns).where(eq(campaigns.id, id)))[0]!;
const broadcastRow = async (id: string) =>
  (
    await b.handle.db
      .select()
      .from(expressBroadcasts)
      .where(eq(expressBroadcasts.id, id))
  )[0]!;
const g = (s: ScreenRow) => s.xiboDisplayGroupId!;

async function runAll(maxRuns = 120) {
  for (let i = 0; i < maxRuns; i++)
    if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
  throw new Error("trop de tâches : boucle ?");
}

const eventsOn = (groupId: number) =>
  [...b.mock.state.events.values()].filter((e) =>
    e.displayGroupIds.includes(groupId),
  );
const alwaysOf = (s: ScreenRow) =>
  eventsOn(g(s)).filter(
    (e) =>
      e.eventTypeId === XIBO_EVENT_TYPE.layout &&
      Number(e.campaignId) === s.xiboCampaignId &&
      Number(e.isPriority) === 0,
  );
const campaignEventsOn = (s: ScreenRow) =>
  eventsOn(g(s)).filter((e) => e.eventTypeId === XIBO_EVENT_TYPE.campaign);
const expressEventsOn = (s: ScreenRow) =>
  eventsOn(g(s)).filter(
    (e) => e.eventTypeId === XIBO_EVENT_TYPE.layout && Number(e.isPriority) > 0,
  );
const recorded = async (campaignId: string) =>
  (
    await b.handle.db
      .select()
      .from(campaignXiboEvents)
      .where(eq(campaignXiboEvents.campaignId, campaignId))
  ).length;
const markedJobs = async (marker: "inactive" | "active") =>
  (await b.handle.db.select().from(jobs)).filter(
    (j) => j.payload[CLIENT_STATE_KEY] === marker,
  );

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
  allDay: true,
  startTime: null,
  endTime: null,
  startDate: "2026-12-01",
  endDate: "2027-01-31",
  mode: "replace",
  mediaIds: [mediaId],
  screenIds,
  ...patch,
});

let s1: ScreenRow;
let s3: ScreenRow;
let s2: ScreenRow;
let mA: typeof media.$inferSelect;
let mB: typeof media.$inferSelect;
beforeEach(async () => {
  s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
  s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
  s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir B");
  mA = await makeMedia("Promo café", b.ids.A);
  mB = await makeMedia("Baguette", b.ids.B);
});

const setA = (active: boolean, now = NOW) =>
  setClientActive(b.ctx.admin, b.ids.A, active, { data, now });
const stateOfA = async (
  active: boolean,
  now = NOW,
  locale: "fr" | "en" = "fr",
) =>
  loadClientScreensState(b.ctx.admin, { id: b.ids.A, active }, now, {
    data,
    locale,
  });

/** Campagne « tous les jours » de A sur s1+s3, campagne de B sur s2. */
async function campaignsAB() {
  const a = (
    await createCampaign(b.ctx.a, form(mA.id, [s1.id, s3.id]), {
      data,
      now: NOW,
    })
  ).campaign;
  const ofB = (
    await createCampaign(b.ctx.b, form(mB.id, [s2.id], { name: "Chez B" }), {
      data,
      now: NOW,
    })
  ).campaign;
  await runAll();
  expect(campaignEventsOn(s1)).toHaveLength(1);
  expect(campaignEventsOn(s2)).toHaveLength(1);
  return { a, ofB };
}

describe("T32 QA — désactiver / réactiver très vite, tâches encore en file", () => {
  it("désactiver → réactiver → désactiver sans que le worker passe : à la fin, rien sur les écrans de A ; B intact", async () => {
    const { a, ofB } = await campaignsAB();
    const bBefore = JSON.stringify(eventsOn(g(s2)));

    await setA(false);
    await setA(true, new Date(NOW.getTime() + 1000));
    await setA(false, new Date(NOW.getTime() + 2000));
    await runAll();

    expect(eventsOn(g(s1))).toEqual([]);
    expect(eventsOn(g(s3))).toEqual([]);
    expect(JSON.stringify(eventsOn(g(s2)))).toBe(bBefore);
    expect((await campaignRow(a.id)).status).toBe("active");
    expect(await recorded(a.id)).toBe(0);
    expect(await recorded(ofB.id)).toBe(1);
    // Aucune tâche en échec, aucune tâche pour B.
    const all = await b.handle.db.select().from(jobs);
    expect(all.filter((j) => j.status === "failed")).toEqual([]);
    expect(
      all.filter(
        (j) =>
          j.clientId === b.ids.B && j.payload[CLIENT_STATE_KEY] !== undefined,
      ),
    ).toEqual([]);
    // Suivi : le dernier changement (désactivation) est terminé.
    const st = await stateOfA(false, new Date(NOW.getTime() + 3000));
    expect(st).toMatchObject({ kind: "stopped", active: false });
  });

  it("désactiver → réactiver sans que le worker passe : liste et campagne de nouveau à l'écran", async () => {
    const { a } = await campaignsAB();
    await setA(false);
    await setA(true, new Date(NOW.getTime() + 1000));
    await runAll();
    expect(alwaysOf(s1)).toHaveLength(1);
    expect(alwaysOf(s3)).toHaveLength(1);
    expect(campaignEventsOn(s1)).toHaveLength(1);
    expect(campaignEventsOn(s3)).toHaveLength(1);
    expect(await recorded(a.id)).toBe(2);
    expect(await stateOfA(true, new Date(NOW.getTime() + 2000))).toMatchObject({
      kind: "resumed",
      active: false,
    });
  });

  it("le worker passe entre chaque bascule (désactiver, réactiver, désactiver, réactiver) : état final juste à chaque fois", async () => {
    const { a } = await campaignsAB();
    for (let i = 0; i < 4; i++) {
      const active = i % 2 === 1;
      await setA(active, new Date(NOW.getTime() + i * 1000));
      await runAll();
      expect(alwaysOf(s1)).toHaveLength(active ? 1 : 0);
      expect(campaignEventsOn(s1)).toHaveLength(active ? 1 : 0);
      expect(await recorded(a.id)).toBe(active ? 2 : 0);
    }
    // Pas de doublon d'événement « toujours » ni de campagne après plusieurs tours.
    expect(eventsOn(g(s1))).toHaveLength(2);
  });
});

describe("T32 QA — désactivation pendant une préparation d'écran en cours", () => {
  it("préparation (nouvelle attribution) en cours quand le client est désactivé : la liste ne reste pas à l'écran", async () => {
    // L'écran 3 est réattribué à A : sa préparation est en cours quand l'équipe désactive A.
    await b.handle.db
      .update(screens)
      .set({ clientId: null })
      .where(eq(screens.id, s3.id));
    for (const e of alwaysOf(s3)) b.mock.state.events.delete(e.eventId);
    const { job: prep } = await assignScreen(
      b.ctx.admin,
      s3.id,
      b.ids.A,
      "Caisse",
      { data },
    );
    b.mock.control({
      type: "http",
      path: "/api/schedule",
      method: "POST",
      delayMs: 400,
      times: 1,
    });
    const running = runNextJob(b.deps, JOB_HANDLERS);
    await new Promise((r) => setTimeout(r, 150));
    expect((await job(prep.id)).status).toBe("running");
    await setA(false);
    await running;
    await runAll();
    const row = await screenRow(s3.id);
    expect(alwaysOf(row)).toEqual([]);
    expect(alwaysOf(s1)).toEqual([]);
    expect(alwaysOf(s2)).toHaveLength(1);
  });
});

describe("T32 QA — campagnes", () => {
  it("campagne « tous les jours » sur créneau (17:00-19:00), désactivée en plein créneau : retirée ; revient à la réactivation", async () => {
    const live = new Date("2026-12-10T17:30:00Z"); // 18:30 à Paris
    at(live);
    const c = (
      await createCampaign(
        b.ctx.a,
        form(mA.id, [s1.id], {
          allDay: false,
          startTime: "17:00",
          endTime: "19:00",
        }),
        {
          data,
          now: live,
        },
      )
    ).campaign;
    await runAll();
    expect(campaignEventsOn(s1)).toHaveLength(1);
    await setA(false, live);
    await runAll();
    expect(campaignEventsOn(s1)).toEqual([]);
    await setA(true, new Date(live.getTime() + 60_000));
    await runAll();
    expect(campaignEventsOn(s1)).toHaveLength(1);
    expect(await recorded(c.id)).toBe(1);
  });

  it("campagne qui se termine PENDANT la désactivation : pas reprogrammée, pas comptée « suspendue »", async () => {
    const ending = (
      await createCampaign(
        b.ctx.a,
        form(mA.id, [s1.id], { name: "Fin le 12", endDate: "2026-12-12" }),
        { data, now: NOW },
      )
    ).campaign;
    const lasting = (
      await createCampaign(b.ctx.a, form(mA.id, [s3.id], { name: "Longue" }), {
        data,
        now: NOW,
      })
    ).campaign;
    await runAll();
    await setA(false);
    await runAll();
    expect((await stateOfA(false)).suspendedText).toBe(
      "2 campagnes suspendues (client désactivé)\u00a0: elles reviendront à la réactivation.",
    );
    // Le 13 décembre : la campagne « Fin le 12 » est terminée.
    const later = new Date("2026-12-13T09:00:00Z");
    at(later);
    expect((await stateOfA(false, later)).suspendedText).toBe(
      "1 campagne suspendue (client désactivé)\u00a0: elle reviendra à la réactivation.",
    );
    const change = await setA(true, later);
    expect(change.active).toBe(true);
    await runAll();
    expect(await recorded(ending.id)).toBe(0);
    expect(await recorded(lasting.id)).toBe(1);
    expect(campaignEventsOn(s1)).toEqual([]);
    expect(campaignEventsOn(s3)).toHaveLength(1);
    const syncsOfEnding = (await markedJobs("active")).filter(
      (j) => j.payload.campaignId === ending.id,
    );
    expect(syncsOfEnding).toEqual([]);
    // Elle garde le statut choisi par le commerçant.
    expect((await campaignRow(ending.id)).status).toBe("active");
  });

  it("changement d'heure de mars (28 mars 2027) : campagne qui finit ce jour-là, réactivation à 23:59 puis à minuit (heure de Paris)", async () => {
    await createCampaign(
      b.ctx.a,
      form(mA.id, [s1.id], { startDate: "2027-03-20", endDate: "2027-03-28" }),
      {
        data,
        now: new Date("2027-03-20T08:00:00Z"),
      },
    );
    await b.handle.db
      .update(clients)
      .set({ active: false })
      .where(eq(clients.id, b.ids.A));
    // 28/03 23:59 à Paris (UTC+2 depuis 03:00) : encore dans son dernier jour.
    const lastMinute = await data.clients.setActive(
      b.ctx.admin,
      b.ids.A,
      true,
      new Date("2027-03-28T21:59:00Z"),
    );
    expect(lastMinute.campaigns).toBe(1);
    await b.handle.db
      .update(clients)
      .set({ active: false })
      .where(eq(clients.id, b.ids.A));
    // 29/03 00:00 à Paris : terminée.
    const midnight = await data.clients.setActive(
      b.ctx.admin,
      b.ids.A,
      true,
      new Date("2027-03-28T22:00:00Z"),
    );
    expect(midnight.campaigns).toBe(0);
  });

  it("deux campagnes de A qui se chevauchent sur le même écran : les deux retirées, les deux reviennent", async () => {
    const c1 = (
      await createCampaign(b.ctx.a, form(mA.id, [s1.id], { name: "Une" }), {
        data,
        now: NOW,
      })
    ).campaign;
    const c2 = (
      await createCampaign(
        b.ctx.a,
        form(mA.id, [s1.id], {
          name: "Deux",
          mode: "rotation",
          allDay: false,
          startTime: "08:00",
          endTime: "20:00",
        }),
        { data, now: NOW },
      )
    ).campaign;
    await runAll();
    expect(campaignEventsOn(s1)).toHaveLength(2);
    await setA(false);
    await runAll();
    expect(eventsOn(g(s1))).toEqual([]);
    await setA(true);
    await runAll();
    expect(campaignEventsOn(s1)).toHaveLength(2);
    expect(await recorded(c1.id)).toBe(1);
    expect(await recorded(c2.id)).toBe(1);
  });
});

describe("T32 QA — diffusion express", () => {
  it("express qui aurait expiré pendant la désactivation : arrêtée, retirée, jamais revenue ; nettoyage de fin sans effet", async () => {
    const { broadcast } = await createExpressBroadcast(
      b.ctx.a,
      {
        mediaId: mA.id,
        screenIds: [s1.id],
        endsAt: new Date(NOW.getTime() + HOUR),
      },
      { data, now: NOW },
    );
    await runAll();
    expect(expressEventsOn(s1)).toHaveLength(1);
    await setA(false);
    await runAll();
    expect(expressEventsOn(s1)).toEqual([]);
    // Deux heures plus tard : sa fin est passée.
    const later = new Date(NOW.getTime() + 2 * HOUR);
    at(later);
    await scheduleExpressCleanups(b.deps);
    await runAll();
    await setA(true, later);
    await runAll();
    expect(expressEventsOn(s1)).toEqual([]);
    expect(alwaysOf(s1)).toHaveLength(1);
    expect((await broadcastRow(broadcast.id)).status).toBe("cancelled");
    expect(
      (await b.handle.db.select().from(jobs)).filter(
        (j) => j.status === "failed",
      ),
    ).toEqual([]);
  });

  it("express dont la fin est déjà passée au moment de la désactivation (nettoyage pas encore fait) : retirée par le nettoyage, jamais revenue", async () => {
    const { broadcast } = await createExpressBroadcast(
      b.ctx.a,
      {
        mediaId: mA.id,
        screenIds: [s1.id],
        endsAt: new Date(NOW.getTime() + HOUR),
      },
      { data, now: NOW },
    );
    await runAll();
    const later = new Date(NOW.getTime() + HOUR + 60_000);
    at(later);
    await setA(false, later);
    await scheduleExpressCleanups(b.deps);
    await runAll();
    expect(eventsOn(g(s1))).toEqual([]);
    await setA(true, new Date(later.getTime() + 60_000));
    await scheduleExpressCleanups(b.deps);
    await runAll();
    expect(expressEventsOn(s1)).toEqual([]);
    expect(alwaysOf(s1)).toHaveLength(1);
    // Sa fin était passée : elle est « terminée », pas « arrêtée » par la désactivation (décision T32).
    expect((await broadcastRow(broadcast.id)).status).toBe("ended");
  });

  it("express programmée pour plus tard (pas encore à l'antenne) : arrêtée à la désactivation, ne démarre jamais", async () => {
    // Express de B en même temps : jamais touchée.
    const { broadcast: ofB } = await createExpressBroadcast(
      b.ctx.b,
      {
        mediaId: mB.id,
        screenIds: [s2.id],
        endsAt: new Date(NOW.getTime() + 3 * HOUR),
      },
      { data, now: NOW },
    );
    const { broadcast } = await createExpressBroadcast(
      b.ctx.a,
      {
        mediaId: mA.id,
        screenIds: [s1.id, s3.id],
        endsAt: new Date(NOW.getTime() + 3 * HOUR),
      },
      { data, now: NOW },
    );
    await runAll();
    await setA(false);
    await runAll();
    await setA(true);
    await runAll();
    expect(expressEventsOn(s1)).toEqual([]);
    expect(expressEventsOn(s3)).toEqual([]);
    expect((await broadcastRow(broadcast.id)).status).toBe("cancelled");
    expect((await broadcastRow(ofB.id)).status).toBe("active");
    expect(expressEventsOn(s2)).toHaveLength(1);
  });
});

describe("T32 QA — actions faites pendant la désactivation (requête déjà partie, admin)", () => {
  it("commerçant dont la requête arrive après la désactivation : créer, reprendre, publier, express → rien ne revient à l'écran", async () => {
    const paused = (
      await createCampaign(
        b.ctx.a,
        form(mA.id, [s1.id], { name: "En pause" }),
        { data, now: NOW },
      )
    ).campaign;
    await runAll();
    await pauseCampaign(b.ctx.a, paused.id, { data, now: NOW });
    await runAll();
    await setA(false);
    await runAll();

    // Contexte construit avant la désactivation (requête déjà en route).
    await resumeCampaign(b.ctx.a, paused.id, { data, now: NOW });
    const created = (
      await createCampaign(
        b.ctx.a,
        form(mA.id, [s3.id], { name: "Nouvelle" }),
        { data, now: NOW },
      )
    ).campaign;
    await addScreenItem(b.ctx.a, s1.id, { mediaId: mA.id }, data);
    await requestPublish(b.ctx.a, s1.id, data);
    const { broadcast } = await createExpressBroadcast(
      b.ctx.a,
      {
        mediaId: mA.id,
        screenIds: [s1.id],
        endsAt: new Date(NOW.getTime() + HOUR),
      },
      { data, now: NOW },
    );
    await runAll();

    expect(eventsOn(g(s1))).toEqual([]);
    expect(eventsOn(g(s3))).toEqual([]);
    expect((await broadcastRow(broadcast.id)).status).toBe("cancelled");

    // Réactivation : la campagne reprise et la nouvelle reviennent ; pas l'express.
    await setA(true);
    await runAll();
    expect(await recorded(paused.id)).toBe(1);
    expect(await recorded(created.id)).toBe(1);
    expect(expressEventsOn(s1)).toEqual([]);
    expect(alwaysOf(s1)).toHaveLength(1);
    // T117 : la publication demandée pendant la désactivation n'a rien envoyé (avant : liste
    // envoyée dans Xibo) ; « Publier » après la réactivation met bien la liste dans la playlist.
    expect(
      [...b.mock.state.widgets.values()].filter(
        (x) => x.playlistId === s1.xiboPlaylistId,
      ),
    ).toHaveLength(0);
    await requestPublish(b.ctx.a, s1.id, data);
    await runAll();
    expect(
      [...b.mock.state.widgets.values()].filter(
        (x) => x.playlistId === s1.xiboPlaylistId,
      ),
    ).toHaveLength(1);
  });

  it("admin dans l'espace de A (contexte d'avant la désactivation) qui modifie une campagne : jamais remise à l'écran", async () => {
    const c = (
      await createCampaign(b.ctx.a, form(mA.id, [s1.id]), { data, now: NOW })
    ).campaign;
    await runAll();
    await setA(false);
    await runAll();
    const adminInA: AccessContext = {
      ...b.ctx.admin,
      actingAsClientId: b.ids.A,
    };
    await updateCampaign(
      adminInA,
      c.id,
      form(mA.id, [s1.id, s3.id], { name: "Modifiée" }),
      { data, now: NOW },
    );
    await runAll();
    expect(eventsOn(g(s1))).toEqual([]);
    expect(eventsOn(g(s3))).toEqual([]);
    await setA(true);
    await runAll();
    expect(campaignEventsOn(s1)).toHaveLength(1);
    expect(campaignEventsOn(s3)).toHaveLength(1);
  });

  it("l'équipe Tevee ne peut pas attribuer un écran à un client désactivé", async () => {
    await setA(false);
    await runAll();
    await b.handle.db
      .update(screens)
      .set({ clientId: null })
      .where(eq(screens.id, s3.id));
    await expect(
      assignScreen(b.ctx.admin, s3.id, b.ids.A, "Caisse", { data }),
    ).rejects.toThrow();
  });
});

describe("T32 QA — écran retiré du client pendant la désactivation", () => {
  it("écran libéré (plus aucun client) avant le passage du worker : libéré proprement ; A réactivé ne le reprend pas", async () => {
    // Campagne de A sur l'écran 1 seulement (un écran encore dans une campagne ne peut pas être libéré).
    await createCampaign(b.ctx.a, form(mA.id, [s1.id]), { data, now: NOW });
    await runAll();
    await setA(false);
    const { job: rel } = await unassignScreen(b.ctx.admin, s3.id, { data });
    await runAll();
    expect((await job(rel.id)).status).toBe("succeeded");
    // Libération (règle d'avant T32) : playlist vidée, rien du client A ; seule la mise en page vide de l'écran reste planifiée.
    expect(eventsOn(g(s3)).filter((e) => !alwaysOf(s3).includes(e))).toEqual(
      [],
    );
    expect(
      [...b.mock.state.widgets.values()].filter(
        (x) => x.playlistId === s3.xiboPlaylistId,
      ),
    ).toEqual([]);
    const s3Events = JSON.stringify(eventsOn(g(s3)));
    // Seule « échouée » : la tâche de retrait de l'écran 3, remplacée par la libération (comptée comme faite).
    const fails = (await b.handle.db.select().from(jobs)).filter(
      (j) => j.status === "failed",
    );
    expect(fails.map((j) => [j.type, j.payload.screenId, j.error])).toEqual([
      [
        "prepare_screen",
        s3.id,
        "Remplacée par une nouvelle attribution de l'écran.",
      ],
    ]);
    expect((await stateOfA(false)).kind).toBe("stopped");
    const change = await setA(true);
    await runAll();
    expect(change.active).toBe(true);
    expect(JSON.stringify(eventsOn(g(s3)))).toBe(s3Events);
    expect((await screenRow(s3.id)).clientId).toBeNull();
    expect(alwaysOf(s1)).toHaveLength(1);
    const prepOfS3 = (await markedJobs("active")).filter(
      (j) => j.type === "prepare_screen" && j.payload.screenId === s3.id,
    );
    expect(prepOfS3).toEqual([]);
  });
});

describe("T32 QA — écran changé de client sans annulation de la tâche de retrait", () => {
  it("la tâche de retrait de A (marquée) trouve l'écran chez B : réussie, rien touché chez B", async () => {
    await setA(false);
    const [pending] = (await markedJobs("inactive")).filter(
      (j) =>
        j.type === "prepare_screen" &&
        j.payload.screenId === s3.id &&
        j.status === "pending",
    );
    expect(pending).toBeDefined();
    await b.handle.db
      .update(screens)
      .set({ clientId: b.ids.B, restaurantId: b.ids.restaurantB })
      .where(eq(screens.id, s3.id));
    const before = JSON.stringify(eventsOn(g(s3)));
    await runAll();
    const done = await job(pending!.id);
    expect(done.status).toBe("succeeded");
    expect(done.attempts).toBe(0);
    expect(JSON.stringify(eventsOn(g(s3)))).toBe(before);
    expect(alwaysOf(s1)).toEqual([]);
  });
});

describe("T32 QA — réactivation : ce qui est (et n'est pas) demandé", () => {
  it("aucune tâche pour une campagne en pause ni pour une campagne de B", async () => {
    const { ofB } = await campaignsAB();
    const paused = (
      await createCampaign(
        b.ctx.a,
        form(mA.id, [s1.id], { name: "En pause" }),
        { data, now: NOW },
      )
    ).campaign;
    await runAll();
    await pauseCampaign(b.ctx.a, paused.id, { data, now: NOW });
    await runAll();
    await setA(false);
    await runAll();
    const change = await data.clients.setActive(
      b.ctx.admin,
      b.ids.A,
      true,
      new Date(NOW.getTime() + 1000),
    );
    expect(change).toMatchObject({
      changed: true,
      screens: 2,
      campaigns: 1,
      express: 0,
    });
    const resumed = (await markedJobs("active"))
      .map((j) => j.payload.campaignId)
      .filter(Boolean);
    expect(resumed).not.toContain(paused.id);
    expect(resumed).not.toContain(ofB.id);
  });

  it("le suivi n'affiche que le changement qui correspond à l'état actuel du client", async () => {
    await setA(false);
    await runAll();
    // État remis à « actif » sans passer par la désactivation / réactivation (aucune tâche de remise en route).
    await b.handle.db
      .update(clients)
      .set({ active: true })
      .where(eq(clients.id, b.ids.A));
    expect(await stateOfA(true)).toMatchObject({
      kind: null,
      text: null,
      active: false,
    });
  });
});

describe("T32 QA — panne de Xibo", () => {
  it("panne durable pendant le retrait : « Arrêt incomplet » + alerte ; Xibo revenu, réactiver puis désactiver retire tout", async () => {
    await campaignsAB();
    b.mock.control({
      type: "http",
      path: "/api/schedule/*",
      method: "DELETE",
      status: 500,
      times: 1000,
    });
    await setA(false);
    await runAll();
    const st = await stateOfA(false);
    expect(st.kind).toBe("stopFailed");
    expect(st.text).toMatch(/^Arrêt incomplet \(en échec\u00a0: \d+\/\d+\)\./);
    const open = await b.handle.db
      .select()
      .from(alerts)
      .where(and(eq(alerts.resolved, false), eq(alerts.type, "job_failed")));
    expect(open.length).toBeGreaterThan(0);
    expect(open.every((a) => a.clientId === b.ids.A)).toBe(true);
    // B jamais touché.
    expect(alwaysOf(s2)).toHaveLength(1);
    expect(campaignEventsOn(s2)).toHaveLength(1);

    // La panne est finie : le chemin indiqué à l'équipe Tevee fonctionne.
    b.mock.clearFaults();
    await setA(true, new Date(NOW.getTime() + 1000));
    await runAll();
    await setA(false, new Date(NOW.getTime() + 2000));
    await runAll();
    expect(eventsOn(g(s1))).toEqual([]);
    expect(eventsOn(g(s3))).toEqual([]);
    expect((await stateOfA(false, new Date(NOW.getTime() + 3000))).kind).toBe(
      "stopped",
    );
  });

  it("token Xibo expiré au moment du retrait : nouvelle demande de token, retrait fait", async () => {
    await campaignsAB();
    await setA(false);
    // Le token en cache expire entre la demande et le passage du worker.
    b.mock.control({ type: "expireTokens" });
    await runAll();
    expect(eventsOn(g(s1))).toEqual([]);
    expect(eventsOn(g(s3))).toEqual([]);
    expect((await stateOfA(false)).kind).toBe("stopped");
  });

  it("Xibo lent (délai) pendant le retrait : tâche réussie, rien de laissé", async () => {
    await campaignsAB();
    b.mock.control({
      type: "http",
      path: "/api/schedule/*",
      method: "DELETE",
      delayMs: 300,
      times: 2,
    });
    await setA(false);
    await runAll();
    expect(eventsOn(g(s1))).toEqual([]);
    expect((await stateOfA(false)).kind).toBe("stopped");
  });
});

describe("T32 QA — événement « toujours » de forme différente", () => {
  const addEvent = (
    template: MockEvent,
    patch: Partial<MockEvent> | Record<string, unknown>,
  ) => {
    const eventId = nextId(b.mock.state, "event");
    b.mock.state.events.set(eventId, {
      ...template,
      ...patch,
      eventId,
    } as MockEvent);
    return eventId;
  };

  it("deux événements « toujours » (doublon fait dans Xibo) : les deux retirés", async () => {
    const [own] = alwaysOf(s1);
    addEvent(own!, {});
    expect(alwaysOf(s1)).toHaveLength(2);
    await setA(false);
    await runAll();
    expect(alwaysOf(s1)).toEqual([]);
    expect((await stateOfA(false)).kind).toBe("stopped");
  });

  it("identifiants renvoyés en texte (« 12 », « 0 ») par Xibo : l'événement « toujours » est quand même retiré", async () => {
    const [own] = alwaysOf(s1);
    b.mock.state.events.set(own!.eventId, {
      ...own!,
      campaignId: String(own!.campaignId) as never,
      isPriority: "0" as never,
      dayPartId: String(own!.dayPartId) as never,
    });
    await setA(false);
    await runAll();
    expect(alwaysOf(s1)).toEqual([]);
  });

  it("événement « toujours » de A qui vise aussi l'écran de B : jamais supprimé (B garde son affichage)", async () => {
    const [own] = alwaysOf(s1);
    b.mock.state.events.set(own!.eventId, {
      ...own!,
      displayGroupIds: [g(s1), g(s2)],
    });
    await setA(false);
    await runAll();
    expect(b.mock.state.events.has(own!.eventId)).toBe(true);
    expect(alwaysOf(s2).length).toBeGreaterThanOrEqual(1);
  });

  // NON BLOQUANT (QA T32) : l'événement partagé est gardé (voulu), mais la tâche réussit sans alerte et la fiche
  // annonce « Tout est arrêté » alors que la liste de A est encore à l'écran de A. La préparation, elle, s'arrête
  // avec une alerte « intervention manuelle » dans le même cas. Repasser en `it` quand c'est corrigé.
  it(
    "événement « toujours » de A qui vise aussi l'écran de B : l'équipe Tevee n'est pas laissée sur « Tout est arrêté »",
    async () => {
      const [own] = alwaysOf(s1);
      b.mock.state.events.set(own!.eventId, {
        ...own!,
        displayGroupIds: [g(s1), g(s2)],
      });
      await setA(false);
      await runAll();
      // La liste de A est encore à l'écran de A : la fiche ne doit pas annoncer que tout est arrêté.
      expect(alwaysOf(s1)).toHaveLength(1);
      expect((await stateOfA(false)).kind).not.toBe("stopped");
    },
  );

  it("événement planifié à la main pour le layout de l'écran sur un créneau (pas « toujours ») : pas pris pour la liste", async () => {
    const [own] = alwaysOf(s1);
    const other = addEvent(own!, {
      dayPartId: 1,
      fromDt: "2026-12-10 12:00:00",
      toDt: "2026-12-10 14:00:00",
    });
    await setA(false);
    await runAll();
    // La diffusion permanente est retirée ; l'événement à horaires n'est pas supprimé à l'aveugle.
    expect(b.mock.state.events.has(own!.eventId)).toBe(false);
    expect(b.mock.state.events.has(other)).toBe(true);
  });
});

describe("T32 QA — réconciliation et isolation", () => {
  it("pendant la désactivation : écran de A en ligne vérifié sans écart, B continue d'être signalé (campagne de B manquante)", async () => {
    const { ofB } = await campaignsAB();
    await setA(false);
    await runAll();
    for (const e of campaignEventsOn(s2)) b.mock.state.events.delete(e.eventId);
    const result = await reconcileScreens(b.deps);
    const of = (id: string) => result.outcomes.find((o) => o.screenId === id);
    expect(of(s1.id)).toMatchObject({ status: "checked", drifts: 0 });
    expect(of(s3.id)).toMatchObject({ status: "checked", drifts: 0 });
    expect(of(s2.id)).toMatchObject({ status: "checked" });
    expect((of(s2.id) as { drifts: number }).drifts).toBeGreaterThan(0);
    const driftAlerts = await b.handle.db
      .select()
      .from(alerts)
      .where(eq(alerts.type, "reconcile_drift"));
    expect(driftAlerts.every((a) => a.clientId !== b.ids.A)).toBe(true);
    expect(ofB.id).toBeTruthy();
  });

  it("diffusion express encore « en cours » en base chez un client désactivé (tâche pas encore passée) : pas signalée manquante", async () => {
    await setA(false);
    await runAll();
    // Course : une diffusion enregistrée « en cours » après la transaction de désactivation, sans tâche.
    const [x] = await b.handle.db
      .insert(expressBroadcasts)
      .values({
        clientId: b.ids.A,
        mediaId: mA.id,
        status: "active",
        startsAt: NOW,
        endsAt: new Date(NOW.getTime() + HOUR),
        // Événement enregistré mais absent de Xibo (retiré par la désactivation).
        xiboEventId: 987_654,
      })
      .returning();
    await b.handle.db
      .insert(expressBroadcastScreens)
      .values({ broadcastId: x!.id, screenId: s1.id });
    const result = await reconcileScreens(b.deps, { screenIds: [s1.id] });
    expect(result.outcomes[0]).toMatchObject({ status: "checked", drifts: 0 });
  });

  it("après réactivation : un « toujours » de A de nouveau manquant est signalé (la règle revient)", async () => {
    await setA(false);
    await runAll();
    await setA(true);
    await runAll();
    for (const e of alwaysOf(s1)) b.mock.state.events.delete(e.eventId);
    const result = await reconcileScreens(b.deps, { screenIds: [s1.id] });
    expect(result.outcomes[0]).toMatchObject({ status: "checked", drifts: 1 });
  });

  it("le suivi et le changement d'état sont réservés à l'admin global (pas au client, pas à l'admin dans un espace)", async () => {
    const adminInA: AccessContext = {
      ...b.ctx.admin,
      actingAsClientId: b.ids.A,
    };
    await expect(
      loadClientScreensState(b.ctx.a, { id: b.ids.A, active: true }, NOW, {
        data,
      }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(
      loadClientScreensState(b.ctx.b, { id: b.ids.A, active: true }, NOW, {
        data,
      }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(
      data.clients.screensState(b.ctx.b, b.ids.A, NOW),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(
      setClientActive(adminInA, b.ids.B, false, { data, now: NOW }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    await expect(
      setClientActive(adminInA, b.ids.A, false, { data, now: NOW }),
    ).rejects.toBeInstanceOf(AccessDeniedError);
    expect(
      (
        await b.handle.db.select().from(clients).where(eq(clients.id, b.ids.B))
      )[0]!.active,
    ).toBe(true);
    expect(
      (
        await b.handle.db.select().from(clients).where(eq(clients.id, b.ids.A))
      )[0]!.active,
    ).toBe(true);
  });

  it("identifiant de client invalide ou inconnu : refus propre, rien créé", async () => {
    for (const id of [
      "",
      "x\u0000y",
      "00000000-0000-0000-0000-000000000000",
      42 as unknown as string,
    ]) {
      await expect(
        setClientActive(b.ctx.admin, id, false, { data, now: NOW }),
      ).rejects.toThrow();
    }
    expect((await markedJobs("inactive")).length).toBe(0);
  });

  it("suivi de A : ne compte jamais les tâches de B (B désactivé puis A désactivé)", async () => {
    await campaignsAB();
    await setClientActive(b.ctx.admin, b.ids.B, false, { data, now: NOW });
    await runAll();
    await setA(false, new Date(NOW.getTime() + 1000));
    const st = await stateOfA(false, new Date(NOW.getTime() + 1000));
    // A : 2 écrans + 1 campagne = 3 tâches ; B (1 écran + 1 campagne) jamais compté.
    expect(st.text).toBe("Arrêt en cours sur les écrans (avancement\u00a0: 0/3).");
    await runAll();
    expect(eventsOn(g(s2))).toEqual([]);
    expect(eventsOn(g(s1))).toEqual([]);
  });
});

describe("T32 QA — textes anglais du suivi", () => {
  it("chaque état en anglais, sans mot français, pluriels justes", async () => {
    await campaignsAB();
    await setA(false);
    const en = (active: boolean, now = NOW) => stateOfA(active, now, "en");
    const stopping = await en(false);
    expect(stopping.text).toBe("Stopping on the screens (progress: 0/3).");
    expect(stopping.suspendedText).toBe(
      "1 campaign suspended (client deactivated): it will come back when reactivated.",
    );
    await runAll();
    expect((await en(false)).text).toBe(
      "Everything is stopped on the client's screens: usual list, campaigns and express broadcast.",
    );
    await b.handle.db
      .update(jobs)
      .set({ status: "failed", error: "Xibo" })
      .where(eq(jobs.type, "prepare_screen"));
    const failed = await en(false);
    expect(failed.text).toBe(
      "Stop incomplete (failed: 2/3). An alert was opened; to try again, use “Retry the stop”.",
    );
    await setA(true, new Date(NOW.getTime() + 1000));
    const resuming = await en(true, new Date(NOW.getTime() + 1000));
    expect(resuming.text).toBe("Restarting on the screens (progress: 0/3).");
    expect(resuming.suspendedText).toBeNull();
    for (const t of [
      stopping.text,
      stopping.suspendedText,
      failed.text,
      resuming.text,
    ]) {
      expect(t).not.toMatch(
        /\b(écran|campagne|liste|arrêt|désactiv|réactiv|en cours|suspendue)/i,
      );
      expect(t).not.toMatch(/xibo/i);
    }
  });
});

describe("T33c — écran qui change de client pendant une synchro de campagne / express en attente", () => {
  const syncJobs = async () =>
    (await b.handle.db.select().from(jobs)).filter(
      (j) => j.type === "sync_campaign" || j.type === "sync_express",
    );

  it("campagne de A sur 2 écrans, synchro en attente : l'écran 3 ne peut pas passer à B, la synchro n'est pas « remplacée » et la campagne reste diffusée sur ses écrans ; B ne la reçoit jamais", async () => {
    const { a } = await campaignsAB();
    const bBefore = JSON.stringify(eventsOn(g(s2)));
    await pauseCampaign(b.ctx.a, a.id, { data, now: NOW });
    await resumeCampaign(b.ctx.a, a.id, { data, now: NOW });
    const pending = (await syncJobs()).filter((j) => j.status === "pending");
    expect(pending.map((j) => j.payload.campaignId)).toEqual([a.id]);

    await expect(
      assignScreen(b.ctx.admin, s3.id, b.ids.B, "Comptoir 2", { data }),
    ).rejects.toThrow();
    expect((await screenRow(s3.id)).clientId).toBe(b.ids.A);
    expect((await job(pending[0]!.id)).status).toBe("pending");
    expect((await job(pending[0]!.id)).error).toBeNull();

    await runAll();
    expect((await job(pending[0]!.id)).status).toBe("succeeded");
    expect(campaignEventsOn(s1)).toHaveLength(1);
    expect(campaignEventsOn(s3)).toHaveLength(1);
    expect(JSON.stringify(eventsOn(g(s2)))).toBe(bBefore);
  });

  it("express de A sur 2 écrans, synchro en attente : l'écran 3 ne peut pas passer à B, la synchro reste en attente puis diffuse sur les 2 écrans de A, rien chez B", async () => {
    const bBefore = JSON.stringify(eventsOn(g(s2)));
    const { broadcast } = await createExpressBroadcast(
      b.ctx.a,
      { mediaId: mA.id, screenIds: [s1.id, s3.id], endsAt: new Date(NOW.getTime() + HOUR) },
      { data, now: NOW },
    );
    const [sync] = (await syncJobs()).filter((j) => j.status === "pending");
    expect(sync!.payload.broadcastId).toBe(broadcast.id);

    await expect(
      assignScreen(b.ctx.admin, s3.id, b.ids.B, "Comptoir 2", { data }),
    ).rejects.toThrow();
    expect((await job(sync!.id)).status).toBe("pending");

    await runAll();
    expect((await job(sync!.id)).status).toBe("succeeded");
    expect(expressEventsOn(s1)).toHaveLength(1);
    expect(expressEventsOn(s3)).toHaveLength(1);
    expect(JSON.stringify(eventsOn(g(s2)))).toBe(bBefore);
  });

  it("écran repréparé pour le MÊME client (nouveau nom) pendant qu'une synchro express est en attente : la synchro n'est pas « remplacée » (elle aurait compté comme faite sans rien diffuser)", async () => {
    const { broadcast } = await createExpressBroadcast(
      b.ctx.a,
      { mediaId: mA.id, screenIds: [s1.id, s3.id], endsAt: new Date(NOW.getTime() + HOUR) },
      { data, now: NOW },
    );
    const [sync] = (await syncJobs()).filter((j) => j.status === "pending");
    expect(sync!.payload.broadcastId).toBe(broadcast.id);

    await assignScreen(b.ctx.admin, s3.id, b.ids.A, "Caisse bis", {
      data,
      storageDir: b.deps.config.storageDir,
    });
    expect((await job(sync!.id)).status).toBe("pending");
    expect((await job(sync!.id)).error).toBeNull();

    await runAll();
    expect((await job(sync!.id)).status).toBe("succeeded");
    expect(expressEventsOn(s1)).toHaveLength(1);
    expect(expressEventsOn(s3)).toHaveLength(1);
    expect(
      (await b.handle.db.select().from(jobs)).filter(
        (j) => j.error === "Remplacée par une nouvelle attribution de l'écran.",
      ).map((j) => j.type),
    ).not.toContain("sync_express");
  });
});
