// T108b (QA) : cas limites de « Supprimer l'écran », contre le Xibo simulé et
// avec le vrai worker (`runNextJob` + `JOB_HANDLERS`).
// - objets Xibo qui ne sont PAS propres à l'écran (groupe partagé, groupe
//   propre à l'appareil, noms voisins, mise en page faite à la main) : jamais
//   supprimés ;
// - pannes : réponse perdue après la suppression, délai dépassé, jeton expiré,
//   échec après une suppression partielle puis relance, alerte fermée ensuite ;
// - concurrence : double demande simultanée, synchro pendant la tâche,
//   attribution pendant que la tâche tourne, écran recréé par la synchro puis
//   réattribué, ancienne tâche rejouée ;
// - tâches forgées (client, écran attribué, écran non marqué) : refusées ;
// - capture sur disque, chemin hors du dossier de stockage ;
// - entrées invalides, textes FR + EN sans jargon.
// Aucune date fixe : rien ici ne dépend du jour (règle T38).
import { rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { translateAdmin, type AdminParamsArg } from "@/i18n/admin";
import type { Locale } from "@/i18n/locales";
import { AccessDeniedError, createDataAccess, NotFoundError, ValidationError, type DataAccess } from "@/server/auth";
import { localizedErrorMessage } from "@/server/auth/errors";
import { alerts, auditLog, jobs, media, screenItems, screens, users } from "@/server/db/schema";
import { assignScreen, unassignScreen } from "@/server/screens/assignment";
import { JOB_HANDLERS } from "./jobs/handlers";
import { foreignLayoutMessage } from "./jobs/delete-screen";
import { runNextJob } from "./jobs/runner";
import { syncScreens } from "./sync";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;

beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0 });
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const storage = () => ({ data, storageDir: b.deps.config.storageDir });
const row = async (id: string) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0];

async function runAll(maxRuns = 100) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
  throw new Error("trop de tâches : boucle ?");
}

async function fault(body: Record<string, unknown>) {
  const r = await fetch(`${b.mock.url}/__control/fault`, { method: "POST", body: JSON.stringify(body) });
  expect(r.status).toBeLessThan(300);
}
async function clearFaults() {
  await fetch(`${b.mock.url}/__control/fault`, { method: "DELETE" });
}

/** Écran 1 préparé chez A dans le Xibo simulé, puis retiré de A : prêt à supprimer. */
async function releasedScreen() {
  await b.handle.db.update(screens).set({ clientId: null, restaurantId: null }).where(eq(screens.id, b.ids.screen1));
  await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", storage());
  await runAll();
  await unassignScreen(b.ctx.admin, b.ids.screen1, storage());
  await runAll();
  const r = (await row(b.ids.screen1))!;
  expect(r.clientId).toBeNull();
  expect(r.xiboDisplayGroupId).not.toBeNull();
  expect(r.xiboPlaylistId).not.toBeNull();
  expect(r.xiboLayoutId).not.toBeNull();
  return r;
}

const deletionJobs = async () =>
  (await b.handle.db.select().from(jobs).where(eq(jobs.type, "delete_screen"))).sort(
    (x, y) => x.createdAt.getTime() - y.createdAt.getTime() || x.id.localeCompare(y.id),
  );

async function refusal(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => null,
    (e: unknown) => e,
  );
}

/** Groupe propre à l'appareil `displayId` dans le Xibo simulé. */
function displaySpecificGroupId(displayId: number): number {
  const s = b.mock.state;
  const display = s.displays.get(displayId) as unknown as { displayGroupId?: number } | undefined;
  if (display?.displayGroupId !== undefined) return display.displayGroupId;
  const g = [...s.displayGroups.values()].find((x) => Number(x.isDisplaySpecific) === 1 && x.displayGroup === s.displays.get(displayId)?.display);
  if (!g) throw new Error(`groupe propre à l'appareil ${displayId} introuvable dans le mock`);
  return g.displayGroupId;
}

