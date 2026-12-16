// QA T58a, tour 3 : la marque « liste dans Xibo » (publishSent) face aux arrêts
// nets du worker, aux envois à moitié faits et aux désactivations. Règle vérifiée
// partout : « Publié » seulement si la playlist Xibo est la liste demandée.
// Vrai worker à deux files, Xibo simulé, faux ffmpeg. Aucune date fixe.
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { setClientActive } from "@/server/admin/management";
import { createDataAccess, ValidationError, type DataAccess } from "@/server/auth";
import { jobs, media, screens } from "@/server/db/schema";
import { mediaFilePath, xiboLoopMediaName, xiboMediaName } from "@/server/media/paths";
import { MAGIC } from "@/server/media/test-samples";
import type { MediaTools } from "@/server/media/tools";
import { addScreenItem, discardScreenChanges, getPublicationState, getScreenContent, removeScreenItem, requestPublish } from "@/server/publish";
import { assignScreen } from "@/server/screens/assignment";
import { JOB_HANDLERS } from "./jobs/handlers";
import { createPublishHandler } from "./jobs/publish";
import { queueCondition, type JobQueue } from "./jobs/queues";
import { runNextJob, type JobHandlers } from "./jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const SOURCE_S = 2;
const REPEATS = 5;

let b: Bench;
let data: DataAccess;
let dir: string;
let handlers: JobHandlers;
let offset = 0;
/** Appelé au début de chaque fabrication (file vidéo). */
let duringBuild: () => Promise<unknown>;

beforeEach(async () => {
  offset = 0;
  b = await createBench({ publishPollMs: 10, publishRecheckMs: 10, offlineAfterMinutes: 7 * 24 * 60 });
  data = createDataAccess(b.handle.db);
  dir = await mkdtemp(path.join(tmpdir(), "tevee-t58a-qa3-"));
  const loop = await fakeTools();
  duringBuild = async () => undefined;
  afterRun = async () => undefined;
  handlers = {
    ...JOB_HANDLERS,
    publish: createPublishHandler({
      tools: async () => {
        await duringBuild();
        return loop;
      },
      limits: { targetSeconds: SOURCE_S * REPEATS, maxBytes: 50_000_000, maxSourceSeconds: 300 },
    }),
  };
});
afterEach(async () => {
  await b?.close();
  await rm(dir, { recursive: true, force: true });
});
afterAll(closeSharedDatabase);

/** Faux ffmpeg (note son lancement, échoue si le fichier `echec` existe) et faux ffprobe. */
async function fakeTools(): Promise<MediaTools> {
  const script = async (name: string, body: string) => {
    const file = path.join(dir, name);
    await writeFile(file, `#!/bin/sh\n${body}\n`, "utf8");
    await chmod(file, 0o755);
    return file;
  };
  const ffmpeg = await script("ffmpeg", `for out; do :; done\nprintf video > "$out"\necho "$out" >> '${dir}/lancements'\n[ ! -f '${dir}/echec' ]`);
  const ffprobe = await script(
    "ffprobe",
    `echo '{"streams":[{"codec_type":"video","codec_name":"mpeg4","width":64,"height":48}],"format":{"duration":"${SOURCE_S * REPEATS}"}}'`,
  );
  return { ffmpeg, ffprobe, canEncodeH264: true };
}

/** Appelé après chaque tâche exécutée. */
let afterRun: () => Promise<unknown>;
async function run(queue: JobQueue) {
  const ran = await runNextJob(b.deps, handlers, { queue });
  if (ran) await afterRun();
  return ran;
}
/** Les deux files jusqu'à ce qu'il ne reste rien à faire tout de suite. */
async function drain(maxRuns = 40) {
  for (let i = 0; i < maxRuns; i++) if (!(await run("video")) && !(await run("general"))) return;
  throw new Error("Les deux files ne se vident pas.");
}
/** Laisse passer le délai de reprise d'une tâche en attente, puis vide les files. */
async function recheck() {
  b.shift((offset += b.deps.config.waitingRecheckMs + 1_000));
  await drain();
}
const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const setActive = (active: boolean) => setClientActive(b.ctx.admin, b.ids.A, active, { data, now: b.deps.now() });
const online = () => b.mock.control({ type: "displayOnline", displayId: 1 });
const offline = () => b.mock.control({ type: "displayOffline", displayId: 1 });
const state = () => getPublicationState(b.ctx.a, b.ids.screen1, data);
const widgets = async () => {
  const [screen] = await b.handle.db.select().from(screens).where(eq(screens.id, b.ids.screen1));
  return [...b.mock.state.widgets.values()].filter((w) => w.playlistId === screen!.xiboPlaylistId)
    .sort((x, y) => x.displayOrder - y.displayOrder)
    .map((w) => w.mediaIds[0]!);
};
const loopOf = (id: string) => [...b.mock.state.media.values()].find((m) => m.name === xiboLoopMediaName(id))?.mediaId;

