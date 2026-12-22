// QA T95 : ménage d'arrêt (`cleanupAfterStop`) et ménage de suppression, avec une
// panne à CHAQUE appel Xibo et à chaque écriture en base du ménage, l'un après
// l'autre (balayage : panne au 1er appel, puis au 2e, etc., jusqu'à ce que le
// ménage ne fasse plus assez d'appels pour être touché).
// Pour chaque panne :
// - pause / client désactivé : l'arrêt réussit du premier coup (règle « au
//   mieux »), sans erreur visible pour le commerçant, une seule ligne au journal
//   du worker, plus aucun passage ;
// - reprise : écran jamais vide (un passage par écran, sur le dernier visuel
//   demandé, playlist qui contient la bonne photo), rien de l'ancien qui reste ;
// - ou nouvel arrêt sans panne : le ménage suivant retire tout l'ancien ;
// - suppression : réessai, puis plus rien de la campagne dans Xibo ;
// - isolation : la campagne de l'autre client n'est jamais lue pour être
//   modifiée ni touchée (objets Xibo et ligne en base identiques).
import { eq } from "drizzle-orm";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { setClientActive } from "@/server/admin/management";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { createCampaign, deleteCampaign, pauseCampaign, resumeCampaign, updateCampaign, type CampaignFormInput } from "@/server/campaigns/service";
import { campaignXiboEvents, campaigns, jobs, media, screens } from "@/server/db/schema";
import { assignScreen } from "@/server/screens/assignment";
import { XiboClient } from "@/server/xibo/client";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const NOW = new Date("2026-10-01T10:00:00Z");
type Form = Partial<CampaignFormInput>;
type Screen = typeof screens.$inferSelect;
type Media = typeof media.$inferSelect;

let b: Bench | undefined;
let data: DataAccess;
let s1: Screen;
let s2: Screen;
let s3: Screen;
let m1: Media;
let m2: Media;
let mB: Media;

const bench = () => b!;

async function fresh() {
  vi.restoreAllMocks();
  await b?.close();
  b = await createBench({ jobRetryBaseMs: 0, scheduleRecheckMs: 7 });
  data = createDataAccess(bench().handle.db);
  bench().deps.sleep = async () => undefined;
  s1 = await prepare(bench().ids.screen1, bench().ids.A, "Vitrine");
  s2 = await prepare(bench().ids.screen2, bench().ids.B, "Comptoir");
  s3 = await prepare(bench().ids.screen3, bench().ids.A, "Caisse");
  m1 = await makeMedia("Promo café", bench().ids.A);
  m2 = await makeMedia("Menu midi", bench().ids.A);
  mB = await makeMedia("Baguette", bench().ids.B);
}
afterEach(async () => {
  vi.restoreAllMocks();
  await b?.close();
  b = undefined;
});
afterAll(closeSharedDatabase);

async function runAll(max = 60) {
  for (let i = 0; i < max; i++) if (!(await runNextJob(bench().deps, JOB_HANDLERS))) return;
  throw new Error("file de tâches jamais vide");
}
async function prepare(screenId: string, clientId: string, name: string) {
  const { db } = bench().handle;
  await db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  await assignScreen(bench().ctx.admin, screenId, clientId, name, { data, storageDir: bench().deps.config.storageDir });
  await runAll();
  return (await db.select().from(screens).where(eq(screens.id, screenId)))[0]!;
}
async function makeMedia(name: string, clientId: string) {
  const s = bench().mock.state;
  const id = nextId(s, "media");
  s.media.set(id, {
    mediaId: id, name: `tevee-media-${name}`, mediaType: "image", storedAs: `${id}.bin`, fileName: name, fileSize: 10,
    duration: 10, retired: 0, folderId: 1, tags: null, contentType: "image/png", bytes: new Uint8Array([1]),
  });
  const values = { clientId, name, type: "image" as const, sizeBytes: 10, mimeType: "image/png", xiboMediaId: id };
  return (await bench().handle.db.insert(media).values(values).returning())[0]!;
}

