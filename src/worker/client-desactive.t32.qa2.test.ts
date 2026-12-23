// T32 — QA tour 2 : état « arrêt » des écrans d'un client désactivé (vues
// admin), alerte « intervention manuelle » d'un « toujours » partagé, nouvel
// écart de réconciliation `inactive_client_still_showing`, audit de l'arrêt
// d'une express par le worker, `clients.update` sans `active`. Xibo simulé,
// base PGlite, worker réel (runNextJob).
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId, type MockEvent } from "../../mock-xibo/state";
import {
  CLIENT_STATE_KEY,
  createDataAccess,
  type AccessContext,
  type DataAccess,
} from "@/server/auth";
import { loadClientScreensState } from "@/server/admin/client-state";
import { loadAdminOverview, loadAdminScreen } from "@/server/admin/overview";
import { reconcileDriftText } from "@/server/alerts/types";
import { setClientActive } from "@/server/admin/management";
import {
  createCampaign,
  type CampaignFormInput,
} from "@/server/campaigns/service";
import {
  alerts,
  auditLog,
  users,
  clients,
  expressBroadcasts,
  jobs,
  media,
  screens,
} from "@/server/db/schema";
import { createExpressBroadcast } from "@/server/express/service";
import { assignScreen } from "@/server/screens/assignment";
import { XIBO_EVENT_TYPE } from "@/server/xibo";
import { JOB_HANDLERS } from "./jobs/handlers";
import { PREPARE_SCREEN_ALERT } from "./jobs/prepare-screen";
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

const mark = () => b.mock.requests().length;
const deletes = (from: number) =>
  b.mock
    .requests()
    .slice(from)
    .filter(
      (r) => r.method === "DELETE" && r.path.startsWith("/api/schedule/"),
    );

const adminInA = (): AccessContext => ({
  ...b.ctx.admin,
  actingAsClientId: b.ids.A,
});
void adminInA;

/** Vue de l'écran chez l'équipe Tevee (détail de l'écran). */
const screenView = async (id: string, locale: "fr" | "en" = "fr", now = NOW) =>
  (await loadAdminScreen(b.ctx.admin, id, now, { data, locale })).screen
    .latestJob;

