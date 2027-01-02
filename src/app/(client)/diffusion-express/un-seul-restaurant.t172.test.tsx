// T172 (reprise de T123, point 2) : le cas « client à un seul restaurant,
// aucun restaurant transmis au formulaire » (`restaurants: []` alors que des
// écrans sont proposés) peut-il venir de vraies données ? Non :
// - un écran attribué a toujours un restaurant (contrainte
//   `screens_restaurant_client_check`) ; écrit sans restaurant, ou avec un
//   restaurant vidé, la base lui donne d'office celui du client quand il n'en
//   a qu'un (déclencheur de la migration 0012) ;
// - un client sans restaurant ne peut recevoir aucun écran (écriture refusée) ;
// - ce restaurant est celui du même client (clé étrangère composée) et ne peut
//   pas être supprimé tant qu'il a un écran ;
// - `loadExpressPage` transmet chaque restaurant qui a un écran, lu par la même
//   garde que les écrans.
// On le prouve ici sur PGlite, puis le formulaire est rendu avec ces données
// réelles (FR et EN) : écrans proposés, « Jusqu'à la fermeture » cohérent,
// rien d'un autre client. Le cas `restaurants: []` reste testé au rendu
// (express-form.t123.test.tsx) par prudence. Dates : instants donnés au
// chargement (hiver, et jour du passage à l'heure d'été), indépendants de
// l'horloge des tests.
import { and, eq } from "drizzle-orm";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { translate, type Locale } from "@/i18n";
import { formatWallTime } from "@/i18n/format";
import type { AccessContext } from "@/server/auth";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { clients, jobs, restaurants, screens } from "@/server/db/schema";
import { loadExpressPage } from "@/server/express/page-data";
import { ExpressForm } from "./express-form";

const state = vi.hoisted(() => ({ handle: undefined as unknown }));
vi.mock("./actions", () => ({ lancerDiffusion: vi.fn(), annulerDiffusion: vi.fn() }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

let f: AuthFixture;
let clientB: AccessContext;
let adminInB: AccessContext;
let restaurantB: string;
let xibo = 7200;

/** 15:00 à Paris un jour d'hiver, et le jour du passage à l'heure d'été (dernier dimanche de mars). */
const NOWS: [string, Date][] = [
  ["hiver", new Date("2026-12-30T14:00:00.000Z")],
  ["passage à l'heure d'été", new Date("2027-03-28T13:00:00.000Z")],
];

async function addScreen(clientId: string, name: string, restaurantId?: string | null, online = true) {
  xibo += 1;
  const { db } = f.handle;
  const [row] = await db
    .insert(screens)
    .values({
      clientId,
      ...(restaurantId === undefined ? {} : { restaurantId }),
      name,
      xiboDisplayId: xibo,
      xiboDisplayGroupId: 1000 + xibo,
      xiboPlaylistId: 2000 + xibo,
      online,
      mediaStatus: "up_to_date",
      lastSeenAt: online ? NOWS[0]![1] : null,
    })
    .returning();
  await db.insert(jobs).values({ clientId, type: "prepare_screen", status: "succeeded", createdByRole: "admin", payload: { screenId: row!.id } });
  return row!;
}

/**
 * Refus de la base : l'écriture doit échouer, et l'erreur (ou une de ses
 * causes : drizzle enveloppe l'erreur de PGlite, qui porte `constraint`) rend
 * les contraintes violées et les messages de chaque maillon.
 */
async function refusal(write: PromiseLike<unknown>): Promise<{ constraints: string[]; messages: string[] }> {
  const outcome = await write.then(
    () => ({ refused: false as const }),
    (error: unknown) => ({ refused: true as const, error }),
  );
  expect(outcome.refused, "l'écriture aurait dû être refusée par la base").toBe(true);
  const constraints: string[] = [];
  const messages: string[] = [];
  let e: unknown = outcome.refused ? outcome.error : undefined;
  for (let depth = 0; typeof e === "object" && e !== null && depth < 5; depth++) {
    const { constraint, message, cause } = e as { constraint?: unknown; message?: unknown; cause?: unknown };
    if (typeof constraint === "string") constraints.push(constraint);
    if (typeof message === "string") messages.push(message);
    e = cause;
  }
  return { constraints, messages };
}

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
  const { db } = f.handle;
  // Client A : deux restaurants (celui de la fixture et « Bastille »), un écran dans chacun.
  const [bastille] = await db.insert(restaurants).values({ clientId: f.ids.A, name: "Bastille", closingTime: "02:00" }).returning();
  const [comptoirA] = await db.select().from(restaurants).where(and(eq(restaurants.clientId, f.ids.A), eq(restaurants.name, "Le Comptoir")));
  await addScreen(f.ids.A, "Terrasse secrète", bastille!.id);
  await addScreen(f.ids.A, "Bar secret", comptoirA!.id);
  // Client B : un seul restaurant (celui de la fixture), fermeture à 23:00.
  const [onlyB] = await db.select().from(restaurants).where(eq(restaurants.clientId, f.ids.B));
  restaurantB = onlyB!.id;
  await db.update(restaurants).set({ closingTime: "23:00" }).where(eq(restaurants.id, restaurantB));
  clientB = { userId: f.ids.userB, role: "client", clientId: f.ids.B };
  adminInB = { userId: f.ids.admin, role: "admin", clientId: null, actingAsClientId: f.ids.B };
});
afterAll(() => f.close());

