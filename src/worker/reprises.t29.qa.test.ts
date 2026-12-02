// QA T29 (tour 1) : cas limites des reprises de T23, surtout l'ISOLATION.
// Deux clients (A : écrans 1 et 3 ; B : écran 2, hors ligne), Xibo simulé
// fidèle, `GET /schedule` qui ignore TOUS ses filtres (pire cas piloté) et
// dont les réponses sont réécrites (identifiants en texte, illisibles,
// négatifs, « 07 », très grands, flottants, avec espaces…).
//   1. Préparation / libération de A : les événements de B aux identifiants
//      bizarres ne bloquent rien et ne sont jamais touchés ; un identifiant
//      illisible SUR le groupe de A bloque tout avant la moindre action ; un
//      identifiant lisible en texte (« 0412 ») est retrouvé par son numéro.
//   2. Ancien layout : chaque forme de campagne (nombre, texte, « 0… »,
//      espaces, « n.0 », null, 0, -1…) → gardé ou supprimé à bon escient,
//      avec le message qui correspond.
//   3. Réconciliation : 404 sans corps de Xibo sur UN écran → seul cet écran
//      est sauté, les autres (dont celui de B) vérifiés ; un écart réel déjà
//      ouvert n'est pas refermé par un 404 de proxy.
//   4. Réconciliation : événements de B sans groupes (absent, null, [])
//      → aucun écart chez A.
//   5. Parcours complet : préparer, diffusion express en cours, repréparer
//      (identifiants en texte, filtres ignorés) → l'express reste ; fin.
// Heures relatives à l'heure réelle : le ticket ne touche pas au calcul des dates.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MockEvent } from "../../mock-xibo/state";
import { ALWAYS_DAYPART_ID, nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { alerts, expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { createExpressBroadcast } from "@/server/express/service";
import { addScreenItem, requestPublish } from "@/server/publish";
import { assignScreen, unassignScreen } from "@/server/screens/assignment";
import type { XiboScheduleEvent } from "@/server/xibo";
import { expressLayoutName, scheduleExpressCleanups } from "./jobs/express";
import { JOB_HANDLERS } from "./jobs/handlers";
import { PREPARATION_BLOCKED, PREPARE_SCREEN_ALERT } from "./jobs/prepare-screen";
import { runNextJob } from "./jobs/runner";
import { RECONCILE_DRIFT_ALERT, reconcileScreens } from "./reconcile";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0, publishDownloadTimeoutMs: 400, publishPollMs: 20 });
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  b?.mock.clearFaults();
  await b?.close();
});
afterAll(closeSharedDatabase);

const MIN = 60_000;
const HOUR = 60 * MIN;
type Raw = Record<string, unknown>;

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const screenRow = async (id: string) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;
const broadcastRow = async (id: string) =>
  (await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0]!;
const openDrifts = async () =>
  (await b.handle.db.select().from(alerts).where(eq(alerts.type, RECONCILE_DRIFT_ALERT))).filter((a) => !a.resolved);
const driftKeysOf = async (screenId: string) =>
  (await openDrifts())
    .filter((a) => a.details.screenId === screenId)
    .map((a) => String(a.details.key))
    .sort();
const adminAlerts = () => b.handle.db.select().from(alerts).where(eq(alerts.type, PREPARE_SCREEN_ALERT));
const eventsOfGroup = (groupId: number) => [...b.mock.state.events.values()].filter((e) => e.displayGroupIds.includes(groupId));
const snapshot = (events: MockEvent[]) => events.map((e) => structuredClone(e)).sort((x, y) => x.eventId - y.eventId);
const allEvents = () => snapshot([...b.mock.state.events.values()]);
const layoutsNamed = (name: string) => [...b.mock.state.layouts.values()].filter((l) => l.layout === name);
const requestsFrom = (from: number) => b.mock.requests().slice(from);
const writesFrom = (from: number) =>
  requestsFrom(from).filter((r) => r.method !== "GET" && !r.path.startsWith("/api/authorize"));
