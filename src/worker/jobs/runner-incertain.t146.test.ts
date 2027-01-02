// T146 : tâche au résultat incertain dont la vérification elle-même échoue.
// L'incertitude est gardée (`result_uncertain = true`) tant que la
// vérification n'a pas conclu : l'essai suivant revérifie avant de rien
// refaire, et l'alerte d'une erreur interne le dit à l'équipe Tevee.
// Aussi : le dédoublonnage des alertes de tâche en échec passe par
// `ON CONFLICT DO NOTHING`, pas par une erreur de l'index unique rattrapée.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess, NotFoundError, type DataAccess } from "@/server/auth";
import { JOB_FAILED_ALERT, jobTypeLabel } from "@/server/alerts/types";
import { alerts, jobs } from "@/server/db/schema";
import { XiboUnavailableError } from "@/server/xibo";
import { openJobFailedAlert } from "../alerts";
import { closeSharedDatabase, createBench, type Bench } from "../test-utils";
import { INTERNAL_ERROR_FINAL, runNextJob, type JobHandlers } from "./runner";

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench();
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

const SUFFIX = " (résultat incertain\u00a0: vérifier dans Xibo)";
const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const jobAlerts = (id: string) => b.handle.db.select().from(alerts).where(eq(alerts.targetId, id));
const internalAlert = (id: string, technical: string) =>
  `[tâche ${id}] Tâche « ${jobTypeLabel("publish")} » en échec sur une erreur interne de l'application\u00a0: ${technical}`;
const cantRecordAlert = () => b.logs.filter((l) => l.message.includes("Impossible d'enregistrer l'alerte"));

/** Tâche « publish » de A reprise après un bail perdu : résultat incertain au prochain passage. */
async function abandonedJob(): Promise<string> {
  const [row] = await b.handle.db
    .insert(jobs)
    .values({ type: "publish", clientId: b.ids.A, status: "running", runAfter: new Date(Date.now() - 1000) })
    .returning();
  return row!.id;
}

/** Fait passer la tâche jusqu'à ce qu'elle soit close (au plus `max` passages). */
async function runUntilClosed(handlers: JobHandlers, id: string, max = 5): Promise<number> {
  let passes = 0;
  while (passes < max) {
    await runNextJob(b.deps, handlers);
    passes++;
    const { status } = await job(id);
    if (status === "succeeded" || status === "failed") break;
  }
  return passes;
}

