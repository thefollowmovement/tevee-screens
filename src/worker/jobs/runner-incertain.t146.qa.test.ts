// QA T146 (tour 1) : cas limites de l'incertitude gardée quand la vérification
// d'une tâche au résultat incertain échoue. Plusieurs pannes de vérification
// d'affilée, délai, token refusé, bail perdu pendant la vérification, plafond
// d'essais, refus de données, écriture « on peut refaire » en échec, texte et
// visibilité de l'alerte ; puis parcours réel de publication contre le Xibo
// simulé (réponse perdue après l'action, Xibo en panne pendant la reprise).
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { nextId } from "../../../mock-xibo/state";
import { AccessDeniedError, createDataAccess, ValidationError, type DataAccess } from "@/server/auth";
import { JOB_FAILED_ALERT, jobTypeLabel } from "@/server/alerts/types";
import { alerts, jobs, media, screens } from "@/server/db/schema";
import { addScreenItem, getPublicationState, requestPublish } from "@/server/publish";
import { assignScreen } from "@/server/screens/assignment";
import { XiboAuthError, XiboUnavailableError, XiboUnexpectedResponseError } from "@/server/xibo";
import type { WorkerConfig } from "../config";
import { closeSharedDatabase, createBench, type Bench } from "../test-utils";
import { JOB_HANDLERS } from "./handlers";
import {
  claimNextJob,
  INTERNAL_ERROR_FINAL,
  INTERNAL_ERROR_RETRY,
  INTERRUPTED_TOO_OFTEN,
  JobRefusedError,
  JobRetryableError,
  runNextJob,
  type JobHandler,
  type JobHandlers,
} from "./runner";

let b: Bench | undefined;
let data: DataAccess;
async function bench(config: Partial<WorkerConfig> = {}): Promise<Bench> {
  b = await createBench(config);
  data = createDataAccess(b.handle.db);
  return b;
}
afterEach(async () => {
  if (b) {
    await b.handle.db.execute(sql`DROP TRIGGER IF EXISTS qa_t146_retry ON jobs`);
    await b.close();
  }
  b = undefined;
});
afterAll(closeSharedDatabase);

