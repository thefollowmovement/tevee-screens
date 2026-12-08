// QA T31d (tour 2) — `logText` / `clip` du journal du worker (`src/worker/jobs/campaign.ts`)
// à travers les VRAIS chemins du worker : ménage des passages non enregistrés
// (`removeUnrecordedEvents`), passages enregistrés (`ownRecordedEvents`) et
// liste des campagnes Xibo par préfixe (`allXiboCampaignIds`, par HTTP contre
// le Xibo simulé).
//
// `logText` et `clip` ne sont pas exportés : les valeurs impossibles en JSON
// (Proxy, Symbol, BigInt, getter qui lève, `toJSON`) sont injectées en
// remplaçant la réponse de `listScheduleEvents` du client Xibo (même procédé
// que la QA du tour 1) ; les textes passent aussi par HTTP (Xibo simulé).
//
// À chaque fois : la tâche réussit du premier coup (aucune erreur), la
// décision est celle des règles T31b/T31c/T31d (jamais touché / retiré /
// réécrit / oublié), UNE ligne de journal pour ce passage, sans saut de ligne
// ni caractère de contrôle ni moitié d'émoji, longueur bornée, et rien de
// nouveau côté commerçant (pas d'alerte, pas d'erreur de tâche).
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockEvent } from "../../mock-xibo/state";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { createCampaign, updateCampaign, type CampaignFormInput } from "@/server/campaigns/service";
import { alerts, campaignXiboEvents, campaigns, jobs, media, screens } from "@/server/db/schema";
import { assignScreen } from "@/server/screens/assignment";
import { XIBO_EVENT_TYPE, type XiboClient, type XiboScheduleEvent } from "@/server/xibo";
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
type Row = Record<string, unknown>;

/** Ce qui casserait une ligne de journal : contrôles (C0, DEL, C1), séparateurs Unicode, moitiés d'émoji. */
const LINE_BREAKERS = /[\p{Cc}\u2028\u2029\p{Cs}]/u;
/** Borne large d'une ligne du worker : préfixe + au plus 3 valeurs de 101 unités. */
const MAX_LINE = 700;

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const rowsOf = (campaignId: string) =>
  b.handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, campaignId));
const xiboCampaignOf = async (id: string) =>
  (await b.handle.db.select().from(campaigns).where(eq(campaigns.id, id)))[0]!.xiboCampaignId!;
const alertCount = async () => (await b.handle.db.select().from(alerts)).length;

const mark = () => b.mock.requests().length;
const since = (from: number) => b.mock.requests().slice(from);
const scheduleWritesOn = (from: number, eventId: number) =>
  since(from)
    .filter((r) => r.method !== "GET" && r.path === `/api/schedule/${eventId}`)
    .map((r) => `${r.method} ${r.path}`);
const typeWarnings = (eventId: number) =>
  b.logs.filter((l) => l.level === "warn" && l.message.includes(`événement Xibo n° ${eventId} `) && l.message.includes("eventTypeId")).map((l) => l.message);
const recordedWarnings = (eventId: number) =>
  b.logs.filter((l) => l.level === "warn" && l.message.includes(`événement Xibo n° ${eventId} enregistré en base`)).map((l) => l.message);

/** Une ligne de journal sûre : d'un seul tenant, sans contrôle ni demi-émoji, bornée. */
function expectSafeLine(line: string | undefined) {
  expect(line).toBeDefined();
  expect(line!, JSON.stringify(line!.slice(0, 300))).not.toMatch(LINE_BREAKERS);
  expect(line!.length).toBeLessThan(MAX_LINE);
}
/** Toutes les lignes de la tâche de campagne : sûres (pas seulement celle visée). */
function expectAllCampaignLinesSafe() {
  for (const l of b.logs.filter((x) => x.message.includes("(sync_campaign)"))) expectSafeLine(l.message);
}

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

