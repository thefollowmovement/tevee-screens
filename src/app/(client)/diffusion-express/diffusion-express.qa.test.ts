// QA T10b1 : actions serveur de la diffusion express — cas limites.
// Isolation A / B (client, admin dans l'espace, autre onglet, champs répétés,
// identifiants piégés, 200 / 201 écrans), champs glissés dans le formulaire
// (horloge, client, statut), bornes exactes à la seconde, minuit et changement
// d'heure par l'action, lecture de la page avec la session. Même banc que
// diffusion-express.test.ts : seuls `next/*` sont simulés.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { OTHER_TAB_ERROR } from "@/server/auth/next";
import { auditLog, expressBroadcastScreens, expressBroadcasts, jobs, media, screens, sessions } from "@/server/db/schema";
import { EXPRESS_FORM_MESSAGES } from "@/server/express/rules";
import {
  EXPRESS_ACTION_IDLE,
  EXPRESS_CANCEL_REQUESTED,
  EXPRESS_CHOICE_NOT_FOUND,
  EXPRESS_FORM_BROKEN,
  EXPRESS_FORM_IDLE,
  EXPRESS_FORM_INVALID,
  EXPRESS_LAUNCH_REQUESTED,
  EXPRESS_NOT_FOUND,
  type ExpressActionState,
  type ExpressFormState,
} from "./express-state";

const state = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown, revalidated: [] as string[] }));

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

let f: AuthFixture;
const ids = { vitrine: "", terrasse: "", fourB: "", promo: "", croissants: "", expressB: "" };
const MIN = 60_000;
const JARGON =
  /xibo|widget|playlist|layout|display ?group|schedule|\/api\/|\bhttp|\b[1-5]\d\d\b|tâche|job|token|uuid|sql|constraint|duplicate|violat|undefined|null|nan|error/i;
const seen: string[] = [];
/** Textes montrés au commerçant (message général + messages par champ). */
const shownText = (r: ExpressFormState | string) =>
  typeof r === "string" ? r : [r.message ?? "", ...Object.values(r.errors)].join(" | ");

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
  const screen = async (clientId: string, name: string, n: number) => {
    const [row] = await db
      .insert(screens)
      .values({ clientId, name, xiboDisplayId: n, xiboDisplayGroupId: 20 + n, xiboPlaylistId: 30 + n })
      .returning();
    await db
      .insert(jobs)
      .values({ type: "prepare_screen", clientId, status: "succeeded", payload: { screenId: row!.id }, createdByRole: "admin" });
    return row!.id;
  };
  const mk = async (clientId: string, name: string, xiboMediaId: number) =>
    (
      await db
        .insert(media)
        .values({ clientId, name, type: "image", sizeBytes: 1000, mimeType: "image/png", xiboMediaId })
        .returning()
    )[0]!.id;
  ids.vitrine = await screen(f.ids.A, "Vitrine", 1);
  ids.terrasse = await screen(f.ids.A, "Terrasse", 2);
  ids.fourB = await screen(f.ids.B, "Four à pain", 4);
  ids.promo = await mk(f.ids.A, "Promo café", 11);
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

type Value = string | Blob;
function formData(values: Record<string, Value | Value[]>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(values)) {
    for (const x of Array.isArray(v) ? v : [v]) fd.append(k, x);
  }
  return fd;
}

async function launch(values: Record<string, Value | Value[]>): Promise<ExpressFormState | string> {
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

async function cancel(values: Record<string, Value | Value[]>): Promise<ExpressActionState | string> {
  const actions = await import("./actions");
  try {
    const result = await actions.annulerDiffusion(EXPRESS_ACTION_IDLE, formData(values));
    if (result.message) seen.push(result.message);
    return result;
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    throw error;
  }
}

const form = (over: Record<string, Value | Value[]> = {}) => ({
  espaceClientId: f.ids.A,
  mediaId: ids.promo,
  screenIds: [ids.vitrine, ids.terrasse],
  fin: "duree",
  dureeMinutes: "30",
  ...over,
});

const broadcastsOf = (clientId: string) =>
  f.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.clientId, clientId));
