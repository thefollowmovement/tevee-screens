// T33 : bouton « Relancer l'arrêt » sur la fiche d'un client désactivé dont
// l'arrêt est incomplet, et son action serveur, de bout en bout : page /
// action → garde → session better-auth → base PGlite. Seuls `next/headers`,
// `next/navigation` et `next/cache` sont simulés. Aucun appel à Xibo ici :
// l'action ne fait que demander des tâches (le worker est testé à part,
// `src/worker/relancer-arret.t33.test.ts`).
import { and, eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { CLIENT_STATE_KEY, createDataAccess, type AccessContext } from "@/server/auth";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { auditLog, clients, jobs, screens, sessions, users } from "@/server/db/schema";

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
  usePathname: () => "/admin/clients",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

let f: AuthFixture;
beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
});
afterAll(async () => {
  await f.close();
});

/** Désactivation un peu avant l'heure réelle (l'action utilise l'heure réelle). */
const DEACTIVATED_AT = () => new Date(Date.now() - 60_000);
const adminCtx = (): AccessContext => ({ userId: f.ids.admin, role: "admin", clientId: null });
const db = () => f.handle.db;

beforeEach(async () => {
  state.headers = new Headers();
  await db().delete(sessions);
  await db().delete(auditLog);
  await db().delete(jobs);
  await db().delete(screens);
  await db().update(clients).set({ active: true });
  await db().update(users).set({ locale: "fr", limitedToRestaurants: false, active: true });
  await db().insert(screens).values([
    { clientId: f.ids.A, name: "Vitrine", xiboDisplayId: 1 },
    { clientId: f.ids.A, name: "Caisse", xiboDisplayId: 2 },
    { clientId: f.ids.B, name: "Four à pain", xiboDisplayId: 3 },
  ]);
});

// --- Outils -------------------------------------------------------------------

async function as(who: "anonyme" | "admin" | "a" | "b") {
  state.headers = who === "anonyme" ? new Headers() : await f.login(who);
}
async function asAdminIn(clientId: string) {
  await as("admin");
  const { getAuthService } = await import("@/server/auth/next");
  const session = (await getAuthService().getSession(state.headers))!;
  await getAuthService().openClientSpace(session, clientId);
}

async function attempt<T>(run: () => Promise<T> | T): Promise<T | string> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Redirected) return `→ ${error.url}`;
    if (error instanceof NotFound) return "404";
    throw error;
  }
}

const decode = (s: string) =>
  s.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

async function page(id: string, query: Record<string, string> = {}): Promise<string> {
  const Page = (await import("@/app/admin/clients/[id]/page")).default;
  const result = await attempt(() =>
    Page({ params: Promise.resolve({ id }), searchParams: Promise.resolve(query) } as never),
  );
  if (typeof result === "string") return result;
  return decode(renderToStaticMarkup(result as ReactElement));
}
const visible = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/[^\S\u00a0]+/g, " ");

async function relancer(clientId: string): Promise<string> {
  const { relancerArret } = await import("@/app/admin/gestion-actions");
  const fd = new FormData();
  fd.set("clientId", clientId);
  const result = await attempt(() => relancerArret(fd));
  return typeof result === "string" ? result : "aucune redirection";
}

/** Client désactivé ; ses tâches d'arrêt dans l'état voulu. */
async function deactivate(clientId: string, status: "failed" | "pending" | "succeeded") {
  const data = createDataAccess(db());
  await data.clients.setActive(adminCtx(), clientId, false, DEACTIVATED_AT());
  if (status !== "pending") {
    await db()
      .update(jobs)
      .set({ status, error: status === "failed" ? "Service indisponible." : null })
      .where(eq(jobs.clientId, clientId));
  }
}
const stopJobs = async (clientId: string) =>
  (await db().select().from(jobs).where(eq(jobs.clientId, clientId))).filter(
    (j) => j.payload[CLIENT_STATE_KEY] === "inactive",
  );
const allJobs = async () => db().select().from(jobs);

const BUTTON_FR = "Relancer l'arrêt";
const HELP_FR =
  "Recommence le retrait de la diffusion (liste habituelle, campagnes, diffusion express) sur les écrans du client, sans le réactiver.";

// --- Bouton ------------------------------------------------------------------------