/** Ajoute dans le Xibo simulé un groupe ordinaire (fait à la main dans Xibo). */
function addStaticGroup(name: string): number {
  const s = b.mock.state;
  const template = [...s.displayGroups.values()].find((g) => Number(g.isDisplaySpecific) !== 1) ?? [...s.displayGroups.values()][0]!;
  const id = s.nextId.displayGroup++;
  s.displayGroups.set(id, { ...structuredClone(template), displayGroupId: id, displayGroup: name, isDisplaySpecific: 0 } as typeof template);
  return id;
}

/** Ajoute une playlist (copie d'une playlist existante, sans widget) sous un autre nom. */
function addPlaylist(from: number, name: string): number {
  const s = b.mock.state;
  const template = s.playlists.get(from)!;
  const id = s.nextId.playlist++;
  s.playlists.set(id, { ...structuredClone(template), playlistId: id, name } as typeof template);
  return id;
}

/** Mise en page faite à la main dans Xibo qui diffuse la playlist `playlistId`. */
function addForeignLayout(playlistId: number, name: string, copyOf: number): number {
  const s = b.mock.state;
  const template = s.layouts.get(copyOf)!;
  const id = s.nextId.layout++;
  const campaignId = s.nextId.campaign++;
  s.campaigns.set(campaignId, { campaignId, isLayoutSpecific: 1, layoutIds: [id] });
  s.layouts.set(id, { ...structuredClone(template), layoutId: id, campaignId, layout: name, sourceType: "playlist", sourceId: playlistId });
  return id;
}

