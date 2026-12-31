// T194 — QA : cas limites de la lecture stricte des clés de contenu de campagne
// (`xiboMediaOfContentKey`, video-loop.ts) et parcours de bout en bout contre
// le Xibo simulé : une vraie campagne à une seule vidéo, publiée, garde sa
// version longue (la clé fabriquée par le vrai `contentKey` est toujours lue,
// y compris quand seule la clé en base la réclame encore).
// Les caractères piégés sont écrits en échappements \uXXXX (jamais bruts).
// Dates relatives à l'horloge du banc : passe avec TEST_AVANCE_JOURS.
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { nextId } from "../../mock-xibo/state";
import { createDataAccess, type DataAccess } from "@/server/auth";
import { addDays, parisDayOf } from "@/server/campaigns/calendar";
import { createCampaign, type CampaignFormInput } from "@/server/campaigns/service";
import { campaignMedia, campaigns, jobs, media, screens } from "@/server/db/schema";
import { mediaFilePath, xiboLoopMediaName, xiboMediaName } from "@/server/media/paths";
import { HAS_FFMPEG, TEST_FFMPEG } from "@/server/media/test-samples";
import { addScreenItem, requestPublish } from "@/server/publish";
import { assignScreen } from "@/server/screens/assignment";
import { CONTENT_FORMAT, contentKey, createSyncCampaignHandler } from "./jobs/campaign";
import { createSyncExpressHandler } from "./jobs/express";
import { JOB_HANDLERS } from "./jobs/handlers";
import { createPublishHandler } from "./jobs/publish";
import { runNextJob, type JobHandlers } from "./jobs/runner";
import { xiboMediaOfContentKey, type VideoLoopLimits } from "./jobs/video-loop";
import { closeSharedDatabase, createBench, type Bench } from "./test-utils";

const MAX = 2_147_483_647;