const allBroadcasts = () => f.handle.db.select().from(expressBroadcasts);
const expressJobs = () => f.handle.db.select().from(jobs).where(eq(jobs.type, "sync_express"));
const ok = (message: string) => ({ status: "ok", message, errors: {} });
const notFound = { status: "error", message: EXPRESS_CHOICE_NOT_FOUND, errors: {} };

/** B n'a rien perdu : sa diffusion, ses écrans, aucune tâche nouvelle. */
async function bUntouched() {
  const rows = await broadcastsOf(f.ids.B);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ id: ids.expressB, status: "active", xiboEventId: 900 });
  expect(await expressJobs().then((j) => j.filter((x) => x.clientId === f.ids.B))).toEqual([]);
}

describe("QA T10b1 — lancerDiffusion : champs glissés dans le formulaire", () => {
  it("client, statut, numéro d'événement, début, fin et horloge envoyés par le navigateur : tous ignorés", async () => {
    const now = serverClock("2026-12-02T09:15:00Z");
    await as("a");
    const result = await launch(
      form({
        clientId: f.ids.B,
        status: "active",
        xiboEventId: "77",
        startsAt: "2026-11-01T00:00:00Z",
        endsAt: "2027-06-01T00:00:00Z",
        now: "2026-12-30T00:00:00Z",
        "options.now": "2026-12-30T00:00:00Z",
        "options[now]": "2026-12-30T00:00:00Z",
        heureCourante: "23:59",
        dateFin: "2026-12-08T10:00", // champ d'un autre choix : ignoré (fin = durée)
      }),
    );
    expect(result).toEqual(ok(EXPRESS_LAUNCH_REQUESTED));
    const [row, ...others] = await broadcastsOf(f.ids.A);
    expect(others).toEqual([]);
    expect(row).toMatchObject({ status: "pending", xiboEventId: null, clientId: f.ids.A });
    expect(row!.startsAt.toISOString()).toBe(now.toISOString());
    expect(row!.endsAt.toISOString()).toBe(new Date(now.getTime() + 30 * MIN).toISOString());
    await bUntouched();
  });

  it("« maintenant » glissé dans le formulaire n'élargit pas les bornes : 4 min refusées, 7 jours + 1 min refusés", async () => {
    serverClock("2026-12-02T09:15:00Z");
    await as("a");
    // Avec un « maintenant » du navigateur à 09:00, « 10:19 » ferait 19 min : l'horloge du serveur dit 4 min.
    expect(await launch(form({ fin: "heure", heureFin: "10:19", now: "2026-12-02T09:00:00Z" }))).toEqual({
      status: "error",
      message: EXPRESS_FORM_INVALID,
      errors: { heureFin: EXPRESS_FORM_MESSAGES.endTooSoon },
    });
    expect(
      await launch(form({ fin: "date", dateFin: "2026-12-09T10:16", now: "2026-12-03T00:00:00Z", maintenant: "2026-12-03T00:00" })),
    ).toEqual({ status: "error", message: EXPRESS_FORM_INVALID, errors: { dateFin: EXPRESS_FORM_MESSAGES.endTooLate } });
    expect(await allBroadcasts()).toHaveLength(1); // celle de B seulement
  });
});

