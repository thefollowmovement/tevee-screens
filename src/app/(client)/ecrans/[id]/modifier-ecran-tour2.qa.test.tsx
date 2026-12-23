// QA T08b (tour 2) : corrections du tour 2 côté serveur, par les vraies
// actions (session better-auth → garde → PGlite) — messages accordés
// (« le début » / « la fin »), années 1999 / 2000 / 2037 / 2038 et leurs
// changements d'heure, secondes « :00 » acceptées et « :30 » refusées, une
// date de l'heure répétée renvoyée avec « :00 » jamais réécrite, isolation
// des clients avec ces nouveaux formats, et le texte de confirmation
// d'« Annuler » choisi d'après l'état de la publication (en cours / en
// attente de l'écran / terminée). Même montage que `modifier-ecran.qa.test.tsx`.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import { isValidElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { auditLog, jobs, media, screenItems, screens, sessions } from "@/server/db/schema";
import { PublishBar } from "./editor";
import { EDITOR_IDLE, NOT_FOUND_MESSAGE, type EditorActionState } from "./editor-state";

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
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-modifier-ecran-qa2-"));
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

/** Aucun jargon technique ni code d'erreur dans un message destiné au commerçant. */
const JARGON = /xibo|widget|playlist|layout|display ?group|http|\/api\/|\b[45]\d\d\b|undefined|null|NaN|error|exception/i;

const message = (r: EditorActionState | string) => (typeof r === "string" ? r : r.message ?? "");



