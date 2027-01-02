// QA T221 : les refus de la base autour du restaurant d'un écran, par
// contrainte exacte, sur les chemins que les tests T172 ne couvrent pas :
// mise à jour (et pas seulement insertion) vers le restaurant d'un autre
// client, changement de client d'un écran, restaurant déplacé chez un autre
// client alors qu'il a un écran, écran libéré avec un restaurant donné,
// suppression d'un restaurant sans écran (témoin : le refus n'est pas
// systématique). Puis la garde : l'équipe Tevee dans l'espace d'un client, ou
// hors de tout espace avec le restaurant d'un autre client, ne range jamais un
// écran dans un restaurant qui n'est pas le sien. Chaque refus laisse la ligne
// telle qu'elle était. Aucune date en jeu.
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AccessDeniedError, createDataAccess, NotFoundError, type AccessContext, type DataAccess } from "@/server/auth";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { restaurants, screens } from "@/server/db/schema";

const CHECK = "screens_restaurant_client_check";
const FK = "screens_restaurant_client_fk";

let f: AuthFixture;
let data: DataAccess;
let restaurantA: string;
let restaurantA2: string;
let restaurantB: string;
let xibo = 7400;

/** Écran écrit directement en base (client et restaurant donnés tels quels). */
async function addScreen(clientId: string | null, name: string, restaurantId?: string | null) {
  xibo += 1;
  const [row] = await f.handle.db
    .insert(screens)
    .values({
      clientId,
      ...(restaurantId === undefined ? {} : { restaurantId }),
      name,
      xiboDisplayId: xibo,
      xiboDisplayGroupId: 1000 + xibo,
      xiboPlaylistId: 2000 + xibo,
      online: true,
      mediaStatus: "up_to_date",
    })
    .returning();
  return row!;
}

async function screenRow(id: string) {
  const [row] = await f.handle.db.select().from(screens).where(eq(screens.id, id));
  return row!;
}

/**
 * Même lecture que l'aide `refusal` de T172 (écrite à part : elle n'est pas
 * exportée) : l'écriture doit échouer ; contraintes et messages de l'erreur et
 * de ses causes.
 */
async function refusal(write: PromiseLike<unknown>): Promise<{ constraints: string[]; messages: string }> {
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
  return { constraints, messages: messages.join("\n") };
}

beforeAll(async () => {
  f = await createAuthFixture();
  data = createDataAccess(f.handle.db);
  const { db } = f.handle;
  // A : deux restaurants ; B : un seul (ceux de la fixture, plus « Bastille » chez A).
  const [a] = await db.select().from(restaurants).where(eq(restaurants.clientId, f.ids.A));
  const [bastille] = await db.insert(restaurants).values({ clientId: f.ids.A, name: "Bastille" }).returning();
  const [b] = await db.select().from(restaurants).where(eq(restaurants.clientId, f.ids.B));
  restaurantA = a!.id;
  restaurantA2 = bastille!.id;
  restaurantB = b!.id;
});
afterAll(() => f.close());

