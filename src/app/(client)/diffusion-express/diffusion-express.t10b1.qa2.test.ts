// QA T10b1, tour 2 : actions serveur de la diffusion express aux limites.
// Arrêt à la fin pile (horloge du serveur), arrêt d'une diffusion d'un autre
// client dans chaque état (« introuvable », jamais « déjà terminée »), borne
// des 7 jours sur une semaine qui contient un changement d'heure, et heure de
// fin lue par la page juste après le lancement (heure de Paris). Même banc
// que diffusion-express.qa.test.ts : seuls `next/*` sont simulés.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { createDataAccess, type AccessContext } from "@/server/auth";
import { auditLog, expressBroadcastScreens, expressBroadcasts, jobs, media, screens, sessions } from "@/server/db/schema";
import { expressOverview } from "@/server/express/overview";
import { EXPRESS_FORM_MESSAGES } from "@/server/express/rules";
import {
  EXPRESS_ACTION_IDLE,
  EXPRESS_ALREADY_OVER_MESSAGE,
  EXPRESS_CANCEL_REQUESTED,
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
const JARGON =
  /xibo|widget|playlist|layout|display ?group|schedule|\/api\/|\bhttp|\b[1-5]\d\d\b|tâche|job|token|uuid|sql|constraint|duplicate|violat|undefined|null|nan|error/i;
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
const expressJobs = () => f.handle.db.select().from(jobs).where(eq(jobs.type, "sync_express"));
const ok = (message: string) => ({ status: "ok", message, errors: {} });

/** Diffusion de A posée directement en base (état voulu), sur la vitrine. */
async function broadcastOfA(over: Partial<typeof expressBroadcasts.$inferInsert>) {
  const [row] = await f.handle.db
    .insert(expressBroadcasts)
    .values({
      clientId: f.ids.A,
      mediaId: ids.promo,
      startsAt: new Date("2026-12-02T09:00:00Z"),
      endsAt: new Date("2026-12-02T10:00:00Z"),
      status: "active",
      ...over,
    })
    .returning();
  await f.handle.db.insert(expressBroadcastScreens).values({ broadcastId: row!.id, screenId: ids.vitrine });
  return row!;
}

describe("QA T10b1 tour 2 — annulerDiffusion à la fin pile (horloge du serveur)", () => {
  it("1 ms avant la fin : arrêt accepté ; fin pile : « déjà terminée » ; une heure glissée dans le formulaire n'y change rien", async () => {
    const end = "2026-12-02T10:00:00.000Z";
    const first = await broadcastOfA({ endsAt: new Date(end), xiboEventId: 501 });
    const second = await broadcastOfA({ endsAt: new Date(end), xiboEventId: 502 });
    await as("a");
    serverClock("2026-12-02T09:59:59.999Z");
    expect(await cancel({ id: first.id, espaceClientId: f.ids.A })).toEqual({ status: "ok", message: EXPRESS_CANCEL_REQUESTED });
    serverClock(end);
    const refused = await cancel({ id: second.id, espaceClientId: f.ids.A, now: "2026-12-02T09:00:00Z", maintenant: "2026-12-02T09:00:00Z" });
    expect(refused).toEqual({ status: "error", message: EXPRESS_ALREADY_OVER_MESSAGE });
    expect((await broadcastsOf(f.ids.A)).find((r) => r.id === second.id)).toMatchObject({ status: "active", xiboEventId: 502 });
    // La page (même horloge) : « Terminée », plus de bouton.
    const data = createDataAccess(f.handle.db);
    const ctxA: AccessContext = { userId: f.ids.userA, role: "client", clientId: f.ids.A };
    const all = Object.values(await expressOverview(ctxA, { data })).flat();
    expect(all.find((v) => v.id === second.id)).toMatchObject({ statusLabel: "Terminée", canCancel: false });
    expect(all.find((v) => v.id === first.id)).toMatchObject({ statusLabel: "Arrêt en cours", canCancel: true });
  });
});

describe("QA T10b1 tour 2 — annulerDiffusion : diffusion d'un autre client dans chaque état", () => {
  it("B (client ou admin dans son espace) : « introuvable » pour toutes les diffusions de A, jamais « déjà terminée » ; rien n'est écrit", async () => {
    const targets = [
      await broadcastOfA({ status: "pending", endsAt: new Date("2026-12-02T12:00:00Z") }),
      await broadcastOfA({ status: "active", endsAt: new Date("2026-12-02T12:00:00Z"), xiboEventId: 601 }),
      await broadcastOfA({ status: "cancelled", xiboEventId: 602 }),
      await broadcastOfA({ status: "cancelled" }),
      await broadcastOfA({ status: "failed" }),
      await broadcastOfA({ status: "ended" }),
      await broadcastOfA({ status: "active" }), // fin passée
    ];
    serverClock("2026-12-02T10:30:00Z");
    const before = JSON.stringify(await broadcastsOf(f.ids.A));
    for (const who of ["b", "adminB"] as const) {
      if (who === "b") await as("b");
      else await asAdminIn(f.ids.B);
      for (const t of targets) {
        expect(await cancel({ id: t.id, espaceClientId: f.ids.B })).toEqual({ status: "error", message: EXPRESS_NOT_FOUND });
      }
    }
    expect(JSON.stringify(await broadcastsOf(f.ids.A))).toBe(before);
    expect(await expressJobs()).toEqual([]);
    // Seule l'ouverture de l'espace de B est journalisée : aucune action sur une diffusion.
    expect((await f.handle.db.select().from(auditLog)).map((a) => a.action)).toEqual(["space.open"]);
  });
});

describe("QA T10b1 tour 2 — borne des 7 jours sur une semaine avec changement d'heure", () => {
  it.each([
    // Retour à l'heure d'hiver dans la semaine : « même heure dans 7 jours » = 7 jours + 1 h réels.
    { now: "2026-10-22T10:00:00Z", okDate: "2026-10-29T11:00", tooLate: "2026-10-29T11:01", sameWall: "2026-10-29T12:00", sameWallOk: false },
    { now: "2027-10-28T10:00:00Z", okDate: "2027-11-04T11:00", tooLate: "2027-11-04T11:01", sameWall: "2027-11-04T12:00", sameWallOk: false },
    // Passage à l'heure d'été : « même heure dans 7 jours » = 6 jours 23 h réels, 13:00 = 7 jours pile.
    { now: "2026-03-26T11:00:00Z", okDate: "2026-04-02T13:00", tooLate: "2026-04-02T13:01", sameWall: "2026-04-02T12:00", sameWallOk: true },
    { now: "2027-03-25T11:00:00Z", okDate: "2027-04-01T13:00", tooLate: "2027-04-01T13:01", sameWall: "2027-04-01T12:00", sameWallOk: true },
  ])("maintenant $now (12:00 à Paris) : 7 jours réels au plus", async ({ now, okDate, tooLate, sameWall, sameWallOk }) => {
    serverClock(now);
    await as("a");
    expect(await launch(form({ fin: "date", dateFin: okDate }))).toEqual(ok(EXPRESS_LAUNCH_REQUESTED));
    expect(await launch(form({ fin: "date", dateFin: tooLate }))).toEqual({
      status: "error",
      message: EXPRESS_FORM_INVALID,
      errors: { dateFin: EXPRESS_FORM_MESSAGES.endTooLate },
    });
    const same = await launch(form({ fin: "date", dateFin: sameWall }));
    if (sameWallOk) expect(same).toEqual(ok(EXPRESS_LAUNCH_REQUESTED));
    else expect(same).toMatchObject({ status: "error", errors: { dateFin: EXPRESS_FORM_MESSAGES.endTooLate } });
    // Par la durée : 10 080 min = 7 jours réels, quelle que soit l'heure murale d'arrivée.
    expect(await launch(form({ fin: "duree", dureeMinutes: "10080" }))).toEqual(ok(EXPRESS_LAUNCH_REQUESTED));
    const ends = (await broadcastsOf(f.ids.A)).map((r) => r.endsAt.getTime() - new Date(now).getTime());
    for (const ms of ends) expect(ms).toBeLessThanOrEqual(7 * 24 * 3_600_000);
    expect(ends).toHaveLength(sameWallOk ? 3 : 2);
  });
});

describe("QA T10b1 tour 2 — lancer puis lire la page : fin en heure de Paris", () => {
  it.each([
    // Passage à l'heure d'été : 5 min depuis 01:58 → 03:03 ; « 03:00 » depuis 01:50 → 10 min réelles.
    { now: "2026-03-29T00:58:00Z", fields: { fin: "duree", dureeMinutes: "5" }, endIso: "2026-03-29T01:03:00.000Z", label: "jusqu'à 03:03" },
    { now: "2027-03-28T00:50:00Z", fields: { fin: "heure", heureFin: "03:00" }, endIso: "2027-03-28T01:00:00.000Z", label: "jusqu'à 03:00" },
    // Retour à l'heure d'hiver : « 02:30 » à 01:50 → la première (heure d'été) ; 90 min depuis 01:50 → 02:20 heure d'hiver.
    { now: "2026-10-24T23:50:00Z", fields: { fin: "heure", heureFin: "02:30" }, endIso: "2026-10-25T00:30:00.000Z", label: "jusqu'à 02:30 (heure d'été)" },
    { now: "2027-10-30T23:50:00Z", fields: { fin: "duree", dureeMinutes: "90" }, endIso: "2027-10-31T01:20:00.000Z", label: "jusqu'à 02:20 (heure d'hiver)" },
    { now: "2027-10-30T23:50:00Z", fields: { fin: "date", dateFin: "2027-10-31T02:10" }, endIso: "2027-10-31T00:10:00.000Z", label: "jusqu'à 02:10 (heure d'été)" },
    // Minuit : « 00:00 » à 23:50 → ce soir ; « 00:05 » à 00:00 pile → 5 min.
    { now: "2026-12-02T22:50:00Z", fields: { fin: "heure", heureFin: "00:00" }, endIso: "2026-12-02T23:00:00.000Z", label: "jusqu'à demain 00:00" },
    { now: "2026-12-02T23:00:00Z", fields: { fin: "heure", heureFin: "00:05" }, endIso: "2026-12-02T23:05:00.000Z", label: "jusqu'à 00:05" },
    // Nouvel an.
    { now: "2026-12-31T22:30:00Z", fields: { fin: "date", dateFin: "2027-01-01T01:00" }, endIso: "2027-01-01T00:00:00.000Z", label: "jusqu'à demain 01:00" },
  ] as { now: string; fields: Record<string, string>; endIso: string; label: string }[])("$now, $fields.fin → $label", async ({ now, fields, endIso, label }) => {
    serverClock(now);
    await as("a");
    expect(await launch(form(fields))).toEqual(ok(EXPRESS_LAUNCH_REQUESTED));
    const [row] = await broadcastsOf(f.ids.A);
    expect(row!.startsAt.toISOString()).toBe(new Date(now).toISOString());
    expect(row!.endsAt.toISOString()).toBe(endIso);
    const data = createDataAccess(f.handle.db);
    const ctxA: AccessContext = { userId: f.ids.userA, role: "client", clientId: f.ids.A };
    const overview = await expressOverview(ctxA, { data });
    expect(overview.current).toEqual([expect.objectContaining({ id: row!.id, statusLabel: "En préparation", endLabel: label, canCancel: true })]);
    // B ne la voit pas.
    const ctxB: AccessContext = { userId: f.ids.userB, role: "client", clientId: f.ids.B };
    expect(JSON.stringify(await expressOverview(ctxB, { data: createDataAccess(f.handle.db) }))).not.toContain(row!.id);
  });
});
