// T77a : (1) alerte d'un arrêt bloqué toujours exacte ; (2) suivi de l'arrêt et
// « Relancer l'arrêt » quel que soit l'ordre des tâches en base ; (4) la
// vérification des écarts reconnaît l'événement « toujours » d'une mise en page
// recréée ; (6) journal du worker. Vrai worker, Xibo simulé, aucune date fixe.
import { and, desc, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadClientScreensState } from "@/server/admin/client-state";
import { retryClientStop, setClientActive } from "@/server/admin/management";
import { CLIENT_STATE_AT_KEY, createDataAccess, type DataAccess } from "@/server/auth";
import { alerts, jobs, screens } from "@/server/db/schema";
import { assignScreen } from "@/server/screens/assignment";
import { XIBO_EVENT_TYPE } from "@/server/xibo";
import { JOB_HANDLERS } from "./jobs/handlers";
import { PREPARE_SCREEN_ALERT, SUSPEND_BLOCKED } from "./jobs/prepare-screen";
import { runNextJob } from "./jobs/runner";
import { RECONCILE_DRIFT_ALERT, reconcileScreens } from "./reconcile";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const USAGE = "/api/playlist/usage/layouts/*";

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

const step = () => runNextJob(b.deps, JOB_HANDLERS);
async function drain() {
  for (let i = 0; i < 40; i++) if (!(await step())) return;
  throw new Error("La file ne se vide pas.");
}
const assign = (screenId: string, clientId: string) =>
  assignScreen(b.ctx.admin, screenId, clientId, "Vitrine", { data, storageDir: b.deps.config.storageDir });
const setActive = (active: boolean, now = b.deps.now()) => setClientActive(b.ctx.admin, b.ids.A, active, { data, now });
const retryStop = (now = b.deps.now()) => retryClientStop(b.ctx.admin, b.ids.A, { data, now });
const screen = async (id = b.ids.screen1) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;
const sheet = (active = false) => loadClientScreensState(b.ctx.admin, { id: b.ids.A, active }, b.deps.now(), { data });
const eventIds = async (id = b.ids.screen1) => {
  const group = (await screen(id)).xiboDisplayGroupId!;
  return [...b.mock.state.events.values()].filter((e) => e.displayGroupIds.includes(group)).map((e) => e.eventId);
};
/** Événement « toujours » ajouté sur le groupe de l'écran (et d'autres). */
async function addAlways(campaignId: number, groups?: number[]) {
  const always = (await b.xibo.listDayParts()).find((d) => Number(d.isAlways) === 1)!;
  const before = new Set(b.mock.state.events.keys());
  await b.xibo.createScheduleEvent({
    eventTypeId: XIBO_EVENT_TYPE.layout, campaignId, displayGroupIds: groups ?? [(await screen()).xiboDisplayGroupId!],
    isPriority: 0, displayOrder: 0, dayPartId: always.dayPartId,
  });
  return [...b.mock.state.events.keys()].find((id) => !before.has(id))!;
}
/** Deuxième mise en page qui diffuse la liste de cet écran ; `name` : renommée (sinon, nom stable de l'écran). */
async function layoutOf(playlistId: number, name?: string) {
  const layout = await b.xibo.createFullscreenLayout({ id: playlistId, type: "playlist", backgroundColor: "#000000" });
  if (name) await b.xibo.editLayout(layout.layoutId, { name });
  return layout;
}
const anotherLayout = async (name?: string) => layoutOf((await screen()).xiboPlaylistId!, name);