describe("T33 — fiche d'un client : bouton « Relancer l'arrêt »", () => {
  it("client désactivé, arrêt en échec : vrai bouton dans un formulaire, avec son explication (français)", async () => {
    await deactivate(f.ids.A, "failed");
    await as("admin");
    const html = await page(f.ids.A);
    const section = html.split('data-testid="etat-ecrans-client"')[1]!;
    expect(visible(section)).toContain("Arrêt incomplet (en échec\u00a0: 2/2).");
    expect(visible(section)).toContain("pour réessayer, utilisez « Relancer l'arrêt ».");
    const form = html.split('data-testid="relancer-arret"')[1]!.split("</form>")[0]!;
    expect(form).toContain(`name="clientId" value="${f.ids.A}"`);
    expect(form).toMatch(/<button type="submit" class="[^"]*min-h-11[^"]*bg-rose[^"]*text-prune-noir[^"]*"/);
    expect(form).toContain('aria-describedby="relancer-arret-aide"');
    expect(visible(form)).toContain(BUTTON_FR);
    expect(form).toContain(`id="relancer-arret-aide"`);
    expect(visible(form)).toContain(HELP_FR);
    // Le client reste désactivé : le bouton de l'en-tête propose toujours de le réactiver.
    expect(visible(html)).toContain("Réactiver le client");
  });

  it("en anglais : « Retry the stop » et son explication, aucun mot français ni technique", async () => {
    await deactivate(f.ids.A, "failed");
    await db().update(users).set({ locale: "en" }).where(eq(users.id, f.ids.admin));
    await as("admin");
    const html = await page(f.ids.A);
    const form = visible(html.split('data-testid="relancer-arret"')[1]!.split("</form>")[0]!);
    expect(form).toContain("Retry the stop");
    expect(form).toContain(
      "Starts removing the broadcast again (usual list, campaigns, express broadcast) from the client's screens, without reactivating the client.",
    );
    expect(visible(html)).toContain(
      "Stop incomplete (failed: 2/2). An alert was opened; to try again, use “Retry the stop”.",
    );
    expect(visible(html)).not.toContain(BUTTON_FR);
    expect(form).not.toMatch(/xibo|http|\b[45]\d\d\b/i);
  });

  it("pas de bouton : client actif, arrêt en cours, arrêt complet", async () => {
    await as("admin");
    expect(await page(f.ids.A)).not.toContain('data-testid="relancer-arret"');

    await deactivate(f.ids.A, "pending");
    const running = await page(f.ids.A);
    expect(visible(running)).toContain("Arrêt en cours sur les écrans");
    expect(running).not.toContain('data-testid="relancer-arret"');
    expect(visible(running)).not.toContain(BUTTON_FR);

    await db().update(jobs).set({ status: "succeeded" }).where(eq(jobs.clientId, f.ids.A));
    const done = await page(f.ids.A);
    expect(visible(done)).toContain("Tout est arrêté sur les écrans du client");
    expect(done).not.toContain('data-testid="relancer-arret"');
  });
});

// --- Action ------------------------------------------------------------------------