async function makeVideo() {
  const [row] = await b.handle.db
    .insert(media)
    .values({ clientId: b.ids.A, name: "Ambiance", type: "video", sizeBytes: 12_000, mimeType: "video/mp4", durationMs: SOURCE_S * 1000 })
    .returning();
  const file = path.join(b.deps.config.storageDir, mediaFilePath(row!)!);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, MAGIC.mp4());
  const xiboMediaId = nextId(b.mock.state, "media");
  b.mock.state.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name: xiboMediaName(row!.id),
    mediaType: "video",
    storedAs: `${xiboMediaId}.bin`,
    fileName: "x",
    fileSize: 12_000,
    duration: SOURCE_S,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: "video/mp4",
    bytes: new Uint8Array([1]),
    released: 1,
  });
  await b.handle.db.update(media).set({ xiboMediaId }).where(eq(media.id, row!.id));
  return { id: row!.id, xiboMediaId };
}

async function makeImage() {
  const { id, xiboMediaId } = await makeVideo();
  await b.handle.db.update(media).set({ type: "image", mimeType: "image/png", durationMs: null }).where(eq(media.id, id));
  Object.assign(b.mock.state.media.get(xiboMediaId)!, { mediaType: "image", contentType: "image/png" });
  return { id, xiboMediaId };
}
type Made = { id: string; xiboMediaId: number };

/** Les deux files où la tâche pourrait être prise : toujours exactement une. */
async function queuesOf(id: string) {
  const found: JobQueue[] = [];
  for (const queue of ["general", "video"] as const) {
    const rows = await b.handle.db.select({ id: jobs.id }).from(jobs).where(and(eq(jobs.id, id), queueCondition(queue)));
    if (rows.length > 0) found.push(queue);
  }
  return found;
}
const later = () => b.shift((offset += b.deps.config.waitingRecheckMs + 1_000));
const pending = async () => (await getScreenContent(b.ctx.a, b.ids.screen1, data)).pendingChanges;
const items = () => data.screenItems.list(b.ctx.a, b.ids.screen1);
const publish = async () => (await requestPublish(b.ctx.a, b.ids.screen1, data)).job.id;
/** Remplace toute la liste de l'écran (pas encore demandée). */
async function setList(list: readonly Made[]) {
  for (const item of await items()) await removeScreenItem(b.ctx.a, item.id, data);
  for (const m of list) await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: m.id }, data);
}
async function assignedScreen() {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, b.ids.screen1));
  await assignScreen(b.ctx.admin, b.ids.screen1, b.ids.A, "Vitrine", { data, storageDir: b.deps.config.storageDir });
  await drain();
}
/** Liste de départ publiée, écran hors ligne : la publication attend l'écran. */
async function waitingWith(list: readonly Made[]) {
  await assignedScreen();
  await setList(list);
  offline();
  const jobId = await publish();
  await drain();
  expect(await job(jobId)).toMatchObject({ status: "waiting" });
  return jobId;
}
/** Playlist Xibo attendue pour une liste (seule une vidéo unique peut avoir sa version longue). */
const matches = (inXibo: number[], list: readonly Made[]) =>
  inXibo.length === list.length &&
  list.every((m, i) => inXibo[i] === m.xiboMediaId || (list.length === 1 && loopOf(m.id) !== undefined && inXibo[i] === loopOf(m.id)));

type Write = "deleteWidget" | "assignMediaToPlaylist" | "orderPlaylist" | "collectNow";
/**
 * Worker arrêté net (comme un kill) pendant une reprise, pile avant ou après
 * l'effet de cet appel dans Xibo : rien d'autre n'est écrit en base par lui,
 * la tâche reste « en cours » et son bail finit par expirer.
 */
async function killedAt(method: Write, when: "avant" | "après", jobId: string) {
  const original = (b.deps.xibo[method] as (...args: unknown[]) => Promise<unknown>).bind(b.deps.xibo);
  let reached = () => {};
  const stuck = new Promise<void>((resolve) => (reached = resolve));
  const spy = vi.spyOn(b.deps.xibo, method as "collectNow").mockImplementation((async (...args: unknown[]) => {
    if (when === "après") await original(...args);
    reached();
    return new Promise(() => undefined);
  }) as never);
  later();
  const ended = run("general").then(() => "la tâche s'est terminée sans passer par là");
  expect(await Promise.race([stuck.then(() => "arrêtée"), ended])).toBe("arrêtée");
  spy.mockRestore();
  expect(await job(jobId)).toMatchObject({ status: "running" });
  await b.handle.db.update(jobs).set({ runAfter: new Date(b.deps.now().getTime() - 1_000) }).where(eq(jobs.id, jobId));
}