describe("T172 — un écran attribué a toujours un restaurant (base)", () => {
  it("client à un seul restaurant : écran écrit sans restaurant, ou restaurant vidé ensuite → la base lui donne celui du client", async () => {
    const { db } = f.handle;
    const sansRestaurant = await addScreen(f.ids.B, "Four", undefined);
    const restaurantNul = await addScreen(f.ids.B, "Caisse", null, false);
    expect(sansRestaurant.restaurantId).toBe(restaurantB);
    expect(restaurantNul.restaurantId).toBe(restaurantB);
    const [vide] = await db.update(screens).set({ restaurantId: null }).where(eq(screens.id, sansRestaurant.id)).returning();
    expect(vide!.restaurantId).toBe(restaurantB);
  });

  it("client sans restaurant : aucun écran ne peut lui être attribué", async () => {
    const { db } = f.handle;
    const [orphan] = await db.insert(clients).values({ name: "Sans Restaurant", city: "Brest" }).returning();
    // Le déclencheur ne trouve aucun restaurant : l'écran reste sans restaurant, la contrainte refuse.
    for (const restaurantId of [undefined, null]) {
      const { constraints, messages } = await refusal(addScreen(orphan!.id, "Orphelin", restaurantId));
      expect(constraints).toEqual(["screens_restaurant_client_check"]);
      expect(messages.join("\n")).toContain('new row for relation "screens" violates check constraint "screens_restaurant_client_check"');
    }
    const ctx: AccessContext = { userId: f.ids.admin, role: "admin", clientId: null, actingAsClientId: orphan!.id };
    const data = await loadExpressPage(ctx, NOWS[0]![1]);
    // Rien à proposer : le formulaire montre « Aucun écran n'est encore relié… » (T61), pas des écrans sans restaurant.
    expect(data.screens).toEqual([]);
    expect(data.restaurants).toEqual([]);
  });

  it("restaurant d'un autre client refusé ; restaurant qui a un écran impossible à supprimer", async () => {
    const { db } = f.handle;
    const [ofA] = await db.select().from(restaurants).where(eq(restaurants.clientId, f.ids.A));
    const intrus = await refusal(addScreen(f.ids.B, "Intrus", ofA!.id));
    expect(intrus.constraints).toEqual(["screens_restaurant_client_fk"]);
    expect(intrus.messages.join("\n")).toContain('insert or update on table "screens" violates foreign key constraint "screens_restaurant_client_fk"');
    const suppression = await refusal(db.delete(restaurants).where(eq(restaurants.id, restaurantB)));
    expect(suppression.constraints).toEqual(["screens_restaurant_client_fk"]);
    expect(suppression.messages.join("\n")).toContain('violates RESTRICT setting of foreign key constraint "screens_restaurant_client_fk" on table "screens"');
    const [still] = await db.select().from(restaurants).where(eq(restaurants.id, restaurantB));
    expect(still).toBeDefined();
  });
});

