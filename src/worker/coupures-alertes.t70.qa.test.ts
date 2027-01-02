// QA T70 : mêmes coupures, avec la vraie synchro, le vrai signe de vie, les
// vraies alertes et le vrai envoi d'e-mails (faux transport), contre le Xibo
// simulé. Pages et alertes doivent dire la même chose, sans doublon, chaque
// client ne voyant que les siennes.
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadClientAlerts } from "@/server/alerts/view";
import { readAlertEmailConfig } from "@/server/alerts/email-config";
import { createDataAccess } from "@/server/auth";
import { alerts, screens, serviceHeartbeat } from "@/server/db/schema";
import { loadScreensOverview } from "@/server/screens/overview";
import { createXiboClient } from "@/server/xibo";
import { MOCK_XIBO_CLIENT_SECRET } from "../../mock-xibo/defaults";
import { recordHeartbeat } from "./heartbeat";
import { createAlertNotifier, type AlertMail, type AlertNotifier } from "./notify";
import { syncScreens } from "./sync";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const MIN = 60_000;
type Mode = "sain" | "worker" | "500" | "lent" | "jeton" | "xibo" | "tout";

let b: Bench;
let start: number;
let minute: number;
let mode: Mode;
let mails: AlertMail[];
let notifier: AlertNotifier;
/** Écrans allumés et dernier contact (minute). 1 et 3 : client A ; 2 : client B. */
let on: Record<number, boolean>;
let contact: Record<number, number>;

