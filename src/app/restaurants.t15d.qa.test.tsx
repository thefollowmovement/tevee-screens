// QA T15d : « Ouvert 24 h/24 » par les actions serveur (formulaires forgés,
// gérant limité, admin dans l'espace d'un client) et les pages qui en
// découlent (/reglages, diffusion express). Seuls `next/headers`,
// `next/navigation` et `next/cache` sont simulés.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { RESTAURANT_NAME_TAKEN } from "@/server/auth";
import { auditLog, jobs, restaurants, screens, sessions, userRestaurants, users } from "@/server/db/schema";

const state = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown, revalidated: [] as string[] }));

class Redirected extends Error {
  constructor(readonly url: string) {
    super(`redirect ${url}`);
  }
}
class NotFound extends Error {
  constructor() {
    super("404");
  }
}

vi.mock("next/headers", () => ({
  headers: async () => state.headers,
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Redirected(url);
  },
  notFound: () => {
    throw new NotFound();
  },
  usePathname: () => "/reglages",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("next/cache", () => ({
  revalidatePath: (p: string) => {
    state.revalidated.push(p);
  },
  refresh: () => undefined,
}));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

let f: AuthFixture;
let storageDir: string;
const ids = { bastille: "", montmartre: "", martin: "", vitrine: "", terrasse: "" };

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t15d-qa-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
  f = await createAuthFixture();
  state.handle = f.handle;
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await f.close();
  await rm(storageDir, { recursive: true, force: true });
});

beforeEach(async () => {
  state.headers = new Headers();
  state.revalidated = [];
  const { db } = f.handle;
  await db.delete(sessions);
  await db.delete(auditLog);
  await db.delete(jobs);
  await db.delete(userRestaurants);
  await db.update(users).set({ limitedToRestaurants: false });
  await db.delete(screens);
  await db.delete(restaurants);
  const [bastille] = await db
    .insert(restaurants)
    .values({ clientId: f.ids.A, name: "Bastille", closingTime: "23:30" })
    .returning();
  const [montmartre] = await db
    .insert(restaurants)
    .values({ clientId: f.ids.A, name: "Montmartre", closingTime: "01:30" })
    .returning();
  const [martin] = await db.insert(restaurants).values({ clientId: f.ids.B, name: "Boulangerie Martin" }).returning();
  const screen = async (restaurantId: string, name: string, n: number) => {
    const [row] = await db
      .insert(screens)
      .values({
        clientId: f.ids.A,
        restaurantId,
        name,
        xiboDisplayId: n,
        xiboDisplayGroupId: 20 + n,
        xiboPlaylistId: 30 + n,
        online: true,
        mediaStatus: "up_to_date",
        lastSeenAt: new Date(),
      })
      .returning();
    await db
      .insert(jobs)
      .values({ type: "prepare_screen", clientId: f.ids.A, status: "succeeded", payload: { screenId: row!.id }, createdByRole: "admin" });
    return row!.id;
  };
  Object.assign(ids, {
    bastille: bastille!.id,
    montmartre: montmartre!.id,
    martin: martin!.id,
    vitrine: await screen(bastille!.id, "Vitrine", 1),
    terrasse: await screen(montmartre!.id, "Terrasse", 2),
  });
});

async function as(who: "admin" | "a" | "b") {
  state.headers = await f.login(who);
}
async function asAdminIn(clientId: string) {
  await as("admin");
  const { getAuthService } = await import("@/server/auth/next");
  const session = (await getAuthService().getSession(state.headers))!;
  await getAuthService().openClientSpace(session, clientId);
}
async function asGerantBastille() {
  const { db } = f.handle;
  await db.update(users).set({ limitedToRestaurants: true }).where(eq(users.id, f.ids.userA));
  await db.insert(userRestaurants).values({ userId: f.ids.userA, restaurantId: ids.bastille, clientId: f.ids.A });
  await as("a");
}

const decode = (s: string) =>
  s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
async function render(load: () => unknown): Promise<string> {
  try {
    return decode(renderToStaticMarkup((await load()) as ReactElement));
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    if (error instanceof NotFound) return "404";
    throw error;
  }
}
const visible = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");

function form(values: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(values)) fd.set(k, v);
  return fd;
}
const idle = { status: "idle" } as const;
const client = () => import("@/app/(client)/reglages/actions");
const admin = () => import("@/app/admin/gestion-actions");
const row = async (id: string) => (await f.handle.db.select().from(restaurants).where(eq(restaurants.id, id)))[0]!;
const setAllDay = (id: string, value = true) =>
  f.handle.db.update(restaurants).set({ openAllDay: value }).where(eq(restaurants.id, id));