describe("T194 QA — formes de clé piégées : aucun média, jamais une partie", () => {
  const trapped: [string, string][] = [
    // Chiffres d'autres écritures (Number() les refuse, une expression \d mal écrite non).
    ["chiffres arabes-indiens", "playlist:\u0661\u0662"],
    ["chiffres arabes-indiens, forme d'avant T22", "\u0661\u0662"],
    ["chiffres persans", "playlist:\u06f1\u06f2"],
    ["chiffres pleine chasse", "playlist:\uff11\uff12"],
    ["chiffres pleine chasse, forme d'avant T22", "\uff11\uff12"],
    ["chiffre mathématique (paire de substitution)", "playlist:\ud835\udfcf"],
    ["chiffre devanagari", "playlist:\u0967"],
    ["moitié de paire de substitution seule", "playlist:\ud800"],
    // Espaces et invisibles (Number() et trim() les acceptent).
    ["espace insécable devant", "playlist:\u00a012"],
    ["espace insécable derrière", "playlist:12\u00a0"],
    ["espace fine insécable", "playlist:\u202f12"],
    ["espace sans chasse", "playlist:\u200b12"],
    ["indicateur d'ordre des octets", "playlist:\ufeff12"],
    ["espace insécable entre deux identifiants", "playlist:1,\u00a02"],
    ["tabulation", "playlist:\t12"],
    // Retours à la ligne (une expression en mode multiligne ou un $ laxiste les laisserait passer).
    ["retour à la ligne final", "playlist:12\n"],
    ["retour à la ligne initial", "playlist:\n12"],
    ["retour à la ligne final, forme d'avant T22", "12\n"],
    ["retour chariot final", "playlist:12\r"],
    ["retour à la ligne au milieu d'un identifiant", "playlist:1\n2"],
    ["retour à la ligne avant la virgule", "playlist:1\n,2"],
    ["séparateur de ligne Unicode", "playlist:12\u2028"],
    // Virgules.
    ["virgule finale", "playlist:1,"],
    ["virgule finale après plusieurs", "playlist:1,2,3,"],
    ["virgule initiale", "playlist:,1"],
    ["virgule seule", "playlist:,"],
    ["virgule finale, forme d'avant T22", "12,"],
    ["virgule initiale, forme d'avant T22", ",12"],
    ["point-virgule comme séparateur", "playlist:1;2"],
    ["espace après la virgule", "playlist:1, 2"],
    ["virgule pleine chasse", "playlist:1\uff0c2"],
    // Préfixes.
    ["préfixe en majuscules", "PLAYLIST:12"],
    ["préfixe avec majuscule initiale", "Playlist:12"],
    ["double préfixe", "playlist:playlist:1"],
    ["double deux-points", "playlist::1"],
    ["deux-points seul", ":12"],
    ["préfixe sans deux-points", "playlist12"],
    ["préfixe suivi d'un espace", "playlist: 12"],
    ["deux-points pleine chasse", "playlist\uff1a12"],
    ["autre préfixe connu de Xibo", "layout:12"],
    ["préfixe d'un autre format futur", "playlist2:12"],
    // Écritures numériques que Number() accepte.
    ["Infinity", "playlist:Infinity"],
    ["NaN", "playlist:NaN"],
    ["binaire", "playlist:0b11"],
    ["octal", "playlist:0o7"],
    ["séparateur de milliers", "playlist:1_000"],
    ["grand entier JavaScript", "playlist:12n"],
    ["décimal", "playlist:12.0"],
    ["décimal sans partie entière", "playlist:.5"],
    ["exposant majuscule", "playlist:1E3"],
    ["zéro seul", "playlist:0"],
    ["double zéro", "playlist:00"],
    ["moins zéro", "playlist:-0"],
    ["zéro en tête, forme d'avant T22", "07"],
    ["zéro en tête au milieu de la liste", "playlist:1,02,3"],
    // Bornes.
    ["2^31 juste après une valeur valide", `playlist:${MAX},${MAX + 1}`],
    ["2^32", "playlist:4294967296"],
    ["dix chiffres au-delà de la borne", "playlist:9999999999"],
    ["400 chiffres (Infinity pour Number)", `playlist:${"9".repeat(400)}`],
    ["borne précédée de zéros", `playlist:000${MAX}`],
  ];

  it.each(trapped)("%s → aucun média", (_label, key) => {
    expect(xiboMediaOfContentKey(key)).toEqual([]);
  });

  it("très longue liste avec un seul identifiant fautif à la fin → aucun média (pas les 4 999 premiers)", () => {
    const ids = Array.from({ length: 4999 }, (_, i) => i + 1);
    expect(xiboMediaOfContentKey(`${contentKey(ids)},0`)).toEqual([]);
    expect(xiboMediaOfContentKey(`${contentKey(ids)},${MAX + 1}`)).toEqual([]);
    expect(xiboMediaOfContentKey(`${contentKey(ids)},\uff11`)).toEqual([]);
  });

  it("identifiant fautif en tête d'une liste sinon valide → aucun média (pas la suite)", () => {
    expect(xiboMediaOfContentKey("playlist:012,3,4")).toEqual([]);
    expect(xiboMediaOfContentKey("012,3,4")).toEqual([]);
  });
});