const form = (mediaIds: string[], screenIds: string[], patch: Partial<CampaignFormInput> = {}): CampaignFormInput =>
  ({
    name: "Happy hour",
    frequency: "daily",
    allDay: false,
    startTime: "17:00",
    endTime: "19:00",
    startDate: "2026-12-01",
    endDate: "2026-12-31",
    mode: "replace",
    mediaIds,
    screenIds,
    ...patch,
  }) as CampaignFormInput;

function addMockEvent(over: Partial<MockEvent> & { displayGroupIds: number[] }): MockEvent {
  const s = b.mock.state;
  const e: MockEvent = {
    eventId: nextId(s, "event"),
    eventTypeId: XIBO_EVENT_TYPE.campaign,
    campaignId: null,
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
    ...over,
  };
  s.events.set(e.eventId, e);
  return e;
}

function withType(e: Row, value: unknown): Row {
  const copy: Row = { ...e };
  if (value === undefined) delete copy.eventTypeId;
  else copy.eventTypeId = value;
  return copy;
}

function rewriteSchedule(change: (e: Row) => Row[]) {
  const listEvents = b.xibo.listScheduleEvents.bind(b.xibo);
  vi.spyOn(b.xibo, "listScheduleEvents").mockImplementation(async (f: Parameters<XiboClient["listScheduleEvents"]>[0]) => {
    return (await listEvents(f)).flatMap((e) => change(e as unknown as Row)) as unknown as XiboScheduleEvent[];
  });
}
const onlyEvent = (eventId: number, rows: (e: Row) => Row[]) => (e: Row) => (Number(e.eventId) === eventId ? rows(e) : [e]);

let s1: Screen;
beforeEach(async () => {
  s1 = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
  await prepare(b.ids.screen3, b.ids.A, "Caisse");
  await prepare(b.ids.screen2, b.ids.B, "Comptoir B");
});
const g = (s: Screen) => s.xiboDisplayGroupId!;

async function createAndSync(screenIds: string[]) {
  const { campaign, job: j } = await createCampaign(b.ctx.a, form([(await makeMedia("Café", b.ids.A)).id], screenIds), { data, now: NOW });
  await runAll();
  const done = await job(j.id);
  expect(done.status, done.error ?? "").toBe("succeeded");
  return campaign;
}

/** Nouvelle synchro de la campagne ; la tâche doit réussir du PREMIER coup, sans rien côté commerçant. */
async function resync(campaignId: string, patch: Partial<CampaignFormInput> = {}) {
  const alertsBefore = await alertCount();
  const { job: j } = await updateCampaign(b.ctx.a, campaignId, form(await data.campaigns.listMedia(b.ctx.a, campaignId), [s1.id], patch), {
    data,
    now: NOW,
  });
  await runAll();
  const done = await job(j.id);
  expect(done.status, done.error ?? "").toBe("succeeded");
  expect(done.error).toBeNull();
  expect(done.attempts).toBe(0); // `attempts` compte les échecs : aucun réessai
  expect(await alertCount()).toBe(alertsBefore);
  return done;
}

/** Campagne de A sur l'écran 1 + passage NON enregistré de notre campagne Xibo sur l'écran 1. */
async function strayOfA() {
  const ca = await createAndSync([s1.id]);
  const xc = await xiboCampaignOf(ca.id);
  const extra = addMockEvent({ campaignId: xc, displayGroupIds: [g(s1)] });
  return { ca, xc, extra, before: structuredClone(extra) };
}

/**
 * Ménage : passage non enregistré au même numéro en 2 lignes, la 1re à nous au
 * type illisible (`null`), la 2e avec une campagne Xibo = `value`. Règle T31c :
 * une ligne pas à nous → jamais touché ; T31d : la raison (campagne Xibo
 * `value`) part au journal. Renvoie la ligne de journal.
 */