describe("T33 — action « Relancer l'arrêt »", () => {
  it("admin : tâches de retrait redemandées pour ce client seulement, client toujours désactivé, message de confirmation", async () => {
    await deactivate(f.ids.A, "failed");
    const before = await stopJobs(f.ids.A);
    const bJobs = await stopJobs(f.ids.B);
    await as("admin");
    expect(await relancer(f.ids.A)).toBe(`→ /admin/clients/${f.ids.A}?client=arret-relance`);
    const after = await stopJobs(f.ids.A);
    expect(after.length).toBe(before.length + 2);
    expect(after.filter((j) => j.status === "pending").map((j) => j.type)).toEqual(["prepare_screen", "prepare_screen"]);
    expect(await stopJobs(f.ids.B)).toEqual(bJobs);
    expect((await db().select().from(clients).where(eq(clients.id, f.ids.A)))[0]!.active).toBe(false);
    const audit = await db()
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, "client.stop_retry"), eq(auditLog.clientId, f.ids.A)));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorUserId: f.ids.admin, actingAsClientId: null, targetId: f.ids.A });

    const html = visible(await page(f.ids.A, { client: "arret-relance" }));
    expect(html).toContain(
      "Arrêt relancé\u00a0: le retrait de la diffusion recommence sur les écrans du client, qui reste désactivé.",
    );
    expect(html).toContain("Arrêt en cours sur les écrans (avancement\u00a0: 0/2).");
    expect(html).not.toContain(BUTTON_FR);
  });

  it("double clic : le second clic ne demande rien et le dit", async () => {
    await deactivate(f.ids.A, "failed");
    await as("admin");
    expect(await relancer(f.ids.A)).toContain("?client=arret-relance");
    const count = (await allJobs()).length;
    expect(await relancer(f.ids.A)).toBe(`→ /admin/clients/${f.ids.A}?erreur=arret-en-cours`);
    expect((await allJobs()).length).toBe(count);
    expect(visible(await page(f.ids.A, { erreur: "arret-en-cours" }))).toContain(
      "L'arrêt est déjà en cours sur les écrans\u00a0: rien de plus n'a été demandé.",
    );
  });

  it("course : client réactivé dans un autre onglet avant le clic → refus, aucune tâche", async () => {
    await deactivate(f.ids.A, "failed");
    await createDataAccess(db()).clients.setActive(adminCtx(), f.ids.A, true, new Date());
    const count = (await allJobs()).length;
    await as("admin");
    expect(await relancer(f.ids.A)).toBe(`→ /admin/clients/${f.ids.A}?erreur=arret-client-actif`);
    expect((await allJobs()).length).toBe(count);
    expect(visible(await page(f.ids.A, { erreur: "arret-client-actif" }))).toContain(
      "Ce client a été réactivé entre-temps\u00a0: l'arrêt n'a pas été relancé.",
    );
    await db().update(users).set({ locale: "en" }).where(eq(users.id, f.ids.admin));
    expect(visible(await page(f.ids.A, { erreur: "arret-client-actif" }))).toContain(
      "This client was reactivated in the meantime: the stop was not restarted.",
    );
  });

  it("arrêt complet : refus clair, aucune tâche", async () => {
    await deactivate(f.ids.A, "succeeded");
    const count = (await allJobs()).length;
    await as("admin");
    expect(await relancer(f.ids.A)).toBe(`→ /admin/clients/${f.ids.A}?erreur=arret-inutile`);
    expect((await allJobs()).length).toBe(count);
    expect(visible(await page(f.ids.A, { erreur: "arret-inutile" }))).toContain(
      "L'arrêt n'est pas en échec\u00a0: rien n'a été relancé.",
    );
  });

  it("écrans libérés après l'arrêt raté : « Tout est arrêté », plus de bouton, refus « pas en échec »", async () => {
    await deactivate(f.ids.A, "failed");
    await db().update(screens).set({ clientId: null }).where(eq(screens.clientId, f.ids.A));
    await as("admin");
    const html = await page(f.ids.A);
    expect(visible(html)).toContain("Tout est arrêté sur les écrans du client");
    expect(html).not.toContain('data-testid="relancer-arret"');
    const count = (await allJobs()).length;
    expect(await relancer(f.ids.A)).toBe(`→ /admin/clients/${f.ids.A}?erreur=arret-inutile`);
    expect((await allJobs()).length).toBe(count);
  });

  it("plus rien à arrêter (tâche ratée d'une campagne disparue, plus d'écran) : refus clair, aucune tâche, aucun audit", async () => {
    await deactivate(f.ids.A, "failed");
    const [first] = await stopJobs(f.ids.A);
    await db().insert(jobs).values({
      clientId: f.ids.A,
      type: "sync_campaign",
      status: "failed",
      error: "Service indisponible.",
      payload: { ...first!.payload, campaignId: "00000000-0000-4000-8000-000000000001" },
    });
    await db().update(screens).set({ clientId: null }).where(eq(screens.clientId, f.ids.A));
    const count = (await allJobs()).length;
    await as("admin");
    expect(await relancer(f.ids.A)).toBe(`→ /admin/clients/${f.ids.A}?erreur=arret-rien-a-arreter`);
    expect((await allJobs()).length).toBe(count);
    expect(
      await db().select().from(auditLog).where(and(eq(auditLog.action, "client.stop_retry"), eq(auditLog.clientId, f.ids.A))),
    ).toEqual([]);
    expect(visible(await page(f.ids.A, { erreur: "arret-rien-a-arreter" }))).toContain(
      "Plus rien à arrêter\u00a0: ce client n'a plus d'écran, de campagne ni de diffusion express à couper. Rien n'a été relancé.",
    );
    await db().update(users).set({ locale: "en" }).where(eq(users.id, f.ids.admin));
    const en = visible(await page(f.ids.A, { erreur: "arret-rien-a-arreter" }));
    expect(en).toContain(
      "Nothing left to stop: this client no longer has any screen, campaign or express broadcast to cut. Nothing was restarted.",
    );
    expect(en).not.toMatch(/xibo|http|\b[45]\d\d\b/i);
  });

  it("client inconnu : retour à la liste des clients, aucune tâche", async () => {
    await as("admin");
    const count = (await allJobs()).length;
    expect(await relancer("00000000-0000-4000-8000-000000000000")).toBe("→ /admin/clients?erreur=client-introuvable");
    expect(await relancer("pas-un-identifiant")).toMatch(/^→ \/admin\/clients\?erreur=/);
    expect((await allJobs()).length).toBe(count);
  });

  it("refusé (404 ou connexion) : non connecté, utilisateur client, gérant limité, admin dans l'espace d'un client — aucune tâche", async () => {
    await deactivate(f.ids.A, "failed");
    const count = (await allJobs()).length;

    await as("anonyme");
    expect(await relancer(f.ids.A)).toBe("→ /connexion");

    await as("b");
    expect(await relancer(f.ids.A)).toBe("404");
    expect(await relancer(f.ids.B)).toBe("404");

    await db().update(users).set({ limitedToRestaurants: true }).where(eq(users.id, f.ids.userB));
    await as("b");
    expect(await relancer(f.ids.A)).toBe("404");

    await db().update(users).set({ limitedToRestaurants: false }).where(eq(users.id, f.ids.userB));
    await asAdminIn(f.ids.B);
    expect(await relancer(f.ids.A)).toBe("404");
    expect(await relancer(f.ids.B)).toBe("404");

    expect((await allJobs()).length).toBe(count);
    expect((await db().select().from(auditLog)).filter((l) => l.action === "client.stop_retry")).toEqual([]);
  });
});

