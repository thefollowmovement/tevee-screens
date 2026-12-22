// QA T92 : cas limites de la préparation d'un écran réactivé pendant qu'une
// diffusion express « en échec » (réponse de Xibo perdue) n'est pas encore
// retirée. Banc repris de reactivation-express-echec.t92.test.ts.
// - isolation : un passage d'un AUTRE client (même nom `tevee-express-<id de A>`
//   mais dans son dossier, hors dossier, ou mise en page d'un autre dossier
//   qui diffuse la playlist de A) n'est jamais reconnu ni supprimé ;
// - passage prioritaire inconnu (pas express) : bloque toujours ;
// - diffusion déjà retirée en base mais passage encore dans Xibo : bloque ;
// - heure de fin passée, Xibo en panne pendant les lectures, jeton expiré,
//   réactivation puis nouvelle désactivation tout de suite, plus de 20
//   diffusions non retirées.
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { loadClientScreensStateWithLinks } from "@/server/admin/client-state";
import { setClientActive } from "@/server/admin/management";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { expressBroadcasts, expressBroadcastScreens, jobs, media, screens } from "@/server/db/schema";
import { expressOverview } from "@/server/express/overview";
import { EXPRESS_MESSAGES } from "@/server/express/rules";
import { createExpressBroadcast } from "@/server/express/service";
import { assignScreen } from "@/server/screens/assignment";
import { EXPRESS_RETRY_DELAY_MS, expressLayoutName, scheduleExpressCleanups } from "./jobs/express";
import { JOB_HANDLERS } from "./jobs/handlers";
import { PREPARATION_BLOCKED } from "./jobs/prepare-screen";
import { runNextJob } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const MIN = 60_000;
const HOUR = 60 * MIN;
const STEP = EXPRESS_RETRY_DELAY_MS + 1_000;
const LAUNCH_ERROR = EXPRESS_MESSAGES.mediaNotReady;

let b: Bench;
let data: DataAccess;
let offset = 0;
const visuel = { A: "", B: "" };

const db = () => b.handle.db;
const now = () => b.deps.now();
const advance = (ms: number) => b.shift((offset += ms));

async function runAll() {
  let n = 0;
  while (await runNextJob(b.deps, JOB_HANDLERS)) if (++n > 400) throw new Error("boucle ?");
  return n;
}
async function settle() {
  for (let i = 0; i < 10; i++) {
    const created = await scheduleExpressCleanups(b.deps);
    if ((await runAll()) === 0 && created === 0) return;
  }
  throw new Error("boucle ?");
}