describe("QA T10b1 — lancerDiffusion : bornes exactes, minuit, changement d'heure", () => {
  it("5 min pile acceptées ; 5 min moins 1 s refusées (secondes de l'horloge du serveur)", async () => {
    serverClock("2026-12-02T09:15:00Z");
    await as("a");
    expect(await launch(form({ fin: "heure", heureFin: "10:20" }))).toEqual(ok(EXPRESS_LAUNCH_REQUESTED));
    serverClock("2026-12-02T09:15:01Z");
    expect(await launch(form({ fin: "heure", heureFin: "10:20" }))).toEqual({
      status: "error",
      message: EXPRESS_FORM_INVALID,
      errors: { heureFin: EXPRESS_FORM_MESSAGES.endTooSoon },
    });
    expect(await broadcastsOf(f.ids.A)).toHaveLength(1);
  });

  it("7 jours : à la seconde près, par date et par durée", async () => {
    serverClock("2026-12-02T09:15:30Z"); // 10:15:30 à Paris
    await as("a");
    // 9 décembre 10:15 = 7 jours moins 30 s : accepté ; 10:16 = 7 jours + 30 s : refusé.
    expect(await launch(form({ fin: "date", dateFin: "2026-12-09T10:15" }))).toEqual(ok(EXPRESS_LAUNCH_REQUESTED));
    expect(await launch(form({ fin: "date", dateFin: "2026-12-09T10:16" }))).toMatchObject({
      errors: { dateFin: EXPRESS_FORM_MESSAGES.endTooLate },
    });
    expect(await launch(form({ fin: "duree", dureeMinutes: "10080" }))).toEqual(ok(EXPRESS_LAUNCH_REQUESTED));
    expect(await launch(form({ fin: "duree", dureeMinutes: "10081" }))).toMatchObject({
      errors: { dureeMinutes: EXPRESS_FORM_MESSAGES.endTooLate },
    });
    expect(await broadcastsOf(f.ids.A)).toHaveLength(2);
  });

  it("« jusqu'à 00:00 » à 23:30 → minuit ce soir ; « 23:00 » à 23:30 → demain 23:00", async () => {
    serverClock("2026-12-02T22:30:00Z"); // 23:30 à Paris
    await as("a");
    expect(await launch(form({ fin: "heure", heureFin: "00:00" }))).toEqual(ok(EXPRESS_LAUNCH_REQUESTED));
    expect(await launch(form({ fin: "heure", heureFin: "23:00" }))).toEqual(ok(EXPRESS_LAUNCH_REQUESTED));
    const ends = (await broadcastsOf(f.ids.A)).map((r) => r.endsAt.toISOString()).sort();
    expect(ends).toEqual(["2026-12-02T23:00:00.000Z", "2026-12-03T22:00:00.000Z"]);
  });

  it.each(["2026-10-25", "2027-10-31"])("%s 02:40 (heure d'été) : « 02:30 » = la seconde, 50 min réelles", async (day) => {
    serverClock(`${day}T00:40:00Z`);
    await as("a");
    expect(await launch(form({ fin: "heure", heureFin: "02:30" }))).toEqual(ok(EXPRESS_LAUNCH_REQUESTED));
    expect((await broadcastsOf(f.ids.A))[0]!.endsAt.toISOString()).toBe(`${day}T01:30:00.000Z`);
  });

  it.each(["2026-03-29", "2027-03-28"])("%s 01:58 (heure d'hiver) : « 03:00 » = 2 min réelles → trop court", async (day) => {
    serverClock(`${day}T00:58:00Z`);
    await as("a");
    expect(await launch(form({ fin: "heure", heureFin: "03:00" }))).toMatchObject({
      errors: { heureFin: EXPRESS_FORM_MESSAGES.endTooSoon },
    });
    expect(await launch(form({ fin: "heure", heureFin: "02:30" }))).toMatchObject({
      errors: { heureFin: expect.stringContaining("n'existe pas") },
    });
    expect(await launch(form({ fin: "heure", heureFin: "03:05" }))).toEqual(ok(EXPRESS_LAUNCH_REQUESTED));
    expect((await broadcastsOf(f.ids.A))[0]!.endsAt.toISOString()).toBe(`${day}T01:05:00.000Z`);
  });
});

