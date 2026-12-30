// QA T172 (point 2) : le cas « écrans proposés, aucun restaurant transmis »
// peut-il venir d'un chemin d'écriture RÉEL de l'application ? Le test du
// développeur écrit les écrans directement en base ; ici on passe par les
// dépôts gardés (création d'un client, d'un restaurant, d'un écran,
// attribution par l'équipe Tevee, changement de restaurant, libération,
// réattribution), et par les écritures brutes qui restent possibles hors de la
// garde (restaurant supprimé, restaurant vidé, client changé sans restaurant).
// Après chaque étape, `loadExpressPage` est relu : chaque écran proposé a un
// restaurant, et ce restaurant est dans la liste transmise au formulaire, qui
// se rend sans planter (FR et EN). Isolation : jamais un écran ni un
// restaurant d'un autre client, y compris pour un compte gérant limité à
// certains restaurants.
import { eq } from "drizzle-orm";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { translate, type Locale } from "@/i18n";
import { createDataAccess, type AccessContext, type DataAccess } from "@/server/auth";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { jobs, restaurants, screens, users } from "@/server/db/schema";
import { loadExpressPage, type ExpressPageData } from "@/server/express/page-data";
import { ExpressForm } from "./express-form";

const state = vi.hoisted(() => ({ handle: undefined as unknown }));
vi.mock("./actions", () => ({ lancerDiffusion: vi.fn(), annulerDiffusion: vi.fn() }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

/** 15:00 à Paris un jour d'hiver ; et le dimanche du retour à l'heure d'hiver (dernier dimanche d'octobre). */
const NOW = new Date("2026-12-30T14:00:00.000Z");
const RETOUR_HEURE_HIVER = new Date("2027-10-31T14:00:00.000Z");

let f: AuthFixture;
let data: DataAccess;
let admin: AccessContext;
let xibo = 7300;

const clientCtx = (clientId: string, userId: string): AccessContext => ({ userId, role: "client", clientId });
const adminIn = (clientId: string): AccessContext => ({ userId: f.ids.admin, role: "admin", clientId: null, actingAsClientId: clientId });

/** Écran détecté dans Xibo, enregistré sans client par l'équipe Tevee (vrai chemin). */
async function freeScreen(name: string) {
  xibo += 1;
  return data.screens.create(admin, {
    clientId: null,
    name,
    xiboDisplayId: xibo,
    xiboDisplayGroupId: 1000 + xibo,
    xiboPlaylistId: 2000 + xibo,
    online: true,
    mediaStatus: "up_to_date",
    lastSeenAt: NOW,
  });
}

/** Le worker a fini la préparation demandée par l'attribution : l'écran devient prêt. */
async function prepared(screenId: string) {
  await f.handle.db.update(jobs).set({ status: "succeeded", finishedAt: NOW }).where(eq(jobs.type, "prepare_screen"));
  return screenId;
}

/**
 * Relit la page comme le fait `page.tsx` et vérifie l'invariant : tout écran
 * proposé a un restaurant transmis. Rend le formulaire avec ces données (FR et
 * EN) : pas de plantage, aucun nom interdit.
 */
async function page(ctx: AccessContext, forbidden: RegExp[] = [], now = NOW): Promise<ExpressPageData> {
  let first: ExpressPageData | undefined;
  for (const locale of ["fr", "en"] as Locale[]) {
    const d = await loadExpressPage(ctx, now, { locale, heartbeat: null });
    first ??= d;
    const ids = new Set(d.restaurants.map((r) => r.id));
    for (const s of d.screens) {
      expect(s.restaurantId, `écran ${s.name} sans restaurant`).not.toBeNull();
      expect(ids.has(s.restaurantId!), `restaurant de ${s.name} pas transmis`).toBe(true);
    }
    // Pas de restaurant transmis sans écran (liste « Restaurants qui ont au moins un écran »).
    for (const r of d.restaurants) expect(d.screens.some((s) => s.restaurantId === r.id)).toBe(true);
    const html = renderToStaticMarkup(
      <ExpressForm espaceClientId={ctx.clientId ?? ctx.actingAsClientId ?? "x"} nowIso={now.toISOString()} {...d} locale={locale} />,
    ).replaceAll("&#x27;", "'");
    for (const s of d.screens) expect(html).toContain(`data-ecran="${s.name}"`);
    for (const re of forbidden) expect(html).not.toMatch(re);
  }
  return first!;
}

let deux: { id: string; nord: string; sud: string; user: string };

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
  data = createDataAccess(f.handle.db);
  admin = { userId: f.ids.admin, role: "admin", clientId: null };
  // Client « Deux Salles » créé par l'équipe Tevee : la garde lui donne un restaurant par défaut, on en ajoute un second.
  const client = await data.clients.create(admin, { name: "Deux Salles", city: "Lille" });
  const [defaut] = await data.restaurants.list(admin, { clientId: client.id });
  const nord = await data.restaurants.rename(admin, defaut!.id, "Salle Nord");
  const sud = await data.restaurants.create(admin, client.id, "Salle Sud");
  await data.restaurants.setClosingTime(admin, sud.id, "22:00");
  const [user] = await f.handle.db
    .insert(users)
    .values({ email: "gerant@deux-salles.example.com", name: "Gérant Deux Salles", role: "client", clientId: client.id })
    .returning();
  deux = { id: client.id, nord: nord.id, sud: sud.id, user: user!.id };
});
afterAll(() => f.close());

