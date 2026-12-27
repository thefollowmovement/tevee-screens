// T135 (QA) : cas limites du « dernier trou » de T133. Quand C reprend B avant
// que la tâche de A (que B a reprise) soit passée, A doit connaître C (son
// `replacedBy`), sans que le `run_after` d'une tâche « à faire » ni une tâche
// « en cours » soient touchés. Avec le vrai worker et le Xibo simulé (pannes
// injectées par `mock.control`). Horloge du banc décalée depuis la vraie date,
// aucune date fixe (règle T38).
import { and, eq, inArray } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../../mock-xibo/state";
import { translate } from "@/i18n";
import { setClientActive } from "@/server/admin/management";
import {
  createDataAccess,
  EXPRESS_REPLACED_BY_KEY,
  EXPRESS_WAITING_REPLACEMENT,
  wakeExpressJobsWaitingFor,
  type DataAccess,
} from "@/server/auth";
import { expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { expressStatusLabel } from "@/server/express/display";
import { expressOverview } from "@/server/express/overview";
import { cancelExpressBroadcast, createExpressBroadcast } from "@/server/express/service";
import { assignScreen } from "@/server/screens/assignment";
import { closeSharedDatabase, createBench, type Bench } from "../test-utils";
import { EXPRESS_PREPARING_LOOP } from "./express";
import { JOB_HANDLERS } from "./handlers";
import { EXPRESS_VIDEO_KEY } from "./queues";
import { runNextJob } from "./runner";

let b: Bench;
let data: DataAccess;
let offset = 0;
beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0 });
  data = createDataAccess(b.handle.db);
  offset = 0;
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;

const advance = (ms: number) => {
  offset += ms;
  b.shift(offset);
};

type ScreenRow = typeof screens.$inferSelect;
type MediaRow = typeof media.$inferSelect;
type JobRow = typeof jobs.$inferSelect;

const row = async (id: string) => (await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0]!;
const jobById = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const lastJobOf = async (broadcastId: string) =>
  (await b.handle.db.select().from(jobs).where(eq(jobs.type, "sync_express")).orderBy(jobs.createdAt, jobs.id))
    .filter((j) => j.payload.broadcastId === broadcastId)
    .at(-1)!;
const replacedByOf = (j: JobRow) => j.payload[EXPRESS_REPLACED_BY_KEY];
/** Passages express (priorité 10) qui visent ce groupe d'écran dans le Xibo simulé. */
const expressEventsOn = (groupId: number) =>
  [...b.mock.state.events.values()].filter((e) => e.isPriority === 10 && e.displayGroupIds.includes(groupId));
const eventIdsOn = (groupId: number) => expressEventsOn(groupId).map((e) => e.eventId);
const group = (s: ScreenRow) => s.xiboDisplayGroupId!;
const stuckJobs = () =>
  b.handle.db.select().from(jobs).where(and(eq(jobs.type, "sync_express"), eq(jobs.status, "waiting")));

async function runAll(maxRuns = 80) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
}

async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runAll();
  const s = (await b.handle.db.select().from(screens).where(eq(screens.id, screenId)))[0]!;
  expect(s.xiboDisplayGroupId).not.toBeNull();
  return s;
}

/** Média déjà dans Xibo ; `released` 0 = encore en préparation dans Xibo, 1 = prêt. */
async function makeMedia(name: string, clientId: string, released: number, kind: "image" | "video" = "image") {
  const s = b.mock.state;
  const xiboMediaId = nextId(s, "media");
  const video = kind === "video";
  s.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: `tevee-media-${name}`,
    mediaType: kind,
    storedAs: `${xiboMediaId}.${video ? "mp4" : "jpg"}`,
    fileName: name,
    fileSize: 10,
    duration: video ? 2 : 10,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: video ? "video/mp4" : "image/jpeg",
    bytes: new Uint8Array([1]),
    released,
  });
  const [m] = await b.handle.db
    .insert(media)
    .values({
      clientId,
      name,
      type: kind,
      sizeBytes: 10,
      mimeType: video ? "video/mp4" : "image/jpeg",
      xiboMediaId,
      ...(video ? { durationMs: 2000 } : {}),
    })
    .returning();
  return m!;
}

const release = (m: MediaRow) => b.mock.control({ type: "mediaReleased", mediaId: m.xiboMediaId!, released: 1 });