describe("QA T10b1 — lancerDiffusion : isolation et champs répétés", () => {
  it("client B avec le visuel ou un écran de A : introuvable, rien de créé (ni chez A ni chez B)", async () => {
    serverClock("2026-12-02T09:15:00Z");
    await as("b");
    const base = { espaceClientId: f.ids.B, fin: "duree", dureeMinutes: "30" };
    expect(await launch({ ...base, mediaId: ids.promo, screenIds: [ids.fourB] })).toEqual(notFound);
    expect(await launch({ ...base, mediaId: ids.croissants, screenIds: [ids.vitrine] })).toEqual(notFound);
    expect(await launch({ ...base, mediaId: ids.croissants, screenIds: [ids.fourB, ids.vitrine] })).toEqual(notFound);
    expect(await allBroadcasts()).toHaveLength(1);
    expect(await expressJobs()).toEqual([]);
  });

  it("espace répété : le premier compte ; [B, A] pour A → autre onglet ; [A, B] → espace de A", async () => {
    serverClock("2026-12-02T09:15:00Z");
    await as("a");
    expect(await launch(form({ espaceClientId: [f.ids.B, f.ids.A] }))).toEqual({ status: "error", message: OTHER_TAB_ERROR, errors: {} });
    expect(await broadcastsOf(f.ids.A)).toHaveLength(0);
    expect(await launch(form({ espaceClientId: [f.ids.A, f.ids.B] }))).toEqual(ok(EXPRESS_LAUNCH_REQUESTED));
    expect(await broadcastsOf(f.ids.A)).toHaveLength(1);
    await bUntouched();
  });

  it("admin dans l'espace de B, formulaire de l'espace de A (autre onglet) : refusé, rien de créé", async () => {
    serverClock("2026-12-02T09:15:00Z");
    await asAdminIn(f.ids.B);
    expect(await launch(form())).toEqual({ status: "error", message: OTHER_TAB_ERROR, errors: {} });
    expect(await launch(form({ espaceClientId: f.ids.B }))).toEqual(notFound); // visuel et écrans de A
    expect(await allBroadcasts()).toHaveLength(1);
    expect(await expressJobs()).toEqual([]);
  });

  it("visuel répété : seul le premier compte (celui de B en premier → introuvable ; le sien en premier → le sien)", async () => {
    serverClock("2026-12-02T09:15:00Z");
    await as("a");
    expect(await launch(form({ mediaId: [ids.croissants, ids.promo] }))).toEqual(notFound);
    expect(await broadcastsOf(f.ids.A)).toHaveLength(0);
    expect(await launch(form({ mediaId: [ids.promo, ids.croissants] }))).toEqual(ok(EXPRESS_LAUNCH_REQUESTED));
    const [row] = await broadcastsOf(f.ids.A);
    expect(row!.mediaId).toBe(ids.promo);
    await bUntouched();
  });

  it("200 écrans (mêmes écrans cochés plusieurs fois) : refus lisible, aucune erreur technique ; un écran de B parmi les siens : introuvable", async () => {
    serverClock("2026-12-02T09:15:00Z");
    await as("a");
    const twoHundred = Array.from({ length: 200 }, (_, i) => (i % 2 ? ids.vitrine : ids.terrasse));
    const dup = await launch(form({ screenIds: twoHundred }));
    expect(dup).toMatchObject({ status: "error" });
    expect((dup as ExpressFormState).message).not.toBe(EXPRESS_FORM_BROKEN); // 200 = la limite, pas au-delà
    expect(shownText(dup)).not.toMatch(JARGON);
    const withB = [ids.vitrine, ids.fourB, ids.terrasse];
    expect(await launch(form({ screenIds: withB }))).toEqual(notFound);
    expect(await launch(form({ screenIds: [ids.vitrine, ids.vitrine] }))).toMatchObject({ status: "error" });
    expect(await broadcastsOf(f.ids.A)).toHaveLength(0);
    await bUntouched();
  });

  it.each([
    ["injection SQL", "' OR '1'='1"],
    ["chemin", "../../etc/passwd"],
    ["très long", "x".repeat(10_000)],
    ["identifiant nul", "00000000-0000-0000-0000-000000000000"],
    ["caractère de contrôle", `${"a".repeat(8)}\u0000`],
    ["espaces autour d'un identifiant de B", ` ${"B"} `],
    ["JSON", '{"$ne":null}'],
  ])("visuel piégé (%s) : refus propre, rien de créé", async (_label, raw) => {
    serverClock("2026-12-02T09:15:00Z");
    await as("a");
    const value = raw === ` B ` ? ` ${ids.croissants} ` : raw;
    const result = await launch(form({ mediaId: value }));
    expect(result).toMatchObject({ status: "error" });
    expect(shownText(result)).not.toMatch(JARGON);
    expect(await broadcastsOf(f.ids.A)).toHaveLength(0);
    await bUntouched();
  });

  it.each([
    ["injection SQL", "' OR '1'='1"],
    ["très long", "x".repeat(10_000)],
    ["identifiant de B en majuscules", "UPPER"],
  ])("écran piégé (%s) : refus propre, rien de créé", async (_label, raw) => {
    serverClock("2026-12-02T09:15:00Z");
    await as("a");
    const value = raw === "UPPER" ? ids.fourB.toUpperCase() : raw;
    const result = await launch(form({ screenIds: [ids.vitrine, value] }));
    expect(result).toEqual(notFound);
    expect(await broadcastsOf(f.ids.A)).toHaveLength(0);
    await bUntouched();
  });

  it("fichiers à la place des champs texte : refus propre", async () => {
    serverClock("2026-12-02T09:15:00Z");
    await as("a");
    const file = new Blob(["x"], { type: "text/plain" });
    expect(await launch(form({ screenIds: [ids.vitrine, file] }))).toEqual({ status: "error", message: EXPRESS_FORM_BROKEN, errors: {} });
    expect(await launch(form({ mediaId: file }))).toMatchObject({ errors: { mediaId: EXPRESS_FORM_MESSAGES.mediaMissing } });
    expect(await launch(form({ fin: file }))).toMatchObject({ errors: { fin: expect.any(String) } });
    expect(await launch(form({ espaceClientId: file }))).toEqual({ status: "error", message: OTHER_TAB_ERROR, errors: {} });
    expect(await broadcastsOf(f.ids.A)).toHaveLength(0);
  });

  it("formulaire vide : messages par champ, rien de créé", async () => {
    serverClock("2026-12-02T09:15:00Z");
    await as("a");
    expect(await launch({ espaceClientId: f.ids.A })).toEqual({
      status: "error",
      message: EXPRESS_FORM_INVALID,
      errors: {
        fin: expect.any(String),
        mediaId: EXPRESS_FORM_MESSAGES.mediaMissing,
        screenIds: EXPRESS_FORM_MESSAGES.screensMissing,
      },
    });
    expect(await launch(form({ fin: "duree", dureeMinutes: "" }))).toMatchObject({ errors: { dureeMinutes: expect.any(String) } });
    expect(await launch(form({ fin: "heure", heureFin: "" }))).toMatchObject({ errors: { heureFin: expect.any(String) } });
    expect(await launch(form({ fin: "date", dateFin: "" }))).toMatchObject({ errors: { dateFin: expect.any(String) } });
    expect(await broadcastsOf(f.ids.A)).toHaveLength(0);
    expect(state.revalidated).toEqual([]);
  });
});