describe.each<Locale>(["fr", "en"])("T172 — client à un seul restaurant, vraies données (%s)", (locale) => {
  it.each(NOWS)("%s : chaque écran proposé a son restaurant transmis, « Jusqu'à la fermeture (23:00) » proposée, rien de A", async (_c, now) => {
    // « Four » a donné signe de vie à l'instant du chargement : en ligne.
    await f.handle.db.update(screens).set({ lastSeenAt: now }).where(and(eq(screens.clientId, f.ids.B), eq(screens.name, "Four")));
    for (const ctx of [clientB, adminInB]) {
      const data = await loadExpressPage(ctx, now, { locale, heartbeat: null });
      expect(data.multiRestaurant).toBe(false);
      expect(data.restaurants).toEqual([{ id: restaurantB, name: "Boulangerie Martin", closingTime: "23:00", openAllDay: false }]);
      expect(data.screens.map((s) => s.name).sort()).toEqual(["Caisse", "Four"]);
      for (const s of data.screens) expect(s.restaurantId).toBe(restaurantB);
      // Caisse est hors ligne : prête, pas cochée d'office ; Four, en ligne, l'est.
      expect(Object.fromEntries(data.screens.map((s) => [s.name, [s.ready, s.state, s.checkedByDefault]]))).toEqual({
        Caisse: [true, "offline", false],
        Four: [true, "online", true],
      });

      const html = renderToStaticMarkup(
        <ExpressForm espaceClientId={f.ids.B} nowIso={now.toISOString()} {...data} locale={locale} />,
      ).replaceAll("&#x27;", "'");
      for (const s of data.screens) {
        expect(html).toContain(`data-ecran="${s.name}"`);
        expect(html).toMatch(new RegExp(`<input[^>]*name="screenIds"[^>]*value="${s.id}"`));
      }
      const label = translate(locale, "express.untilClosingAt", { time: locale === "fr" ? "23:00" : formatWallTime(locale, "23:00") });
      expect(html).toContain(label);
      const option = /<input[^>]*value="fermeture"[^>]*>/.exec(html)![0];
      expect(option).not.toContain("disabled");
      expect(html).not.toContain('data-testid="raison-fermeture"');
      expect(html).toContain(translate(locale, "express.offlineHelp"));
      // Jamais le mot « restaurant » pour un client qui n'en a qu'un, jamais rien de A.
      expect(html).not.toContain('data-testid="restaurant"');
      expect(html).not.toMatch(/Bastille|Le Comptoir|Terrasse secrète|Bar secret/);
    }
  });
});

it("T172 — isolation : le client A ne reçoit jamais le restaurant ni les écrans de B, et inversement", async () => {
  const now = NOWS[0]![1];
  const a = await loadExpressPage({ userId: f.ids.userA, role: "client", clientId: f.ids.A }, now, { heartbeat: null });
  const b = await loadExpressPage(clientB, now, { heartbeat: null });
  expect(a.multiRestaurant).toBe(true);
  expect(a.restaurants.map((r) => r.name)).toEqual(["Bastille", "Le Comptoir"]);
  expect(a.restaurants.map((r) => r.id)).not.toContain(restaurantB);
  expect(a.screens.map((s) => s.name)).toEqual(["Bar secret", "Terrasse secrète"]);
  expect(b.restaurants.map((r) => r.name)).toEqual(["Boulangerie Martin"]);
  expect(b.screens.map((s) => s.name)).not.toContain("Bar secret");
  expect(b.screens.map((s) => s.name)).not.toContain("Terrasse secrète");
});
