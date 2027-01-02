// T65 : route de santé publique, sur la vraie garde et une base PGlite. La
// mémoire de 5 s est propre à chaque import du module : un import neuf par cas.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { serviceHeartbeat } from "@/server/db/schema";
import { createDatabase, type DatabaseHandle } from "@/server/db/unsafe-system";
import { createHealthCheck, HEALTH_CACHE_MS } from "@/server/health/check";
import type { Heartbeat } from "@/server/health/rules";

const state = vi.hoisted(() => ({ handle: undefined as unknown, opened: 0 }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => {
    state.opened++;
    if (state.handle instanceof Error) throw state.handle;
    return state.handle;
  },
}));

const MIN = 60_000;
let handle: DatabaseHandle;
beforeAll(async () => {
  handle = createDatabase("pglite:memory");
  await handle.migrate();
});
afterAll(() => handle.close());
beforeEach(async () => {
  vi.resetModules();
  state.handle = handle;
  state.opened = 0;
  await handle.db.delete(serviceHeartbeat);
});

const beat = (runAgo: number, okAgo: number | null) =>
  handle.db.insert(serviceHeartbeat).values({
    lastRunAt: new Date(Date.now() - runAgo * MIN),
    lastSyncOkAt: okAgo === null ? null : new Date(Date.now() - okAgo * MIN),
  });

async function call(): Promise<{ status: number; body: string; headers: Headers }> {
  const { GET } = await import("@/app/api/sante/route");
  const response = await GET();
  return { status: response.status, body: await response.text(), headers: response.headers };
}

describe("GET /api/sante", () => {
  it("tout va bien (seuil de 10 min, pas 5) : 200", async () => {
    await beat(9, 9);
    const r = await call();
    expect(r.status).toBe(200);
    expect(r.body).toBe('{"ok":true}');
    expect(r.headers.get("cache-control")).toBe("no-store");
  });

  it.each([
    ["worker jamais démarré", async (): Promise<void> => {}],
    ["worker silencieux", () => beat(11, 11)],
    ["Xibo injoignable", () => beat(0, 11)],
    ["Xibo jamais joint", () => beat(0, null)],
    [
      "base en panne",
      async () => {
        state.handle = { db: { select: (): never => { throw new Error("connexion refusée : mot de passe secret"); } } };
      },
    ],
    [
      "base mal réglée",
      async () => {
        state.handle = new Error("DATABASE_URL secret");
      },
    ],
  ] as const)("%s : 503, avec le même corps qui ne dit rien", async (_name, prepare) => {
    await prepare();
    const r = await call();
    expect(r.status).toBe(503);
    expect(r.body).toBe('{"ok":false}');
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect([...r.headers.keys()].sort()).toEqual(["cache-control", "content-type"]);
  });

  it("martelée : une seule lecture de la base", async () => {
    await beat(0, 0);
    const { GET } = await import("@/app/api/sante/route");
    const answers = await Promise.all(Array.from({ length: 50 }, () => GET()));
    expect(answers.every((r) => r.status === 200)).toBe(true);
    expect((await GET()).status).toBe(200);
    expect(state.opened).toBe(1);
  });
});

describe("vérification", () => {
  const fresh = (): Heartbeat => ({ lastRunAt: new Date(), lastSyncOkAt: new Date(), resumedAt: null });

  it("réponse relue après 5 s", async () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    try {
      const read = vi.fn(async (): Promise<Heartbeat | null> => fresh());
      const check = createHealthCheck(read);
      expect(await check()).toBe(true);
      read.mockResolvedValue(null);
      vi.advanceTimersByTime(HEALTH_CACHE_MS - 1);
      expect(await check()).toBe(true);
      vi.advanceTimersByTime(1);
      expect(await check()).toBe(false);
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("base bloquée : « en panne » après le délai, sans empiler les lectures ; repart quand elle répond", async () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    try {
      let answer!: (value: Heartbeat) => void;
      const read = vi.fn((): Promise<Heartbeat | null> => new Promise((resolve) => (answer = resolve)));
      const check = createHealthCheck(read, { timeoutMs: 20 });
      expect(await check()).toBe(false);
      for (let i = 0; i < 3; i++) {
        vi.advanceTimersByTime(HEALTH_CACHE_MS);
        expect(await check()).toBe(false);
      }
      expect(read).toHaveBeenCalledTimes(1);
      answer(fresh());
      await Promise.resolve();
      read.mockImplementation(async () => fresh());
      await new Promise((resolve) => setTimeout(resolve, 0));
      vi.advanceTimersByTime(HEALTH_CACHE_MS);
      expect(await check()).toBe(true);
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
