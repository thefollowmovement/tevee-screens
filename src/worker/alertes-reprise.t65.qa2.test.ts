// QA T65 (tour 2) : l'ouverture des alertes « hors ligne » est retenue après une
// interruption. On cherche l'excès inverse : écran vraiment éteint qui n'alerte
// plus jamais, alerte en double, alerte qui ne se referme pas. Vraie synchro et
// vrai signe de vie ; seuls les contacts des écrans sont modélisés.
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { alerts, serviceHeartbeat } from "@/server/db/schema";
import { recordHeartbeat } from "./heartbeat";
import { createWorkerLoop } from "./loop";
import { syncScreens } from "./sync";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const MIN = 60_000;
/** Un écran allumé ne recontacte Xibo que 3 minutes après le retour de Xibo. */
const RECONTACT_MIN = 3;

let b: Bench;
let start: number;
let minute: number;
let xiboUp: boolean;
let xiboBackAt: number;
/** Dernier contact (minute) : écran 1 toujours allumé ; écran 3 selon `alive`. */
let contact: { on: number; off: number };
let alive: boolean;

beforeEach(async () => {
  b = await createBench({ syncIntervalMs: MIN });
  start = Date.now();
  minute = 0;
  xiboUp = true;
  xiboBackAt = Number.NEGATIVE_INFINITY;
  contact = { on: 0, off: -120 };
  alive = false;
  const real = b.deps.xibo;
  b.deps.xibo = new Proxy(real, {
    get(target, key) {
      if (key !== "listDisplays") return Reflect.get(target, key, target) as unknown;
      return async (...args: Parameters<typeof real.listDisplays>) => {
        const list = await target.listDisplays(...args);
        return list.map((d) => {
          const at = d.displayId === 1 ? contact.on : contact.off;
          return {
            ...d,
            mediaInventoryStatus: 1,
            lastAccessed: Math.floor((start + at * MIN) / 1000),
            loggedIn: minute - at <= 5 ? (1 as const) : (0 as const),
          };
        });
      };
    },
  });
});
afterEach(() => b.close());
afterAll(closeSharedDatabase);

function cutXibo() {
  if (!xiboUp) return;
  xiboUp = false;
  b.mock.control({ type: "http", path: "/api/display", status: 500 });
}
function restoreXibo() {
  if (xiboUp) return;
  xiboUp = true;
  xiboBackAt = minute;
  b.mock.clearFaults();
}

/** Une minute passe ; `sync` : le worker fait sa synchro à la fin. */
async function tick(sync = true) {
  minute += 1;
  b.shift(start + minute * MIN - Date.now());
  if (xiboUp && minute - xiboBackAt >= RECONTACT_MIN) {
    contact.on = minute;
    if (alive) contact.off = minute;
  }
  if (!sync) return;
  const { ok } = await syncScreens(b.deps);
  await recordHeartbeat(b.deps, ok);
}
async function ticks(n: number, sync = true) {
  for (let i = 0; i < n; i++) await tick(sync);
}
const offlineOf = (screenId: string) =>
  b.handle.db
    .select()
    .from(alerts)
    .where(and(eq(alerts.type, "screen_offline"), eq(alerts.targetId, screenId)));
const open = async (screenId = b.ids.screen3) => (await offlineOf(screenId)).filter((a) => !a.resolved);