describe("QA3 T58a : première publication sans version longue, puis une vidéo seule sans « Publier »", () => {
  const START = {
    "une image": async () => [await makeImage()],
    "image + vidéo": async () => [await makeImage(), await makeVideo()],
    "deux vidéos": async () => [await makeVideo(), await makeVideo()],
  };
  it.each(
    (Object.keys(START) as (keyof typeof START)[]).flatMap((kind) =>
      (["avant la reprise", "pendant la fabrication"] as const).map((when) => [kind, when] as const),
    ),
  )("%s, client désactivé %s : « hors ligne » puis « Publié » pour la liste demandée ; la vidéo reste « pas encore publiée »", async (kind, when) => {
    const first = await START[kind]();
    const jobId = await waitingWith(first);
    const video = await makeVideo();
    await setList([video]);
    if (when === "avant la reprise") await setActive(false);
    else duringBuild = () => setActive(false);
    await recheck();
    duringBuild = async () => undefined;
    expect(await queuesOf(jobId)).toEqual(["general"]);
    expect(await state()).toMatchObject({ status: "waiting", messageRef: { key: "publication.waitingOffline" } });
    expect(matches(await widgets(), first)).toBe(true);
    online();
    await recheck();
    expect(await state()).toMatchObject({ status: "succeeded" });
    expect(matches(await widgets(), first)).toBe(true);
    expect(await pending()).toBeGreaterThan(0);

    await setActive(true);
    await drain();
    await publish();
    await recheck();
    expect(await state()).toMatchObject({ status: "succeeded" });
    expect(await widgets()).toEqual([loopOf(video.id)]);
    expect(await pending()).toBe(0);
  });

  it("même départ, mais « Publier » cliqué pour la vidéo avant la désactivation : échec dit, jamais « Publié »", async () => {
    const first = [await makeImage(), await makeVideo()];
    const jobId = await waitingWith(first);
    await setList([await makeVideo()]);
    expect(await publish()).toBe(jobId);
    await setActive(false);
    online();
    await recheck();
    await recheck();
    expect(await state()).toMatchObject({ status: "failed", canRetry: true });
    expect(matches(await widgets(), first)).toBe(true);
  });

  it("client ACTIF : la vidéo remplacée sans « Publier » part à la reprise comme d'habitude, une seule file à la fois", async () => {
    const jobId = await waitingWith([await makeImage(), await makeVideo()]);
    const video = await makeVideo();
    await setList([video]);
    later();
    for (let i = 0; i < 12; i++) {
      expect(await queuesOf(jobId)).toHaveLength(1);
      if (!(await run("video")) && !(await run("general"))) break;
    }
    expect(await widgets()).toEqual([loopOf(video.id)]);
    online();
    await recheck();
    expect(await state()).toMatchObject({ status: "succeeded" });
    expect(await pending()).toBe(0);
  });
});

describe("QA3 T58a : worker arrêté net au milieu d'un envoi (marque effacée, pas encore réécrite)", () => {
  const POINTS: [Write, "avant" | "après"][] = [
    ["deleteWidget", "avant"],
    ["deleteWidget", "après"],
    ["assignMediaToPlaylist", "après"],
    ["collectNow", "après"],
  ];
  const cases = POINTS.flatMap(([m, w]) => ([true, false] as const).map((loop) => [m, w, loop] as const));

  it.each(cases)("%s (%s), départ avec version longue : %s ; modification annulée puis client désactivé : jamais « Publié » si la playlist n'est pas la liste demandée", async (method, when, loop) => {
    const first = loop ? [await makeVideo()] : [await makeImage(), await makeVideo()];
    const jobId = await waitingWith(first);
    await setList([await makeImage(), await makeImage()]);
    await publish();
    online();
    await killedAt(method, when, jobId);
    expect((await job(jobId)).payload).not.toHaveProperty("publishSent");
    await discardScreenChanges(b.ctx.a, b.ids.screen1, data);
    await publish();
    await setActive(false);
    for (const active of [false, true]) {
      await setActive(active);
      await drain();
      await recheck();
      const s = await state();
      if (s.status === "succeeded") expect(matches(await widgets(), first)).toBe(true);
      else expect(s).toMatchObject({ status: "failed", canRetry: true });
    }
    await publish();
    await recheck();
    expect(await state()).toMatchObject({ status: "succeeded" });
    expect(matches(await widgets(), first)).toBe(true);
    expect(await pending()).toBe(0);
  });

  it.each(POINTS)("client ACTIF, %s (%s) : la reprise finit l'envoi sans doublon et dit « Publié »", async (method, when) => {
    const jobId = await waitingWith([await makeVideo()]);
    const wanted = [await makeImage(), await makeImage()];
    await setList(wanted);
    await publish();
    online();
    await killedAt(method, when, jobId);
    await drain();
    await recheck();
    expect(await job(jobId)).toMatchObject({ status: "succeeded" });
    expect(await widgets()).toEqual(wanted.map((m) => m.xiboMediaId));
    expect(await pending()).toBe(0);
  });
});

