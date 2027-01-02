// QA T82 — essaie de faire sortir une donnée de client par le journal : panne à
// CHAQUE requête de chaque action (et plus seulement à la première), erreurs aux
// formes étranges, compte limité à des restaurants, base qui cite elle-même
// l'e-mail. Textes affichés vérifiés en français et en anglais.
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { adminEn } from "@/i18n/admin/en";
import { adminFr } from "@/i18n/admin/fr";
import { en } from "@/i18n/en";
import { fr } from "@/i18n/fr";
import { breakQueries, createAuthFixture, EMAILS, everything, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { getAuthService } from "@/server/auth/next";
import * as campaignService from "@/server/campaigns/service";
import {
  auditLog,
  campaignMedia,
  campaigns,
  campaignScreens,
  expressBroadcasts,
  expressBroadcastScreens,
  jobs,
  media,
  restaurants,
  screens,
  sessions,
  users,
} from "@/server/db/schema";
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
const WITNESS = "zoe.temoin@example.com";
const NAME = "Zoé Temoin";
const PROMO = "Promo-temoin";
let f: AuthFixture;
let screenId: string;
let mediaId: string;
let restaurantId: string;
let repair: (() => void) | undefined;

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
  await db.insert(restaurants).values({ clientId, name: "Bastille" });
  restaurantId = (await db.select().from(restaurants).where(eq(restaurants.name, "Bastille")))[0]!.id;
});
afterAll(() => f.close());
beforeEach(async () => {
  state.headers = await f.login("a");
  for (const method of METHODS) vi.spyOn(console, method).mockImplementation(() => undefined);
});
afterEach(async () => {
  vi.restoreAllMocks();
  repair?.();
  repair = undefined;
  await f.handle.db.update(users).set({ locale: "fr" });
});

const calls = () => METHODS.flatMap((m) => vi.mocked(console[m]).mock.calls);
const written = () => calls().map((args) => args.map(everything).join(" ")).join("\n");
const forget = () => METHODS.forEach((m) => vi.mocked(console[m]).mockClear());
const settle = (work: Promise<unknown>) =>
  work.then(
    (value) => ({ value, error: undefined as unknown }),
    (error: unknown) => ({ value: undefined, error }),
  );

function form(values: Record<string, string>): FormData {
  const data = new FormData();
  for (const [key, value] of Object.entries({ espaceClientId: f.ids.A, ...values })) data.set(key, value);
  return data;
}
async function newBroadcast(clientId = f.ids.A) {
  const { db } = f.handle;
  const [row] = await db
    .insert(expressBroadcasts)
    .values({ clientId, mediaId, startsAt: new Date("2026-01-01T00:00:00Z"), endsAt: new Date("2037-01-01T00:00:00Z"), status: "active" })
    .returning();
  await db.insert(expressBroadcastScreens).values({ broadcastId: row!.id, screenId });
  return row!.id;
}
async function newCampaign() {
  const { db } = f.handle;
  const [row] = await db
    .insert(campaigns)
    .values({ clientId: f.ids.A, name: PROMO, frequency: "daily", allDay: true, startDate: "2037-01-01", mode: "replace", status: "paused" })
    .returning();
  await db.insert(campaignMedia).values({ campaignId: row!.id, mediaId, position: 0 });
  await db.insert(campaignScreens).values({ campaignId: row!.id, screenId });
  return row!.id;
}

const idle = { status: "idle" as const, message: null };
const launch = (over: Record<string, string> = {}) =>
  lancerDiffusion({ ...idle, errors: {} }, form({ mediaId, screenIds: screenId, fin: "duree", dureeMinutes: "60", ...over }));
const save = (campaignId: string, over: Record<string, string> = {}) =>
  enregistrerCampagne(
    { ...idle, errors: {} },
    form({ campaignId, name: PROMO, mediaIds: mediaId, screenIds: screenId, frequency: "daily", allDay: "1", startDate: "2037-01-01", mode: "replace", diffuser: "1", ...over }),
  );
const today = (locale: "fr" | "en" = "fr") => loadToday({ userId: f.ids.userA, role: "client", clientId: f.ids.A }, new Date(), locale);

