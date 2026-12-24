// T82 — la base tombe pendant une action de l'app : le journal du serveur garde
// le code de la cause, jamais la requête ni ses valeurs. Actions réelles, de
// bout en bout (session better-auth, garde, PGlite) ; à partir de l'appel du
// service, la base refuse tout et Drizzle fabrique sa vraie erreur.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { adminFr } from "@/i18n/admin/fr";
import { fr } from "@/i18n/fr";
import { breakQueries, createAuthFixture, everything, type AuthFixture } from "@/server/auth/auth-test-helpers";
import * as campaignService from "@/server/campaigns/service";
import { campaignMedia, campaigns, campaignScreens, expressBroadcasts, expressBroadcastScreens, jobs, media, screens } from "@/server/db/schema";
import * as expressService from "@/server/express/service";
import * as planningLoad from "@/server/planning/load";
import * as screenshot from "@/server/screens/screenshot";
import { enregistrerCampagne } from "./(client)/campagnes/actions";
import { annulerDiffusion, lancerDiffusion } from "./(client)/diffusion-express/actions";
import { rafraichirCapture } from "./(client)/ecrans/actions";
import { loadToday } from "./(client)/ecrans/today";
import { creerUtilisateur } from "./admin/gestion-actions";

const state = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown }));

vi.mock("next/headers", () => ({
  headers: async () => state.headers,
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirect ${url}`);
  },
  notFound: () => {
    throw new Error("404");
  },
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

const METHODS = ["error", "warn", "log", "info", "debug", "trace", "dir"] as const;
let f: AuthFixture;
let screenId: string;
let mediaId: string;
let repair: (() => void) | undefined;

// Une seule base : le service de connexion et la garde la gardent pour tout le processus.
beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
  const { db } = f.handle;
  const clientId = f.ids.A;
  const [screen] = await db
    .insert(screens)
    .values({ clientId, name: "Vitrine", xiboDisplayId: 1, xiboDisplayGroupId: 21, xiboPlaylistId: 31 })
    .returning();
  screenId = screen!.id;
  await db.insert(jobs).values({ clientId, type: "prepare_screen", status: "succeeded", createdByRole: "admin", payload: { screenId } });
  const [picture] = await db
    .insert(media)
    .values({ clientId, name: "Menu", type: "image", sizeBytes: 1000, mimeType: "image/png", xiboMediaId: 11 })
    .returning();
  mediaId = picture!.id;
});
afterAll(() => f.close());
beforeEach(async () => {
  state.headers = await f.login("a");
  for (const method of METHODS) vi.spyOn(console, method).mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  repair?.();
  repair = undefined;
});

/** Tout ce qui est parti dans la console, objets dépliés en entier. */
const written = () => METHODS.flatMap((m) => vi.mocked(console[m]).mock.calls.map((args) => args.map(everything).join(" "))).join("\n");

/** La base tombe au moment où l'action appelle ce service (la session a déjà été lue). */
function fallDuring<M extends object>(module: M, name: keyof M & string) {
  let broken = false;
  const down = breakQueries(f.handle, () => broken);
  repair = down.repair;
  const real = (module as Record<string, (...args: unknown[]) => unknown>)[name]!;
  vi.spyOn(module as Record<string, (...args: unknown[]) => unknown>, name).mockImplementation((...args) => {
    broken = true;
    down.values = "";
    return real(...args);
  });
  return down;
}

function form(values: Record<string, string>): FormData {
  const data = new FormData();
  for (const [key, value] of Object.entries({ espaceClientId: f.ids.A, ...values })) data.set(key, value);
  return data;
}

/** Une seule ligne au journal : ce texte et le code. La requête en panne contenait bien la valeur témoin. */
function expectOnlyTheCode(down: { hits: number; values: string }, line: string, witness: string) {
  expect(down.hits).toBeGreaterThan(0);
  expect(down.values).toContain(witness);
  expect(METHODS.flatMap((m) => vi.mocked(console[m]).mock.calls)).toEqual([[line]]);
  expect(written()).not.toContain(witness);
}

describe("T82 — base en panne : seul le code de la cause va au journal", () => {
  it("lancement d'une diffusion express", async () => {
    const down = fallDuring(expressService, "createExpressBroadcast");
    const result = await lancerDiffusion({ status: "idle", message: null, errors: {} }, form({ mediaId, screenIds: screenId, fin: "duree", dureeMinutes: "60" }));
    expect(result).toMatchObject({ status: "error", message: fr["expressAction.unexpectedLaunch"] });
    expectOnlyTheCode(down, "Lancement d'une diffusion express impossible\u00a0: ECONNREFUSED.", mediaId);
  });

  it("arrêt d'une diffusion express", async () => {
    const { db } = f.handle;
    const [row] = await db
      .insert(expressBroadcasts)
      .values({ clientId: f.ids.A, mediaId, startsAt: new Date("2026-01-01T00:00:00Z"), endsAt: new Date("2037-01-01T00:00:00Z"), status: "active" })
      .returning();
    await db.insert(expressBroadcastScreens).values({ broadcastId: row!.id, screenId });
    const down = fallDuring(expressService, "cancelExpressBroadcast");
    const result = await annulerDiffusion({ status: "idle", message: null }, form({ id: row!.id }));
    expect(result).toEqual({ status: "error", message: fr["expressAction.unexpectedCancel"] });
    expectOnlyTheCode(down, "Arrêt d'une diffusion express impossible\u00a0: ECONNREFUSED.", row!.id);
  });

  it("reprise d'une campagne après son enregistrement", async () => {
    const { db } = f.handle;
    const [row] = await db
      .insert(campaigns)
      .values({ clientId: f.ids.A, name: "Promo", frequency: "daily", allDay: true, startDate: "2037-01-01", mode: "replace", status: "paused" })
      .returning();
    await db.insert(campaignMedia).values({ campaignId: row!.id, mediaId, position: 0 });
    await db.insert(campaignScreens).values({ campaignId: row!.id, screenId });
    const down = fallDuring(campaignService, "resumeCampaign");
    const result = await enregistrerCampagne(
      { status: "idle", message: null, errors: {} },
      form({ campaignId: row!.id, name: "Promo", mediaIds: mediaId, screenIds: screenId, frequency: "daily", allDay: "1", startDate: "2037-01-01", mode: "replace", diffuser: "1" }),
    );
    expect(result).toMatchObject({ status: "error", message: fr["campaignForm.savedButStillPaused"] });
    expectOnlyTheCode(down, "Reprise d'une campagne après enregistrement impossible\u00a0: ECONNREFUSED.", row!.id);
  });

  it("demande de capture d'un écran", async () => {
    const down = fallDuring(screenshot, "requestScreenshotOnce");
    expect(await rafraichirCapture({ status: "idle", message: null }, form({ screenId }))).toEqual({ status: "error", message: fr["capture.error"] });
    expectOnlyTheCode(down, "Demande de capture impossible\u00a0: ECONNREFUSED.", screenId);
  });

  it("programme du jour de « Mes écrans »", async () => {
    const down = fallDuring(planningLoad, "loadPlanningWeek");
    expect(await loadToday({ userId: f.ids.userA, role: "client", clientId: f.ids.A }, new Date(), "fr")).toBeNull();
    expectOnlyTheCode(down, "Programme du jour impossible à lire\u00a0: ECONNREFUSED.", f.ids.A);
  });
});

describe("T82 — création d'un compte par l'équipe Tevee, base en panne", () => {
  const create = (email: string) => creerUtilisateur({ status: "idle" }, form({ clientId: f.ids.A, email, nom: "Zoé" }));

  it.each([
    ["adresse déjà prise ?", "zoe.temoin1@example.com", /lower\("users"\."email"\)/],
    ["création", "zoe.temoin2@example.com", /^insert into "users"/],
    ["journal d'audit", "zoe.temoin3@example.com", /^insert into "audit_log"/],
  ])("%s : page d'erreur comme avant, sans l'e-mail dans l'erreur que Next écrit", async (_step, email, query) => {
    state.headers = await f.login("admin");
    const down = breakQueries(f.handle, (text) => query.test(text));
    repair = down.repair;
    const error = await create(email).then(() => null, (e: unknown) => e);
    down.repair();
    expect(down.hits).toBe(1);
    expect(down.values).toContain(email);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("Création d'un compte impossible\u00a0: ECONNREFUSED.");
    expect(`${everything(error)}\n${written()}`).not.toMatch(/zoe\.temoin|Failed query/);
    // Base revenue : rien n'était resté, le même envoi marche.
    expect(await create(email)).toMatchObject({ status: "created", email });
  });

  it("refus ordinaires et redirection inchangés", async () => {
    await expect(create("zoe@example.com")).rejects.toThrow("404");
    state.headers = new Headers();
    await expect(create("zoe@example.com")).rejects.toThrow("redirect /connexion");
    state.headers = await f.login("admin");
    await create("zoe@example.com");
    expect(await create("zoe@example.com")).toEqual({ status: "error", message: adminFr["admin.error.emailTaken"] });
  });
});