describe("T32 QA2 — état de l'écran d'un client désactivé (vues admin)", () => {
  it("en file sans étape → « Arrêt en cours » (comme une préparation en file) ; après passage → « Diffusion coupée » ; jamais compté parmi les préparations", async () => {
    await setA(false);
    const pending = await screenView(s1.id);
    expect(pending).toMatchObject({
      kind: "suspend",
      state: "pending",
      active: true,
    });
    expect(pending!.title).toBe("Arrêt en cours (client désactivé)");
    let overview = await loadAdminOverview(b.ctx.admin, NOW, { data });
    expect(overview.preparations).toEqual([]);
    await runAll();
    const done = await screenView(s1.id);
    expect(done).toMatchObject({
      kind: "suspend",
      state: "succeeded",
      active: false,
    });
    expect(done!.title).toBe("Diffusion coupée (client désactivé)");
    expect(done!.steps.map((s) => s.key)).toEqual(["unschedule", "collect"]);
    overview = await loadAdminOverview(b.ctx.admin, NOW, { data });
    expect(overview.preparations).toEqual([]);
    // B : préparation normale.
    expect(await screenView(s2.id)).toMatchObject({
      kind: "prepare",
      state: "succeeded",
    });
  });

  it("anglais : titres, message et étapes de l'arrêt sans mot français", async () => {
    await setA(false);
    expect((await screenView(s1.id, "en"))!.title).toBe(
      "Stopping (client deactivated)",
    );
    await runAll();
    const v = (await screenView(s1.id, "en"))!;
    expect(v.title).toBe("Display stopped (client deactivated)");
    expect(v.message).toBe(
      "The usual list no longer plays on this screen; it will come back when the client is reactivated.",
    );
    // Écran vu hors ligne (horloge du banc décalée) : synchronisation sautée, libellé traduit.
    expect(v.steps.map((s) => s.label)).toEqual([
      "Always-on event removed (client deactivated)",
      "Screen sync: skipped, screen offline (it will get its content when it reconnects)",
    ]);
    for (const t of [
      v.title,
      v.message,
      ...v.steps.map((s) => s.label),
      ...v.steps.map((s) => s.statusLabel),
    ]) {
      expect(t).not.toMatch(
        /(écran|diffusion|retiré|désactivé|client désactivé|synchronisation|sautée|réussie|terminée)/i,
      );
    }
  });

  it("tâche ancienne SANS marqueur, en file au moment de la désactivation : affichée comme un arrêt, et elle fait un arrêt", async () => {
    await setA(false);
    await runAll();
    const [old] = await b.handle.db
      .insert(jobs)
      .values({
        type: "prepare_screen",
        clientId: b.ids.A,
        createdByRole: "admin",
        payload: { screenId: s1.id },
      })
      .returning();
    expect(await screenView(s1.id)).toMatchObject({
      jobId: old!.id,
      kind: "suspend",
      state: "pending",
    });
    await runAll();
    expect(await screenView(s1.id)).toMatchObject({
      jobId: old!.id,
      kind: "suspend",
      state: "succeeded",
    });
    expect(alwaysOf(s1)).toEqual([]);
  });

  it("préparation (étapes de préparation) en échec avant la désactivation : reste « La préparation a échoué », pas un arrêt", async () => {
    const [failed] = await b.handle.db
      .insert(jobs)
      .values({
        type: "prepare_screen",
        clientId: b.ids.A,
        createdByRole: "admin",
        payload: { screenId: s1.id },
        status: "failed",
        error: "Xibo injoignable",
        steps: [
          { key: "folder", label: "Dossier du client", status: "failed" },
        ],
      })
      .returning();
    await b.handle.db
      .update(clients)
      .set({ active: false })
      .where(eq(clients.id, b.ids.A));
    expect(await screenView(s1.id)).toMatchObject({
      jobId: failed!.id,
      kind: "prepare",
      state: "failed",
    });
  });

  it("arrêt en échec : « Arrêt en échec (client désactivé) », pas compté parmi les préparations", async () => {
    b.mock.control({
      type: "http",
      path: "/api/schedule/*",
      method: "DELETE",
      status: 500,
      times: 1000,
    });
    await setA(false);
    await runAll();
    const v = (await screenView(s1.id))!;
    expect(v).toMatchObject({ kind: "suspend", state: "failed" });
    expect(v.title).toBe("Arrêt en échec (client désactivé)");
    expect((await screenView(s1.id, "en"))!.title).toBe(
      "Stop failed (client deactivated)",
    );
    expect(
      (await loadAdminOverview(b.ctx.admin, NOW, { data })).preparations,
    ).toEqual([]);
  });

  it("écran ré-attribué à B pendant la désactivation : sa vue est la préparation de B (« prêt »), pas un arrêt", async () => {
    await setA(false);
    await assignScreen(b.ctx.admin, s3.id, b.ids.B, "Caisse B", { data });
    await runAll();
    const v = (await screenView(s3.id))!;
    expect(v).toMatchObject({ kind: "prepare", state: "succeeded" });
    expect(v.title).toBe("Écran prêt");
    expect((await screenView(s1.id))!.kind).toBe("suspend");
  });

  it("réactivation : « Préparation en attente » puis « Écran prêt » ; plus jamais « Diffusion coupée »", async () => {
    await setA(false);
    await runAll();
    await setA(true, new Date(NOW.getTime() + 1000));
    expect(await screenView(s1.id)).toMatchObject({
      kind: "prepare",
      state: "pending",
    });
    await runAll();
    const v = (await screenView(s1.id))!;
    expect(v).toMatchObject({ kind: "prepare", state: "succeeded" });
    expect(v.title).toBe("Écran prêt");
  });
});

