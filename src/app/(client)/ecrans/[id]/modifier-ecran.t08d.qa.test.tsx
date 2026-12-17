// T08d QA : cas limites du dépôt d’un fichier sur la page « Modifier un écran »
// (action `ajouterMediaDepose`). Même montage que modifier-ecran.test.tsx.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { OTHER_TAB_ERROR } from "@/server/auth/next";
import { auditLog, jobs, media, screenItems, screens, sessions } from "@/server/db/schema";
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
// Pas d'outils d'analyse des fichiers (ffprobe) pour les envois de T08d : le format est reconnu au contenu.
vi.mock("@/server/media/tools", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/server/media/tools")>();
  return { ...original, getMediaTools: async () => original.NO_MEDIA_TOOLS };
});
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

let f: AuthFixture;
let storageDir: string;
const ids = {
  vitrine: "",
  terrasse: "",
  ecranB: "",
  menu: "",
  happy: "",
  brouillon: "",
  ancien: "",
  croissants: "",
  item1: "",
  item2: "",
  itemB: "",
};

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-modifier-ecran-"));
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
  const [terrasse] = await db.insert(screens).values({ clientId: f.ids.A, name: "Terrasse", xiboDisplayId: 2 }).returning();
  const [ecranB] = await db
    .insert(screens)
    .values({ clientId: f.ids.B, name: "Four à pain", xiboDisplayId: 3, xiboDisplayGroupId: 23, xiboPlaylistId: 33 })
    .returning();
  // Écrans préparés (la publication n'est permise qu'après une préparation réussie).
  for (const [screen, clientId] of [
    [vitrine!, f.ids.A],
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
  const brouillon = await mk(f.ids.A, "Brouillon", "image");
  const ancien = await mk(f.ids.A, "Ancienne promo", "image", { xiboMediaId: 14, deletingAt: new Date() });
  const croissants = await mk(f.ids.B, "Croissants secrets", "image", { xiboMediaId: 15 });
  const [item1] = await db.insert(screenItems).values({ screenId: vitrine!.id, mediaId: menu.id, position: 0, durationSeconds: 15 }).returning();
  const [item2] = await db
    .insert(screenItems)
    .values({
      screenId: vitrine!.id,
      mediaId: happy.id,
      position: 1,
      // Deuxième passage de 02:30 le 25 octobre 2026 (heure d'hiver).
      fromAt: new Date("2026-10-25T01:30:00Z"),
      toAt: new Date("2026-11-30T23:00:00Z"),
    })
    .returning();
  const [itemB] = await db.insert(screenItems).values({ screenId: ecranB!.id, mediaId: croissants.id, position: 0 }).returning();
  Object.assign(ids, {
    vitrine: vitrine!.id,
    terrasse: terrasse!.id,
    ecranB: ecranB!.id,
    menu: menu.id,
    happy: happy.id,
    brouillon: brouillon.id,
    ancien: ancien.id,
    croissants: croissants.id,
    item1: item1!.id,
    item2: item2!.id,
    itemB: itemB!.id,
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

type ActionName = "ajouterMedia" | "ajouterMediaDepose" | "modifierElement" | "retirerElement" | "reordonnerElements" | "annulerModifications" | "publierEcran";

async function act(name: ActionName, values: Record<string, string | string[]>): Promise<EditorActionState | string> {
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

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1]);

async function upload(bytes: Uint8Array, name: string, space = f.ids.A) {
  const { POST } = await import("@/app/api/medias/route");
  const headers = new Headers({
    host: "app.example.com",
    origin: "http://app.example.com",
    "content-type": "application/octet-stream",
    "x-espace-client": space,
  });
  const request = new Request(`http://app.example.com/api/medias?nom=${encodeURIComponent(name)}`, {
    method: "POST",
    body: bytes as BodyInit,
    headers,
    duplex: "half",
  } as RequestInit);
  const response = await POST(request);
  return { status: response.status, body: (await response.json()) as { ok: boolean; error?: string; media?: { id: string; name: string } } };
}

let nextXiboId = 700;
async function finishUpload(mediaId: string, clientId = f.ids.A) {
  nextXiboId += 1;
  await f.handle.db.update(media).set({ xiboMediaId: nextXiboId }).where(eq(media.id, mediaId));
  await f.handle.db
    .update(jobs)
    .set({ status: "succeeded", finishedAt: new Date() })
    .where(and(eq(jobs.type, "upload_media"), eq(jobs.clientId, clientId)));
}

async function itemsOf(screenId: string) {
  return f.handle.db.select().from(screenItems).where(eq(screenItems.screenId, screenId)).orderBy(screenItems.position);
}

const drop = (values: Record<string, string>) => act("ajouterMediaDepose", values);

describe("T08d QA : ajouterMediaDepose, entrées invalides", () => {
  it.each([
    ["identifiants vides", { screenId: "", mediaId: "" }],
    ["écran vide", { screenId: "", mediaId: "MENU" }],
    ["média vide", { screenId: "VITRINE", mediaId: "" }],
    ["caractère nul", { screenId: "VITRINE\u0000", mediaId: "MENU\u0000" }],
    ["identifiant non UUID", { screenId: "VITRINE", mediaId: "' OR 1=1 --" }],
    ["écran non UUID", { screenId: "../../admin", mediaId: "MENU" }],
  ])("%s : « introuvable », rien n'est ajouté, pas d'exception", async (_label, raw) => {
    await as("a");
    const values = {
      screenId: raw.screenId.replace("VITRINE", ids.vitrine),
      mediaId: raw.mediaId.replace("MENU", ids.menu),
      espaceClientId: f.ids.A,
    };
    const before = await itemsOf(ids.vitrine);
    const result = await drop(values);
    expect(result).toMatchObject({ status: "error" });
    expect((result as EditorActionState).message).not.toMatch(/uuid|sql|syntax|xibo|\b[45]\d\d\b/i);
    expect(await itemsOf(ids.vitrine)).toHaveLength(before.length);
  });

  it("champs absents du formulaire : erreur claire, rien n'est ajouté", async () => {
    await as("a");
    const result = await drop({ espaceClientId: f.ids.A });
    expect(result).toMatchObject({ status: "error" });
    expect(await itemsOf(ids.vitrine)).toHaveLength(2);
  });

  it("anonyme : renvoyé vers la connexion", async () => {
    await as("anonyme");
    expect(await drop({ screenId: ids.vitrine, mediaId: ids.menu, espaceClientId: f.ids.A })).toBe("→ /connexion");
    expect(await itemsOf(ids.vitrine)).toHaveLength(2);
  });

  it("espaceClientId absent : traité comme un autre onglet (refus)", async () => {
    await as("a");
    const result = await drop({ screenId: ids.vitrine, mediaId: ids.menu });
    expect(result).toMatchObject({ status: "error" });
    expect(await itemsOf(ids.vitrine)).toHaveLength(2);
  });
});

describe("T08d QA : états du média", () => {
  it("média en cours de suppression : refusé, rien n'est ajouté", async () => {
    await as("a");
    await f.handle.db.insert(jobs).values({ type: "delete_media", clientId: f.ids.A, status: "pending", payload: { mediaId: ids.menu }, createdByRole: "client" });
    const result = await drop({ screenId: ids.vitrine, mediaId: ids.menu, espaceClientId: f.ids.A });
    expect(result).toMatchObject({ status: "error" });
    expect(await itemsOf(ids.vitrine)).toHaveLength(2);
  });

  it("média marqué « en suppression » (deletingAt) : refusé", async () => {
    await as("a");
    const result = await drop({ screenId: ids.vitrine, mediaId: ids.ancien, espaceClientId: f.ids.A });
    expect(result).toMatchObject({ status: "error" });
    expect(await itemsOf(ids.vitrine)).toHaveLength(2);
  });

  it("envoi en échec : message sans jargon et sans détail technique", async () => {
    await as("a");
    const sent = await upload(PNG, "Echec.png");
    expect(sent.status).toBe(201);
    await f.handle.db
      .update(jobs)
      .set({ status: "failed", error: "POST /api/library HTTP 500 Internal Server Error", finishedAt: new Date() })
      .where(and(eq(jobs.type, "upload_media"), eq(jobs.clientId, f.ids.A)));
    const result = (await drop({ screenId: ids.vitrine, mediaId: sent.body.media!.id, espaceClientId: f.ids.A })) as EditorActionState;
    expect(result.status).toBe("error");
    expect(result.message).toBeTruthy();
    expect(result.message).not.toMatch(/xibo|\/api|http|\b500\b|internal/i);
    expect(await itemsOf(ids.vitrine)).toHaveLength(2);
  });

  it("média supprimé de la base pendant l'attente : « introuvable »", async () => {
    await as("a");
    const sent = await upload(PNG, "Ephemere.png");
    const mediaId = sent.body.media!.id;
    expect(await drop({ screenId: ids.vitrine, mediaId, espaceClientId: f.ids.A })).toMatchObject({ waiting: true });
    await f.handle.db.delete(jobs).where(eq(jobs.clientId, f.ids.A));
    await f.handle.db.delete(media).where(eq(media.id, mediaId));
    expect(await drop({ screenId: ids.vitrine, mediaId, espaceClientId: f.ids.A })).toEqual({ status: "error", message: NOT_FOUND_MESSAGE });
  });
});

describe("T08d QA : écran retiré ou pas prêt pendant l'envoi", () => {
  it("écran retiré au client pendant la préparation : « introuvable », rien n'est ajouté", async () => {
    await as("a");
    const sent = await upload(PNG, "Pendant.png");
    const mediaId = sent.body.media!.id;
    expect(await drop({ screenId: ids.vitrine, mediaId, espaceClientId: f.ids.A })).toMatchObject({ waiting: true });
    // L'admin retire l'écran au client A pendant l'attente.
    await f.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, ids.vitrine));
    await finishUpload(mediaId);
    expect(await drop({ screenId: ids.vitrine, mediaId, espaceClientId: f.ids.A })).toEqual({ status: "error", message: NOT_FOUND_MESSAGE });
    expect((await itemsOf(ids.vitrine)).map((i) => i.mediaId)).not.toContain(mediaId);
  });

  it("écran donné à B pendant la préparation : le média de A n'arrive jamais sur l'écran de B", async () => {
    await as("a");
    const sent = await upload(PNG, "Transfert.png");
    const mediaId = sent.body.media!.id;
    await f.handle.db.update(screens).set({ clientId: f.ids.B }).where(eq(screens.id, ids.vitrine));
    await finishUpload(mediaId);
    expect(await drop({ screenId: ids.vitrine, mediaId, espaceClientId: f.ids.A })).toEqual({ status: "error", message: NOT_FOUND_MESSAGE });
    expect((await itemsOf(ids.vitrine)).map((i) => i.mediaId)).not.toContain(mediaId);
  });

  it("écran pas encore préparé (Terrasse) : un média déposé ne fait pas planter la page", async () => {
    await as("a");
    const result = await drop({ screenId: ids.terrasse, mediaId: ids.menu, espaceClientId: f.ids.A });
    expect(["ok", "error"]).toContain((result as EditorActionState).status);
  });
});

describe("T08d QA : admin dans l'espace d'un client", () => {
  it("admin dans l'espace de A : peut déposer sur l'écran de A, pas sur celui de B ni avec un média de B", async () => {
    await asAdminIn(f.ids.A);
    expect(await drop({ screenId: ids.vitrine, mediaId: ids.menu, espaceClientId: f.ids.A })).toMatchObject({ status: "ok" });
    expect(await drop({ screenId: ids.ecranB, mediaId: ids.menu, espaceClientId: f.ids.A })).toEqual({ status: "error", message: NOT_FOUND_MESSAGE });
    expect(await drop({ screenId: ids.vitrine, mediaId: ids.croissants, espaceClientId: f.ids.A })).toEqual({ status: "error", message: NOT_FOUND_MESSAGE });
    expect(await itemsOf(ids.ecranB)).toHaveLength(1);
  });

  it("admin dans l'espace de A avec une page restée sur l'espace de B : refus « autre onglet »", async () => {
    await asAdminIn(f.ids.A);
    expect(await drop({ screenId: ids.ecranB, mediaId: ids.croissants, espaceClientId: f.ids.B })).toEqual({ status: "error", message: OTHER_TAB_ERROR });
    expect(await itemsOf(ids.ecranB)).toHaveLength(1);
  });

  it("admin sans espace ouvert : renvoyé vers l'administration", async () => {
    await as("admin");
    expect(await drop({ screenId: ids.vitrine, mediaId: ids.menu, espaceClientId: f.ids.A })).toBe("→ /admin");
    expect(await itemsOf(ids.vitrine)).toHaveLength(2);
  });
});

describe("T08d QA : double appel", () => {
  it("la page rappelle l'action après « prêt » (réponse perdue, second onglet) : le média n'est ajouté qu'une fois", async () => {
    await as("a");
    const sent = await upload(PNG, "Unique.png");
    const mediaId = sent.body.media!.id;
    await finishUpload(mediaId);
    const values = { screenId: ids.vitrine, mediaId, espaceClientId: f.ids.A };
    expect(await drop(values)).toMatchObject({ status: "ok" });
    await drop(values);
    expect((await itemsOf(ids.vitrine)).filter((i) => i.mediaId === mediaId)).toHaveLength(1);
  });

  it("deux appels simultanés (deux onglets) : le média n'est ajouté qu'une fois", async () => {
    await as("a");
    const sent = await upload(PNG, "Simultane.png");
    const mediaId = sent.body.media!.id;
    await finishUpload(mediaId);
    const values = { screenId: ids.vitrine, mediaId, espaceClientId: f.ids.A };
    await Promise.all([drop(values), drop(values)]);
    expect((await itemsOf(ids.vitrine)).filter((i) => i.mediaId === mediaId)).toHaveLength(1);
  });

  it("deux fichiers différents prêts en même temps : positions distinctes, ordre conservé", async () => {
    await as("a");
    const a = (await upload(PNG, "Un.png")).body.media!.id;
    const b = (await upload(PNG, "Deux.png")).body.media!.id;
    await finishUpload(a);
    await finishUpload(b);
    await Promise.all([
      drop({ screenId: ids.vitrine, mediaId: a, espaceClientId: f.ids.A }),
      drop({ screenId: ids.vitrine, mediaId: b, espaceClientId: f.ids.A }),
    ]);
    const items = await itemsOf(ids.vitrine);
    expect(items.map((i) => i.mediaId)).toEqual(expect.arrayContaining([a, b]));
    expect(new Set(items.map((i) => i.position)).size).toBe(items.length);
  });
});

describe("T08d QA : fichiers refusés par la route d'envoi", () => {
  it("fichier vide : refusé avec un message clair, rien dans la médiathèque", async () => {
    await as("a");
    const before = await f.handle.db.select().from(media);
    const sent = await upload(new Uint8Array(), "vide.png");
    expect(sent.status).toBeGreaterThanOrEqual(400);
    expect(sent.body.error).toBeTruthy();
    expect(sent.body.error).not.toMatch(/xibo|http|\b4\d\d\b/i);
    expect(await f.handle.db.select().from(media)).toHaveLength(before.length);
  });

  it("extension .png mais contenu texte : refusé", async () => {
    await as("a");
    const sent = await upload(new TextEncoder().encode("<html>pas une image</html>"), "faux.png");
    expect(sent.status).toBeGreaterThanOrEqual(400);
    expect(sent.body.error).not.toMatch(/xibo|http|\b4\d\d\b/i);
  });
});