/** Les cinq endroits de src/app : ligne au journal, texte affiché. `prepare` : ce qu'il faut en base avant. */
const PLACES = [
  { place: "lancement express", line: "Lancement d'une diffusion express impossible", key: "expressAction.unexpectedLaunch", prepare: async () => "", run: () => launch(), module: expressService, name: "createExpressBroadcast" },
  { place: "lancement jusqu'à la fermeture", line: "Lancement d'une diffusion express impossible", key: "expressAction.unexpectedLaunch", prepare: async () => "", run: () => launch({ fin: "fermeture" }), module: expressService, name: "createExpressUntilClosing" },
  { place: "arrêt express", line: "Arrêt d'une diffusion express impossible", key: "expressAction.unexpectedCancel", prepare: () => newBroadcast(), run: (id: string) => annulerDiffusion(idle, form({ id })), module: expressService, name: "cancelExpressBroadcast" },
  { place: "reprise d'une campagne", line: "Reprise d'une campagne après enregistrement impossible", key: "campaignForm.savedButStillPaused", prepare: newCampaign, run: (id: string) => save(id), module: campaignService, name: "resumeCampaign" },
  { place: "capture", line: "Demande de capture impossible", key: "capture.error", prepare: async () => "", run: () => rafraichirCapture(idle, form({ screenId })), module: screenshot, name: "requestScreenshotOnce" },
  { place: "programme du jour", line: "Programme du jour impossible à lire", key: null, prepare: async () => "", run: () => today(), module: planningLoad, name: "loadPlanningWeek" },
] as const;

const secret = (values: Record<string, unknown>, message = `Failed query: ${WITNESS}`) => Object.assign(new Error(message), values);
const loop = secret({});
(loop as { cause?: unknown }).cause = loop;
let deep: unknown = secret({ code: "ECONNRESET" });
for (let i = 0; i < 3; i++) deep = secret({ cause: deep });
let tooDeep: unknown = secret({ code: "ECONNRESET" });
for (let i = 0; i < 8; i++) tooDeep = secret({ cause: tooDeep });
const named = secret({});
named.name = `${WITNESS} Error`;
/** Forme de l'erreur → ce que le journal a le droit d'en dire. */
const SHAPES: [string, unknown, string][] = [
  ["erreur de PostgreSQL avec détail et valeurs", secret({ cause: secret({ code: "23505", detail: `Key (email)=(${WITNESS}) already exists.`, parameters: [WITNESS], query: WITNESS }) }), "23505"],
  ["quatre causes imbriquées", deep, "ECONNRESET"],
  ["cause trop profonde", tooDeep, "Error"],
  ["erreur qui est sa propre cause", loop, "Error"],
  ["code qui est un e-mail, vrai code dessous", secret({ code: WITNESS, cause: { code: "57P01" } }), "57P01"],
  ["code qui est un e-mail, sans rien dessous", secret({ code: WITNESS }), "Error"],
  ["code sur deux lignes", secret({ code: `ECONNREFUSED\n${WITNESS}` }), "Error"],
  ["code numérique, objet ou vide", secret({ code: 42, cause: { code: { email: WITNESS }, cause: { code: "" } } }), "Error"],
  ["nom qui contient l'e-mail", named, "inconnue"],
  ["texte lancé à la place d'une erreur", WITNESS, "inconnue"],
  ["objet lancé à la place d'une erreur", { message: WITNESS, toString: () => WITNESS }, "inconnue"],
  ["rien du tout", undefined, "inconnue"],
  ["plusieurs adresses essayées", Object.assign(new AggregateError([secret({ code: "EHOSTUNREACH" })], WITNESS), { code: "ECONNREFUSED" }), "ECONNREFUSED"],
  ["plusieurs erreurs sans code", new AggregateError([secret({})], WITNESS), "AggregateError"],
  ["faute de programmation", new TypeError(`Cannot read ${WITNESS}`), "TypeError"],
  ["délai du pilote", secret({ cause: secret({ code: "QUEUE_TIMEOUT" }) }), "QUEUE_TIMEOUT"],
];
/**
 * T83b : une vraie erreur sans code dit aussi l'endroit (ici ce fichier) ; le
 * numéro de ligne n'est pas comparé. Nom douteux : la pile n'est pas lue.
 */
const withPlace = (error: unknown, label: string) =>
  error instanceof Error && label.endsWith("Error") ? `${label} (src/app/journal-panne.t82.qa.test.ts:N)` : label;
const anyLine = (text: unknown) => String(text).replace(/:\d+\)\.$/, ":N).");

describe("QA T82 — erreurs aux formes étranges, à chaque endroit de l'app", () => {
  it.each(PLACES)("$place : une seule ligne fixe, le texte ordinaire en français et en anglais", async ({ line, key, prepare, run, module, name }) => {
    const spy = vi.spyOn(module as unknown as Record<string, () => Promise<unknown>>, name);
    const id = await prepare();
    for (const [locale, texts] of [["fr", fr], ["en", en]] as const) {
      await f.handle.db.update(users).set({ locale }).where(eq(users.id, f.ids.userA));
      for (const [shape, error, label] of SHAPES) {
        forget();
        spy.mockImplementationOnce(async () => {
          throw error;
        });
        const result = await run(id);
        if (key === null) expect(result, shape).toBeNull();
        else expect(result, shape).toMatchObject({ status: "error", message: texts[key] });
        expect(calls().map((args) => args.map(anyLine)), shape).toEqual([[`${line}\u00a0: ${withPlace(error, label)}.`]]);
        expect(everything(result), shape).not.toContain(WITNESS);
      }
    }
    expect(spy).toHaveBeenCalledTimes(SHAPES.length * 2);
  });
});