describe("T32 QA2 — « toujours » partagé avec un autre écran : intervention manuelle", () => {
  it("rien supprimé, tâche en échec sans nouvel essai, alerte équipe Tevee ; corrigé dans Xibo → réactiver puis désactiver arrête tout", async () => {
    const [own] = alwaysOf(s1);
    b.mock.state.events.set(own!.eventId, {
      ...own!,
      displayGroupIds: [g(s1), g(s2)],
    });
    const before = mark();
    await setA(false);
    await runAll();
    // Rien supprimé : ni chez A, ni chez B.
    expect(b.mock.state.events.has(own!.eventId)).toBe(true);
    expect(alwaysOf(s2).length).toBeGreaterThanOrEqual(1);
    // Seule suppression : la diffusion permanente de l'autre écran de A (écran 3).
    const own3 = alwaysOf(s3);
    expect(own3).toEqual([]);
    expect(
      deletes(before).filter((r) => r.path === `/api/schedule/${own!.eventId}`),
    ).toEqual([]);
    expect(deletes(before)).toHaveLength(1);
    const [failedJob] = (await markedJobs("inactive")).filter(
      (j) => j.type === "prepare_screen" && j.payload.screenId === s1.id,
    );
    expect(failedJob).toMatchObject({
      status: "failed",
      error:
        "Arrêt de la diffusion de l'écran bloqué\u00a0: l'équipe Tevee doit intervenir.",
    });
    expect(failedJob!.attempts).toBeLessThanOrEqual(1);
    const manual = (await b.handle.db.select().from(alerts)).filter(
      (a) => a.type === PREPARE_SCREEN_ALERT && !a.resolved,
    );
    expect(manual).toHaveLength(1);
    expect(manual[0]!.clientId).toBeNull();
    expect(manual[0]!.message).toContain(String(own!.eventId));
    expect(manual[0]!.message).toContain(`[tâche ${failedJob!.id}]`);
    // L'écran 3 de A, lui, est arrêté.
    expect(alwaysOf(s3)).toEqual([]);
    const st = await stateOfA(false);
    expect(st.kind).toBe("stopFailed");
    expect(st.text).toBe(
      "Arrêt incomplet (en échec\u00a0: 1/2). Une alerte a été ouverte\u00a0; pour réessayer, utilisez « Relancer l'arrêt ».",
    );
    // Réconciliation : l'écran n'est pas vérifié (dernière préparation en échec) — signalé par l'alerte.
    const rec = await reconcileScreens(b.deps, { screenIds: [s1.id] });
    expect(rec.outcomes[0]!.status).not.toBe("failed");

    // L'équipe corrige dans Xibo (l'événement ne vise plus que l'écran de A), puis réactive et désactive.
    b.mock.state.events.set(own!.eventId, {
      ...own!,
      displayGroupIds: [g(s1)],
    });
    await setA(true, new Date(NOW.getTime() + 1000));
    await runAll();
    await setA(false, new Date(NOW.getTime() + 2000));
    await runAll();
    expect(alwaysOf(s1)).toEqual([]);
    expect(alwaysOf(s2)).toHaveLength(1);
    expect((await stateOfA(false, new Date(NOW.getTime() + 3000))).kind).toBe(
      "stopped",
    );
    // NON BLOQUANT (QA T32 tour 2) : l'alerte « intervention manuelle » reste ouverte après la reprise réussie
    // (comme pour une préparation bloquée) ; l'équipe Tevee la ferme à la main.
  });

  it("« toujours » partagé SANS client (l'autre groupe n'est à personne) : même blocage, jamais de faux « arrêté »", async () => {
    const [own] = alwaysOf(s1);
    const lonely = nextId(b.mock.state, "displayGroup");
    b.mock.state.events.set(own!.eventId, {
      ...own!,
      displayGroupIds: [g(s1), lonely],
    });
    await setA(false);
    await runAll();
    expect(b.mock.state.events.has(own!.eventId)).toBe(true);
    expect((await stateOfA(false)).kind).toBe("stopFailed");
  });
});

