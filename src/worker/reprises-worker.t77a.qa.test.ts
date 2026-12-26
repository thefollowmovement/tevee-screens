// QA T77a : cas limites des reprises du programme de fond. (1) plusieurs événements
// retirés puis alerte, relance après correction dans Xibo ; (2) horloge très en
// avance puis corrigée, deux clients, demandes simultanées ; (4) alertes d'écart
// qui se ferment, pannes de Xibo, événement partagé entre deux clients ; (6) vraie
// vignette d'un média supprimé. Vrai worker, Xibo simulé, aucune date fixe.
import { access, chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadClientScreensState } from "@/server/admin/client-state";
import { retryClientStop, setClientActive } from "@/server/admin/management";
import { CLIENT_STATE_AT_KEY, createDataAccess, type DataAccess } from "@/server/auth";
import { alerts, jobs, screens } from "@/server/db/schema";
import { importMedia, type MediaServiceDeps } from "@/server/media";
import { deleteMedia } from "@/server/media/delete";
import { MAGIC } from "@/server/media/test-samples";
import { assignScreen } from "@/server/screens/assignment";
import { XIBO_EVENT_TYPE } from "@/server/xibo";
import { JOB_HANDLERS } from "./jobs/handlers";
import { createDeleteMediaHandler, createUploadMediaHandler, scheduleThumbnailRetries } from "./jobs/media";
import { PREPARE_SCREEN_ALERT } from "./jobs/prepare-screen";
import { runNextJob } from "./jobs/runner";
import { RECONCILE_DRIFT_ALERT, reconcileScreens } from "./reconcile";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const USAGE = "/api/playlist/usage/layouts/*";
const YEAR = 365 * 24 * 3_600_000;

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0 });
  data = createDataAccess(b.handle.db);
  await b.handle.db.update(screens).set({ clientId: null });
  await assign(b.ids.screen1, b.ids.A);
  await assign(b.ids.screen2, b.ids.B);
  await drain();
});
afterEach(() => b?.close());
afterAll(closeSharedDatabase);

