// T06b : modèles de vue de l'admin (suivi de préparation, dates de Paris),
// mot de passe initial, et isolation des nouvelles lectures / écritures de la
// garde (création d'utilisateur, dernière tâche par écran, données admin).
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AccessDeniedError, createDataAccess, type AccessContext, type DataAccess, type Job } from "@/server/auth";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { assertStrongPassword, generateInitialPassword } from "@/server/auth/passwords";
import { jobs, screens, users } from "@/server/db/schema";
import { createClient, setClientActive, setClientUserActive } from "./management";
import { loadAdminClient, loadAdminClients, loadAdminOverview, loadAdminScreen } from "./overview";
import { prepareJobView } from "./prepare-status";

function job(patch: Partial<Job>): Job {
  const base: Job = {
    id: "job-1",
    clientId: "client-a",
    type: "prepare_screen",
    payload: { screenId: "ecran-1" },
    status: "pending",
    currentStep: null,
    steps: [],
    attempts: 0,
    error: null,
    createdByRole: "admin",
    requestedByUserId: null,
    runAfter: null,
    resultUncertain: false,
    createdAt: new Date("2026-11-24T08:00:00Z"),
    updatedAt: new Date("2026-11-24T08:00:00Z"),
    startedAt: null,
    finishedAt: null,
  };
  return { ...base, ...patch };
}

describe("suivi d'une préparation (prepareJobView)", () => {
  it("en attente : « Préparation en cours », jamais un faux succès", () => {
    const v = prepareJobView(job({}));
    expect(v).toMatchObject({ state: "pending", active: true, title: "Préparation en cours", kind: "prepare" });
    expect(v.message).toContain("va démarrer");
  });

  it("en cours : étape courante exposée par la tâche", () => {
    const v = prepareJobView(
      job({
        status: "running",
        currentStep: "playlist",
        steps: [
          { key: "folder", label: "Dossier du client dans Xibo", status: "succeeded" },
          { key: "playlist", label: "Playlist dédiée", status: "running" },
          { key: "layout", label: "Mise en page plein écran publiée", status: "pending" },
        ],
      }),
    );
    expect(v.state).toBe("running");
    expect(v.message).toBe("Étape en cours\u00a0: Playlist dédiée.");
    expect(v.steps.map((s) => s.statusLabel)).toEqual(["fait", "en cours", "à faire"]);
  });

  it("nouvel essai prévu (heure de Paris), résultat incertain dans le détail technique", () => {
    const v = prepareJobView(
      job({ status: "pending", attempts: 1, error: "Xibo a répondu 503", runAfter: new Date("2026-10-25T01:30:00Z"), resultUncertain: true }),
    );
    expect(v.state).toBe("retrying");
    // 01:30 UTC le 25 octobre 2026 = 02:30 heure d'hiver (la 2e fois).
    expect(v.message).toContain("25/10/2026 02:30");
    expect(v.technical).toMatchObject({ error: "Xibo a répondu 503", attempts: 1, resultUncertain: true });
  });

  it("réussie / en échec ; retrait (tâche sans client) ; étapes invalides ignorées", () => {
    expect(prepareJobView(job({ status: "succeeded" })).title).toBe("Écran prêt");
    expect(prepareJobView(job({ status: "succeeded", clientId: null })).title).toBe("Écran retiré et nettoyé");
    const failed = prepareJobView(
      job({ status: "failed", error: "L'écran n'existe plus dans Xibo\u00a0: préparation impossible.", finishedAt: new Date("2026-03-29T01:30:00Z") }),
    );
    expect(failed).toMatchObject({ state: "failed", active: false, title: "La préparation a échoué" });
    expect(failed.message).toBe("L'écran n'existe plus dans Xibo\u00a0: préparation impossible.");
    expect(failed.technical.finishedAt).toBe("29/03/2026 03:30");
    expect(prepareJobView(job({ status: "failed", error: "Remplacée par une nouvelle attribution de l'écran." })).message).toBe(
      "Cette demande a été remplacée par une plus récente.",
    );
    const odd = prepareJobView(job({ steps: [{ key: 1 }, null, { key: "x", label: "X", status: "bizarre" }] as never }));
    expect(odd.steps).toEqual([]);
  });
});

describe("mot de passe initial", () => {
  it("fort, au bon format, différent à chaque fois", () => {
    const seen = new Set<string>();
    for (let i = 0; i < 50; i++) {
      const p = generateInitialPassword();
      expect(p).toMatch(/^[a-zA-Z2-9]{5}(-[a-zA-Z2-9]{5}){3}$/);
      expect(p).not.toMatch(/[01OlI]/);
      expect(() => assertStrongPassword(p)).not.toThrow();
      seen.add(p);
    }
    expect(seen.size).toBe(50);
  });
});