describe("QA T172 — vrais chemins d'écriture d'un écran, relus par loadExpressPage", () => {
  let s1: string;
  const ofB = [/Boulangerie Martin/];

  it("client à deux restaurants : attribution sans restaurant refusée (« Choisissez un restaurant »), l'écran reste libre et invisible", async () => {
    const screen = await freeScreen("Écran Nord");
    s1 = screen.id;
    expect(screen.restaurantId).toBeNull();
    await expect(data.screens.assignWithXiboJob(admin, s1, deux.id, { name: "Écran Nord" })).rejects.toMatchObject({
      messageRef: { key: "admin.error.chooseRestaurant" },
    });
    const [row] = await f.handle.db.select().from(screens).where(eq(screens.id, s1));
    expect(row).toMatchObject({ clientId: null, restaurantId: null });
    const d = await page(clientCtx(deux.id, deux.user));
    expect(d.screens).toEqual([]);
    expect(d.restaurants).toEqual([]);
  });

  it("attribution avec restaurant : un seul restaurant transmis (celui de l'écran), niveau « restaurant » affiché", async () => {
    await data.screens.assignWithXiboJob(admin, s1, deux.id, { name: "Écran Nord", restaurantId: deux.nord });
    await prepared(s1);
    for (const ctx of [clientCtx(deux.id, deux.user), adminIn(deux.id)]) {
      const d = await page(ctx, ofB);
      expect(d.multiRestaurant).toBe(true);
      expect(d.restaurants.map((r) => r.name)).toEqual(["Salle Nord"]);
      expect(d.screens).toMatchObject([{ id: s1, restaurantId: deux.nord, ready: true, checkedByDefault: true }]);
    }
  });

  it("changement de restaurant par l'équipe : le nouveau restaurant est transmis, l'ancien plus ; restaurant d'un autre client refusé", async () => {
    await data.screens.moveToRestaurant(admin, s1, deux.sud);
    let d = await page(clientCtx(deux.id, deux.user), ofB);
    expect(d.restaurants).toEqual([{ id: deux.sud, name: "Salle Sud", closingTime: "22:00", openAllDay: false }]);
    const [restaurantB] = await data.restaurants.list(admin, { clientId: f.ids.B });
    await expect(data.screens.moveToRestaurant(admin, s1, restaurantB!.id)).rejects.toThrow();
    // Attribution « même client » avec le restaurant d'un autre client : refusée aussi.
    await expect(data.screens.assignWithXiboJob(admin, s1, deux.id, { restaurantId: restaurantB!.id })).rejects.toThrow();
    d = await page(clientCtx(deux.id, deux.user), ofB);
    expect(d.screens.map((s) => s.restaurantId)).toEqual([deux.sud]);
  });

  it("écriture brute : restaurant vidé chez un client à deux restaurants → refusé par la base", async () => {
    await expect(f.handle.db.update(screens).set({ restaurantId: null }).where(eq(screens.id, s1))).rejects.toThrow();
    const [row] = await f.handle.db.select().from(screens).where(eq(screens.id, s1));
    expect(row!.restaurantId).toBe(deux.sud);
  });

  it("client qui passe de deux restaurants à un seul (restaurant sans écran supprimé) : un restaurant transmis, plus de niveau « restaurant »", async () => {
    // Aucune suppression de restaurant n'est exposée par la garde : seulement en base.
    await f.handle.db.delete(restaurants).where(eq(restaurants.id, deux.nord));
    // Le restaurant qui a l'écran ne peut pas être supprimé.
    await expect(f.handle.db.delete(restaurants).where(eq(restaurants.id, deux.sud))).rejects.toThrow();
    for (const now of [NOW, RETOUR_HEURE_HIVER]) {
      const d = await page(clientCtx(deux.id, deux.user), ofB, now);
      expect(d.multiRestaurant).toBe(false);
      expect(d.restaurants.map((r) => r.id)).toEqual([deux.sud]);
      const html = renderToStaticMarkup(
        <ExpressForm espaceClientId={deux.id} nowIso={now.toISOString()} {...d} locale="fr" />,
      ).replaceAll("&#x27;", "'");
      expect(html).toContain(translate("fr", "express.untilClosingAt", { time: "22:00" }));
      expect(/<input[^>]*value="fermeture"[^>]*>/.exec(html)![0]).not.toContain("disabled");
    }
    // Un seul restaurant maintenant : restaurant vidé → la base remet celui du client.
    const [vide] = await f.handle.db.update(screens).set({ restaurantId: null }).where(eq(screens.id, s1)).returning();
    expect(vide!.restaurantId).toBe(deux.sud);
  });

  it("libération puis réattribution à un client à un seul restaurant (sans restaurant donné) : restaurant de ce client, jamais l'ancien", async () => {
    await data.screens.assignWithXiboJob(admin, s1, null);
    const [libre] = await f.handle.db.select().from(screens).where(eq(screens.id, s1));
    expect(libre).toMatchObject({ clientId: null, restaurantId: null });
    let d = await page(clientCtx(deux.id, deux.user));
    expect(d.screens).toEqual([]);
    expect(d.restaurants).toEqual([]);

    await data.screens.assignWithXiboJob(admin, s1, f.ids.B, { name: "Four du fournil" });
    await prepared(s1);
    const [restaurantB] = await data.restaurants.list(admin, { clientId: f.ids.B });
    d = await page(clientCtx(f.ids.B, f.ids.userB), [/Salle Sud|Salle Nord|Deux Salles/]);
    expect(d.multiRestaurant).toBe(false);
    expect(d.restaurants.map((r) => r.id)).toEqual([restaurantB!.id]);
    expect(d.screens).toMatchObject([{ id: s1, restaurantId: restaurantB!.id, ready: true }]);
    // L'ancien client ne le voit plus.
    expect((await page(clientCtx(deux.id, deux.user))).screens).toEqual([]);
  });

  it("écriture brute : client changé sans toucher au restaurant → restaurant du nouveau client (un seul), ou refus (plusieurs)", async () => {
    // Vers « Deux Salles », qui n'a plus qu'un restaurant : la base prend « Salle Sud ».
    const [moved] = await f.handle.db.update(screens).set({ clientId: deux.id }).where(eq(screens.id, s1)).returning();
    expect(moved!.restaurantId).toBe(deux.sud);
    await page(clientCtx(deux.id, deux.user), ofB);
    // « Deux Salles » retrouve deux restaurants ; vers A (un restaurant) puis retour vers « Deux Salles » sans restaurant : refusé.
    await data.restaurants.create(admin, deux.id, "Salle Est");
    const [toA] = await f.handle.db.update(screens).set({ clientId: f.ids.A }).where(eq(screens.id, s1)).returning();
    const [restaurantA] = await data.restaurants.list(admin, { clientId: f.ids.A });
    expect(toA!.restaurantId).toBe(restaurantA!.id);
    await expect(f.handle.db.update(screens).set({ clientId: deux.id }).where(eq(screens.id, s1))).rejects.toThrow();
    // Client changé avec le restaurant d'un TROISIÈME client : clé étrangère composée.
    await expect(
      f.handle.db.update(screens).set({ clientId: f.ids.B, restaurantId: deux.sud }).where(eq(screens.id, s1)),
    ).rejects.toThrow();
    const [still] = await f.handle.db.select().from(screens).where(eq(screens.id, s1));
    expect(still).toMatchObject({ clientId: f.ids.A, restaurantId: restaurantA!.id });
    await page(clientCtx(f.ids.A, f.ids.userA), [/Boulangerie Martin|Salle Sud|Salle Est/]);
    // Client changé en redonnant le MÊME restaurant (celui de l'ancien client) : lu comme « pas de
    // restaurant choisi », la base prend celui du nouveau client (B n'en a qu'un), jamais celui de A.
    const [restaurantB] = await data.restaurants.list(admin, { clientId: f.ids.B });
    const [toB] = await f.handle.db
      .update(screens)
      .set({ clientId: f.ids.B, restaurantId: restaurantA!.id })
      .where(eq(screens.id, s1))
      .returning();
    expect(toB!.restaurantId).toBe(restaurantB!.id);
    await page(clientCtx(f.ids.B, f.ids.userB), [/Le Comptoir|Salle Sud|Salle Est/]);
  });

  it("écran créé directement chez un client par l'équipe : un seul restaurant → le sien ; plusieurs → refus ; aucun restaurant ne peut exister chez un client", async () => {
    xibo += 1;
    const direct = await data.screens.create(admin, {
      clientId: f.ids.B,
      name: "Caisse directe",
      xiboDisplayId: xibo,
      xiboDisplayGroupId: 1000 + xibo,
      xiboPlaylistId: 2000 + xibo,
    });
    const [restaurantB] = await data.restaurants.list(admin, { clientId: f.ids.B });
    expect(direct.restaurantId).toBe(restaurantB!.id);
    xibo += 1;
    await expect(
      data.screens.create(admin, { clientId: deux.id, name: "Caisse ambiguë", xiboDisplayId: xibo, xiboDisplayGroupId: 1000 + xibo, xiboPlaylistId: 2000 + xibo }),
    ).rejects.toMatchObject({ messageRef: { key: "admin.error.chooseRestaurant" } });
    // Un client créé par la garde a toujours un restaurant : le cas « client sans restaurant » ne vient que d'une écriture brute.
    const nouveau = await data.clients.create(admin, { name: "Tout Neuf" });
    expect(await data.restaurants.list(admin, { clientId: nouveau.id })).toHaveLength(1);
    await page(clientCtx(f.ids.B, f.ids.userB), [/Salle Sud|Salle Est|Le Comptoir/]);
  });
});