const formA = (patch: Form = {}): CampaignFormInput => ({
  name: "Happy hour", frequency: "daily", allDay: false, startTime: "17:00", endTime: "19:00",
  startDate: "2026-12-01", endDate: "2026-12-31", mode: "replace", mediaIds: [m1.id], screenIds: [s1.id, s3.id], ...patch,
});
const formB = (): CampaignFormInput => ({ ...formA(), name: "Pain du jour", mediaIds: [mB.id], screenIds: [s2.id] });
const rowOf = async (id: string) => (await bench().handle.db.select().from(campaigns).where(eq(campaigns.id, id)))[0];
const lastSync = async () =>
  (await bench().handle.db.select().from(jobs).where(eq(jobs.type, "sync_campaign"))).sort((x, y) => +y.createdAt - +x.createdAt || (x.id < y.id ? 1 : -1))[0]!;
const recorded = async (id: string) =>
  (await bench().handle.db.select().from(campaignXiboEvents).where(eq(campaignXiboEvents.campaignId, id))).map((r) => r.xiboEventId);
const warns = () => bench().logs.filter((l) => l.level === "warn").map((l) => l.message);
const cleanupLines = () => warns().filter((m) => m.includes("ancien contenu pas encore retiré") || m.includes("restes d'un ancien contenu non vérifiés"));
/** Aucun jargon technique dans un texte montré au commerçant. */
const JARGON = /xibo|\bapi\b|\/api|\bhttp\b|\b[45]\d\d\b|layout|playlist|display ?group|schedule/i;

function contentsOf(id: string) {
  const s = bench().mock.state;
  const xibo = [...s.campaigns.values()].filter((c) => c.name?.includes(id)).map((c) => c.campaignId).sort((x, y) => x - y);
  return {
    campaigns: xibo,
    layouts: [...s.layouts.values()].filter((l) => l.layout.includes(id)).map((l) => l.layoutId).sort((x, y) => x - y),
    playlists: [...s.playlists.values()].filter((p) => p.name.includes(id)).map((p) => p.playlistId).sort((x, y) => x - y),
    events: [...s.events.values()].filter((e) => xibo.includes(e.campaignId!)).map((e) => e.eventId).sort((x, y) => x - y),
  };
}
/** Photo de B et tout ce qui est à la campagne de B (objets Xibo complets, ligne en base). */
async function snapshotB(idB: string) {
  const s = bench().mock.state;
  const c = contentsOf(idB);
  return {
    c,
    objects: JSON.stringify([
      c.campaigns.map((n) => s.campaigns.get(n)),
      c.layouts.map((n) => s.layouts.get(n)),
      c.playlists.map((n) => s.playlists.get(n)),
      c.events.map((n) => s.events.get(n)),
      [...s.widgets.values()].filter((w) => c.playlists.includes(w.playlistId)),
      s.media.has(mB.xiboMediaId!),
    ]),
    row: JSON.stringify(await rowOf(idB)),
  };
}

/** Remise à l'écran propre : un passage par écran, sur le contenu des médias `on`, rien d'autre. */
async function expectCleanRestart(id: string, on: Media[]) {
  const row = (await rowOf(id))!;
  const events = await recorded(id);
  expect(events).toHaveLength(2);
  const s = bench().mock.state;
  for (const e of events) expect(s.events.get(e)?.campaignId).toBe(row.xiboCampaignId);
  expect(events.flatMap((e) => s.events.get(e)!.displayGroupIds).sort()).toEqual([s1.xiboDisplayGroupId!, s3.xiboDisplayGroupId!].sort());
  const now = contentsOf(id);
  expect(now.campaigns).toEqual([row.xiboCampaignId]);
  expect(now.layouts).toHaveLength(on.length);
  expect(now.playlists).toHaveLength(on.length);
  expect(row).toMatchObject({ xiboContentKey: `playlist:${on.map((m) => m.xiboMediaId).join(",")}`, xiboPreviousCampaigns: [] });
  expect(row.xiboLayoutIds.slice().sort((x, y) => x - y)).toEqual(now.layouts);
  const widgets = [...s.widgets.values()].filter((w) => now.playlists.includes(w.playlistId));
  expect(widgets.flatMap((w) => w.mediaIds).sort()).toEqual(on.map((m) => m.xiboMediaId).sort());
}