describe("QA T221 — refus de la base par contrainte exacte (mises à jour)", () => {
  it("écran de B mis à jour vers le restaurant de A : clé étrangère composée, écran inchangé", async () => {
    const s = await addScreen(f.ids.B, "Vitrine B");
    expect(s.restaurantId).toBe(restaurantB);
    const r = await refusal(f.handle.db.update(screens).set({ restaurantId: restaurantA }).where(eq(screens.id, s.id)));
    expect(r.constraints).toEqual([FK]);
    expect(r.messages).toContain(`insert or update on table "screens" violates foreign key constraint "${FK}"`);
    expect((await screenRow(s.id)).restaurantId).toBe(restaurantB);
  });

  it("écran de B donné à A (deux restaurants) sans restaurant : le déclencheur ne choisit pas, la contrainte check refuse", async () => {
    const s = await addScreen(f.ids.B, "Comptoir B");
    const r = await refusal(f.handle.db.update(screens).set({ clientId: f.ids.A }).where(eq(screens.id, s.id)));
    expect(r.constraints).toEqual([CHECK]);
    expect(r.messages).toContain(`new row for relation "screens" violates check constraint "${CHECK}"`);
    const after = await screenRow(s.id);
    expect([after.clientId, after.restaurantId]).toEqual([f.ids.B, restaurantB]);
  });

  it("écran de B donné à A avec un restaurant de A : accepté (témoin), puis rendu à B avec le restaurant de A : refusé par la clé étrangère", async () => {
    const s = await addScreen(f.ids.B, "Caisse B");
    const [moved] = await f.handle.db.update(screens).set({ clientId: f.ids.A, restaurantId: restaurantA2 }).where(eq(screens.id, s.id)).returning();
    expect([moved!.clientId, moved!.restaurantId]).toEqual([f.ids.A, restaurantA2]);
    // Client et restaurant changés ensemble : le déclencheur garde le restaurant donné, la clé étrangère refuse.
    const r = await refusal(f.handle.db.update(screens).set({ clientId: f.ids.B, restaurantId: restaurantA }).where(eq(screens.id, s.id)));
    expect(r.constraints).toEqual([FK]);
    const after = await screenRow(s.id);
    expect([after.clientId, after.restaurantId]).toEqual([f.ids.A, restaurantA2]);
  });

  it("restaurant de B qui a un écran déplacé chez A : refusé par la clé étrangère (ON UPDATE no action), restaurant inchangé", async () => {
    await addScreen(f.ids.B, "Four B");
    const r = await refusal(f.handle.db.update(restaurants).set({ clientId: f.ids.A }).where(eq(restaurants.id, restaurantB)));
    expect(r.constraints).toEqual([FK]);
    expect(r.messages).toContain(`update or delete on table "restaurants" violates foreign key constraint "${FK}" on table "screens"`);
    const [still] = await f.handle.db.select().from(restaurants).where(eq(restaurants.id, restaurantB));
    expect(still!.clientId).toBe(f.ids.B);
  });

  it("écran libre écrit avec un restaurant : le déclencheur le vide (jamais de restaurant sans client)", async () => {
    const s = await addScreen(null, "Libre", restaurantA);
    expect([s.clientId, s.restaurantId]).toEqual([null, null]);
    const [freed] = await f.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, (await addScreen(f.ids.B, "Libéré")).id)).returning();
    expect([freed!.clientId, freed!.restaurantId]).toEqual([null, null]);
  });

  it("témoin : un restaurant sans écran se supprime (le refus vient bien de l'écran, pas d'une règle générale)", async () => {
    const [vide] = await f.handle.db.insert(restaurants).values({ clientId: f.ids.A, name: "Sans écran" }).returning();
    const deleted = await f.handle.db.delete(restaurants).where(eq(restaurants.id, vide!.id)).returning();
    expect(deleted).toHaveLength(1);
  });
});

describe("QA T221 — la garde ne range jamais un écran dans le restaurant d'un autre client", () => {
  it("équipe Tevee hors de tout espace : restaurant de A pour un écran de B → « introuvable », écran inchangé", async () => {
    const admin: AccessContext = { userId: f.ids.admin, role: "admin", clientId: null };
    const s = await addScreen(f.ids.B, "Garde B");
    await expect(data.screens.moveToRestaurant(admin, s.id, restaurantA)).rejects.toBeInstanceOf(NotFoundError);
    expect((await screenRow(s.id)).restaurantId).toBe(restaurantB);
  });

  it("équipe Tevee dans l'espace de B, et gérant de B : changer le restaurant est refusé (réservé à l'équipe hors espace), écran inchangé", async () => {
    const s = await addScreen(f.ids.B, "Garde B2");
    const inB: AccessContext = { userId: f.ids.admin, role: "admin", clientId: null, actingAsClientId: f.ids.B };
    const gerantB: AccessContext = { userId: f.ids.userB, role: "client", clientId: f.ids.B };
    for (const ctx of [inB, gerantB]) {
      for (const target of [restaurantA, restaurantB]) {
        await expect(data.screens.moveToRestaurant(ctx, s.id, target)).rejects.toBeInstanceOf(AccessDeniedError);
      }
    }
    expect((await screenRow(s.id)).restaurantId).toBe(restaurantB);
  });
});