describe("T32 QA2 — réconciliation : écart « client désactivé, diffusion encore présente »", () => {
  it("juste après la désactivation (tâches pas encore passées) : aucun faux écart", async () => {
    const { a } = await campaignsAB();
    await setA(false);
    const result = await reconcileScreens(b.deps);
    for (const s of [s1, s3]) {
      const o = result.outcomes.find((x) => x.screenId === s.id) as {
        status: string;
        drifts?: number;
      };
      expect(o.status === "skipped" || o.drifts === 0).toBe(true);
    }
    const open = (await b.handle.db.select().from(alerts)).filter(
      (x) => x.type === "reconcile_drift" && !x.resolved,
    );
    expect(open).toEqual([]);
    expect(a.id).toBeTruthy();
  });

  it("express encore au planning chez A désactivé : signalée ; B jamais concerné ; texte anglais", async () => {
    await createCampaign(b.ctx.b, form(mB.id, [s2.id], { name: "Chez B" }), {
      data,
      now: NOW,
    });
    const { broadcast } = await createExpressBroadcast(
      b.ctx.a,
      {
        mediaId: mA.id,
        screenIds: [s1.id],
        endsAt: new Date(NOW.getTime() + 2 * HOUR),
      },
      { data, now: NOW },
    );
    await runAll();
    const [ev] = expressEventsOn(s1);
    await setA(false);
    await runAll();
    // Remise à la main dans Xibo, et encore enregistrée chez nous.
    b.mock.state.events.set(ev!.eventId, ev!);
    await b.handle.db
      .update(expressBroadcasts)
      .set({ xiboEventId: ev!.eventId })
      .where(eq(expressBroadcasts.id, broadcast.id));
    const result = await reconcileScreens(b.deps);
    expect(result.outcomes.find((o) => o.screenId === s1.id)).toMatchObject({
      status: "checked",
      drifts: 1,
    });
    expect(result.outcomes.find((o) => o.screenId === s2.id)).toMatchObject({
      status: "checked",
      drifts: 0,
    });
    const open = (await b.handle.db.select().from(alerts)).filter(
      (x) => x.type === "reconcile_drift" && !x.resolved,
    );
    expect(
      open.map((x) => [x.clientId, (x.details as { kind?: string }).kind]),
    ).toEqual([[b.ids.A, "inactive_client_still_showing"]]);
    expect(reconcileDriftText(open[0]!.details, "en")).toBe(
      "Client deactivated, still showing: the list, a campaign or an express broadcast is still scheduled on the screen.",
    );
  });

  it("B désactivé aussi : chaque écart reste chez son client", async () => {
    await setA(false);
    await setClientActive(b.ctx.admin, b.ids.B, false, { data, now: NOW });
    await runAll();
    const [a1] = [...b.mock.state.events.values()].filter((e) =>
      e.displayGroupIds.includes(g(s1)),
    );
    expect(a1).toBeUndefined();
    // « toujours » de A remis à la main ; B reste propre.
    b.mock.state.events.set(nextId(b.mock.state, "event"), {
      eventId: 0,
      eventTypeId: XIBO_EVENT_TYPE.layout,
      campaignId: s1.xiboCampaignId,
      displayGroupIds: [g(s1)],
      fromDt: null,
      toDt: null,
      isPriority: 0,
      displayOrder: 0,
      dayPartId: 2,
      syncTimezone: 0,
      recurrenceType: null,
      recurrenceDetail: null,
      recurrenceRange: null,
      recurrenceRepeatsOn: null,
    } as MockEvent);
    for (const [id, e] of b.mock.state.events)
      if (e.eventId === 0) e.eventId = id;
    const result = await reconcileScreens(b.deps);
    expect(result.outcomes.find((o) => o.screenId === s1.id)).toMatchObject({
      status: "checked",
      drifts: 1,
    });
    expect(result.outcomes.find((o) => o.screenId === s2.id)).toMatchObject({
      status: "checked",
      drifts: 0,
    });
    const open = (await b.handle.db.select().from(alerts)).filter(
      (x) => x.type === "reconcile_drift" && !x.resolved,
    );
    expect(open.map((x) => x.clientId)).toEqual([b.ids.A]);
  });

  it("A réactivé : l'écart « encore présent » se ferme et n'est plus signalé", async () => {
    const [own] = alwaysOf(s1);
    await setA(false);
    await runAll();
    b.mock.state.events.set(own!.eventId, own!);
    await reconcileScreens(b.deps, { screenIds: [s1.id] });
    const openKinds = async () =>
      (await b.handle.db.select().from(alerts))
        .filter((x) => x.type === "reconcile_drift" && !x.resolved)
        .map((x) => (x.details as { kind?: string }).kind);
    expect(await openKinds()).toEqual(["inactive_client_still_showing"]);
    await setA(true, new Date(NOW.getTime() + 1000));
    await runAll();
    const result = await reconcileScreens(b.deps, { screenIds: [s1.id] });
    expect(result.outcomes[0]).toMatchObject({ status: "checked", drifts: 0 });
    expect(await openKinds()).toEqual([]);
    expect(alwaysOf(s1)).toHaveLength(1);
  });
});