/** Tirage reproductible (mulberry32). */
function random(seed: number) {
  let s = seed;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

describe("écran vraiment éteint : l'alerte finit toujours par s'ouvrir", () => {
  it("premier démarrage (aucun signe de vie) : alerte dès la première synchro", async () => {
    expect(await b.handle.db.select().from(serviceHeartbeat)).toEqual([]);
    await tick();
    expect(await open()).toHaveLength(1);
  });

  it("premier démarrage avec Xibo en panne : alerte après le délai qui suit la première réussite", async () => {
    cutXibo();
    await ticks(5);
    restoreXibo();
    await ticks(10);
    expect(await open()).toHaveLength(0);
    await ticks(2);
    expect(await open()).toHaveLength(1);
  });

  it("worker redémarré chaque minute (vraie boucle relancée) : pas de reprise à chaque fois, une seule alerte", async () => {
    alive = true;
    const restart = async () => {
      await tick(false);
      let beats = 0;
      const loop = createWorkerLoop(b.deps, {}, {
        sync: syncScreens,
        runJob: async () => false,
        heartbeat: async (deps, ok) => {
          await recordHeartbeat(deps, ok);
          beats++;
          loop.stop();
        },
      });
      await loop.run();
      expect(beats).toBe(1);
    };
    for (let i = 0; i < 3; i++) await restart();
    alive = false;
    // Dernier contact arrondi à la seconde par Xibo : à 10 min pile, le seuil est déjà passé.
    for (let i = 0; i < 9; i++) await restart();
    expect(await open()).toHaveLength(0);
    for (let i = 0; i < 4; i++) await restart();
    expect(await offlineOf(b.ids.screen3)).toHaveLength(1);
    expect(await offlineOf(b.ids.screen1)).toEqual([]);
  });

  it("redémarrages espacés de 4 min (sous le seuil d'interruption) : alerte quand même", async () => {
    alive = true;
    await tick();
    alive = false;
    for (let i = 0; i < 4; i++) {
      await ticks(3, false);
      await tick();
    }
    expect(await open()).toHaveLength(1);
  });

  it("boucle retenue 6 min par chaque tâche, dix fois de suite : alerte 11 min au plus après la dernière", async () => {
    await b.handle.db.insert(serviceHeartbeat).values({ lastRunAt: new Date(start), lastSyncOkAt: new Date(start) });
    for (let i = 0; i < 10; i++) {
      await ticks(5, false);
      await tick();
    }
    await ticks(11);
    expect(await offlineOf(b.ids.screen3)).toHaveLength(1);
  });

  it("écran qui s'éteint PENDANT la reprise : alerte une fois son propre seuil passé", async () => {
    alive = true;
    await ticks(2);
    await ticks(60, false);
    await ticks(4);
    const offAt = minute;
    alive = false;
    await ticks(9);
    expect(minute - offAt).toBe(9);
    expect(await open()).toHaveLength(0);
    await ticks(2);
    expect(await open()).toHaveLength(1);
  });

  it.each([2, 5, 6, 12, 30])("synchro toutes les %i min : alerte au plus un intervalle après le seuil, y compris après une panne", async (every) => {
    b.deps.config.syncIntervalMs = every * MIN;
    const turn = async () => {
      await ticks(every - 1, false);
      await tick();
    };
    alive = true;
    await turn();
    alive = false;
    const offAt = minute;
    while (minute - offAt <= 10) await turn();
    expect(await offlineOf(b.ids.screen3)).toHaveLength(1);

    // L'écran revient : l'alerte se ferme. Puis une synchro ratée et une vraie extinction.
    alive = true;
    await turn();
    expect(await open()).toHaveLength(0);
    cutXibo();
    await turn();
    restoreXibo();
    alive = false;
    const backAt = minute;
    while (minute - backAt <= every + 10) await turn();
    expect(await open()).toHaveLength(1);
    expect(await offlineOf(b.ids.screen3)).toHaveLength(2);
  });

  it("signe de vie daté d'une heure dans le futur (horloge corrigée) : n'empêche pas l'alerte", async () => {
    const future = new Date(start + 60 * MIN);
    await b.handle.db.insert(serviceHeartbeat).values({ lastRunAt: future, lastSyncOkAt: future, resumedAt: future });
    await tick();
    expect(await open()).toHaveLength(1);
  });
});

describe("pas de doublon, fermeture même pendant la reprise", () => {
  it("alerte ouverte avant une longue interruption : reste unique, puis se ferme dès le retour de l'écran", async () => {
    await tick();
    const [before] = await open();
    await ticks(60, false);
    await ticks(4);
    expect(await offlineOf(b.ids.screen3)).toMatchObject([{ id: before!.id, resolved: false }]);
    // Encore dans le délai de reprise : la fermeture n'est pas retenue.
    alive = true;
    await tick();
    expect(await offlineOf(b.ids.screen3)).toMatchObject([{ id: before!.id, resolved: true }]);
  });

  it("alerte marquée comme traitée, puis interruption : la même coupure n'en rouvre pas une", async () => {
    await tick();
    const [before] = await open();
    await b.handle.db
      .update(alerts)
      .set({ resolved: true, resolvedAt: b.deps.now(), handledByUserId: b.ids.admin })
      .where(eq(alerts.id, before!.id));
    await ticks(60, false);
    await ticks(15);
    expect(await offlineOf(b.ids.screen3)).toHaveLength(1);
  });
});

describe("pannes tirées au hasard, 4 heures", () => {
  it.each([
    [1, 10, 1],
    [2, 10, 1],
    [3, 10, 2],
    [7, 30, 2],
  ])("tirage %i, seuil %i min, synchro toutes les %i min", async (seed, threshold, every) => {
    b.deps.config.offlineAfterMinutes = threshold;
    b.deps.config.syncIntervalMs = every * MIN;
    const rnd = random(seed);
    let workerUp = true;
    /** Minute depuis laquelle tout marche sans interruption. */
    let healthySince = 0;
    let offSince = minute - 120;
    let phaseEnd = 0;
    let openedOnce = 0;
    while (minute < 240) {
      if (minute >= phaseEnd) {
        const kind = rnd();
        const healthy = kind < 0.5;
        const xiboDown = (kind >= 0.5 && kind < 0.7) || kind >= 0.85;
        workerUp = healthy || kind < 0.7;
        if (xiboDown) cutXibo();
        else restoreXibo();
        healthySince = healthy ? minute : Number.POSITIVE_INFINITY;
        phaseEnd = minute + (healthy ? 5 + Math.floor(rnd() * 5 * threshold) : 1 + Math.floor(rnd() * 25));
        if (rnd() < 0.5) {
          alive = !alive;
          if (!alive) offSince = minute;
        }
      }
      const synced = workerUp && (minute + 1) % every === 0;
      await tick(synced);
      if (!synced) continue;
      const where = `tirage ${seed}, minute ${minute}`;
      // L'écran allumé n'a jamais d'alerte, même refermée.
      expect(await offlineOf(b.ids.screen1), where).toEqual([]);
      const rows = await offlineOf(b.ids.screen3);
      // Une alerte au plus par coupure.
      expect(new Set(rows.map((r) => r.episode)).size, where).toBe(rows.length);
      if (!xiboUp) continue;
      const opened = rows.filter((r) => !r.resolved);
      if (contact.off === minute) expect(opened, where).toEqual([]);
      const settled = minute - healthySince > threshold + 2 * every && minute - offSince > threshold + every;
      if (!alive && settled) {
        expect(opened, where).toHaveLength(1);
        openedOnce++;
      }
    }
    expect(openedOnce, "le tirage a bien exercé l'ouverture").toBeGreaterThan(0);
  });
});