beforeEach(async () => {
  offset = 0;
  b = await createBench({ jobRetryBaseMs: 0 }, { collectDelayMs: 0 });
  data = createDataAccess(db());
  for (const [screenId, clientId, name] of [
    [b.ids.screen1, b.ids.A, "Vitrine"],
    [b.ids.screen3, b.ids.A, "Caisse"],
    [b.ids.screen2, b.ids.B, "Comptoir"],
  ] as const) {
    await db().update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
    await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  }
  await runAll();
  for (const key of ["A", "B"] as const) {
    const id = nextId(b.mock.state, "media");
    b.mock.state.media.set(id, {
      mediaId: id,
      name: `tevee-media-${key}`,
      mediaType: "image",
      storedAs: `${id}.bin`,
      fileName: "promo.png",
      fileSize: 10,
      duration: 10,
      retired: 0,
      folderId: 1,
      tags: null,
      contentType: "image/png",
      bytes: new Uint8Array([1]),
    });
    const [row] = await db()
      .insert(media)
      .values({ clientId: b.ids[key], name: "Promo", type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId: id })
      .returning();
    visuel[key] = row!.id;
  }
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const row = async (id: string) => (await db().select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0]!;
const groupOf = async (screenId: string) => (await db().select().from(screens).where(eq(screens.id, screenId)))[0]!.xiboDisplayGroupId!;
async function flashOn(...screenIds: string[]) {
  const rows = await db().select().from(screens).where(inArray(screens.id, screenIds));
  const groups = rows.map((s) => s.xiboDisplayGroupId!);
  return [...b.mock.state.events.values()].filter((e) => Number(e.isPriority) > 0 && e.displayGroupIds.some((g) => groups.includes(g)));
}
const flashOfA = () => flashOn(b.ids.screen1, b.ids.screen3);
/** Xibo refuse de retirer les événements prioritaires présents. */
function flashDownAll() {
  for (const e of b.mock.state.events.values()) {
    if (Number(e.isPriority) > 0) {
      b.mock.control({ type: "http", method: "DELETE", path: `/api/schedule/${e.eventId}`, status: 500, times: 1_000_000 });
    }
  }
}
const setActive = (active: boolean, clientId = b.ids.A) => setClientActive(b.ctx.admin, clientId, active, { data, now: now() });
async function seen(id: string, key: "a" | "b" = "a") {
  const all = await expressOverview(b.ctx[key], { data, now: now(), locale: "fr" });
  return [...all.current, ...all.upcoming, ...all.recent].find((x) => x.id === id);
}
const launch = (key: "A" | "B", screenIds: string[], hours = 6) =>
  createExpressBroadcast(
    key === "A" ? b.ctx.a : b.ctx.b,
    { mediaId: visuel[key], screenIds, endsAt: new Date(now().getTime() + hours * HOUR) },
    { data, now: now() },
  );
async function lostLaunch(key: "A" | "B", screenIds: string[], hours = 6) {
  b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, times: 2 });
  b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, afterHandler: true, times: 1 });
  const { broadcast, job } = await launch(key, screenIds, hours);
  await runAll();
  expect(await row(broadcast.id)).toMatchObject({ status: "failed", xiboEventId: null });
  await db().update(jobs).set({ error: LAUNCH_ERROR }).where(eq(jobs.id, job.id));
  return { id: broadcast.id, launchJob: job.id };
}
async function lastPrepare(screenId: string) {
  const [j] = await db()
    .select()
    .from(jobs)
    .where(and(eq(jobs.type, "prepare_screen"), sql`${jobs.payload} ->> 'screenId' = ${screenId}`))
    .orderBy(desc(jobs.createdAt), desc(jobs.id))
    .limit(1);
  return j!;
}
/** Copie profonde des événements (pour vérifier qu'aucun n'a été touché). */
const snapshotEvents = () => JSON.parse(JSON.stringify([...b.mock.state.events.values()])) as unknown[];
const playlistNamed = (name: string) => [...b.mock.state.playlists.values()].find((p) => p.name === name);
const layoutsOf = (playlistId: number) => [...b.mock.state.layouts.values()].filter((l) => l.sourceType === "playlist" && l.sourceId === playlistId);
const show = () =>
  loadClientScreensStateWithLinks(b.ctx.admin, { id: b.ids.A, active: false }, now(), { data, locale: "fr" }).then((r) => r.view);
function expectPlain(text: string | null | undefined) {
  expect(text ?? "").not.toMatch(/xibo|\/api\/|schedule|\b[45]\d\d\b|événement/i);
}

/** Passage perdu de B qui porte le nom d'une diffusion de A (copie à la main dans Xibo), et vise aussi l'écran 1 de A. */
async function foreignNamedLikeA(where: "dossierB" | "horsDossier" | "layoutDeB") {
  const a = await lostLaunch("A", [b.ids.screen1, b.ids.screen3]);
  const other = await lostLaunch("B", [b.ids.screen2]);
  const [theirs] = await flashOn(b.ids.screen2);
  const pB = playlistNamed(expressLayoutName(other.id))!;
  const pA = playlistNamed(expressLayoutName(a.id))!;
  expect(pB.folderId).not.toBe(pA.folderId);
  const [lB] = layoutsOf(pB.playlistId);
  expect(lB!.campaignId).toBe(theirs!.campaignId);
  if (where === "layoutDeB") {
    // Mise en page de B (dossier de B) qui diffuse la playlist de A, avec le nom de A.
    lB!.sourceId = pA.playlistId;
    lB!.layout = expressLayoutName(a.id);
  } else {
    pB.name = expressLayoutName(a.id);
    lB!.layout = expressLayoutName(a.id);
    if (where === "horsDossier") {
      pB.folderId = 1;
      lB!.folderId = 1;
    }
  }
  const groupA = await groupOf(b.ids.screen1);
  b.mock.state.events.set(theirs!.eventId, { ...theirs!, displayGroupIds: [...theirs!.displayGroupIds, groupA] });
  return { a, theirs: b.mock.state.events.get(theirs!.eventId)!, groupA };
}

