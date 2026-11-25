// T10b1 : actions serveur de la diffusion express, de bout en bout
// (action → service → garde → session better-auth → base PGlite). Seuls
// `next/headers`, `next/navigation` et `next/cache` sont simulés. Aucun appel
// au serveur des écrans : les actions écrivent en base et créent une tâche.
// L'horloge (`Date`) est réglée par test : c'est l'horloge « du serveur ».
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { OTHER_TAB_ERROR } from "@/server/auth/next";
import {
  auditLog,
  expressBroadcastScreens,
  expressBroadcasts,
  jobs,
  media,
  screens,
  sessions,
} from "@/server/db/schema";
import { EXPRESS_FORM_MESSAGES } from "@/server/express/rules";
import {
  EXPRESS_ACTION_IDLE,
  EXPRESS_ALREADY_OVER_MESSAGE,
  EXPRESS_CANCEL_REQUESTED,
  EXPRESS_CHOICE_NOT_FOUND,
  EXPRESS_FORM_BROKEN,
  EXPRESS_FORM_IDLE,
  EXPRESS_FORM_INVALID,
  EXPRESS_LAUNCH_REQUESTED,
  EXPRESS_NOT_FOUND,
  EXPRESS_UNEXPECTED_CANCEL,
  EXPRESS_UNEXPECTED_LAUNCH,
  type ExpressActionState,
  type ExpressFormState,
} from "./express-state";

const state = vi.hoisted(() => ({
  headers: new Headers(),
  handle: undefined as unknown,
  revalidated: [] as string[],
  boom: false,
}));

class Redirected extends Error {
  constructor(readonly url: string) {
    super(`redirect ${url}`);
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
    throw new Error("404");
  },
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
// Panne inattendue (base indisponible…) simulée à la demande.
vi.mock("@/server/express/service", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/server/express/service")>();
  const boom = () => Promise.reject(new Error("connexion perdue : HTTP 500 sur /api/schedule (xibo)"));
  return {
    ...real,
    createExpressBroadcast: (...args: Parameters<typeof real.createExpressBroadcast>) =>
      state.boom ? boom() : real.createExpressBroadcast(...args),
    cancelExpressBroadcast: (...args: Parameters<typeof real.cancelExpressBroadcast>) =>
      state.boom ? boom() : real.cancelExpressBroadcast(...args),
  };
});

let f: AuthFixture;
const ids = { vitrine: "", terrasse: "", cuisine: "", fourB: "", promo: "", brouillon: "", croissants: "", expressB: "" };
const MIN = 60_000;
const JARGON = /xibo|widget|playlist|layout|display ?group|schedule|\/api\/|\bhttp|\b[1-5]\d\d\b|tâche|job|token/i;
/** Tous les messages renvoyés pendant les tests (vérifiés sans jargon à la fin). */
const seen: string[] = [];

beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
});
afterAll(async () => {
  for (const message of seen) expect(message).not.toMatch(JARGON);
  await f.close();
});
afterEach(() => {
  vi.useRealTimers();
  state.boom = false;
});

beforeEach(async () => {
  state.headers = new Headers();
  state.revalidated = [];
  const { db } = f.handle;
  await db.delete(sessions);
  await db.delete(auditLog);
  await db.delete(jobs);
  await db.delete(expressBroadcastScreens);
  await db.delete(expressBroadcasts);
  await db.delete(screens);
  await db.delete(media);
  const screen = async (clientId: string, name: string, n: number, prepared = true) => {
    const [row] = await db
      .insert(screens)
      .values({ clientId, name, xiboDisplayId: n, xiboDisplayGroupId: 20 + n, xiboPlaylistId: 30 + n })
      .returning();
    if (prepared) {
      await db
        .insert(jobs)
        .values({ type: "prepare_screen", clientId, status: "succeeded", payload: { screenId: row!.id }, createdByRole: "admin" });
    }
    return row!.id;
  };
  const mk = async (clientId: string, name: string, xiboMediaId: number | null) =>
    (await db.insert(media).values({ clientId, name, type: "image", sizeBytes: 1000, mimeType: "image/png", xiboMediaId }).returning())[0]!.id;
  ids.vitrine = await screen(f.ids.A, "Vitrine", 1);
  ids.terrasse = await screen(f.ids.A, "Terrasse", 2);
  ids.cuisine = await screen(f.ids.A, "Cuisine", 3, false);
  ids.fourB = await screen(f.ids.B, "Four à pain", 4);
  ids.promo = await mk(f.ids.A, "Promo café", 11);
  ids.brouillon = await mk(f.ids.A, "Brouillon", null);
  ids.croissants = await mk(f.ids.B, "Croissants secrets", 15);
  const [b] = await db
    .insert(expressBroadcasts)
    .values({
      clientId: f.ids.B,
      mediaId: ids.croissants,
      startsAt: new Date("2026-01-01T00:00:00Z"),
      endsAt: new Date("2037-01-01T00:00:00Z"),
      status: "active",
      xiboEventId: 900,
    })
    .returning();
  await db.insert(expressBroadcastScreens).values({ broadcastId: b!.id, screenId: ids.fourB });
  ids.expressB = b!.id;
});