describe("QA T10b1 — annulerDiffusion : isolation et champs répétés", () => {
  async function launchedByA(): Promise<string> {
    await as("a");
    expect(await launch(form())).toEqual(ok(EXPRESS_LAUNCH_REQUESTED));
    return (await broadcastsOf(f.ids.A))[0]!.id;
  }

  it("client B sur la diffusion de A (dans son propre espace) : introuvable, A intacte", async () => {
    serverClock("2026-12-02T09:15:00Z");
    const id = await launchedByA();
    await as("b");
    expect(await cancel({ id, espaceClientId: f.ids.B })).toEqual({ status: "error", message: EXPRESS_NOT_FOUND });
    expect(await cancel({ id, espaceClientId: f.ids.A })).toEqual({ status: "error", message: OTHER_TAB_ERROR });
    expect((await broadcastsOf(f.ids.A))[0]!.status).toBe("pending");
    expect(await expressJobs()).toHaveLength(1);
  });

  it("identifiant répété : seul le premier compte (celui de B en premier → introuvable, rien n'est annulé)", async () => {
    serverClock("2026-12-02T09:15:00Z");
    const id = await launchedByA();
    expect(await cancel({ id: [ids.expressB, id], espaceClientId: f.ids.A })).toEqual({ status: "error", message: EXPRESS_NOT_FOUND });
    expect((await broadcastsOf(f.ids.A))[0]!.status).toBe("pending");
    await bUntouched();
    expect(await cancel({ id: [id, ids.expressB], espaceClientId: f.ids.A })).toEqual({ status: "ok", message: EXPRESS_CANCEL_REQUESTED });
    expect((await broadcastsOf(f.ids.A))[0]!.status).toBe("cancelled");
    await bUntouched();
  });

  it.each([
    ["injection SQL", "' OR '1'='1"],
    ["très long", "x".repeat(10_000)],
    ["vide", ""],
    ["identifiant de B en majuscules", "UPPER"],
    ["caractère de contrôle", "abc\u0007"],
  ])("identifiant piégé (%s) : introuvable, rien n'est annulé", async (_label, raw) => {
    serverClock("2026-12-02T09:15:00Z");
    const id = await launchedByA();
    const value = raw === "UPPER" ? ids.expressB.toUpperCase() : raw;
    expect(await cancel({ id: value, espaceClientId: f.ids.A })).toEqual({ status: "error", message: EXPRESS_NOT_FOUND });
    expect((await broadcastsOf(f.ids.A)).find((r) => r.id === id)!.status).toBe("pending");
    await bUntouched();
  });

  it("fichier à la place de l'identifiant, ou pas d'identifiant : introuvable", async () => {
    serverClock("2026-12-02T09:15:00Z");
    await launchedByA();
    expect(await cancel({ id: new Blob(["x"]), espaceClientId: f.ids.A })).toEqual({ status: "error", message: EXPRESS_NOT_FOUND });
    expect(await cancel({ espaceClientId: f.ids.A })).toEqual({ status: "error", message: EXPRESS_NOT_FOUND });
  });

  it("une heure glissée dans le formulaire ne permet pas d'arrêter une diffusion déjà finie", async () => {
    serverClock("2026-12-02T09:15:00Z");
    const id = await launchedByA();
    serverClock("2026-12-02T10:00:00Z"); // fin passée (09:45)
    await as("a");
    const result = await cancel({ id, espaceClientId: f.ids.A, now: "2026-12-02T09:20:00Z", maintenant: "2026-12-02T09:20" });
    expect(result).toMatchObject({ status: "error" });
    expect((await broadcastsOf(f.ids.A))[0]!.status).toBe("pending");
  });
});

describe("QA T10b1 — lecture de la page avec la session", () => {
  it("admin dans l'espace de A puis de B : chacun ne voit que ses diffusions", async () => {
    serverClock("2026-12-02T09:15:00Z");
    await as("a");
    expect(await launch(form())).toEqual(ok(EXPRESS_LAUNCH_REQUESTED));
    const { getCurrentSession } = await import("@/server/auth/next");
    const { expressOverview } = await import("@/server/express/overview");
    const names = async () => {
      const session = (await getCurrentSession())!;
      const o = await expressOverview(session.ctx);
      return [...o.current, ...o.upcoming, ...o.recent].map((v) => `${v.mediaName} → ${v.screenNames.join(", ")}`);
    };
    expect(await names()).toEqual(["Promo café → Terrasse, Vitrine"]);
    await asAdminIn(f.ids.A);
    expect(await names()).toEqual(["Promo café → Terrasse, Vitrine"]);
    await asAdminIn(f.ids.B);
    expect(await names()).toEqual(["Croissants secrets → Four à pain"]);
    await as("b");
    expect(await names()).toEqual(["Croissants secrets → Four à pain"]);
  });
});
