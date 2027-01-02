// T58b : « aucun écran prêt » vu par un gérant limité à son restaurant. Vraies
// données (garde d'accès, base PGlite) et vrai formulaire : la raison ne
// dépend que de SES écrans et ne dit rien des autres restaurants ni d'un
// autre client.
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { AccessContext } from "@/server/auth";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { jobs, restaurants, screens, userRestaurants, users } from "@/server/db/schema";
import { loadExpressPage } from "@/server/express/page-data";
import { ExpressForm } from "./express-form";

const state = vi.hoisted(() => ({ handle: undefined as unknown }));
vi.mock("./actions", () => ({ lancerDiffusion: vi.fn(), annulerDiffusion: vi.fn() }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

const NONE_READY = "Aucun de vos écrans n'est encore prêt\u00a0: l'équipe Tevee termine leur mise en service.";
let f: AuthFixture;
/** Gérant limité à « Bastille » et « Nation » (écrans pas encore prêts) ; « Montmartre » a un écran prêt. */
let gerant: AccessContext;
/** Gérant limité à « Bastille » seul : pour lui, un seul restaurant. */
let gerantBastille: AccessContext;
/** Responsable du compte : voit tous les restaurants. */
let responsable: AccessContext;

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
  const { db } = f.handle;
  const clientId = f.ids.A;
  const prepared = (owner: string, screenId: string) =>
    db.insert(jobs).values({ clientId: owner, type: "prepare_screen", status: "succeeded", createdByRole: "admin", payload: { screenId } });
  const place = async (name: string, n: number) => {
    const [r] = await db.insert(restaurants).values({ clientId, name, closingTime: null }).returning();
    const [s] = await db
      .insert(screens)
      .values({ clientId, restaurantId: r!.id, name: `Salle ${name}`, xiboDisplayId: n, xiboDisplayGroupId: 200 + n, xiboPlaylistId: 300 + n })
      .returning();
    return { restaurantId: r!.id, screenId: s!.id };
  };
  const bastille = await place("Bastille", 11);
  const montmartre = await place("Montmartre", 12);
  const nation = await place("Nation", 14);
  await prepared(clientId, montmartre.screenId);
  // Autre client, avec un écran prêt.
  const [fourB] = await db
    .insert(screens)
    .values({ clientId: f.ids.B, name: "Four à pain", xiboDisplayId: 13, xiboDisplayGroupId: 213, xiboPlaylistId: 313 })
    .returning();
  await prepared(f.ids.B, fourB!.id);
  const limited = async (name: string, restaurantIds: string[]): Promise<AccessContext> => {
    const [u] = await db
      .insert(users)
      .values({ email: `${name}@comptoir.example.com`, name: "Gérant", role: "client", clientId, limitedToRestaurants: true })
      .returning();
    await db.insert(userRestaurants).values(restaurantIds.map((restaurantId) => ({ userId: u!.id, restaurantId, clientId })));
    return { userId: u!.id, role: "client", clientId, restaurantIds };
  };
  gerant = await limited("deux", [bastille.restaurantId, nation.restaurantId]);
  gerantBastille = await limited("bastille", [bastille.restaurantId]);
  responsable = { userId: f.ids.userA, role: "client", clientId };
});
afterAll(() => f.close());

async function formOf(ctx: AccessContext): Promise<string> {
  const now = new Date();
  const data = await loadExpressPage(ctx, now);
  return renderToStaticMarkup(<ExpressForm espaceClientId={f.ids.A} nowIso={now.toISOString()} {...data} />).replaceAll("&#x27;", "'");
}

it("gérant de deux restaurants dont aucun écran n'est prêt : la raison, et rien du troisième ni de l'autre client", async () => {
  const html = await formOf(gerant);
  expect(html).toContain("Salle Bastille");
  expect(html).toContain("Salle Nation");
  expect(html).toContain(NONE_READY);
  expect(html).not.toContain("Cochez");
  expect(html).not.toMatch(/Montmartre|Four à pain/);
});

it("gérant d'un seul restaurant, écran pas prêt : l'heure de fermeture à indiquer, comme avant, et rien des autres", async () => {
  const html = await formOf(gerantBastille);
  expect(html).toContain("Salle Bastille");
  expect(html).toContain("Indiquez d'abord l'heure de fermeture de votre commerce.");
  expect(html).toContain("Indiquer l'heure de fermeture");
  expect(html).not.toContain("Cochez");
  expect(html).not.toMatch(/Nation|Montmartre|Four à pain/);
});

it("responsable du compte (un écran prêt ailleurs, décoché) : « Cochez d'abord… », comme avant", async () => {
  const html = await formOf(responsable);
  expect(html).toContain("Salle Montmartre");
  expect(html).toContain("Cochez d'abord au moins un écran.");
  expect(html).not.toContain(NONE_READY);
  expect(html).not.toContain("Four à pain");
});