type Failure = { path: string; method: "PUT" | "POST" };
/** Panne après l'enregistrement du nouveau contenu (écriture des passages). */
const AFTER_SAVE: Failure = { path: "/api/schedule/*", method: "PUT" };
/** Panne avant l'enregistrement, nouveau contenu construit en partie (création de la campagne Xibo). */
const BEFORE_SAVE: Failure = { path: "/api/campaign", method: "POST" };

async function failedUpdate(id: string, f: Failure, mediaIds: string[]) {
  bench().mock.control({ type: "http", path: f.path, method: f.method, status: 503 });
  const { job } = await updateCampaign(bench().ctx.a, id, formA({ mediaIds }), { data, now: NOW });
  await runAll();
  bench().mock.clearFaults();
  const [row] = await bench().handle.db.select().from(jobs).where(eq(jobs.id, job.id));
  expect(row).toMatchObject({ status: "failed", attempts: 3 });
  // Ce que voit le commerçant : pas de jargon ni de code.
  expect(row!.error ?? "").not.toMatch(JARGON);
}

/** Méthodes publiques asynchrones du client Xibo (chacune = au moins une requête). */
const XIBO_METHODS = Object.getOwnPropertyNames(XiboClient.prototype).filter((n) => {
  const d = Object.getOwnPropertyDescriptor(XiboClient.prototype, n);
  return n !== "constructor" && typeof d?.value === "function" && (d.value as { constructor: { name: string } }).constructor.name === "AsyncFunction";
});

interface Probe {
  /** Appels Xibo (les plus extérieurs) faits depuis `frame`, dans l'ordre. */
  calls: string[];
  /** Écritures de la ligne campagne faites depuis `frame`. */
  writes: number;
  hit: string | null;
}

/**
 * Panne au `target`-ième appel (Xibo puis écritures, comptés ensemble, à partir de 0)
 * fait depuis la fonction `frame` (vue dans la pile). Xibo : 503 sur la requête.
 * Base : erreur levée à la place de l'écriture de la campagne.
 */
function faultAt(frame: string, target: number): Probe {
  const p: Probe = { calls: [], writes: 0, hit: null };
  let depth = 0;
  let n = 0;
  const x = bench().xibo as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  for (const name of XIBO_METHODS) {
    const original = x[name]!.bind(bench().xibo);
    vi.spyOn(x, name).mockImplementation(async (...args: unknown[]) => {
      if (depth === 0 && (new Error().stack ?? "").includes(frame)) {
        p.calls.push(name);
        if (n++ === target) {
          p.hit = `Xibo ${name}`;
          bench().mock.control({ type: "http", path: "/api/*", status: 503, times: 1 });
        }
      }
      depth++;
      try {
        return await original(...args);
      } finally {
        depth--;
      }
    });
  }
  const db = bench().handle.db;
  const update = db.update.bind(db);
  vi.spyOn(db, "update").mockImplementation(((table: Parameters<typeof db.update>[0]) => {
    if (table === campaigns && (new Error().stack ?? "").includes(frame)) {
      p.writes++;
      if (n++ === target) {
        p.hit = "base : écriture de la campagne";
        throw new Error("base en panne (QA T95)");
      }
    }
    return update(table);
  }) as typeof db.update);
  return p;
}

const STOPS: [string, () => Promise<unknown>, () => Promise<unknown>][] = [
  [
    "pause",
    () => pauseCampaign(bench().ctx.a, currentId, { data }),
    () => resumeCampaign(bench().ctx.a, currentId, { data, now: NOW }),
  ],
  [
    "client désactivé",
    () => setClientActive(bench().ctx.admin, bench().ids.A, false, { data, now: NOW }),
    () => setClientActive(bench().ctx.admin, bench().ids.A, true, { data, now: NOW }),
  ],
];
let currentId = "";

/** Campagne de A à l'écran, mise à jour ratée (`f`) vers m2 ; campagne de B à l'écran à côté. */
async function scene(f: Failure) {
  await fresh();
  const { campaign: cb } = await createCampaign(bench().ctx.b, formB(), { data, now: NOW });
  const { campaign } = await createCampaign(bench().ctx.a, formA(), { data, now: NOW });
  await runAll();
  currentId = campaign.id;
  const first = (await rowOf(campaign.id))!;
  await failedUpdate(campaign.id, f, [m2.id]);
  return { id: campaign.id, idB: cb.id, old: first.xiboCampaignId!, oldLayout: first.xiboLayoutIds[0]! };
}