describe("T108b QA : jamais un objet Xibo qui n'est pas propre à l'écran", () => {
  it("groupe partagé, groupe propre à l'appareil, groupe et playlist aux noms voisins : intacts ; seuls les objets dédiés partent", async () => {
    const r = await releasedScreen();
    const s = b.mock.state;
    const name = `tevee-ecran-${r.id}`;
    const shared = addStaticGroup("Tous les écrans du Comptoir");
    // Filtre de nom partiel (LIKE) dans Xibo : un nom qui contient le nom stable ne doit pas être pris.
    const lookalikeGroup = addStaticGroup(`${name}-copie`);
    const lookalikePlaylist = addPlaylist(r.xiboPlaylistId!, `${name} (copie)`);
    const own = displaySpecificGroupId(r.xiboDisplayId);
    const layoutsBefore = new Set(s.layouts.keys());

    await data.screens.requestDeletion(b.ctx.admin, r.id);
    await runAll();

    expect(await row(r.id)).toBeUndefined();
    expect(s.displays.has(r.xiboDisplayId)).toBe(true);
    expect(s.displayGroups.has(own)).toBe(true);
    expect(s.displayGroups.has(shared)).toBe(true);
    expect(s.displayGroups.has(lookalikeGroup)).toBe(true);
    expect(s.playlists.has(lookalikePlaylist)).toBe(true);
    expect(s.displayGroups.has(r.xiboDisplayGroupId!)).toBe(false);
    expect(s.playlists.has(r.xiboPlaylistId!)).toBe(false);
    // Seule la mise en page de l'écran a disparu.
    const gone = [...layoutsBefore].filter((id) => !s.layouts.has(id));
    expect(gone).toEqual([r.xiboLayoutId]);
    // Plus aucun événement ne vise le groupe dédié supprimé.
    expect([...s.events.values()].filter((e) => e.displayGroupIds.includes(r.xiboDisplayGroupId!))).toEqual([]);
  });

  it("identifiant de groupe enregistré qui désigne le groupe propre à l'appareil (base abîmée) : jamais supprimé, le groupe dédié est retrouvé par son nom", async () => {
    const r = await releasedScreen();
    const s = b.mock.state;
    const own = displaySpecificGroupId(r.xiboDisplayId);
    await b.handle.db.update(screens).set({ xiboDisplayGroupId: own }).where(eq(screens.id, r.id));

    await data.screens.requestDeletion(b.ctx.admin, r.id);
    await runAll();

    const [job] = await deletionJobs();
    expect(job!.status).toBe("succeeded");
    expect(s.displayGroups.has(own)).toBe(true);
    expect(s.displays.has(r.xiboDisplayId)).toBe(true);
    // Le groupe dédié (retrouvé par le nom stable) est bien parti.
    expect(s.displayGroups.has(r.xiboDisplayGroupId!)).toBe(false);
    const requests = (await (await fetch(`${b.mock.url}/__control/requests`)).json()) as { method: string; path: string }[];
    expect(requests.some((q) => q.method === "DELETE" && q.path === `/api/displaygroup/${own}`)).toBe(false);
    expect(requests.some((q) => q.method === "DELETE" && q.path.startsWith("/api/display/"))).toBe(false);
  });

  it("mise en page faite à la main qui diffuse la playlist de l'écran : rien n'est supprimé, message clair ; supprimée dans Xibo puis « Relancer » : l'écran part", async () => {
    const r = await releasedScreen();
    const s = b.mock.state;
    const foreign = addForeignLayout(r.xiboPlaylistId!, "Menu du midi", r.xiboLayoutId!);

    await data.screens.requestDeletion(b.ctx.admin, r.id);
    await runAll();

    const [first] = await deletionJobs();
    expect(first!.status).toBe("failed");
    expect(first!.error).toBe(foreignLayoutMessage([foreign]));
    expect(first!.error).not.toMatch(/\b(40\d|50\d)\b|\/api\//);
    // Rien n'a bougé : ni dans Xibo, ni en base.
    expect(s.layouts.has(foreign)).toBe(true);
    expect(s.layouts.has(r.xiboLayoutId!)).toBe(true);
    expect(s.playlists.has(r.xiboPlaylistId!)).toBe(true);
    expect(s.displayGroups.has(r.xiboDisplayGroupId!)).toBe(true);
    const during = (await row(r.id))!;
    expect(during.deletingAt).not.toBeNull();
    expect(during.xiboLayoutId).toBe(r.xiboLayoutId);
    // Toujours pas attribuable.
    expect(await refusal(assignScreen(b.ctx.admin, r.id, b.ids.A, "Vitrine", storage()))).toBeInstanceOf(ValidationError);

    s.layouts.delete(foreign);
    const retry = await data.screens.requestDeletion(b.ctx.admin, r.id);
    expect(retry.alreadyRequested).toBe(false);
    await runAll();
    expect(await row(r.id)).toBeUndefined();
    expect(s.playlists.has(r.xiboPlaylistId!)).toBe(false);
  });
});

describe("T108b QA : Xibo en panne, réponses perdues", () => {
  it("échec après la mise en page (playlist refusée jusqu'au bout) : alerte réservée à l'équipe ; relance : étapes restantes faites, alerte fermée", async () => {
    const r = await releasedScreen();
    const s = b.mock.state;
    await fault({ type: "http", path: "/api/playlist/*", method: "DELETE", status: 500, times: 1000 });
    await data.screens.requestDeletion(b.ctx.admin, r.id);
    await runAll();

    const [first] = await deletionJobs();
    expect(first!.status).toBe("failed");
    expect(s.layouts.has(r.xiboLayoutId!)).toBe(false);
    expect(s.playlists.has(r.xiboPlaylistId!)).toBe(true);
    const partial = (await row(r.id))!;
    expect(partial.deletingAt).not.toBeNull();
    expect(partial.xiboLayoutId).toBeNull();
    expect(partial.xiboPlaylistId).toBe(r.xiboPlaylistId);
    expect(partial.xiboDisplayGroupId).toBe(r.xiboDisplayGroupId);
    const open = await b.handle.db
      .select()
      .from(alerts)
      .where(and(eq(alerts.type, "job_failed"), eq(alerts.resolved, false)));
    const mine = open.filter((a) => a.details.jobType === "delete_screen");
    expect(mine).toHaveLength(1);
    expect(mine[0]!.adminOnly).toBe(true);
    expect(mine[0]!.clientId).toBeNull();

    await clearFaults();
    await data.screens.requestDeletion(b.ctx.admin, r.id);
    await runAll();
    const [, second] = await deletionJobs();
    expect(second!.status).toBe("succeeded");
    expect(second!.steps.map((x) => [x.key, x.status])).toEqual([
      ["layout", "skipped"],
      ["playlist", "succeeded"],
      ["displayGroup", "succeeded"],
      ["row", "succeeded"],
    ]);
    expect(await row(r.id)).toBeUndefined();
    expect(s.playlists.has(r.xiboPlaylistId!)).toBe(false);
    expect(s.displayGroups.has(r.xiboDisplayGroupId!)).toBe(false);
    const [alert] = await b.handle.db.select().from(alerts).where(eq(alerts.id, mine[0]!.id));
    expect(alert!.resolved).toBe(true);
  });

  it("Xibo supprime le groupe mais la réponse se perd (500 après coup) : nouvel essai, groupe compté comme supprimé, écran supprimé", async () => {
    const r = await releasedScreen();
    await fault({ type: "http", path: "/api/displaygroup/*", method: "DELETE", status: 500, times: 1, afterHandler: true });
    await data.screens.requestDeletion(b.ctx.admin, r.id);
    await runAll();
    const [job] = await deletionJobs();
    expect(job!.status).toBe("succeeded");
    // Un essai raté (réponse perdue), puis la réussite.
    expect(job!.attempts).toBe(1);
    expect(await row(r.id)).toBeUndefined();
    expect(b.mock.state.displayGroups.has(r.xiboDisplayGroupId!)).toBe(false);
    expect(b.mock.state.displays.has(r.xiboDisplayId)).toBe(true);
  });

  it("délai dépassé sur la suppression de la mise en page (résultat incertain) : refait sans risque, écran supprimé", async () => {
    const r = await releasedScreen();
    await fault({ type: "http", path: "/api/layout/*", method: "DELETE", delayMs: 1500, times: 1 });
    await data.screens.requestDeletion(b.ctx.admin, r.id);
    await runNextJob(b.deps, JOB_HANDLERS);
    // Pendant ce temps : pas « supprimé ».
    const [during] = await deletionJobs();
    expect(during!.status).not.toBe("succeeded");
    expect((await row(r.id))?.deletingAt).not.toBeNull();
    // Le mock a peut-être fini la suppression en retard : on attend la fin du délai.
    await new Promise((resolve) => setTimeout(resolve, 700));
    await runAll();
    const [job] = await deletionJobs();
    expect(job!.status).toBe("succeeded");
    expect(await row(r.id)).toBeUndefined();
    expect(b.mock.state.layouts.has(r.xiboLayoutId!)).toBe(false);
    expect(b.mock.state.playlists.has(r.xiboPlaylistId!)).toBe(false);
  });

  it("jeton OAuth expiré pendant la tâche : nouveau jeton, suppression menée à bout", async () => {
    const r = await releasedScreen();
    await fault({ type: "expireTokens" });
    await data.screens.requestDeletion(b.ctx.admin, r.id);
    await runAll();
    const [job] = await deletionJobs();
    expect(job!.status).toBe("succeeded");
    expect(await row(r.id)).toBeUndefined();
  });
});

describe("T108b QA : concurrence", () => {
  it("double demande simultanée : une seule tâche, une seule ligne d'audit de demande", async () => {
    await b.handle.db.update(screens).set({ clientId: null, restaurantId: null }).where(eq(screens.id, b.ids.screen1));
    const [x, y] = await Promise.all([
      data.screens.requestDeletion(b.ctx.admin, b.ids.screen1),
      data.screens.requestDeletion(b.ctx.admin, b.ids.screen1),
    ]);
    expect(x.job.id).toBe(y.job.id);
    expect([x.alreadyRequested, y.alreadyRequested].sort()).toEqual([false, true]);
    expect(await deletionJobs()).toHaveLength(1);
    const audit = await b.handle.db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.targetId, b.ids.screen1), eq(auditLog.action, "screen.delete_requested")));
    expect(audit).toHaveLength(1);
  });

  it("synchro pendant la tâche (Xibo lent) : la ligne part quand même, l'appareil revient une seule fois à la synchro suivante", async () => {
    const r = await releasedScreen();
    await fault({ type: "http", path: "/api/playlist/*", method: "DELETE", delayMs: 300, times: 1 });
    await data.screens.requestDeletion(b.ctx.admin, r.id);
    const [ran] = await Promise.all([runNextJob(b.deps, JOB_HANDLERS), syncScreens(b.deps)]);
    expect(ran).toBe(true);
    await runAll();
    const [job] = await deletionJobs();
    expect(job!.status).toBe("succeeded");
    expect(await row(r.id)).toBeUndefined();

    await syncScreens(b.deps);
    await syncScreens(b.deps);
    const back = await b.handle.db.select().from(screens).where(eq(screens.xiboDisplayId, r.xiboDisplayId));
    expect(back).toHaveLength(1);
    expect(back[0]!.id).not.toBe(r.id);
    expect(back[0]!.deletingAt).toBeNull();
  });

  it("attribution pendant que la tâche tourne (Xibo lent) : refusée, la tâche n'est pas annulée et finit", async () => {
    const r = await releasedScreen();
    await fault({ type: "http", path: "/api/playlist/*", method: "DELETE", delayMs: 300, times: 1 });
    const { job } = await data.screens.requestDeletion(b.ctx.admin, r.id);
    const running = runNextJob(b.deps, JOB_HANDLERS);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const e = await refusal(assignScreen(b.ctx.admin, r.id, b.ids.B, "Comptoir 2", storage()));
    expect(e).toBeInstanceOf(ValidationError);
    await running;
    await runAll();
    const [done] = await b.handle.db.select().from(jobs).where(eq(jobs.id, job.id));
    expect(done!.status).toBe("succeeded");
    expect(await row(r.id)).toBeUndefined();
    // Aucune préparation pour B n'a été créée.
    const prepares = await b.handle.db.select().from(jobs).where(and(eq(jobs.type, "prepare_screen"), eq(jobs.clientId, b.ids.B)));
    expect(prepares).toEqual([]);
  });

  it("écran recréé par la synchro puis attribué à B : préparé avec de nouveaux objets ; l'ancienne tâche rejouée ne touche pas au nouvel écran", async () => {
    const r = await releasedScreen();
    const s = b.mock.state;
    const own = displaySpecificGroupId(r.xiboDisplayId);
    const { job } = await data.screens.requestDeletion(b.ctx.admin, r.id);
    await runAll();
    await syncScreens(b.deps);
    const [fresh] = await b.handle.db.select().from(screens).where(eq(screens.xiboDisplayId, r.xiboDisplayId));
    expect(fresh).toBeDefined();

    await assignScreen(b.ctx.admin, fresh!.id, b.ids.B, "Comptoir 2", storage());
    await runAll();
    const ready = (await row(fresh!.id))!;
    expect(ready.clientId).toBe(b.ids.B);
    expect(ready.xiboDisplayGroupId).not.toBeNull();
    expect(ready.xiboDisplayGroupId).not.toBe(r.xiboDisplayGroupId);
    expect(ready.xiboPlaylistId).not.toBe(r.xiboPlaylistId);
    expect(s.displayGroups.has(ready.xiboDisplayGroupId!)).toBe(true);
    expect(s.displayGroups.has(own)).toBe(true);
    const lastPrepare = (
      await b.handle.db.select().from(jobs).where(and(eq(jobs.type, "prepare_screen"), eq(jobs.clientId, b.ids.B)))
    )[0]!;
    expect(lastPrepare.status).toBe("succeeded");

    // L'ancienne tâche de suppression rejouée (reprise tardive) : rien à faire, le nouvel écran reste intact.
    await b.handle.db.update(jobs).set({ status: "pending", runAfter: null, finishedAt: null, attempts: 0 }).where(eq(jobs.id, job.id));
    await runAll();
    const after = (await row(fresh!.id))!;
    expect(after.clientId).toBe(b.ids.B);
    expect(after.xiboDisplayGroupId).toBe(ready.xiboDisplayGroupId);
    expect(s.displayGroups.has(ready.xiboDisplayGroupId!)).toBe(true);
    expect(s.playlists.has(ready.xiboPlaylistId!)).toBe(true);
    expect(s.layouts.has(ready.xiboLayoutId!)).toBe(true);
    // Et le nouvel écran, attribué, ne peut pas être supprimé.
    expect(await refusal(data.screens.requestDeletion(b.ctx.admin, fresh!.id))).toBeInstanceOf(ValidationError);
  });

  it("préparation (nettoyage) encore en cours ou à faire sur l'écran : demande refusée, rien n'est marqué", async () => {
    await b.handle.db.update(screens).set({ clientId: null, restaurantId: null }).where(eq(screens.id, b.ids.screen1));
    for (const status of ["running", "pending"] as const) {
      const [j] = await b.handle.db
        .insert(jobs)
        .values({ clientId: null, type: "prepare_screen", status, createdByRole: "admin", payload: { screenId: b.ids.screen1 } })
        .returning();
      const e = await refusal(data.screens.requestDeletion(b.ctx.admin, b.ids.screen1));
      expect(e).toBeInstanceOf(ValidationError);
      expect((e as Error).message).toBe(translateAdmin("fr", "admin.error.screenDeleteJob"));
      await b.handle.db.update(jobs).set({ status: "succeeded" }).where(eq(jobs.id, j!.id));
    }
    // Une synchro d'express qui liste l'écran parmi d'autres compte aussi.
    const [x] = await b.handle.db
      .insert(jobs)
      .values({ clientId: b.ids.A, type: "sync_express", status: "waiting", createdByRole: "client", payload: { screenIds: [b.ids.screen3, b.ids.screen1] } })
      .returning();
    expect(await refusal(data.screens.requestDeletion(b.ctx.admin, b.ids.screen1))).toBeInstanceOf(ValidationError);
    await b.handle.db.update(jobs).set({ status: "succeeded" }).where(eq(jobs.id, x!.id));
    expect((await row(b.ids.screen1))!.deletingAt).toBeNull();
    expect(await deletionJobs()).toEqual([]);
  });
});

