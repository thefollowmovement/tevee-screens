// T14i — tests QA : « Débloquer » par la vraie action serveur, avec une vraie
// session (admin global, admin dans l'espace d'un client, commerçants).
// - admin global : l'alerte « tâche en échec » de la suppression disparaît de
//   la page /admin (section Alertes), est fermée à son nom ; l'alerte d'envoi
//   du même média et l'alerte du média de B restent affichées ;
// - admin dans l'espace de A : renvoyé vers /ecrans, alerte toujours ouverte,
//   média toujours bloqué ;
// - commerçants A et B : 404, rien fermé ;
// - la médiathèque du commerçant ne montre jamais de jargon technique.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { alerts, auditLog, jobs, media, sessions, users } from "@/server/db/schema";

const state = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown }));

class Redirected extends Error {
  constructor(readonly url: string) {
    super(`redirect ${url}`);
  }
}
class NotFound extends Error {}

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
let storageDir: string;
let ip = 0;
const ids = { blockedA: "", blockedB: "", alertDelA: "", alertUploadA: "", alertDelB: "" };

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t14i-qa-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
  f = await createAuthFixture();
  state.handle = f.handle;
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await f.close();
  await rm(storageDir, { recursive: true, force: true });
});

/** 25 octobre 2026, 02:30 heure d'été (avant le retour à l'heure d'hiver) à Paris. */
const T0 = new Date("2026-10-25T00:30:00Z").getTime();

async function failedJobWithAlert(clientId: string, type: "delete_media" | "upload_media", mediaId: string, error: string) {
  const { db } = f.handle;
  const [job] = await db
    .insert(jobs)
    .values({ clientId, type, status: "failed", payload: { mediaId }, error, createdAt: new Date(T0), createdByRole: "client" })
    .returning();
  // Même forme que l'alerte ouverte par le worker (`openJobFailedAlert`).
  const [alert] = await db
    .insert(alerts)
    .values({
      clientId,
      type: "job_failed",
      level: "warning",
      adminOnly: false,
      targetType: "job",
      targetId: job!.id,
      details: { jobId: job!.id, jobType: type, mediaId },
      message: `[tâche ${job!.id}] Tâche « ${type} » en échec : ${error}`,
    })
    .returning();
  return alert!.id;
}

beforeEach(async () => {
  state.headers = new Headers();
  const { db } = f.handle;
  await db.delete(sessions);
  await db.delete(auditLog);
  await db.delete(alerts);
  await db.delete(jobs);
  await db.delete(media);
  await db.update(users).set({ locale: "fr" });
  const add = async (clientId: string, name: string, xiboMediaId: number) =>
    (
      await db
        .insert(media)
        .values({ clientId, name, type: "image", sizeBytes: 1000, mimeType: "image/png", xiboMediaId, deletingAt: new Date(T0), createdAt: new Date(T0 - 60_000) })
        .returning()
    )[0]!.id;
  ids.blockedA = await add(f.ids.A, "Carte bloquée A", 91);
  ids.blockedB = await add(f.ids.B, "Pain bloqué B", 92);
  ids.alertUploadA = await failedJobWithAlert(f.ids.A, "upload_media", ids.blockedA, "Erreur envoi A");
  ids.alertDelA = await failedJobWithAlert(f.ids.A, "delete_media", ids.blockedA, "Erreur suppression A");
  ids.alertDelB = await failedJobWithAlert(f.ids.B, "delete_media", ids.blockedB, "Erreur suppression B");
});

async function as(who: "admin" | "a" | "b") {
  ip += 1;
  state.headers = await f.login(who, `203.0.113.${(ip % 250) + 1}`);
}
const decode = (s: string) =>
  s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