const deletesFrom = (from: number) => writesFrom(from).filter((r) => r.method === "DELETE");
const warns = () => b.logs.filter((l) => l.level === "warn").map((l) => l.message);

async function runAll(maxRuns = 60) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
}

async function assign(screenId: string, clientId: string, name: string) {
  const { job: j } = await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runAll();
  return job(j.id);
}

async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  const j = await assign(screenId, clientId, name);
  expect(j.status, j.error ?? "").toBe("succeeded");
  return screenRow(screenId);
}

/** Relance la préparation pour le même client (sans libération). */
const reprepare = (screenId: string, clientId: string, name: string) => assign(screenId, clientId, name);

async function release(screenId: string) {
  const { job: j } = await unassignScreen(b.ctx.admin, screenId, { data, storageDir: b.deps.config.storageDir });
  await runAll();
  return job(j.id);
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
    .values({ clientId, name, type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId })
    .returning();
  return m!;
}

async function express(ctx: Bench["ctx"]["a"], mediaId: string, screenIds: string[], endsInMs = HOUR) {
  const now = new Date();
  const r = await createExpressBroadcast(ctx, { mediaId, screenIds, endsAt: new Date(now.getTime() + endsInMs) }, { data, now });
  await runAll();
  expect((await job(r.job.id)).status).toBe("succeeded");
  return { ...r, eventId: (await broadcastRow(r.broadcast.id)).xiboEventId! };
}

/** Événement ajouté directement dans le Xibo simulé (événement étranger, commande…). */
function addMockEvent(over: Partial<MockEvent> & { displayGroupIds: number[] }): MockEvent {
  const s = b.mock.state;
  const e: MockEvent = {
    eventId: nextId(s, "event"),
    eventTypeId: 1,
    campaignId: null,
    fromDt: null,
    toDt: null,
    isPriority: 0,
    displayOrder: 0,
    dayPartId: ALWAYS_DAYPART_ID,
    syncTimezone: 0,
    recurrenceType: null,
    recurrenceDetail: null,
    recurrenceRange: null,
    recurrenceRepeatsOn: null,
    ...over,
  };
  s.events.set(e.eventId, e);
  return e;
}

/** Réécrit chaque événement renvoyé par GET /schedule (pour tout le worker : même client Xibo). */
function rewriteSchedule(change: (e: Raw) => Raw) {
  const original = b.xibo.listScheduleEvents.bind(b.xibo);
  b.xibo.listScheduleEvents = async (filter) =>
    (await original(filter)).map((e) => change({ ...(e as unknown as Raw) }) as unknown as XiboScheduleEvent);
}

const groupsOf = (e: Raw) => ((e.displayGroups as { displayGroupId: unknown }[] | undefined) ?? []).map((g) => Number(g.displayGroupId));
const targets = (e: Raw, groupId: number) => groupsOf(e).includes(groupId);

/** Tous les champs numériques en texte, comme certaines versions de Xibo. */
const asText = (e: Raw): Raw => ({
  ...e,
  eventId: String(e.eventId),
  eventTypeId: String(e.eventTypeId),
  campaignId: e.campaignId === null || e.campaignId === undefined ? e.campaignId : String(e.campaignId),
  dayPartId: String(e.dayPartId),
  isPriority: String(e.isPriority),
  displayGroups: (e.displayGroups as Raw[] | undefined)?.map((g) => ({ ...g, displayGroupId: String(g.displayGroupId) })),
});

/** Identifiants qu'aucune lecture ne doit prendre pour un numéro d'événement valide. */
const UNREADABLE: [string, unknown][] = [
  ["négatif", -3],
  ["négatif en texte", "-3"],
  ["flottant", 5.5],
  ["flottant en texte « 5.0 »", "5.0"],
  ["espace avant", " 12"],
  ["espace après", "12 "],
  ["très grand nombre", 1e20],
  ["très long texte", "9".repeat(40)],
  ["texte vide", ""],
  ["null", null],
  ["hexadécimal", "0x10"],
  ["exposant", "1e3"],
  ["booléen", true],
  ["chiffres arabes", "١٢"],
];