describe("T135 QA — la reprise de B par C atteint la tâche de A pas encore passée", () => {
  let vitrine: ScreenRow; // client A
  let caisse: ScreenRow; // client A
  let comptoirB: ScreenRow; // client B
  let promo: MediaRow; // A, prêt

  beforeEach(async () => {
    vitrine = await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    caisse = await prepare(b.ids.screen3, b.ids.A, "Caisse");
    comptoirB = await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    promo = await makeMedia("promo.jpg", b.ids.A, 1);
  });

  /** Nouveau visuel du client A : prêt (`true`) ou encore en préparation dans Xibo. */
  const visual = (name: string, ready: boolean, clientId = b.ids.A) => makeMedia(name, clientId, ready ? 1 : 0);

  function launch(screenIds: string[], mediaId: string, ctx = b.ctx.a) {
    const now = b.deps.now();
    return createExpressBroadcast(ctx, { mediaId, screenIds, endsAt: new Date(now.getTime() + HOUR) }, { data, now });
  }

  async function onAir(screenIds: string[], mediaId = promo.id, ctx = b.ctx.a) {
    const a = (await launch(screenIds, mediaId, ctx)).broadcast;
    await runAll();
    const eventId = (await row(a.id)).xiboEventId!;
    expect(eventId).not.toBeNull();
    return { a, eventId };
  }

  /** Lance une diffusion 5 s après la précédente (tâches à des instants distincts : ordre de la file). */
  async function next(screenIds: string[], m: MediaRow, ctx = b.ctx.a) {
    advance(5 * SEC);
    return (await launch(screenIds, m.id, ctx)).broadcast;
  }

  /**
   * Fait tourner la file une tâche à la fois et vérifie après chacune : au plus un passage
   * express par écran, sauf la courte superposition de docs/decisions.md (T133) : la nouvelle
   * vient de démarrer, la tâche de retrait de l'ancienne est due tout de suite, et la
   * superposition a disparu à la tâche suivante.
   */
  async function runChecked(maxRuns = 80, queue?: "general") {
    const watched = [group(vitrine), group(caisse), group(comptoirB)];
    let overlap = new Set<number>();
    for (let i = 0; i < maxRuns; i++) {
      const ran = await runNextJob(b.deps, JOB_HANDLERS, queue ? { queue } : undefined);
      const current = new Set<number>();
      for (const g of watched) {
        const evs = expressEventsOn(g);
        if (evs.length <= 1) continue;
        expect(evs.length, `groupe ${g} : ${evs.length} passages express`).toBe(2);
        expect(overlap.has(g), `groupe ${g} : deux passages express pendant plus d'une tâche`).toBe(false);
        const owners = await b.handle.db
          .select()
          .from(expressBroadcasts)
          .where(inArray(expressBroadcasts.xiboEventId, evs.map((e) => e.eventId)));
        let due = 0;
        for (const o of owners) {
          const j = await lastJobOf(o.id);
          const isDue = j.runAfter === null || j.runAfter.getTime() <= b.deps.now().getTime();
          if ((j.status === "waiting" || j.status === "pending") && isDue) due++;
        }
        expect(due, `groupe ${g} : superposition sans tâche de retrait due`).toBe(1);
        current.add(g);
      }
      overlap = current;
      if (!ran) break;
    }
    expect([...overlap]).toEqual([]);
  }

  // ── Rafales sans passage du worker ──

  it("rafale B → C → D (toutes en préparation) sans passage du worker : A reste seule sur la Vitrine, connaît les trois, puis D seule dès qu'elle démarre", async () => {
    const { a, eventId: aEventId } = await onAir([vitrine.id]);
    advance(MIN);
    const vb = await visual("b.jpg", false);
    const vc = await visual("c.jpg", false);
    const vd = await visual("d.jpg", false);
    const bb = await next([vitrine.id], vb);
    const c = await next([vitrine.id], vc);
    const d = await next([vitrine.id], vd);
    const aJob = await lastJobOf(a.id);
    expect(aJob.status).toBe("pending");
    expect(aJob.runAfter).toBeNull();
    expect(replacedByOf(aJob)).toEqual([bb.id, c.id, d.id]);
    await runChecked();
    expect(eventIdsOn(group(vitrine))).toEqual([aEventId]);
    expect(await lastJobOf(a.id)).toMatchObject({ status: "waiting", error: EXPRESS_WAITING_REPLACEMENT });
    expect(await row(bb.id)).toMatchObject({ status: "cancelled", cancelReason: "replaced", xiboEventId: null });
    expect(await row(c.id)).toMatchObject({ status: "cancelled", cancelReason: "replaced", xiboEventId: null });
    expect(await row(d.id)).toMatchObject({ status: "pending", xiboEventId: null });
    // Le commerçant voit A « Arrêt en cours » avec « Reste à l'écran… » (FR et EN).
    for (const locale of ["fr", "en"] as const) {
      const view = (await expressOverview(b.ctx.a, { data, now: b.deps.now(), locale })).recent.find((v) => v.id === a.id)!;
      expect(view.statusLabel).toBe(expressStatusLabel("stopping", locale));
      expect(view.message).toBe(translate(locale, "expressSync.waitingReplacement"));
    }
    // Les visuels de B et C (annulées) deviennent prêts : rien ne change, A attend D.
    release(vb);
    release(vc);
    advance(b.deps.config.waitingRecheckMs + SEC);
    await runChecked();
    expect(eventIdsOn(group(vitrine))).toEqual([aEventId]);
    release(vd);
    advance(b.deps.config.mediaConversionRecheckMs + SEC);
    await runChecked();
    const dRow = await row(d.id);
    expect(dRow.status).toBe("active");
    expect(eventIdsOn(group(vitrine))).toEqual([dRow.xiboEventId]);
    expect(await row(a.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
    expect(await stuckJobs()).toEqual([]);
  });

  it("rafale B (prép.) → C (prép.) → D (prête) : A retirée avant le passage de D, jamais deux passages express sur la Vitrine", async () => {
    const { a, eventId: aEventId } = await onAir([vitrine.id]);
    advance(MIN);
    const bb = await next([vitrine.id], await visual("b.jpg", false));
    const c = await next([vitrine.id], await visual("c.jpg", false));
    const d = await next([vitrine.id], await visual("d.jpg", true));
    expect(replacedByOf(await lastJobOf(a.id))).toEqual([bb.id, c.id, d.id]);
    const before = b.mock.requests().length;
    await runChecked();
    const dRow = await row(d.id);
    expect(dRow.status).toBe("active");
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect(eventIdsOn(group(vitrine))).toEqual([dRow.xiboEventId]);
    const requests = b.mock.requests().slice(before);
    const removed = requests.findIndex((r) => r.method === "DELETE" && r.path === `/api/schedule/${aEventId}`);
    const created = requests.findIndex((r) => r.method === "POST" && r.path === "/api/schedule");
    expect(removed).toBeGreaterThanOrEqual(0);
    expect(created).toBeGreaterThan(removed);
    expect(await stuckJobs()).toEqual([]);
  });

  it("rafale B (prête) → C (prép.) : B annulée avant d'avoir démarré, A attend C (pas de retour au contenu habituel)", async () => {
    const { a, eventId: aEventId } = await onAir([vitrine.id]);
    advance(MIN);
    const bb = await next([vitrine.id], await visual("b.jpg", true));
    const vc = await visual("c.jpg", false);
    const c = await next([vitrine.id], vc);
    expect(replacedByOf(await lastJobOf(a.id))).toEqual([bb.id, c.id]);
    await runChecked();
    expect(await row(bb.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
    expect(eventIdsOn(group(vitrine))).toEqual([aEventId]);
    expect(await lastJobOf(a.id)).toMatchObject({ status: "waiting", error: EXPRESS_WAITING_REPLACEMENT });
    release(vc);
    advance(b.deps.config.mediaConversionRecheckMs + SEC);
    await runChecked();
    const cRow = await row(c.id);
    expect(cRow.status).toBe("active");
    expect(eventIdsOn(group(vitrine))).toEqual([cRow.xiboEventId]);
    expect(await stuckJobs()).toEqual([]);
  });

  it("rafale B (prép.) → C (prête) → D (prép.) : C reprise avant son passage ne retire pas A ; A attend D", async () => {
    const { a, eventId: aEventId } = await onAir([vitrine.id]);
    advance(MIN);
    const bb = await next([vitrine.id], await visual("b.jpg", false));
    const c = await next([vitrine.id], await visual("c.jpg", true));
    const vd = await visual("d.jpg", false);
    const d = await next([vitrine.id], vd);
    expect(replacedByOf(await lastJobOf(a.id))).toEqual([bb.id, c.id, d.id]);
    // La tâche de B (pas encore passée) connaît C puis D.
    expect(replacedByOf(await lastJobOf(bb.id))).toEqual([c.id, d.id]);
    await runChecked();
    expect(await row(c.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
    expect(eventIdsOn(group(vitrine))).toEqual([aEventId]);
    release(vd);
    advance(b.deps.config.mediaConversionRecheckMs + SEC);
    await runChecked();
    const dRow = await row(d.id);
    expect(dRow.status).toBe("active");
    expect(eventIdsOn(group(vitrine))).toEqual([dRow.xiboEventId]);
    expect(await stuckJobs()).toEqual([]);
  });

  it("rafale partielle : B (prép., Vitrine + Caisse) reprend A ; C (prête) reprend la Caisse, D (prép.) la Vitrine : A retirée avant C (une prête suffit), C seule sur la Caisse", async () => {
    const { a, eventId: aEventId } = await onAir([vitrine.id]);
    advance(MIN);
    const bb = await next([vitrine.id, caisse.id], await visual("b.jpg", false));
    const c = await next([caisse.id], await visual("c.jpg", true));
    const vd = await visual("d.jpg", false);
    const d = await next([vitrine.id], vd);
    expect(replacedByOf(await lastJobOf(a.id))).toEqual([bb.id, c.id, d.id]);
    expect(await row(bb.id)).toMatchObject({ status: "cancelled", cancelReason: "replaced" });
    await runChecked();
    const cRow = await row(c.id);
    expect(cRow.status).toBe("active");
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect(eventIdsOn(group(caisse))).toEqual([cRow.xiboEventId]);
    // Règle écrite (T133, « deux reprises en rafale ») : la Vitrine revient au contenu habituel jusqu'à D.
    expect(eventIdsOn(group(vitrine))).toEqual([]);
    release(vd);
    advance(b.deps.config.mediaConversionRecheckMs + SEC);
    await runChecked();
    expect(eventIdsOn(group(vitrine))).toEqual([(await row(d.id)).xiboEventId]);
    expect(await stuckJobs()).toEqual([]);
  });

  // ── Reprises partielles ──

  it("C reprend à A un écran que B n'avait pas (Caisse), sans passage du worker : C une seule fois dans le replacedBy de A ; A garde les deux écrans pendant les préparations", async () => {
    const { a, eventId: aEventId } = await onAir([vitrine.id, caisse.id]);
    advance(MIN);
    const vb = await visual("b.jpg", false);
    const vc = await visual("c.jpg", false);
    const bb = await next([vitrine.id], vb);
    expect(await row(a.id)).toMatchObject({ status: "active" });
    // C reprend la Vitrine à B et la Caisse à A : deux chemins vers la tâche de A.
    const c = await next([vitrine.id, caisse.id], vc);
    const aJob = await lastJobOf(a.id);
    expect(aJob.status).toBe("pending");
    expect(replacedByOf(aJob)).toEqual([bb.id, c.id]);
    await runChecked();
    expect(eventIdsOn(group(vitrine))).toEqual([aEventId]);
    expect(eventIdsOn(group(caisse))).toEqual([aEventId]);
    release(vc);
    advance(b.deps.config.mediaConversionRecheckMs + SEC);
    await runChecked();
    const cRow = await row(c.id);
    expect(cRow.status).toBe("active");
    expect(eventIdsOn(group(vitrine))).toEqual([cRow.xiboEventId]);
    expect(eventIdsOn(group(caisse))).toEqual([cRow.xiboEventId]);
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect(await stuckJobs()).toEqual([]);
  });

  it("C ne reprend à B qu'une partie de ses écrans (B garde la Caisse, en préparation) : A attend B et C ; C prête la première retire A, B démarre ensuite seule sur la Caisse", async () => {
    const { a, eventId: aEventId } = await onAir([vitrine.id, caisse.id]);
    advance(MIN);
    const vb = await visual("b.jpg", false);
    const vc = await visual("c.jpg", false);
    const bb = await next([vitrine.id, caisse.id], vb);
    const c = await next([vitrine.id], vc);
    expect(replacedByOf(await lastJobOf(a.id))).toEqual([bb.id, c.id]);
    expect(await row(bb.id)).toMatchObject({ status: "pending" });
    await runChecked();
    expect(eventIdsOn(group(vitrine))).toEqual([aEventId]);
    expect(eventIdsOn(group(caisse))).toEqual([aEventId]);
    release(vc);
    advance(b.deps.config.mediaConversionRecheckMs + SEC);
    await runChecked();
    const cRow = await row(c.id);
    expect(cRow.status).toBe("active");
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect(eventIdsOn(group(vitrine))).toEqual([cRow.xiboEventId]);
    expect(eventIdsOn(group(caisse))).toEqual([]);
    release(vb);
    advance(b.deps.config.mediaConversionRecheckMs + SEC);
    await runChecked();
    expect(eventIdsOn(group(caisse))).toEqual([(await row(bb.id)).xiboEventId]);
    expect(await stuckJobs()).toEqual([]);
  });

  // ── Tâche de A en nouvel essai, en cours, annulations, désactivation ──

  it("tâche « à faire » de A en nouvel essai (run_after futur après une panne Xibo) : C reprend B → C ajoutée, run_after gardé ; au nouvel essai A est retirée et C reste seule", async () => {
    const { a, eventId: aEventId } = await onAir([vitrine.id]);
    advance(MIN);
    b.deps.config.jobRetryBaseMs = 2 * MIN;
    const bb = await next([vitrine.id], await visual("b.jpg", false));
    // Premier passage de A : Xibo en panne à la relecture du visuel de B (pas d'attente) puis au retrait.
    b.mock.control({ type: "http", method: "GET", path: "/api/library", status: 500, times: 1 });
    b.mock.control({ type: "http", method: "DELETE", path: `/api/schedule/${aEventId}`, status: 500, times: 1 });
    expect(await runNextJob(b.deps, JOB_HANDLERS)).toBeTruthy();
    const retry = await lastJobOf(a.id);
    expect(retry).toMatchObject({ status: "pending", attempts: 1 });
    expect(retry.runAfter!.getTime()).toBeGreaterThan(b.deps.now().getTime());
    expect(b.mock.state.events.has(aEventId)).toBe(true);

    const c = await next([vitrine.id], await visual("c.jpg", true));
    const after = await jobById(retry.id);
    expect(after.status).toBe("pending");
    expect(after.runAfter).toEqual(retry.runAfter);
    expect(after.attempts).toBe(1);
    expect(replacedByOf(after)).toEqual([bb.id, c.id]);

    // Au nouvel essai (son délai passé), A est retirée ; C seule sur la Vitrine.
    advance(retry.runAfter!.getTime() - b.deps.now().getTime() + SEC);
    await runAll();
    const cRow = await row(c.id);
    expect(cRow.status).toBe("active");
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect(eventIdsOn(group(vitrine))).toEqual([cRow.xiboEventId]);
    expect((await jobById(retry.id)).status).toBe("succeeded");
  });

  it("tâche de A en cours (bail) pendant une rafale B → C → D : jamais modifiée (ni run_after, ni payload, ni compteur)", async () => {
    const { a } = await onAir([vitrine.id]);
    advance(MIN);
    const bb = await next([vitrine.id], await visual("b.jpg", false));
    const aJob = await lastJobOf(a.id);
    const lease = new Date(b.deps.now().getTime() + 5 * MIN);
    await b.handle.db.update(jobs).set({ status: "running", runAfter: lease }).where(eq(jobs.id, aJob.id));
    const c = await next([vitrine.id], await visual("c.jpg", false));
    const d = await next([vitrine.id], await visual("d.jpg", true));
    const after = await jobById(aJob.id);
    expect(after).toMatchObject({ status: "running", runAfter: lease, attempts: aJob.attempts });
    expect(after.payload).toEqual(aJob.payload);
    expect(replacedByOf(after)).toEqual([bb.id]);
    // La tâche de B (pas encore passée) a bien reçu C puis D.
    expect(replacedByOf(await lastJobOf(bb.id))).toEqual([c.id, d.id]);
  });

  it("C annulée avant son démarrage pendant que la tâche de A est « à faire » (B entièrement reprise) : A retirée, rien ne reste en attente", async () => {
    const { a, eventId: aEventId } = await onAir([vitrine.id]);
    advance(MIN);
    const bb = await next([vitrine.id], await visual("b.jpg", false));
    const c = await next([vitrine.id], await visual("c.jpg", false));
    expect(replacedByOf(await lastJobOf(a.id))).toEqual([bb.id, c.id]);
    await cancelExpressBroadcast(b.ctx.a, c.id, { data, now: b.deps.now() });
    await runChecked();
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect(await row(a.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
    expect(await row(c.id)).toMatchObject({ status: "cancelled", xiboEventId: null });
    expect(eventIdsOn(group(vitrine))).toEqual([]);
    expect(await stuckJobs()).toEqual([]);
  });

  it("C annulée alors que B garde la Caisse (en préparation) : A attend toujours B, puis part dès que B démarre", async () => {
    const { a, eventId: aEventId } = await onAir([vitrine.id]);
    advance(MIN);
    const vb = await visual("b.jpg", false);
    const bb = await next([vitrine.id, caisse.id], vb);
    const c = await next([vitrine.id], await visual("c.jpg", false));
    await cancelExpressBroadcast(b.ctx.a, c.id, { data, now: b.deps.now() });
    await runChecked();
    expect(eventIdsOn(group(vitrine))).toEqual([aEventId]);
    expect(await lastJobOf(a.id)).toMatchObject({ status: "waiting", error: EXPRESS_WAITING_REPLACEMENT });
    release(vb);
    advance(b.deps.config.mediaConversionRecheckMs + SEC);
    await runChecked();
    const bRow = await row(bb.id);
    expect(bRow.status).toBe("active");
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect(eventIdsOn(group(caisse))).toEqual([bRow.xiboEventId]);
    expect(eventIdsOn(group(vitrine))).toEqual([]);
    expect(await stuckJobs()).toEqual([]);
  });

  it("client désactivé après la rafale B → C, avant tout passage du worker (T32) : A retirée tout de suite, B et C jamais à l'écran", async () => {
    const { a, eventId: aEventId } = await onAir([vitrine.id]);
    advance(MIN);
    const bb = await next([vitrine.id], await visual("b.jpg", false));
    const c = await next([vitrine.id], await visual("c.jpg", false));
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: b.deps.now() });
    await runChecked();
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect((await row(a.id)).xiboEventId).toBeNull();
    expect((await row(bb.id)).xiboEventId).toBeNull();
    expect((await row(c.id)).xiboEventId).toBeNull();
    expect(eventIdsOn(group(vitrine))).toEqual([]);
    expect(await stuckJobs()).toEqual([]);
  });

  it("client désactivé pendant l'attente de A (après la rafale B → C) : A retirée sans avancer l'horloge ; C jamais à l'écran", async () => {
    const { a, eventId: aEventId } = await onAir([vitrine.id]);
    advance(MIN);
    await next([vitrine.id], await visual("b.jpg", false));
    const vc = await visual("c.jpg", false);
    const c = await next([vitrine.id], vc);
    await runChecked();
    expect(await lastJobOf(a.id)).toMatchObject({ status: "waiting", error: EXPRESS_WAITING_REPLACEMENT });
    const frozen = offset;
    await setClientActive(b.ctx.admin, b.ids.A, false, { data, now: b.deps.now() });
    await runChecked();
    expect(offset).toBe(frozen);
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect((await lastJobOf(a.id)).status).toBe("succeeded");
    expect(eventIdsOn(group(vitrine))).toEqual([]);
    // C (visuel en préparation) revérifie à son délai habituel : elle ne démarre jamais.
    release(vc);
    advance(b.deps.config.mediaConversionRecheckMs + SEC);
    await runChecked();
    expect((await row(c.id)).xiboEventId).toBeNull();
    expect(eventIdsOn(group(vitrine))).toEqual([]);
    expect(await stuckJobs()).toEqual([]);
  });

  // ── Isolation entre clients ──

  it("deux clients dont les identifiants se croisent dans replacedBy : chaque reprise ne touche que les tâches de son client", async () => {
    // Client A : A à l'antenne, reprise par B (prép.) ; client B : X à l'antenne, reprise par Y (prép.).
    const { a, eventId: aEventId } = await onAir([vitrine.id]);
    const { a: x, eventId: xEventId } = await onAir([comptoirB.id], (await visual("pain.jpg", true, b.ids.B)).id, b.ctx.b);
    advance(MIN);
    const bb = await next([vitrine.id], await visual("b.jpg", false));
    const y = await next([comptoirB.id], await visual("croissant.jpg", false, b.ids.B), b.ctx.b);
    const aJob = await lastJobOf(a.id);
    const xJob = await lastJobOf(x.id);
    expect(aJob.status).toBe("pending");
    expect(xJob.status).toBe("pending");
    // Identifiants glissés de part et d'autre.
    await b.handle.db.update(jobs).set({ payload: { ...aJob.payload, [EXPRESS_REPLACED_BY_KEY]: [bb.id, y.id] } }).where(eq(jobs.id, aJob.id));
    await b.handle.db.update(jobs).set({ payload: { ...xJob.payload, [EXPRESS_REPLACED_BY_KEY]: [y.id, bb.id] } }).where(eq(jobs.id, xJob.id));

    // Client A : C (prête) reprend B. Seule la tâche de A reçoit C.
    const c = await next([vitrine.id], await visual("c.jpg", true));
    expect(replacedByOf(await jobById(aJob.id))).toEqual([bb.id, y.id, c.id]);
    expect(replacedByOf(await jobById(xJob.id))).toEqual([y.id, bb.id]);
    // Client B : Z (prête) reprend Y. Seule la tâche de X reçoit Z.
    const z = await next([comptoirB.id], await visual("pain2.jpg", true, b.ids.B), b.ctx.b);
    expect(replacedByOf(await jobById(xJob.id))).toEqual([y.id, bb.id, z.id]);
    expect(replacedByOf(await jobById(aJob.id))).toEqual([bb.id, y.id, c.id]);
    // Appels directs au nom du mauvais client : rien ne bouge.
    // (c n'est que chez A, z que chez X : un appel au nom de l'autre client ne trouve rien.)
    await wakeExpressJobsWaitingFor(b.handle.db, b.ids.B, c.id, "11111111-1111-4111-8111-111111111111");
    await wakeExpressJobsWaitingFor(b.handle.db, b.ids.A, z.id, "22222222-2222-4222-8222-222222222222");
    expect(replacedByOf(await jobById(aJob.id))).toEqual([bb.id, y.id, c.id]);
    expect(replacedByOf(await jobById(xJob.id))).toEqual([y.id, bb.id, z.id]);

    await runChecked();
    const cRow = await row(c.id);
    const zRow = await row(z.id);
    expect(cRow.status).toBe("active");
    expect(zRow.status).toBe("active");
    expect(b.mock.state.events.has(aEventId)).toBe(false);
    expect(b.mock.state.events.has(xEventId)).toBe(false);
    expect(eventIdsOn(group(vitrine))).toEqual([cRow.xiboEventId]);
    expect(eventIdsOn(group(comptoirB))).toEqual([zRow.xiboEventId]);
    expect(await stuckJobs()).toEqual([]);
  });

  it("le client B ne peut ni voir ni arrêter les diffusions du client A pendant la rafale, ni en reprendre l'écran", async () => {
    const { a, eventId: aEventId } = await onAir([vitrine.id]);
    advance(MIN);
    const bb = await next([vitrine.id], await visual("b.jpg", false));
    const c = await next([vitrine.id], await visual("c.jpg", false));
    for (const id of [a.id, bb.id, c.id]) {
      await expect(cancelExpressBroadcast(b.ctx.b, id, { data, now: b.deps.now() })).rejects.toThrow();
    }
    const viewB = await expressOverview(b.ctx.b, { data, now: b.deps.now() });
    const seen = [...viewB.current, ...viewB.upcoming, ...viewB.recent].map((v) => v.id);
    for (const id of [a.id, bb.id, c.id]) expect(seen).not.toContain(id);
    // Un écran du client A demandé par le client B : refusé, rien ne change chez A.
    const painB = await visual("pain.jpg", true, b.ids.B);
    await expect(launch([vitrine.id], painB.id, b.ctx.b)).rejects.toThrow();
    expect(replacedByOf(await lastJobOf(a.id))).toEqual([bb.id, c.id]);
    await runChecked();
    expect(eventIdsOn(group(vitrine))).toEqual([aEventId]);
  });

  // ── Formes de replacedBy, réveil simple inchangé ──

  describe("wakeExpressJobsWaitingFor sur des tâches posées à la main", () => {
    const B_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const C_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    let n = 0;

    async function insert(status: "pending" | "waiting" | "running" | "succeeded" | "failed", replacedBy: unknown, opts: { error?: string | null; runAfter?: Date | null; clientId?: string } = {}) {
      n++;
      const payload: Record<string, unknown> = { broadcastId: `dddddddd-dddd-4ddd-8ddd-${String(n).padStart(12, "0")}`, syncRequests: 0 };
      if (replacedBy !== undefined) payload[EXPRESS_REPLACED_BY_KEY] = replacedBy;
      const [j] = await b.handle.db
        .insert(jobs)
        .values({
          type: "sync_express",
          clientId: opts.clientId ?? b.ids.A,
          createdByRole: "system",
          status,
          error: opts.error ?? null,
          runAfter: opts.runAfter === undefined ? new Date(b.deps.now().getTime() + HOUR) : opts.runAfter,
          payload,
        })
        .returning();
      return j!;
    }

    it("replacedBy absent, nul, texte, objet ou nombre : jamais visé, rien ne change", async () => {
      const shapes: unknown[] = [undefined, null, B_ID, { 0: B_ID }, { [B_ID]: true }, 42, []];
      const made: JobRow[] = [];
      for (const s of shapes) {
        made.push(await insert("pending", s));
        made.push(await insert("waiting", s, { error: EXPRESS_WAITING_REPLACEMENT }));
      }
      await wakeExpressJobsWaitingFor(b.handle.db, b.ids.A, B_ID, C_ID);
      await wakeExpressJobsWaitingFor(b.handle.db, b.ids.A, B_ID);
      for (const j of made) {
        const after = await jobById(j.id);
        expect(after.payload).toEqual(j.payload);
        expect(after.runAfter).toEqual(j.runAfter);
        expect(after.status).toBe(j.status);
      }
    });

    it("replacedBy avec des valeurs abîmées autour de B : C ajoutée une fois, les valeurs abîmées gardées (le worker les ignore)", async () => {
      const j = await insert("pending", [42, B_ID, null, B_ID]);
      await wakeExpressJobsWaitingFor(b.handle.db, b.ids.A, B_ID, C_ID);
      await wakeExpressJobsWaitingFor(b.handle.db, b.ids.A, B_ID, C_ID);
      const after = await jobById(j.id);
      expect(replacedByOf(after)).toEqual([42, B_ID, null, B_ID, C_ID]);
      expect(after.runAfter).toEqual(j.runAfter);
    });

    it("même appel sur une tâche « à faire » et une « en attente » : seul le run_after de la seconde est effacé, les deux reçoivent C", async () => {
      const pending = await insert("pending", [B_ID]);
      const waiting = await insert("waiting", [B_ID], { error: EXPRESS_WAITING_REPLACEMENT });
      const pendingNoDate = await insert("pending", [B_ID], { runAfter: null });
      await wakeExpressJobsWaitingFor(b.handle.db, b.ids.A, B_ID, C_ID);
      const p = await jobById(pending.id);
      const w = await jobById(waiting.id);
      const pn = await jobById(pendingNoDate.id);
      expect(p).toMatchObject({ status: "pending", runAfter: pending.runAfter });
      expect(w).toMatchObject({ status: "waiting", runAfter: null });
      expect(pn).toMatchObject({ status: "pending", runAfter: null });
      for (const x of [p, w, pn]) expect(replacedByOf(x)).toEqual([B_ID, C_ID]);
      // Le reste du payload n'est pas touché.
      expect({ ...p.payload, [EXPRESS_REPLACED_BY_KEY]: undefined }).toEqual({ ...pending.payload, [EXPRESS_REPLACED_BY_KEY]: undefined });
    });

    it("jamais visées : en cours, finies, échouées, autre client, autre type", async () => {
      const lease = new Date(b.deps.now().getTime() + 5 * MIN);
      const untouched = [
        await insert("running", [B_ID], { runAfter: lease }),
        await insert("succeeded", [B_ID]),
        await insert("failed", [B_ID]),
        await insert("pending", [B_ID], { clientId: b.ids.B }),
        await insert("waiting", [B_ID], { clientId: b.ids.B, error: EXPRESS_WAITING_REPLACEMENT }),
      ];
      const [other] = await b.handle.db
        .insert(jobs)
        .values({
          type: "sync_campaign",
          clientId: b.ids.A,
          createdByRole: "system",
          runAfter: lease,
          payload: { campaignId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", [EXPRESS_REPLACED_BY_KEY]: [B_ID] },
        })
        .returning();
      untouched.push(other!);
      await wakeExpressJobsWaitingFor(b.handle.db, b.ids.A, B_ID, C_ID);
      await wakeExpressJobsWaitingFor(b.handle.db, b.ids.A, B_ID);
      for (const j of untouched) {
        const after = await jobById(j.id);
        expect(after.payload).toEqual(j.payload);
        expect(after.runAfter).toEqual(j.runAfter);
        expect(after.status).toBe(j.status);
      }
    });

    it("réveil simple (sans addReplacedBy) : une tâche « à faire » n'est pas touchée, une « en attente » est réveillée sans changer son replacedBy", async () => {
      const pending = await insert("pending", [B_ID]);
      const waiting = await insert("waiting", [B_ID], { error: EXPRESS_WAITING_REPLACEMENT });
      await wakeExpressJobsWaitingFor(b.handle.db, b.ids.A, B_ID);
      expect(await jobById(pending.id)).toMatchObject({ runAfter: pending.runAfter, payload: pending.payload });
      expect(await jobById(waiting.id)).toMatchObject({ runAfter: null, payload: waiting.payload });
    });

    it("identifiant avec apostrophe ou guillemets (valeur hostile) : aucune erreur SQL, rien de visé à tort", async () => {
      const j = await insert("pending", [B_ID]);
      await wakeExpressJobsWaitingFor(b.handle.db, b.ids.A, `x'); DROP TABLE jobs; --`, `"]`);
      await wakeExpressJobsWaitingFor(b.handle.db, b.ids.A, B_ID, `y"'\\`);
      expect(replacedByOf(await jobById(j.id))).toEqual([B_ID, `y"'\\`]);
    });
  });

  it("replacedBy abîmé (texte) dans la tâche « à faire » de A : la reprise de B par C ne le vise pas ; une reprise directe de A le refait proprement ; le worker ne plante pas", async () => {
    const { a, eventId: aEventId } = await onAir([vitrine.id, caisse.id]);
    advance(MIN);
    const bb = await next([vitrine.id], await visual("b.jpg", false));
    const aJob = await lastJobOf(a.id);
    expect(replacedByOf(aJob)).toEqual([bb.id]);
    await b.handle.db.update(jobs).set({ payload: { ...aJob.payload, [EXPRESS_REPLACED_BY_KEY]: "abîmé" } }).where(eq(jobs.id, aJob.id));
    // C reprend la Vitrine à B : la tâche de A n'a pas de tableau contenant B, elle n'est pas visée.
    const c = await next([vitrine.id], await visual("c.jpg", false));
    expect(replacedByOf(await jobById(aJob.id))).toBe("abîmé");
    // D reprend la Caisse directement à A : la liste repart d'un tableau vide (jamais « abîmé » + D).
    const d = await next([caisse.id], await visual("d.jpg", false));
    expect(replacedByOf(await jobById(aJob.id))).toEqual([d.id]);
    // Le worker relit la liste : A attend D (en préparation), aucun plantage, aucune alternance.
    await runChecked();
    expect(eventIdsOn(group(vitrine))).toEqual([aEventId]);
    expect(eventIdsOn(group(caisse))).toEqual([aEventId]);
    expect(await lastJobOf(a.id)).toMatchObject({ status: "waiting", error: EXPRESS_WAITING_REPLACEMENT });
    expect(await row(c.id)).toMatchObject({ status: "pending", xiboEventId: null });
  });

  // ── Tâche de A pas encore passée dans la file générale, mais « en attente » pour la version longue (T19b1) ──

  it("A (vidéo, version longue à fabriquer) reprise par B puis C (en préparation) coup sur coup avant le retour de sa tâche dans la file générale : A doit attendre C (T133), pas de retour au contenu habituel", async () => {
    // DÉFAUT TROUVÉ PAR LA QA (rouge tant que non corrigé) : la tâche de A est « en attente » avec le texte
    // de la version longue (EXPRESS_PREPARING_LOOP), pas « à faire » ni « en attente » avec le texte
    // d'attente : l'ajout de C (T135, wakeExpressJobsWaitingFor) ne la vise pas. Elle n'est pas encore
    // passée depuis la reprise par B (même trou que T135) ; à son passage, B annulée → A retirée tout de
    // suite et la Vitrine revient au contenu habituel pendant la préparation de C (contraire à
    // docs/decisions.md, T133 « Limites » : C en préparation → A reste à l'écran jusqu'au démarrage de C).
    // Seule la file générale tourne ici : c'est le cas réel quand la file vidéo est occupée (autre envoi
    // de vidéo, plusieurs minutes) ; sinon la fenêtre dure jusqu'au prochain tour de la file vidéo.
    const clip = await makeMedia("clip.mp4", b.ids.A, 1, "video");
    const a = (await launch([vitrine.id], clip.id)).broadcast;
    // Premier passage (file générale) : A à l'antenne avec l'original ; la tâche part vers la file vidéo.
    expect(await runNextJob(b.deps, JOB_HANDLERS, { queue: "general" })).toBeTruthy();
    const aEventId = (await row(a.id)).xiboEventId!;
    expect(aEventId).not.toBeNull();
    const aJob = await lastJobOf(a.id);
    expect(aJob).toMatchObject({ status: "waiting", error: EXPRESS_PREPARING_LOOP });
    expect(aJob.payload[EXPRESS_VIDEO_KEY]).toMatchObject({ step: "build" });

    advance(MIN);
    const bb = await next([vitrine.id], await visual("b.jpg", false));
    const vc = await visual("c.jpg", false);
    const c = await next([vitrine.id], vc);
    // Même situation que la tâche « à faire » de T135 : la reprise par B vient d'avoir lieu, la tâche
    // de A n'a pas encore vu B ; C doit y être ajoutée.
    const before = await jobById(aJob.id);
    expect.soft(replacedByOf(before), "C absente du replacedBy de la tâche de A").toEqual([bb.id, c.id]);

    // File générale seule (la nouvelle demande l'y ramène) : A doit rester seule sur la Vitrine.
    await runChecked(80, "general");
    expect(eventIdsOn(group(vitrine)), "A retirée alors que C se prépare encore").toEqual([aEventId]);
    release(vc);
    advance(b.deps.config.mediaConversionRecheckMs + SEC);
    await runChecked(80, "general");
    expect(eventIdsOn(group(vitrine))).toEqual([(await row(c.id)).xiboEventId]);
  });
});