describe("QA T82 — la base tombe à la énième requête de l'action, session comprise", () => {
  it.each(PLACES)("$place : jamais une valeur dans la console, quel que soit le moment", async ({ line, prepare, run }) => {
    const token = () => state.headers.get("cookie")!.split("=")[1]!.split(".")[0]!;
    let ours = 0;
    for (const lasting of [false, true]) {
      // Jusqu'à ce que l'action finisse sans que la panne l'ait touchée.
      for (let at = 0; ; at++) {
        const id = await prepare();
        forget();
        const down = breakQueries(f.handle, (_text, index) => (lasting ? index >= at : index === at));
        repair = down.repair;
        await settle(Promise.resolve(run(id)));
        down.repair();
        if (down.hits === 0) {
          expect(at).toBeGreaterThan(2);
          break;
        }
        const text = written();
        for (const value of [f.ids.A, f.ids.userA, screenId, mediaId, id, PROMO, EMAILS.a, token(), "Failed query", "connexion refusée"]) {
          if (value !== "") expect(text, `requête ${at}, ${lasting ? "panne durable" : "panne brève"}`).not.toContain(value);
        }
        const lines = calls().map((args) => String(args[0])).filter((l) => l.startsWith(line));
        expect(lines.length).toBeLessThanOrEqual(1);
        for (const l of lines) expect(l).toBe(`${line}\u00a0: ECONNREFUSED.`);
        ours += lines.length;
      }
    }
    expect(ours).toBeGreaterThan(0);
  }, 60_000);
});

