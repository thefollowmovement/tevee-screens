// QA T31 (tour 2) — lecture défensive de `campaigns.xibo_previous_campaigns`,
// contre le Xibo simulé (deux clients : A écrans 1 et 3, B écran 2) :
//   - valeurs JSON hostiles écrites DIRECTEMENT en SQL (jsonb `null`, nombre,
//     JSON doublement encodé, nombres hors limites 1e400 / 2^53+1 / -0, entrées
//     tableau, objet imbriqué, clé `__proto__`…) : jamais transmises à Xibo ;
//   - numéro de la campagne Xibo de B sous des formes normalisées (« 000n »,
//     n.0, ne0) avec un nom forgé (nom exact attendu chez A, ou vrai nom de B) ;
//   - doublons : autant de relectures qu'avec une seule entrée ;
//   - campagne Xibo d'une AUTRE campagne du même client, campagne propre au
//     layout d'un écran de A : jamais touchées ;
//   - Xibo simulé en panne pendant le ménage (500, délai, coupure, token
//     expiré, panne durable) avec une liste hostile ;
//   - pause : la liste n'est pas réparée mais ne bloque rien ; la reprise répare ;
//   - copie d'une campagne à la liste mal formée ;
//   - parcours complet créer / modifier / pause / reprendre / revenir aux anciens
//     designs / supprimer, avec et sans `folderId`, liste hostile au départ ;
//   - garde : B ne peut ni modifier ni reprendre la campagne de A.
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import {
  createCampaign,
  deleteCampaign,
  duplicateCampaign,
  pauseCampaign,
  resumeCampaign,
  updateCampaign,
  type CampaignFormInput,
} from "@/server/campaigns/service";
import { campaigns, jobs, media, screens } from "@/server/db/schema";
import { assignScreen } from "@/server/screens/assignment";
import { XIBO_EVENT_TYPE } from "@/server/xibo";
import { campaignObjectPrefix } from "./jobs/campaign";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0 });
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  vi.restoreAllMocks();
  b?.mock.clearFaults();
  await b?.close();
});
afterAll(closeSharedDatabase);

const NOW = new Date("2026-10-01T10:00:00Z");
type Screen = typeof screens.$inferSelect;
type Media = typeof media.$inferSelect;

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const campaignRow = async (id: string) => (await b.handle.db.select().from(campaigns).where(eq(campaigns.id, id)))[0];

const mark = () => b.mock.requests().length;
const since = (from: number) => b.mock.requests().slice(from);
/** Toute écriture (hors GET) dont le chemin finit par ce numéro. */
const writesOn = (from: number, id: number) =>
  since(from)
    .filter((r) => r.method !== "GET" && r.path.endsWith(`/${id}`))
    .map((r) => `${r.method} ${r.path}`);
const warned = (...parts: string[]) => b.logs.some((l) => l.level === "warn" && parts.every((p) => l.message.includes(p)));
const programErrors = () => b.logs.filter((l) => /TypeError|Cannot read|is not iterable|n° undefined|n° NaN|n° Infinity/.test(l.message));
const logsText = () => b.logs.filter((l) => l.level !== "info").map((l) => l.message).join("\n");

const xiboCampaignsOf = (campaignId: string) =>
  [...b.mock.state.campaigns.values()].filter((c) => !c.isLayoutSpecific && (c.name ?? "").startsWith(campaignObjectPrefix(campaignId)));
const eventsOnXiboCampaign = (xiboCampaignId: number) => [...b.mock.state.events.values()].filter((e) => e.campaignId === xiboCampaignId);
const campaignEventsOn = (campaignId: string, groupId: number) => {
  const ids = new Set(xiboCampaignsOf(campaignId).map((x) => x.campaignId));
  return [...b.mock.state.events.values()].filter(
    (e) => e.eventTypeId === XIBO_EVENT_TYPE.campaign && e.campaignId !== null && ids.has(e.campaignId) && e.displayGroupIds.includes(groupId),
  );
};

async function runAll(maxRuns = 80) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
}

async function prepare(screenId: string, clientId: string, name: string): Promise<Screen> {
  await b.handle.db.update(screens).set({ clientId: null, restaurantId: null }).where(eq(screens.id, screenId));
  const { job: j } = await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runAll();
  const done = await job(j.id);
  expect(done.status, done.error ?? "").toBe("succeeded");
  return (await b.handle.db.select().from(screens).where(eq(screens.id, screenId)))[0]!;
}