describe("QA3 T58a : playlist à moitié modifiée, puis Xibo en panne, puis client désactivé", () => {
  it.each([
    ["version longue au départ", "puis une vidéo seule", true],
    ["version longue au départ", "puis deux images", true],
    ["deux éléments au départ", "puis une vidéo seule", false],
    ["deux éléments au départ", "puis deux images", false],
  ] as const)("%s, %s : pas de faux « Publié » ; republier après la réactivation répare tout", async (_from, to, loop) => {
    const first = loop ? [await makeVideo()] : [await makeImage(), await makeVideo()];
    const jobId = await waitingWith(first);
    const half = [await makeImage(), await makeVideo(), await makeImage()];
    await setList(half);
    await publish();
    online();
    // Les retraits passent, le premier ajout et tout le reste échouent.
    const spy = vi.spyOn(b.deps.xibo, "assignMediaToPlaylist").mockImplementation(async (...args) => {
      b.mock.control({ type: "http", path: "/api/*", status: 500, times: 1_000 });
      spy.mockRestore();
      return b.deps.xibo.assignMediaToPlaylist(...args);
    });
    later();
    expect(await run("general")).toBe(true);
    expect(await job(jobId)).toMatchObject({ status: "pending" });
    expect((await job(jobId)).payload).not.toHaveProperty("publishSent");
    expect(await widgets()).toEqual([]);

    const last = to === "puis une vidéo seule" ? [await makeVideo()] : [await makeImage(), await makeImage()];
    await setList(last);
    await setActive(false);
    await recheck();
    b.mock.clearFaults();
    for (const active of [false, true]) {
      await setActive(active);
      await recheck();
      await recheck();
      if ((await state()).status === "succeeded") {
        expect(matches(await widgets(), last)).toBe(true);
        expect(await pending()).toBe(0);
      }
    }
    await publish();
    await recheck();
    await recheck();
    expect(await state()).toMatchObject({ status: "succeeded" });
    expect(matches(await widgets(), last)).toBe(true);
  });
});

describe("QA3 T58a : la remise en service d'un écran vide sa playlist des éléments retirés sans « Publier »", () => {
  it.each(["version longue", "image"])("au départ, %s ; vidéo remplacée sans « Publier », client désactivé, réactivé, puis désactivé avant la reprise, écran revenu : pas de « Publié » si la playlist Xibo est vide", async (kind) => {
    const first = [kind === "image" ? await makeImage() : await makeVideo()];
    const jobId = await waitingWith(first);
    await setList([await makeVideo()]);
    await setActive(false);
    await drain();
    await setActive(true);
    await drain();
    expect(await job(jobId)).toMatchObject({ status: "waiting" });
    await setActive(false);
    await drain();
    online();
    await recheck();
    const lie = (await state()).status === "succeeded" && !matches(await widgets(), first);
    expect(lie ? `« Publié », playlist Xibo = [${(await widgets()).join(", ")}]` : "pas de mensonge").toBe("pas de mensonge");
  });

  // Défaut ANCIEN (déjà sur develop, sans rapport avec la marque) : prepare_screen
  // retire les widgets des éléments absents du brouillon. À passer en `it` une fois corrigé.
  it.fails("publication FINIE, image remplacée sans « Publier », client désactivé puis réactivé : l'écran retrouve ce qui était publié", async () => {
    const first = [await makeImage()];
    await waitingWith(first);
    online();
    await recheck();
    await setList([await makeVideo()]);
    await setActive(false);
    await drain();
    await setActive(true);
    await drain();
    expect(await widgets()).toEqual([first[0]!.xiboMediaId]);
  });
});