async function call(action: () => Promise<unknown>): Promise<string> {
  try {
    const out = await action();
    return typeof out === "string" ? out : decode(renderToStaticMarkup(out as ReactElement));
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    if (error instanceof NotFound) return "404";
    throw error;
  }
}
const form = (values: Record<string, string>) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(values)) fd.set(k, v);
  return fd;
};
const props = (searchParams: Record<string, string> = {}) =>
  ({ params: Promise.resolve({}), searchParams: Promise.resolve(searchParams) }) as never;
const adminPage = (sp: Record<string, string> = {}) => call(async () => (await import("@/app/admin/page")).default(props(sp)));
const mediatheque = () => call(async () => (await import("@/app/(client)/mediatheque/page")).default(props()));
const alertRow = async (id: string) => (await f.handle.db.select().from(alerts).where(eq(alerts.id, id)))[0]!;
const debloquer = async (mediaId: string) => {
  const actions = await import("./actions");
  return call(() => actions.debloquerMedia(form({ mediaId })));
};

describe("T14i QA — « Débloquer » par l'action serveur ferme l'alerte", () => {
  it("admin global : l'alerte de suppression de A disparaît de /admin ; celles d'envoi de A et de B restent", async () => {
    await as("admin");
    const before = await adminPage();
    for (const id of [ids.alertDelA, ids.alertUploadA, ids.alertDelB]) expect(before).toContain(`value="${id}"`);

    expect(await debloquer(ids.blockedA)).toBe("→ /admin?media=debloque");

    const after = await adminPage({ media: "debloque" });
    expect(after).not.toContain(`value="${ids.alertDelA}"`);
    expect(after).toContain(`value="${ids.alertUploadA}"`);
    expect(after).toContain(`value="${ids.alertDelB}"`);
    expect(after).not.toContain(`value="${ids.blockedA}"`);
    expect(after).toContain(`value="${ids.blockedB}"`);
    expect(await alertRow(ids.alertDelA)).toMatchObject({ resolved: true, handledByUserId: f.ids.admin });
    expect((await alertRow(ids.alertDelA)).resolvedAt).not.toBeNull();
  });

  it("admin dans l'espace de A : renvoyé vers /ecrans, alerte ouverte, média toujours bloqué", async () => {
    await as("admin");
    const { getAuthService, getCurrentSession } = await import("@/server/auth/next");
    await getAuthService().openClientSpace((await getCurrentSession())!, f.ids.A);
    expect(await debloquer(ids.blockedA)).toBe("→ /ecrans");
    expect(await alertRow(ids.alertDelA)).toMatchObject({ resolved: false, resolvedAt: null, handledByUserId: null });
    const [row] = await f.handle.db.select().from(media).where(eq(media.id, ids.blockedA));
    expect(row!.deletingAt).not.toBeNull();
  });

  it("commerçants A et B : 404, aucune alerte fermée ; la médiathèque de A sans jargon technique", async () => {
    for (const who of ["a", "b"] as const) {
      await as(who);
      expect(await debloquer(ids.blockedA)).toBe("404");
      expect(await debloquer(ids.blockedB)).toBe("404");
    }
    for (const id of [ids.alertDelA, ids.alertUploadA, ids.alertDelB]) expect((await alertRow(id)).resolved).toBe(false);
    await as("a");
    const lib = await mediatheque();
    expect(lib).toContain("Carte bloquée A");
    for (const word of ["Xibo", "Erreur suppression A", "Erreur envoi A", "Débloquer", "delete_media", "job"]) {
      expect(lib).not.toContain(word);
    }
  });

  it("après déblocage par l'admin : la carte de A est « Prêt » pour le commerçant, sans alerte de suppression", async () => {
    await as("admin");
    expect(await debloquer(ids.blockedA)).toBe("→ /admin?media=debloque");
    await as("a");
    const lib = await mediatheque();
    const start = lib.indexOf("Carte bloquée A");
    const card = lib.slice(start, lib.indexOf("</li>", start));
    expect(card).toContain("Prêt");
    expect(card).not.toContain("Échec de la suppression");
  });
});
