// T08c : reprises du moteur de publication contre le Xibo simulé — version
// des réglages d'un élément stable après déplacement et publication, raison
// précise d'un refus du worker, étapes remises à zéro, bornes des dates
// (garde), médias lus pour un seul écran, réussite conditionnelle du runner.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, ValidationError, type DataAccess } from "@/server/auth";
import { PERIOD_TOO_EARLY, PERIOD_TOO_LATE } from "@/server/auth/period-limits";
import { jobs, media, screenItems, screens } from "@/server/db/schema";
import {
  addScreenItem,
  getPublicationState,
  getScreenContent,
  reorderScreenItems,
  requestPublish,
  updateScreenItem,
} from "@/server/publish";
import { PUBLISH_MEDIA_DELETING } from "@/server/publish/state";
import { assignScreen } from "@/server/screens/assignment";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob, type JobHandlers } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench({ publishDownloadTimeoutMs: 400, publishPollMs: 20, screenshotWaitMs: 300 });
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

/** Jargon qui ne doit jamais apparaître dans un message pour le commerçant. */
const JARGON = /xibo|widget|playlist|\/api\/|\bHTTP\b|\b(?:500|502|503|404)\b|JobRefusedError/i;

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const screen = async (id: string) => (await b.handle.db.select().from(screens).where(eq(screens.id, id)))[0]!;
const item = async (id: string) => (await b.handle.db.select().from(screenItems).where(eq(screenItems.id, id)))[0]!;

async function runUntilDone(jobId: string, maxRuns = 12) {
  for (let i = 0; i < maxRuns; i++) {
    const current = await job(jobId);
    if (current.status === "succeeded" || current.status === "failed" || current.status === "waiting") return current;
    if (!(await runNextJob(b.deps, JOB_HANDLERS))) break;
  }
  return job(jobId);
}

async function prepareScreen1() {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, b.ids.screen1));
  const { job: j } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", {
    data,
    storageDir: b.deps.config.storageDir,
  });
  expect((await runUntilDone(j.id)).status).toBe("succeeded");
  return screen(b.ids.screen1);
}

async function makeMedia(clientId: string, name: string) {
  const s = b.mock.state;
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
  const [row] = await b.handle.db
    .insert(media)
    .values({ clientId, name, type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId })
    .returning();
  return row!;
}

describe("T08c : version des réglages d'un élément", () => {
  it("déplacement puis vraie publication (widget enregistré) : version inchangée ; durée modifiée : nouvelle version", async () => {
    const s1 = await prepareScreen1();
    const i1 = await addScreenItem(b.ctx.a, s1.id, { mediaId: (await makeMedia(b.ids.A, "a.png")).id }, data);
    const i2 = await addScreenItem(b.ctx.a, s1.id, { mediaId: (await makeMedia(b.ids.A, "b.png")).id }, data);
    const before = (await item(i1.id)).settingsUpdatedAt.getTime();

    await reorderScreenItems(b.ctx.a, s1.id, [i2.id, i1.id], data);
    const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
    expect((await runUntilDone(j.id)).status).toBe("succeeded");
    const after = await item(i1.id);
    expect(after.xiboWidgetId).not.toBeNull();
    expect(after.position).toBe(1);
    expect(after.settingsUpdatedAt.getTime()).toBe(before);
    const content = await getScreenContent(b.ctx.a, s1.id, data);
    expect(content.items.find((i) => i.id === i1.id)!.settingsUpdatedAt.getTime()).toBe(before);

    await new Promise((resolve) => setTimeout(resolve, 5));
    await updateScreenItem(b.ctx.a, i1.id, { durationSeconds: 12 }, data);
    expect((await item(i1.id)).settingsUpdatedAt.getTime()).toBeGreaterThan(before);
  });
});