describe("QA T29 (1) — préparation / libération de A : événements de B aux identifiants bizarres", () => {
  it.each([...UNREADABLE, ["« 07 »", "07"], ["zéro", 0], ["objet", { id: 5 }]] as [string, unknown][])(
    "eventId de B %s (hors du groupe de A) : préparation puis libération de A réussies, rien de B touché",
    async (_titre, valeur) => {
      const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
      const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
      const g1 = s1.xiboDisplayGroupId!;
      const g2 = s2.xiboDisplayGroupId!;
      addMockEvent({ displayGroupIds: [g2], campaignId: 9999, dayPartId: 1, isPriority: 1 });
      addMockEvent({ displayGroupIds: [g2], eventTypeId: 2, campaignId: null }); // commande planifiée de B
      const ofB = snapshot(eventsOfGroup(g2));
      b.mock.state.scheduleFiltersIgnored = true;
      rewriteSchedule((e) => (targets(e, g1) ? asText(e) : { ...asText(e), eventId: valeur, campaignId: valeur }));
      const from = b.mock.requests().length;

      const j = await reprepare(s1.id, b.ids.A, "Vitrine");
      expect(j.status, j.error ?? "").toBe("succeeded");
      expect(eventsOfGroup(g1).map((e) => e.campaignId)).toEqual([s1.xiboCampaignId]);
      expect(snapshot(eventsOfGroup(g2))).toEqual(ofB);
      expect(deletesFrom(from)).toEqual([]);

      const r = await release(s1.id);
      expect(r.status, r.error ?? "").toBe("succeeded");
      expect(snapshot(eventsOfGroup(g2))).toEqual(ofB);
      expect(deletesFrom(from).filter((d) => d.path.startsWith("/api/schedule"))).toEqual([]);
      expect(await adminAlerts()).toEqual([]);
    },
  );

  it.each(UNREADABLE)(
    "événement étranger SUR le groupe de A, eventId %s : tâche bloquée avant toute action, l'express de A et les événements de B intacts",
    async (_titre, valeur) => {
      const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
      const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
      const cafe = await makeMedia("Café", b.ids.A);
      const xa = await express(b.ctx.a, cafe.id, [s1.id], 3 * HOUR);
      const foreign = addMockEvent({ displayGroupIds: [s1.xiboDisplayGroupId!], campaignId: 9999, dayPartId: 1, isPriority: 1 });
      b.mock.state.scheduleFiltersIgnored = true;
      rewriteSchedule((e) => (Number(e.eventId) === foreign.eventId ? { ...asText(e), eventId: valeur } : asText(e)));
      const before = allEvents();
      const layoutsBefore = [...b.mock.state.layouts.keys()].sort();
      const from = b.mock.requests().length;

      const j = await reprepare(s1.id, b.ids.A, "Vitrine");
      expect(j.status).toBe("failed");
      expect(j.error).toBe(PREPARATION_BLOCKED);
      expect(allEvents()).toEqual(before);
      expect([...b.mock.state.layouts.keys()].sort()).toEqual(layoutsBefore);
      expect(deletesFrom(from)).toEqual([]);
      expect(b.mock.state.events.has(xa.eventId)).toBe(true);
      expect(eventsOfGroup(s2.xiboDisplayGroupId!).length).toBeGreaterThan(0);
      const found = await adminAlerts();
      expect(found).toHaveLength(1);
      expect(found[0]!.clientId).toBeNull();
      expect(found[0]!.message).toContain("numéro illisible");
      // Le message du client reste neutre (pas de numéro, pas de jargon Xibo dans l'erreur de la tâche).
      expect(j.error).not.toMatch(/illisible|eventId/);
    },
  );

  it("événement de B renvoyé SANS ses groupes (filtres ignorés) pendant la repréparation de A : quel que soit le résultat, rien de B ni l'express de A n'est supprimé", async () => {
    // Comportement antérieur à T29 (T06a) : faute de groupes, on ne peut pas
    // savoir si l'événement vise l'écran → la préparation s'arrête (prudence).
    // Ici on vérifie seulement qu'aucune suppression n'a lieu.
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const cafe = await makeMedia("Café", b.ids.A);
    const xa = await express(b.ctx.a, cafe.id, [s1.id], 3 * HOUR);
    const command = addMockEvent({ displayGroupIds: [s2.xiboDisplayGroupId!], eventTypeId: 2, campaignId: null });
    b.mock.state.scheduleFiltersIgnored = true;
    rewriteSchedule((e) => (Number(e.eventId) === command.eventId ? { ...asText(e), displayGroups: undefined, eventId: "abc" } : asText(e)));
    const before = allEvents();
    const from = b.mock.requests().length;

    await reprepare(s1.id, b.ids.A, "Vitrine");
    expect(allEvents()).toEqual(before);
    expect(deletesFrom(from)).toEqual([]);
    expect(b.mock.state.events.has(xa.eventId)).toBe(true);
  });

  it("libération de A avec un événement illisible sur son groupe : rien supprimé, la liste de l'écran n'est même pas vidée", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const promo = await makeMedia("Promo", b.ids.A);
    await addScreenItem(b.ctx.a, s1.id, { mediaId: promo.id }, data);
    const { job: pj } = await requestPublish(b.ctx.a, s1.id, data);
    await runAll();
    expect((await job(pj.id)).status).toBe("succeeded");
    const widgetsBefore = [...b.mock.state.widgets.keys()].sort();
    expect(widgetsBefore).toHaveLength(1);
    const foreign = addMockEvent({ displayGroupIds: [s1.xiboDisplayGroupId!], campaignId: 9999, dayPartId: 1, isPriority: 1 });
    b.mock.state.scheduleFiltersIgnored = true;
    rewriteSchedule((e) => (Number(e.eventId) === foreign.eventId ? { ...e, eventId: "n/a" } : e));
    const before = allEvents();
    const from = b.mock.requests().length;

    const r = await release(s1.id);
    expect(r.status).toBe("failed");
    expect(r.error).toBe(PREPARATION_BLOCKED);
    expect(allEvents()).toEqual(before);
    expect([...b.mock.state.widgets.keys()].sort()).toEqual(widgetsBefore);
    expect(writesFrom(from)).toEqual([]);
    expect((await adminAlerts()).map((a) => a.message).join(" ")).toContain("numéro illisible");
  });

  it("identifiants lisibles mais « bizarres » (« 0<id> », 5.0) sur le groupe de A : « toujours » et express reconnus, l'étranger retiré par son vrai numéro", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const g1 = s1.xiboDisplayGroupId!;
    const cafe = await makeMedia("Café", b.ids.A);
    const xa = await express(b.ctx.a, cafe.id, [s1.id], 3 * HOUR);
    const [always] = eventsOfGroup(g1).filter((e) => e.campaignId === s1.xiboCampaignId);
    const foreign = addMockEvent({ displayGroupIds: [g1], campaignId: 9999, dayPartId: 1, isPriority: 1 });
    const ofB = snapshot(eventsOfGroup(s2.xiboDisplayGroupId!));
    b.mock.state.scheduleFiltersIgnored = true;
    rewriteSchedule((e) => {
      const t = asText(e);
      if (Number(e.eventId) === always!.eventId) return { ...t, eventId: `0${String(e.eventId)}`, campaignId: `00${String(e.campaignId)}` };
      if (Number(e.eventId) === xa.eventId) return { ...t, eventId: `000${String(e.eventId)}` };
      if (Number(e.eventId) === foreign.eventId) return { ...t, eventId: `0${String(e.eventId)}` };
      return t;
    });
    const from = b.mock.requests().length;

    const j = await reprepare(s1.id, b.ids.A, "Vitrine");
    expect(j.status, j.error ?? "").toBe("succeeded");
    expect(deletesFrom(from).map((d) => d.path)).toEqual([`/api/schedule/${foreign.eventId}`]);
    expect(writesFrom(from).filter((w) => w.method === "POST" && w.path === "/api/schedule")).toEqual([]);
    expect(b.mock.state.events.has(always!.eventId)).toBe(true);
    expect(b.mock.state.events.has(xa.eventId)).toBe(true);
    expect(eventsOfGroup(g1)).toHaveLength(2);
    expect(snapshot(eventsOfGroup(s2.xiboDisplayGroupId!))).toEqual(ofB);
  });
});