beforeEach(async () => {
  b = await createBench({ syncIntervalMs: MIN });
  start = Math.floor(Date.now() / 1000) * 1000;
  minute = 0;
  mode = "sain";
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
  // Machine chargée : patient quand Xibo marche, impatient seulement quand il est lent exprès.
  const client = (timeoutMs: number) =>
    createXiboClient({ url: b.mock.url, clientId: "exemple", clientSecret: MOCK_XIBO_CLIENT_SECRET, retries: 0, retryBaseDelayMs: 0, timeoutMs });
  const patient = client(30_000);
  const impatient = client(200);
  b.deps.xibo = new Proxy(real, {
    get(target, key) {
      if (key !== "listDisplays") return Reflect.get(target, key, target) as unknown;
      return async (...args: Parameters<typeof real.listDisplays>) =>
        (await (mode === "lent" ? impatient : patient).listDisplays(...args)).map((d) => ({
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

const workerUp = () => mode !== "worker" && mode !== "tout";

function set(next: Mode) {
  if (next === mode) return;
  mode = next;
  b.mock.clearFaults();
  if (next === "500" || next === "xibo") b.mock.control({ type: "http", path: "/api/display", status: 500 });
  // Jeton expiré et refus d'en donner un autre.
  if (next === "jeton") {
    b.mock.control({ type: "expireTokens" });
    b.mock.control({ type: "http", path: "/api/authorize/access_token", status: 500 });
  }
  if (next === "lent") b.mock.control({ type: "http", path: "/api/display", delayMs: 1500 });
}

async function tick() {
  minute += 1;
  b.shift(start + minute * MIN - Date.now());
  // Les écrans ne perdent Xibo que s'il est vraiment arrêté, pas s'il ne refuse que nos appels.
  if (mode !== "xibo" && mode !== "tout") for (const id of [1, 2, 3]) if (on[id] && (minute + id) % 3 === 0) contact[id] = minute;
  if (!workerUp()) return;
  const { ok } = await syncScreens(b.deps);
  expect(ok, `minute ${minute}, ${mode}`).toBe(mode === "sain");
  await recordHeartbeat(b.deps, ok);
  await notifier.run(b.deps);
}
async function ticks(n: number, each: () => Promise<void> = async () => {}) {
  for (let i = 0; i < n; i++) {
    await tick();
    await each();
  }
}
const data = () => createDataAccess(b.handle.db);
async function shown(who: "a" | "b" = "a") {
  const { screens: cards } = await loadScreensOverview(b.ctx[who], b.deps.now(), { data: data(), offlineAfterMinutes: 10 });
  return Object.fromEntries(cards.map((c) => [c.name, c.state]));
}
const offlineOf = (screenId: string) =>
  b.handle.db.select().from(alerts).where(and(eq(alerts.type, "screen_offline"), eq(alerts.targetId, screenId)));
/** E-mails qui citent l'alerte « ne répond plus » de cet écran. */
const mailsFor = (name: string) => mails.filter((m) => JSON.stringify(m).includes(`« ${name} » (Xibo) ne répond plus`)).length;

describe.each(["worker", "500", "lent", "jeton", "xibo", "tout"] as const)("coupure « %s »", (fault) => {
  it("35 min, reprise, puis une synchro perdue sur deux : même alerte, un seul e-mail, état juste", async () => {
    await ticks(3);
    on[3] = false;
    await ticks(15);
    expect(await shown()).toEqual({ Vitrine: "online", Caisse: "offline" });
    const before = await offlineOf(b.ids.screen3);
    expect(before).toMatchObject([{ resolved: false }]);
    expect(before[0]!.notifiedAt).not.toBeNull();
    expect(mailsFor("Caisse")).toBe(1);

    set(fault);
    await ticks(35);
    expect(await shown()).toEqual({ Vitrine: "unknown", Caisse: "unknown" });

    const check = async () => {
      const a = await shown();
      expect(a.Caisse, `minute ${minute}`).toBe("offline");
      expect(a.Vitrine, `minute ${minute}`).not.toBe("offline");
    };
    set("sain");
    await ticks(2, check);
    for (let i = 0; i < 12; i++) {
      set(fault);
      await ticks(1, check);
      set("sain");
      await ticks(1, check);
    }
    await ticks(14, check);
    // Ligne intacte : ni fermée, ni rouverte, ni renvoyée.
    expect(await offlineOf(b.ids.screen3)).toEqual(before);
    expect(mailsFor("Caisse")).toBe(1);
    expect(await offlineOf(b.ids.screen1)).toEqual([]);

    on[3] = true;
    await ticks(3);
    expect(await shown()).toMatchObject({ Caisse: "online" });
    expect(await offlineOf(b.ids.screen3)).toMatchObject([{ id: before[0]!.id, resolved: true }]);
  }, 120_000);
});

it("alerte traitée à la main pendant la coupure : pas rouverte à la reprise, pas de second e-mail", async () => {
  on[3] = false;
  await ticks(15);
  set("xibo");
  await ticks(20);
  await b.handle.db
    .update(alerts)
    .set({ resolved: true, resolvedAt: b.deps.now(), handledByUserId: b.ids.admin })
    .where(and(eq(alerts.type, "screen_offline"), eq(alerts.targetId, b.ids.screen3)));
  set("sain");
  await ticks(15);
  expect(await shown()).toMatchObject({ Caisse: "offline" });
  expect(await offlineOf(b.ids.screen3)).toHaveLength(1);
  expect(mailsFor("Caisse")).toBe(1);
});

it("éteint, alerté, revenu, éteint pendant une seconde coupure : deux alertes et deux e-mails, pas plus", async () => {
  on[3] = false;
  await ticks(15);
  set("tout");
  await ticks(20);
  on[3] = true;
  set("sain");
  await ticks(14);
  expect((await offlineOf(b.ids.screen3)).map((a) => a.resolved)).toEqual([true]);
  set("xibo");
  on[3] = false;
  await ticks(20);
  set("sain");
  await ticks(10, async () => {
    expect((await shown()).Caisse, `minute ${minute}`).toBe("unknown");
  });
  await ticks(3);
  expect(await shown()).toMatchObject({ Caisse: "offline", Vitrine: "online" });
  expect(await offlineOf(b.ids.screen3)).toHaveLength(2);
  expect(mailsFor("Caisse")).toBe(2);
  expect(mailsFor("Vitrine")).toBe(0);
});

it("isolation : éteint avant chez A, allumé chez B ; B ne voit ni l'écran ni l'alerte de A pendant la reprise", async () => {
  on[3] = false;
  await ticks(15);
  set("tout");
  await ticks(30);
  set("sain");
  await ticks(12, async () => {
    const view = await shown("b");
    expect(Object.keys(view)).toEqual(["Comptoir"]);
    expect(view.Comptoir).not.toBe("offline");
    const seen = await loadClientAlerts(b.ctx.b, b.deps.now(), { data: data(), offlineAfterMinutes: 10 });
    expect([...seen.open, ...seen.recent]).toEqual([]);
    const own = await loadClientAlerts(b.ctx.a, b.deps.now(), { data: data(), offlineAfterMinutes: 10 });
    expect(own.open.map((a) => a.screenId)).toEqual([b.ids.screen3]);
  });
});

it("écran éteint donné à un autre client pendant la coupure : l'alerte de A se ferme, celle de B s'ouvre à la reprise", async () => {
  on[3] = false;
  await ticks(15);
  set("xibo");
  await ticks(20);
  await b.handle.db.update(screens).set({ clientId: b.ids.B, restaurantId: null }).where(eq(screens.id, b.ids.screen3));
  set("sain");
  await ticks(2);
  const rows = await offlineOf(b.ids.screen3);
  expect(rows.map((r) => [r.clientId, r.resolved]).sort()).toEqual([[b.ids.A, true], [b.ids.B, false]].sort());
  const seen = await loadClientAlerts(b.ctx.a, b.deps.now(), { data: data(), offlineAfterMinutes: 10 });
  expect(seen.open).toEqual([]);
});

it("signe de vie impossible à enregistrer pendant la coupure, puis worker relancé : personne n'est accusé à tort", async () => {
  on[3] = false;
  await ticks(15);
  const { db } = b.handle;
  const broken = new Proxy(db, {
    get(target, key) {
      if (key === "insert") {
        return (table: unknown) => {
          if (table === serviceHeartbeat) throw new Error("base en lecture seule");
          return target.insert(table as typeof alerts);
        };
      }
      const value = Reflect.get(target, key, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  b.deps = { ...b.deps, db: broken };
  set("xibo");
  await ticks(20);
  set("sain");
  await tick();
  set("xibo");
  await ticks(8);
  // Relance : mémoire perdue, ligne vieille de 29 min en base.
  b.deps = { ...b.deps, db };
  set("sain");
  await ticks(14, async () => {
    expect(await shown(), `minute ${minute}`).toMatchObject({ Caisse: "offline" });
    expect((await shown()).Vitrine, `minute ${minute}`).not.toBe("offline");
  });
  expect(await offlineOf(b.ids.screen1)).toEqual([]);
  expect(await offlineOf(b.ids.screen3)).toHaveLength(1);
  expect(mailsFor("Caisse")).toBe(1);
});