describe("QA T08b tour 2 — période : années limites et changements d'heure", () => {
  const set = (debut: string, fin: string, itemId = ids.item1) =>
    act("modifierElement", { itemId, espaceClientId: f.ids.A, duree: "15", debut, fin });
  const current = async () => (await itemsOf(ids.vitrine))[0]!;

  it("année 1999 (et 0026, 0999) → « pas valide », jamais un faux changement d'heure, rien d'écrit", async () => {
    await as("a");
    for (const value of ["1999-12-31T23:59", "1999-03-28T02:30", "0026-03-29T02:30", "0999-10-25T02:30", "0000-01-01T00:00"]) {
      for (const [debut, fin, label] of [
        [value, "", "début"],
        ["", value, "fin"],
      ] as const) {
        const r = await set(debut, fin);
        expect(r, `${value} ${label}`).toMatchObject({ status: "error" });
        // T08c : message reformulé (l'an 2000 n'est cité que quand c'est la vraie raison).
        expect(message(r), value).toBe(`La date de ${label} de la période n'est pas valide\u00a0: choisissez une date à partir du 1er janvier 2000.`);
        expect(message(r), value).not.toMatch(JARGON);
      }
    }
    expect(await current()).toMatchObject({ from: null, to: null });
  });

  it("année 2000 : 01/01 00:00 accepté ; heure sautée du 26/03/2000 refusée (« le début ») ; heure répétée du 29/10/2000 → la première", async () => {
    await as("a");
    expect(await set("2000-01-01T00:00", "")).toMatchObject({ status: "ok" });
    expect(await current()).toMatchObject({ from: "1999-12-31T23:00:00.000Z" });
    const skipped = await set("2000-03-26T02:30", "");
    expect(message(skipped)).toBe(
      "Le 26/03/2000 à 02:30 n'existe pas à Paris (passage à l'heure d'été, les horloges sautent de 02:00 à 03:00)\u00a0: choisissez 03:00 ou plus tard pour le début de la période.",
    );
    expect(await set("2000-10-29T02:30", "")).toMatchObject({ status: "ok" });
    expect(await current()).toMatchObject({ from: "2000-10-29T00:30:00.000Z" });
  });

  it("année 2037 : heure sautée du 29/03/2037 refusée (« la fin ») ; 25/10/2037 02:30 → la première ; 31/12/2037 23:59 accepté", async () => {
    await as("a");
    const skipped = await set("", "2037-03-29T02:00");
    expect(message(skipped)).toBe(
      "Le 29/03/2037 à 02:00 n'existe pas à Paris (passage à l'heure d'été, les horloges sautent de 02:00 à 03:00)\u00a0: choisissez 03:00 ou plus tard pour la fin de la période.",
    );
    expect(await set("2037-10-25T02:30", "2037-12-31T23:59")).toMatchObject({ status: "ok" });
    expect(await current()).toMatchObject({ from: "2037-10-25T00:30:00.000Z", to: "2037-12-31T22:59:00.000Z" });
    expect(await page(ids.vitrine)).toContain("Période\u00a0: Du 25/10/2037 02:30 (heure d'été) au 31/12/2037 23:59");
  });

  it("année 2038 : refus lisible (31 décembre 2037), en début comme en fin, y compris avec « :00 » ; rien d'écrit", async () => {
    await as("a");
    for (const [debut, fin] of [
      ["2038-01-01T00:01", ""],
      ["", "2038-01-19T04:14"],
      ["", "2038-06-01T10:00:00"],
      ["2038-03-28T02:30", ""],
      ["2099-12-31T23:59", ""],
    ] as const) {
      const r = await set(debut, fin);
      expect(r, `${debut} ${fin}`).toMatchObject({ status: "error" });
      // Pas « n'existe pas à Paris » pour 2038-03-28 02:30 (heure sautée ET hors bornes) : l'un ou l'autre, lisible.
      expect(message(r)).not.toMatch(JARGON);
      if (debut !== "2038-03-28T02:30") expect(message(r)).toBe("Les dates de la période d'affichage doivent être au plus tard le 31 décembre 2037.");
    }
    expect(await current()).toMatchObject({ from: null, to: null });
  });

  it("secondes : « :00 » accepté (même minute) ; « :30 », « :00.000 », « :0 » refusés comme « pas valide »", async () => {
    await as("a");
    expect(await set("2026-07-14T09:30:00", "2026-07-14T18:00:00")).toMatchObject({ status: "ok" });
    expect(await current()).toMatchObject({ from: "2026-07-14T07:30:00.000Z", to: "2026-07-14T16:00:00.000Z" });
    // Heure sautée avec « :00 » : même message, heure affichée sans les secondes.
    expect(message(await set("2026-03-29T02:30:00", ""))).toBe(
      "Le 29/03/2026 à 02:30 n'existe pas à Paris (passage à l'heure d'été, les horloges sautent de 02:00 à 03:00)\u00a0: choisissez 03:00 ou plus tard pour le début de la période.",
    );
    for (const value of ["2026-07-14T09:30:30", "2026-07-14T09:30:00.000", "2026-07-14T09:30:0", "2026-07-14T09:30:60", "2026-07-14T09:30:"]) {
      const r = await set(value, "2026-07-14T18:00");
      expect(r, value).toMatchObject({ status: "error" });
      expect(message(r), value).toContain("La date de début de la période n'est pas valide");
    }
    expect(await current()).toMatchObject({ from: "2026-07-14T07:30:00.000Z", to: "2026-07-14T16:00:00.000Z" });
  });

  it("2e 02:30 du 25/10/2026 (heure d'hiver) posée par l'équipe, renvoyée avec « :00 » : pas réécrite en heure d'été", async () => {
    await as("a");
    await f.handle.db
      .update(screenItems)
      .set({ fromAt: new Date("2026-10-25T01:30:00Z"), toAt: new Date("2026-10-25T01:45:00Z") })
      .where(eq(screenItems.id, ids.item1));
    expect(await set("2026-10-25T02:30:00", "2026-10-25T02:45:00")).toMatchObject({ status: "ok" });
    expect(await current()).toMatchObject({ from: "2026-10-25T01:30:00.000Z", to: "2026-10-25T01:45:00.000Z" });
    // Espaces autour : même chose.
    expect(await set(" 2026-10-25T02:30 ", "2026-10-25T02:45:00 ")).toMatchObject({ status: "ok" });
    expect(await current()).toMatchObject({ from: "2026-10-25T01:30:00.000Z", to: "2026-10-25T01:45:00.000Z" });
  });

  it("fin avant le début avec « :00 » d'un côté seulement : refus lisible, rien d'écrit", async () => {
    await as("a");
    const r = await set("2026-06-01T10:00:00", "2026-06-01T10:00");
    expect(r).toEqual({ status: "error", message: "La fin de la période d'affichage doit être après son début." });
    expect(await current()).toMatchObject({ from: null, to: null });
  });

  it("isolation : le client B (et l'admin dans l'espace de B) ne peut pas modifier l'élément de A, quel que soit le format de date", async () => {
    const before = await allItems();
    for (const who of ["b", "adminB"] as const) {
      if (who === "b") await as("b");
      else await asAdminIn(f.ids.B);
      for (const [debut, fin] of [
        ["2026-07-14T09:30:00", ""],
        ["2026-10-25T02:30", ""],
        ["1999-01-01T00:00", ""],
        ["", "2038-01-01T00:01"],
      ] as const) {
        const r = await act("modifierElement", { itemId: ids.item1, espaceClientId: f.ids.B, duree: "5", debut, fin });
        // Toujours « introuvable » (jamais un message de validation qui confirmerait que l'élément existe).
        expect(r, `${who} ${debut}${fin}`).toEqual({ status: "error", message: NOT_FOUND_MESSAGE });
      }
    }
    expect(await allItems()).toEqual(before);
  });
});