describe("QA T15d — valeurs forgées de la case", () => {
  it.each([["on"], ["true"], ["oui"], ["0"], [" 1"], ["autre"]])(
    "ouvert24h=%j : traité comme « décoché » (seul « 1 » coche), l'heure envoyée s'applique",
    async (value) => {
      await setAllDay(ids.montmartre);
      await as("a");
      const c = await client();
      expect(
        await c.enregistrerRestaurant(
          idle,
          form({ espaceClientId: f.ids.A, restaurantId: ids.montmartre, nom: "Montmartre", fermeture: "02:00", ouvert24h: value }),
        ),
      ).toEqual({ status: "ok", message: "Enregistré\u00a0: fermeture à 02:00." });
      expect(await row(ids.montmartre)).toMatchObject({ openAllDay: false, closingTime: "02:00" });
    },
  );

  it("champ absent (case décochée) avec une heure invalide : refus, la case reste cochée en base et la saisie est renvoyée", async () => {
    await setAllDay(ids.montmartre);
    await as("a");
    const c = await client();
    const result = await c.enregistrerRestaurant(
      idle,
      form({ espaceClientId: f.ids.A, restaurantId: ids.montmartre, nom: "Montmartre", fermeture: "99:99" }),
    );
    expect(result).toMatchObject({ status: "error", values: { nom: "Montmartre", fermeture: "99:99", ouvert24h: false } });
    expect(await row(ids.montmartre)).toMatchObject({ openAllDay: true, closingTime: "01:30" });
  });

  it("équipe Tevee : nom déjà pris + case cochée → erreur, saisie « cochée » renvoyée, rien d'écrit", async () => {
    await as("admin");
    const a = await admin();
    expect(
      await a.modifierRestaurant(idle, form({ restaurantId: ids.montmartre, nom: "BASTILLE", fermeture: "01:30", ouvert24h: "1" })),
    ).toEqual({ status: "error", message: RESTAURANT_NAME_TAKEN, values: { nom: "BASTILLE", fermeture: "01:30", ouvert24h: true } });
    expect(await row(ids.montmartre)).toMatchObject({ name: "Montmartre", openAllDay: false });
  });

  it("équipe Tevee : case cochée + heure illisible → accepté, heure gardée telle quelle", async () => {
    await as("admin");
    const a = await admin();
    expect(
      await a.modifierRestaurant(idle, form({ restaurantId: ids.montmartre, nom: "Montmartre", fermeture: "n'importe quoi", ouvert24h: "1" })),
    ).toMatchObject({ status: "ok" });
    expect(await row(ids.montmartre)).toMatchObject({ openAllDay: true, closingTime: "01:30" });
  });
});

describe("QA T15d — isolation par les actions", () => {
  it("gérant limité à Bastille : coche Bastille ; Montmartre et le restaurant de B forgés → « introuvable », rien d'écrit", async () => {
    await asGerantBastille();
    const c = await client();
    expect(
      await c.enregistrerRestaurant(idle, form({ espaceClientId: f.ids.A, restaurantId: ids.bastille, fermeture: "23:30", ouvert24h: "1" })),
    ).toMatchObject({ status: "ok" });
    for (const restaurantId of [ids.montmartre, ids.martin]) {
      const result = await c.enregistrerRestaurant(
        idle,
        form({ espaceClientId: f.ids.A, restaurantId, nom: "Pirate", fermeture: "", ouvert24h: "1" }),
      );
      expect(result).toMatchObject({ status: "error", message: "Élément introuvable. Rechargez la page." });
    }
    expect(await row(ids.montmartre)).toMatchObject({ name: "Montmartre", openAllDay: false, closingTime: "01:30" });
    expect(await row(ids.martin)).toMatchObject({ name: "Boulangerie Martin", openAllDay: false });
    expect((await row(ids.bastille)).openAllDay).toBe(true);
  });

  it("admin dans l'espace de A : restaurant de B forgé → « introuvable » ; espace d'un autre onglet → refus", async () => {
    await asAdminIn(f.ids.A);
    const c = await client();
    expect(
      await c.enregistrerRestaurant(idle, form({ espaceClientId: f.ids.A, restaurantId: ids.martin, fermeture: "", ouvert24h: "1" })),
    ).toMatchObject({ status: "error", message: "Élément introuvable. Rechargez la page." });
    expect(
      await c.enregistrerRestaurant(idle, form({ espaceClientId: f.ids.B, restaurantId: ids.martin, fermeture: "", ouvert24h: "1" })),
    ).toMatchObject({ status: "error" });
    expect((await row(ids.martin)).openAllDay).toBe(false);
  });

  it("commerçant de A sur la page admin : jamais d'écriture", async () => {
    await as("a");
    const a = await admin();
    const result = await a
      .modifierRestaurant(idle, form({ restaurantId: ids.bastille, nom: "Bastille", fermeture: "", ouvert24h: "1" }))
      .catch((error: unknown) =>
        error instanceof Redirected ? `→ ${error.url}` : error instanceof NotFound ? "404" : Promise.reject(error),
      );
    expect(result).toBe("404");
    expect((await row(ids.bastille)).openAllDay).toBe(false);
  });
});

