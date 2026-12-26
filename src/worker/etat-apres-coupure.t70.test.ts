// T70 : coupure de Xibo (ou arrêt du worker) puis reprise, contre le Xibo
// simulé. Écran éteint avant, éteint pendant, revenu : l'état des pages et les
// alertes du worker disent la même chose, sans alerte en double.
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess } from "@/server/auth";
import { alerts, screens, serviceHeartbeat } from "@/server/db/schema";
import { loadScreensOverview } from "@/server/screens/overview";
import { recordHeartbeat } from "./heartbeat";
import { syncScreens } from "./sync";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const MIN = 60_000;

let b: Bench;
let start: number;
let minute: number;
let xiboUp: boolean;
/** Minute du dernier contact de l'écran 1 (« Vitrine ») et de l'écran 3 (« Caisse »), toutes deux au client A. */
let seen: { 1: number; 3: number };

beforeEach(async () => {
  b = await createBench({ syncIntervalMs: MIN });
  start = Math.floor(Date.now() / 1000) * 1000;
  minute = 0;
  xiboUp = true;
  seen = { 1: 0, 3: 0 };
  const real = b.deps.xibo;
  b.deps.xibo = new Proxy(real, {
    get(target, key) {
      if (key !== "listDisplays") return Reflect.get(target, key, target) as unknown;
      return async (...args: Parameters<typeof real.listDisplays>) =>
        (await target.listDisplays(...args)).map((d) => {
          const contact = d.displayId === 1 || d.displayId === 3 ? seen[d.displayId] : minute;
          return {
            ...d,
            mediaInventoryStatus: 1,
            lastAccessed: (start + contact * MIN) / 1000,
            loggedIn: minute - contact <= 5 ? (1 as const) : (0 as const),
          };
        });
    },
  });
});
afterEach(() => b.close());
afterAll(closeSharedDatabase);

function xibo(up: boolean) {
  if (up === xiboUp) return;
  xiboUp = up;
  if (up) b.mock.clearFaults();
  else b.mock.control({ type: "http", path: "/api/display", status: 503 });
}

/** Avance jusqu'à la minute `to` ; `on` : écrans allumés, qui contactent Xibo dès qu'il répond. */
async function until(to: number, on: readonly (1 | 3)[], each: () => void | Promise<void> = () => {}) {
  while (minute < to) {
    minute += 1;
    b.shift(start + minute * MIN - Date.now());
    await each();
    if (xiboUp) for (const id of on) seen[id] = minute;
    await recordHeartbeat(b.deps, (await syncScreens(b.deps)).ok);
  }
}
/** État affiché au client A, tel que le lit « Mes écrans ». */
async function shown() {
  const { screens: cards } = await loadScreensOverview(b.ctx.a, b.deps.now(), { data: createDataAccess(b.handle.db), offlineAfterMinutes: 10 });
  return { vitrine: cards.find((c) => c.name === "Vitrine")!.state, caisse: cards.find((c) => c.name === "Caisse")!.state };
}
const offlineAlerts = (screenId: string) =>
  b.handle.db.select().from(alerts).where(and(eq(alerts.type, "screen_offline"), eq(alerts.targetId, screenId)));