/** Props du composant `PublishBar` dans l'arbre rendu par la page (avant rendu des composants). */
function findPublishBar(node: unknown): Record<string, unknown> | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findPublishBar(child);
      if (found) return found;
    }
    return null;
  }
  if (!isValidElement(node)) return null;
  const props = node.props as Record<string, unknown>;
  if (node.type === PublishBar) return props;
  return findPublishBar(props.children);
}

async function publishBarProps(id: string) {
  const { default: Page } = await import("./page");
  const tree = await Page({ params: Promise.resolve({ id }), searchParams: Promise.resolve({}) } as never);
  return findPublishBar(tree);
}

describe("QA T08b tour 2 — texte de confirmation d'« Annuler » selon l'état de la publication", () => {
  const step = (key: string, status: "pending" | "running" | "succeeded" | "failed" | "waiting") => ({ key, label: key, status });
  const addJob = (status: "pending" | "running" | "succeeded" | "failed" | "waiting", steps: ReturnType<typeof step>[], screenId = ids.vitrine, clientId = f.ids.A) =>
    f.handle.db.insert(jobs).values({ type: "publish", clientId, status, payload: { screenId }, steps, createdByRole: "client" });

  it("aucune publication : `publishing` faux", async () => {
    await as("a");
    expect(await publishBarProps(ids.vitrine)).toMatchObject({ publishing: false });
  });

  it.each([
    // T08c : demandée mais jamais prise par le worker → rien n'a pu partir, texte « exactement ».
    ["pending", [], false],
    ["running", [step("sent", "running")], true],
    // Remise « à faire » après une republication demandée : toujours « en cours ».
    ["waiting", [step("sent", "succeeded")], true],
    // Attente de l'écran hors ligne : l'instantané publié est déjà écrit → « exactement » reste vrai.
    ["waiting", [step("sent", "succeeded"), step("downloaded", "waiting")], false],
    ["succeeded", [step("sent", "succeeded"), step("downloaded", "succeeded"), step("confirmed", "succeeded")], false],
    ["failed", [step("sent", "failed")], false],
  ] as const)("tâche « %s » (étapes %j) → publishing = %s", async (status, steps, publishing) => {
    await as("a");
    await addJob(status, [...steps]);
    expect(await publishBarProps(ids.vitrine)).toMatchObject({ publishing });
  });

  it("T08c : tâche « à faire » déjà prise une fois (nouvel essai prévu) → publishing = true", async () => {
    await as("a");
    await f.handle.db.insert(jobs).values({
      type: "publish",
      clientId: f.ids.A,
      status: "pending",
      payload: { screenId: ids.vitrine },
      steps: [step("sent", "failed")],
      createdByRole: "client",
      startedAt: new Date(),
      attempts: 1,
    });
    expect(await publishBarProps(ids.vitrine)).toMatchObject({ publishing: true });
  });

  it("une publication en cours sur l'écran d'un AUTRE client, ou sur un autre écran du même client, ne change rien ici", async () => {
    await as("a");
    await addJob("running", [step("sent", "running")], ids.ecranB, f.ids.B);
    await addJob("running", [step("sent", "running")], ids.terrasse);
    expect(await publishBarProps(ids.vitrine)).toMatchObject({ publishing: false });
    expect(await publishBarProps(ids.terrasse)).toMatchObject({ publishing: true });
  });

  it("admin dans l'espace de A : même état ; client B sur l'écran de A : 404 (rien n'est lu)", async () => {
    await addJob("running", [step("sent", "running")]);
    await asAdminIn(f.ids.A);
    expect(await publishBarProps(ids.vitrine)).toMatchObject({ publishing: true });
    await as("b");
    expect(await page(ids.vitrine)).toBe("404");
  });
});
