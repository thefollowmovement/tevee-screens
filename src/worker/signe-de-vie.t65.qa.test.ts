// QA T65 : pannes rejouées minute par minute, du Xibo simulé jusqu'à ce que
// lisent le commerçant et l'équipe Tevee. Vraie synchro et vrai signe de vie ;
// seuls les écrans sont modélisés : allumés, ils contactent Xibo chaque minute
// tant que Xibo marche, et seulement 3 minutes après son retour.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDataAccess, type AccessContext } from "@/server/auth";
import { loadAdminOverview } from "@/server/admin/overview";
import { loadClientAlerts } from "@/server/alerts/view";
import { alerts, screens, serviceHeartbeat } from "@/server/db/schema";
import { loadExpressPage } from "@/server/express/page-data";
import { screenStatesKnown, SERVICE_DOWN_AFTER_MS, serviceStatus } from "@/server/health/rules";
import { loadScreensOverview } from "@/server/screens/overview";
import { recordHeartbeat } from "./heartbeat";
import { syncScreens } from "./sync";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const state = vi.hoisted(() => ({ handle: undefined as unknown }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

const MIN = 60_000;
/** Un écran allumé ne recontacte Xibo que 3 minutes après son retour. */
const RECONTACT_MIN = 3;

let b: Bench;
let start: number;
let xiboUp: boolean;
let xiboBackAt: number;
let minute: number;
/** Dernier contact (minute) : écran 1 allumé, écran 3 éteint depuis 2 h. */
let lastContact: { on: number; off: number };
let offScreenAlive: boolean;

beforeEach(async () => {
  b = await createBench({ syncIntervalMs: MIN });
  state.handle = b.handle;
  start = Date.now();
  xiboUp = true;
  xiboBackAt = Number.NEGATIVE_INFINITY;
  minute = 0;
  lastContact = { on: 0, off: -120 };
  offScreenAlive = false;
  const real = b.deps.xibo;
  b.deps.xibo = new Proxy(real, {
    get(target, key) {
      if (key !== "listDisplays") return Reflect.get(target, key, target) as unknown;
      return async (...args: Parameters<typeof real.listDisplays>) =>
        (await target.listDisplays(...args)).map((d) => {
          const contact = d.displayId === 1 ? lastContact.on : lastContact.off;
          // Comme le CMS : « connecté » tombe à 0 quand le dernier contact vieillit.
          return { ...d, mediaInventoryStatus: 1, lastAccessed: Math.floor((start + contact * MIN) / 1000), loggedIn: minute - contact <= 5 ? (1 as const) : (0 as const) };
        });
    },
  });
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await b.close();
});
afterAll(closeSharedDatabase);

function cutXibo(fault: Parameters<Bench["mock"]["control"]>[0]) {
  xiboUp = false;
  b.mock.control(fault);
}
function restoreXibo() {
  xiboUp = true;
  xiboBackAt = minute;
  b.mock.clearFaults();
}

/** Une minute passe ; `worker` : le worker fait sa synchro. */
async function tick(worker = true) {
  minute += 1;
  b.shift(start + minute * MIN - Date.now());
  if (xiboUp && minute - xiboBackAt >= RECONTACT_MIN) {
    lastContact.on = minute;
    if (offScreenAlive) lastContact.off = minute;
  }
  if (!worker) return;
  const { ok } = await syncScreens(b.deps);
  await recordHeartbeat(b.deps, ok);
}
async function ticks(n: number, each?: () => Promise<void>, worker = true) {
  for (let i = 0; i < n; i++) {
    await tick(worker);
    await each?.();
  }
}

/** États affichés partout, pour l'écran allumé et l'écran éteint. */
async function seen(ctx: AccessContext = b.ctx.a) {
  const now = new Date(start + minute * MIN + 1_000);
  const data = createDataAccess(b.handle.db);
  const [mine, express, admin, notices, heartbeat] = await Promise.all([
    loadScreensOverview(ctx, now, { data }),
    loadExpressPage(ctx, now, { data }),
    loadAdminOverview(b.ctx.admin, now, { data }),
    loadClientAlerts(ctx, now, { data }),
    data.serviceHeartbeat.get(ctx),
  ]);
  const of = (id: string) => {
    const states = new Set([
      mine.screens.find((s) => s.id === id)!.state,
      express.screens.find((s) => s.id === id)!.state,
    ]);
    expect(states.size, "même état dans Mes écrans et Diffusion express").toBe(1);
    return [...states][0]!;
  };
  return {
    on: of(b.ids.screen1),
    off: of(b.ids.screen3),
    mine,
    adminRow: admin.clients.find((c) => c.id === b.ids.A)!,
    admin,
    notices,
    known: screenStatesKnown(heartbeat, now),
    service: serviceStatus(heartbeat, now, SERVICE_DOWN_AFTER_MS).kind,
  };
}

/** L'écran allumé n'est accusé nulle part. */
async function nobodyWronglyAccused() {
  const s = await seen();
  const where = `minute ${minute}`;
  expect(s.on, where).not.toBe("offline");
  expect(s.mine.screens.find((c) => c.id === b.ids.screen1)!.offlineFor, where).toBeNull();
  for (const alert of s.notices.open.filter((a) => a.screenId === b.ids.screen1)) {
    expect(alert.text, where).not.toMatch(/vérifiez|ne répond plus/);
  }
  if (!s.known) {
    expect(s.off, where).toBe("unknown");
    expect(s.adminRow.offlineCount, where).toBe(0);
    expect(s.notices.open.map((a) => a.text).join(), where).not.toMatch(/vérifiez|ne répond plus/);
  }
}

describe.each([
  ["1", "seuil très court"],
  ["10", "seuil par défaut"],
  ["30", "seuil long"],
])("SCREEN_OFFLINE_AFTER_MIN=%s (%s)", (threshold) => {
  beforeEach(() => {
    vi.stubEnv("SCREEN_OFFLINE_AFTER_MIN", threshold);
    b.deps.config.offlineAfterMinutes = Number(threshold);
  });
  const grace = Math.max(Number(threshold), 5);

  it("Xibo en panne 40 min puis de retour : l'écran allumé n'est jamais accusé, l'écran éteint est signalé de nouveau", async () => {
    await ticks(2);
    expect(await seen()).toMatchObject({ on: "online", off: "offline", service: "ok" });
    cutXibo({ type: "http", path: "/api/display", status: 500 });
    await ticks(40, nobodyWronglyAccused);
    expect(await seen()).toMatchObject({ on: "unknown", off: "unknown", service: "xibo_unreachable" });
    restoreXibo();
    await ticks(grace + 1, nobodyWronglyAccused);
    const after = await seen();
    expect(after).toMatchObject({ on: "online", service: "ok", known: true });
    await ticks(1);
    expect(await seen()).toMatchObject({ on: "online", off: "offline" });
  });

  it("worker arrêté 5 h puis relancé, Xibo marchait : l'écran allumé est en ligne dès la première synchro, l'éteint est signalé ensuite", async () => {
    await ticks(2);
    await ticks(300, undefined, false);
    await nobodyWronglyAccused();
    expect(await seen()).toMatchObject({ on: "unknown", off: "unknown", service: "worker_silent" });
    await tick();
    expect(await seen()).toMatchObject({ on: "online", off: "unknown", service: "ok" });
    await ticks(grace + 1, nobodyWronglyAccused);
    expect(await seen()).toMatchObject({ on: "online", off: "offline" });
  });
});

describe("pannes particulières", () => {
  it("serveur entier arrêté (Xibo ET worker), relancés ensemble : aucun écran allumé accusé dans les pages", async () => {
    await ticks(2);
    xiboUp = false;
    await ticks(60, undefined, false);
    restoreXibo();
    await ticks(15, nobodyWronglyAccused);
    expect(await seen()).toMatchObject({ on: "online", off: "offline" });
    // Toute alerte ouverte à tort sur l'écran allumé s'est refermée seule.
    const open = await b.handle.db.select().from(alerts).where(eq(alerts.targetId, b.ids.screen1));
    expect(open.every((a) => a.resolved)).toBe(true);
  });

  it("une seule synchro ratée : l'écran allumé reste « en ligne » à chaque minute ; pas de bandeau", async () => {
    await ticks(2);
    cutXibo({ type: "http", path: "/api/display", status: 500, times: 1 });
    xiboUp = true; // les écrans, eux, n'ont rien vu
    await tick();
    expect(await seen()).toMatchObject({ on: "online", off: "offline", service: "ok" });
    for (let i = 0; i < 12; i++) {
      await tick();
      expect(await seen()).toMatchObject({ on: "online", service: "ok" });
    }
    expect((await seen()).off).toBe("offline");
  });

  it("écran éteint PENDANT la panne : signalé après le retour, au plus tard à la fin du délai", async () => {
    offScreenAlive = true;
    await ticks(5);
    expect((await seen()).off).toBe("online");
    cutXibo({ type: "http", path: "/api/display", network: true });
    await ticks(20, nobodyWronglyAccused);
    offScreenAlive = false;
    restoreXibo();
    await ticks(12);
    expect(await seen()).toMatchObject({ on: "online", off: "offline" });
    // Et l'alerte s'ouvre bien.
    const opened = (await seen()).notices.open.filter((a) => a.screenId === b.ids.screen3);
    expect(opened).toHaveLength(1);
    expect(opened[0]!.text).toMatch(/vérifiez qu'il est allumé/);
  });

  it.each([
    ["503 partout", { type: "http", path: "/api/*", status: 503 }],
    ["connexion coupée", { type: "http", path: "/api/display", network: true }],
    ["page HTML d'un proxy à la place du JSON", { type: "http", path: "/api/display", body: "<html>maintenance</html>" }],
    ["réponse coupée au milieu", { type: "http", path: "/api/display", truncateBody: true }],
    ["réponse plus lente que le délai", { type: "http", path: "/api/display", delayMs: 1_500 }],
    ["identifiants refusés (401)", { type: "http", path: "/api/authorize/access_token", status: 401 }],
  ] as const)("%s : compte comme « Xibo ne répond pas », la dernière réussite ne bouge pas", async (_label, fault) => {
    await tick();
    const [before] = await b.handle.db.select().from(serviceHeartbeat);
    b.mock.control({ type: "expireTokens" });
    b.mock.control(fault);
    await tick();
    const [after] = await b.handle.db.select().from(serviceHeartbeat);
    expect(after!.lastSyncOkAt).toEqual(before!.lastSyncOkAt);
    expect(after!.lastRunAt.getTime()).toBeGreaterThan(before!.lastRunAt.getTime());
  });

  it("jeton expiré : renouvelé tout seul, ce n'est pas une panne", async () => {
    await tick();
    b.mock.control({ type: "expireTokens" });
    await tick();
    const [row] = await b.handle.db.select().from(serviceHeartbeat);
    expect(row).toMatchObject({ resumedAt: null });
    expect(row!.lastSyncOkAt).toEqual(row!.lastRunAt);
  });

  it("liste d'écrans vide mais valide : Xibo a répondu, pas de panne ; écran « introuvable » au 3e tour seulement", async () => {
    await tick();
    b.mock.control({ type: "http", path: "/api/display", body: "[]", contentType: "application/json" });
    await ticks(2);
    expect(await seen()).toMatchObject({ on: "online", service: "ok" });
    await tick();
    expect(await seen()).toMatchObject({ on: "missing", off: "missing" });
    // Le worker s'arrête ensuite : « introuvable » reste, sans devenir « hors ligne ».
    await ticks(30, undefined, false);
    expect(await seen()).toMatchObject({ on: "missing", off: "missing", service: "worker_silent" });
  });

  it("isolation pendant une panne : le commerce B ne voit que son écran, et rien de A", async () => {
    await ticks(2);
    await ticks(20, undefined, false);
    const now = new Date(start + minute * MIN);
    const mine = await loadScreensOverview(b.ctx.b, now, { data: createDataAccess(b.handle.db) });
    expect(mine.screens.map((s) => [s.id, s.state])).toEqual([[b.ids.screen2, "unknown"]]);
    const own = await b.handle.db.select({ id: screens.id }).from(screens).where(eq(screens.clientId, b.ids.B));
    expect(own).toEqual([{ id: b.ids.screen2 }]);
  });
});
