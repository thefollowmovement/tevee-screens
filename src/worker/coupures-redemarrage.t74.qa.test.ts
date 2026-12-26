// QA T74 : vraie synchro, vraies alertes et vrai signe de vie en base, contre le
// Xibo simulé, pendant des séries de coupures tirées au hasard : erreurs 500,
// délais dépassés, worker arrêté quelques minutes puis relancé (nouvel objet
// `deps`, mémoire perdue), signe de vie impossible à écrire par moments.
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import { loadClientAlerts } from "@/server/alerts/view";
import { createDataAccess } from "@/server/auth";
import { alerts, serviceHeartbeat } from "@/server/db/schema";
import { loadScreensOverview } from "@/server/screens/overview";
import { recordHeartbeat } from "./heartbeat";
import { syncScreens } from "./sync";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const MIN = 60_000;
let b: Bench;
beforeEach(async () => {
  b = await createBench({ syncIntervalMs: MIN });
});
afterEach(() => b.close());
afterAll(closeSharedDatabase);

it.each([11, 12, 13])("tirage %i : écran éteint signalé chez son client seulement, écrans allumés jamais accusés, alerte jamais doublée ni fermée à tort", async (seed) => {
  let a = seed * 2_654_435;
  const r = (lo: number, hi: number) => {
    a = (Math.imul(a, 1664525) + 1013904223) >>> 0;
    return lo + Math.floor(((a >>> 8) / 2 ** 24) * (hi - lo + 1));
  };
  const start = Math.floor(Date.now() / 1000) * 1000;
  const DIES = 35 + r(0, 10);
  const END = DIES + 75;
  const plan: ("ok" | "500" | "silence" | "arret")[] = Array.from({ length: 25 }, () => "ok");
  while (plan.length <= END) {
    for (let i = r(7, 10); i > 0; i--) plan.push("ok");
    const kind = (["500", "silence", "arret"] as const)[r(0, 2)]!;
    for (let i = r(1, 2); i > 0; i--) plan.push(kind);
  }
  const every: Record<number, number> = { 1: r(2, 5), 2: 5, 3: r(1, 5) };
  const contact: Record<number, number> = { 1: 0, 2: 0, 3: 0 };
  let minute = 0;

  const real = b.deps.xibo;
  const xibo = new Proxy(real, {
    get(target, key) {
      if (key !== "listDisplays") return Reflect.get(target, key, target) as unknown;
      return async (...args: Parameters<typeof real.listDisplays>) => {
        if (plan[minute] === "silence") throw new Error("délai dépassé");
        return (await real.listDisplays(...args)).map((d) => ({
          ...d,
          mediaInventoryStatus: 1,
          loggedIn: 1 as const,
          lastAccessed: (start + contact[d.displayId]! * MIN) / 1000,
        }));
      };
    },
  });
  const db = b.handle.db;
  let readOnly = false;
  const flaky = new Proxy(db, {
    get(target, key) {
      if (key === "insert") {
        return (table: unknown) => {
          if (table === serviceHeartbeat && readOnly) throw new Error("base en lecture seule");
          return target.insert(table as typeof serviceHeartbeat);
        };
      }
      const value = Reflect.get(target, key, target) as unknown;
      return typeof value === "function" ? (value.bind(target) as unknown) : value;
    },
  });
  const worker = () => ({ ...b.deps, db: flaky, xibo });
  let deps = worker();
  const data = createDataAccess(db);
  const states = async (who: "a" | "b") =>
    Object.fromEntries((await loadScreensOverview(b.ctx[who], b.deps.now(), { data, offlineAfterMinutes: 10 })).screens.map((s) => [s.name, s.state]));
  const offlineAlerts = () => db.select().from(alerts).where(and(eq(alerts.type, "screen_offline")));

  let shownAt: number | null = null;
  let alertAt: number | null = null;
  for (minute = 1; minute <= END; minute++) {
    b.shift(start + minute * MIN - Date.now());
    const mode = plan[minute]!;
    // « 500 » : Xibo arrêté pour tout le monde ; sinon les écrans le joignent.
    if (mode !== "500") for (const id of [1, 2, 3]) if ((id !== 3 || minute < DIES) && (minute + id) % every[id]! === 0) contact[id] = minute;
    b.mock.clearFaults();
    if (mode === "500") b.mock.control({ type: "http", path: "/api/display", status: 500 });
    if (mode === "arret") deps = worker(); // relancé à la prochaine minute : plus rien en mémoire
    else {
      readOnly = r(1, 12) === 1;
      const { ok } = await syncScreens(deps);
      expect(ok).toBe(mode === "ok");
      await recordHeartbeat(deps, ok);
    }
    const mine = await states("a");
    expect([mine.Vitrine, (await states("b")).Comptoir], `minute ${minute}`).not.toContain("offline");
    const open = await offlineAlerts();
    if (mine.Caisse === "offline") shownAt ??= minute;
    else if (shownAt !== null) expect.fail(`blanchi à la minute ${minute} (${mode})`);
    if (minute < DIES) expect(open).toEqual([]);
    if (open.length > 0) {
      alertAt ??= minute;
      expect(open).toMatchObject([{ targetId: b.ids.screen3, clientId: b.ids.A, resolved: false }]);
    } else if (alertAt !== null) expect.fail("alerte disparue");
  }
  expect(shownAt).not.toBeNull();
  expect(alertAt).not.toBeNull();
  expect(Math.max(shownAt!, alertAt!) - DIES).toBeLessThanOrEqual(55);
  // L'autre client n'en sait rien.
  const other = await loadClientAlerts(b.ctx.b, b.deps.now(), { data, offlineAfterMinutes: 10 });
  expect(JSON.stringify(other)).not.toMatch(/Caisse|Vitrine/);
  expect(Object.keys(await states("b"))).toEqual(["Comptoir"]);
}, 120_000);