describe("QA T92 : un passage d'un autre client n'est jamais pris pour une diffusion de A", () => {
  it.each([
    ["dans le dossier de B", "dossierB"],
    ["hors du dossier de A (dossier racine)", "horsDossier"],
    ["mise en page de B qui diffuse la playlist de A", "layoutDeB"],
  ] as const)("même nom que la diffusion de A, %s : la préparation de l'écran reste bloquée, rien n'est supprimé", async (_, where) => {
    const { theirs, groupA } = await foreignNamedLikeA(where);
    const before = JSON.parse(JSON.stringify(theirs)) as unknown;
    flashDownAll();
    await setActive(false);
    await settle();
    await setActive(true);
    await settle();
    expect(await lastPrepare(b.ids.screen1)).toMatchObject({ status: "failed", error: PREPARATION_BLOCKED });
    expect(b.mock.state.events.get(theirs.eventId)).toEqual(before);
    expect(b.mock.state.events.get(theirs.eventId)?.displayGroupIds).toContain(groupA);
    // L'autre écran de A (que le passage de B ne vise pas) est prêt : le passage de A y est laissé.
    expect(await lastPrepare(b.ids.screen3)).toMatchObject({ status: "succeeded" });
  });

  it("le passage perdu de A vise aussi (à la main) l'écran de B : A prêt, B bloqué, le passage reste sur les deux", async () => {
    await lostLaunch("A", [b.ids.screen1, b.ids.screen3]);
    const [lost] = await flashOfA();
    const groupB = await groupOf(b.ids.screen2);
    b.mock.state.events.set(lost!.eventId, { ...lost!, displayGroupIds: [...lost!.displayGroupIds, groupB] });
    flashDownAll();
    await setActive(false);
    await setActive(false, b.ids.B);
    await settle();
    await setActive(true);
    await setActive(true, b.ids.B);
    await settle();
    for (const screenId of [b.ids.screen1, b.ids.screen3]) expect(await lastPrepare(screenId)).toMatchObject({ status: "succeeded" });
    expect(await lastPrepare(b.ids.screen2)).toMatchObject({ status: "failed", error: PREPARATION_BLOCKED });
    expect(b.mock.state.events.get(lost!.eventId)?.displayGroupIds).toContain(groupB);
  });
});