describe("QA T172 — compte gérant limité à certains restaurants", () => {
  let gare: string;
  let port: string;
  let d: { id: string; user: string };

  beforeAll(async () => {
    const client = await data.clients.create(admin, { name: "Gare et Port", city: "Brest" });
    const [defaut] = await data.restaurants.list(admin, { clientId: client.id });
    gare = (await data.restaurants.rename(admin, defaut!.id, "Côté Gare")).id;
    port = (await data.restaurants.create(admin, client.id, "Côté Port")).id;
    const [user] = await f.handle.db
      .insert(users)
      .values({ email: "gerant@gare-port.example.com", name: "Gérant Gare", role: "client", clientId: client.id, limitedToRestaurants: true })
      .returning();
    d = { id: client.id, user: user!.id };
    for (const [name, restaurantId] of [["Quai écran", port], ["Hall écran", gare]] as const) {
      const s = await freeScreen(name);
      await data.screens.assignWithXiboJob(admin, s.id, client.id, { name, restaurantId });
    }
    await prepared("tous");
  });

  it("limité à « Côté Gare » : seulement ses écrans et son restaurant ; chaque écran a son restaurant transmis", async () => {
    const ctx: AccessContext = { userId: d.user, role: "client", clientId: d.id, restaurantIds: [gare] };
    const page1 = await page(ctx, [/Côté Port|Quai écran|Boulangerie Martin|Le Comptoir/]);
    expect(page1.screens.map((s) => s.name)).toEqual(["Hall écran"]);
    expect(page1.restaurants.map((r) => r.id)).toEqual([gare]);
  });

  it("aucun restaurant, ou le restaurant d'un autre client dans sa liste : rien n'est proposé", async () => {
    const [restaurantB] = await data.restaurants.list(admin, { clientId: f.ids.B });
    for (const restaurantIds of [[], [restaurantB!.id]]) {
      const ctx: AccessContext = { userId: d.user, role: "client", clientId: d.id, restaurantIds };
      const p = await page(ctx, [/Boulangerie Martin|Four du fournil|Caisse directe/]);
      expect(p.screens).toEqual([]);
      expect(p.restaurants).toEqual([]);
    }
  });

  it("compte du client sans limite : les deux restaurants transmis, niveau « restaurant » affiché", async () => {
    const p = await page({ userId: d.user, role: "client", clientId: d.id }, [/Boulangerie Martin/]);
    expect(p.multiRestaurant).toBe(true);
    expect(p.restaurants.map((r) => r.id).sort()).toEqual([gare, port].sort());
  });
});