/** Suite d'actions tirée au hasard, mais toujours la même pour une graine donnée. */
function randomFrom(seed: number) {
  let s = seed;
  return (n: number) => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
}
const SEEDS = Array.from({ length: Number(process.env.QA3_GRAINES ?? 6) }, (_, i) => i + 1 + Number(process.env.QA3_DEPART ?? 0));

describe("QA3 T58a : suites d'actions au hasard (graines fixes)", () => {
  it.each(SEEDS)("graine %i : « Publié » seulement pour la liste demandée (ou une modification faite depuis), toujours une seule file, et tout se répare à la fin", async (seed) => {
    const pick = randomFrom(seed);
    await assignedScreen();
    const pool = [await makeVideo(), await makeVideo(), await makeImage(), await makeImage()];
    const made = new Map(pool.map((m) => [m.id, m]));
    const listed = async () => (await items()).map((i) => made.get(i.mediaId)!);
    /** Listes qu'on a le droit de dire publiées : la dernière demandée, ou une modification faite depuis. */
    let allowed: Made[][] = [];
    const trace: string[] = [];
    const key = (list: readonly Made[]) => list.map((m) => m.id).join(",");
    const ACTIONS: Record<string, () => Promise<unknown> | void> = {
      "liste d'un élément": () => setList([pool[pick(4)]!]),
      "liste de deux éléments": async () => {
        const i = pick(4);
        await setList([pool[i]!, pool[(i + 1 + pick(3)) % 4]!]);
      },
      annuler: () => discardScreenChanges(b.ctx.a, b.ids.screen1, data),
      publier: async () => {
        if ((await items()).length === 0) await setList([pool[0]!]);
        try {
          await publish();
          allowed = [];
        } catch (error) {
          // Écran en cours d'arrêt ou de remise en service : refus lisible, rien n'est demandé.
          if (!(error instanceof ValidationError)) throw error;
          trace.push("(refusé)");
        }
      },
      désactiver: () => setActive(false),
      réactiver: () => setActive(true),
      "en ligne": online,
      "hors ligne": offline,
      "panne au milieu": () =>
        b.mock.control({ type: "http", path: "/api/*", status: 500, skip: pick(12), times: 1 + pick(6) }),
      "fin de panne": () => b.mock.clearFaults(),
      "ffmpeg en échec": () => writeFile(path.join(dir, "echec"), ""),
      "ffmpeg réparé": () => rm(path.join(dir, "echec"), { force: true }),
      "une seule tâche": async () => {
        later();
        await run(pick(2) === 0 ? "general" : "video");
      },
      reprise: recheck,
      "reprise ": recheck,
      "reprise  ": recheck,
    };
    const names = Object.keys(ACTIONS);
    // Vérifié juste après la tâche qui termine une publication : une remise en
    // service de l'écran peut ensuite vider sa playlist (défaut ancien, voir plus bas).
    const finished = new Set<string>();
    afterRun = async () => {
      const [latest] = await data.jobs.latestPerScreen(b.ctx.a, "publish", [b.ids.screen1]);
      if (latest && ["pending", "waiting"].includes(latest.status)) {
        // Une tâche « à faire » est prise par une file et une seule.
        expect(await queuesOf(latest.id), trace.join(" > ")).toHaveLength(1);
      }
      if (latest?.status !== "succeeded" || finished.has(latest.id)) return;
      finished.add(latest.id);
      const [screen] = await b.handle.db.select().from(screens).where(eq(screens.id, b.ids.screen1));
      const published = (screen!.publishedItems ?? []).map((i) => made.get(i.mediaId)!);
      const inXibo = await widgets();
      expect({ ok: matches(inXibo, published), inXibo }, `Xibo ≠ publié : ${trace.join(" > ")}`).toMatchObject({ ok: true });
      expect(allowed.map(key), `publié ≠ demandé : ${trace.join(" > ")}`).toContain(key(published));
    };
    await ACTIONS["publier"]!();
    allowed.push(await listed());
    for (let i = 0; i < 30; i++) {
      const name = names[pick(names.length)]!;
      trace.push(name.trim());
      await ACTIONS[name]!();
      allowed.push(await listed());
    }
    b.mock.clearFaults();
    await rm(path.join(dir, "echec"), { force: true });
    await setActive(true);
    online();
    if ((await items()).length === 0) await setList([pool[0]!]);
    for (let i = 0; i < 8; i++) await recheck();
    await publish();
    for (let i = 0; i < 3; i++) await recheck();
    expect(await state(), trace.join(" > ")).toMatchObject({ status: "succeeded" });
    expect(matches(await widgets(), await listed()), trace.join(" > ")).toBe(true);
    expect(await pending()).toBe(0);
  });
});