describe("T108b QA : tâches forgées et accès", () => {
  it("tâche de suppression créée par un client, ou visant un écran attribué ou non marqué : refusée par le worker, rien n'est supprimé", async () => {
    const r = await releasedScreen();
    const s = b.mock.state;
    const forged = [
      // Créée « par un client » pour son propre client.
      { clientId: b.ids.A, createdByRole: "client" as const, payload: { screenId: r.id } },
      // Écran libre mais suppression jamais demandée (pas de marque).
      { clientId: null, createdByRole: "admin" as const, payload: { screenId: r.id } },
      // Écran attribué à A.
      { clientId: null, createdByRole: "admin" as const, payload: { screenId: b.ids.screen3 } },
      // Payload illisible.
      { clientId: null, createdByRole: "admin" as const, payload: { screenId: 42 } },
    ];
    for (const f of forged) {
      await b.handle.db.insert(jobs).values({ type: "delete_screen", status: "pending", ...f });
    }
    await runAll();
    const all = await deletionJobs();
    expect(all).toHaveLength(forged.length);
    for (const j of all) expect(j.status).toBe("failed");
    expect(await row(r.id)).toBeDefined();
    expect(await row(b.ids.screen3)).toBeDefined();
    expect(s.displayGroups.has(r.xiboDisplayGroupId!)).toBe(true);
    expect(s.playlists.has(r.xiboPlaylistId!)).toBe(true);
    expect(s.layouts.has(r.xiboLayoutId!)).toBe(true);
  });

  it("un client ne peut pas créer une tâche de suppression par la garde", async () => {
    await b.handle.db.update(screens).set({ clientId: null, restaurantId: null }).where(eq(screens.id, b.ids.screen1));
    for (const ctx of [b.ctx.a, b.ctx.b]) {
      const e = await refusal(data.jobs.create(ctx, { type: "delete_screen", clientId: ctx.clientId, payload: { screenId: b.ids.screen3 } }));
      expect(e).toBeInstanceOf(Error);
    }
    expect(await deletionJobs()).toEqual([]);
  });

  it("admin dans l'espace du client propriétaire, client propriétaire, autre client : refusés aussi sur un écran déjà marqué ; la demande n'est pas renvoyée", async () => {
    await b.handle.db.update(screens).set({ clientId: null, restaurantId: null }).where(eq(screens.id, b.ids.screen1));
    await data.screens.requestDeletion(b.ctx.admin, b.ids.screen1);
    const adminInSpace = { ...b.ctx.admin, actingAsClientId: b.ids.A };
    const restricted = { ...b.ctx.a, restaurantIds: [b.ids.restaurantA] };
    for (const ctx of [b.ctx.a, b.ctx.b, restricted, adminInSpace]) {
      const e = await refusal(data.screens.requestDeletion(ctx, b.ids.screen1));
      expect(e instanceof AccessDeniedError || e instanceof NotFoundError).toBe(true);
    }
  });

  it("identifiants invalides et écran déjà supprimé : refus net, jamais d'erreur interne", async () => {
    for (const id of ["", " ", "../screens", "x".repeat(500), "00000000-0000-0000-0000-000000000000"]) {
      const e = await refusal(data.screens.requestDeletion(b.ctx.admin, id));
      expect(e instanceof ValidationError || e instanceof NotFoundError || e instanceof AccessDeniedError).toBe(true);
    }
    await b.handle.db.update(screens).set({ clientId: null, restaurantId: null }).where(eq(screens.id, b.ids.screen3));
    await data.screens.requestDeletion(b.ctx.admin, b.ids.screen3);
    await runAll();
    expect(await refusal(data.screens.requestDeletion(b.ctx.admin, b.ids.screen3))).toBeInstanceOf(NotFoundError);
  });
});