describe("coupure de Xibo de 30 min, puis reprise", () => {
  it("éteint avant : hors ligne dès la reprise, la même alerte reste ouverte, intacte", async () => {
    await until(20, [1]);
    expect(await shown()).toEqual({ vitrine: "online", caisse: "offline" });
    const before = await offlineAlerts(b.ids.screen3);
    expect(before).toMatchObject([{ resolved: false }]);

    xibo(false);
    await until(50, [1]);
    expect(await shown()).toEqual({ vitrine: "unknown", caisse: "unknown" });
    xibo(true);
    // Vitrine ne recontacte Xibo que 6 min après son retour : jamais accusée.
    for (let to = 51; to <= 56; to++) {
      await until(to, []);
      expect(await shown(), `minute ${to}`).toEqual({ vitrine: "unknown", caisse: "offline" });
    }
    for (let to = 57; to <= 75; to++) {
      await until(to, [1]);
      expect(await shown(), `minute ${to}`).toEqual({ vitrine: "online", caisse: "offline" });
    }
    expect(await offlineAlerts(b.ids.screen3)).toEqual(before);
    expect(await offlineAlerts(b.ids.screen1)).toEqual([]);
  });

  it("éteint pendant : inconnu pendant tout le délai, puis hors ligne avec une seule alerte", async () => {
    await until(20, [1, 3]);
    xibo(false);
    await until(50, []);
    xibo(true);
    await until(60, [1], async () => {
      if (minute > 51) expect((await shown()).caisse, `minute ${minute}`).toBe("unknown");
      expect(await offlineAlerts(b.ids.screen3)).toEqual([]);
    });
    await until(63, [1]);
    expect(await shown()).toEqual({ vitrine: "online", caisse: "offline" });
    expect(await offlineAlerts(b.ids.screen3)).toMatchObject([{ resolved: false }]);
  });

  it("éteint avant, revenu avec Xibo : en ligne tout de suite, alerte fermée", async () => {
    await until(20, [1]);
    xibo(false);
    await until(50, [1]);
    xibo(true);
    await until(51, [1, 3]);
    expect((await shown()).caisse).toBe("online");
    expect(await offlineAlerts(b.ids.screen3)).toMatchObject([{ resolved: true }]);
  });

  it("éteint avant, attribué à un client pendant la reprise : alerte sans attendre", async () => {
    await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, b.ids.screen3));
    await until(20, [1]);
    xibo(false);
    await until(50, [1]);
    xibo(true);
    await until(51, [1]);
    expect(await offlineAlerts(b.ids.screen3)).toEqual([]);
    await b.handle.db.update(screens).set({ clientId: b.ids.A }).where(eq(screens.id, b.ids.screen3));
    await until(52, [1]);
    expect(await offlineAlerts(b.ids.screen3)).toMatchObject([{ resolved: false, clientId: b.ids.A }]);
  });
});

describe("plusieurs coupures de suite", () => {
  it("Xibo rate une synchro sur deux pendant 1 h : éteint avant, toujours hors ligne ; allumé, jamais", async () => {
    await until(20, [1]);
    const before = await offlineAlerts(b.ids.screen3);
    for (let to = 21; to <= 80; to++) {
      xibo(to % 2 === 0);
      await until(to, to % 6 === 0 ? [1] : []);
      const now = await shown();
      expect(now.caisse, `minute ${to}`).toBe("offline");
      expect(now.vitrine, `minute ${to}`).not.toBe("offline");
    }
    expect(await offlineAlerts(b.ids.screen3)).toEqual(before);
    expect(await offlineAlerts(b.ids.screen1)).toEqual([]);
  });

  it("longue coupure, une synchro réussie, nouvelle coupure, reprise : un écran allumé pas encore revu n'est pas accusé", async () => {
    await until(20, [1]);
    xibo(false);
    await until(80, []);
    for (const [to, up] of [[81, true], [82, false], [83, true], [84, false], [85, true]] as const) {
      xibo(up);
      await until(to, []);
    }
    expect(await shown()).toEqual({ vitrine: "unknown", caisse: "offline" });
    expect(await offlineAlerts(b.ids.screen1)).toEqual([]);
  });
});

it("worker relancé après un long arrêt (mémoire vide) : la référence vient de la base", async () => {
  await until(20, [1]);
  const before = await offlineAlerts(b.ids.screen3);
  minute = 200;
  b.deps = { ...b.deps };
  await until(201, []);
  const [row] = await b.handle.db.select().from(serviceHeartbeat);
  expect(row!.okBeforeInterruptionAt!.getTime() - start).toBeGreaterThanOrEqual(20 * MIN);
  expect(row!.okBeforeInterruptionAt!.getTime() - start).toBeLessThan(21 * MIN);
  expect(await shown()).toEqual({ vitrine: "unknown", caisse: "offline" });
  expect(await offlineAlerts(b.ids.screen3)).toEqual(before);
  expect(await offlineAlerts(b.ids.screen1)).toEqual([]);
});