const SUFFIX = " (résultat incertain\u00a0: vérifier dans Xibo)";
const row = async (id: string) => (await b!.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const jobAlerts = (id: string) => b!.handle.db.select().from(alerts).where(eq(alerts.targetId, id));
const internalAlert = (id: string, technical: string) =>
  `[tâche ${id}] Tâche « ${jobTypeLabel("publish")} » en échec sur une erreur interne de l'application\u00a0: ${technical}`;
const past = () => new Date(Date.now() - 1000);

/** Tâche « publish » du client A abandonnée par son worker (bail expiré) : incertaine à la reprise. */
async function abandonedJob(createdAt?: Date): Promise<string> {
  const [r] = await b!.handle.db
    .insert(jobs)
    .values({ type: "publish", clientId: b!.ids.A, status: "running", runAfter: past(), ...(createdAt && { createdAt }) })
    .returning();
  return r!.id;
}

/** Handler dont la vérification suit un scénario (une entrée par appel) ; compte ses appels. */
function scripted(steps: (() => Promise<"done" | "retry">)[], run?: JobHandler["run"]) {
  const calls = { verify: 0, run: 0 };
  const handler: JobHandler = {
    verifyUncertain: async () => {
      const step = steps[Math.min(calls.verify, steps.length - 1)]!;
      calls.verify++;
      return step();
    },
    run: async (r) => {
      calls.run++;
      return run ? run(r) : { status: "succeeded" };
    },
  };
  return { calls, handlers: { publish: handler } as JobHandlers };
}
const throwing = (error: () => Error) => async (): Promise<"done" | "retry"> => {
  throw error();
};

describe("QA T146 — plusieurs vérifications en échec d'affilée", () => {
  it("indisponible, réponse inattendue, erreur imprévue, erreur passagère, puis « done » : incertitude gardée à chaque essai, action jamais refaite", async () => {
    await bench({ jobMaxAttempts: 6 });
    const { calls, handlers } = scripted([
      throwing(() => new XiboUnavailableError("Xibo est injoignable.")),
      throwing(() => new XiboUnexpectedResponseError("Réponse illisible de Xibo.")),
      throwing(() => new TypeError("lecture impossible")),
      throwing(() => new JobRetryableError("Réessayer plus tard.")),
      async () => "done",
    ]);
    const id = await abandonedJob();
    const expected = [
      { error: "Xibo est injoignable.", attempts: 2 },
      { error: "Réponse illisible de Xibo.", attempts: 3 },
      { error: INTERNAL_ERROR_RETRY, attempts: 4 },
      { error: "Réessayer plus tard.", attempts: 5 },
    ];
    for (const e of expected) {
      await runNextJob(b!.deps, handlers);
      expect(await row(id)).toMatchObject({ status: "pending", resultUncertain: true, ...e });
      expect(calls.run).toBe(0);
    }
    await runNextJob(b!.deps, handlers);
    expect(await row(id)).toMatchObject({ status: "succeeded", resultUncertain: false, error: null });
    expect(calls).toEqual({ verify: 5, run: 0 });
    expect(await jobAlerts(id)).toHaveLength(0);
  });

  it("pannes de vérification puis « retry » : l'action tourne une seule fois, au passage qui a conclu", async () => {
    await bench({ jobMaxAttempts: 5 });
    const { calls, handlers } = scripted([
      throwing(() => new XiboUnavailableError("Xibo est injoignable.")),
      throwing(() => new Error("inattendu")),
      async () => "retry",
    ]);
    const id = await abandonedJob();
    await runNextJob(b!.deps, handlers);
    await runNextJob(b!.deps, handlers);
    expect(await row(id)).toMatchObject({ status: "pending", resultUncertain: true, attempts: 3 });
    expect(calls.run).toBe(0);
    await runNextJob(b!.deps, handlers);
    expect(await row(id)).toMatchObject({ status: "succeeded", resultUncertain: false });
    expect(calls).toEqual({ verify: 3, run: 1 });
  });

  // T193 : l'alerte dit maintenant aussi « résultat incertain » pour une erreur Xibo (avant : pas de suffixe).
  it("Xibo injoignable à chaque vérification jusqu'au plafond : échec définitif incertain, message de Xibo, alerte (non interne) avec le suffixe", async () => {
    await bench();
    const { calls, handlers } = scripted([throwing(() => new XiboUnavailableError("Xibo est injoignable."))]);
    const id = await abandonedJob();
    for (let i = 0; i < 5; i++) await runNextJob(b!.deps, handlers);
    expect(await row(id)).toMatchObject({
      status: "failed",
      resultUncertain: true,
      error: "Xibo est injoignable.",
      attempts: b!.deps.config.jobMaxAttempts,
    });
    expect(calls.run).toBe(0);
    expect(calls.verify).toBe(b!.deps.config.jobMaxAttempts - 1);
    const opened = await jobAlerts(id);
    expect(opened).toHaveLength(1);
    expect(opened[0]!.message).toBe(
      `[tâche ${id}] Tâche « ${jobTypeLabel("publish")} » en échec\u00a0: Xibo est injoignable.${SUFFIX}`,
    );
    expect(opened[0]!.details.internal).toBeUndefined();
  });
});

describe("QA T146 — vérification contre le Xibo simulé : délai, erreur 500, token", () => {
  it("vérification trop lente (délai dépassé), puis Xibo en 500, puis revenu : « done » sans refaire l'action", async () => {
    await bench({ jobMaxAttempts: 5 });
    let verify = 0;
    let runs = 0;
    const handlers: JobHandlers = {
      publish: {
        verifyUncertain: async () => {
          verify++;
          await b!.xibo.getAbout();
          return "done";
        },
        run: async () => {
          runs++;
          return { status: "succeeded" };
        },
      },
    };
    const id = await abandonedJob();
    b!.mock.control({ type: "http", path: "/api/about", delayMs: 1500, times: 1 });
    await runNextJob(b!.deps, handlers);
    expect(await row(id)).toMatchObject({ status: "pending", resultUncertain: true, attempts: 2 });

    b!.mock.control({ type: "http", path: "/api/about", status: 500, times: 1 });
    await runNextJob(b!.deps, handlers);
    expect(await row(id)).toMatchObject({ status: "pending", resultUncertain: true, attempts: 3 });

    await runNextJob(b!.deps, handlers);
    expect(await row(id)).toMatchObject({ status: "succeeded", resultUncertain: false });
    expect({ verify, runs }).toEqual({ verify: 3, runs: 0 });
  });

  it("token expiré pendant la vérification : renouvelé, la vérification conclut au premier passage", async () => {
    await bench();
    const handlers: JobHandlers = {
      publish: {
        verifyUncertain: async () => {
          await b!.xibo.getAbout();
          return "done";
        },
        run: async () => ({ status: "succeeded" }),
      },
    };
    await b!.xibo.getAbout();
    b!.mock.control({ type: "expireTokens" });
    const id = await abandonedJob();
    await runNextJob(b!.deps, handlers);
    expect(await row(id)).toMatchObject({ status: "succeeded", resultUncertain: false });
  });

  it("identifiants refusés pendant la vérification (erreur Xibo non rejouable) : échec tout de suite, incertitude gardée", async () => {
    await bench();
    const { calls, handlers } = scripted([throwing(() => new XiboAuthError("Identifiants Xibo refusés."))]);
    const id = await abandonedJob();
    await runNextJob(b!.deps, handlers);
    expect(await row(id)).toMatchObject({ status: "failed", resultUncertain: true, error: "Identifiants Xibo refusés.", attempts: 2 });
    expect(calls).toEqual({ verify: 1, run: 0 });
    // Plus jamais reprise.
    expect(await runNextJob(b!.deps, handlers)).toBe(false);
  });
});

describe("QA T146 — bail perdu pendant la vérification", () => {
  it("un autre worker reprend la tâche pendant la vérification qui échoue : rien n'est écrit par le premier, la tâche reste incertaine et revérifiée", async () => {
    await bench({ jobMaxAttempts: 5 });
    let verify = 0;
    let runs = 0;
    let id = "";
    const handlers: JobHandlers = {
      publish: {
        verifyUncertain: async () => {
          verify++;
          if (verify === 1) {
            // Le bail expire pendant la vérification ; un autre worker prend la tâche.
            await b!.handle.db.update(jobs).set({ runAfter: past() }).where(eq(jobs.id, id));
            expect((await claimNextJob(b!.deps))?.id).toBe(id);
            throw new XiboUnavailableError("Xibo est injoignable.");
          }
          return "done";
        },
        run: async () => {
          runs++;
          return { status: "succeeded" };
        },
      },
    };
    id = await abandonedJob();
    await runNextJob(b!.deps, handlers);
    // L'écriture du premier worker est refusée (bail perdu) : la ligne est celle de l'autre worker.
    expect(await row(id)).toMatchObject({ status: "running", resultUncertain: true, attempts: 2 });
    expect(b!.logs.some((l) => l.message.includes(`Tâche ${id}\u00a0: reprise par un autre worker, résultat non écrit.`))).toBe(true);
    expect(await jobAlerts(id)).toHaveLength(0);

    // L'autre worker s'arrête à son tour ; la reprise suivante revérifie avant de rien refaire.
    await b!.handle.db.update(jobs).set({ runAfter: past() }).where(eq(jobs.id, id));
    await runNextJob(b!.deps, handlers);
    expect(await row(id)).toMatchObject({ status: "succeeded", resultUncertain: false });
    expect({ verify, runs }).toEqual({ verify: 2, runs: 0 });
  });

  it("bail perdu pendant la dernière vérification en erreur imprévue : ni échec écrit, ni alerte", async () => {
    await bench({ jobMaxAttempts: 2 });
    let id = "";
    const handlers: JobHandlers = {
      publish: {
        verifyUncertain: async () => {
          await b!.handle.db.update(jobs).set({ runAfter: new Date(Date.now() + 60_000) }).where(eq(jobs.id, id));
          throw new Error("bug pendant la vérification");
        },
        run: async () => ({ status: "succeeded" }),
      },
    };
    id = await abandonedJob();
    await runNextJob(b!.deps, handlers);
    expect(await row(id)).toMatchObject({ status: "running", resultUncertain: true });
    expect(await jobAlerts(id)).toHaveLength(0);
  });

  it("pannes de vérification mêlées à des arrêts du worker : plafond d'essais atteint → « interrompue plusieurs fois », incertaine, action jamais faite", async () => {
    await bench();
    const { calls, handlers } = scripted([throwing(() => new XiboUnavailableError("Xibo est injoignable."))]);
    const id = await abandonedJob();
    await runNextJob(b!.deps, handlers);
    expect(await row(id)).toMatchObject({ status: "pending", resultUncertain: true, attempts: 2 });
    // Un worker prend la tâche puis s'arrête sans rien écrire (bail expiré ensuite).
    expect((await claimNextJob(b!.deps))?.id).toBe(id);
    await b!.handle.db.update(jobs).set({ runAfter: past() }).where(eq(jobs.id, id));
    await runNextJob(b!.deps, handlers);
    expect(await row(id)).toMatchObject({
      status: "failed",
      resultUncertain: true,
      error: INTERRUPTED_TOO_OFTEN,
      attempts: b!.deps.config.jobMaxAttempts,
    });
    expect(calls).toEqual({ verify: 1, run: 0 });
  });
});

describe("QA T146 — plafond d'essais", () => {
  it("jobMaxAttempts = 2 : une seule vérification en erreur imprévue suffit à l'échec définitif, avec le suffixe", async () => {
    await bench({ jobMaxAttempts: 2 });
    const { calls, handlers } = scripted([throwing(() => new RangeError("hors limites"))]);
    const id = await abandonedJob();
    await runNextJob(b!.deps, handlers);
    expect(await row(id)).toMatchObject({ status: "failed", resultUncertain: true, error: INTERNAL_ERROR_FINAL, attempts: 2 });
    expect(calls).toEqual({ verify: 1, run: 0 });
    const [alert] = await jobAlerts(id);
    expect(alert!.message).toBe(internalAlert(id, `RangeError: hors limites${SUFFIX}`));
  });

  it("jobMaxAttempts = 1 : tâche abandonnée jamais vérifiée, échec « interrompue plusieurs fois » (inchangé)", async () => {
    await bench({ jobMaxAttempts: 1 });
    const { calls, handlers } = scripted([async () => "done"]);
    const id = await abandonedJob();
    await runNextJob(b!.deps, handlers);
    expect(await row(id)).toMatchObject({ status: "failed", resultUncertain: true, error: INTERRUPTED_TOO_OFTEN });
    expect(calls).toEqual({ verify: 0, run: 0 });
  });
});

describe("QA T146 — refus de données pendant la vérification : inchangés", () => {
  const refusals: [string, () => Error][] = [
    ["JobRefusedError", () => new JobRefusedError("Écran retiré entre-temps.")],
    ["AccessDeniedError", () => new AccessDeniedError()],
    ["ValidationError", () => new ValidationError("Données invalides.")],
  ];
  for (const [name, make] of refusals) {
    it(`${name} : échec définitif sans incertitude, sans nouvel essai, action jamais faite`, async () => {
      await bench();
      const { calls, handlers } = scripted([throwing(make)]);
      const id = await abandonedJob();
      await runNextJob(b!.deps, handlers);
      expect(await row(id)).toMatchObject({ status: "failed", resultUncertain: false, error: make().message });
      expect(calls).toEqual({ verify: 1, run: 0 });
      const [alert] = await jobAlerts(id);
      expect(alert?.message ?? "").not.toContain("incertain");
    });
  }
});

describe("QA T146 — après une vérification « retry » (témoins, inchangés)", () => {
  it("l'action perd sa réponse (erreur Xibo incertaine) : nouvel essai incertain, revérifié avant de refaire", async () => {
    await bench({ jobMaxAttempts: 5 });
    let runs = 0;
    const { calls, handlers } = scripted([async () => "retry"], async () => {
      runs++;
      if (runs === 1) throw new XiboUnavailableError("Réponse perdue.", { resultatIncertain: true });
      return { status: "succeeded" };
    });
    const id = await abandonedJob();
    await runNextJob(b!.deps, handlers);
    expect(await row(id)).toMatchObject({ status: "pending", resultUncertain: true });
    await runNextJob(b!.deps, handlers);
    expect(await row(id)).toMatchObject({ status: "succeeded", resultUncertain: false });
    expect(calls).toEqual({ verify: 2, run: 2 });
  });

  it("l'action échoue sans incertitude (Xibo injoignable) : nouvel essai certain, l'action refaite sans revérifier", async () => {
    await bench({ jobMaxAttempts: 5 });
    let runs = 0;
    const { calls, handlers } = scripted([async () => "retry"], async () => {
      runs++;
      if (runs === 1) throw new XiboUnavailableError("Xibo est injoignable.");
      return { status: "succeeded" };
    });
    const id = await abandonedJob();
    await runNextJob(b!.deps, handlers);
    expect(await row(id)).toMatchObject({ status: "pending", resultUncertain: false });
    await runNextJob(b!.deps, handlers);
    expect(await row(id)).toMatchObject({ status: "succeeded" });
    expect(calls).toEqual({ verify: 1, run: 2 });
  });
});

describe("QA T146 — « on peut refaire » conclu mais pas enregistré", () => {
  it("l'écriture de result_uncertain = false échoue (base) : l'incertitude reste gardée, l'action n'est pas lancée", async () => {
    await bench({ jobMaxAttempts: 3 });
    await b!.handle.db.execute(sql.raw(`
      CREATE OR REPLACE FUNCTION qa_t146_retry() RETURNS trigger AS $$
      BEGIN
        IF OLD.result_uncertain AND NOT NEW.result_uncertain AND NEW.status = 'running' THEN
          RAISE EXCEPTION 'panne simulée de la base';
        END IF;
        RETURN NEW;
      END $$ LANGUAGE plpgsql`));
    await b!.handle.db.execute(
      sql`CREATE TRIGGER qa_t146_retry BEFORE UPDATE ON jobs FOR EACH ROW EXECUTE FUNCTION qa_t146_retry()`,
    );
    const { calls, handlers } = scripted([async () => "retry"]);
    const id = await abandonedJob();
    await runNextJob(b!.deps, handlers);
    expect(await row(id)).toMatchObject({ status: "pending", resultUncertain: true, error: INTERNAL_ERROR_RETRY });
    expect(calls.run).toBe(0);
    await runNextJob(b!.deps, handlers);
    const final = await row(id);
    expect(final).toMatchObject({ status: "failed", resultUncertain: true, error: INTERNAL_ERROR_FINAL });
    expect(calls).toEqual({ verify: 2, run: 0 });
    const [alert] = await jobAlerts(id);
    expect(alert!.message.endsWith(SUFFIX)).toBe(true);
    // Détail de l'erreur de la base tel que le donne drizzle (« Failed query… »), suivi du suffixe.
    expect(alert!.message).toContain("Failed query");
  });
});

describe("QA T146 — alerte : texte exact, ce que voient l'équipe, le commerçant et un autre client", () => {
  it("échec interne avec incertitude gardée : texte exact pour l'équipe, rien de technique pour A, rien du tout pour B", async () => {
    await bench();
    const { handlers } = scripted([throwing(() => new Error("vérification impossible"))]);
    const id = await abandonedJob();
    for (let i = 0; i < 4; i++) await runNextJob(b!.deps, handlers);

    const team = (await data.alerts.listForTeam(b!.ctx.admin)).filter((a) => a.targetId === id);
    expect(team).toHaveLength(1);
    expect(team[0]!.message).toBe(
      `[tâche ${id}] Tâche « ${jobTypeLabel("publish")} » en échec sur une erreur interne de l'application\u00a0: Error: vérification impossible (résultat incertain\u00a0: vérifier dans Xibo)`,
    );
    // Une seule insécable avant chaque deux-points, aucune espace ordinaire à leur place.
    expect(team[0]!.message).not.toContain(" :");
    expect(team[0]!.message.match(/\u00a0:/g)).toHaveLength(2);
    expect(team[0]).toMatchObject({ type: JOB_FAILED_ALERT, level: "critical", details: { internal: true, jobId: id } });

    // Le commerçant A : l'alerte sans son texte technique ; la tâche avec le message générique, sans « incertain ».
    const seenByA = await data.alerts.list(b!.ctx.a);
    expect(seenByA.map((a) => a.id)).toEqual([team[0]!.id]);
    expect(JSON.stringify(seenByA)).not.toMatch(/incertain|Xibo|vérification impossible/);
    const jobForA = await data.jobs.get(b!.ctx.a, id);
    expect(jobForA.error).toBe(INTERNAL_ERROR_FINAL);
    expect(jobForA.error).toBe("Erreur interne\u00a0: l'équipe Tevee a été alertée.");

    // Un autre client : ni la tâche, ni l'alerte.
    expect(await data.alerts.list(b!.ctx.b)).toHaveLength(0);
    await expect(data.alerts.get(b!.ctx.b, team[0]!.id)).rejects.toThrow();
    await expect(data.jobs.get(b!.ctx.b, id)).rejects.toThrow();
    expect((await data.jobs.list(b!.ctx.b)).map((j) => j.id)).not.toContain(id);
  });

  it("deux tâches incertaines (createdAt distincts), seule la première a une vérification en panne : chacune son sort, une seule alerte", async () => {
    await bench({ jobMaxAttempts: 2 });
    const first = await abandonedJob(new Date(Date.now() - 20_000));
    const second = await abandonedJob(new Date(Date.now() - 10_000));
    let runs = 0;
    const handlers: JobHandlers = {
      publish: {
        verifyUncertain: async (r) => {
          if (r.job.id === first) throw new Error("panne de la première");
          return "retry";
        },
        run: async () => {
          runs++;
          return { status: "succeeded" };
        },
      },
    };
    await runNextJob(b!.deps, handlers);
    await runNextJob(b!.deps, handlers);
    expect(await row(first)).toMatchObject({ status: "failed", resultUncertain: true });
    expect(await row(second)).toMatchObject({ status: "succeeded", resultUncertain: false });
    expect(runs).toBe(1);
    expect((await jobAlerts(first))[0]!.message).toBe(internalAlert(first, `Error: panne de la première${SUFFIX}`));
    expect(await jobAlerts(second)).toHaveLength(0);
  });
});

// --- Parcours réel de publication contre le Xibo simulé ----------------------

async function runUntilDone(handlers: JobHandlers, jobId: string, maxRuns = 15) {
  for (let i = 0; i < maxRuns; i++) {
    const current = await row(jobId);
    if (current.status === "succeeded" || current.status === "failed") return current;
    if (current.status === "waiting") {
      await b!.handle.db.update(jobs).set({ runAfter: past() }).where(eq(jobs.id, jobId));
    }
    if (!(await runNextJob(b!.deps, handlers))) break;
  }
  return row(jobId);
}

async function makeMedia(clientId: string, name: string) {
  const s = b!.mock.state;
  const xiboMediaId = nextId(s, "media");
  s.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: `tevee-media-${name}`,
    mediaType: "image",
    storedAs: `${xiboMediaId}.bin`,
    fileName: name,
    fileSize: 10,
    duration: 10,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: "image/png",
    bytes: new Uint8Array([1]),
  });
  const [r] = await b!.handle.db
    .insert(media)
    .values({ clientId, name, type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId })
    .returning();
  return r!;
}

