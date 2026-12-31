// T197 (QA) : de bout en bout côté serveur (action → garde → session
// better-auth → base PGlite). Cas limites : « Attribuer » un écran de A à B
// (changement de client, pas seulement « Retirer »), campagnes de plusieurs
// clients tiers (liens dans le même ordre que le message, chacun vers la
// fiche de SON client), noms spéciaux repris tels quels, rien d'écrit au
// journal ni sur la console, admin dans l'espace d'un client (introuvable).
// Seuls `next/headers`, `next/navigation` et `next/cache` sont simulés.
// Aucune date fixe dans les vérifications.
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import {
  auditLog,
  campaignScreens,
  campaignXiboEvents,
  campaigns,
  clients,
  jobs,
  restaurants,
  screens,
  sessions,
  users,
} from "@/server/db/schema";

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
let screenOfA = "";
let freeScreen = "";
let eventIds = 9_500;
let C = "";

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
  C = (await f.handle.db.insert(clients).values({ name: "Fromagerie Dupont", city: "Lille" }).returning())[0]!.id;
  await f.handle.db.insert(restaurants).values({ clientId: C, name: "Fromagerie Dupont" });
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
  await db.update(clients).set({ name: "Boulangerie Martin" }).where(eq(clients.id, f.ids.B));
  screenOfA = (await db.insert(screens).values({ clientId: f.ids.A, name: "Vitrine", xiboDisplayId: 41, xiboDisplayGroupId: 401 }).returning())[0]!.id;
  freeScreen = (await db.insert(screens).values({ clientId: null, name: "Hall", xiboDisplayId: 42, xiboDisplayGroupId: 402 }).returning())[0]!.id;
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
const giveTo = async (clientId: string) =>
  (await actions()).attribuerEcran(idle, form({ screenId: screenOfA, clientId, nom: "Vitrine", attenduClientId: f.ids.A, attenduTacheId: "" }));
const deleteFree = async () => (await actions()).supprimerEcran(idle, form({ screenId: freeScreen }));
const fiche = (clientId: string) => `/admin/clients/${encodeURIComponent(clientId)}`;

/** Toutes les lignes qu'un refus ne doit pas toucher. */
async function snapshot() {
  const { db } = f.handle;
  const sorted = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).sort();
  return {
    screens: sorted(await db.select().from(screens)),
    links: sorted(await db.select().from(campaignScreens)),
    campaigns: sorted(await db.select().from(campaigns)),
    events: sorted(await db.select().from(campaignXiboEvents)),
    jobs: sorted(await db.select().from(jobs)),
    audit: sorted(await db.select().from(auditLog)),
  };
}

/** Console espionnée : un refus prévu n'écrit rien (et surtout aucun nom) dans les journaux du serveur. */
function watchConsole() {
  const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
  onTestFinished(() => spies.forEach((s) => s.mockRestore()));
  return () => spies.flatMap((s) => s.mock.calls).map((c) => c.map(String).join(" "));
}

