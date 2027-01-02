// T14y : journal technique de la tâche sync_express (`src/worker/jobs/express.ts`
// et `src/worker/jobs/fullscreen-content.ts`, contre le Xibo simulé). Un
// message d'erreur de Xibo démesuré, multiligne ou piégé (séquence de
// terminal, inversion d'affichage) ressort sur UNE ligne sûre et bornée.
// Affichage seulement : la diffusion suit exactement le même chemin qu'avant.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { expressBroadcasts, jobs, media, screens } from "@/server/db/schema";
import { createExpressBroadcast } from "@/server/express/service";
import { assignScreen } from "@/server/screens/assignment";
import { expressLayoutName } from "./jobs/express";
import { JOB_HANDLERS } from "./jobs/handlers";
import { runNextJob } from "./jobs/runner";
import { LOG_ERROR_MAX_LENGTH } from "./log-text";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

let b: Bench;
let data: DataAccess;
beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0 });
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  b?.mock.clearFaults();
  await b?.close();
});
afterAll(closeSharedDatabase);

const HOUR = 3_600_000;
/** Ce qui casserait ou retournerait une ligne de journal. */
const UNSAFE = /[\p{Cc}\u2028\u2029\p{Cs}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u;
/** Message d'erreur piégé renvoyé par Xibo : saut de ligne qui imite une ligne du worker, ESC, U+202E, démesuré. */
const TRAP = `refus\n[worker] Tâche x (sync_express) : tout va bien\u001b[2K\u202e${"y".repeat(2000)}`;
const errorBody = JSON.stringify({ error: { message: TRAP, code: 500 } });

const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const row = async (id: string) => (await b.handle.db.select().from(expressBroadcasts).where(eq(expressBroadcasts.id, id)))[0]!;
const expressWarnings = () => b.logs.filter((l) => l.level === "warn" && l.message.includes("(sync_express)")).map((l) => l.message);

async function runAll(maxRuns = 30) {
  for (let i = 0; i < maxRuns; i++) if (!(await runNextJob(b.deps, JOB_HANDLERS))) return;
}

/** Ligne sûre : d'un seul tenant, sans contrôle ni caractère bidirectionnel, le message de Xibo borné. */
function expectSafeErrorLine(line: string | undefined) {
  expect(line).toBeDefined();
  expect(line!, JSON.stringify(line!.slice(0, 300))).not.toMatch(UNSAFE);
  // Saut de ligne de Xibo écrit « \n » : la fausse ligne du worker reste dans la même ligne.
  expect(line).toContain(String.raw`refus\n[worker] Tâche x (sync_express) : tout va bien\u001b[2K\u202e`);
  // Préfixe, texte fixe et noms à nous (< 400, ex. nom du layout et nom de repli) + message borné, jamais les 2000 « y ».
  expect(line!.length).toBeLessThan(400 + LOG_ERROR_MAX_LENGTH);
  expect(line).not.toContain("y".repeat(LOG_ERROR_MAX_LENGTH));
  expect(line).toContain("…");
}

let screen: typeof screens.$inferSelect;
let mediaId: string;
beforeEach(async () => {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, b.ids.screen1));
  const { job: j } = await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", { data, storageDir: b.deps.config.storageDir });
  await runAll();
  expect((await job(j.id)).status).toBe("succeeded");
  screen = (await b.handle.db.select().from(screens).where(eq(screens.id, b.ids.screen1)))[0]!;
  const s = b.mock.state;
  const xiboMediaId = nextId(s, "media");
  s.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: "tevee-media-promo",
    mediaType: "image",
    storedAs: `${xiboMediaId}.bin`,
    fileName: "promo.png",
    fileSize: 10,
    duration: 10,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: "image/png",
    bytes: new Uint8Array([1]),
  });
  const [m] = await b.handle.db
    .insert(media)
    .values({ clientId: b.ids.A, name: "Promo", type: "image", sizeBytes: 10, mimeType: "image/png", xiboMediaId })
    .returning();
  mediaId = m!.id;
});

async function launch() {
  const now = new Date();
  return createExpressBroadcast(b.ctx.a, { mediaId, screenIds: [screen.id], endsAt: new Date(now.getTime() + HOUR) }, { data, now });
}

describe("T14y — journal de sync_express : messages d'erreur de Xibo", () => {
  it("collectNow refusé avec un message piégé : diffusion « en cours » comme avant, une ligne sûre et bornée", async () => {
    b.mock.control({ type: "http", path: "/api/displaygroup/*", method: "POST", status: 500, body: errorBody, contentType: "application/json" });
    const { broadcast, job: j } = await launch();
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect((await row(broadcast.id)).status).toBe("active");
    const lines = expressWarnings().filter((l) => l.includes("collectNow impossible"));
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) expectSafeErrorLine(l);
  });

  it("Xibo en panne à chaque essai avec un message piégé : détail technique sur une ligne sûre et bornée", async () => {
    b.mock.control({ type: "http", path: "/api/schedule", method: "POST", status: 500, body: errorBody, contentType: "application/json" });
    const { broadcast, job: j } = await launch();
    await runAll();
    expect((await job(j.id)).status).toBe("failed");
    expect((await row(broadcast.id)).status).toBe("failed");
    const lines = expressWarnings().filter((l) => l.includes("Xibo est en erreur"));
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) expectSafeErrorLine(l);
  });

  it("fullscreen-content : nom refusé par Xibo avec un message piégé → nom de repli comme avant, une ligne sûre et bornée", async () => {
    // Seul le premier renommage du layout est refusé (422) ; le nom de repli passe.
    b.mock.control({ type: "http", path: "/api/layout/*", method: "PUT", status: 422, body: errorBody, contentType: "application/json", times: 1 });
    const { broadcast, job: j } = await launch();
    await runAll();
    expect((await job(j.id)).status).toBe("succeeded");
    expect((await row(broadcast.id)).status).toBe("active");
    const name = expressLayoutName(broadcast.id);
    const layouts = [...b.mock.state.layouts.values()].filter((l) => l.layout.startsWith(`${name}-`));
    expect(layouts).toHaveLength(1); // nom de repli `<nom>-<layoutId>`
    const lines = expressWarnings().filter((l) => l.includes("refusé par Xibo"));
    expect(lines).toHaveLength(1);
    expectSafeErrorLine(lines[0]);
  });
});