/** Horloge du serveur (seul `Date` est simulé). */
function serverClock(iso: string): Date {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(iso));
  return new Date(iso);
}

async function as(who: "anonyme" | "admin" | "a" | "b") {
  state.headers = who === "anonyme" ? new Headers() : await f.login(who);
}
async function asAdminIn(clientId: string) {
  await as("admin");
  const { getAuthService } = await import("@/server/auth/next");
  const session = (await getAuthService().getSession(state.headers))!;
  await getAuthService().openClientSpace(session, clientId);
}

function formData(values: Record<string, string | string[]>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(values)) {
    if (Array.isArray(v)) for (const x of v) fd.append(k, x);
    else fd.set(k, v);
  }
  return fd;
}

async function launch(values: Record<string, string | string[]>): Promise<ExpressFormState | string> {
  const actions = await import("./actions");
  try {
    const result = await actions.lancerDiffusion(EXPRESS_FORM_IDLE, formData(values));
    if (result.message) seen.push(result.message);
    seen.push(...Object.values(result.errors));
    return result;
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    throw error;
  }
}

async function cancel(id: string, espaceClientId = f.ids.A): Promise<ExpressActionState | string> {
  const actions = await import("./actions");
  try {
    const result = await actions.annulerDiffusion(EXPRESS_ACTION_IDLE, formData({ id, espaceClientId }));
    if (result.message) seen.push(result.message);
    return result;
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    throw error;
  }
}

const form = (over: Record<string, string | string[]> = {}) => ({
  espaceClientId: f.ids.A,
  mediaId: ids.promo,
  screenIds: [ids.vitrine, ids.terrasse],
  fin: "duree",
  dureeMinutes: "30",
  ...over,
});

const broadcastsOf = async (clientId: string) =>
  f.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.clientId, clientId));
const screensOf = async (id: string) =>
  (await f.handle.db.select().from(expressBroadcastScreens).where(eq(expressBroadcastScreens.broadcastId, id)))
    .map((r) => r.screenId)
    .sort();
const expressJobs = () => f.handle.db.select().from(jobs).where(eq(jobs.type, "sync_express"));
const ok = (message: string) => ({ status: "ok", message, errors: {} });
const invalid = (errors: ExpressFormState["errors"]) => ({ status: "error", message: EXPRESS_FORM_INVALID, errors });