describe("QA T92 : ce qui doit toujours bloquer", () => {
  it("passage prioritaire inconnu (pas express) sur les deux écrans de A, à côté d'un passage perdu : bloqué, rien supprimé", async () => {
    await lostLaunch("A", [b.ids.screen1, b.ids.screen3]);
    const [lost] = await flashOfA();
    const strangerId = nextId(b.mock.state, "event");
    b.mock.state.events.set(strangerId, { ...lost!, eventId: strangerId, campaignId: 987_654 });
    flashDownAll();
    await setActive(false);
    await settle();
    const before = snapshotEvents();
    await setActive(true);
    await settle();
    for (const screenId of [b.ids.screen1, b.ids.screen3]) {
      expect(await lastPrepare(screenId)).toMatchObject({ status: "failed", error: PREPARATION_BLOCKED });
    }
    expect(b.mock.state.events.get(strangerId)).toBeDefined();
    expect(b.mock.state.events.get(lost!.eventId)).toBeDefined();
    expect(snapshotEvents()).toEqual(before);
  });

  it("diffusion déjà retirée en base (retrait réussi) mais passage encore dans Xibo : bloqué, rien supprimé", async () => {
    const a = await lostLaunch("A", [b.ids.screen1, b.ids.screen3]);
    const [lost] = await flashOfA();
    const copy = { ...lost!, displayGroupIds: [...lost!.displayGroupIds] };
    // Retrait automatique réussi : le passage, la mise en page et la playlist partent.
    await settle();
    expect(await flashOfA()).toEqual([]);
    const done = await db().select().from(jobs).where(and(eq(jobs.type, "sync_express"), sql`${jobs.payload} ->> 'broadcastId' = ${a.id}`));
    expect(done.at(-1)?.status).toBe("succeeded");
    // Le passage « revient » (ou Xibo l'avait gardé) : il n'est plus à une diffusion non retirée.
    b.mock.state.events.set(copy.eventId, copy);
    await setActive(false);
    await settle();
    await setActive(true);
    await settle();
    for (const screenId of [b.ids.screen1, b.ids.screen3]) {
      expect(await lastPrepare(screenId)).toMatchObject({ status: "failed", error: PREPARATION_BLOCKED });
    }
    expect(b.mock.state.events.get(copy.eventId)).toEqual(copy);
  });

  it.each([
    [19, "succeeded"],
    [20, "failed"],
  ] as const)("%i diffusions plus récentes non retirées sur l'écran : au-delà de 20, le passage de la plus ancienne n'est plus lu (limite documentée), sans rien supprimer", async (count, expected) => {
    await lostLaunch("A", [b.ids.screen1, b.ids.screen3]);
    const [lost] = await flashOfA();
    flashDownAll();
    await setActive(false);
    await settle();
    // 20 diffusions plus récentes, en échec, dont le retrait a échoué juste avant (pas de nouvel essai tout de suite).
    for (let i = 0; i < count; i++) {
      const at = new Date(now().getTime() + (i + 1) * 1_000);
      const [x] = await db()
        .insert(expressBroadcasts)
        .values({ clientId: b.ids.A, mediaId: visuel.A, startsAt: at, endsAt: new Date(at.getTime() + HOUR), status: "failed", createdAt: at })
        .returning();
      await db().insert(expressBroadcastScreens).values([
        { broadcastId: x!.id, screenId: b.ids.screen1 },
        { broadcastId: x!.id, screenId: b.ids.screen3 },
      ]);
      await db().insert(jobs).values({
        type: "sync_express",
        clientId: b.ids.A,
        createdByRole: "system",
        status: "failed",
        error: LAUNCH_ERROR,
        finishedAt: at,
        createdAt: at,
        // T94 : seules comptent les diffusions dont un passage a pu rester (marque de T72, aucune tâche réussie depuis).
        payload: { broadcastId: x!.id, syncRequests: 0, afterFailure: true, eventMaybe: true },
      });
    }
    advance(25_000);
    await setActive(true);
    await settle();
    for (const screenId of [b.ids.screen1, b.ids.screen3]) {
      const prep = await lastPrepare(screenId);
      expect(prep.status).toBe(expected);
      if (expected === "failed") expect(prep.error).toBe(PREPARATION_BLOCKED);
    }
    expect(b.mock.state.events.get(lost!.eventId)).toBeDefined();
  });
});

