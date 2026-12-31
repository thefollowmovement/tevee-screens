// T193 : l'alerte de l'équipe Tevee d'un échec définitif au résultat incertain
// se termine par « (résultat incertain : vérifier dans Xibo) » aussi pour une
// erreur Xibo (ou une erreur prévue par le handler), plus seulement pour une
// erreur interne. Le texte de la tâche (ce que voit le commerçant) ne change pas.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { JOB_FAILED_ALERT, jobTypeLabel } from "@/server/alerts/types";
import { alerts, jobs } from "@/server/db/schema";
import { XiboUnavailableError, XiboValidationError } from "@/server/xibo";
import { closeSharedDatabase, createBench, type Bench } from "../test-utils";
import { INTERNAL_ERROR_FINAL, INTERRUPTED_TOO_OFTEN, runNextJob, type JobHandlers } from "./runner";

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
const REFUSED = "Xibo a refusé la mise à jour de la playlist.";
const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const jobAlerts = (id: string) => b.handle.db.select().from(alerts).where(eq(alerts.targetId, id));
const failedAlert = (id: string, detail: string) => `[tâche ${id}] Tâche « ${jobTypeLabel("publish")} » en échec\u00a0: ${detail}`;
const internalAlert = (id: string, technical: string) =>
  `[tâche ${id}] Tâche « ${jobTypeLabel("publish")} » en échec sur une erreur interne de l'application\u00a0: ${technical}`;
const count = (text: string, part: string) => text.split(part).length - 1;

/** Tâche « publish » de A reprise après un bail perdu : résultat incertain au prochain passage. */
async function abandonedJob(): Promise<string> {
  const [row] = await b.handle.db
    .insert(jobs)
    .values({ type: "publish", clientId: b.ids.A, status: "running", runAfter: new Date(Date.now() - 1000) })
    .returning();
  return row!.id;
}

/** Fait passer la tâche jusqu'à ce qu'elle soit close (au plus `max` passages). */
async function runUntilClosed(handlers: JobHandlers, id: string, max = 5): Promise<void> {
  for (let passes = 0; passes < max; passes++) {
    await runNextJob(b.deps, handlers);
    const { status } = await job(id);
    if (status === "succeeded" || status === "failed") return;
  }
}

/** L'unique alerte de la tâche, avec ses contrôles communs (client A, non résolue ; B ne la voit pas). */
async function onlyAlert(id: string) {
  const opened = await jobAlerts(id);
  expect(opened).toHaveLength(1);
  expect(opened[0]).toMatchObject({ type: JOB_FAILED_ALERT, clientId: b.ids.A, resolved: false });
  expect(await data.alerts.list(b.ctx.b)).toHaveLength(0);
  return opened[0]!;
}