describe("isolation des lectures et écritures admin (T06b)", () => {
  let f: AuthFixture;
  let data: DataAccess;
  let ctx: { admin: AccessContext; a: AccessContext; adminInA: AccessContext };
  let screenA: string;
  let screenB: string;

  beforeAll(async () => {
    f = await createAuthFixture();
    data = createDataAccess(f.handle.db);
    ctx = {
      admin: { userId: f.ids.admin, role: "admin", clientId: null },
      a: { userId: f.ids.userA, role: "client", clientId: f.ids.A },
      adminInA: { userId: f.ids.admin, role: "admin", clientId: null, actingAsClientId: f.ids.A },
    };
    const [sA] = await f.handle.db.insert(screens).values({ clientId: f.ids.A, name: "Vitrine", xiboDisplayId: 1 }).returning();
    const [sB] = await f.handle.db.insert(screens).values({ clientId: f.ids.B, name: "Four", xiboDisplayId: 2 }).returning();
    screenA = sA!.id;
    screenB = sB!.id;
    await f.handle.db.insert(jobs).values([
      { clientId: f.ids.A, type: "prepare_screen", payload: { screenId: screenA }, createdByRole: "admin" },
      { clientId: f.ids.B, type: "prepare_screen", payload: { screenId: screenB }, createdByRole: "admin" },
    ]);
  });
  afterAll(async () => {
    await f.close();
  });

  it("créer un utilisateur : refusé à un client et à un admin dans l'espace d'un client", async () => {
    for (const who of [ctx.a, ctx.adminInA]) {
      await expect(
        data.users.createClientUserWithPasswordHash(who, { email: "x@example.com", name: "X", clientId: f.ids.A }, "hash"),
      ).rejects.toBeInstanceOf(AccessDeniedError);
      await expect(f.service.createClientUser(who, { clientId: f.ids.A, email: "x@example.com", name: "X" })).rejects.toBeInstanceOf(
        AccessDeniedError,
      );
    }
    expect(await f.handle.db.select().from(users).where(eq(users.email, "x@example.com"))).toEqual([]);
  });

  it("champ en trop (rôle admin forgé) refusé", async () => {
    await expect(
      data.users.createClientUserWithPasswordHash(
        ctx.admin,
        { email: "y@example.com", name: "Y", clientId: f.ids.A, role: "admin" } as never,
        "hash",
      ),
    ).rejects.toBeInstanceOf(AccessDeniedError);
  });

  it("dernière tâche par écran : un client ne voit pas celle de l'écran d'un autre client", async () => {
    expect((await data.jobs.latestPerScreen(ctx.a, "prepare_screen", [screenA, screenB])).map((j) => j.payload.screenId)).toEqual([
      screenA,
    ]);
    expect(await data.jobs.latestPerScreen(ctx.adminInA, "prepare_screen", [screenB])).toEqual([]);
    expect(await data.jobs.latestPerScreen(ctx.admin, "prepare_screen", [screenA, screenB])).toHaveLength(2);
  });

  it("données et gestion admin : refusées à un client et à un admin dans l'espace d'un client", async () => {
    const now = new Date();
    for (const who of [ctx.a, ctx.adminInA]) {
      await expect(loadAdminOverview(who, now, { data })).rejects.toBeInstanceOf(AccessDeniedError);
      await expect(loadAdminClient(who, f.ids.B, now, { data })).rejects.toBeInstanceOf(AccessDeniedError);
      await expect(loadAdminScreen(who, screenB, now, { data })).rejects.toBeInstanceOf(AccessDeniedError);
      await expect(loadAdminClients(who, { data })).rejects.toBeInstanceOf(AccessDeniedError);
      await expect(createClient(who, { name: "Pirate", city: null }, { data })).rejects.toBeInstanceOf(AccessDeniedError);
      await expect(setClientActive(who, f.ids.B, false, { data })).rejects.toBeInstanceOf(AccessDeniedError);
      await expect(setClientUserActive(who, f.ids.userB, false, { data })).rejects.toBeInstanceOf(AccessDeniedError);
      await expect(
        data.screens.assignWithXiboJob(who, screenB, f.ids.A, { name: "X", expected: { clientId: f.ids.B, latestJobId: null } }),
      ).rejects.toBeInstanceOf(AccessDeniedError);
    }
  });
});