describe("QA T92 : dates, pannes de Xibo, enchaînements", () => {
  it("heure de fin passée avant la réactivation : préparation réussie, nouvelle diffusion possible, l'ancien passage part seul", async () => {
    const old = await lostLaunch("A", [b.ids.screen1, b.ids.screen3], 1);
    const [lost] = await flashOfA();
    flashDownAll();
    await setActive(false);
    await settle();
    advance(2 * HOUR);
    await setActive(true);
    await settle();
    for (const screenId of [b.ids.screen1, b.ids.screen3]) expect(await lastPrepare(screenId)).toMatchObject({ status: "succeeded" });
    expect((await flashOfA()).map((e) => e.eventId)).toEqual([lost!.eventId]);
    const { broadcast } = await launch("A", [b.ids.screen1, b.ids.screen3]);
    await runAll();
    expect(await seen(broadcast.id)).toMatchObject({ status: "live" });
    const fresh = (await row(broadcast.id)).xiboEventId;
    b.mock.clearFaults();
    advance(STEP);
    await settle();
    expect((await flashOfA()).map((e) => e.eventId)).toEqual([fresh]);
    expect(await seen(old.id)).toMatchObject({ status: "failed", message: LAUNCH_ERROR });
  });

  it.each([
    ["erreur 500 (deux fois) sur le rapport d'utilisation des playlists", { type: "http", method: "GET", path: "/api/playlist/usage/layouts/*", status: 500, times: 2 }],
    ["coupure réseau sur la liste des playlists", { type: "http", method: "GET", path: "/api/playlist", network: true, times: 1 }],
    ["jeton expiré", { type: "expireTokens" }],
  ] as const)("Xibo en panne passagère pendant les lectures (%s) : la préparation réussit au nouvel essai, le passage est laissé", async (_, fault) => {
    await lostLaunch("A", [b.ids.screen1, b.ids.screen3]);
    const [lost] = await flashOfA();
    flashDownAll();
    await setActive(false);
    await settle();
    b.mock.control(fault);
    await setActive(true);
    await settle();
    for (const screenId of [b.ids.screen1, b.ids.screen3]) expect(await lastPrepare(screenId)).toMatchObject({ status: "succeeded" });
    expect(b.mock.state.events.get(lost!.eventId)).toBeDefined();
  });

  it("Xibo en panne durable sur les lectures du passage : la préparation échoue mais ne supprime rien, puis réussit quand Xibo revient", async () => {
    const old = await lostLaunch("A", [b.ids.screen1, b.ids.screen3]);
    const [lost] = await flashOfA();
    flashDownAll();
    await setActive(false);
    await settle();
    const before = snapshotEvents();
    b.mock.control({ type: "http", method: "GET", path: "/api/playlist/usage/layouts/*", status: 500, times: 1_000_000 });
    await setActive(true);
    await settle();
    for (const screenId of [b.ids.screen1, b.ids.screen3]) expect((await lastPrepare(screenId)).status).toBe("failed");
    expect(snapshotEvents()).toEqual(before);
    const view = await seen(old.id);
    expectPlain(view?.message);
    // Xibo revient (les retraits sont toujours refusés) : nouvelle réactivation, préparation réussie.
    b.mock.clearFaults();
    flashDownAll();
    await setActive(false);
    await settle();
    await setActive(true);
    await settle();
    for (const screenId of [b.ids.screen1, b.ids.screen3]) expect(await lastPrepare(screenId)).toMatchObject({ status: "succeeded" });
    expect(b.mock.state.events.get(lost!.eventId)).toBeDefined();
  });

  it("relance sur un seul des deux écrans avant le retrait, puis désactivation et réactivation : tout est prêt, seul l'ancien passage part à la fin", async () => {
    const old = await lostLaunch("A", [b.ids.screen1, b.ids.screen3]);
    const [lost] = await flashOfA();
    flashDownAll();
    await setActive(false);
    await settle();
    await setActive(true);
    await settle();
    const { broadcast } = await launch("A", [b.ids.screen1]);
    await runAll();
    expect(await seen(broadcast.id)).toMatchObject({ status: "live" });
    // Nouvelle désactivation : la nouvelle diffusion part, l'ancienne reste refusée par Xibo.
    await setActive(false);
    await settle();
    expect((await flashOfA()).map((e) => e.eventId)).toEqual([lost!.eventId]);
    await setActive(true);
    await settle();
    for (const screenId of [b.ids.screen1, b.ids.screen3]) expect(await lastPrepare(screenId)).toMatchObject({ status: "succeeded" });
    const { broadcast: again } = await launch("A", [b.ids.screen1, b.ids.screen3]);
    await runAll();
    expect(await seen(again.id)).toMatchObject({ status: "live" });
    const fresh = (await row(again.id)).xiboEventId;
    b.mock.clearFaults();
    advance(STEP);
    await settle();
    expect((await flashOfA()).map((e) => e.eventId)).toEqual([fresh]);
    expect(await seen(old.id)).toMatchObject({ status: "failed", message: LAUNCH_ERROR });
  });

  it("réactivation puis nouvelle désactivation tout de suite, puis réactivation : arrêt cohérent, préparation réussie, retrait final", async () => {
    await lostLaunch("A", [b.ids.screen1, b.ids.screen3]);
    const [lost] = await flashOfA();
    flashDownAll();
    await setActive(false);
    await settle();
    await setActive(true);
    await setActive(false);
    await settle();
    expect(await show()).toMatchObject({ kind: "stopFailed" });
    expect(b.mock.state.events.get(lost!.eventId)).toBeDefined();
    await setActive(true);
    await settle();
    for (const screenId of [b.ids.screen1, b.ids.screen3]) expect(await lastPrepare(screenId)).toMatchObject({ status: "succeeded" });
    b.mock.clearFaults();
    advance(STEP);
    await settle();
    expect(await flashOfA()).toEqual([]);
    for (const screenId of [b.ids.screen1, b.ids.screen3]) expect(await lastPrepare(screenId)).toMatchObject({ status: "succeeded" });
  });
});