describe("T194 QA — formes valides : aucune régression sur les clés fabriquées", () => {
  it("identifiants en double gardés tels quels, dans l'ordre (même vidéo deux fois dans la campagne)", () => {
    expect(xiboMediaOfContentKey(contentKey([5, 5, 5]))).toEqual([5, 5, 5]);
    expect(xiboMediaOfContentKey(contentKey([9, 3, 9]))).toEqual([9, 3, 9]);
    expect(xiboMediaOfContentKey("9,3,9")).toEqual([9, 3, 9]);
  });

  it("très longue liste (5 000 identifiants) relue entière, dans l'ordre", () => {
    const ids = Array.from({ length: 5000 }, (_, i) => MAX - i * 7919);
    expect(xiboMediaOfContentKey(contentKey(ids))).toEqual(ids);
    expect(xiboMediaOfContentKey(ids.join(","))).toEqual(ids);
  });

  it("aller-retour avec le vrai contentKey sur des identifiants tirés (graine fixe) entre 1 et 2^31 - 1", () => {
    let seed = 194;
    const next = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return (seed % MAX) + 1;
    };
    for (let n = 0; n < 200; n++) {
      const ids = Array.from({ length: (n % 6) + 1 }, next);
      expect(xiboMediaOfContentKey(contentKey(ids))).toEqual(ids);
      // Forme d'avant T22 : `xiboMediaIds.join(",")` (campaign.ts avant e60a1ee8).
      expect(xiboMediaOfContentKey(ids.join(","))).toEqual(ids);
    }
  });

  it("bornes exactes : 1 et 2 147 483 647, seuls ou ensemble, dans les deux formes", () => {
    expect(xiboMediaOfContentKey(contentKey([1]))).toEqual([1]);
    expect(xiboMediaOfContentKey(contentKey([MAX]))).toEqual([MAX]);
    expect(xiboMediaOfContentKey(contentKey([MAX, 1, MAX]))).toEqual([MAX, 1, MAX]);
    expect(xiboMediaOfContentKey("1")).toEqual([1]);
    expect(xiboMediaOfContentKey(`${MAX},1`)).toEqual([MAX, 1]);
  });

  it("contenu vide fabriqué (contentKey([])) → aucun média, sans lever", () => {
    expect(contentKey([])).toBe(`${CONTENT_FORMAT}:`);
    expect(xiboMediaOfContentKey(contentKey([]))).toEqual([]);
  });

  it("le préfixe relu est bien celui de campaign.ts (CONTENT_FORMAT suivi de deux-points)", () => {
    expect(xiboMediaOfContentKey(`${CONTENT_FORMAT}:12`)).toEqual([12]);
    expect(xiboMediaOfContentKey(`${CONTENT_FORMAT.toUpperCase()}:12`)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Parcours de bout en bout contre le Xibo simulé (vrai ffmpeg : vraie version longue).
// ---------------------------------------------------------------------------

const LIMITS: VideoLoopLimits = { targetSeconds: 10, maxBytes: 50_000_000, maxSourceSeconds: 300 };

let b: Bench;
let data: DataAccess;
let workDir: string;
let sample: string;

beforeAll(async () => {
  workDir = await mkdtemp(path.join(tmpdir(), "tevee-t194qa-"));
  sample = path.join(workDir, "court.mp4");
  if (HAS_FFMPEG) {
    const r = spawnSync(
      TEST_FFMPEG,
      [
        ...["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=size=64x48:rate=10"],
        ...["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=8000", "-t", "2"],
        ...["-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-movflags", "+faststart", sample],
      ],
      { stdio: ["ignore", "ignore", "pipe"] },
    );
    if (r.status !== 0) throw new Error(`ffmpeg (échantillon) : ${r.stderr?.toString()}`);
  }
});
afterAll(async () => {
  await rm(workDir, { recursive: true, force: true });
  await closeSharedDatabase();
});

beforeEach(async () => {
  b = await createBench({ jobRetryBaseMs: 0, publishDownloadTimeoutMs: 2000, publishPollMs: 20, screenshotWaitMs: 1000 });
  data = createDataAccess(b.handle.db);
});
afterEach(async () => {
  await b?.close();
});

const handlers = (): JobHandlers => ({
  ...JOB_HANDLERS,
  publish: createPublishHandler({ limits: LIMITS }),
  sync_express: createSyncExpressHandler({ limits: LIMITS }),
  sync_campaign: createSyncCampaignHandler({ limits: LIMITS }),
});
const job = async (id: string) => (await b.handle.db.select().from(jobs).where(eq(jobs.id, id)))[0]!;
const mediaRowOf = async (id: string) => (await b.handle.db.select().from(media).where(eq(media.id, id)))[0]!;
const campaignRow = async (id: string) => (await b.handle.db.select().from(campaigns).where(eq(campaigns.id, id)))[0]!;
const warnings = (from: number) => b.logs.slice(from).filter((l) => l.level === "warn").map((l) => l.message);
const loopDeletes = (from: number, loop: number) =>
  b.mock
    .requests()
    .slice(from)
    .filter((r) => r.method === "DELETE" && r.path === `/api/library/${loop}`);

async function runQueues(maxRuns = 40) {
  const h = handlers();
  for (let i = 0; i < maxRuns; i++) {
    const general = await runNextJob(b.deps, h, { queue: "general" });
    const video = await runNextJob(b.deps, h, { queue: "video" });
    if (!general && !video) return;
  }
  throw new Error("Les files de tâches ne se vident pas.");
}

async function prepare(screenId: string, clientId: string, name: string) {
  await b.handle.db.update(screens).set({ clientId: null }).where(eq(screens.id, screenId));
  const { job: j } = await assignScreen(b.ctx.admin, screenId, clientId, name, { data, storageDir: b.deps.config.storageDir });
  await runQueues();
  expect((await job(j.id)).status).toBe("succeeded");
}

function mockMedia(xiboMediaId: number, name: string, type: "video" | "image") {
  b.mock.state.media.set(xiboMediaId, {
    mediaId: xiboMediaId,
    name,
    mediaType: type,
    storedAs: `${xiboMediaId}.${type === "video" ? "mp4" : "jpg"}`,
    fileName: `${name}.${type === "video" ? "mp4" : "jpg"}`,
    fileSize: type === "video" ? 12_000 : 10,
    duration: type === "video" ? 2 : 10,
    retired: 0,
    folderId: 1,
    tags: null,
    contentType: type === "video" ? "video/mp4" : "image/jpeg",
    bytes: new Uint8Array([1]),
    released: 1,
  });
}

/** Vidéo du client, déjà envoyée à Xibo, avec son vrai fichier sur disque (la version longue sera fabriquée par ffmpeg). */
async function makeVideo(name: string, clientId = b.ids.A) {
  const [row] = await b.handle.db
    .insert(media)
    .values({ clientId, name, type: "video", sizeBytes: 12_000, mimeType: "video/mp4", durationMs: 2000 })
    .returning();
  const file = path.join(b.deps.config.storageDir, mediaFilePath(row!)!);
  await mkdir(path.dirname(file), { recursive: true });
  if (HAS_FFMPEG) await copyFile(sample, file);
  else await writeFile(file, new Uint8Array([0]));
  const xiboMediaId = nextId(b.mock.state, "media");
  mockMedia(xiboMediaId, xiboMediaName(row!.id), "video");
  await b.handle.db.update(media).set({ xiboMediaId }).where(eq(media.id, row!.id));
  return { ...row!, xiboMediaId };
}

async function makeImage(name: string, clientId = b.ids.A) {
  const xiboMediaId = nextId(b.mock.state, "media");
  mockMedia(xiboMediaId, `tevee-media-image-${xiboMediaId}`, "image");
  const [row] = await b.handle.db
    .insert(media)
    .values({ clientId, name, type: "image", sizeBytes: 10, mimeType: "image/jpeg", xiboMediaId })
    .returning();
  return row!;
}

/** Vidéo dont la version longue est enregistrée (dans Xibo et en base), sans écran ni campagne qui s'en serve. */
async function videoWithUnusedLoop(name: string, clientId: string) {
  const [row] = await b.handle.db
    .insert(media)
    .values({ clientId, name, type: "video", sizeBytes: 12_000, mimeType: "video/mp4", durationMs: 2000 })
    .returning();
  const xiboMediaId = nextId(b.mock.state, "media");
  mockMedia(xiboMediaId, xiboMediaName(row!.id), "video");
  const loop = nextId(b.mock.state, "media");
  mockMedia(loop, xiboLoopMediaName(row!.id), "video");
  await b.handle.db.update(media).set({ xiboMediaId, loopXiboMediaId: loop }).where(eq(media.id, row!.id));
  return { id: row!.id, xiboMediaId, loop };
}

function form(name: string, mediaIds: string[], screenIds: string[]): CampaignFormInput {
  const today = parisDayOf(b.deps.now());
  return {
    name,
    frequency: "daily",
    allDay: true,
    startTime: null,
    endTime: null,
    startDate: today,
    endDate: addDays(today, 30),
    mode: "replace",
    mediaIds,
    screenIds,
  };
}

/** Publie l'écran (le ménage des versions longues du client passe après l'envoi) et renvoie l'index du journal et des appels avant. */
async function publishScreen(screenId: string, ctx = b.ctx.a) {
  const fromLogs = b.logs.length;
  const fromCalls = b.mock.requests().length;
  const { job: j } = await requestPublish(ctx, screenId, data);
  await runQueues();
  expect(["succeeded", "waiting"]).toContain((await job(j.id)).status);
  return { fromLogs, fromCalls };
}

describe.skipIf(!HAS_FFMPEG)("T194 QA — vraie campagne à une seule vidéo contre le Xibo simulé", () => {
  it("la clé en base est celle du vrai contentKey ; elle seule garde la version longue quand la liste demandée ne la réclame plus ; forme d'avant T22 aussi ; clé illisible → Xibo reste le garde-fou", async () => {
    await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const v = await makeVideo("promo");
    const { campaign, job: cj } = await createCampaign(b.ctx.a, form("Promo", [v.id], [b.ids.screen1]), { data, now: b.deps.now() });
    await runQueues();
    expect((await job(cj.id)).status).toBe("succeeded");

    // Version longue fabriquée par ffmpeg, envoyée, et la campagne la montre.
    const loop = (await mediaRowOf(v.id)).loopXiboMediaId!;
    expect(loop).not.toBeNull();
    expect(b.mock.state.media.get(loop)!.name).toBe(xiboLoopMediaName(v.id));
    const key = (await campaignRow(campaign.id)).xiboContentKey!;
    expect(key).toBe(contentKey([v.xiboMediaId]));
    expect(xiboMediaOfContentKey(key)).toEqual([v.xiboMediaId]);

    // 1) Publication d'un écran du client (liste = une image) : la campagne demande encore la vidéo seule → gardée, aucun essai de retrait.
    await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: (await makeImage("menu")).id }, data);
    let at = await publishScreen(b.ids.screen1);
    expect(warnings(at.fromLogs)).toEqual([]);
    expect(loopDeletes(at.fromCalls, loop)).toEqual([]);
    expect((await mediaRowOf(v.id)).loopXiboMediaId).toBe(loop);

    // 2) Liste demandée de la campagne changée (une image) sans que Xibo soit encore mis à jour :
    //    seule la clé enregistrée réclame la vidéo → toujours gardée, aucun essai de retrait.
    const affiche = await makeImage("affiche");
    await b.handle.db.update(campaignMedia).set({ mediaId: affiche.id }).where(eq(campaignMedia.campaignId, campaign.id));
    at = await publishScreen(b.ids.screen1);
    expect(warnings(at.fromLogs)).toEqual([]);
    expect(loopDeletes(at.fromCalls, loop)).toEqual([]);
    expect((await mediaRowOf(v.id)).loopXiboMediaId).toBe(loop);
    expect(b.mock.state.media.has(loop)).toBe(true);

    // 3) Même chose avec la clé d'avant T22 (numéros seuls) : lue aussi.
    await b.handle.db.update(campaigns).set({ xiboContentKey: String(v.xiboMediaId) }).where(eq(campaigns.id, campaign.id));
    at = await publishScreen(b.ids.screen1);
    expect(warnings(at.fromLogs)).toEqual([]);
    expect(loopDeletes(at.fromCalls, loop)).toEqual([]);
    expect((await mediaRowOf(v.id)).loopXiboMediaId).toBe(loop);

    // 4) Clé changée à la main en forme piégée (chiffres pleine chasse) : illisible, donc plus rien en base ne la réclame ;
    //    le ménage ne lève pas, essaie de la retirer sans forcer, Xibo refuse (la campagne l'affiche encore) : elle reste.
    await b.handle.db.update(campaigns).set({ xiboContentKey: `${CONTENT_FORMAT}:\uff11` }).where(eq(campaigns.id, campaign.id));
    at = await publishScreen(b.ids.screen1);
    const lines = warnings(at.fromLogs);
    expect(lines.filter((l) => l.startsWith("Ménage des versions longues")), JSON.stringify(lines)).toEqual([]);
    expect(loopDeletes(at.fromCalls, loop)).toHaveLength(1);
    expect(lines.some((l) => l.startsWith(`Média ${v.id}\u00a0: version longue ${loop} pas encore retirée de Xibo`)), JSON.stringify(lines)).toBe(true);
    expect(b.mock.state.media.has(loop)).toBe(true);
    expect((await mediaRowOf(v.id)).loopXiboMediaId).toBe(loop);
    // La clé changée à la main n'est pas réécrite par le ménage.
    expect((await campaignRow(campaign.id)).xiboContentKey).toBe(`${CONTENT_FORMAT}:\uff11`);
  });
});

describe("T194 QA — ménage : clé d'une campagne d'un autre client, clés piégées, témoin", () => {
  it("campagne de B dont la clé cite le média Xibo d'une vidéo de A → la version longue inutile de A est retirée par le ménage de A ; celui de B n'y touche pas", async () => {
    await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    await prepare(b.ids.screen2, b.ids.B, "Comptoir");
    const vA = await videoWithUnusedLoop("ancienne", b.ids.A);

    const imgB = await makeImage("affiche-b", b.ids.B);
    const { campaign, job: cj } = await createCampaign(b.ctx.b, form("Soldes B", [imgB.id], [b.ids.screen2]), { data, now: b.deps.now() });
    await runQueues();
    expect((await job(cj.id)).status).toBe("succeeded");
    await b.handle.db.update(campaigns).set({ xiboContentKey: contentKey([vA.xiboMediaId]) }).where(eq(campaigns.id, campaign.id));

    // Ménage de B : ne lit ni ne retire la version longue de A.
    await addScreenItem(b.ctx.b, b.ids.screen2, { mediaId: (await makeImage("menu-b", b.ids.B)).id }, data);
    let at = await publishScreen(b.ids.screen2, b.ctx.b);
    expect(loopDeletes(at.fromCalls, vA.loop)).toEqual([]);
    expect(b.mock.state.media.has(vA.loop)).toBe(true);
    expect((await mediaRowOf(vA.id)).loopXiboMediaId).toBe(vA.loop);

    // Ménage de A : la clé de B ne compte pas → retirée.
    await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: (await makeImage("menu-a")).id }, data);
    expect(b.mock.state.media.has(vA.loop)).toBe(true);
    at = await publishScreen(b.ids.screen1);
    const lines = warnings(at.fromLogs);
    expect(lines.filter((l) => l.startsWith("Ménage des versions longues")), JSON.stringify(lines)).toEqual([]);
    expect(b.mock.state.media.has(vA.loop)).toBe(false);
    expect((await mediaRowOf(vA.id)).loopXiboMediaId).toBeNull();
  });

  it("plusieurs campagnes du client aux clés piégées (pleine chasse, insécable, retour à la ligne, double préfixe) → le ménage ne lève pas et retire la version longue inutile", async () => {
    await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    // Campagnes d'abord (leur mise en place fait elle aussi un ménage), puis la version longue inutile.
    const created: string[] = [];
    for (let i = 0; i < 7; i++) {
      const { campaign, job: cj } = await createCampaign(b.ctx.a, form(`Promo ${i}`, [(await makeImage(`affiche-${i}`)).id], [b.ids.screen1]), {
        data,
        now: b.deps.now(),
      });
      await runQueues();
      expect((await job(cj.id)).status).toBe("succeeded");
      created.push(campaign.id);
    }
    const unused = await videoWithUnusedLoop("ancienne", b.ids.A);
    const keys = [
      `${CONTENT_FORMAT}:\uff11`,
      `${CONTENT_FORMAT}:\u00a0${unused.xiboMediaId}`,
      `${CONTENT_FORMAT}:${unused.xiboMediaId}\n`,
      `${CONTENT_FORMAT}:${CONTENT_FORMAT}:${unused.xiboMediaId}`,
      `${CONTENT_FORMAT.toUpperCase()}:${unused.xiboMediaId}`,
      `${CONTENT_FORMAT}:${unused.xiboMediaId},`,
      `${CONTENT_FORMAT}:0${unused.xiboMediaId}`,
    ];
    for (const [i, key] of keys.entries()) {
      await b.handle.db.update(campaigns).set({ xiboContentKey: key }).where(eq(campaigns.id, created[i]!));
    }

    await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: (await makeImage("menu")).id }, data);
    expect(b.mock.state.media.has(unused.loop)).toBe(true);
    const at = await publishScreen(b.ids.screen1);
    const lines = warnings(at.fromLogs);
    expect(lines.filter((l) => l.startsWith("Ménage des versions longues")), JSON.stringify(lines)).toEqual([]);
    expect(loopDeletes(at.fromCalls, unused.loop)).toHaveLength(1);
    expect(b.mock.state.media.has(unused.loop)).toBe(false);
    expect((await mediaRowOf(unused.id)).loopXiboMediaId).toBeNull();
  });

  it("témoin : même parcours, mais une campagne garde la clé du vrai contentKey sur cette vidéo → version longue gardée, aucun essai de retrait", async () => {
    await prepare(b.ids.screen1, b.ids.A, "Vitrine");
    const { campaign, job: cj } = await createCampaign(b.ctx.a, form("Promo", [(await makeImage("affiche")).id], [b.ids.screen1]), {
      data,
      now: b.deps.now(),
    });
    await runQueues();
    expect((await job(cj.id)).status).toBe("succeeded");
    const kept = await videoWithUnusedLoop("en-campagne", b.ids.A);
    await b.handle.db.update(campaigns).set({ xiboContentKey: contentKey([kept.xiboMediaId]) }).where(eq(campaigns.id, campaign.id));

    await addScreenItem(b.ctx.a, b.ids.screen1, { mediaId: (await makeImage("menu")).id }, data);
    const at = await publishScreen(b.ids.screen1);
    expect(warnings(at.fromLogs)).toEqual([]);
    expect(loopDeletes(at.fromCalls, kept.loop)).toEqual([]);
    expect(b.mock.state.media.has(kept.loop)).toBe(true);
    expect((await mediaRowOf(kept.id)).loopXiboMediaId).toBe(kept.loop);
  });
});