describe("T33 (tour 3) — écran libéré dont le nettoyage dans Xibo a échoué", () => {
  it("fiche « Arrêt incomplet » qui renvoie vers la page de l'écran, sans bouton ; la relance refuse (« écran ailleurs »), rien écrit", async () => {
    await deactivate(f.ids.A, "failed");
    const [caisse] = await db().select().from(screens).where(eq(screens.name, "Caisse"));
    // Libération de l'écran « Caisse » (tâche sans client), en échec : rien n'a été nettoyé dans Xibo.
    await db().update(screens).set({ clientId: null }).where(eq(screens.id, caisse!.id));
    await db().insert(jobs).values({
      clientId: null,
      type: "prepare_screen",
      status: "failed",
      error: "Service indisponible.",
      payload: { screenId: caisse!.id },
    });
    await as("admin");
    const html = await page(f.ids.A);
    expect(visible(html)).toContain(
      "1 écran qui n'est plus à ce client n'a pas été nettoyé dans Xibo\u00a0: ouvrez sa page (lien ci-dessous) et utilisez « Réessayer ».",
    );
    expect(visible(html)).not.toContain("Tout est arrêté");
    expect(html).not.toContain('data-testid="relancer-arret"');

    const count = (await allJobs()).length;
    expect(await relancer(f.ids.A)).toBe(`→ /admin/clients/${f.ids.A}?erreur=arret-ecran-ailleurs`);
    expect((await allJobs()).length).toBe(count);
    expect(
      await db().select().from(auditLog).where(and(eq(auditLog.action, "client.stop_retry"), eq(auditLog.clientId, f.ids.A))),
    ).toEqual([]);
    expect(visible(await page(f.ids.A, { erreur: "arret-ecran-ailleurs" }))).toContain(
      "Un écran qui n'est plus à ce client n'a pas été nettoyé dans Xibo\u00a0: utilisez d'abord « Réessayer » sur sa page (lien ci-dessous, dans « Sur les écrans du client »). Rien n'a été relancé.",
    );
    await db().update(users).set({ locale: "en" }).where(eq(users.id, f.ids.admin));
    const en = visible(await page(f.ids.A, { erreur: "arret-ecran-ailleurs" }));
    expect(en).toContain("A screen that no longer belongs to this client wasn't cleaned up in Xibo");
    expect(en).toContain("1 screen that no longer belongs to this client wasn't cleaned up in Xibo");
  });
});