describe("QA T15d — un seul commerce : jamais le mot « restaurant »", () => {
  it("cocher, décocher sans heure, erreur forgée : aucun message avec « restaurant »", async () => {
    await as("b");
    const c = await client();
    const messages: string[] = [];
    const send = async (values: Record<string, string>) => {
      const result = await c.enregistrerRestaurant(idle, form({ espaceClientId: f.ids.B, restaurantId: ids.martin, ...values }));
      if (result.status !== "idle") messages.push(result.message);
      return result;
    };
    expect(await send({ fermeture: "", ouvert24h: "1" })).toMatchObject({ status: "ok" });
    expect((await row(ids.martin)).openAllDay).toBe(true);
    expect(await send({ fermeture: "" })).toMatchObject({ status: "ok" });
    expect(await send({ fermeture: "25:61" })).toMatchObject({ status: "error" });
    await c.enregistrerRestaurant(idle, form({ espaceClientId: f.ids.B, restaurantId: ids.bastille, fermeture: "", ouvert24h: "1" })).then(
      (r) => r.status !== "idle" && messages.push(r.message),
    );
    expect(messages).toHaveLength(4);
    for (const m of messages) expect(m).not.toMatch(/restaurant/i);
  });

  it("page /reglages d'un commerce seul, 24 h/24 avec une heure gardée : « Ouvert 24 h/24 », pas « Ferme à »", async () => {
    await f.handle.db.update(restaurants).set({ closingTime: "20:00", openAllDay: true }).where(eq(restaurants.id, ids.martin));
    await as("b");
    const Page = (await import("@/app/(client)/reglages/page")).default;
    const html = visible(await render(() => Page()));
    expect(html).toContain("Ouvert 24 h/24");
    expect(html).not.toContain("Ferme à 20:00");
    expect(html).not.toMatch(/restaurant/i);
  });
});

describe("QA T15d — page diffusion express", () => {
  const closingInput = (html: string) => html.match(/<input[^>]*value="fermeture"[^>]*>/)?.[0] ?? "";

  it("gérant limité dont le restaurant est 24 h/24 : option grisée, « Ouvert 24 h/24 », ni Montmartre ni « restaurant »", async () => {
    await setAllDay(ids.bastille);
    await asGerantBastille();
    const Page = (await import("@/app/(client)/diffusion-express/page")).default;
    const html = await render(() => Page());
    expect(closingInput(html)).toMatch(/disabled/);
    expect(visible(html)).toContain("Ouvert 24 h/24");
    expect(html).not.toContain("Montmartre");
    expect(visible(html)).not.toMatch(/restaurant/i);
  });

  it("plusieurs restaurants, un seul 24 h/24 : option proposée (l'autre restaurant ferme)", async () => {
    // Heure figée en pleine journée (12:00 à Paris) : sinon, entre 01:30 et
    // 06:00, Montmartre serait vu « déjà fermé » et l'option grisée (T14a).
    // Seule la date est simulée : les minuteries réelles restent en place.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-26T11:00:00Z"));
    try {
      // Écrans « vus à l'instant », comme dans le jeu de données, mais à l'heure figée.
      await f.handle.db.update(screens).set({ lastSeenAt: new Date() });
      await setAllDay(ids.bastille);
      await as("a");
      const Page = (await import("@/app/(client)/diffusion-express/page")).default;
      const html = await render(() => Page());
      expect(closingInput(html)).not.toBe("");
      expect(closingInput(html)).not.toMatch(/disabled/);
    } finally {
      vi.useRealTimers();
    }
  });
});
