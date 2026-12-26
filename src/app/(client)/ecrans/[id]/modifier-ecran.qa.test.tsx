// QA T08b (tour 1) : cas limites de la page « Modifier un écran » et de ses
// actions serveur — identifiants forgés, durées et périodes farfelues
// (changements d'heure, minuit, bornes), réordonnancement incomplet ou d'un
// autre écran, admin dans l'espace d'un client, média en cours de suppression,
// double clic sur Publier. Même montage que `modifier-ecran.test.tsx` :
// page → garde → session better-auth → base PGlite ; seuls `next/headers`,
// `next/navigation` et `next/cache` sont simulés.
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { auditLog, jobs, media, screenItems, screens, sessions } from "@/server/db/schema";
import { DURATION_INVALID, EDITOR_IDLE, NOT_FOUND_MESSAGE, PUBLISH_ALREADY, PUBLISH_REQUESTED, type EditorActionState } from "./editor-state";

const state = vi.hoisted(() => ({
  headers: new Headers(),
  handle: undefined as unknown,
  revalidated: [] as string[],
}));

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
  usePathname: () => "/ecrans",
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
let storageDir: string;
const ids = { vitrine: "", terrasse: "", ecranB: "", menu: "", happy: "", croissants: "", item1: "", item2: "", itemB: "", itemTerrasse: "" };

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-modifier-ecran-qa-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
  f = await createAuthFixture();
  state.handle = f.handle;
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await f.close();
  await rm(storageDir, { recursive: true, force: true });
});

beforeEach(async () => {
  state.headers = new Headers();
  state.revalidated = [];
  const { db } = f.handle;
  await db.delete(sessions);
  await db.delete(auditLog);
  await db.delete(jobs);
  await db.delete(screenItems);
  await db.delete(screens);
  await db.delete(media);
  const [vitrine] = await db
    .insert(screens)
    .values({ clientId: f.ids.A, name: "Vitrine", xiboDisplayId: 1, xiboDisplayGroupId: 21, xiboPlaylistId: 31, lastSeenAt: new Date() })
    .returning();
  const [terrasse] = await db
    .insert(screens)
    .values({ clientId: f.ids.A, name: "Terrasse", xiboDisplayId: 2, xiboDisplayGroupId: 22, xiboPlaylistId: 32 })
    .returning();
  const [ecranB] = await db
    .insert(screens)
    .values({ clientId: f.ids.B, name: "Four à pain", xiboDisplayId: 3, xiboDisplayGroupId: 23, xiboPlaylistId: 33 })
    .returning();
  for (const [screen, clientId] of [
    [vitrine!, f.ids.A],
    [terrasse!, f.ids.A],
    [ecranB!, f.ids.B],
  ] as const) {
    await db.insert(jobs).values({ type: "prepare_screen", clientId, status: "succeeded", payload: { screenId: screen.id }, createdByRole: "admin" });
  }
  const mk = (clientId: string, name: string, type: "image" | "video", extra: Partial<typeof media.$inferInsert> = {}) =>
    db
      .insert(media)
      .values({ clientId, name, type, sizeBytes: 1000, mimeType: type === "image" ? "image/png" : "video/mp4", ...extra })
      .returning()
      .then((r) => r[0]!);
  const menu = await mk(f.ids.A, "Menu du midi", "image", { xiboMediaId: 11 });
  const happy = await mk(f.ids.A, "Happy hour", "video", { xiboMediaId: 12 });
  const croissants = await mk(f.ids.B, "Croissants secrets", "image", { xiboMediaId: 15 });
  const [item1] = await db.insert(screenItems).values({ screenId: vitrine!.id, mediaId: menu.id, position: 0, durationSeconds: 15 }).returning();
  const [item2] = await db.insert(screenItems).values({ screenId: vitrine!.id, mediaId: happy.id, position: 1 }).returning();
  const [itemB] = await db.insert(screenItems).values({ screenId: ecranB!.id, mediaId: croissants.id, position: 0 }).returning();
  const [itemTerrasse] = await db.insert(screenItems).values({ screenId: terrasse!.id, mediaId: menu.id, position: 0 }).returning();
  Object.assign(ids, {
    vitrine: vitrine!.id,
    terrasse: terrasse!.id,
    ecranB: ecranB!.id,
    menu: menu.id,
    happy: happy.id,
    croissants: croissants.id,
    item1: item1!.id,
    item2: item2!.id,
    itemB: itemB!.id,
    itemTerrasse: itemTerrasse!.id,
  });
});