describe("QA T82 — création d'un compte : l'e-mail ne sort jamais", () => {
  const create = (over: Record<string, string> = {}, email = WITNESS) =>
    creerUtilisateur({ status: "idle" }, form({ clientId: f.ids.A, email, nom: NAME, ...over }));
  const limited = () => ({ acces: "limite", restaurantIds: restaurantId });
  const rows = async () => ({
    users: (await f.handle.db.select().from(users).where(eq(users.email, WITNESS))).length,
    audit: (await f.handle.db.select().from(auditLog).where(eq(auditLog.action, "user.create"))).length,
  });
  const clean = async () => {
    await f.handle.db.execute(sql`delete from user_restaurants where user_id in (select id from users where email = ${WITNESS})`);
    await f.handle.db.execute(sql`delete from accounts where user_id in (select id from users where email = ${WITNESS})`);
    await f.handle.db.delete(users).where(eq(users.email, WITNESS));
    await f.handle.db.delete(auditLog).where(eq(auditLog.action, "user.create"));
  };
  beforeEach(async () => {
    await f.handle.db.delete(sessions).where(eq(sessions.userId, f.ids.admin));
    state.headers = await f.login("admin");
    forget();
  });
  afterEach(clean);

  it.each([
    ["accès à tout", () => ({}) as Record<string, string>],
    ["compte limité à un restaurant", limited],
  ])("%s : panne à chaque requête, l'erreur levée et le journal ne disent que le code, aucun compte à moitié créé", async (_case, extra) => {
    let down = breakQueries(f.handle, () => false);
    repair = down.repair;
    expect(await create(extra())).toMatchObject({ status: "created", email: WITNESS });
    const total = down.count;
    down.repair();
    await clean();
    const [session] = await f.handle.db.select().from(sessions).where(eq(sessions.userId, f.ids.admin));
    let ours = 0;
    for (const lasting of [false, true]) {
      for (let at = 0; at < total; at++) {
        forget();
        down = breakQueries(f.handle, (_text, index) => (lasting ? index >= at : index === at));
        repair = down.repair;
        const { value, error } = await settle(create(extra()));
        down.repair();
        const where = `requête ${at}, ${lasting ? "panne durable" : "panne brève"}`;
        expect(down.hits, where).toBeGreaterThan(0);
        const text = `${everything(error)}\n${everything(value)}\n${written()}`;
        for (const secretValue of [WITNESS, NAME, session!.token, f.ids.A, restaurantId]) expect(text, where).not.toContain(secretValue);
        expect(error, where).toBeInstanceOf(Error);
        const { message } = error as Error;
        if (message === "Création d'un compte impossible\u00a0: ECONNREFUSED.") {
          ours++;
          expect((error as Error).cause, where).toBeUndefined();
          expect(calls(), where).toEqual([]);
        } else if (message !== "redirect /connexion") {
          // Session illisible, AVANT de lire le formulaire : même traitement depuis T83b.
          expect(message, where).toBe("Lecture de la session impossible\u00a0: ECONNREFUSED.");
          for (const id of [f.ids.admin, session!.id]) expect(text, where).not.toContain(id);
        }
        expect(await rows(), where).toEqual({ users: 0, audit: 0 });
      }
    }
    expect(ours).toBeGreaterThanOrEqual(8);
    expect(await create(extra())).toMatchObject({ status: "created" });
  }, 60_000);

  it("la base cite elle-même l'e-mail dans son refus : seul son code sort", async () => {
    const { db } = f.handle;
    await db.execute(sql.raw(`create function qa_refus() returns trigger language plpgsql as $$ begin raise exception 'refus de %', new.email using errcode = '23514', detail = new.email, hint = new.name; end $$`));
    await db.execute(sql.raw(`create trigger qa_refus before insert on users for each row execute function qa_refus()`));
    try {
      const { error } = await settle(create());
      expect((error as Error).message).toBe("Création d'un compte impossible\u00a0: 23514.");
      expect(`${everything(error)}\n${written()}`).not.toMatch(/temoin/i);
    } finally {
      await db.execute(sql.raw(`drop trigger qa_refus on users; `));
      await db.execute(sql.raw(`drop function qa_refus()`));
    }
  });

  it.each(SHAPES)("%s : remplacée par une erreur sans donnée", async (_shape, thrown, label) => {
    const spy = vi.spyOn(getAuthService(), "createClientUser").mockImplementationOnce(async () => {
      throw thrown;
    });
    const { error } = await settle(create());
    expect(spy).toHaveBeenCalledOnce();
    expect(anyLine((error as Error).message)).toBe(`Création d'un compte impossible\u00a0: ${withPlace(thrown, label)}.`);
    expect(Object.getOwnPropertyNames(error).sort()).toEqual(["message", "stack"]);
    expect(`${everything(error)}\n${written()}`).not.toMatch(/temoin/i);
  });

  it.each([
    ["fr", adminFr],
    ["en", adminEn],
  ] as const)("refus ordinaires en « %s » : mêmes messages, rien au journal", async (locale, texts) => {
    await f.handle.db.update(users).set({ locale }).where(eq(users.id, f.ids.admin));
    const refused = (key: keyof typeof adminFr) => ({ status: "error", message: texts[key] });
    expect(await create({ clientId: "0b7c1a52-3a0e-4a55-9b39-0d5b3a6f0a11" })).toEqual(refused("admin.action.clientNotFound"));
    expect(await create({ clientId: "nimporte quoi" })).toEqual(refused("admin.action.clientNotFound"));
    expect(await create({ clientId: "" })).toEqual(refused("admin.action.clientNotFound"));
    expect(await create({}, "")).toEqual(refused("admin.error.emailInvalid"));
    expect(await create({}, "zoe")).toEqual(refused("admin.error.emailInvalid"));
    expect(await create({}, EMAILS.a.toUpperCase())).toEqual(refused("admin.error.emailTaken"));
    // Restaurant d'un autre client : introuvable, aucun compte.
    const [foreign] = await f.handle.db.select().from(restaurants).where(eq(restaurants.clientId, f.ids.B));
    expect(await create({ acces: "limite", restaurantIds: foreign!.id })).toEqual(refused("admin.action.restaurantNotFound"));
    expect(calls()).toEqual([]);
    expect(await rows()).toEqual({ users: 0, audit: 0 });
  });
});

describe("QA T82 — isolation inchangée", () => {
  it("le gérant B avec les identifiants de A : introuvable, rien de créé, rien au journal", async () => {
    const campaignId = await newCampaign();
    const broadcastId = await newBroadcast();
    state.headers = await f.login("b");
    forget();
    const own = { espaceClientId: f.ids.B };
    const before = (await f.handle.db.select().from(jobs)).length;
    expect(await launch(own)).toMatchObject({ status: "error", message: fr["expressAction.choiceNotFound"] });
    expect(await annulerDiffusion(idle, form({ id: broadcastId, ...own }))).toEqual({ status: "error", message: fr["expressAction.notFound"] });
    expect(await save(campaignId, own)).toMatchObject({ status: "error", message: fr["campaignActions.notFound"] });
    expect(await rafraichirCapture(idle, form({ screenId, ...own }))).toEqual({ status: "error", message: fr["capture.notFound"] });
    // Espace de A annoncé par le formulaire de B.
    expect(await rafraichirCapture(idle, form({ screenId }))).toEqual({ status: "error", message: fr["error.otherTab"] });
    expect((await f.handle.db.select().from(jobs)).length).toBe(before);
    expect(calls()).toEqual([]);
  });
});