describe("T108b QA : dépendances et audit", () => {
  it("capture sur disque retirée ; un chemin hors du dossier de stockage n'est jamais effacé", async () => {
    const dir = b.deps.config.storageDir;
    await b.handle.db.update(screens).set({ clientId: null, restaurantId: null }).where(eq(screens.id, b.ids.screen1));
    await b.handle.db.update(screens).set({ clientId: null, restaurantId: null }).where(eq(screens.id, b.ids.screen3));
    // Chemin de capture piégé (hors du dossier de stockage).
    await data.screens.requestDeletion(b.ctx.admin, b.ids.screen3);
    const outside = path.join(path.dirname(dir), `t108b-qa-hors-stockage-${path.basename(dir)}.png`);
    await writeFile(outside, "garder");
    await b.handle.db
      .update(screens)
      .set({ lastScreenshotPath: `../${path.basename(outside)}` })
      .where(eq(screens.id, b.ids.screen3));
    await runAll();
    expect(await row(b.ids.screen3)).toBeUndefined();
    expect((await stat(outside)).isFile()).toBe(true);
    await rm(outside, { force: true });

    // Vraie capture prise par le worker, puis suppression.
    await data.jobs.create(b.ctx.admin, { type: "screenshot", clientId: null, payload: { screenId: b.ids.screen1 } });
    await runAll();
    const captured = (await row(b.ids.screen1))!;
    expect(captured.lastScreenshotPath).not.toBeNull();
    const file = path.join(dir, captured.lastScreenshotPath!);
    expect((await stat(file)).isFile()).toBe(true);
    await data.screens.requestDeletion(b.ctx.admin, b.ids.screen1);
    await runAll();
    expect(await row(b.ids.screen1)).toBeUndefined();
    await expect(stat(file)).rejects.toThrow();
  });

  it("liste du contenu de l'écran supprimée avec lui ; audit de la demande et de la suppression au nom de l'admin, survivant à la ligne", async () => {
    const r = await releasedScreen();
    // Liste restée en base (ancienne donnée) : elle part avec l'écran, le média du client reste.
    const [m] = await b.handle.db
      .insert(media)
      .values({ clientId: b.ids.A, name: "Menu", type: "image", sizeBytes: 10, mimeType: "image/png" })
      .returning();
    await b.handle.db.insert(screenItems).values({ screenId: r.id, mediaId: m!.id, position: 0 });
    await data.screens.requestDeletion(b.ctx.admin, r.id);
    await runAll();
    expect(await b.handle.db.select().from(screenItems).where(eq(screenItems.screenId, r.id))).toEqual([]);
    expect(await b.handle.db.select().from(media).where(eq(media.id, m!.id))).toHaveLength(1);
    const audit = await b.handle.db.select().from(auditLog).where(eq(auditLog.targetId, r.id));
    const requested = audit.filter((a) => a.action === "screen.delete_requested");
    const deleted = audit.filter((a) => a.action === "screen.delete");
    expect(requested).toHaveLength(1);
    expect(deleted).toHaveLength(1);
    expect(requested[0]!.actorUserId).toBe(b.ids.admin);
    expect(deleted[0]!.actorUserId).toBe(b.ids.admin);
    expect(deleted[0]!.clientId).toBeNull();
  });

  it("admin désactivé entre la demande et la tâche : la suppression se fait quand même", async () => {
    const r = await releasedScreen();
    await data.screens.requestDeletion(b.ctx.admin, r.id);
    await b.handle.db.update(users).set({ active: false }).where(eq(users.id, b.ids.admin));
    await runAll();
    expect(await row(r.id)).toBeUndefined();
  });
});