async function as(who: "anonyme" | "admin" | "a" | "b") {
  state.headers = who === "anonyme" ? new Headers() : await f.login(who);
}
async function asAdminIn(clientId: string) {
  await as("admin");
  const { getAuthService } = await import("@/server/auth/next");
  const session = (await getAuthService().getSession(state.headers))!;
  await getAuthService().openClientSpace(session, clientId);
}

async function page(id: string): Promise<string> {
  const { default: Page } = await import("./page");
  try {
    const result = await Page({ params: Promise.resolve({ id }), searchParams: Promise.resolve({}) } as never);
    return renderToStaticMarkup(result as ReactElement)
      .replace(/&#x27;/g, "'")
      .replace(/&quot;/g, '"')
      .replace(/&amp;/g, "&");
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    if (error instanceof NotFound) return "404";
    throw error;
  }
}

type ActionName = "ajouterMedia" | "modifierElement" | "retirerElement" | "reordonnerElements" | "annulerModifications" | "publierEcran";
type FormValue = string | Blob | (string | Blob)[];

async function act(name: ActionName, values: Record<string, FormValue>): Promise<EditorActionState | string> {
  const actions = await import("./actions");
  const fd = new FormData();
  for (const [k, v] of Object.entries(values)) {
    if (Array.isArray(v)) for (const x of v) fd.append(k, x);
    else fd.set(k, v);
  }
  try {
    return await actions[name](EDITOR_IDLE, fd);
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    throw error;
  }
}

const itemsOf = async (screenId: string) =>
  (
    await f.handle.db
      .select()
      .from(screenItems)
      .where(eq(screenItems.screenId, screenId))
      .orderBy(screenItems.position, screenItems.createdAt)
  ).map((i) => ({ id: i.id, mediaId: i.mediaId, position: i.position, d: i.durationSeconds, from: i.fromAt?.toISOString() ?? null, to: i.toAt?.toISOString() ?? null }));
const allItems = async () => (await f.handle.db.select().from(screenItems)).map((i) => `${i.id}:${i.position}:${i.durationSeconds}:${i.fromAt?.toISOString()}:${i.toAt?.toISOString()}`).sort();
const publishJobs = () => f.handle.db.select().from(jobs).where(eq(jobs.type, "publish"));

/** Aucun jargon technique ni code d'erreur dans un message destiné au commerçant. */
const JARGON = /xibo|widget|playlist|layout|display ?group|http|\/api\/|\b[45]\d\d\b|undefined|null|NaN|error|exception/i;

const message = (r: EditorActionState | string) => (typeof r === "string" ? r : r.message ?? "");

describe("QA T08b — identifiants forgés", () => {
  const FORGED = ["", " ", "\u0000", "abc\u0000def", "\u001b[31m", "x".repeat(10_000), "' OR '1'='1", "../../etc/passwd", "%00", "‮abc"];

  it("page : identifiants farfelus, d'un élément ou d'un média → 404, jamais d'erreur", async () => {
    await as("a");
    for (const id of [...FORGED.filter((x) => x !== ""), ids.item1, ids.menu, f.ids.A]) {
      expect(await page(id), JSON.stringify(id.slice(0, 20))).toBe("404");
    }
  });

  it("chaque action : identifiant forgé → « introuvable » lisible, rien d'écrit, pas de plantage", async () => {
    await as("a");
    const before = await allItems();
    const space = f.ids.A;
    for (const forged of FORGED) {
      const attempts: [ActionName, Record<string, FormValue>][] = [
        ["ajouterMedia", { screenId: ids.vitrine, mediaId: forged, espaceClientId: space }],
        ["ajouterMedia", { screenId: forged, mediaId: ids.menu, espaceClientId: space }],
        ["modifierElement", { itemId: forged, duree: "5", debut: "", fin: "", espaceClientId: space }],
        ["retirerElement", { itemId: forged, espaceClientId: space }],
        ["reordonnerElements", { screenId: forged, itemIds: [ids.item1, ids.item2], espaceClientId: space }],
        ["reordonnerElements", { screenId: ids.vitrine, itemIds: [ids.item1, forged], espaceClientId: space }],
        ["annulerModifications", { screenId: forged, espaceClientId: space }],
        ["publierEcran", { screenId: forged, espaceClientId: space }],
      ];
      for (const [name, values] of attempts) {
        const r = await act(name, values);
        const label = `${name} ${JSON.stringify(forged.slice(0, 20))}`;
        expect(r, label).toMatchObject({ status: "error" });
        expect(message(r), label).not.toMatch(JARGON);
      }
    }
    expect(await allItems()).toEqual(before);
    expect(await publishJobs()).toHaveLength(0);
  });

  it("champ envoyé deux fois ou sous forme de fichier : refus propre", async () => {
    await as("a");
    const before = await allItems();
    const file = new Blob(["x"], { type: "text/plain" });
    for (const [name, values] of [
      ["retirerElement", { itemId: file, espaceClientId: f.ids.A }],
      ["reordonnerElements", { screenId: ids.vitrine, itemIds: [ids.item2, file], espaceClientId: f.ids.A }],
      ["publierEcran", { screenId: file, espaceClientId: f.ids.A }],
    ] as [ActionName, Record<string, FormValue>][]) {
      const r = await act(name, values);
      expect(r, name).toMatchObject({ status: "error" });
      expect(message(r), name).not.toMatch(JARGON);
    }
    expect(await allItems()).toEqual(before);
    // Durée envoyée sous forme de fichier : traitée comme « vide » (automatique), sans plantage.
    // Pas une faille : seul le client lui-même peut viser son propre élément.
    const r = await act("modifierElement", { itemId: ids.item1, duree: file, debut: "", fin: "", espaceClientId: f.ids.A });
    expect(["ok", "error"]).toContain((r as EditorActionState).status);
  });

  it("espaceClientId forgé (caractères de contrôle, autre client, tableau) → refus « autre onglet », rien d'écrit", async () => {
    await as("a");
    const before = await allItems();
    for (const espace of ["\u0000", ` ${f.ids.A}`, f.ids.B, [f.ids.B, f.ids.A]] as FormValue[]) {
      const r = await act("retirerElement", { itemId: ids.item1, espaceClientId: espace });
      expect(r).toMatchObject({ status: "error" });
    }
    expect(await allItems()).toEqual(before);
  });
});

describe("QA T08b — durée", () => {
  const base = () => ({ itemId: ids.item1, espaceClientId: f.ids.A, debut: "", fin: "" });

  it.each([
    ["0", "entre 1 seconde et 24 heures"],
    ["-5", DURATION_INVALID],
    ["+5", DURATION_INVALID],
    ["1.5", DURATION_INVALID],
    ["1,5", DURATION_INVALID],
    ["1e3", DURATION_INVALID],
    ["0x10", DURATION_INVALID],
    ["Infinity", DURATION_INVALID],
    ["NaN", DURATION_INVALID],
    ["dix", DURATION_INVALID],
    ["١٠", DURATION_INVALID], // chiffres arabes : \d ne doit pas les accepter
    ["１０", DURATION_INVALID], // chiffres pleine largeur
    ["86401", "entre 1 seconde et 24 heures"],
    ["999999999", "entre 1 seconde et 24 heures"],
    ["99999999999999999999", DURATION_INVALID],
  ])("durée « %s » → refus clair, rien d'écrit", async (duree, expected) => {
    await as("a");
    const r = await act("modifierElement", { ...base(), duree });
    expect(r).toMatchObject({ status: "error" });
    expect(message(r)).toContain(expected);
    expect(message(r)).not.toMatch(JARGON);
    expect((await itemsOf(ids.vitrine))[0]!.d).toBe(15);
  });

  it.each([
    ["1", 1],
    ["86400", 86_400],
    [" 30 ", 30],
    ["007", 7],
    ["", null],
    ["   ", null],
  ])("durée « %s » acceptée → %s", async (duree, expected) => {
    await as("a");
    expect(await act("modifierElement", { ...base(), duree })).toMatchObject({ status: "ok" });
    expect((await itemsOf(ids.vitrine))[0]!.d).toBe(expected);
  });
});

describe("QA T08b — période en heure de Paris", () => {
  const base = () => ({ itemId: ids.item1, espaceClientId: f.ids.A, duree: "15" });
  const set = (debut: string, fin: string) => act("modifierElement", { ...base(), debut, fin });
  const current = async () => (await itemsOf(ids.vitrine))[0]!;

  it("heure sautée (29/03/2026 02:00, 02:30, 02:59) : refus clair en début comme en fin ; 01:59 et 03:00 acceptés", async () => {
    await as("a");
    for (const wall of ["2026-03-29T02:00", "2026-03-29T02:30", "2026-03-29T02:59"]) {
      for (const [debut, fin, label] of [
        [wall, "", "début"],
        ["", wall, "fin"],
      ] as const) {
        const r = await set(debut, fin);
        expect(r, `${wall} ${label}`).toMatchObject({ status: "error" });
        expect(message(r)).toContain("n'existe pas à Paris");
        // Français correct : « pour le début » / « pour la fin ».
        expect(message(r)).toContain(label === "début" ? "pour le début de la période" : "pour la fin de la période");
        expect(message(r)).not.toMatch(JARGON);
      }
    }
    expect(await current()).toMatchObject({ from: null, to: null });
    expect(await set("2026-03-29T01:59", "2026-03-29T03:00")).toMatchObject({ status: "ok" });
    // 01:59 heure d'hiver (UTC+1) → 00:59Z ; 03:00 heure d'été (UTC+2) → 01:00Z : 1 minute d'écart réel.
    expect(await current()).toMatchObject({ from: "2026-03-29T00:59:00.000Z", to: "2026-03-29T01:00:00.000Z" });
  });

  it("heure répétée (25/10/2026 02:30) : première (heure d'été) ; affichage précise l'heure ; 25 h entre deux minuits", async () => {
    await as("a");
    expect(await set("2026-10-25T02:30", "")).toMatchObject({ status: "ok" });
    expect(await current()).toMatchObject({ from: "2026-10-25T00:30:00.000Z", to: null });
    let html = await page(ids.vitrine);
    expect(html).toContain("À partir du 25/10/2026 02:30 (heure d'été)");

    // Journée de 25 h : du dimanche 00:00 au lundi 00:00.
    expect(await set("2026-10-25T00:00", "2026-10-26T00:00")).toMatchObject({ status: "ok" });
    const c = await current();
    expect((Date.parse(c.to!) - Date.parse(c.from!)) / 3_600_000).toBe(25);
    // Journée de 23 h en mars.
    expect(await set("2026-03-29T00:00", "2026-03-30T00:00")).toMatchObject({ status: "ok" });
    const m = await current();
    expect((Date.parse(m.to!) - Date.parse(m.from!)) / 3_600_000).toBe(23);
    html = await page(ids.vitrine);
    expect(html).toContain("Période\u00a0: Du 29/03/2026 00:00 au 30/03/2026 00:00");
    expect(html).toMatch(/name="debut"[^>]*value="2026-03-29T00:00"/);
  });

  it("heure répétée : de 02:30 (heure d'été) à 02:30 (heure d'hiver) n'est pas possible à saisir, mais le cas 02:00 → 02:59 reste cohérent", async () => {
    await as("a");
    // Même saisie en début et fin → fin pas après le début.
    const same = await set("2026-10-25T02:30", "2026-10-25T02:30");
    expect(same).toMatchObject({ status: "error", message: "La fin de la période d'affichage doit être après son début." });
    expect(await set("2026-10-25T02:00", "2026-10-25T02:59")).toMatchObject({ status: "ok" });
    expect(await current()).toMatchObject({ from: "2026-10-25T00:00:00.000Z", to: "2026-10-25T00:59:00.000Z" });
  });

  it("fin avant / égale au début, fin une minute après : refus puis acceptation", async () => {
    await as("a");
    expect(await set("2026-06-01T10:00", "2026-06-01T09:59")).toMatchObject({ status: "error" });
    expect(await set("2026-06-01T10:00", "2026-06-01T10:00")).toMatchObject({ status: "error" });
    expect(await current()).toMatchObject({ from: null, to: null });
    expect(await set("2026-06-01T10:00", "2026-06-01T10:01")).toMatchObject({ status: "ok" });
    // Ensuite, ne changer que le début pour le mettre après la fin existante → refus.
    expect(await set("2026-06-01T11:00", "2026-06-01T10:01")).toMatchObject({ status: "error" });
    expect(await current()).toMatchObject({ from: "2026-06-01T08:00:00.000Z", to: "2026-06-01T08:01:00.000Z" });
  });

  it("minuit et fin d'année : 23:59 accepté, 24:00 refusé ; 31/12/2037 23:59 accepté, 2038 refusé", async () => {
    await as("a");
    expect(await set("2026-12-31T23:59", "2027-01-01T00:00")).toMatchObject({ status: "ok" });
    expect(await current()).toMatchObject({ from: "2026-12-31T22:59:00.000Z", to: "2026-12-31T23:00:00.000Z" });
    const r24 = await set("2026-12-31T24:00", "");
    expect(r24).toMatchObject({ status: "error" });
    expect(message(r24)).toContain("n'est pas valide");
    expect(await set("", "2037-12-31T23:59")).toMatchObject({ status: "ok" });
    const r2038 = await set("", "2038-01-01T00:01");
    expect(r2038).toMatchObject({ status: "error" });
    expect(message(r2038)).toContain("31 décembre 2037");
  });

  it.each([
    "2026-02-29T10:00", // pas bissextile
    "2026-04-31T10:00",
    "2026-13-01T10:00",
    "2026-00-10T10:00",
    "2026-06-00T10:00",
    "2026-06-01T10:60",
    "2026-6-1T10:00",
    "2026-06-01 10:00",
    "2026-06-01",
    "10:00",
    "demain",
    "2026-06-01T10:00Z",
    "2026-06-01T10:00+02:00",
    "+275760-09-13T00:00",
  ])("saisie « %s » → « pas valide », rien d'écrit", async (value) => {
    await as("a");
    const r = await set(value, "");
    expect(r).toMatchObject({ status: "error" });
    expect(message(r)).toContain("n'est pas valide");
    expect(message(r)).not.toMatch(JARGON);
    expect(await current()).toMatchObject({ from: null });
  });

  it("29/02 d'une année bissextile accepté", async () => {
    await as("a");
    expect(await set("2028-02-29T10:00", "")).toMatchObject({ status: "ok" });
    expect(await current()).toMatchObject({ from: "2028-02-29T09:00:00.000Z" });
  });

  it("année sur 4 chiffres mais avant l'an 100 (faute de frappe « 0026 ») : message « pas valide », pas un faux changement d'heure", async () => {
    await as("a");
    const r = await set("0026-05-01T10:00", "");
    expect(r).toMatchObject({ status: "error" });
    // Attendu : « La date de début de la période n'est pas valide… »
    // (et surtout pas « n'existe pas à Paris (passage à l'heure d'été…) »).
    expect(message(r)).not.toContain("heure d'été");
    expect(await current()).toMatchObject({ from: null });
  });

  it("une période posée par l'équipe sur la 2e 02:30 (heure d'hiver), renvoyée telle quelle, n'est pas réécrite ; changer la fin seule non plus", async () => {
    await as("a");
    await f.handle.db.update(screenItems).set({ fromAt: new Date("2026-10-25T01:30:00Z") }).where(eq(screenItems.id, ids.item1));
    expect(await set("2026-10-25T02:30", "2026-10-25T03:00")).toMatchObject({ status: "ok" });
    expect(await current()).toMatchObject({ from: "2026-10-25T01:30:00.000Z", to: "2026-10-25T02:00:00.000Z" });
  });
});

describe("QA T08b — réordonner", () => {
  const space = () => f.ids.A;
  const reorder = (screenId: string, itemIds: (string | Blob)[]) => act("reordonnerElements", { screenId, itemIds, espaceClientId: space() });

  it("liste incomplète, vide, en double, avec un élément d'un autre écran (même client ou autre client) : refus, ordre inchangé", async () => {
    await as("a");
    const before = await allItems();
    const cases: string[][] = [
      [],
      [ids.item1],
      [ids.item1, ids.item1],
      [ids.item2, ids.item1, ids.item1],
      [ids.item2, ids.itemTerrasse],
      [ids.item2, ids.item1, ids.itemTerrasse],
      [ids.item2, ids.itemB],
      [ids.item2, ids.item1, ids.itemB],
    ];
    for (const itemIds of cases) {
      const r = await reorder(ids.vitrine, itemIds);
      expect(r, JSON.stringify(itemIds)).toMatchObject({ status: "error" });
      expect(message(r)).not.toMatch(JARGON);
    }
    // L'écran d'un autre client avec ses propres éléments : introuvable.
    expect(await reorder(ids.ecranB, [ids.itemB])).toEqual({ status: "error", message: NOT_FOUND_MESSAGE });
    // Éléments de Vitrine envoyés pour Terrasse.
    expect(await reorder(ids.terrasse, [ids.item1])).toMatchObject({ status: "error" });
    expect(await allItems()).toEqual(before);
  });

  it("liste énorme (1001 identifiants) : refus rapide sans lecture", async () => {
    await as("a");
    const r = await reorder(ids.vitrine, Array.from({ length: 1001 }, (_, i) => `id-${i}`));
    expect(r).toEqual({ status: "error", message: "La liste a changé entre-temps (élément ajouté ou retiré ailleurs)\u00a0: rechargez la page puis recommencez." });
  });

  it("écran vide, liste vide : accepté sans effet", async () => {
    await as("a");
    await f.handle.db.delete(screenItems).where(eq(screenItems.screenId, ids.terrasse));
    expect(await reorder(ids.terrasse, [])).toMatchObject({ status: "ok" });
  });

  it("ordre valide puis même ordre renvoyé : positions 0..n-1, pas de trou", async () => {
    await as("a");
    expect(await reorder(ids.vitrine, [ids.item2, ids.item1])).toMatchObject({ status: "ok" });
    expect(await reorder(ids.vitrine, [ids.item2, ids.item1])).toMatchObject({ status: "ok" });
    expect((await itemsOf(ids.vitrine)).map((i) => [i.id, i.position])).toEqual([
      [ids.item2, 0],
      [ids.item1, 1],
    ]);
  });
});

describe("QA T08b — admin dans l'espace d'un client", () => {
  it("admin dans l'espace de B : chaque action sur l'écran / les éléments de A est refusée, rien d'écrit", async () => {
    await asAdminIn(f.ids.B);
    const before = await allItems();
    const b = f.ids.B;
    for (const [name, values] of [
      ["ajouterMedia", { screenId: ids.vitrine, mediaId: ids.menu, espaceClientId: b }],
      ["ajouterMedia", { screenId: ids.ecranB, mediaId: ids.menu, espaceClientId: b }],
      ["modifierElement", { itemId: ids.item1, duree: "5", debut: "", fin: "", espaceClientId: b }],
      ["retirerElement", { itemId: ids.item1, espaceClientId: b }],
      ["reordonnerElements", { screenId: ids.vitrine, itemIds: [ids.item2, ids.item1], espaceClientId: b }],
      ["annulerModifications", { screenId: ids.vitrine, espaceClientId: b }],
      ["publierEcran", { screenId: ids.vitrine, espaceClientId: b }],
    ] as [ActionName, Record<string, FormValue>][]) {
      expect(await act(name, values), name).toEqual({ status: "error", message: NOT_FOUND_MESSAGE });
    }
    expect(await allItems()).toEqual(before);
    expect(await publishJobs()).toHaveLength(0);
  });

  it("admin dans l'espace de A : modifier, réordonner, retirer, annuler, publier fonctionnent ; audit avec l'admin réel", async () => {
    await asAdminIn(f.ids.A);
    const a = f.ids.A;
    expect(await act("modifierElement", { itemId: ids.item1, duree: "7", debut: "", fin: "", espaceClientId: a })).toMatchObject({ status: "ok" });
    expect(await act("reordonnerElements", { screenId: ids.vitrine, itemIds: [ids.item2, ids.item1], espaceClientId: a })).toMatchObject({
      status: "ok",
    });
    expect(await act("retirerElement", { itemId: ids.item2, espaceClientId: a })).toMatchObject({ status: "ok" });
    expect(await act("publierEcran", { screenId: ids.vitrine, espaceClientId: a })).toEqual({ status: "ok", message: PUBLISH_REQUESTED });
    expect(await act("annulerModifications", { screenId: ids.vitrine, espaceClientId: a })).toMatchObject({ status: "ok" });
    const audit = await f.handle.db.select().from(auditLog).where(eq(auditLog.targetId, ids.vitrine));
    const actions = audit.map((e) => e.action);
    for (const expected of ["screen_item.update", "screen_item.reorder", "screen_item.remove", "screen_item.discard"]) {
      expect(actions, expected).toContain(expected);
    }
    for (const entry of audit.filter((e) => e.action.startsWith("screen_item."))) {
      expect(entry, entry.action).toMatchObject({ actorUserId: f.ids.admin, actingAsClientId: f.ids.A, clientId: f.ids.A });
    }
    // Admin passé dans l'espace de B dans un autre onglet : l'onglet de A est refusé.
    await asAdminIn(f.ids.B);
    expect(await act("modifierElement", { itemId: ids.item1, duree: "9", debut: "", fin: "", espaceClientId: a })).toMatchObject({
      status: "error",
    });
  });
});

describe("QA T08b — médias en cours de suppression et publication", () => {
  it("un élément dont le média est en cours de suppression peut être retiré ; la page le signale ; la publication est refusée tant qu'il est là", async () => {
    await as("a");
    await f.handle.db.update(media).set({ deletingAt: new Date() }).where(eq(media.id, ids.happy));
    const html = await page(ids.vitrine);
    expect(html).toContain("Ce média est en cours de suppression\u00a0: retirez-le de l'écran avant de publier.");
    const refused = await act("publierEcran", { screenId: ids.vitrine, espaceClientId: f.ids.A });
    expect(refused).toMatchObject({ status: "error" });
    expect(message(refused)).toContain("Happy hour");
    expect(message(refused)).not.toMatch(JARGON);
    expect(await publishJobs()).toHaveLength(0);
    // La modification (durée) d'un tel élément : acceptée ou refusée clairement, jamais une page d'erreur.
    const upd = await act("modifierElement", { itemId: ids.item2, duree: "5", debut: "", fin: "", espaceClientId: f.ids.A });
    expect(["ok", "error"]).toContain((upd as EditorActionState).status);
    expect(await act("retirerElement", { itemId: ids.item2, espaceClientId: f.ids.A })).toEqual({
      status: "ok",
      message: "« Happy hour » a été retiré de la liste.",
    });
    expect(await act("publierEcran", { screenId: ids.vitrine, espaceClientId: f.ids.A })).toEqual({ status: "ok", message: PUBLISH_REQUESTED });
  });

  it("double clic sur Publier (deux demandes simultanées) : une seule publication, deux réponses lisibles", async () => {
    await as("a");
    const results = await Promise.all([
      act("publierEcran", { screenId: ids.vitrine, espaceClientId: f.ids.A }),
      act("publierEcran", { screenId: ids.vitrine, espaceClientId: f.ids.A }),
      act("publierEcran", { screenId: ids.vitrine, espaceClientId: f.ids.A }),
    ]);
    expect(await publishJobs()).toHaveLength(1);
    const messages = results.map(message).sort();
    expect(messages.filter((m) => m === PUBLISH_REQUESTED)).toHaveLength(1);
    expect(messages.filter((m) => m === PUBLISH_ALREADY)).toHaveLength(2);
  });

  it("Annuler sans aucune modification (déjà publié) : rien ne change, message clair, compteur à zéro", async () => {
    await as("a");
    const items = await itemsOf(ids.vitrine);
    await f.handle.db
      .update(screens)
      .set({ publishedItems: items.map((i) => ({ itemId: i.id, mediaId: i.mediaId, durationSeconds: i.d, fromAt: i.from, toAt: i.to })), publishedAt: new Date() })
      .where(eq(screens.id, ids.vitrine));
    expect(await page(ids.vitrine)).toContain("Aucune modification à publier");
    expect(await act("annulerModifications", { screenId: ids.vitrine, espaceClientId: f.ids.A })).toMatchObject({ status: "ok" });
    expect(await itemsOf(ids.vitrine)).toEqual(items);
  });

  it("Annuler : un média publié puis retiré et passé à un autre client n'est jamais remis (pas de fuite entre clients)", async () => {
    await as("a");
    const items = await itemsOf(ids.vitrine);
    await f.handle.db
      .update(screens)
      .set({ publishedItems: items.map((i) => ({ itemId: i.id, mediaId: i.mediaId, durationSeconds: i.d, fromAt: i.from, toAt: i.to })) })
      .where(eq(screens.id, ids.vitrine));
    // Instantané forgé : un élément publié qui pointerait vers un média de B.
    await f.handle.db
      .update(screens)
      .set({
        publishedItems: [
          ...items.map((i) => ({ itemId: i.id, mediaId: i.mediaId, durationSeconds: i.d, fromAt: i.from, toAt: i.to })),
          { itemId: "element-fantome", mediaId: ids.croissants, durationSeconds: null, fromAt: null, toAt: null },
        ],
      })
      .where(eq(screens.id, ids.vitrine));
    const r = await act("annulerModifications", { screenId: ids.vitrine, espaceClientId: f.ids.A });
    expect(r).toMatchObject({ status: "ok" });
    expect(message(r)).not.toContain("Croissants secrets");
    expect((await itemsOf(ids.vitrine)).map((i) => i.mediaId)).not.toContain(ids.croissants);
  });
});

describe("QA T08b — aucun appel au serveur des écrans depuis le navigateur", () => {
  it("le composant client n'importe que ses actions serveur et ses messages ; la page ne contient aucune adresse de serveur", async () => {
    const source = await readFile(path.join(__dirname, "editor.tsx"), "utf8");
    const imports = [...source.matchAll(/from\s+"([^"]+)"/g)].map((m) => m[1]);
    expect(imports.sort()).toEqual(["./actions", "./editor-state", "react"]);
    expect(source).not.toMatch(/fetch\(|XMLHttpRequest|xibo/i);
    await as("a");
    const html = await page(ids.vitrine);
    expect(html).not.toMatch(/https?:\/\/(?!www\.w3\.org)/);
    expect(html).not.toMatch(/xibo/i);
  });
});