async function strayWithForeignCampaign(value: unknown) {
  const { ca, xc, extra, before } = await strayOfA();
  rewriteSchedule(onlyEvent(extra.eventId, (e) => [withType(e, null), { ...withType(e, null), campaignId: value }]));
  const from = mark();
  await resync(ca.id);
  expect(scheduleWritesOn(from, extra.eventId)).toEqual([]);
  expect(b.mock.state.events.get(extra.eventId)).toEqual(before);
  const lines = typeWarnings(extra.eventId);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain(`(campagne Xibo n° ${xc}) : type d'événement (eventTypeId) null, campagne Xibo n° `);
  expect(lines[0]).toMatch(/, pas une campagne Xibo de cette campagne : jamais touché\.$/);
  expectSafeLine(lines[0]);
  expectAllCampaignLinesSafe();
  return lines[0]!;
}

/** Ce que le journal montre de la valeur, entre « campagne Xibo n° » et la raison. */
const shownIn = (line: string) => /\(eventTypeId\) null, campagne Xibo n° ([\s\S]*), pas une campagne Xibo de cette campagne : jamais touché\.$/u.exec(line)?.[1];

// =====================================================================================

describe("QA T31d tour 2 — ménage : valeurs JavaScript que `String`/`JSON` ne savent pas écrire", () => {
  const throwingProxy = () =>
    new Proxy(
      {},
      {
        get: () => {
          throw new Error("piège get");
        },
        ownKeys: () => {
          throw new Error("piège ownKeys");
        },
        getOwnPropertyDescriptor: () => {
          throw new Error("piège descriptor");
        },
      },
    );
  const revoked = () => {
    const { proxy, revoke } = Proxy.revocable({}, {});
    revoke();
    return proxy;
  };
  const getterThrowing = (thrown: unknown) => {
    const o = {};
    Object.defineProperty(o, "boom", {
      enumerable: true,
      get: () => {
        throw thrown;
      },
    });
    return o;
  };

  it.each<[string, () => unknown, string]>([
    ["proxy dont tous les pièges lèvent", throwingProxy, "(valeur illisible)"],
    ["tableau contenant un proxy révoqué", () => [revoked()], "(valeur illisible)"],
    ["getter qui lève `undefined` (pas une Error)", () => getterThrowing(undefined), "(valeur illisible)"],
    ["getter qui lève un proxy révoqué", () => getterThrowing(revoked()), "(valeur illisible)"],
    ["`toJSON` en getter qui lève", () => Object.defineProperty({}, "toJSON", { get: () => { throw new Error("x"); } }), "(valeur illisible)"],
    ["`toJSON` qui renvoie un BigInt", () => ({ toJSON: () => BigInt(10) }), "(valeur illisible)"],
    ["`toJSON` qui renvoie `undefined`", () => ({ toJSON: () => undefined }), "[object Object]"],
    ["`toJSON` qui renvoie un symbole, `toPrimitive` qui lève", () => ({ toJSON: () => Symbol("s"), [Symbol.toPrimitive]: () => { throw new Error("p"); } }), "(valeur illisible)"],
    ["`toJSON` qui renvoie l'objet lui-même", function self() { const o: Row = { a: 1 }; o.toJSON = () => o; return o; }, `{"a":1}`],
    ["`toJSON` qui renvoie un texte avec saut de ligne et ESC", () => ({ toJSON: () => "a\nb\u001b[31m" }), String.raw`"a\nb\u001b[31m"`],
    ["`toJSON` qui renvoie U+2028 (non échappé par JSON.stringify)", () => ({ toJSON: () => "x\u2028y" }), String.raw`"x\u2028y"`],
    ["`toJSON` qui renvoie un texte énorme multiligne", () => ({ toJSON: () => "ligne\n".repeat(5000) }), `${`"${String.raw`ligne\n`.repeat(20)}`.slice(0, 100)}…`],
    ["tableau circulaire (join → texte vide)", () => { const a: unknown[] = []; a.push(a); return a; }, ""],
    ["objet circulaire dans un tableau", () => { const o: Row = {}; o.o = o; return [o]; }, "[object Object]"],
    ["objet sans prototype, vide", () => Object.create(null) as unknown, "{}"],
    ["objet sans prototype, clé U+2029 et clé symbole", () => Object.assign(Object.create(null) as Row, { "\u2029": 1, [Symbol("k")]: 2 }), String.raw`{"\u2029":1}`],
    ["symbole avec ESC et saut de ligne", () => Symbol("\u001b[2J\n"), String.raw`Symbol(\u001b[2J\n)`],
    ["symbole sans description", () => Symbol(), "Symbol()"],
    ["symbole global", () => Symbol.for("tevee"), "Symbol(tevee)"],
    ["BigInt de 151 chiffres", () => BigInt(10) ** BigInt(150), `1${"0".repeat(99)}…`],
    ["BigInt négatif", () => -BigInt(7), "-7"],
  ])("campagne Xibo (2e ligne) = %s : jamais touché, tâche réussie, une ligne sûre", async (_t, make, shown) => {
    const line = await strayWithForeignCampaign(make());
    expect(shownIn(line)).toBe(shown);
  });

  it("campagne Xibo (2e ligne) = fonction : son texte source, sauts de ligne échappés", async () => {
    const fn = function nom() {
      return 1;
    };
    const line = await strayWithForeignCampaign(fn);
    const escaped = String(fn).replace(/\n/g, "\\n").replace(/\t/g, "\\t");
    expect(shownIn(line)).toBe(escaped.length > 100 ? `${escaped.slice(0, 100)}…` : escaped);
  });

  it("tableau imbriqué sur 50 000 niveaux (JSON valide, que Xibo pourrait renvoyer) : `String` et `JSON` débordent la pile → « (valeur illisible) », tâche réussie", async () => {
    const deep = JSON.parse(`${"[".repeat(50_000)}${"]".repeat(50_000)}`) as unknown;
    const line = await strayWithForeignCampaign(deep);
    expect(shownIn(line)).toBe("(valeur illisible)");
  });
});

// =====================================================================================

describe("QA T31d tour 2 — ménage : textes de Xibo avec caractères de contrôle", () => {
  it.each<[string, string, string]>([
    ["NUL", "7\u00008", String.raw`7\u00008`],
    ["séquence d'échappement de terminal (effacer l'écran, rouge)", "\u001b[2J\u001b[31mROUGE\u001b[0m", String.raw`\u001b[2J\u001b[31mROUGE\u001b[0m`],
    ["CSI sur un octet (C1, U+009B)", "\u009b31mX", String.raw`\u009b31mX`],
    ["NEL (U+0085)", "a\u0085b", String.raw`a\u0085b`],
    ["DEL (U+007F)", "a\u007fb", String.raw`a\u007fb`],
    ["U+2028 et U+2029", "a\u2028b\u2029c", String.raw`a\u2028b\u2029c`],
    ["retour chariot qui imite une ligne du worker", "7\r[worker] Tâche x (sync_campaign) : retiré", String.raw`7\r[worker] Tâche x (sync_campaign) : retiré`],
    ["\\r\\n, tabulation, tabulation verticale, saut de page", "a\r\nb\tc\u000bd\u000ce", String.raw`a\r\nb\tc\u000bd\u000ce`],
    ["moitié haute d'émoji isolée", "a\ud83db", String.raw`a\ud83db`],
    ["moitié basse d'émoji isolée", "\ude00a", String.raw`\ude00a`],
    ["moitiés inversées", "\ude00\ud83d", String.raw`\ude00\ud83d`],
    ["émoji entier (jamais échappé)", "a😀b", "a😀b"],
    ["texte vide", "", ""],
  ])("campagne Xibo (2e ligne) = texte avec %s : jamais touché, échappé, une ligne", async (_t, value, shown) => {
    const line = await strayWithForeignCampaign(value);
    expect(shownIn(line)).toBe(shown);
  });

  it("type illisible = texte avec ESC, NUL, U+2028, moitié d'émoji (1 seule ligne, à nous) : retiré comme avant, type écrit en JSON échappé", async () => {
    const { ca, extra } = await strayOfA();
    const value = "\u001b[31m\u0000\u2028\ud83d";
    rewriteSchedule(onlyEvent(extra.eventId, (e) => [withType(e, value)]));
    const from = mark();
    await resync(ca.id);
    expect(scheduleWritesOn(from, extra.eventId)).toEqual([`DELETE /api/schedule/${extra.eventId}`]);
    const lines = typeWarnings(extra.eventId);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(String.raw`type d'événement (eventTypeId) "\u001b[31m\u0000\u2028\ud83d", groupes d'écrans du client : retiré.`);
    expectSafeLine(lines[0]);
    expectAllCampaignLinesSafe();
  });

  it.each<[string, unknown, string]>([
    ["symbole", Symbol("t\n"), String.raw`Symbol(t\n)`],
    ["BigInt 2n (≠ nombre 2)", BigInt(2), "2"],
    ["proxy dont tous les pièges lèvent", new Proxy({}, { get: () => { throw new Error("g"); }, ownKeys: () => { throw new Error("k"); } }), "(valeur illisible)"],
    ["tableau imbriqué sur 50 000 niveaux", JSON.parse(`${"[".repeat(50_000)}${"]".repeat(50_000)}`) as unknown, "(valeur illisible)"],
  ])("type illisible = %s (1 seule ligne, à nous) : retiré comme avant, une ligne sûre", async (_t, value, shown) => {
    const { ca, extra } = await strayOfA();
    rewriteSchedule(onlyEvent(extra.eventId, (e) => [withType(e, value)]));
    const from = mark();
    await resync(ca.id);
    expect(scheduleWritesOn(from, extra.eventId)).toEqual([`DELETE /api/schedule/${extra.eventId}`]);
    const lines = typeWarnings(extra.eventId);
    expect(lines).toEqual([expect.stringContaining(`type d'événement (eventTypeId) ${shown}, groupes d'écrans du client : retiré.`)]);
    expectSafeLine(lines[0]);
  });

  // NON BLOQUANT (hors du périmètre annoncé « caractères de contrôle ») : les
  // caractères de mise en forme bidirectionnelle (U+202E « RIGHT-TO-LEFT
  // OVERRIDE », catégorie Cf) ne sont pas échappés : la fin de la ligne du
  // journal s'affiche à l'envers dans un terminal ou un visualiseur de
  // journaux, ce qui peut tromper la lecture (« jamais touché » affiché
  // autrement). Aucun effet sur les décisions ni sur les écrans.
  it.fails("campagne Xibo = texte avec U+202E (inversion d'affichage) : échappé comme un caractère de contrôle", async () => {
    const line = await strayWithForeignCampaign("7\u202Eéhcuot siamaj");
    expect(line).not.toContain("\u202E");
  });
});

// =====================================================================================

describe("QA T31d tour 2 — coupe à 100 : échappements et graphèmes", () => {
  it.each<[string, string, string]>([
    ["100 × « é » décomposé (e + U+0301) = 100 graphèmes, 200 unités", "é".repeat(100), `${"é".repeat(50)}…`],
    ["50 × « é » décomposé = 100 unités pile", "é".repeat(50), "é".repeat(50)],
    ["« a » + 50 × « é » décomposé = 101 unités : jamais d'accent orphelin", `a${"é".repeat(50)}`, `a${"é".repeat(49)}…`],
    ["25 drapeaux 🇫🇷 = 100 unités pile", "🇫🇷".repeat(25), "🇫🇷".repeat(25)],
    ["« a » + 25 drapeaux : jamais de demi-drapeau", `a${"🇫🇷".repeat(25)}`, `a${"🇫🇷".repeat(24)}…`],
    ["10 familles 👨‍👩‍👧‍👦 (11 unités chacune)", "👨‍👩‍👧‍👦".repeat(10), `${"👨‍👩‍👧‍👦".repeat(9)}…`],
    ["99 « x » + 😀 (101 unités) : l'émoji est retiré entier", `${"x".repeat(99)}😀`, `${"x".repeat(99)}…`],
    ["un seul graphème démesuré (a + 300 accents) : coupé quand même à 100 unités", `a${"́".repeat(300)}`, `a${"́".repeat(99)}…`],
    ["100 caractères dont un saut de ligne : 101 après échappement → coupé", `${"x".repeat(50)}\n${"y".repeat(49)}`, `${"x".repeat(50)}\\n${"y".repeat(48)}…`],
    ["150 NUL : échappés puis coupés", "\u0000".repeat(150), `${"\\u0000".repeat(16)}\\u00…`],
  ])("campagne Xibo (2e ligne) = %s", async (_t, value, shown) => {
    const line = await strayWithForeignCampaign(value);
    expect(shownIn(line)).toBe(shown);
    // Longueur de la valeur affichée : au plus 100 unités + « … ».
    expect(shownIn(line)!.length).toBeLessThanOrEqual(101);
  });

  it("échappement à cheval sur la limite (97 « a » + ESC + « b ») : ligne sûre, valeur bornée, se termine par « … »", async () => {
    const line = await strayWithForeignCampaign(`${"a".repeat(97)}\u001bb`);
    const shown = shownIn(line)!;
    expect(shown.length).toBeLessThanOrEqual(101);
    expect(shown.endsWith("…")).toBe(true);
    expect(shown.startsWith("a".repeat(97))).toBe(true);
  });

  // NON BLOQUANT (cosmétique) : `clip` échappe d'abord, coupe ensuite à 100
  // unités : un échappement à cheval sur la limite est coupé en plein milieu
  // (« aaa…\u0… »), ce qui ressemble à un caractère U+0… qui n'existe pas.
  // Aucun caractère de contrôle brut ne passe ; seulement la lisibilité.
  it.fails("échappement à cheval sur la limite : jamais coupé au milieu (« \\u0… » n'apparaît pas)", async () => {
    const line = await strayWithForeignCampaign(`${"a".repeat(97)}\u001bb`);
    expect(shownIn(line)).toBe(`${"a".repeat(97)}…`);
  });

  it("moitié d'émoji isolée pile à la 100e unité : échappée, jamais laissée brute", async () => {
    const line = await strayWithForeignCampaign(`${"x".repeat(99)}\ud83d`);
    const shown = shownIn(line)!;
    expect(shown).not.toMatch(/\p{Cs}/u);
    expect(shown.startsWith("x".repeat(99))).toBe(true);
    expect(shown.endsWith("…")).toBe(true);
  });
});

// =====================================================================================

describe("QA T31d tour 2 — passages ENREGISTRÉS (ownRecordedEvents)", () => {
  it.each<[string, unknown, string]>([
    ["texte « 2 » + U+2028", "2\u2028", String.raw`"2\u2028"`],
    ["texte « 2 » + saut de ligne final (le $ de readXiboId ne l'accepte pas)", "2\n", String.raw`"2\n"`],
    ["symbole", Symbol("\u001b"), String.raw`Symbol(\u001b)`],
    ["BigInt 2n", BigInt(2), "2"],
    ["objet dont toString n'est pas une fonction", JSON.parse('{"toString": 1}') as unknown, `{"toString":1}`],
  ])("type illisible = %s, à nous par sa campagne Xibo et son écran : réécrit (comme avant), une ligne sûre", async (_t, value, shown) => {
    const ca = await createAndSync([s1.id]);
    const [row] = await rowsOf(ca.id);
    rewriteSchedule(onlyEvent(row!.xiboEventId, (e) => [withType(e, value)]));
    const from = mark();
    await resync(ca.id, { startTime: "18:00" });
    expect(scheduleWritesOn(from, row!.xiboEventId)).toEqual([`PUT /api/schedule/${row!.xiboEventId}`]);
    expect((await rowsOf(ca.id)).map((r) => r.xiboEventId)).toEqual([row!.xiboEventId]);
    const lines = recordedWarnings(row!.xiboEventId);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(`type d'événement (eventTypeId) ${shown}, reconnu à nous par sa campagne Xibo et ses groupes d'écrans.`);
    expectSafeLine(lines[0]);
    expectAllCampaignLinesSafe();
  });

  it.each<[string, unknown, string]>([
    ["texte qui efface la ligne et imite le worker", "\u001b[2K\r[worker] Tâche x (sync_campaign) : oublié", String.raw`\u001b[2K\r[worker] Tâche x (sync_campaign) : oublié`],
    ["proxy révoqué", (() => { const { proxy, revoke } = Proxy.revocable({}, {}); revoke(); return proxy; })(), "(valeur illisible)"],
    ["« é » décomposé × 100", "é".repeat(100), `${"é".repeat(50)}…`],
  ])("campagne Xibo = %s : pas à nous → oublié sans y toucher, une ligne sûre", async (_t, value, shown) => {
    const ca = await createAndSync([s1.id]);
    const [row] = await rowsOf(ca.id);
    const before = structuredClone(b.mock.state.events.get(row!.xiboEventId)!);
    rewriteSchedule(onlyEvent(row!.xiboEventId, (e) => [{ ...e, campaignId: value }]));
    const from = mark();
    await resync(ca.id);
    expect(scheduleWritesOn(from, row!.xiboEventId)).toEqual([]);
    expect(b.mock.state.events.get(row!.xiboEventId)).toEqual(before);
    expect((await rowsOf(ca.id)).map((r) => r.xiboEventId)).not.toContain(row!.xiboEventId);
    const lines = recordedWarnings(row!.xiboEventId);
    expect(lines).toEqual([
      expect.stringContaining(`pas à nous (campagne Xibo n° ${shown}, pas une campagne Xibo de cette campagne), oublié sans y toucher.`),
    ]);
    expectSafeLine(lines[0]);
    expectAllCampaignLinesSafe();
  });
});

// =====================================================================================

describe("QA T31d tour 2 — par HTTP contre le Xibo simulé (JSON réel)", () => {
  it("campagne Xibo d'un autre dossier au nom de cette campagne + ESC, CR/LF, U+2028/2029, moitié d'émoji : jamais supprimée, ligne « pas à nous » sûre", async () => {
    const ca = await createAndSync([s1.id]);
    const prefix = campaignObjectPrefix(ca.id);
    const foreignId = nextId(b.mock.state, "campaign");
    const tail = "\ud83d\u001b[31m\r\n[w] x\u2028\u2029"; // court : nom entier sous 100 unités
    b.mock.state.campaigns.set(foreignId, { campaignId: foreignId, isLayoutSpecific: 0, layoutIds: [], name: `${prefix}${tail}`, folderId: 999_999 });
    const from = mark();
    await resync(ca.id, { mediaIds: [(await makeMedia("Thé", b.ids.A)).id] });
    expect(since(from).filter((r) => r.method !== "GET" && r.path === `/api/campaign/${foreignId}`)).toEqual([]);
    expect(b.mock.state.campaigns.has(foreignId)).toBe(true);
    const lines = b.logs.filter((l) => l.message.includes(`campagne Xibo n° ${foreignId} (`)).map((l) => l.message);
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) {
      expect(l).toContain(`« ${prefix}${String.raw`\ud83d\u001b[31m\r\n[w] x\u2028\u2029`} »`);
      expect(l).toContain("pas à nous, ignorée");
      expectSafeLine(l);
    }
    expectAllCampaignLinesSafe();
  });
});