async function drain() {
  for (let i = 0; i < 40; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
  throw new Error("La file ne se vide pas.");
}
const assign = (screenId: string, clientId: string) =>
  assignScreen(b.ctx.admin, screenId, clientId, "Vitrine", { data, storageDir: b.deps.config.storageDir });
const setActive = (active: boolean, now = b.deps.now(), clientId = b.ids.A) => setClientActive(b.ctx.admin, clientId, active, { data, now });
const retryStop = (now = b.deps.now(), clientId = b.ids.A) => retryClientStop(b.ctx.admin, clientId, { data, now });
const sheet = (active = false, clientId = b.ids.A) => loadClientScreensState(b.ctx.admin, { id: clientId, active }, b.deps.now(), { data });
const screen = async (id = b.ids.screen1) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;
const eventIds = async (id = b.ids.screen1) => {
  const group = (await screen(id)).xiboDisplayGroupId!;
  return [...b.mock.state.events.values()].filter((e) => e.displayGroupIds.includes(group)).map((e) => e.eventId);
};
async function addAlways(campaignId: number, groups?: number[]) {
  const always = (await b.xibo.listDayParts()).find((d) => Number(d.isAlways) === 1)!;
  const before = new Set(b.mock.state.events.keys());
  await b.xibo.createScheduleEvent({
    eventTypeId: XIBO_EVENT_TYPE.layout, campaignId, displayGroupIds: groups ?? [(await screen()).xiboDisplayGroupId!],
    isPriority: 0, displayOrder: 0, dayPartId: always.dayPartId,
  });
  return [...b.mock.state.events.keys()].find((id) => !before.has(id))!;
}
/** Deuxième mise en page qui diffuse la liste de l'écran (`name` : faite à la main). */
async function anotherLayout(name?: string) {
  const layout = await b.xibo.createFullscreenLayout({ id: (await screen()).xiboPlaylistId!, type: "playlist", backgroundColor: "#000000" });
  if (name) await b.xibo.editLayout(layout.layoutId, { name });
  return layout;
}
const bothGroups = async () => [(await screen()).xiboDisplayGroupId!, (await screen(b.ids.screen2)).xiboDisplayGroupId!];
const openAlerts = (type: string) => b.handle.db.select().from(alerts).where(and(eq(alerts.type, type), eq(alerts.resolved, false)));

describe("alerte d'un arrêt bloqué", () => {
  it("trois événements retirés avant le blocage : tous cités, celui en cause non ; corrigé dans Xibo puis relancé : arrêté, l'autre client intact", async () => {
    const ofB = await eventIds(b.ids.screen2);
    const own = await eventIds();
    own.push(await addAlways((await screen()).xiboCampaignId!));
    own.push(await addAlways((await anotherLayout()).campaignId)); // recréée : pas encore retirée quand l'alerte part
    const foreign = await addAlways((await anotherLayout("Affiche de l'équipe")).campaignId);
    await setActive(false);
    await drain();
    const [alert] = await openAlerts(PREPARE_SCREEN_ALERT);
    const message = alert!.message;
    // Accord strict (T80) : « retiré … événement » pour un seul numéro, « retirés … événements » pour plusieurs.
    const agreed =
      /Déjà (?:retiré de cet écran\u00a0: événement « toujours » n° ([0-9]+)|retirés de cet écran\u00a0: événements « toujours » n° ([0-9]+(?:, [0-9]+)+))\./.exec(
        message,
      )!;
    const cited = (agreed[1] ?? agreed[2])!.split(", ").map(Number);
    const left = await eventIds();
    // L'alerte dit exactement ce qui est parti : ni plus, ni moins.
    expect([...cited].sort()).toEqual(own.filter((id) => !left.includes(id)).sort());
    expect(left).toContain(foreign);
    expect(message).toContain(`n° ${foreign} diffuse encore`);
    expect(message).not.toMatch(/[Rr]ien n'a été supprimé|rien supprimé/);
    expect((await sheet()).kind).toBe("stopFailed");

    await b.xibo.deleteScheduleEvent(foreign);
    expect(await retryStop()).toMatchObject({ status: "requested" });
    await drain();
    expect(await eventIds()).toEqual([]);
    expect((await sheet()).kind).toBe("stopped");
    expect(await eventIds(b.ids.screen2)).toEqual(ofB);
  });

  it("événement de la mise en page recréée au numéro illisible : l'alerte dit aussi ce qui est déjà parti", async () => {
    const [own] = await eventIds();
    const odd = await addAlways((await anotherLayout()).campaignId);
    const original = b.deps.xibo.listScheduleEvents.bind(b.deps.xibo);
    b.deps.xibo.listScheduleEvents = async (filter) =>
      (await original(filter)).map((e) => (Number(e.eventId) === odd ? { ...e, eventId: "abc" as unknown as number } : e));
    await setActive(false);
    await drain();
    const [alert] = await openAlerts(PREPARE_SCREEN_ALERT);
    expect(alert!.message).toContain(`Déjà retiré de cet écran\u00a0: événement « toujours » n° ${own}.`);
    expect(alert!.message).toContain("il n'a pas été supprimé"); // T79a : un seul événement, au singulier
    expect(await eventIds()).toEqual([odd]);
    expect((await sheet()).kind).toBe("stopFailed");
  });
});

describe("suivi des changements d'état", () => {
  const marks = async (clientId: string) =>
    (await b.handle.db.select().from(jobs).where(eq(jobs.clientId, clientId))).flatMap((j) => (j.payload[CLIENT_STATE_AT_KEY] ? [String(j.payload[CLIENT_STATE_AT_KEY])] : []));

  it("horloge en avance d'un an, puis corrigée : arrêt raté, relance, réactivation restent justes ; l'autre client garde sa propre date", async () => {
    const now = b.deps.now();
    await setActive(false, new Date(now.getTime() + YEAR));
    await setActive(true, new Date(now.getTime() + YEAR));
    await drain();
    b.mock.control({ type: "http", path: "/api/schedule", method: "GET", status: 500 });
    await setActive(false, now);
    await drain();
    expect(await sheet()).toMatchObject({ kind: "stopFailed", canRetryStop: true });
    expect(await retryStop(now)).toMatchObject({ status: "requested" });
    expect(await retryStop(now)).toEqual({ status: "running" }); // double clic
    await drain();
    expect((await sheet()).kind).toBe("stopFailed");
    b.mock.clearFaults();
    expect(await retryStop(now)).toMatchObject({ status: "requested" });
    await drain();
    expect(await sheet()).toMatchObject({ kind: "stopped", canRetryStop: false });
    const all = await marks(b.ids.A);
    expect(new Set(all).size).toBe(all.length);

    // La date de A (dans un an) ne touche pas B.
    await setActive(false, now, b.ids.B);
    expect(await marks(b.ids.B)).toEqual([now.toISOString()]);
    await drain();
    expect((await sheet(false, b.ids.B)).kind).toBe("stopped");
  });

  it("désactivation et réactivation demandées en même temps : la fiche suit l'état réel du client, l'écran aussi", async () => {
    for (let i = 0; i < 4; i++) {
      const now = b.deps.now();
      await Promise.all([setActive(false, now), setActive(true, new Date(now.getTime() - 30_000))]);
      await drain();
      const active = (await data.clients.get(b.ctx.admin, b.ids.A)).active;
      expect((await sheet(active)).kind).toBe(active ? "resumed" : "stopped");
      expect(await eventIds()).toHaveLength(active ? 1 : 0);
      await setActive(true, new Date(now.getTime() - 60_000));
      await drain();
    }
  });

  it("un gérant ne peut ni désactiver, ni relancer : rien n'est demandé", async () => {
    await setActive(false);
    await drain();
    const before = await marks(b.ids.A);
    await expect(setClientActive(b.ctx.b, b.ids.A, true, { data, now: b.deps.now() })).rejects.toThrow();
    await expect(retryClientStop(b.ctx.a, b.ids.A, { data, now: b.deps.now() })).rejects.toThrow();
    expect(await marks(b.ids.A)).toEqual(before);
  });
});

describe("vérification des écarts", () => {
  const drifts = async () => (await openAlerts(RECONCILE_DRIFT_ALERT)).map((a) => ({ client: a.clientId, key: String(a.details.key) }));
  const missing = () => ({ client: b.ids.A, key: "always_event_missing" });
  const check = () => reconcileScreens(b.deps);
  async function withoutEvent() {
    const [own] = await eventIds();
    await b.xibo.deleteScheduleEvent(own!);
    await check();
    expect(await drifts()).toEqual([missing()]);
  }

  it("« absente » déjà ouverte : fermée seulement quand la mise en page recréée passe ; une panne ou une réponse illisible ne ferme rien", async () => {
    await withoutEvent();
    await addAlways((await anotherLayout()).campaignId);
    b.mock.control({ type: "http", path: USAGE, method: "GET", status: 500 });
    await check();
    expect(await drifts()).toEqual([missing()]);
    b.mock.clearFaults();
    b.mock.control({ type: "http", path: USAGE, method: "GET", body: "<html>", contentType: "text/html" });
    await check();
    expect(await drifts()).toEqual([missing()]);
    b.mock.clearFaults();
    // Campagne non renvoyée : on ne sait pas, l'alerte reste ouverte.
    const { xiboLayoutId } = await screen();
    b.mock.control({ type: "http", path: USAGE, method: "GET", body: JSON.stringify([{ layoutId: xiboLayoutId, layout: "x" }]), contentType: "application/json" });
    await reconcileScreens(b.deps, { screenIds: [b.ids.screen1] });
    expect(await drifts()).toContainEqual(missing());
    b.mock.clearFaults();
    b.mock.control({ type: "expireTokens" });
    await check();
    expect(await drifts()).toEqual([]);
  });

  it("numéros en texte dans les réponses de Xibo : reconnu quand même", async () => {
    const [own] = await eventIds();
    await b.xibo.deleteScheduleEvent(own!);
    await addAlways((await anotherLayout()).campaignId);
    const original = b.deps.xibo.listScheduleEvents.bind(b.deps.xibo);
    b.deps.xibo.listScheduleEvents = async (filter) =>
      (await original(filter)).map((e) => ({ ...e, campaignId: String(e.campaignId) as unknown as number, eventId: String(e.eventId) as unknown as number }));
    await check();
    expect(await drifts()).toEqual([]);
  });

  it("client désactivé, événement de sa mise en page recréée partagé avec l'écran de B : signalé, B n'est jamais dit « absent »", async () => {
    await setActive(false);
    await drain();
    const id = await addAlways((await anotherLayout()).campaignId, await bothGroups());
    await check();
    const found = await drifts();
    expect(found.filter((d) => d.client === b.ids.A).length).toBeGreaterThan(0);
    expect(found).toContainEqual({ client: b.ids.B, key: `orphan_event:${id}` });
    expect(found.map((d) => d.key)).not.toContain("always_event_missing");
  });

  it("client désactivé, deux événements restés (mise en page recréée et faite à la main) : les deux sont signalés, puis fermés", async () => {
    await setActive(false);
    await drain();
    const ids = [await addAlways((await anotherLayout("Affiche")).campaignId), await addAlways((await anotherLayout()).campaignId)];
    await check();
    expect(await drifts()).toEqual(
      expect.arrayContaining([{ client: b.ids.A, key: "inactive_client_still_showing:always" }, { client: b.ids.A, key: `orphan_event:${ids[0]}` }]),
    );
    expect(await drifts()).toHaveLength(2);
    for (const id of ids) await b.xibo.deleteScheduleEvent(id);
    await check();
    expect(await drifts()).toEqual([]);
  });

  it("événement prioritaire de la mise en page recréée : ce n'est pas la diffusion permanente", async () => {
    const [own] = await eventIds();
    await b.xibo.deleteScheduleEvent(own!);
    const id = await addAlways((await anotherLayout()).campaignId);
    b.mock.state.events.get(id)!.isPriority = 1;
    await check();
    expect((await drifts()).map((d) => d.key).sort()).toEqual(["always_event_missing", `orphan_event:${id}`]);
  });
});

it("journal : vraie vignette en cours, média supprimé par le gérant : « retirée », jamais « reprise par un autre worker »", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "tevee-t77a-qa-"));
  const file = (name: string) => path.join(dir, name);
  const there = (name: string) => access(file(name)).then(() => true, () => false);
  try {
    await writeFile(
      file("ffmpeg"),
      `#!/bin/sh\nfor last in "$@"; do :; done\nprintf x > "$last"\nif [ -e "${file("plein")}" ]; then echo "No space left on device" >&2; exit 228; fi\nif [ -e "${file("lent")}" ]; then : > "${file("parti")}"; while [ -e "${file("lent")}" ]; do sleep 0.02; done; fi\n`,
    );
    await chmod(file("ffmpeg"), 0o755);
    const handlers = {
      upload_media: createUploadMediaHandler({ tools: async () => ({ ffmpeg: file("ffmpeg"), ffprobe: null, canEncodeH264: true }) }),
      delete_media: createDeleteMediaHandler(),
    };
    const deps: MediaServiceDeps = { data, storageDir: b.deps.config.storageDir, tools: async () => ({ ffmpeg: null, ffprobe: null, canEncodeH264: false }) };
    await writeFile(file("plein"), "");
    const { media: m } = await importMedia(b.ctx.a, { fileName: "menu.png", buffer: MAGIC.png() }, deps);
    await runNextJob(b.deps, handlers);
    await rm(file("plein"));
    await scheduleThumbnailRetries(b.deps);
    await writeFile(file("lent"), "");
    b.logs.length = 0;
    const thumbnail = runNextJob(b.deps, handlers);
    await vi.waitFor(async () => expect(await there("parti")).toBe(true), { timeout: 20_000 });
    await deleteMedia(b.ctx.a, m.id, deps);
    await rm(file("lent"));
    await thumbnail;
    while (await runNextJob(b.deps, handlers));
    const lines = b.logs.map((l) => l.message);
    expect(lines.filter((l) => l.includes("retirée entre-temps")).length).toBeGreaterThan(0);
    expect(lines.join("\n")).not.toMatch(/reprise par un autre worker|bail repris/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