const CASES: [string, Failure][] = [
  ["mise à jour ratée après l'enregistrement", AFTER_SAVE],
  ["mise à jour ratée avant l'enregistrement (contenu construit en partie)", BEFORE_SAVE],
];

describe("QA T95 — arrêt avec une panne à chaque appel du ménage, puis reprise", () => {
  for (const [title, f] of CASES) {
    for (const [stopTitle, stop, restart] of STOPS) {
      it(`${title}, ${stopTitle} : arrêt réussi à chaque panne, reprise propre, B intact`, { timeout: 300_000 }, async () => {
        let k = 0;
        const seen: string[] = [];
        for (; k < 40; k++) {
          const { id, idB, old, oldLayout } = await scene(f);
          const before = await snapshotB(idB);
          const p = faultAt("cleanupAfterStop", k);
          await stop();
          await runAll();
          bench().mock.clearFaults();
          vi.restoreAllMocks();
          if (p.hit === null) {
            // Plus assez d'appels pour être touché : ménage complet sans panne.
            expect(cleanupLines(), `sans panne (${p.calls.join(", ")})`).toEqual([]);
            expect(bench().mock.state.campaigns.has(old)).toBe(false);
            expect(bench().mock.state.layouts.has(oldLayout)).toBe(false);
            break;
          }
          seen.push(p.hit);
          const label = `panne n° ${k + 1} (${p.hit})`;
          const job = await lastSync();
          expect(job, label).toMatchObject({ status: "succeeded", error: null, attempts: 0 });
          expect(contentsOf(id).events, label).toEqual([]);
          expect(cleanupLines(), label).toHaveLength(1);
          expect(cleanupLines()[0], label).toContain(p.hit.startsWith("Xibo") ? "503" : "base en panne (QA T95)");
          // B : rien lu pour être changé, rien touché.
          expect(await snapshotB(idB), label).toEqual(before);
          // Reprise : écran jamais vide, sur le dernier visuel, plus rien de l'ancien.
          await restart();
          await runAll();
          expect(await lastSync(), label).toMatchObject({ status: "succeeded", error: null });
          await expectCleanRestart(id, [m2]);
          expect(bench().mock.state.campaigns.has(old), label).toBe(false);
          expect(bench().mock.state.layouts.has(oldLayout), label).toBe(false);
          expect(await snapshotB(idB), label).toEqual(before);
        }
        // Le balayage a bien touché des lectures, des suppressions et l'écriture finale.
        expect(k).toBeGreaterThanOrEqual(5);
        expect(seen.some((h) => h.startsWith("Xibo list"))).toBe(true);
        expect(seen.some((h) => h.startsWith("Xibo delete"))).toBe(true);
        expect(seen).toContain("base : écriture de la campagne");
      });
    }
  }

  it.each(CASES)("%s, pause : panne à chaque appel, puis NOUVEL arrêt sans panne → ménage fait, rien de l'ancien", { timeout: 300_000 }, async (_t, f) => {
    let k = 0;
    for (; k < 40; k++) {
      const { id, idB, old, oldLayout } = await scene(f);
      const before = await snapshotB(idB);
      const p = faultAt("cleanupAfterStop", k);
      await pauseCampaign(bench().ctx.a, id, { data });
      await runAll();
      bench().mock.clearFaults();
      vi.restoreAllMocks();
      if (p.hit === null) break;
      const label = `panne n° ${k + 1} (${p.hit})`;
      // Arrêt suivant sans panne (reprise sans passer à l'écran, puis pause : aucun travail entre les deux).
      await resumeCampaign(bench().ctx.a, id, { data, now: NOW });
      await pauseCampaign(bench().ctx.a, id, { data });
      await runAll();
      expect(await lastSync(), label).toMatchObject({ status: "succeeded", error: null });
      expect(cleanupLines(), label).toHaveLength(1);
      const row = (await rowOf(id))!;
      const now = contentsOf(id);
      expect(now.events, label).toEqual([]);
      expect(bench().mock.state.campaigns.has(old), label).toBe(false);
      expect(bench().mock.state.layouts.has(oldLayout), label).toBe(false);
      // Il ne reste que le contenu de m2 (celui que la reprise remettra), et la base le connaît.
      expect(now.layouts, label).toHaveLength(1);
      expect(now.playlists, label).toHaveLength(1);
      expect(row.xiboLayoutIds, label).toEqual(now.layouts);
      expect(row, label).toMatchObject({ xiboContentKey: `playlist:${m2.xiboMediaId}`, xiboPreviousCampaigns: [] });
      expect(now.campaigns, label).toEqual(row.xiboCampaignId === null ? [] : [row.xiboCampaignId]);
      expect(await snapshotB(idB), label).toEqual(before);
      await resumeCampaign(bench().ctx.a, id, { data, now: NOW });
      await runAll();
      await expectCleanRestart(id, [m2]);
    }
    expect(k).toBeGreaterThanOrEqual(5);
  });
});