describe("T08c : raison précise d'un refus du worker", () => {
  it("média passé « en suppression » après la demande : message clair au commerçant, sans jargon", async () => {
    const s1 = await prepareScreen1();
    const promo = await makeMedia(b.ids.A, "Promo d'été");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: promo.id }, data);
    const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
    // La suppression du média démarre entre la demande et le passage du worker.
    await b.handle.db.update(media).set({ deletingAt: new Date() }).where(eq(media.id, promo.id));
    expect((await runUntilDone(j.id)).status).toBe("failed");

    const state = await getPublicationState(b.ctx.a, s1.id, data);
    expect(state.status).toBe("failed");
    expect(state.message).toBe(PUBLISH_MEDIA_DELETING("Promo d'été"));
    expect(state.message).toBe(
      "Le média « Promo d'été » est en cours de suppression\u00a0: retirez-le de la liste puis publiez à nouveau.",
    );
    expect(state.message).not.toContain("n'a pas pu être envoyé");
    expect(state.message).not.toMatch(JARGON);
    // Un autre client ne voit rien de cette publication.
    await expect(getPublicationState(b.ctx.b, s1.id, data)).rejects.toThrow();
  });

  it("erreur technique inconnue de la tâche : jamais montrée (message générique)", async () => {
    const s1 = await prepareScreen1();
    await b.handle.db.insert(jobs).values({
      type: "publish",
      clientId: b.ids.A,
      status: "failed",
      createdByRole: "client",
      payload: { screenId: s1.id },
      steps: [
        { key: "sent", label: "Envoyée au serveur", status: "failed" },
        { key: "downloaded", label: "Téléchargée par l'écran", status: "pending" },
        { key: "confirmed", label: "Affichage confirmé par capture", status: "pending" },
      ],
      // Ressemble au début d'un refus connu, mais n'en est pas un.
      error: "Le média « x » a reçu 500 sur /api/playlist",
      finishedAt: new Date(),
    });
    const state = await getPublicationState(b.ctx.a, s1.id, data);
    expect(state.message).toContain("n'a pas pu être envoyé");
    expect(state.message).not.toMatch(JARGON);
  });
});

describe("T08c : étapes remises à zéro quand la publication repasse « à faire »", () => {
  it("tâche reprogrammée après un essai (étapes cochées ou en échec) : les 3 étapes affichées sont « à faire »", async () => {
    const s1 = await prepareScreen1();
    await addScreenItem(b.ctx.a, s1.id, { mediaId: (await makeMedia(b.ids.A, "a.png")).id }, data);
    const { job: j } = await requestPublish(b.ctx.a, s1.id, data);
    expect((await runUntilDone(j.id)).status).toBe("succeeded");
    // Comme le runner quand une nouvelle demande arrive pendant l'envoi : « à faire », étapes de l'essai précédent.
    await b.handle.db.update(jobs).set({ status: "pending", finishedAt: null }).where(eq(jobs.id, j.id));
    let state = await getPublicationState(b.ctx.a, s1.id, data);
    expect(state.status).toBe("in_progress");
    expect(state.steps.map((s) => s.state)).toEqual(["todo", "todo", "todo"]);
    // Nouvel essai prévu après une panne : l'étape en échec n'est plus montrée non plus.
    await b.handle.db
      .update(jobs)
      .set({
        steps: [
          { key: "sent", label: "Envoyée au serveur", status: "succeeded" },
          { key: "downloaded", label: "Téléchargée par l'écran", status: "failed" },
          { key: "confirmed", label: "Affichage confirmé par capture", status: "pending" },
        ],
      })
      .where(eq(jobs.id, j.id));
    state = await getPublicationState(b.ctx.a, s1.id, data);
    expect(state.steps.map((s) => s.state)).toEqual(["todo", "todo", "todo"]);
    // Le worker reprend la tâche : les étapes repartent de l'étape 1, puis la publication réussit.
    expect((await runUntilDone(j.id)).status).toBe("succeeded");
    state = await getPublicationState(b.ctx.a, s1.id, data);
    expect(state.steps.map((s) => s.state)).toEqual(["done", "done", "done"]);
  });
});

