// T74 : écran qui s'éteint pendant une série de coupures rapprochées, avec la
// vraie synchro, le vrai signe de vie (relu en base), les vraies alertes et le
// vrai envoi d'e-mails (faux transport), contre le Xibo simulé.
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, expect, it } from "vitest";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { loadClientAlerts } from "@/server/alerts/view";
import { createDataAccess } from "@/server/auth";
import { alerts, serviceHeartbeat } from "@/server/db/schema";
import { loadScreensOverview } from "@/server/screens/overview";
import { readWorkerConfig } from "./config";
import { recordHeartbeat } from "./heartbeat";
import { createAlertNotifier, type AlertMail, type AlertNotifier } from "./notify";
import { syncScreens } from "./sync";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const MIN = 60_000;
let b: Bench;
let start: number;
let minute: number;
let mails: AlertMail[];
let notifier: AlertNotifier;
/** Écrans allumés et dernier contact (minute). 1 et 3 : client A ; 2 : client B. */
let on: Record<number, boolean>;
let contact: Record<number, number>;

beforeEach(async () => {
  b = await createBench({ syncIntervalMs: MIN });
  start = Math.floor(Date.now() / 1000) * 1000;
  minute = 0;
  mails = [];
  on = { 1: true, 2: true, 3: true };
  contact = { 1: 0, 2: 0, 3: 0 };
  notifier = createAlertNotifier({
    config: readAlertEmailConfig({
      ALERT_SMTP_URL: "smtp://smtp.example.com:25",
      ALERT_EMAIL_TO: "equipe@example.com",
      ALERT_EMAIL_FROM: "tevee@example.com",
    }),
    mailer: { send: async (mail) => void mails.push(mail) },
  });
  const real = b.deps.xibo;
  b.deps.xibo = new Proxy(real, {
    get(target, key) {
      if (key !== "listDisplays") return Reflect.get(target, key, target) as unknown;
      return async (...args: Parameters<typeof real.listDisplays>) =>
        (await real.listDisplays(...args)).map((d) => ({
          ...d,
          mediaInventoryStatus: 1,
          lastAccessed: (start + contact[d.displayId]! * MIN) / 1000,
          loggedIn: minute - contact[d.displayId]! <= 10 ? (1 as const) : (0 as const),
        }));
    },
  });
});
afterEach(() => b.close());
afterAll(closeSharedDatabase);

/** Une minute. `down` : Xibo est arrêté pour tout le monde. */
async function tick(down: boolean) {
  minute += 1;
  b.shift(start + minute * MIN - Date.now());
  if (!down) for (const id of [1, 2, 3]) if (on[id] && (minute + id) % 5 === 0) contact[id] = minute;
  b.mock.clearFaults();
  if (down) b.mock.control({ type: "http", path: "/api/display", status: 500 });
  const { ok } = await syncScreens(b.deps);
  expect(ok, `minute ${minute}`).toBe(!down);
  await recordHeartbeat(b.deps, ok);
  await notifier.run(b.deps);
}
const data = () => createDataAccess(b.handle.db);
async function shown(who: "a" | "b") {
  const { screens: cards } = await loadScreensOverview(b.ctx[who], b.deps.now(), { data: data(), offlineAfterMinutes: 10 });
  return Object.fromEntries(cards.map((c) => [c.name, c.state]));
}
const alertsOf = (screenId: string) =>
  b.handle.db.select().from(alerts).where(and(eq(alerts.type, "screen_offline"), eq(alerts.targetId, screenId)));

it("Xibo arrêté 1 min toutes les 8 min : l'écran éteint a son alerte et un seul e-mail, les allumés jamais, worker relancé compris", async () => {
  let first: number | null = null;
  for (let i = 0; i < 110; i++) {
    if (minute === 30) on[3] = false;
    // Worker relancé à chaque tour : tout vient de la ligne en base, rien de la mémoire.
    b.deps = { ...b.deps };
    const down = minute + 1 > 16 && (minute + 1) % 8 === 0;
    await tick(down);
    const a = await shown("a");
    expect(a.Vitrine, `minute ${minute}`).not.toBe("offline");
    expect((await shown("b")).Comptoir, `minute ${minute}`).not.toBe("offline");
    if (a.Caisse === "offline") first ??= minute;
    else if (first !== null) expect.fail(`blanchi à la minute ${minute}`);
  }
  expect(first).not.toBeNull();
  expect(first! - 30).toBeLessThanOrEqual(33);
  expect(await alertsOf(b.ids.screen3)).toMatchObject([{ resolved: false, clientId: b.ids.A }]);
  expect(await alertsOf(b.ids.screen1)).toEqual([]);
  expect(await alertsOf(b.ids.screen2)).toEqual([]);
  expect(mails).toHaveLength(1);
  // Isolation : l'alerte de A n'apparaît jamais chez B.
  const other = await loadClientAlerts(b.ctx.b, b.deps.now(), { data: data(), offlineAfterMinutes: 10 });
  expect([...other.open, ...other.recent]).toEqual([]);

  // Rallumé : en ligne, alerte fermée.
  on[3] = true;
  for (let i = 0; i < 6; i++) await tick(false);
  expect(await shown("a")).toMatchObject({ Caisse: "online" });
  expect(await alertsOf(b.ids.screen3)).toMatchObject([{ resolved: true }]);

  // Calme de plus de 10 min puis nouvelle coupure : les anciennes fenêtres sont effacées en base.
  expect((await b.handle.db.select().from(serviceHeartbeat))[0]!.contactWindows).not.toBeNull();
  for (let i = 0; i < 12; i++) await tick(false);
  await tick(true);
  await tick(false);
  expect((await b.handle.db.select().from(serviceHeartbeat))[0]!.contactWindows).toBeNull();
}, 120_000);

it("intervalle de contact lu dans les réglages ; valeur invalide : 5 min, jamais d'erreur au démarrage", () => {
  expect(readWorkerConfig({}).collectIntervalMinutes).toBe(5);
  expect(readWorkerConfig({ SCREEN_COLLECT_INTERVAL_MIN: "10" }).collectIntervalMinutes).toBe(10);
  expect(readWorkerConfig({ SCREEN_COLLECT_INTERVAL_MIN: "souvent" }).collectIntervalMinutes).toBe(5);
});