async function prepareScreen1() {
  await b!.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, b!.ids.screen1));
  const { job: j } = await assignScreen(b!.ctx.admin, b!.ids.screen1, b!.ids.A, "Vitrine", {
    data,
    storageDir: b!.deps.config.storageDir,
  });
  expect((await runUntilDone(JOB_HANDLERS, j.id)).status).toBe("succeeded");
  return (await b!.handle.db.select().from(screens).where(eq(screens.id, b!.ids.screen1)))[0]!;
}

describe("QA T146 — parcours réel : publication au résultat incertain, Xibo en panne pendant la vérification", () => {
  it("widget créé mais réponse perdue, vérification en 500 puis coupure réseau, Xibo revenu : publiée, sans doublon dans Xibo", async () => {
    await bench({ publishDownloadTimeoutMs: 400, publishPollMs: 20, screenshotWaitMs: 300, jobMaxAttempts: 6 });
    const s1 = await prepareScreen1();
    const playlistId = s1.xiboPlaylistId!;
    const a = await makeMedia(b!.ids.A, "a.png");
    await addScreenItem(b!.ctx.a, s1.id, { mediaId: a.id }, data);
    const first = await requestPublish(b!.ctx.a, s1.id, data);
    expect((await runUntilDone(JOB_HANDLERS, first.job.id)).status).toBe("succeeded");
    const counts = () => ({
      playlists: b!.mock.state.playlists.size,
      layouts: b!.mock.state.layouts.size,
      events: b!.mock.state.events.size,
      campaigns: b!.mock.state.campaigns.size,
    });
    const before = counts();
    const widgetsOf = () => [...b!.mock.state.widgets.values()].filter((w) => w.playlistId === playlistId);
    expect(widgetsOf()).toHaveLength(1);

    // Vraie vérification du handler de publication, précédée d'une lecture dans Xibo (comme le ferait une vraie vérification).
    const real = JOB_HANDLERS.publish!;
    const calls = { verify: 0, run: 0 };
    const handlers: JobHandlers = {
      ...JOB_HANDLERS,
      publish: {
        verifyUncertain: async (r) => {
          calls.verify++;
          await b!.xibo.listPlaylists({ playlistId });
          return real.verifyUncertain!(r);
        },
        run: async (r) => {
          calls.run++;
          return real.run(r);
        },
      },
    };

    const bItem = await makeMedia(b!.ids.A, "b.png");
    await addScreenItem(b!.ctx.a, s1.id, { mediaId: bItem.id }, data);
    const { job } = await requestPublish(b!.ctx.a, s1.id, data);
    // Xibo crée le widget puis la réponse se perd (500 après l'action).
    b!.mock.control({ type: "http", path: "/api/playlist/library/assign/*", method: "POST", status: 500, afterHandler: true, times: 1 });
    await runNextJob(b!.deps, handlers);
    expect(await row(job.id)).toMatchObject({ status: "pending", resultUncertain: true });
    expect(widgetsOf()).toHaveLength(2);
    expect(calls).toEqual({ verify: 0, run: 1 });

    // Reprise : la vérification tombe sur un Xibo en 500, puis sur une coupure réseau.
    const writesSince = (from: number) =>
      b!.mock
        .requests()
        .slice(from)
        .filter((r) => r.method !== "GET" && r.path !== "/api/authorize/access_token");
    b!.mock.control({ type: "http", path: "/api/playlist", method: "GET", status: 500, times: 1 });
    let mark = b!.mock.requests().length;
    await runNextJob(b!.deps, handlers);
    expect(await row(job.id)).toMatchObject({ status: "pending", resultUncertain: true });
    expect(writesSince(mark)).toEqual([]);

    b!.mock.control({ type: "http", path: "/api/playlist", method: "GET", network: true, times: 1 });
    mark = b!.mock.requests().length;
    await runNextJob(b!.deps, handlers);
    expect(await row(job.id)).toMatchObject({ status: "pending", resultUncertain: true });
    expect(writesSince(mark)).toEqual([]);
    expect(calls).toEqual({ verify: 2, run: 1 });

    // Ce que voit le commerçant pendant ce temps : une publication en cours, sans mot technique.
    const stateA = await getPublicationState(b!.ctx.a, s1.id, data);
    expect(stateA.status).toBe("in_progress");
    expect(JSON.stringify(stateA)).not.toMatch(/incertain|xibo|widget|playlist/i);
    await expect(getPublicationState(b!.ctx.b, s1.id, data)).rejects.toThrow();

    // Xibo revenu : vérification, puis publication menée au bout, sans doublon.
    b!.mock.clearFaults();
    const done = await runUntilDone(handlers, job.id);
    expect(done).toMatchObject({ status: "succeeded", resultUncertain: false });
    expect(calls.verify).toBe(3);
    const widgets = widgetsOf();
    expect(widgets).toHaveLength(2);
    expect(widgets.map((w) => w.mediaIds).sort()).toEqual([[a.xiboMediaId], [bItem.xiboMediaId]].sort());
    expect(counts()).toEqual(before);
    expect((await getPublicationState(b!.ctx.a, s1.id, data)).status).toBe("succeeded");
    expect(await jobAlerts(job.id)).toHaveLength(0);
  });

  it("vérification toujours en panne jusqu'au plafond : publication en échec, incertaine, aucune écriture dans Xibo après la perte de réponse", async () => {
    await bench({ publishDownloadTimeoutMs: 400, publishPollMs: 20, screenshotWaitMs: 300 });
    const s1 = await prepareScreen1();
    const playlistId = s1.xiboPlaylistId!;
    const a = await makeMedia(b!.ids.A, "a.png");
    await addScreenItem(b!.ctx.a, s1.id, { mediaId: a.id }, data);
    const real = JOB_HANDLERS.publish!;
    const handlers: JobHandlers = {
      ...JOB_HANDLERS,
      publish: {
        verifyUncertain: async (r) => {
          await b!.xibo.listPlaylists({ playlistId });
          return real.verifyUncertain!(r);
        },
        run: (r) => real.run(r),
      },
    };
    const { job } = await requestPublish(b!.ctx.a, s1.id, data);
    b!.mock.control({ type: "http", path: "/api/playlist/library/assign/*", method: "POST", status: 500, afterHandler: true, times: 1 });
    await runNextJob(b!.deps, handlers);
    expect(await row(job.id)).toMatchObject({ status: "pending", resultUncertain: true });
    const widgets = [...b!.mock.state.widgets.values()].filter((w) => w.playlistId === playlistId).length;

    b!.mock.control({ type: "http", path: "/api/playlist", method: "GET", status: 503 });
    const mark = b!.mock.requests().length;
    for (let i = 0; i < 4; i++) await runNextJob(b!.deps, handlers);
    const final = await row(job.id);
    expect(final).toMatchObject({ status: "failed", resultUncertain: true, attempts: b!.deps.config.jobMaxAttempts });
    expect(
      b!.mock
        .requests()
        .slice(mark)
        .filter((r) => r.method !== "GET" && r.path !== "/api/authorize/access_token"),
    ).toEqual([]);
    expect([...b!.mock.state.widgets.values()].filter((w) => w.playlistId === playlistId)).toHaveLength(widgets);

    // Le commerçant voit un échec, sans jargon ; un autre client ne voit rien.
    const stateA = await getPublicationState(b!.ctx.a, s1.id, data);
    expect(stateA.status).toBe("failed");
    expect(stateA.message ?? "").not.toMatch(/incertain|xibo|widget|playlist|\b50\d\b/i);
    await expect(getPublicationState(b!.ctx.b, s1.id, data)).rejects.toThrow();
    expect((await data.alerts.list(b!.ctx.b)).map((x) => x.targetId)).not.toContain(job.id);
  });
});