describe("« Attribuer » (changement de client) retenu par des campagnes d'autres clients", () => {
  it("écran de A donné à C : campagnes de A, B et C nommées, liens dans l'ordre du message, chacun vers la fiche de son client (fr puis en)", async () => {
    const own = await campaign(f.ids.A, "Menu midi", screenOfA);
    const ofC = await campaign(C, "Affinage", screenOfA, [401]);
    const ofB = await campaign(f.ids.B, "Brioches", screenOfA, [401]);
    const before = await snapshot();
    const logs = watchConsole();
    await as("admin", "fr");
    const result = await giveTo(C);
    expect(result).toEqual({
      status: "error",
      message:
        "Cet écran fait encore partie de campagnes de son client actuel\u00a0: Menu midi. Retirez-le d'abord de ces campagnes (depuis l'espace du client), ou attendez la fin de leur suppression. Il est aussi lié à des campagnes d'un autre client (client entre parenthèses)\u00a0: Affinage (Fromagerie Dupont), Brioches (Boulangerie Martin). Pour chacune, ouvrez l'espace de son client depuis sa fiche (liens ci-dessous) et supprimez la campagne (elle s'arrête aussi sur les écrans de ce client), ou, si elle est déjà en cours de suppression, attendez. Réessayez quand la suppression est finie (quelques minutes).",
      links: [
        { id: own, href: fiche(f.ids.A), label: "Fiche du client de la campagne «\u00a0Menu midi\u00a0»" },
        { id: ofC, href: fiche(C), label: "Fiche du client «\u00a0Fromagerie Dupont\u00a0» (campagne «\u00a0Affinage\u00a0»)" },
        { id: ofB, href: fiche(f.ids.B), label: "Fiche du client «\u00a0Boulangerie Martin\u00a0» (campagne «\u00a0Brioches\u00a0»)" },
      ],
    });
    await as("admin", "en");
    const english = await giveTo(C);
    expect(english).toMatchObject({
      status: "error",
      links: [
        { id: own, href: fiche(f.ids.A), label: "Client page for the campaign “Menu midi”" },
        { id: ofC, href: fiche(C), label: "Page of the client “Fromagerie Dupont” (campaign “Affinage”)" },
        { id: ofB, href: fiche(f.ids.B), label: "Page of the client “Boulangerie Martin” (campaign “Brioches”)" },
      ],
    });
    expect((english as { message: string }).message).toContain(": Affinage (Fromagerie Dupont), Brioches (Boulangerie Martin). ");
    expect((english as { message: string }).message).not.toContain("\u00a0");
    // Ordre des liens = ordre des noms dans le message.
    const msg = (result as { message: string }).message;
    const positions = ["Menu midi", "Affinage", "Brioches"].map((n) => msg.indexOf(n));
    expect([...positions].sort((x, y) => x - y)).toEqual(positions);
    expect(await snapshot()).toEqual(before);
    expect(logs().join("\n")).not.toMatch(/Brioches|Affinage|Boulangerie|Fromagerie/);
  });

  it("noms spéciaux (guillemets, balise, &, espace insécable) : repris tels quels dans le libellé, aucun lien de plus, adresse inchangée", async () => {
    await f.handle.db.update(clients).set({ name: `Chez "Lulu" <img src=x onerror=alert(1)>` }).where(eq(clients.id, f.ids.B));
    const weird = `<script>alert('x')</script> "Soldes" & co\u00a0!`;
    const ofB = await campaign(f.ids.B, weird, screenOfA, [401]);
    await as("admin", "fr");
    const result = await remove();
    expect(result).toMatchObject({
      status: "error",
      links: [{ id: ofB, href: fiche(f.ids.B), label: `Fiche du client «\u00a0Chez "Lulu" <img src=x onerror=alert(1)>\u00a0» (campagne «\u00a0${weird}\u00a0»)` }],
    });
    expect((result as { message: string }).message).toContain(`${weird} (Chez "Lulu" <img src=x onerror=alert(1)>)`);
  });
});

describe("isolation au niveau des actions", () => {
  it("admin dans l'espace de A, de B ou de C (« Ouvrir l'espace ») : retrait, attribution et suppression introuvables, rien n'est nommé ni modifié", async () => {
    await campaign(f.ids.B, "Viennoiseries", screenOfA, [401]);
    await campaign(C, "Raclette", freeScreen, [402]);
    const before = await snapshot();
    const logs = watchConsole();
    for (const space of [f.ids.A, f.ids.B, C]) {
      await as("admin", "fr");
      await f.handle.db.update(sessions).set({ actingAsClientId: space }).where(eq(sessions.userId, f.ids.admin));
      for (const run of [remove, () => giveTo(C), deleteFree]) {
        const error = await run().then(
          (value) => value,
          (e: unknown) => e,
        );
        expect(error).toBeInstanceOf(NotFound);
      }
      await f.handle.db.update(sessions).set({ actingAsClientId: null }).where(eq(sessions.userId, f.ids.admin));
    }
    expect(await snapshot()).toEqual(before);
    expect(logs().join("\n")).not.toMatch(/Viennoiseries|Raclette|Boulangerie|Fromagerie/);
  });

  it("gérant de A, de B : « Attribuer » introuvable aussi (pas seulement retrait et suppression)", async () => {
    await campaign(f.ids.B, "Viennoiseries", screenOfA, [401]);
    const before = await snapshot();
    for (const who of ["a", "b"] as const) {
      await as(who, "fr");
      const error = await giveTo(f.ids.B).then(
        (value) => value,
        (e: unknown) => e,
      );
      expect(error, who).toBeInstanceOf(NotFound);
    }
    expect(await snapshot()).toEqual(before);
  });
});

describe("suivre la consigne", () => {
  it("une fois l'écran retiré de la campagne de B (espace de B), « Retirer du client » passe et mène à la page de l'écran", async () => {
    const ofB = await campaign(f.ids.B, "Brioches", screenOfA, [401]);
    await as("admin", "fr");
    expect(await remove()).toMatchObject({ status: "error" });
    await f.handle.db.delete(campaignScreens).where(eq(campaignScreens.campaignId, ofB));
    await expect(remove()).rejects.toThrow(Redirected);
    expect((await f.handle.db.select().from(screens).where(eq(screens.id, screenOfA)))[0]!.clientId).toBeNull();
  });
});