describe("QA T29 (2) — ancien layout : formes de campagne renvoyées par GET /schedule", () => {
  /** L'écran 1 de A a perdu sa playlist (supprimée à la main) : la préparation recrée tout, l'ancien layout devient « ancien ». */
  async function staleSetup() {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    const pain = await makeMedia("Pain", b.ids.B);
    await express(b.ctx.b, pain.id, [s2.id], 3 * HOUR);
    const ofB = snapshot(eventsOfGroup(s2.xiboDisplayGroupId!));
    const ofS3 = snapshot(eventsOfGroup(s3.xiboDisplayGroupId!));
    return { s1, s2, s3, ofB, ofS3 };
  }

  it.each([
    ["nombre", (n: number): unknown => n, "encore planifié ailleurs"],
    ["texte", (n: number): unknown => String(n), "encore planifié ailleurs"],
    ["texte « 0<n> »", (n: number): unknown => `0${n}`, "encore planifié ailleurs"],
    ["texte avec espace", (n: number): unknown => ` ${n}`, "sans campagne lisible"],
    ["texte « n.0 »", (n: number): unknown => `${n}.0`, "sans campagne lisible"],
  ] as const)(
    "événement manuel (écran 3) visant la campagne de l'ancien layout, campagne en %s : ancien layout gardé, message « %s »",
    async (_titre, forme, motif) => {
      const { s1, s3 } = await staleSetup();
      const extra = await b.xibo.createScheduleEvent({
        eventTypeId: 1,
        campaignId: s1.xiboCampaignId!,
        displayGroupIds: [s3.xiboDisplayGroupId!],
        isPriority: 0,
        dayPartId: ALWAYS_DAYPART_ID,
      });
      const ofS3 = snapshot(eventsOfGroup(s3.xiboDisplayGroupId!));
      b.mock.state.playlists.delete(s1.xiboPlaylistId!);
      b.mock.state.scheduleFiltersIgnored = true;
      rewriteSchedule((e) => (Number(e.eventId) === extra.eventId ? { ...asText(e), campaignId: forme(s1.xiboCampaignId!) } : asText(e)));
      const from = b.mock.requests().length;

      const j = await reprepare(s1.id, b.ids.A, "Vitrine");
      expect(j.status, j.error ?? "").toBe("succeeded");
      expect((await screenRow(s1.id)).xiboLayoutId).not.toBe(s1.xiboLayoutId);
      expect(b.mock.state.layouts.has(s1.xiboLayoutId!), "ancien layout gardé").toBe(true);
      expect(deletesFrom(from).filter((d) => d.path === `/api/layout/${s1.xiboLayoutId}`)).toEqual([]);
      const kept = warns().filter((m) => m.includes(`ancien layout n° ${s1.xiboLayoutId} conservé`));
      expect(kept).toHaveLength(1);
      expect(kept[0]).toContain(motif);
      expect(snapshot(eventsOfGroup(s3.xiboDisplayGroupId!))).toEqual(ofS3);
    },
  );

  it("tous les événements du CMS (A et B) renvoyés avec des campagnes en texte lisible, aucun ne vise l'ancien layout : il est supprimé ; B intact", async () => {
    const { s1, s2, s3, ofB, ofS3 } = await staleSetup();
    b.mock.state.playlists.delete(s1.xiboPlaylistId!);
    b.mock.state.scheduleFiltersIgnored = true;
    rewriteSchedule((e) => {
      const t = asText(e);
      return t.campaignId === null || t.campaignId === undefined ? t : { ...t, campaignId: `0${String(t.campaignId)}` };
    });

    const j = await reprepare(s1.id, b.ids.A, "Vitrine");
    expect(j.status, j.error ?? "").toBe("succeeded");
    expect(b.mock.state.layouts.has(s1.xiboLayoutId!), "ancien layout de A retiré").toBe(false);
    expect(warns().filter((m) => m.includes(`ancien layout n° ${s1.xiboLayoutId}`))).toEqual([]);
    expect(snapshot(eventsOfGroup(s2.xiboDisplayGroupId!))).toEqual(ofB);
    expect(snapshot(eventsOfGroup(s3.xiboDisplayGroupId!))).toEqual(ofS3);
    expect(layoutsNamed(`tevee-ecran-${s2.id}`)).toHaveLength(1);
  });

  it.each([
    ["null (commande planifiée)", null],
    ["absente", undefined],
    ["zéro", 0],
    ["négative", -1],
    ["texte vide", ""],
    ["flottante", 5.5],
    ["texte « abc »", "abc"],
  ] as [string, unknown][])(
    "un événement de B renvoyé avec une campagne %s (filtres ignorés) : ancien layout de A gardé (« sans campagne lisible »), rien de B touché",
    async (_titre, valeur) => {
      const { s1, s2, ofB } = await staleSetup();
      const command = addMockEvent({ displayGroupIds: [s2.xiboDisplayGroupId!], eventTypeId: 2, campaignId: 7777 });
      const ofBWithCommand = snapshot(eventsOfGroup(s2.xiboDisplayGroupId!));
      expect(ofBWithCommand).toHaveLength(ofB.length + 1);
      b.mock.state.playlists.delete(s1.xiboPlaylistId!);
      b.mock.state.scheduleFiltersIgnored = true;
      rewriteSchedule((e) => {
        if (Number(e.eventId) !== command.eventId) return e;
        const copy = { ...e, campaignId: valeur };
        if (valeur === undefined) delete copy.campaignId;
        return copy;
      });

      const j = await reprepare(s1.id, b.ids.A, "Vitrine");
      expect(j.status, j.error ?? "").toBe("succeeded");
      expect(b.mock.state.layouts.has(s1.xiboLayoutId!)).toBe(true);
      const kept = warns().filter((m) => m.includes(`ancien layout n° ${s1.xiboLayoutId} conservé`));
      expect(kept).toHaveLength(1);
      expect(kept[0]).toContain("sans campagne lisible");
      expect(kept[0]).not.toContain("n'est pas connue");
      expect(snapshot(eventsOfGroup(s2.xiboDisplayGroupId!))).toEqual(ofBWithCommand);
    },
  );
});

