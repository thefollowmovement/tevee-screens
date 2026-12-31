// T197 : de bout en bout côté serveur (action « Retirer du client » ou
// « Supprimer l'écran » → garde → session better-auth → base PGlite) : un
// écran retenu par une campagne d'un AUTRE client (passage encore enregistré
// sur le groupe de l'écran). Le refus nomme la campagne et son client, avec un
// lien par campagne vers la fiche de son client (d'où « Ouvrir l'espace »), en
// français et en anglais ; rien n'est modifié. Un compte client n'atteint
// jamais ce refus (page introuvable). Seuls `next/headers`, `next/navigation`
// et `next/cache` sont simulés. Aucune date fixe dans les vérifications.
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { auditLog, campaignScreens, campaignXiboEvents, campaigns, jobs, screens, sessions, users } from "@/server/db/schema";

const state = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown }));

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
  usePathname: () => "/admin",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

let f: AuthFixture;
let ipCounter = 0;
/** Écran de A (groupe 301) et écran sans client (groupe 302). */
let screenOfA = "";
let freeScreen = "";
let eventIds = 8_000;

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
}, 60_000);
afterAll(async () => {
  await f?.close();
});

beforeEach(async () => {
  const { db } = f.handle;
  await db.delete(campaignScreens);
  await db.delete(campaignXiboEvents);
  await db.delete(campaigns);
  await db.delete(jobs);
  await db.delete(screens);
  await db.delete(sessions);
  await db.delete(auditLog);
  await db.update(users).set({ locale: "fr", active: true });
  screenOfA = (await db.insert(screens).values({ clientId: f.ids.A, name: "Vitrine", xiboDisplayId: 31, xiboDisplayGroupId: 301 }).returning())[0]!.id;
  freeScreen = (await db.insert(screens).values({ clientId: null, name: "Hall", xiboDisplayId: 32, xiboDisplayGroupId: 302 }).returning())[0]!.id;
});

async function as(who: "admin" | "a" | "b", locale: "fr" | "en" = "fr") {
  const id = who === "admin" ? f.ids.admin : who === "a" ? f.ids.userA : f.ids.userB;
  await f.handle.db.update(users).set({ locale }).where(eq(users.id, id));
  ipCounter += 1;
  state.headers = await f.login(who, `203.0.113.${ipCounter % 250}`);
}

async function campaign(clientId: string, name: string, screenId: string, groups: number[] = []): Promise<string> {
  const { db } = f.handle;
  const [row] = await db
    .insert(campaigns)
    .values({ clientId, name, frequency: "once", allDay: true, startDate: "2099-01-06", mode: "replace" })
    .returning();
  await db.insert(campaignScreens).values({ campaignId: row!.id, screenId });
  for (const displayGroupId of groups) await db.insert(campaignXiboEvents).values({ campaignId: row!.id, xiboEventId: ++eventIds, displayGroupId });
  return row!.id;
}

function form(values: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(values)) fd.set(k, v);
  return fd;
}
const idle = { status: "idle" as const };
const actions = () => import("./gestion-actions");
const remove = async () => (await actions()).retirerEcran(idle, form({ screenId: screenOfA, attenduClientId: f.ids.A, attenduTacheId: "" }));
const deleteFree = async () => (await actions()).supprimerEcran(idle, form({ screenId: freeScreen }));
const fiche = (clientId: string) => `/admin/clients/${encodeURIComponent(clientId)}`;

/** Ce qu'un refus ne doit pas toucher. */
async function snapshot() {
  const { db } = f.handle;
  return {
    screens: (await db.select().from(screens)).map((s) => `${s.id}/${s.clientId ?? "-"}/${s.deletingAt?.getTime() ?? "-"}`).sort(),
    links: (await db.select().from(campaignScreens)).map((l) => `${l.campaignId}/${l.screenId}`).sort(),
    campaigns: (await db.select().from(campaigns)).map((c) => `${c.id}/${c.status}/${c.deletingAt?.getTime() ?? "-"}`).sort(),
    events: (await db.select().from(campaignXiboEvents)).length,
    jobs: (await db.select().from(jobs)).length,
  };
}