describe("T32 QA2 — audit de l'arrêt d'une express par le worker", () => {
  async function secondAdmin() {
    const [u] = await b.handle.db
      .insert(users)
      .values({
        email: "deux@tevee.example.com",
        name: "Admin 2",
        role: "admin",
      })
      .returning();
    return { userId: u!.id, role: "admin", clientId: null } as AccessContext;
  }
  const lateExpress = async () => {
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
    return (await b.handle.db.select().from(auditLog)).filter(
      (l) => l.action === "express.cancel" && l.targetId === broadcast.id,
    );
  };

  it("auteur = l'admin de la DERNIÈRE désactivation de A (pas celle de B, pas une plus ancienne)", async () => {
    const admin2 = await secondAdmin();
    // B désactivé par l'admin 2 en dernier ; A désactivé par l'admin 1, réactivé, puis désactivé par l'admin 2.
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: NOW });
    await setClientActive(b.ctx.admin, b.ids.A, true, {
      data,
      now: new Date(NOW.getTime() + 1000),
    });
    await setClientActive(admin2, b.ids.A, false, {
      data,
      now: new Date(NOW.getTime() + 2000),
    });
    await setClientActive(b.ctx.admin, b.ids.B, false, {
      data,
      now: new Date(NOW.getTime() + 3000),
    });
    await runAll();
    const cancels = await lateExpress();
    expect(cancels).toHaveLength(1);
    expect(cancels[0]).toMatchObject({
      actorUserId: admin2.userId,
      clientId: b.ids.A,
    });
  });

  it("désactivation hors interface (sans ligne d'audit) : express arrêtée quand même, pas de ligne inventée, le worker le note", async () => {
    await b.handle.db
      .update(clients)
      .set({ active: false })
      .where(eq(clients.id, b.ids.A));
    const cancels = await lateExpress();
    expect(cancels).toEqual([]);
    expect(expressEventsOn(s1)).toEqual([]);
    const rows = await b.handle.db
      .select()
      .from(expressBroadcasts)
      .where(eq(expressBroadcasts.clientId, b.ids.A));
    expect(rows.every((r) => r.status === "cancelled")).toBe(true);
    expect(b.logs.some((l) => l.message.includes("pas d'entrée d'audit"))).toBe(
      true,
    );
  });
});

describe("T32 QA2 — clients.update n'accepte plus `active`", () => {
  it("refus (admin global ou dans l'espace), client inchangé, aucune tâche ; le nom se modifie toujours", async () => {
    for (const ctx of [b.ctx.admin, adminInA()]) {
      await expect(
        data.clients.update(ctx, b.ids.A, { active: false }),
      ).rejects.toThrow();
      await expect(
        data.clients.update(ctx, b.ids.A, {
          name: "Le Comptoir",
          active: false,
        }),
      ).rejects.toThrow();
    }
    expect(
      (
        await b.handle.db.select().from(clients).where(eq(clients.id, b.ids.A))
      )[0]!.active,
    ).toBe(true);
    expect(await markedJobs("inactive")).toEqual([]);
    const renamed = await data.clients.update(b.ctx.admin, b.ids.A, {
      name: "Le Comptoir 2",
    });
    expect(renamed).toMatchObject({ name: "Le Comptoir 2", active: true });
  });
});