async function makeMedia(name: string, clientId: string): Promise<Media> {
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

const form = (mediaIds: string[], screenIds: string[], name = "Happy hour"): CampaignFormInput =>
  ({
    name,
    frequency: "daily",
    allDay: false,
    startTime: "17:00",
    endTime: "19:00",
    startDate: "2026-12-01",
    endDate: "2026-12-31",
    mode: "replace",
    mediaIds,
    screenIds,
  }) as CampaignFormInput;

async function createAndSync(mediaIds: string[], screenIds: string[], ctx: AccessContext = b.ctx.a, name?: string) {
  const { campaign, job: j } = await createCampaign(ctx, form(mediaIds, screenIds, name), { data, now: NOW });
  await runAll();
  const done = await job(j.id);
  expect(done.status, done.error ?? "").toBe("succeeded");
  return campaign;
}

async function resync(campaignId: string, clientId: string = b.ids.A) {
  const [j] = await b.handle.db
    .insert(jobs)
    .values({ type: "sync_campaign", clientId, createdByRole: "system", payload: { campaignId, syncRequests: 0 } })
    .returning();
  await runAll();
  return job(j!.id);
}

async function runService(p: Promise<{ job: { id: string } }>) {
  const { job: j } = await p;
  await runAll();
  return job(j.id);
}

/** Valeur brute (texte JSON) écrite telle quelle dans la colonne jsonb, sans passer par Drizzle. */
const setRawJson = (campaignId: string, json: string) =>
  b.handle.db.execute(sql`UPDATE campaigns SET xibo_previous_campaigns = ${json}::jsonb WHERE id = ${campaignId}`);

/**
 * Espion unique de GET /campaign (un 2e `vi.spyOn` réutiliserait le même espion :
 * tout passe donc par ici) : note les filtres envoyés et, si `noFolder`, retire
 * `folderId` des lignes (Xibo qui ne le renverrait jamais).
 */
function spyCampaigns(noFolder: boolean) {
  const filters: { name?: unknown; campaignId?: unknown }[] = [];
  const listCampaigns = b.xibo.listCampaigns.bind(b.xibo);
  vi.spyOn(b.xibo, "listCampaigns").mockImplementation(async (f) => {
    filters.push({ ...(f ?? {}) });
    return (await listCampaigns(f)).map((x) => {
      if (!noFolder) return x;
      const copy = { ...x };
      delete copy.folderId;
      return copy;
    });
  });
  return filters;
}
const campaignsWithoutFolder = () => spyCampaigns(true);
const recordCampaignLookups = () => spyCampaigns(false);
/** Jamais de GET /campaign sans filtre, ni avec un numéro qui ne soit pas un entier positif sûr. */
const unsafeFilters = (filters: { name?: unknown; campaignId?: unknown }[]) =>
  filters.filter(({ name, campaignId }) =>
    campaignId === undefined ? !(typeof name === "string" && name !== "") : !(Number.isSafeInteger(campaignId) && (campaignId as number) > 0),
  );

let s1: Screen;
let s3: Screen;
let s2: Screen;
beforeEach(async () => {
  s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
  s3 = await prepare(b.ids.screen3, b.ids.A, "Caisse");
  s2 = await prepare(b.ids.screen2, b.ids.B, "Comptoir B");
});
const g = (s: Screen) => s.xiboDisplayGroupId!;

/** Campagnes A (écran 1) et B (écran 2) synchronisées ; état de B figé pour vérifier qu'il n'est jamais touché. */
async function twoClients() {
  const mA = await makeMedia("Café", b.ids.A);
  const mB = await makeMedia("Bière", b.ids.B);
  const ca = await createAndSync([mA.id], [s1.id]);
  const cb = await createAndSync([mB.id], [s2.id], b.ctx.b);
  const rb = (await campaignRow(cb.id))!.xiboCampaignId!;
  const bCampaign = structuredClone(b.mock.state.campaigns.get(rb)!);
  const bEvents = structuredClone(eventsOnXiboCampaign(rb));
  expect(bEvents).toHaveLength(1);
  const checkB = (from: number) => {
    expect(b.mock.state.campaigns.get(rb)).toEqual(bCampaign);
    expect(eventsOnXiboCampaign(rb)).toEqual(bEvents);
    expect(writesOn(from, rb)).toEqual([]);
    for (const e of bEvents) expect(writesOn(from, e.eventId).filter((w) => w.includes("/schedule"))).toEqual([]);
  };
  return { ca, cb, rb, mA, mB, checkB };
}

/** Synchro, pause, suppression de A avec la même valeur brute remise avant chaque tâche : tout réussit au 1er passage. */
async function syncPauseDelete(caId: string, put: () => Promise<unknown>) {
  await put();
  const synced = await resync(caId);
  expect(synced.status, logsText()).toBe("succeeded");
  expect(synced.attempts).toBe(0);
  expect((await campaignRow(caId))!.xiboPreviousCampaigns).toEqual([]);
  expect(campaignEventsOn(caId, g(s1))).toHaveLength(1);

  await put();
  const paused = await runService(pauseCampaign(b.ctx.a, caId, { data }));
  expect(paused.status, logsText()).toBe("succeeded");
  expect(paused.attempts).toBe(0);
  expect(campaignEventsOn(caId, g(s1))).toEqual([]);

  await put();
  const deleted = await runService(deleteCampaign(b.ctx.a, caId, { data }));
  expect(deleted.status, logsText()).toBe("succeeded");
  expect(deleted.attempts).toBe(0);
  expect(await campaignRow(caId)).toBeUndefined();
  expect(xiboCampaignsOf(caId)).toEqual([]);
}

// =====================================================================================

describe("QA T31 tour 2 — valeurs JSON hostiles écrites directement en SQL", () => {
  // `discarded` : la valeur entière ou toutes ses entrées sont écartées (ligne au journal).
  it.each<[string, (rb: number) => string]>([
    ["jsonb null (pas SQL NULL)", () => "null"],
    ["nombre seul (le numéro de B)", (rb) => `${rb}`],
    ["booléen true", () => "true"],
    ["objet au lieu d'une liste, avec les bonnes clés", (rb) => JSON.stringify({ xiboCampaignId: rb, name: "x" })],
    ["numéro 1e400 (Infinity une fois relu)", () => `[{"xiboCampaignId": 1e400, "name": "x"}]`],
    ["numéro 2^53+1 (arrondi à 2^53)", () => `[{"xiboCampaignId": 9007199254740993, "name": "x"}]`],
    ["numéro 1e21", () => `[{"xiboCampaignId": 1e21, "name": "x"}]`],
    ["numéro -0", () => `[{"xiboCampaignId": -0, "name": "x"}]`],
    ["numéro -1 en texte", () => `[{"xiboCampaignId": "-1", "name": "x"}]`],
    ["numéro texte vide", () => `[{"xiboCampaignId": "", "name": "x"}]`],
    ["numéro texte avec espace final", (rb) => `[{"xiboCampaignId": "${rb} ", "name": "x"}]`],
    ["numéro texte hexadécimal", () => `[{"xiboCampaignId": "0x10", "name": "x"}]`],
    ["numéro texte exponentiel", () => `[{"xiboCampaignId": "1e3", "name": "x"}]`],
    ["numéro dans un objet imbriqué", (rb) => `[{"xiboCampaignId": {"value": ${rb}}, "name": "x"}]`],
    ["numéro dans une liste", (rb) => `[{"xiboCampaignId": [${rb}], "name": "x"}]`],
    ["entrée liste [numéro, nom]", (rb) => `[[${rb}, "x"]]`],
    ["entrée sous une clé __proto__", (rb) => `[{"__proto__": {"xiboCampaignId": ${rb}, "name": "x"}}]`],
    ["mauvaise casse de clé", (rb) => `[{"XiboCampaignId": ${rb}, "name": "x"}]`],
    ["clé en snake_case", (rb) => `[{"xibo_campaign_id": ${rb}, "name": "x"}]`],
  ])("%s : synchro, pause et suppression réussies au 1er passage, rien d'illisible envoyé à Xibo, B jamais touché", async (_t, json) => {
    const { ca, cb, rb, checkB } = await twoClients();
    const filters = recordCampaignLookups();
    const from = mark();
    await syncPauseDelete(ca.id, () => setRawJson(ca.id, json(rb)));
    expect(warned("campagnes Xibo précédentes enregistrées en base")).toBe(true);
    expect(unsafeFilters(filters)).toEqual([]);
    // Valeur écartée : le numéro de B n'est jamais relu ni touché.
    expect(filters.filter((f) => f.campaignId === rb)).toEqual([]);
    checkB(from);
    expect((await campaignRow(cb.id))!.xiboCampaignId).toBe(rb);
    expect(programErrors()).toEqual([]);
  });

  // Drizzle relit une valeur jsonb de type texte en la décodant une 2e fois
  // (`JSON.parse`) : une liste doublement encodée redevient une vraie liste. Son
  // entrée (numéro de B) est alors traitée comme une précédente ordinaire :
  // relue, « pas à nous », jamais touchée.
  it("JSON doublement encodé (texte qui contient la liste avec le numéro de B) : relu comme une liste, « pas à nous », B jamais touché", async () => {
    const { ca, rb, checkB } = await twoClients();
    const filters = recordCampaignLookups();
    const from = mark();
    const json = JSON.stringify(JSON.stringify([{ xiboCampaignId: rb, name: `${campaignObjectPrefix(ca.id)}0000000000` }]));
    await syncPauseDelete(ca.id, () => setRawJson(ca.id, json));
    expect(warned(`campagne Xibo n° ${rb} enregistrée en base`, "pas à nous")).toBe(true);
    expect(unsafeFilters(filters)).toEqual([]);
    checkB(from);
    expect(programErrors()).toEqual([]);
  });

  it("liste propre (entrée valide de A) : aucune ligne « illisible » au journal", async () => {
    const { ca, rb, checkB } = await twoClients();
    const from = mark();
    const name = `${campaignObjectPrefix(ca.id)}0000000000`;
    await syncPauseDelete(ca.id, () => setRawJson(ca.id, JSON.stringify([{ xiboCampaignId: 999999, name }])));
    expect(warned("campagnes Xibo précédentes enregistrées en base")).toBe(false);
    expect(warned("campagne Xibo n° 999999 enregistrée en base", "introuvable")).toBe(true);
    checkB(from);
    expect(rb).not.toBe(999999);
  });

  it("très grand numéro encore lisible (2^53-1) : relu une fois par son numéro, introuvable, jamais touché ni envoyé dans une écriture", async () => {
    const { ca, checkB } = await twoClients();
    const filters = recordCampaignLookups();
    const from = mark();
    const big = Number.MAX_SAFE_INTEGER;
    await syncPauseDelete(ca.id, () => setRawJson(ca.id, `[{"xiboCampaignId": ${big}, "name": "x"}]`));
    expect(filters.some((f) => f.campaignId === big)).toBe(true);
    expect(since(from).filter((r) => r.method !== "GET" && r.path.includes(String(big)))).toEqual([]);
    expect(warned(`campagne Xibo n° ${big} enregistrée en base`, "introuvable")).toBe(true);
    checkB(from);
    expect(programErrors()).toEqual([]);
  });
});

// =====================================================================================

describe("QA T31 tour 2 — numéro de la campagne Xibo de B sous une forme normalisée, nom forgé", () => {
  const forms: [string, (rb: number) => string][] = [
    ["« 000n » en texte", (rb) => `"000${rb}"`],
    ["n.0", (rb) => `${rb}.0`],
    ["ne0", (rb) => `${rb}e0`],
    ["texte « n »", (rb) => `"${rb}"`],
  ];
  const names: [string, (caId: string, bName: string, cbId: string) => string][] = [
    ["nom exact attendu chez A", (caId, bName, cbId) => bName.replace(campaignObjectPrefix(cbId), campaignObjectPrefix(caId))],
    ["vrai nom de la campagne Xibo de B", (_caId, bName) => bName],
  ];
  const cases = [false, true].flatMap((noFolder) =>
    forms.flatMap(([f, num]) => names.map(([n, name]) => [`${noFolder ? "sans dossier" : "dossier renvoyé"}, ${f}, ${n}`, noFolder, num, name] as const)),
  );

  it.each(cases)("%s : relu, « pas à nous », jamais touché ; synchro, pause et suppression de A réussissent", async (_t, noFolder, num, name) => {
    const { ca, cb, rb, checkB } = await twoClients();
    const filters = spyCampaigns(noFolder);
    const bName = b.mock.state.campaigns.get(rb)!.name!;
    const json = `[{"xiboCampaignId": ${num(rb)}, "name": ${JSON.stringify(name(ca.id, bName, cb.id))}}]`;
    const from = mark();
    await syncPauseDelete(ca.id, () => setRawJson(ca.id, json));
    checkB(from);
    expect(warned(`campagne Xibo n° ${rb}`, "pas à nous")).toBe(true);
    // Le numéro relu est toujours un nombre (normalisé), jamais le texte brut.
    expect(filters.filter((f) => f.campaignId !== undefined && typeof f.campaignId !== "number")).toEqual([]);
    expect(unsafeFilters(filters)).toEqual([]);
    expect(warned("campagnes Xibo précédentes enregistrées en base")).toBe(false);
    expect(programErrors()).toEqual([]);
  });
});

// =====================================================================================

describe("QA T31 tour 2 — doublons dans la liste des précédentes", () => {
  it("le numéro de B 40 fois (nombre, texte, « 0n », n.0) : pas plus de relectures qu'avec une seule entrée ; B jamais touché", async () => {
    const { ca, rb, checkB } = await twoClients();
    const filters = campaignsWithoutFolder();
    const from = mark();

    await setRawJson(ca.id, JSON.stringify([{ xiboCampaignId: rb, name: "x" }]));
    expect((await resync(ca.id)).status).toBe("succeeded");
    const once = filters.filter((f) => f.campaignId === rb).length;
    expect(once).toBeGreaterThanOrEqual(1);

    filters.length = 0;
    const many = Array.from({ length: 10 }, () => [`${rb}`, `"${rb}"`, `"0${rb}"`, `${rb}.0`])
      .flat()
      .map((n) => `{"xiboCampaignId": ${n}, "name": "x"}`);
    await setRawJson(ca.id, `[${many.join(",")}]`);
    const j = await resync(ca.id);
    expect(j.status, logsText()).toBe("succeeded");
    expect(j.attempts).toBe(0);
    expect(filters.filter((f) => f.campaignId === rb).length).toBe(once);
    expect((await campaignRow(ca.id))!.xiboPreviousCampaigns).toEqual([]);
    checkB(from);
  });

  it("une précédente légitime de A en double (nombre + texte), Xibo sans dossier : retirée une seule fois, liste vidée", async () => {
    campaignsWithoutFolder();
    const m1 = await makeMedia("Café", b.ids.A);
    const m2 = await makeMedia("Thé", b.ids.A);
    const campaign = await createAndSync([m1.id], [s1.id]);
    const old = (await campaignRow(campaign.id))!.xiboCampaignId!;
    const oldName = b.mock.state.campaigns.get(old)!.name!;
    b.mock.control({ type: "http", path: `/api/campaign/${old}`, method: "DELETE", status: 500, times: 1 });
    const { job: j } = await updateCampaign(b.ctx.a, campaign.id, form([m2.id], [s1.id]), { data, now: NOW });
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    expect((await job(j.id)).status).toBe("pending");
    await setRawJson(
      campaign.id,
      JSON.stringify([
        { xiboCampaignId: old, name: oldName },
        { xiboCampaignId: String(old), name: oldName },
        { xiboCampaignId: old, name: null },
      ]),
    );
    const from = mark();
    await runAll();
    const done = await job(j.id);
    expect(done.status, logsText()).toBe("succeeded");
    expect(b.mock.state.campaigns.has(old)).toBe(false);
    expect(since(from).filter((r) => r.method === "DELETE" && r.path === `/api/campaign/${old}`)).toHaveLength(1);
    expect((await campaignRow(campaign.id))!.xiboPreviousCampaigns).toEqual([]);
    expect(campaignEventsOn(campaign.id, g(s1))).toHaveLength(1);
  });
});

// =====================================================================================

describe("QA T31 tour 2 — précédente qui désigne un autre objet du MÊME client A", () => {
  it.each([
    ["dossier renvoyé", false],
    ["sans dossier", true],
  ])("campagne Xibo d'une AUTRE campagne de A (vrai nom, puis nom forgé au préfixe de la 1re) — %s : jamais touchée", async (_t, noFolder) => {
    const m1 = await makeMedia("Café", b.ids.A);
    const m2 = await makeMedia("Thé", b.ids.A);
    const c1 = await createAndSync([m1.id], [s1.id], b.ctx.a, "Matin");
    const c2 = await createAndSync([m2.id], [s3.id], b.ctx.a, "Soir");
    const x2 = (await campaignRow(c2.id))!.xiboCampaignId!;
    const x2Name = b.mock.state.campaigns.get(x2)!.name!;
    const x2Before = structuredClone(b.mock.state.campaigns.get(x2)!);
    const x2Events = structuredClone(eventsOnXiboCampaign(x2));
    expect(x2Events).toHaveLength(1);
    if (noFolder) campaignsWithoutFolder();
    const from = mark();
    let forged = false;
    await syncPauseDelete(c1.id, () => {
      const name = forged ? x2Name.replace(campaignObjectPrefix(c2.id), campaignObjectPrefix(c1.id)) : x2Name;
      forged = !forged;
      return setRawJson(c1.id, JSON.stringify([{ xiboCampaignId: x2, name }]));
    });
    expect(b.mock.state.campaigns.get(x2)).toEqual(x2Before);
    expect(eventsOnXiboCampaign(x2)).toEqual(x2Events);
    expect(writesOn(from, x2)).toEqual([]);
    expect((await campaignRow(c2.id))!.status).toBe("active");
    expect(campaignEventsOn(c2.id, g(s3))).toHaveLength(1);
  });

  it.each([
    ["dossier renvoyé", false],
    ["sans dossier", true],
  ])("campagne propre au layout « toujours » de l'écran 1 de A dans les précédentes (%s) : l'écran garde sa liste habituelle", async (_t, noFolder) => {
    const m1 = await makeMedia("Café", b.ids.A);
    const c1 = await createAndSync([m1.id], [s1.id]);
    const always = [...b.mock.state.events.values()].find(
      (e) => e.eventTypeId === XIBO_EVENT_TYPE.layout && e.displayGroupIds.length === 1 && e.displayGroupIds[0] === g(s1),
    )!;
    expect(always).toBeDefined();
    const layoutCampaign = always.campaignId!;
    const lcBefore = structuredClone(b.mock.state.campaigns.get(layoutCampaign)!);
    const lcName = lcBefore.name ?? "x";
    if (noFolder) campaignsWithoutFolder();
    const from = mark();
    await syncPauseDelete(c1.id, () => setRawJson(c1.id, JSON.stringify([{ xiboCampaignId: layoutCampaign, name: lcName }])));
    expect(b.mock.state.campaigns.get(layoutCampaign)).toEqual(lcBefore);
    expect(b.mock.state.events.get(always.eventId)).toEqual(always);
    expect(writesOn(from, layoutCampaign)).toEqual([]);
    expect(writesOn(from, always.eventId)).toEqual([]);
  });
});

// =====================================================================================

describe("QA T31 tour 2 — Xibo simulé en panne pendant le ménage, liste hostile", () => {
  /** A a changé de designs ; la suppression de son ancienne campagne Xibo a échoué ; la liste est ensuite salie (dont le numéro de B). */
  async function staleWithHostileList(noFolder: boolean) {
    const t = await twoClients();
    if (noFolder) campaignsWithoutFolder();
    const m2 = await makeMedia("Thé", b.ids.A);
    const old = (await campaignRow(t.ca.id))!.xiboCampaignId!;
    const oldName = b.mock.state.campaigns.get(old)!.name!;
    b.mock.control({ type: "http", path: `/api/campaign/${old}`, method: "DELETE", status: 500, times: 1 });
    const { job: j } = await updateCampaign(b.ctx.a, t.ca.id, form([m2.id], [s1.id]), { data, now: NOW });
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    expect((await job(j.id)).status).toBe("pending");
    const hostile = `[null, "x", {"xiboCampaignId": 1.5}, {"xiboCampaignId": ${t.rb}, "name": ${JSON.stringify(
      `${campaignObjectPrefix(t.ca.id)}0000000000`,
    )}}, {"xiboCampaignId": "${old}", "name": ${JSON.stringify(oldName)}}, {"xiboCampaignId": 1e400}]`;
    await setRawJson(t.ca.id, hostile);
    return { ...t, old, jobId: j.id, hostile };
  }

  it.each<[string, Record<string, unknown>, boolean]>([
    ["DELETE de l'ancienne en erreur 500 (dossier renvoyé)", { status: 500 }, false],
    ["DELETE de l'ancienne en erreur 500 (sans dossier)", { status: 500 }, true],
    ["DELETE de l'ancienne : connexion coupée après exécution (résultat incertain)", { network: true, afterHandler: true }, true],
    ["DELETE de l'ancienne : délai plus long que l'attente du client", { delayMs: 1500 }, false],
  ])("%s : nouvel essai, l'ancienne retirée, liste vidée, B jamais touché", async (_t, fault, noFolder) => {
    const { ca, old, jobId, checkB } = await staleWithHostileList(noFolder);
    b.mock.control({ type: "http", path: `/api/campaign/${old}`, method: "DELETE", times: 1, ...fault });
    const from = mark();
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBe(true);
    const mid = await job(jobId);
    expect(["pending", "succeeded"]).toContain(mid.status);
    if (mid.status === "pending") {
      // Échec avant l'oubli : la liste n'est pas vidée (l'ancienne reste à retirer).
      expect(readIds((await campaignRow(ca.id))!.xiboPreviousCampaigns)).toContain(old);
    }
    await runAll();
    const done = await job(jobId);
    expect(done.status, logsText()).toBe("succeeded");
    expect(b.mock.state.campaigns.has(old)).toBe(false);
    expect((await campaignRow(ca.id))!.xiboPreviousCampaigns).toEqual([]);
    expect(xiboCampaignsOf(ca.id)).toHaveLength(1);
    expect(campaignEventsOn(ca.id, g(s1))).toHaveLength(1);
    checkB(from);
    expect(programErrors()).toEqual([]);
  });

  it("relecture du numéro de B (GET /campaign?campaignId=) en erreur 500 pendant la SUPPRESSION de A : nouvel essai, réussite, B jamais touché", async () => {
    const { ca, rb, checkB } = await twoClients();
    await setRawJson(ca.id, `[{"xiboCampaignId": "${rb}", "name": "x"}, null]`);
    const listCampaigns = b.xibo.listCampaigns.bind(b.xibo);
    let failures = 0;
    vi.spyOn(b.xibo, "listCampaigns").mockImplementation(async (f) => {
      if (f?.campaignId === rb && failures++ === 0) {
        b.mock.control({ type: "http", path: "/api/campaign", method: "GET", status: 500, times: 1 });
      }
      return listCampaigns(f);
    });
    const from = mark();
    const { job: j } = await deleteCampaign(b.ctx.a, ca.id, { data });
    await runAll();
    const done = await job(j.id);
    expect(done.status, logsText()).toBe("succeeded");
    expect(done.attempts).toBe(1);
    expect(await campaignRow(ca.id)).toBeUndefined();
    expect(xiboCampaignsOf(ca.id)).toEqual([]);
    checkB(from);
  });

  it("token expiré juste avant la synchro de A (liste hostile) : nouveau token, réussite, liste vidée, B jamais touché", async () => {
    const { ca, old, jobId, checkB } = await staleWithHostileList(true);
    b.mock.control({ type: "expireTokens" });
    const from = mark();
    await runAll();
    const done = await job(jobId);
    expect(done.status, logsText()).toBe("succeeded");
    expect(b.mock.state.campaigns.has(old)).toBe(false);
    expect((await campaignRow(ca.id))!.xiboPreviousCampaigns).toEqual([]);
    checkB(from);
  });

  it("panne durable sur le DELETE de l'ancienne : la tâche finit en échec propre, la liste garde l'ancienne (jamais oubliée), B jamais touché, puis tout se répare", async () => {
    const { ca, old, jobId, checkB } = await staleWithHostileList(false);
    b.mock.control({ type: "http", path: `/api/campaign/${old}`, method: "DELETE", status: 500 });
    const from = mark();
    await runAll(30);
    const failed = await job(jobId);
    expect(failed.status).toBe("failed");
    expect(readIds((await campaignRow(ca.id))!.xiboPreviousCampaigns)).toContain(old);
    expect(b.mock.state.campaigns.has(old)).toBe(true);
    // Le passage actuel reste à l'écran.
    expect(campaignEventsOn(ca.id, g(s1)).map((e) => e.campaignId)).not.toContain(old);
    expect(campaignEventsOn(ca.id, g(s1))).toHaveLength(1);
    checkB(from);

    b.mock.clearFaults();
    const again = await resync(ca.id);
    expect(again.status, logsText()).toBe("succeeded");
    expect(b.mock.state.campaigns.has(old)).toBe(false);
    expect((await campaignRow(ca.id))!.xiboPreviousCampaigns).toEqual([]);
    checkB(from);
  });
});

/** Numéros (normalisés) d'une valeur de colonne, pour les assertions seulement. */
function readIds(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((e: unknown) => {
    const id = typeof e === "object" && e !== null ? (e as { xiboCampaignId?: unknown }).xiboCampaignId : undefined;
    const n = typeof id === "number" ? id : typeof id === "string" && /^[0-9]+$/.test(id) ? Number(id) : NaN;
    return Number.isSafeInteger(n) && n > 0 ? [n] : [];
  });
}

// =====================================================================================

describe("QA T31 tour 2 — pause, reprise et copie avec une liste mal formée", () => {
  it("pause avec liste hostile : réussit (liste non réparée, rien de bloqué) ; la reprise réussit, reprogramme et répare la liste", async () => {
    const { ca, rb, checkB } = await twoClients();
    const from = mark();
    const hostile = `{"oops": [${rb}]}`;
    await setRawJson(ca.id, hostile);
    const paused = await runService(pauseCampaign(b.ctx.a, ca.id, { data }));
    expect(paused.status, logsText()).toBe("succeeded");
    expect(campaignEventsOn(ca.id, g(s1))).toEqual([]);
    // Deuxième pause (double clic, relance) : toujours rien de bloqué.
    const pausedAgain = await resync(ca.id);
    expect(pausedAgain.status, logsText()).toBe("succeeded");

    const resumed = await runService(resumeCampaign(b.ctx.a, ca.id, { data, now: NOW }));
    expect(resumed.status, logsText()).toBe("succeeded");
    expect(resumed.attempts).toBe(0);
    expect(campaignEventsOn(ca.id, g(s1))).toHaveLength(1);
    expect((await campaignRow(ca.id))!.xiboPreviousCampaigns).toEqual([]);
    checkB(from);
  });

  it.each([
    ["jsonb null", "null"],
    ["objet", `{"a": 1}`],
    ["liste d'entrées illisibles", `[null, 1.5, "x", [1]]`],
  ])("copie d'une campagne dont la liste est %s : la copie est créée avec une liste vide, sans numéro Xibo", async (_t, json) => {
    const { ca } = await twoClients();
    await setRawJson(ca.id, json);
    const copy = await duplicateCampaign(b.ctx.a, ca.id, { data });
    const row = (await campaignRow(copy.id))!;
    expect(row.xiboPreviousCampaigns).toEqual([]);
    expect(row.xiboCampaignId).toBeNull();
  });
});

// =====================================================================================

describe("QA T31 tour 2 — parcours campagne complet contre le Xibo simulé (non-régression)", () => {
  it.each([
    ["dossier renvoyé", false],
    ["sans dossier", true],
  ])("%s, liste hostile au départ : créer, modifier (designs + écran), pause, reprise, retour aux anciens designs, suppression — B intact", async (_t, noFolder) => {
    const { ca, rb, mA, checkB } = await twoClients();
    const mA2 = await makeMedia("Thé", b.ids.A);
    if (noFolder) campaignsWithoutFolder();
    const from = mark();
    const x1 = (await campaignRow(ca.id))!.xiboCampaignId!;
    await setRawJson(ca.id, `[{"xiboCampaignId": ${rb}, "name": null}, "x", {"xiboCampaignId": 0}]`);

    // Modifier : nouveaux designs + 2e écran.
    const changed = await runService(updateCampaign(b.ctx.a, ca.id, form([mA2.id], [s1.id, s3.id]), { data, now: NOW }));
    expect(changed.status, logsText()).toBe("succeeded");
    const x2 = (await campaignRow(ca.id))!.xiboCampaignId!;
    expect(x2).not.toBe(x1);
    expect(b.mock.state.campaigns.has(x1)).toBe(false);
    expect((await campaignRow(ca.id))!.xiboPreviousCampaigns).toEqual([]);
    for (const s of [s1, s3]) expect(campaignEventsOn(ca.id, g(s)).map((e) => e.campaignId)).toEqual([x2]);
    checkB(from);

    // Pause.
    const paused = await runService(pauseCampaign(b.ctx.a, ca.id, { data }));
    expect(paused.status, logsText()).toBe("succeeded");
    for (const s of [s1, s3]) expect(campaignEventsOn(ca.id, g(s))).toEqual([]);
    expect(b.mock.state.campaigns.has(x2)).toBe(true);
    checkB(from);

    // Reprise.
    const resumed = await runService(resumeCampaign(b.ctx.a, ca.id, { data, now: NOW }));
    expect(resumed.status, logsText()).toBe("succeeded");
    for (const s of [s1, s3]) expect(campaignEventsOn(ca.id, g(s)).map((e) => e.campaignId)).toEqual([x2]);
    checkB(from);

    // Retour aux anciens designs, un seul écran.
    const back = await runService(updateCampaign(b.ctx.a, ca.id, form([mA.id], [s1.id]), { data, now: NOW }));
    expect(back.status, logsText()).toBe("succeeded");
    const x3 = (await campaignRow(ca.id))!.xiboCampaignId!;
    expect(xiboCampaignsOf(ca.id).map((x) => x.campaignId)).toEqual([x3]);
    expect(campaignEventsOn(ca.id, g(s1)).map((e) => e.campaignId)).toEqual([x3]);
    expect(campaignEventsOn(ca.id, g(s3))).toEqual([]);
    expect((await campaignRow(ca.id))!.xiboPreviousCampaigns).toEqual([]);
    checkB(from);

    // Suppression.
    const deleted = await runService(deleteCampaign(b.ctx.a, ca.id, { data }));
    expect(deleted.status, logsText()).toBe("succeeded");
    expect(await campaignRow(ca.id)).toBeUndefined();
    expect(xiboCampaignsOf(ca.id)).toEqual([]);
    for (const s of [s1, s3]) expect(campaignEventsOn(ca.id, g(s))).toEqual([]);
    checkB(from);
    expect(programErrors()).toEqual([]);
  });

  it("garde : B ne peut ni modifier ni reprendre la campagne de A ; A ne peut pas toucher celle de B", async () => {
    const { ca, cb, mB, mA } = await twoClients();
    await runService(pauseCampaign(b.ctx.a, ca.id, { data }));
    const before = await campaignRow(ca.id);
    await expect(updateCampaign(b.ctx.b, ca.id, form([mB.id], [s2.id]), { data, now: NOW })).rejects.toThrow();
    await expect(resumeCampaign(b.ctx.b, ca.id, { data, now: NOW })).rejects.toThrow();
    await expect(duplicateCampaign(b.ctx.b, ca.id, { data })).rejects.toThrow();
    await expect(updateCampaign(b.ctx.a, cb.id, form([mA.id], [s1.id]), { data, now: NOW })).rejects.toThrow();
    await expect(pauseCampaign(b.ctx.a, cb.id, { data })).rejects.toThrow();
    await expect(deleteCampaign(b.ctx.a, cb.id, { data })).rejects.toThrow();
    expect(await campaignRow(ca.id)).toEqual(before);
    expect((await campaignRow(cb.id))!.status).toBe("active");
    expect((await campaignRow(cb.id))!.deletingAt).toBeNull();
  });
});