describe("lancerDiffusion", () => {
  it("client : diffusion « en attente » qui commence à l'heure du serveur, tâche créée, page revalidée, audit", async () => {
    const now = serverClock("2026-12-02T09:15:00Z");
    await as("a");
    expect(await launch(form())).toEqual(ok(EXPRESS_LAUNCH_REQUESTED));
    const [row] = await broadcastsOf(f.ids.A);
    expect(row).toMatchObject({ status: "pending", mediaId: ids.promo, xiboEventId: null });
    expect(row!.startsAt.toISOString()).toBe(now.toISOString());
    expect(row!.endsAt.getTime() - now.getTime()).toBe(30 * MIN);
    expect(await screensOf(row!.id)).toEqual([ids.vitrine, ids.terrasse].sort());
    const [job] = await expressJobs();
    expect(job).toMatchObject({ clientId: f.ids.A, status: "pending", payload: expect.objectContaining({ broadcastId: row!.id }) });
    expect(state.revalidated).toContain("/diffusion-express");
    const [audit] = await f.handle.db.select().from(auditLog).where(eq(auditLog.action, "express.create"));
    expect(audit).toMatchObject({ actorUserId: f.ids.userA, clientId: f.ids.A, actingAsClientId: null });
  });

  it("une heure « maintenant » envoyée par le navigateur est ignorée", async () => {
    const now = serverClock("2026-12-02T09:15:00Z");
    await as("a");
    const result = await launch(
      form({ now: "2026-12-09T09:00:00Z", startsAt: "2026-12-09T09:00", options: '{"now":"2026-12-09"}', maintenant: "2020-01-01T00:00" }),
    );
    expect(result).toEqual(ok(EXPRESS_LAUNCH_REQUESTED));
    const [row] = await broadcastsOf(f.ids.A);
    expect(row!.startsAt.toISOString()).toBe(now.toISOString());
    // Avec un « maintenant » du 9 décembre, une fin à « 10:00 » serait refusée ou mise au 10 : ici, le jour même.
    serverClock("2026-12-02T09:15:00Z");
    expect(await launch(form({ fin: "heure", heureFin: "10:00", dureeMinutes: "", now: "2026-12-02T10:30:00Z" }))).toEqual(
      ok(EXPRESS_LAUNCH_REQUESTED),
    );
    const ends = (await broadcastsOf(f.ids.A)).map((r) => r.endsAt.toISOString()).sort();
    expect(ends).toEqual(["2026-12-02T09:45:00.000Z", "2026-12-03T09:00:00.000Z"].sort());
  });

  it("fin à une heure : aujourd'hui si elle est à venir, sinon demain (heure de Paris)", async () => {
    serverClock("2026-12-02T09:15:00Z"); // 10:15 à Paris
    await as("a");
    expect(await launch(form({ fin: "heure", heureFin: "18:30" }))).toEqual(ok(EXPRESS_LAUNCH_REQUESTED));
    expect(await launch(form({ fin: "heure", heureFin: "08:00" }))).toEqual(ok(EXPRESS_LAUNCH_REQUESTED));
    const ends = (await broadcastsOf(f.ids.A)).map((r) => r.endsAt.toISOString()).sort();
    expect(ends).toEqual(["2026-12-02T17:30:00.000Z", "2026-12-03T07:00:00.000Z"]);
    expect(await launch(form({ fin: "heure", heureFin: "18h30" }))).toMatchObject({
      status: "error",
      errors: { heureFin: expect.stringContaining("HH:MM") },
    });
  });

  it("fin à une date : heure de Paris ; bornes 5 min et 7 jours sous le bon champ", async () => {
    serverClock("2026-12-02T09:15:00Z");
    await as("a");
    expect(await launch(form({ fin: "date", dateFin: "2026-12-05T18:30" }))).toEqual(ok(EXPRESS_LAUNCH_REQUESTED));
    expect((await broadcastsOf(f.ids.A))[0]!.endsAt.toISOString()).toBe("2026-12-05T17:30:00.000Z");
    expect(await launch(form({ fin: "date", dateFin: "2026-12-09T10:16" }))).toEqual(
      invalid({ dateFin: EXPRESS_FORM_MESSAGES.endTooLate }),
    );
    expect(await launch(form({ fin: "date", dateFin: "2026-12-09T10:15" }))).toEqual(ok(EXPRESS_LAUNCH_REQUESTED)); // 7 jours pile
    expect(await launch(form({ fin: "duree", dureeMinutes: "4" }))).toEqual(invalid({ dureeMinutes: EXPRESS_FORM_MESSAGES.endTooSoon }));
    expect(await launch(form({ fin: "duree", dureeMinutes: "5" }))).toEqual(ok(EXPRESS_LAUNCH_REQUESTED));
    expect(await launch(form({ fin: "duree", dureeMinutes: "10081" }))).toEqual(invalid({ dureeMinutes: EXPRESS_FORM_MESSAGES.endTooLate }));
    expect(await launch(form({ fin: "heure", heureFin: "10:18" }))).toEqual(invalid({ heureFin: EXPRESS_FORM_MESSAGES.endTooSoon }));
    expect(await launch(form({ fin: "date", dateFin: "2026-12-01T10:00" }))).toEqual(invalid({ dateFin: EXPRESS_FORM_MESSAGES.endTooSoon }));
    expect(await broadcastsOf(f.ids.A)).toHaveLength(3);
  });

  it.each([
    { spring: "2026-03-29", veille: "2026-03-28", autumn: "2026-10-25", veilleAutomne: "2026-10-24" },
    { spring: "2027-03-28", veille: "2027-03-27", autumn: "2027-10-31", veilleAutomne: "2027-10-30" },
  ])("changements d'heure ($spring / $autumn) : heure inexistante refusée sous le champ, heure répétée = la première", async ({ spring, veille, autumn, veilleAutomne }) => {
    serverClock(`${veille}T22:00:00Z`); // 23:00 la veille du passage à l'heure d'été
    await as("a");
    const [y, m, d] = spring.split("-");
    const skipped = await launch(form({ fin: "heure", heureFin: "02:30" }));
    expect(skipped).toMatchObject({ status: "error", errors: { heureFin: expect.stringContaining(`Le ${d}/${m}/${y} à 02:30 n'existe pas`) } });
    const skippedDate = await launch(form({ fin: "date", dateFin: `${spring}T02:00` }));
    expect(skippedDate).toMatchObject({ status: "error", errors: { dateFin: expect.stringContaining("n'existe pas") } });
    expect(await broadcastsOf(f.ids.A)).toHaveLength(0);
    // 03:30 heure d'été = 01:30 UTC : 2 h 30 réelles après 23:00.
    expect(await launch(form({ fin: "heure", heureFin: "03:30" }))).toEqual(ok(EXPRESS_LAUNCH_REQUESTED));
    expect((await broadcastsOf(f.ids.A))[0]!.endsAt.toISOString()).toBe(`${spring}T01:30:00.000Z`);

    await f.handle.db.delete(jobs).where(eq(jobs.type, "sync_express"));
    await f.handle.db.delete(expressBroadcastScreens);
    await f.handle.db.delete(expressBroadcasts).where(eq(expressBroadcasts.clientId, f.ids.A));
    serverClock(`${veilleAutomne}T20:00:00Z`); // 22:00 heure d'été, la veille du retour à l'heure d'hiver
    await as("a");
    expect(await launch(form({ fin: "heure", heureFin: "02:30" }))).toEqual(ok(EXPRESS_LAUNCH_REQUESTED));
    expect(await launch(form({ fin: "date", dateFin: `${autumn}T02:45` }))).toEqual(ok(EXPRESS_LAUNCH_REQUESTED));
    const ends = (await broadcastsOf(f.ids.A)).map((r) => r.endsAt.toISOString()).sort();
    // La première des deux (heure d'été, UTC+2) : la diffusion la plus courte.
    expect(ends).toEqual([`${autumn}T00:30:00.000Z`, `${autumn}T00:45:00.000Z`]);
  });

  it("saisie refusée : un message par champ, rien n'est créé", async () => {
    serverClock("2026-12-02T09:15:00Z");
    await as("a");
    expect(await launch(form({ mediaId: "", screenIds: [] }))).toEqual(
      invalid({ mediaId: EXPRESS_FORM_MESSAGES.mediaMissing, screenIds: EXPRESS_FORM_MESSAGES.screensMissing }),
    );
    expect(await launch(form({ mediaId: "", screenIds: [], fin: "" }))).toEqual(
      invalid({
        fin: "Choisissez quand la diffusion s'arrête.",
        mediaId: EXPRESS_FORM_MESSAGES.mediaMissing,
        screenIds: EXPRESS_FORM_MESSAGES.screensMissing,
      }),
    );
    // « Jusqu'à la fermeture » n'existe pas encore (T15a / T10b2).
    expect(await launch(form({ fin: "fermeture" }))).toMatchObject({ status: "error", errors: { fin: expect.any(String) } });
    expect(await launch(form({ fin: "duree", dureeMinutes: "-5" }))).toMatchObject({ errors: { dureeMinutes: expect.any(String) } });
    // Visuel pas encore envoyé, écran pas encore prêt : sous le bon champ.
    expect(await launch(form({ mediaId: ids.brouillon }))).toMatchObject({ status: "error", errors: { mediaId: expect.stringContaining("Brouillon") } });
    expect(await launch(form({ screenIds: [ids.cuisine] }))).toMatchObject({ status: "error", errors: { screenIds: expect.stringContaining("Cuisine") } });
    expect(await launch(form({ screenIds: Array.from({ length: 201 }, () => ids.vitrine) }))).toEqual({
      status: "error",
      message: EXPRESS_FORM_BROKEN,
      errors: {},
    });
    expect(await broadcastsOf(f.ids.A)).toHaveLength(0);
    expect(await expressJobs()).toHaveLength(0);
  });

  it("isolation : visuel ou écran d'un autre client → « introuvable », rien n'est créé (client et admin dans l'espace)", async () => {
    serverClock("2026-12-02T09:15:00Z");
    for (const login of [() => as("a"), () => asAdminIn(f.ids.A)]) {
      await login();
      expect(await launch(form({ mediaId: ids.croissants }))).toEqual({ status: "error", message: EXPRESS_CHOICE_NOT_FOUND, errors: {} });
      expect(await launch(form({ screenIds: [ids.vitrine, ids.fourB] }))).toEqual({ status: "error", message: EXPRESS_CHOICE_NOT_FOUND, errors: {} });
      expect(await launch(form({ screenIds: ["inconnu"] }))).toEqual({ status: "error", message: EXPRESS_CHOICE_NOT_FOUND, errors: {} });
    }
    expect(await broadcastsOf(f.ids.A)).toHaveLength(0);
    expect(await broadcastsOf(f.ids.B)).toHaveLength(1);
    expect(await expressJobs()).toHaveLength(0);
  });

  it("admin dans l'espace de A : diffusion de A, l'audit garde l'admin réel ; dans l'espace de B, rien chez A", async () => {
    serverClock("2026-12-02T09:15:00Z");
    await asAdminIn(f.ids.A);
    expect(await launch(form())).toEqual(ok(EXPRESS_LAUNCH_REQUESTED));
    const [row] = await broadcastsOf(f.ids.A);
    const [audit] = await f.handle.db.select().from(auditLog).where(eq(auditLog.action, "express.create"));
    expect(audit).toMatchObject({ actorUserId: f.ids.admin, actingAsClientId: f.ids.A, clientId: f.ids.A, targetId: row!.id });
    await asAdminIn(f.ids.B);
    expect(await launch(form({ espaceClientId: f.ids.B }))).toEqual({ status: "error", message: EXPRESS_CHOICE_NOT_FOUND, errors: {} });
    expect(await broadcastsOf(f.ids.A)).toHaveLength(1);
  });

  it("sans session → /connexion ; admin hors espace → /admin ; autre onglet refusé ; rien n'est créé", async () => {
    serverClock("2026-12-02T09:15:00Z");
    await as("anonyme");
    expect(await launch(form())).toBe("→ /connexion");
    await as("admin");
    expect(await launch(form())).toBe("→ /admin");
    await as("a");
    expect(await launch(form({ espaceClientId: f.ids.B }))).toEqual({ status: "error", message: OTHER_TAB_ERROR, errors: {} });
    expect(await launch(form({ espaceClientId: "" }))).toEqual({ status: "error", message: OTHER_TAB_ERROR, errors: {} });
    expect(await broadcastsOf(f.ids.A)).toHaveLength(0);
    expect(state.revalidated).toEqual([]);
  });

  it("erreur inattendue : message général, aucun détail technique", async () => {
    serverClock("2026-12-02T09:15:00Z");
    await as("a");
    state.boom = true;
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await launch(form())).toEqual({ status: "error", message: EXPRESS_UNEXPECTED_LAUNCH, errors: {} });
    expect(spy).toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe("annulerDiffusion", () => {
  async function launched(): Promise<string> {
    expect(await launch(form())).toEqual(ok(EXPRESS_LAUNCH_REQUESTED));
    return (await broadcastsOf(f.ids.A))[0]!.id;
  }

  it("client : annulée, arrêt demandé (tâche), page revalidée ; une fois la fin passée : « déjà terminée »", async () => {
    serverClock("2026-12-02T09:15:00Z");
    await as("a");
    const id = await launched();
    state.revalidated = [];
    expect(await cancel(id)).toEqual({ status: "ok", message: EXPRESS_CANCEL_REQUESTED });
    expect((await broadcastsOf(f.ids.A))[0]).toMatchObject({ status: "cancelled" });
    expect(await expressJobs()).toHaveLength(1); // la tâche de lancement en attente est reprise
    expect(state.revalidated).toContain("/diffusion-express");
    // Une annulée qui n'est plus dans le planning des écrans ne se ré-annule pas.
    expect(await cancel(id)).toEqual({ status: "error", message: EXPRESS_ALREADY_OVER_MESSAGE });

    expect(await launch(form())).toEqual(ok(EXPRESS_LAUNCH_REQUESTED));
    const other = (await broadcastsOf(f.ids.A)).find((r) => r.status === "pending")!.id;
    serverClock("2026-12-02T09:46:00Z"); // 31 min plus tard : fin passée, heure du serveur
    await as("a");
    expect(await cancel(other)).toEqual({ status: "error", message: EXPRESS_ALREADY_OVER_MESSAGE });
  });

  it("isolation : la diffusion d'un autre client est « introuvable », rien ne change chez lui", async () => {
    serverClock("2026-12-02T09:15:00Z");
    for (const login of [() => as("a"), () => asAdminIn(f.ids.A)]) {
      await login();
      expect(await cancel(ids.expressB)).toEqual({ status: "error", message: EXPRESS_NOT_FOUND });
      expect(await cancel("")).toEqual({ status: "error", message: EXPRESS_NOT_FOUND });
    }
    expect((await broadcastsOf(f.ids.B))[0]).toMatchObject({ status: "active", xiboEventId: 900 });
    expect(await expressJobs()).toHaveLength(0);
  });

  it("admin dans l'espace de A : annule pour A (audit : admin réel) ; dans l'espace de B : introuvable", async () => {
    serverClock("2026-12-02T09:15:00Z");
    await as("a");
    const id = await launched();
    await asAdminIn(f.ids.B);
    expect(await cancel(id, f.ids.B)).toEqual({ status: "error", message: EXPRESS_NOT_FOUND });
    expect((await broadcastsOf(f.ids.A))[0]!.status).toBe("pending");
    await asAdminIn(f.ids.A);
    expect(await cancel(id)).toEqual({ status: "ok", message: EXPRESS_CANCEL_REQUESTED });
    const [audit] = await f.handle.db.select().from(auditLog).where(eq(auditLog.action, "express.cancel"));
    expect(audit).toMatchObject({ actorUserId: f.ids.admin, actingAsClientId: f.ids.A, clientId: f.ids.A, targetId: id });
  });

  it("sans session → /connexion ; admin hors espace → /admin ; autre onglet refusé ; rien n'est annulé", async () => {
    serverClock("2026-12-02T09:15:00Z");
    await as("a");
    const id = await launched();
    await as("anonyme");
    expect(await cancel(id)).toBe("→ /connexion");
    await as("admin");
    expect(await cancel(id)).toBe("→ /admin");
    await as("a");
    expect(await cancel(id, f.ids.B)).toEqual({ status: "error", message: OTHER_TAB_ERROR });
    expect((await broadcastsOf(f.ids.A))[0]!.status).toBe("pending");
  });

  it("erreur inattendue : message général, aucun détail technique", async () => {
    serverClock("2026-12-02T09:15:00Z");
    await as("a");
    const id = await launched();
    state.boom = true;
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await cancel(id)).toEqual({ status: "error", message: EXPRESS_UNEXPECTED_CANCEL });
    spy.mockRestore();
  });
});