describe("alerte d'un arrêt bloqué (point 1)", () => {
  const alertText = async () => {
    const rows = await b.handle.db.select().from(alerts).where(and(eq(alerts.type, PREPARE_SCREEN_ALERT), eq(alerts.resolved, false)));
    expect(rows).toHaveLength(1);
    return rows[0]!.message;
  };
  const sharedGroups = async () => [(await screen()).xiboDisplayGroupId!, (await screen(b.ids.screen2)).xiboDisplayGroupId!];

  it.each(["mise en page recréée, partagée avec B", "mise en page faite à la main"])("%s : l'alerte dit ce qui a déjà été retiré", async (kind) => {
    const [own] = await eventIds();
    const shared = kind.includes("partagée");
    const layout = await anotherLayout(shared ? undefined : "Affiche de l'équipe");
    const kept = await addAlways(layout.campaignId, shared ? await sharedGroups() : undefined);
    await setActive(false);
    await drain();
    expect(await eventIds()).toEqual([kept]);
    const message = await alertText();
    expect(message).toContain(`Déjà retiré de cet écran : événement « toujours » n° ${own}.`);
    expect(message).toContain("Il n'a pas été supprimé");
    expect(message).not.toMatch(/[Rr]ien n'a été supprimé|rien supprimé/);
  });

  it("événement retiré par une tentative précédente : l'alerte n'affirme pas que rien n'a été supprimé", async () => {
    const kept = await addAlways((await anotherLayout()).campaignId, await sharedGroups());
    b.mock.control({ type: "http", path: USAGE, method: "GET", status: 500, times: 1 });
    await setActive(false);
    await drain();
    expect(await eventIds()).toEqual([kept]);
    const message = await alertText();
    expect(message).toContain(`n° ${kept}`);
    expect(message).not.toMatch(/[Rr]ien n'a été supprimé|rien supprimé|Déjà retiré/);
  });

  it("rien retiré avant (événement de l'écran lui-même partagé) : pas de « déjà retiré »", async () => {
    const [own] = await eventIds();
    b.mock.state.events.get(own!)!.displayGroupIds = await sharedGroups();
    await setActive(false);
    await drain();
    expect(await eventIds()).toEqual([own]);
    expect(await alertText()).toMatch(new RegExp(`n° ${own} .*Il n'a pas été supprimé : la liste est encore diffusée\\. Dans Xibo`));
  });

  it("préparation bloquée après une suppression faite par une tentative précédente : seulement les événements en cause", async () => {
    // Première tentative : retire l'événement inconnu, puis tombe en panne ; un événement partagé arrive avant la deuxième.
    const layout = await anotherLayout("Affiche de l'équipe");
    const unknown = await addAlways(layout.campaignId);
    await assign(b.ids.screen1, b.ids.A);
    b.mock.control({ type: "http", path: `/api/displaygroup/${(await screen()).xiboDisplayGroupId}/action/collectNow`, method: "POST", status: 500, times: 1 });
    await step();
    expect(b.mock.state.events.has(unknown)).toBe(false);
    expect(await b.handle.db.select().from(jobs).where(eq(jobs.status, "pending"))).toHaveLength(1);
    const shared = await addAlways(layout.campaignId, await sharedGroups());
    await drain();
    expect(b.mock.state.events.has(shared)).toBe(true);
    const message = await alertText();
    expect(message).toContain(`n° ${shared}`);
    expect(message).toContain("Aucun de ces événements n'a été supprimé");
    expect(message).not.toContain("Rien n'a été supprimé");
  });
});

describe("« Relancer l'arrêt » quel que soit l'ordre des tâches en base (point 2)", () => {
  const stops = async () =>
    (await b.handle.db.select().from(jobs).where(and(eq(jobs.type, "prepare_screen"), eq(jobs.clientId, b.ids.A))))
      .filter((j) => j.payload[CLIENT_STATE_AT_KEY])
      .sort((x, y) => (String(x.payload[CLIENT_STATE_AT_KEY]) < String(y.payload[CLIENT_STATE_AT_KEY]) ? -1 : 1));
  /** Premier arrêt raté, puis relance : réussie, ou ratée elle aussi. */
  async function twoStops(second: "succeeded" | "failed") {
    b.mock.control({ type: "http", path: "/api/schedule", method: "GET", status: 500 });
    await setActive(false);
    await drain();
    expect((await sheet()).kind).toBe("stopFailed");
    if (second === "succeeded") b.mock.clearFaults();
    expect(await retryStop()).toMatchObject({ status: "requested" });
    await drain();
    b.mock.clearFaults();
    const rows = await stops();
    expect(rows.map((j) => j.status)).toEqual(["failed", second]);
    return rows as [typeof jobs.$inferSelect, typeof jobs.$inferSelect];
  }
  /** Identifiants des deux tâches : le plus petit pour la deuxième. */
  async function reorder([first, second]: [typeof jobs.$inferSelect, typeof jobs.$inferSelect], order: string) {
    const at = first.createdAt;
    const set = (id: string, patch: Partial<typeof jobs.$inferInsert>) => b.handle.db.update(jobs).set(patch).where(eq(jobs.id, id));
    await set(first.id, { id: "ffffffff-ffff-4fff-8fff-ffffffffffff", createdAt: at });
    await set(second.id, { id: "00000000-0000-4000-8000-000000000001", createdAt: order === "même heure" ? at : new Date(at.getTime() - 5000) });
    // L'ordre de la base est bien trompeur : elle donne la première tâche comme la dernière.
    const [last] = await b.handle.db.select().from(jobs).where(eq(jobs.clientId, b.ids.A)).orderBy(desc(jobs.createdAt), desc(jobs.id)).limit(1);
    expect(last!.id).toBe("ffffffff-ffff-4fff-8fff-ffffffffffff");
  }

  it.each(["même heure", "heure plus ancienne"])("relance réussie (%s de création) : « Tout est arrêté », pas de relance", async (order) => {
    await reorder(await twoStops("succeeded"), order);
    expect(await sheet()).toMatchObject({ kind: "stopped", canRetryStop: false });
    expect(await retryStop()).toEqual({ status: "notNeeded" });
  });

  it.each(["même heure", "heure plus ancienne"])("relance ratée (%s de création) : « Arrêt incomplet », relance proposée et acceptée", async (order) => {
    await reorder(await twoStops("failed"), order);
    expect(await sheet()).toMatchObject({ kind: "stopFailed", canRetryStop: true });
    expect(await retryStop()).toMatchObject({ status: "requested", screens: 1 });
    await drain();
    expect((await sheet()).kind).toBe("stopped");
    expect(await eventIds()).toEqual([]);
  });

  // Deux changements d'état qui se croisent (l'heure est lue avant d'attendre le
  // verrou du client), ou une horloge reculée entre les deux.
  it.each([0, 60_000])("changements d'état à l'heure inversée (%i ms) : le dernier fait compte, la relance reste possible", async (gap) => {
    const now = b.deps.now();
    const earlier = new Date(now.getTime() - gap);
    await setActive(false, now);
    await setActive(true, now);
    await drain();
    expect((await sheet(true)).kind).toBe("resumed");
    b.mock.control({ type: "http", path: "/api/schedule", method: "GET", status: 500 });
    await setActive(false, earlier);
    await drain();
    b.mock.clearFaults();
    // Même heure de création pour toutes : seul le suivi les départage.
    await b.handle.db.update(jobs).set({ createdAt: now }).where(eq(jobs.clientId, b.ids.A));
    expect(await sheet()).toMatchObject({ kind: "stopFailed", canRetryStop: true });
    expect(await retryStop(earlier)).toMatchObject({ status: "requested" });
    await drain();
    expect((await sheet()).kind).toBe("stopped");
    await setActive(true, earlier);
    expect((await sheet(true)).kind).toBe("resuming");
    await drain();
    expect((await sheet(true)).kind).toBe("resumed");
    expect(await eventIds()).toHaveLength(1);
  });
});

describe("vérification des écarts : mise en page recréée (point 4)", () => {
  const drifts = async () =>
    (await b.handle.db.select().from(alerts).where(and(eq(alerts.type, RECONCILE_DRIFT_ALERT), eq(alerts.resolved, false)))).map((a) => ({
      client: a.clientId,
      key: String(a.details.key),
    }));
  const usageCalls = () => b.mock.requests().filter((r) => r.path.startsWith("/api/playlist/usage/layouts/")).length;
  /** Un appel au rapport d'utilisation par écran vérifié, comme avant. */
  async function check() {
    const before = usageCalls();
    const result = await reconcileScreens(b.deps);
    expect(result).toMatchObject({ checked: 2, failed: 0 });
    expect(usageCalls() - before).toBe(2);
    return result;
  }
  /** L'événement de l'écran remplacé par celui d'une autre mise en page qui diffuse sa liste. */
  async function replaced(name?: string) {
    const [own] = await eventIds();
    await b.xibo.deleteScheduleEvent(own!);
    return addAlways((await anotherLayout(name)).campaignId);
  }

  it("client actif, mise en page recréée au nom de l'écran : aucun écart, ni « absente » ni « inconnu »", async () => {
    await replaced();
    await check();
    expect(await drifts()).toEqual([]);
  });

  it("client actif, mise en page faite à la main : pas « absente » (la liste passe), mais l'événement inconnu est signalé", async () => {
    const id = await replaced("Affiche de l'équipe");
    await check();
    expect(await drifts()).toEqual([{ client: b.ids.A, key: `orphan_event:${id}` }]);
  });

  it.each([undefined, "Affiche de l'équipe"])("client désactivé, événement encore présent (nom : %s) : signalé, puis fermé une fois retiré", async (name) => {
    await setActive(false);
    await drain();
    const id = await addAlways((await anotherLayout(name)).campaignId);
    await check();
    expect(await drifts()).toEqual([{ client: b.ids.A, key: "inactive_client_still_showing:always" }]);
    await b.xibo.deleteScheduleEvent(id);
    await check();
    expect(await drifts()).toEqual([]);
  });

  it("mise en page qui diffuse la liste d'un autre client : jamais reconnue, toujours « absente » et « inconnu »", async () => {
    const [own] = await eventIds();
    await b.xibo.deleteScheduleEvent(own!);
    const ofB = await layoutOf((await screen(b.ids.screen2)).xiboPlaylistId!);
    const id = await addAlways(ofB.campaignId);
    await check();
    expect((await drifts()).map((d) => d.key).sort()).toEqual(["always_event_missing", `orphan_event:${id}`]);
    expect((await drifts()).every((d) => d.client === b.ids.A)).toBe(true);
  });

  it("événement de la mise en page recréée, mais sur l'écran d'un autre client : l'écran est bien dit sans diffusion", async () => {
    const [own] = await eventIds();
    await b.xibo.deleteScheduleEvent(own!);
    const id = await addAlways((await anotherLayout()).campaignId, [(await screen(b.ids.screen2)).xiboDisplayGroupId!]);
    await check();
    expect(await drifts()).toEqual(
      expect.arrayContaining([
        { client: b.ids.A, key: "always_event_missing" },
        { client: b.ids.B, key: `orphan_event:${id}` },
      ]),
    );
    expect(await drifts()).toHaveLength(2);
  });

  it("rapport d'utilisation sans campagne : on ne conclut ni « absente » ni « présente »", async () => {
    await replaced();
    const { xiboLayoutId } = await screen();
    b.mock.control({ type: "http", path: USAGE, method: "GET", body: JSON.stringify([{ layoutId: xiboLayoutId, layout: "x" }]), contentType: "application/json" });
    const result = await reconcileScreens(b.deps, { screenIds: [b.ids.screen1] });
    expect(result.outcomes).toMatchObject([{ status: "checked", skipped: ["events:always"] }]);
    expect((await drifts()).map((d) => d.key)).not.toContain("always_event_missing");
  });

  it("événement vraiment absent : toujours signalé", async () => {
    const [own] = await eventIds();
    await b.xibo.deleteScheduleEvent(own!);
    await anotherLayout();
    await check();
    expect(await drifts()).toEqual([{ client: b.ids.A, key: "always_event_missing" }]);
  });
});

describe("journal : tâche retirée ou reprise (point 6)", () => {
  async function lines(change: (id: string) => Promise<unknown>) {
    await assign(b.ids.screen1, b.ids.A);
    b.logs.length = 0;
    await runNextJob(b.deps, {
      prepare_screen: {
        async run(run) {
          await change(run.job.id);
          expect(await run.extendLease()).toBe(false);
          return { status: "succeeded" };
        },
      },
    });
    return b.logs.map((l) => l.message).filter((m) => m.startsWith("Tâche "));
  }

  it("retirée (vignette d'un média supprimé) : dite « retirée », jamais « reprise par un autre worker »", async () => {
    const found = await lines((id) => b.handle.db.delete(jobs).where(eq(jobs.id, id)));
    expect(found).toEqual([expect.stringMatching(/bail perdu \(retirée entre-temps\)\.$/), expect.stringMatching(/: retirée entre-temps, résultat non écrit\.$/)]);
  });

  it("déjà close par ailleurs", async () => {
    const found = await lines((id) => b.handle.db.update(jobs).set({ status: "failed", runAfter: null }).where(eq(jobs.id, id)));
    expect(found).toEqual([expect.stringContaining("(déjà close entre-temps)"), expect.stringContaining(": déjà close entre-temps, résultat")]);
  });

  it("bail repris : toujours dite « reprise par un autre worker »", async () => {
    const found = await lines((id) => b.handle.db.update(jobs).set({ runAfter: new Date(Date.now() + 999_000) }).where(eq(jobs.id, id)));
    expect(found).toEqual([expect.stringContaining("(reprise par un autre worker)"), expect.stringContaining(": reprise par un autre worker, résultat")]);
  });
});
