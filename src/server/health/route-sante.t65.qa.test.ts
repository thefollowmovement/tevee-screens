// QA T65 : la route de santé malmenée (méthodes, fuite d'information, base qui
// échoue ou se bloque pendant un martèlement, horloge décalée).
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { alerts, clients, serviceHeartbeat } from "@/server/db/schema";
import { createDatabase, type DatabaseHandle } from "@/server/db/unsafe-system";
import { createHealthCheck, HEALTH_CACHE_MS } from "@/server/health/check";
import type { Heartbeat } from "@/server/health/rules";
import { config as proxyConfig } from "@/proxy";

const state = vi.hoisted(() => ({ handle: undefined as unknown, touched: [] as string[] }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));
// La route ne doit lire ni cookie ni en-tête (pas de session, donc rien à deviner).
vi.mock("next/headers", () => ({
  headers: async () => void state.touched.push("headers"),
  cookies: async () => void state.touched.push("cookies"),
}));

const MIN = 60_000;
const fresh = (): Heartbeat => ({ lastRunAt: new Date(), lastSyncOkAt: new Date(), resumedAt: null });
let handle: DatabaseHandle;
beforeAll(async () => {
  handle = createDatabase("pglite:memory");
  await handle.migrate();
});
afterAll(() => handle.close());
beforeEach(async () => {
  vi.resetModules();
  state.handle = handle;
  state.touched = [];
  await handle.db.delete(serviceHeartbeat);
});

describe("route", () => {
  it("lecture seule : GET et rien d'autre (POST, PUT, PATCH, DELETE refusés par Next), sans cookie ni en-tête lu", async () => {
    const route = await import("@/app/api/sante/route");
    expect(Object.keys(route).filter((k) => /^[A-Z]+$/.test(k))).toEqual(["GET"]);
    // Aucun paramètre : ni la requête, ni l'adresse, ni `?x=1` ne changent la réponse.
    expect(route.GET).toHaveLength(0);
    await route.GET();
    expect(state.touched).toEqual([]);
  });

  it("hors du proxy : jamais redirigée vers la page de connexion", () => {
    for (const matcher of proxyConfig.matcher) {
      const pattern = new RegExp(`^${matcher.replace("/:path*", "(?:/.*)?")}$`);
      expect(pattern.test("/api/sante"), matcher).toBe(false);
    }
  });

  it("réponse identique au bit près avec ou sans clients et alertes en base, et entre toutes les pannes", async () => {
    const answer = async () => {
      vi.resetModules();
      const r = await (await import("@/app/api/sante/route")).GET();
      return JSON.stringify([r.status, await r.text(), [...r.headers]]);
    };
    const beat = (run: number, ok: number | null) =>
      handle.db.insert(serviceHeartbeat).values({ lastRunAt: new Date(Date.now() - run * MIN), lastSyncOkAt: ok === null ? null : new Date(Date.now() - ok * MIN) });
    await beat(0, 0);
    const fine = await answer();
    const [client] = await handle.db.insert(clients).values({ name: "Le Comptoir" }).returning();
    await handle.db.insert(alerts).values({ clientId: client!.id, type: "screen_offline", message: "x" });
    expect(await answer()).toBe(fine);
    const broken = new Set<string>();
    for (const [run, ok] of [[60, 60], [0, 60], [0, null], [-60, -60]] as const) {
      await handle.db.delete(serviceHeartbeat);
      await beat(run, ok);
      broken.add(await answer());
    }
    await handle.db.delete(serviceHeartbeat);
    broken.add(await answer());
    expect(broken.size).toBe(1);
    expect([...broken][0]).toContain("503");
  });

  it("migration pas encore passée (table absente) : 503 sans détail, jamais d'exception", async () => {
    // Base neuve, sans aucune table.
    const { PGlite } = await import("@electric-sql/pglite");
    const { drizzle } = await import("drizzle-orm/pglite");
    const empty = new PGlite();
    try {
      state.handle = { db: drizzle({ client: empty }) };
      const r = await (await import("@/app/api/sante/route")).GET();
      expect(r.status).toBe(503);
      expect(await r.text()).toBe('{"ok":false}');
    } finally {
      await empty.close();
    }
  });
});

describe("martèlement", () => {
  it("base en panne : 1000 appels dans la même seconde = une seule tentative ; puis une toutes les 5 s", async () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    try {
      const read = vi.fn(async (): Promise<Heartbeat | null> => {
        throw new Error("connexion refusée");
      });
      const check = createHealthCheck(read);
      const burst = async () => Promise.all(Array.from({ length: 1000 }, () => check()));
      expect((await burst()).some(Boolean)).toBe(false);
      expect(read).toHaveBeenCalledTimes(1);
      for (let i = 0; i < 12; i++) {
        vi.advanceTimersByTime(HEALTH_CACHE_MS);
        await burst();
      }
      expect(read).toHaveBeenCalledTimes(13);
      // La base revient : 200 à la lecture suivante.
      read.mockImplementation(async () => fresh());
      vi.advanceTimersByTime(HEALTH_CACHE_MS);
      expect(await check()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("base bloquée : tous les appels en attente sont libérés ensemble au délai, une seule lecture", async () => {
    const read = vi.fn(() => new Promise<Heartbeat | null>(() => undefined));
    const check = createHealthCheck(read, { timeoutMs: 50 });
    const startedAt = performance.now();
    const answers = await Promise.all(Array.from({ length: 200 }, () => check()));
    expect(performance.now() - startedAt).toBeLessThan(2_000);
    expect(answers.some(Boolean)).toBe(false);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("lecture qui échoue APRÈS le délai : pas d'erreur non attrapée, la vérification repart", async () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      let fail!: (error: Error) => void;
      const read = vi.fn((): Promise<Heartbeat | null> => new Promise((_, reject) => (fail = reject)));
      const check = createHealthCheck(read, { timeoutMs: 10 });
      expect(await check()).toBe(false);
      fail(new Error("connexion perdue"));
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).not.toHaveBeenCalled();
      read.mockImplementation(async () => fresh());
      vi.advanceTimersByTime(HEALTH_CACHE_MS);
      expect(await check()).toBe(true);
    } finally {
      process.off("unhandledRejection", unhandled);
      vi.useRealTimers();
    }
  });
});