describe("T08c : bornes des dates de période (garde)", () => {
  it("avant le 01/01/2000 00:00 (ex. 01/01/1970 01:00) refusé ; 01/01/2000 00:00 et 31/12/2037 23:59 acceptés ; 01/01/2038 00:00 refusé", async () => {
    const s1 = await prepareScreen1();
    const img = await makeMedia(b.ids.A, "a.png");
    for (const bad of [new Date("1970-01-01T01:00:00+01:00"), new Date("1999-12-31T23:59:59+01:00")]) {
      await expect(addScreenItem(b.ctx.a, s1.id, { mediaId: img.id, fromAt: bad }, data)).rejects.toThrow(PERIOD_TOO_EARLY);
    }
    await expect(
      addScreenItem(b.ctx.a, s1.id, { mediaId: img.id, toAt: new Date("2038-01-01T00:00:00+01:00") }, data),
    ).rejects.toThrow(PERIOD_TOO_LATE);
    await expect(addScreenItem(b.ctx.a, s1.id, { mediaId: img.id, toAt: new Date("2038-01-01T00:00:00+01:00") }, data)).rejects.toBeInstanceOf(
      ValidationError,
    );
    const ok = await addScreenItem(
      b.ctx.a,
      s1.id,
      { mediaId: img.id, fromAt: new Date("2000-01-01T00:00:00+01:00"), toAt: new Date("2037-12-31T23:59:00+01:00") },
      data,
    );
    await expect(updateScreenItem(b.ctx.a, ok.id, { fromAt: new Date(0) }, data)).rejects.toThrow(PERIOD_TOO_EARLY);
    expect((await item(ok.id)).fromAt).toEqual(new Date("2000-01-01T00:00:00+01:00"));
  });
});

describe("T08c : médias lus pour un seul écran", () => {
  it("getScreenContent ne lit que les médias de l'écran ; la liste par identifiants reste limitée au client", async () => {
    const s1 = await prepareScreen1();
    const used = await makeMedia(b.ids.A, "utilisé.png");
    await makeMedia(b.ids.A, "pas sur cet écran.png");
    const otherClient = await makeMedia(b.ids.B, "secret.png");
    await addScreenItem(b.ctx.a, s1.id, { mediaId: used.id }, data);

    const calls: unknown[] = [];
    const spied: DataAccess = {
      ...data,
      media: {
        ...data.media,
        list: (ctx, options) => {
          calls.push(options);
          return data.media.list(ctx, options);
        },
      },
    };
    const content = await getScreenContent(b.ctx.a, s1.id, spied);
    expect(content.items.map((i) => [i.mediaName, i.mediaReady])).toEqual([["utilisé.png", true]]);
    expect(calls).toEqual([{ ids: [used.id] }]);

    // Isolation : un identifiant d'un autre client est ignoré (jamais lu).
    expect((await data.media.list(b.ctx.a, { ids: [used.id, otherClient.id] })).map((m) => m.id)).toEqual([used.id]);
    expect(await data.media.list(b.ctx.b, { ids: [used.id] })).toEqual([]);
    expect(await data.media.list(b.ctx.a, { ids: [] })).toEqual([]);
    expect((await data.media.list(b.ctx.admin, { ids: [used.id, otherClient.id] })).map((m) => m.id).sort()).toEqual(
      [used.id, otherClient.id].sort(),
    );
  });
});

describe("T08c : réussite conditionnelle du runner (onlyIfPayload)", () => {
  async function runWith(payload: Record<string, unknown>, value: unknown) {
    const [row] = await b.handle.db
      .insert(jobs)
      .values({ type: "screenshot", clientId: b.ids.A, status: "pending", createdByRole: "client", payload })
      .returning();
    const handlers: JobHandlers = {
      screenshot: { run: async () => ({ status: "succeeded", onlyIfPayload: { key: "compteur", value, requeueMessage: "Reprise." } }) },
    };
    expect(await runNextJob(b.deps, handlers)).toBe(true);
    const done = await job(row!.id);
    await b.handle.db.delete(jobs).where(eq(jobs.id, row!.id));
    return done;
  }

  it("valeur absente ou identique : réussie ; valeur changée : reprise « à faire » ; JSON null : jamais égal (d'où la règle documentée)", async () => {
    expect((await runWith({ screenId: b.ids.screen1 }, null)).status).toBe("succeeded");
    expect((await runWith({ screenId: b.ids.screen1, compteur: 3 }, 3)).status).toBe("succeeded");
    expect(await runWith({ screenId: b.ids.screen1, compteur: 4 }, 3)).toMatchObject({ status: "pending", error: "Reprise." });
    // Une valeur conditionnelle JSON null ne vaut jamais « inchangé » : la tâche serait reprise sans fin.
    expect((await runWith({ screenId: b.ids.screen1, compteur: null }, null)).status).toBe("pending");
  });
});