describe("QA T29 (3) — réconciliation : 404 sur UN écran, les autres vérifiés", () => {
  function notInUse(playlistId: number) {
    b.mock.control({
      type: "http",
      method: "GET",
      path: `/api/playlist/usage/layouts/${playlistId}`,
      status: 200,
      body: '{"data":"Specified Playlist item is not in use."}',
      contentType: "application/json",
      headers: { "X-Total-Count": "0" },
    });
  }

  it.each([
    ["page HTML servie en JSON", "<html><body>404</body></html>", "application/json"],
    ["JSON tronqué", '{"error":{"message":"Layout not found"', "application/json"],
    ["message numérique", '{"error":{"message":404}}', "application/json"],
    ["« error » en liste", '{"error":[{"message":"x"}]}', "application/json"],
    ["corps vide", "", "text/html"],
  ])("404 %s sur l'écran 1 de A : seul l'écran 1 est sauté, écran 3 (A) et écran 2 (B) vérifiés, aucun écart, aucune écriture", async (_t, body, contentType) => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    await prepare(b.ids.screen3, b.ids.A, "Caisse");
    notInUse(s1.xiboPlaylistId!);
    b.mock.control({ type: "http", method: "GET", path: `/api/layout/status/${s1.xiboLayoutId}`, status: 404, body, contentType });
    const from = b.mock.requests().length;
    expect(await reconcileScreens(b.deps)).toMatchObject({ checked: 2, failed: 1, drifts: 0 });
    expect(await openDrifts()).toEqual([]);
    expect(writesFrom(from)).toEqual([]);
  });

  it("écart réel ouvert (layout supprimé), puis un 404 de proxy au passage suivant : l'écart reste ouvert ; les autres écrans sans écart", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    b.mock.state.layouts.delete(s1.xiboLayoutId!);
    notInUse(s1.xiboPlaylistId!);
    await reconcileScreens(b.deps);
    expect(await driftKeysOf(s1.id)).toContain("layout_missing");
    expect(await driftKeysOf(s3.id)).toEqual([]);
    expect(await driftKeysOf(s2.id)).toEqual([]);

    b.mock.control({ type: "http", method: "GET", path: `/api/layout/status/${s1.xiboLayoutId}`, status: 404, body: "<html>404</html>" });
    expect(await reconcileScreens(b.deps)).toMatchObject({ failed: 1 });
    expect(await driftKeysOf(s1.id)).toContain("layout_missing");
  });

  it("404 au format Xibo mais avec un type « text/html » : layout réellement absent → écart sur l'écran 1 seulement", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    notInUse(s1.xiboPlaylistId!);
    b.mock.control({
      type: "http",
      method: "GET",
      path: `/api/layout/status/${s1.xiboLayoutId}`,
      status: 404,
      body: '{"error":{"message":"Layout not found","code":404,"data":[]}}',
      contentType: "text/html",
    });
    expect(await reconcileScreens(b.deps)).toMatchObject({ checked: 3, failed: 0 });
    expect(await driftKeysOf(s1.id)).toEqual(["layout_missing"]);
    expect(await driftKeysOf(s2.id)).toEqual([]);
    expect(await driftKeysOf(s3.id)).toEqual([]);
  });
});