describe("T193 — suffixe « résultat incertain » sur l'alerte d'une erreur Xibo", () => {
  it("erreur Xibo non rejouable, incertitude gardée d'un essai précédent → alerte avec le suffixe, texte de la tâche inchangé", async () => {
    let runCalls = 0;
    const handlers: JobHandlers = {
      publish: {
        verifyUncertain: async () => {
          throw new XiboValidationError(REFUSED);
        },
        run: async () => {
          runCalls++;
          return { status: "succeeded" };
        },
      },
    };
    const id = await abandonedJob();
    await runNextJob(b.deps, handlers);

    expect(await job(id)).toMatchObject({ status: "failed", resultUncertain: true, error: REFUSED });
    expect(runCalls).toBe(0);
    const alert = await onlyAlert(id);
    expect(alert.level).toBe("warning");
    expect(alert.message).toBe(failedAlert(id, `${REFUSED}${SUFFIX}`));

    // Le commerçant A voit l'alerte sans le détail ; le texte de sa tâche reste celui de l'erreur.
    const seenByA = await data.alerts.list(b.ctx.a);
    expect(seenByA.map((a) => a.id)).toEqual([alert.id]);
    expect(seenByA[0]).not.toHaveProperty("message");
  });

  it("vérification : Xibo indisponible puis refus non rejouable → l'incertitude reste gardée, suffixe à l'échec définitif", async () => {
    let verifyCalls = 0;
    const handlers: JobHandlers = {
      publish: {
        verifyUncertain: async () => {
          verifyCalls++;
          if (verifyCalls === 1) throw new XiboUnavailableError("Xibo est injoignable.");
          throw new XiboValidationError(REFUSED);
        },
        run: async () => ({ status: "succeeded" }),
      },
    };
    const id = await abandonedJob();
    await runNextJob(b.deps, handlers);
    expect(await job(id)).toMatchObject({ status: "pending", resultUncertain: true });
    await runUntilClosed(handlers, id);

    expect(await job(id)).toMatchObject({ status: "failed", resultUncertain: true, error: REFUSED });
    expect(verifyCalls).toBe(2);
    expect((await onlyAlert(id)).message).toBe(failedAlert(id, `${REFUSED}${SUFFIX}`));
  });

  it("erreur Xibo « résultat incertain » au dernier essai → suffixe, texte de la tâche inchangé", async () => {
    const lost = "Xibo n'a pas répondu à temps.";
    let runCalls = 0;
    const handlers: JobHandlers = {
      publish: {
        verifyUncertain: async () => "retry",
        run: async () => {
          runCalls++;
          throw new XiboUnavailableError(lost, { resultatIncertain: true });
        },
      },
    };
    const created = await data.jobs.create(b.ctx.a, { type: "publish" });
    await runUntilClosed(handlers, created.id);

    expect(await job(created.id)).toMatchObject({
      status: "failed",
      resultUncertain: true,
      error: lost,
      attempts: b.deps.config.jobMaxAttempts,
    });
    expect(runCalls).toBe(b.deps.config.jobMaxAttempts);
    expect((await onlyAlert(created.id)).message).toBe(failedAlert(created.id, `${lost}${SUFFIX}`));
  });

  it("erreur Xibo « résultat incertain » non rejouable dès le premier essai → suffixe", async () => {
    const handlers: JobHandlers = {
      publish: {
        run: async () => {
          throw new XiboValidationError(REFUSED, { resultatIncertain: true });
        },
      },
    };
    const created = await data.jobs.create(b.ctx.a, { type: "publish" });
    await runNextJob(b.deps, handlers);

    expect(await job(created.id)).toMatchObject({ status: "failed", resultUncertain: true, error: REFUSED });
    expect((await onlyAlert(created.id)).message).toBe(failedAlert(created.id, `${REFUSED}${SUFFIX}`));
  });

  it("témoin : erreur Xibo sans incertitude → texte de l'alerte identique à avant (aucun suffixe)", async () => {
    const handlers: JobHandlers = {
      publish: {
        run: async () => {
          throw new XiboValidationError(REFUSED);
        },
      },
    };
    const created = await data.jobs.create(b.ctx.a, { type: "publish" });
    await runNextJob(b.deps, handlers);

    expect(await job(created.id)).toMatchObject({ status: "failed", resultUncertain: false, error: REFUSED });
    const alert = await onlyAlert(created.id);
    expect(alert.message).toBe(failedAlert(created.id, REFUSED));
    expect(alert.message).not.toContain("incertain");
  });

  it("témoin : Xibo indisponible (sans incertitude) jusqu'au dernier essai → aucun suffixe", async () => {
    const down = "Xibo est injoignable.";
    const handlers: JobHandlers = {
      publish: {
        run: async () => {
          throw new XiboUnavailableError(down);
        },
      },
    };
    const created = await data.jobs.create(b.ctx.a, { type: "publish" });
    await runUntilClosed(handlers, created.id);

    expect(await job(created.id)).toMatchObject({ status: "failed", resultUncertain: false, error: down });
    expect((await onlyAlert(created.id)).message).toBe(failedAlert(created.id, down));
  });

  it("erreur interne avec incertitude gardée → inchangé : un seul suffixe", async () => {
    const handlers: JobHandlers = {
      publish: {
        verifyUncertain: async () => {
          throw new Error("vérification impossible");
        },
        run: async () => ({ status: "succeeded" }),
      },
    };
    const id = await abandonedJob();
    await runUntilClosed(handlers, id);

    expect(await job(id)).toMatchObject({ status: "failed", resultUncertain: true, error: INTERNAL_ERROR_FINAL });
    const alert = await onlyAlert(id);
    expect(alert.level).toBe("critical");
    expect(alert.message).toBe(internalAlert(id, `Error: vérification impossible${SUFFIX}`));
    expect(count(alert.message, SUFFIX)).toBe(1);
  });

  it("erreur interne dont le texte finit déjà par le suffixe → pas de doublon", async () => {
    const handlers: JobHandlers = {
      publish: {
        verifyUncertain: async () => {
          throw new Error(`vérification impossible${SUFFIX}`);
        },
        run: async () => ({ status: "succeeded" }),
      },
    };
    const id = await abandonedJob();
    await runUntilClosed(handlers, id);

    const alert = await onlyAlert(id);
    expect(alert.message).toBe(internalAlert(id, `Error: vérification impossible${SUFFIX}`));
    expect(count(alert.message, SUFFIX)).toBe(1);
  });
});