describe("QA T95 — simple changement de visuel pendant la pause, panne à chaque lecture du ménage", () => {
  it("modification réussie, rien d'effacé, ligne « non vérifiés » ; reprise propre", { timeout: 300_000 }, async () => {
    let k = 0;
    for (; k < 20; k++) {
      await fresh();
      const { campaign: cb } = await createCampaign(bench().ctx.b, formB(), { data, now: NOW });
      const { campaign } = await createCampaign(bench().ctx.a, formA(), { data, now: NOW });
      await runAll();
      const id = campaign.id;
      await pauseCampaign(bench().ctx.a, id, { data });
      await runAll();
      const xibo = contentsOf(id);
      const before = await snapshotB(cb.id);
      const p = faultAt("cleanupAfterStop", k);
      const { job } = await updateCampaign(bench().ctx.a, id, formA({ mediaIds: [m2.id] }), { data, now: NOW });
      await runAll();
      bench().mock.clearFaults();
      vi.restoreAllMocks();
      if (p.hit === null) {
        expect(cleanupLines()).toEqual([]);
        // Aucune écriture ni suppression : seulement des lectures.
        expect(p.writes).toBe(0);
        expect(p.calls.every((c) => !c.startsWith("delete"))).toBe(true);
        break;
      }
      const label = `panne n° ${k + 1} (${p.hit})`;
      const [row] = await bench().handle.db.select().from(jobs).where(eq(jobs.id, job.id));
      expect(row, label).toMatchObject({ status: "succeeded", error: null, attempts: 0 });
      expect(warns().filter((m) => m.includes("ancien contenu pas encore retiré")), label).toEqual([]);
      expect(warns().filter((m) => m.includes("restes d'un ancien contenu non vérifiés")), label).toHaveLength(1);
      expect(contentsOf(id), label).toEqual(xibo);
      expect(await snapshotB(cb.id), label).toEqual(before);
      await resumeCampaign(bench().ctx.a, id, { data, now: NOW });
      await runAll();
      await expectCleanRestart(id, [m2]);
    }
    expect(k).toBeGreaterThanOrEqual(1);
  });
});

describe("QA T95 — suppression après une mise à jour ratée, panne à chaque appel du ménage", () => {
  it.each(CASES)("%s : la suppression réessaie et finit sans rien laisser ; B intact", { timeout: 300_000 }, async (_t, f) => {
    let k = 0;
    for (; k < 40; k++) {
      const { id, idB } = await scene(f);
      const before = await snapshotB(idB);
      const p = faultAt("cleanupContent", k);
      const removal = await deleteCampaign(bench().ctx.a, id, { data });
      await runAll();
      bench().mock.clearFaults();
      vi.restoreAllMocks();
      const label = `panne n° ${k + 1} (${p.hit ?? "aucune"})`;
      const [row] = await bench().handle.db.select().from(jobs).where(eq(jobs.id, removal.job.id));
      expect(row, label).toMatchObject({ status: "succeeded", error: null });
      expect(await rowOf(id), label).toBeUndefined();
      expect(contentsOf(id), label).toEqual({ campaigns: [], layouts: [], playlists: [], events: [] });
      expect(await snapshotB(idB), label).toEqual(before);
      if (p.hit === null) break;
    }
    expect(k).toBeGreaterThanOrEqual(5);
  });
});