describe("QA T29 (4) — réconciliation : événements de B sans groupes d'écrans", () => {
  it("B : groupes absents, null ou [] ; identifiants en texte, illisibles ; campagne null → aucun écart sur les écrans de A ; express de A sans groupes reconnue", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    const pain = await makeMedia("Pain", b.ids.B);
    await express(b.ctx.b, pain.id, [s2.id], 3 * HOUR);
    const cafe = await makeMedia("Café", b.ids.A);
    const xa = await express(b.ctx.a, cafe.id, [s1.id], 3 * HOUR);
    const g2 = s2.xiboDisplayGroupId!;
    addMockEvent({ displayGroupIds: [g2], eventTypeId: 2, campaignId: null }); // commande planifiée de B
    addMockEvent({ displayGroupIds: [g2], campaignId: 9999, dayPartId: 1, isPriority: 1 });
    const ofB = eventsOfGroup(g2).map((e) => e.eventId);
    expect(ofB.length).toBe(4);
    b.mock.state.scheduleFiltersIgnored = true;
    const forms: ((e: Raw) => Raw)[] = [
      (e) => ({ ...asText(e), displayGroups: undefined }),
      (e) => ({ ...asText(e), displayGroups: null }),
      (e) => ({ ...asText(e), displayGroups: [] }),
      (e) => ({ ...asText(e), displayGroups: undefined, eventId: "abc" }),
    ];
    rewriteSchedule((e) => {
      const i = ofB.indexOf(Number(e.eventId));
      if (i >= 0) return forms[i]!(e);
      // L'express de A arrive aussi sans ses groupes, son numéro en texte « 0… ».
      if (Number(e.eventId) === xa.eventId) return { ...asText(e), displayGroups: undefined, eventId: `0${String(e.eventId)}` };
      return asText(e);
    });

    const r = await reconcileScreens(b.deps);
    expect(r.failed).toBe(0);
    expect(await driftKeysOf(s1.id)).toEqual([]);
    expect(await driftKeysOf(s3.id)).toEqual([]);
  });
});