describe("T146 — vérification d'un résultat incertain qui échoue", () => {
  it("vérification : Xibo indisponible, puis « done » au passage suivant → réussie, sans jamais refaire l'action", async () => {
    let verifyCalls = 0;
    let runCalls = 0;
    const handlers: JobHandlers = {
      publish: {
        verifyUncertain: async () => {
          verifyCalls++;
          if (verifyCalls === 1) throw new XiboUnavailableError("Xibo est injoignable.");
          return "done";
        },
        run: async () => {
          runCalls++;
          return { status: "succeeded" };
        },
      },
    };
    const id = await abandonedJob();

    await runNextJob(b.deps, handlers);
    // L'incertitude n'est pas perdue : l'essai suivant revérifiera.
    expect(await job(id)).toMatchObject({ status: "pending", resultUncertain: true, attempts: 2 });

    await runNextJob(b.deps, handlers);
    expect(await job(id)).toMatchObject({ status: "succeeded", resultUncertain: false });
    expect(verifyCalls).toBe(2);
    expect(runCalls).toBe(0);
    expect(await jobAlerts(id)).toHaveLength(0);
  });

  it("vérification en erreur imprévue jusqu'au dernier essai → échec définitif, incertitude gardée, alerte avec le suffixe exact", async () => {
    let verifyCalls = 0;
    let runCalls = 0;
    const handlers: JobHandlers = {
      publish: {
        verifyUncertain: async () => {
          verifyCalls++;
          throw new Error("vérification impossible");
        },
        run: async () => {
          runCalls++;
          return { status: "succeeded" };
        },
      },
    };
    const id = await abandonedJob();

    await runNextJob(b.deps, handlers);
    expect(await job(id)).toMatchObject({ status: "pending", resultUncertain: true });
    await runUntilClosed(handlers, id);

    const final = await job(id);
    expect(final).toMatchObject({
      status: "failed",
      resultUncertain: true,
      error: INTERNAL_ERROR_FINAL,
      attempts: b.deps.config.jobMaxAttempts,
    });
    // Chaque passage a revérifié ; l'action n'a jamais été refaite à l'aveugle.
    expect(verifyCalls).toBe(2);
    expect(runCalls).toBe(0);

    const opened = await jobAlerts(id);
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({ type: JOB_FAILED_ALERT, clientId: b.ids.A, level: "critical", resolved: false });
    expect(opened[0]!.message).toBe(internalAlert(id, `Error: vérification impossible${SUFFIX}`));
    expect(opened[0]!.message.endsWith(" (résultat incertain\u00a0: vérifier dans Xibo)")).toBe(true);

    // Isolation : le commerçant A voit l'alerte sans le texte technique ; B ne la voit pas.
    const seenByA = await data.alerts.list(b.ctx.a);
    expect(seenByA.map((a) => a.id)).toEqual([opened[0]!.id]);
    expect(seenByA[0]).not.toHaveProperty("message");
    expect(await data.alerts.list(b.ctx.b)).toHaveLength(0);
  });

  it("témoin : vérification « retry », puis erreur imprévue dans l'action jusqu'au dernier essai → pas de suffixe, incertitude levée", async () => {
    let verifyCalls = 0;
    let runCalls = 0;
    const handlers: JobHandlers = {
      publish: {
        verifyUncertain: async () => {
          verifyCalls++;
          return "retry";
        },
        run: async () => {
          runCalls++;
          throw new TypeError("bug de l'action");
        },
      },
    };
    const id = await abandonedJob();

    await runNextJob(b.deps, handlers);
    expect(await job(id)).toMatchObject({ status: "pending", resultUncertain: false });
    await runUntilClosed(handlers, id);

    expect(await job(id)).toMatchObject({ status: "failed", resultUncertain: false, error: INTERNAL_ERROR_FINAL });
    expect(verifyCalls).toBe(1);
    expect(runCalls).toBe(2);
    const opened = await jobAlerts(id);
    expect(opened).toHaveLength(1);
    expect(opened[0]!.message).toBe(internalAlert(id, "TypeError: bug de l'action"));
    expect(opened[0]!.message).not.toContain("incertain");
  });

  it("témoin : erreur imprévue sans aucune incertitude → pas de suffixe", async () => {
    let runCalls = 0;
    const handlers: JobHandlers = {
      publish: {
        verifyUncertain: async () => {
          throw new Error("ne doit pas être appelée");
        },
        run: async () => {
          runCalls++;
          throw new Error("panne interne");
        },
      },
    };
    const created = await data.jobs.create(b.ctx.a, { type: "publish" });
    await runUntilClosed(handlers, created.id);

    expect(await job(created.id)).toMatchObject({ status: "failed", resultUncertain: false, error: INTERNAL_ERROR_FINAL });
    expect(runCalls).toBe(b.deps.config.jobMaxAttempts);
    const opened = await jobAlerts(created.id);
    expect(opened).toHaveLength(1);
    expect(opened[0]!.message).toBe(internalAlert(created.id, "Error: panne interne"));
  });

  it("témoin : vérification refusée par la garde (introuvable) → échec définitif inchangé, sans incertitude", async () => {
    let runCalls = 0;
    const handlers: JobHandlers = {
      publish: {
        verifyUncertain: async () => {
          throw new NotFoundError("Écran");
        },
        run: async () => {
          runCalls++;
          return { status: "succeeded" };
        },
      },
    };
    const id = await abandonedJob();
    await runNextJob(b.deps, handlers);

    expect(await job(id)).toMatchObject({ status: "failed", resultUncertain: false, error: new NotFoundError("Écran").message });
    expect(runCalls).toBe(0);
  });
});

describe("T146 — une seule alerte ouverte par tâche, sans erreur de l'index", () => {
  it("alerte déjà ouverte pour la tâche : la rouvrir ne crée rien et n'écrit aucune ligne « Impossible d'enregistrer l'alerte »", async () => {
    const created = await data.jobs.create(b.ctx.a, { type: "publish" });
    const row = await job(created.id);

    await openJobFailedAlert(b.deps, row, "premier échec", { internal: true });
    await openJobFailedAlert(b.deps, row, "second échec", { internal: true });
    await openJobFailedAlert(b.deps, row, "échec ordinaire");

    const opened = await jobAlerts(created.id);
    expect(opened).toHaveLength(1);
    expect(opened[0]!.message).toBe(internalAlert(created.id, "premier échec"));
    expect(cantRecordAlert()).toEqual([]);
    expect(b.logs.filter((l) => l.level === "error")).toEqual([]);

    // L'index unique existe bien : une insertion directe du doublon est refusée par la base.
    // Le silence du journal ci-dessus vient donc de `ON CONFLICT DO NOTHING`, pas de l'erreur rattrapée.
    await expect(
      b.handle.db.insert(alerts).values({
        clientId: b.ids.A,
        type: JOB_FAILED_ALERT,
        level: "warning",
        targetType: "job",
        targetId: created.id,
        message: "doublon",
      }),
    ).rejects.toThrow();
    expect(await jobAlerts(created.id)).toHaveLength(1);
  });

  it("alerte précédente traitée (résolue) : une nouvelle s'ouvre, toujours sans ligne d'erreur", async () => {
    const created = await data.jobs.create(b.ctx.a, { type: "publish" });
    const row = await job(created.id);
    await openJobFailedAlert(b.deps, row, "premier échec", { internal: true });
    await b.handle.db.update(alerts).set({ resolved: true, resolvedAt: new Date() }).where(eq(alerts.targetId, created.id));

    await openJobFailedAlert(b.deps, row, "nouvel échec", { internal: true });

    const all = await jobAlerts(created.id);
    expect(all).toHaveLength(2);
    expect(all.filter((a) => !a.resolved).map((a) => a.message)).toEqual([internalAlert(created.id, "nouvel échec")]);
    expect(cantRecordAlert()).toEqual([]);
  });
});