describe("T108b QA : textes FR + EN", () => {
  const keys = [
    "admin.screen.delete",
    "admin.screen.deleteHelp",
    "admin.screen.deleting",
    "admin.screen.deleteFailed",
    "admin.screen.deleteRetry",
    "admin.delete.title",
    "admin.delete.text",
    "admin.delete.textStillThere",
    "admin.delete.cancel",
    "admin.delete.confirm",
    "admin.delete.deleting",
    "admin.error.screenDeleteAssigned",
    "admin.error.screenDeleteOtherClientCampaigns",
    "admin.error.screenDeleteExpress",
    "admin.error.screenDeleteJob",
    "admin.error.screenBeingDeleted",
    "admin.jobType.delete_screen",
    "admin.audit.screen.delete_requested",
  ] as const;
  type TextKey = (typeof keys)[number];
  // Paramètres de chaque clé, vérifiés par le type de `translateAdmin` : une
  // clé oubliée ou un paramètre en trop / manquant ne compile pas.
  const args: { [K in TextKey]: AdminParamsArg<K> } = {
    "admin.screen.delete": [],
    "admin.screen.deleteHelp": [],
    "admin.screen.deleting": [],
    "admin.screen.deleteFailed": [],
    "admin.screen.deleteRetry": [],
    "admin.delete.title": [{ screen: "Vitrine" }],
    "admin.delete.text": [],
    "admin.delete.textStillThere": [],
    "admin.delete.cancel": [],
    "admin.delete.confirm": [],
    "admin.delete.deleting": [],
    "admin.error.screenDeleteAssigned": [],
    "admin.error.screenDeleteOtherClientCampaigns": [{ others: "Soldes (Le Comptoir)" }],
    "admin.error.screenDeleteExpress": [],
    "admin.error.screenDeleteJob": [],
    "admin.error.screenBeingDeleted": [],
    "admin.jobType.delete_screen": [],
    "admin.audit.screen.delete_requested": [],
  };
  const tr = <K extends TextKey>(locale: Locale, key: K): string => translateAdmin(locale, key, ...args[key]);

  it("chaque texte existe en français et en anglais, différent, sans jargon technique dans les refus", () => {
    for (const key of keys) {
      const fr = tr("fr", key);
      const en = tr("en", key);
      expect(fr, key).not.toBe("");
      expect(en, key).not.toBe("");
      expect(fr, key).not.toBe(key);
      expect(en, key).not.toBe(key);
      expect(en, key).not.toBe(fr);
      expect(fr, key).not.toMatch(/\{[a-z]+\}/i);
      expect(en, key).not.toMatch(/\{[a-z]+\}/i);
    }
    for (const key of keys.filter((k) => k.startsWith("admin.error."))) {
      for (const locale of ["fr", "en"] as const) {
        const text = tr(locale, key);
        expect(text, key).not.toMatch(/delete_screen|campaign_screens|express_broadcast|deleting_at|displaygroup|playlist|layout|\b[45]\d\d\b|\/api\//i);
      }
    }
  });

  it("refus de la demande traduit en anglais par la clé (pas un texte français figé)", async () => {
    const e = await refusal(data.screens.requestDeletion(b.ctx.admin, b.ids.screen1));
    expect(e).toBeInstanceOf(ValidationError);
    expect(localizedErrorMessage("en", e as ValidationError)).toBe("This screen is assigned to a client: first remove it from the client.");
    expect(localizedErrorMessage("fr", e as ValidationError)).toBe(translateAdmin("fr", "admin.error.screenDeleteAssigned"));
    // Écran en cours de suppression : l'attribution refusée est traduite aussi.
    await b.handle.db.update(screens).set({ clientId: null, restaurantId: null }).where(eq(screens.id, b.ids.screen1));
    await data.screens.requestDeletion(b.ctx.admin, b.ids.screen1);
    const assign = await refusal(assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", storage()));
    expect(localizedErrorMessage("en", assign as ValidationError)).toBe("This screen is being deleted: it can no longer be assigned.");
  });
});