describe("QA T29 (5) — parcours complet contre le Xibo simulé", () => {
  it("préparer → express de A en cours (écrans 1 et 3) → filtres ignorés + identifiants en texte + événements bizarres chez B → repréparer 1 puis 3 : l'express reste ; réconciliation propre ; fin de l'express : ménage, B intact", async () => {
    const s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    const g2 = s2.xiboDisplayGroupId!;
    const pain = await makeMedia("Pain", b.ids.B);
    const xb = await express(b.ctx.b, pain.id, [s2.id], 5 * HOUR);
    const cafe = await makeMedia("Café", b.ids.A);
    const xa = await express(b.ctx.a, cafe.id, [s1.id, s3.id], HOUR);
    const weird = [
      addMockEvent({ displayGroupIds: [g2], campaignId: 9999, dayPartId: 1, isPriority: 1 }),
      addMockEvent({ displayGroupIds: [g2], eventTypeId: 2, campaignId: null }),
      addMockEvent({ displayGroupIds: [g2], campaignId: 9998, dayPartId: 1, isPriority: 1 }),
    ];
    const weirdIds: unknown[] = ["-4", " 07", "1e3"];
    const ofB = snapshot(eventsOfGroup(g2));
    const layoutsOfB = [...layoutsNamed(expressLayoutName(xb.broadcast.id)), ...layoutsNamed(`tevee-ecran-${s2.id}`)].map((l) => l.layoutId);
    expect(layoutsOfB).toHaveLength(2);
    b.mock.state.scheduleFiltersIgnored = true;
    rewriteSchedule((e) => {
      const i = weird.findIndex((w) => w.eventId === Number(e.eventId));
      return i >= 0 ? { ...asText(e), eventId: weirdIds[i], campaignId: i === 1 ? null : "x" } : asText(e);
    });
    const from = b.mock.requests().length;

    for (const [s, name] of [
      [s1, "Vitrine"],
      [s3, "Caisse"],
    ] as const) {
      const j = await reprepare(s.id, b.ids.A, name);
      expect(j.status, j.error ?? "").toBe("succeeded");
      expect(await screenRow(s.id)).toMatchObject({ xiboLayoutId: s.xiboLayoutId, xiboCampaignId: s.xiboCampaignId });
      expect(b.mock.state.events.get(xa.eventId)?.displayGroupIds.sort()).toEqual(
        [s1.xiboDisplayGroupId, s3.xiboDisplayGroupId].sort(),
      );
      expect(eventsOfGroup(s.xiboDisplayGroupId!).filter((e) => e.campaignId === s.xiboCampaignId)).toHaveLength(1);
    }
    expect((await broadcastRow(xa.broadcast.id)).status).toBe("active");
    expect(layoutsNamed(expressLayoutName(xa.broadcast.id))).toHaveLength(1);
    expect(deletesFrom(from)).toEqual([]);
    expect(snapshot(eventsOfGroup(g2))).toEqual(ofB);

    await reconcileScreens(b.deps);
    expect(await driftKeysOf(s1.id)).toEqual([]);
    expect(await driftKeysOf(s3.id)).toEqual([]);

    // Fin naturelle de l'express de A : ménage complet, rien de B ne bouge.
    b.shift(HOUR + 30 * MIN);
    expect(await scheduleExpressCleanups(b.deps)).toBe(1);
    await runAll();
    expect(await broadcastRow(xa.broadcast.id)).toMatchObject({ status: "ended", xiboEventId: null });
    expect(b.mock.state.events.has(xa.eventId)).toBe(false);
    expect(layoutsNamed(expressLayoutName(xa.broadcast.id))).toEqual([]);
    for (const s of [s1, s3]) expect(eventsOfGroup(s.xiboDisplayGroupId!).map((e) => e.campaignId)).toEqual([s.xiboCampaignId]);
    expect(snapshot(eventsOfGroup(g2))).toEqual(ofB);
    for (const id of layoutsOfB) expect(b.mock.state.layouts.has(id)).toBe(true);
    expect((await broadcastRow(xb.broadcast.id)).status).toBe("active");
    await reconcileScreens(b.deps);
    expect(await driftKeysOf(s1.id)).toEqual([]);
    expect(await driftKeysOf(s3.id)).toEqual([]);
  });
});