describe("T193 — `teamDetail` (T87a) et suffixe", () => {
  const DETAIL = "Xibo refuse la playlist 42 (champ « name »).";

  it("`teamDetail` présent, incertitude gardée → suffixe après `teamDetail` ; la tâche garde le message de l'erreur", async () => {
    const handlers: JobHandlers = {
      publish: {
        verifyUncertain: async () => {
          throw new XiboValidationError(REFUSED, { teamDetail: DETAIL });
        },
        run: async () => ({ status: "succeeded" }),
      },
    };
    const id = await abandonedJob();
    await runNextJob(b.deps, handlers);

    expect(await job(id)).toMatchObject({ status: "failed", resultUncertain: true, error: REFUSED });
    const alert = await onlyAlert(id);
    expect(alert.message).toBe(failedAlert(id, `${DETAIL}${SUFFIX}`));
    expect(alert.message).not.toContain(REFUSED);
  });

  it("témoin : `teamDetail` présent sans incertitude → `teamDetail` seul, comme avant", async () => {
    const handlers: JobHandlers = {
      publish: {
        run: async () => {
          throw new XiboValidationError(REFUSED, { teamDetail: DETAIL });
        },
      },
    };
    const created = await data.jobs.create(b.ctx.a, { type: "publish" });
    await runNextJob(b.deps, handlers);

    expect(await job(created.id)).toMatchObject({ status: "failed", resultUncertain: false, error: REFUSED });
    expect((await onlyAlert(created.id)).message).toBe(failedAlert(created.id, DETAIL));
  });

  it("`teamDetail` qui finit déjà par le suffixe → pas de doublon", async () => {
    const handlers: JobHandlers = {
      publish: {
        verifyUncertain: async () => {
          throw new XiboValidationError(REFUSED, { teamDetail: `${DETAIL}${SUFFIX}` });
        },
        run: async () => ({ status: "succeeded" }),
      },
    };
    const id = await abandonedJob();
    await runNextJob(b.deps, handlers);

    const alert = await onlyAlert(id);
    expect(alert.message).toBe(failedAlert(id, `${DETAIL}${SUFFIX}`));
    expect(count(alert.message, SUFFIX)).toBe(1);
  });
});

describe("T193 — textes du runner déjà « vérifier dans Xibo » : inchangés", () => {
  it("tâche interrompue trop souvent → alerte sans suffixe (le texte dit déjà de vérifier dans Xibo)", async () => {
    const [row] = await b.handle.db
      .insert(jobs)
      .values({
        type: "publish",
        clientId: b.ids.A,
        status: "running",
        attempts: b.deps.config.jobMaxAttempts,
        runAfter: new Date(Date.now() - 1000),
      })
      .returning();
    await runNextJob(b.deps, { publish: { run: async () => ({ status: "succeeded" }) } });

    expect(await job(row!.id)).toMatchObject({ status: "failed", resultUncertain: true, error: INTERRUPTED_TOO_OFTEN });
    expect((await onlyAlert(row!.id)).message).toBe(failedAlert(row!.id, INTERRUPTED_TOO_OFTEN));
  });
});