describe("refus vu par l'équipe Tevee", () => {
  it("retrait : campagne de B avec un passage enregistré → nommée avec son client, lien vers la fiche de B (fr puis en)", async () => {
    const ofB = await campaign(f.ids.B, "Viennoiseries", screenOfA, [301]);
    const before = await snapshot();
    await as("admin", "fr");
    expect(await remove()).toEqual({
      status: "error",
      message:
        "Cet écran est encore lié à des campagnes d'un autre client que le sien (client entre parenthèses)\u00a0: Viennoiseries (Boulangerie Martin). Pour chacune, ouvrez l'espace de son client depuis sa fiche (liens ci-dessous) et supprimez la campagne (elle s'arrête aussi sur les écrans de ce client), ou, si elle est déjà en cours de suppression, attendez. Réessayez quand la suppression est finie (quelques minutes).",
      links: [{ id: ofB, href: fiche(f.ids.B), label: "Fiche du client «\u00a0Boulangerie Martin\u00a0» (campagne «\u00a0Viennoiseries\u00a0»)" }],
    });
    await as("admin", "en");
    expect(await remove()).toEqual({
      status: "error",
      message:
        "This screen is still linked to campaigns of another client (client in brackets): Viennoiseries (Boulangerie Martin). For each one, open its client's space from the client page (links below) and delete the campaign (it also stops on that client's screens), or, if it's already being deleted, wait. Try again once the deletion is finished (a few minutes).",
      links: [{ id: ofB, href: fiche(f.ids.B), label: "Page of the client “Boulangerie Martin” (campaign “Viennoiseries”)" }],
    });
    expect(await snapshot()).toEqual(before);
  });

  it("retrait : campagne du client actuel + campagne de B → les deux nommées, un lien chacune, celles du client actuel d'abord", async () => {
    const own = await campaign(f.ids.A, "Soldes", screenOfA);
    const ofB = await campaign(f.ids.B, "Brioches", screenOfA, [301]);
    const before = await snapshot();
    await as("admin", "fr");
    const result = await remove();
    expect(result).toEqual({
      status: "error",
      message:
        "Cet écran fait encore partie de campagnes de son client actuel\u00a0: Soldes. Retirez-le d'abord de ces campagnes (depuis l'espace du client), ou attendez la fin de leur suppression. Il est aussi lié à des campagnes d'un autre client (client entre parenthèses)\u00a0: Brioches (Boulangerie Martin). Pour chacune, ouvrez l'espace de son client depuis sa fiche (liens ci-dessous) et supprimez la campagne (elle s'arrête aussi sur les écrans de ce client), ou, si elle est déjà en cours de suppression, attendez. Réessayez quand la suppression est finie (quelques minutes).",
      links: [
        { id: own, href: fiche(f.ids.A), label: "Fiche du client de la campagne «\u00a0Soldes\u00a0»" },
        { id: ofB, href: fiche(f.ids.B), label: "Fiche du client «\u00a0Boulangerie Martin\u00a0» (campagne «\u00a0Brioches\u00a0»)" },
      ],
    });
    expect(await snapshot()).toEqual(before);
  });

  it("suppression : campagnes de A et de B avec un passage enregistré → nommées avec leur client, un lien chacune (fr puis en)", async () => {
    const ofA = await campaign(f.ids.A, "Soldes", freeScreen, [302]);
    const ofB = await campaign(f.ids.B, "Brioches", freeScreen, [302]);
    const before = await snapshot();
    await as("admin", "fr");
    expect(await deleteFree()).toEqual({
      status: "error",
      message:
        "Cet écran est encore lié à des campagnes d'un client (client entre parenthèses)\u00a0: Brioches (Boulangerie Martin), Soldes (Le Comptoir). Pour chacune, ouvrez l'espace de son client depuis sa fiche (liens ci-dessous) et supprimez la campagne (elle s'arrête aussi sur les écrans de ce client), ou, si elle est déjà en cours de suppression, attendez. Réessayez quand la suppression est finie (quelques minutes).",
      links: [
        { id: ofB, href: fiche(f.ids.B), label: "Fiche du client «\u00a0Boulangerie Martin\u00a0» (campagne «\u00a0Brioches\u00a0»)" },
        { id: ofA, href: fiche(f.ids.A), label: "Fiche du client «\u00a0Le Comptoir\u00a0» (campagne «\u00a0Soldes\u00a0»)" },
      ],
    });
    await as("admin", "en");
    expect(await deleteFree()).toMatchObject({
      status: "error",
      message:
        "This screen is still linked to campaigns of a client (client in brackets): Brioches (Boulangerie Martin), Soldes (Le Comptoir). For each one, open its client's space from the client page (links below) and delete the campaign (it also stops on that client's screens), or, if it's already being deleted, wait. Try again once the deletion is finished (a few minutes).",
      links: [
        { id: ofB, href: fiche(f.ids.B), label: "Page of the client “Boulangerie Martin” (campaign “Brioches”)" },
        { id: ofA, href: fiche(f.ids.A), label: "Page of the client “Le Comptoir” (campaign “Soldes”)" },
      ],
    });
    expect(await snapshot()).toEqual(before);
  });

  it("sans passage enregistré sur le groupe de l'écran : lien retiré comme avant, retrait accepté (T150)", async () => {
    const ofB = await campaign(f.ids.B, "Secret de B", screenOfA, [999]);
    await as("admin", "fr");
    await expect(remove()).rejects.toThrow(Redirected);
    expect((await f.handle.db.select().from(campaignScreens).where(eq(campaignScreens.campaignId, ofB))).length).toBe(0);
    expect((await f.handle.db.select().from(screens).where(eq(screens.id, screenOfA)))[0]!.clientId).toBeNull();
  });
});

describe("isolation : un compte client n'atteint jamais ce refus", () => {
  it("gérant de A ou de B : retrait et suppression introuvables, rien n'est nommé ni modifié", async () => {
    await campaign(f.ids.B, "Viennoiseries", screenOfA, [301]);
    await campaign(f.ids.A, "Soldes", freeScreen, [302]);
    const before = await snapshot();
    for (const who of ["a", "b"] as const) {
      await as(who, "fr");
      for (const run of [remove, deleteFree]) {
        const error = await run().then(
          () => null,
          (e: unknown) => e,
        );
        expect(error, who).toBeInstanceOf(NotFound);
      }
    }
    expect(await snapshot()).toEqual(before);
  });
});
