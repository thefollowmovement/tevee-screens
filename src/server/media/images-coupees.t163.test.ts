// T163 : petites reprises des images coupées (T114).
// (1) WebP borné à la taille de son en-tête RIFF, comme le PNG à IEND : fin
//     annoncée au-delà du fichier, ou WebP coupé suivi d'un autre WebP, refusés
//     « fichier illisible » ; octets en trop après un WebP entier permis
//     (ffmpeg ne décode qu'une copie limitée à l'image). Seulement avec ffmpeg.
// (2) Sortie d'erreur coupée : toujours un refus, pour tous les décodages
//     (images, vidéo, recompression, version longue).
// (3) Sortie d'erreur lue en UTF-8 sans casser un caractère coupé.
// (4) JPEG à l'EXIF mal formé : comportement réel fixé (LIMITE).
import { spawnSync } from "node:child_process";
import * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDataAccess, NotFoundError, type DataAccess } from "@/server/auth";
import { jobs, media as mediaTable } from "@/server/db/schema";
import { closeSharedDatabase, createBench, type Bench } from "@/worker/test-utils";
import { ANIMATED_IMAGE, SERVER_PROCESSING_ERROR, webpEndOffset } from "./formats";
import { importMedia, MediaProcessingError, MediaRejectedError, UNREADABLE_FILE, type MediaServiceDeps } from "./import";
import { isIncomingPartName } from "./paths";
import { ascii, concat, HAS_FFMPEG, shellQuote, TEST_FFMPEG } from "./test-samples";
import {
  checkDecodes,
  detectMediaTools,
  makeVideoLoop,
  MediaToolError,
  recompressVideo,
  runToolDetailed,
  type MediaInputType,
  type MediaTools,
} from "./tools";

/** Panne injectée sur l'écriture de la copie de travail `.part` (après 10 octets écrits). */
const hook = vi.hoisted(() => ({ failWrite: undefined as string | undefined, copies: [] as string[] }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const writeFile = (async (file: unknown, data: unknown, ...rest: unknown[]) => {
    if (String(file).endsWith(".part")) {
      hook.copies.push(String(file));
      if (hook.failWrite) {
        await (actual.writeFile as (...a: unknown[]) => Promise<void>)(file, (data as Uint8Array).subarray(0, 10), ...rest);
        throw Object.assign(new Error(`${hook.failWrite}: panne simulée`), { code: hook.failWrite });
      }
    }
    return (actual.writeFile as (...a: unknown[]) => Promise<void>)(file, data, ...rest);
  }) as typeof actual.writeFile;
  return { ...actual, default: { ...actual, writeFile }, writeFile };
});

const { access, chmod, mkdtemp, readFile, readdir, rm, writeFile } = fsPromises;

let b: Bench;
let data: DataAccess;
let deps: MediaServiceDeps;
let realTools: MediaTools;
let scratch: string;
let webp: Uint8Array;
let webpLossless: Uint8Array;
let jpeg: Uint8Array;

/** Fichier produit par le vrai ffmpeg (arguments fixes). */
async function generated(name: string, args: string[]): Promise<Uint8Array> {
  const out = path.join(scratch, name);
  const r = spawnSync(TEST_FFMPEG, ["-v", "error", "-y", ...args, out], { stdio: ["ignore", "ignore", "pipe"] });
  if (r.status !== 0) throw new Error(`ffmpeg : ${r.stderr?.toString()}`);
  return new Uint8Array(await readFile(out));
}

beforeAll(async () => {
  realTools = await detectMediaTools();
  scratch = await mkdtemp(path.join(tmpdir(), "tevee-t163-"));
  if (HAS_FFMPEG) {
    const src = ["-f", "lavfi", "-i", "testsrc2=size=640x480:rate=1", "-frames:v", "1"];
    webp = await generated("entier.webp", src);
    webpLossless = await generated("sans-perte.webp", [...src, "-lossless", "1"]);
    jpeg = await generated("entier.jpg", src);
  }
}, 60_000);
beforeEach(async () => {
  hook.failWrite = undefined;
  hook.copies = [];
  b = await createBench();
  data = createDataAccess(b.handle.db);
  deps = { data, storageDir: b.deps.config.storageDir, tools: async () => realTools };
}, 60_000);
afterEach(async () => {
  await b?.close();
}, 60_000);
afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
  await closeSharedDatabase();
});

// ─── Outils ────────────────────────────────────────────────────────────────

const incomingDir = () => path.join(b.deps.config.storageDir, "media", "incoming");
const filesIn = (dir: string) => readdir(dir).catch(() => [] as string[]);
const html = () => ascii("<html><body><script>alert(1)</script></body></html>");
const importAs = (fileName: string, buffer: Uint8Array, ctx = b.ctx.a) => importMedia(ctx, { fileName, buffer }, deps);

async function expectNothingLeft() {
  expect(await b.handle.db.select().from(mediaTable)).toHaveLength(0);
  expect(await b.handle.db.select().from(jobs)).toHaveLength(0);
  expect(await filesIn(incomingDir())).toEqual([]);
}

async function rejection(promise: Promise<unknown>): Promise<string> {
  const error = await promise.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(MediaRejectedError);
  return (error as Error).message;
}

async function expectRejected(promise: Promise<unknown>, message: string) {
  expect(await rejection(promise)).toBe(message);
  await expectNothingLeft();
}

async function clearMedia() {
  await rm(path.join(b.deps.config.storageDir, "media"), { recursive: true, force: true });
  await b.handle.db.delete(jobs);
  await b.handle.db.delete(mediaTable);
}

/** Petit script shell exécutable dans le dossier de travail. */
async function script(name: string, body: string): Promise<string> {
  const file = path.join(scratch, name);
  await writeFile(file, `#!/bin/sh\n${body}\n`);
  await chmod(file, 0o755);
  return file;
}

/** Faux ffprobe qui lit toujours une image de 640 × 480 (isole le contrôle de structure). */
const probeSaying640 = () =>
  script(
    "ffprobe-640",
    `cat <<'JSON'\n{"streams":[{"codec_type":"video","codec_name":"webp","width":640,"height":480}],"format":{}}\nJSON`,
  );

/** Outil qui laisse une trace s'il est lancé (et plante) : il ne doit pas l'être. */
async function trap(name: string): Promise<{ bin: string; launched: () => Promise<boolean> }> {
  const marker = path.join(scratch, `${name}.lance`);
  const bin = await script(name, `touch ${shellQuote(marker)}\nexit 139`);
  return { bin, launched: () => access(marker).then(() => true, () => false) };
}

/** ffmpeg espion : note le fichier décodé (`-i`), sa taille et son dossier, puis lance le vrai ffmpeg. */
async function spyFfmpeg(name: string) {
  const log = path.join(scratch, `${name}.log`);
  await writeFile(log, "");
  const bin = await script(
    name,
    [
      'in=""; prev=""',
      'for a in "$@"; do if [ "$prev" = "-i" ]; then in="$a"; fi; prev="$a"; done',
      `printf '%s|%s|%s\\n' "$in" "$(wc -c < "$in" | tr -d ' ')" "$(ls "$(dirname "$in")" | tr '\\n' ' ')" >> ${shellQuote(log)}`,
      `exec ${shellQuote(TEST_FFMPEG)} "$@"`,
    ].join("\n"),
  );
  const calls = async () =>
    (await readFile(log, "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [input = "", size = "", dir = ""] = line.split("|");
        return { input, size: Number(size), dir: dir.split(" ").filter(Boolean) };
      });
  return { bin, calls };
}

/** Taille RIFF annoncée (4 octets petit-boutiste après « RIFF »). */
const riffSize = (file: Uint8Array) => new DataView(file.buffer, file.byteOffset, file.byteLength).getUint32(4, true);

/** Copie du fichier dont l'en-tête RIFF annonce `size`. */
function withRiffSize(file: Uint8Array, size: number): Uint8Array {
  const out = Uint8Array.from(file);
  new DataView(out.buffer).setUint32(4, size >>> 0, true);
  return out;
}

/** WebP synthétique : « RIFF », taille (par défaut, la vraie), « WEBP », puis `body`. */
function riff(body: Uint8Array, announced = 4 + body.length): Uint8Array {
  const head = new Uint8Array(8);
  head.set(ascii("RIFF"));
  new DataView(head.buffer).setUint32(4, announced >>> 0, true);
  return concat(head, ascii("WEBP"), body);
}

/** Décode ces octets avec le vrai ffmpeg seul (sans le contrôle de structure). */
async function ffmpegAlone(name: string, file: Uint8Array): Promise<"accepté" | "refusé"> {
  const target = path.join(scratch, name);
  await writeFile(target, file);
  return checkDecodes(TEST_FFMPEG, target, "image/webp", 30_000).then(
    () => "accepté" as const,
    (e: unknown) => {
      if (e instanceof MediaToolError) return "refusé" as const;
      throw e;
    },
  );
}

// ─── (1) Fin d'un WebP, sans ffmpeg ─────────────────────────────────────────

describe("T163 : fin d'un WebP lue dans son en-tête RIFF", () => {
  it("en-tête de moins de 12 octets, « RIFF » ou « WEBP » absents : null", () => {
    const good = riff(new Uint8Array(10));
    expect(webpEndOffset(good)).toBe(good.length);
    for (const cut of [0, 4, 8, 11]) expect(webpEndOffset(good.subarray(0, cut)), String(cut)).toBeNull();
    expect(webpEndOffset(concat(ascii("RIFX"), good.subarray(4)))).toBeNull();
    expect(webpEndOffset(concat(good.subarray(0, 8), ascii("WEBQ"), good.subarray(12)))).toBeNull();
  });

  it("taille annoncée de moins de 4 octets : null ; 4 octets pile (« WEBP » seul) : 12", () => {
    for (const size of [0, 1, 2, 3]) {
      expect(webpEndOffset(riff(new Uint8Array(20), size)), String(size)).toBeNull();
    }
    expect(webpEndOffset(riff(new Uint8Array(0), 4))).toBe(12);
    expect(webpEndOffset(riff(new Uint8Array(20), 4))).toBe(12);
  });

  it("taille paire : fin = 8 + taille ; fichier plus court d'un octet : null ; octets en trop : même fin", () => {
    const good = riff(new Uint8Array(10));
    expect(riffSize(good)).toBe(14);
    expect(webpEndOffset(good)).toBe(22);
    expect(webpEndOffset(good.subarray(0, 21))).toBeNull();
    expect(webpEndOffset(concat(good, html()))).toBe(22);
    expect(webpEndOffset(concat(good, new Uint8Array(1)))).toBe(22);
  });

  it("taille impaire : complétée d'un octet (norme RIFF, lecture de ffmpeg) ; sans cet octet : null", () => {
    const odd = riff(new Uint8Array(11), 15);
    expect(odd.length).toBe(23); // 8 + 15, sans l'octet de complément
    expect(webpEndOffset(odd)).toBeNull();
    expect(webpEndOffset(concat(odd, new Uint8Array(1)))).toBe(24);
    expect(webpEndOffset(concat(odd, html()))).toBe(24);
    expect(webpEndOffset(riff(new Uint8Array(2), 5))).toBe(14);
    expect(webpEndOffset(riff(new Uint8Array(1), 5))).toBeNull(); // 13 octets : complément absent
  });

  it("tailles énormes (2^32 - 1, 2^32 - 2, 2^31) : null", () => {
    for (const size of [0xffffffff, 0xfffffffe, 0x80000000]) {
      expect(webpEndOffset(riff(new Uint8Array(100), size)), String(size)).toBeNull();
    }
  });

  it("en-tête « RIFF ….WEBP » qui commence avant la fin annoncée (WebP coupé suivi d'un WebP) : null", () => {
    const whole = riff(concat(ascii("VP8 "), new Uint8Array(40)));
    for (const cut of [12, 13, 20, whole.length - 12, whole.length - 11, whole.length - 1]) {
      expect(webpEndOffset(concat(whole.subarray(0, cut), whole)), String(cut)).toBeNull();
    }
    // Pile à la fin : WebP entier suivi d'un autre WebP, fin du premier.
    expect(webpEndOffset(concat(whole, whole))).toBe(whole.length);
    // « RIFF » sans « WEBP », ou « WEBP » sans « RIFF » au milieu des données : pas un en-tête.
    expect(webpEndOffset(riff(concat(ascii("RIFF"), new Uint8Array(4), ascii("WEBQ"), new Uint8Array(8))))).not.toBeNull();
    expect(webpEndOffset(riff(concat(ascii("RIFX"), new Uint8Array(4), ascii("WEBP"), new Uint8Array(8))))).not.toBeNull();
    expect(webpEndOffset(riff(concat(ascii("RIF"), new Uint8Array(5), ascii("WEBP"), new Uint8Array(8))))).not.toBeNull();
    expect(webpEndOffset(riff(concat(ascii("RIFF"), new Uint8Array(4), ascii("WEBP"), new Uint8Array(8))))).toBeNull();
  });

  it("tableau qui est une vue au milieu d'un plus grand (byteOffset non nul) : bonne fin", () => {
    const good = riff(new Uint8Array(10));
    const big = concat(html(), good, html());
    const view = big.subarray(html().length);
    expect(webpEndOffset(view)).toBe(good.length);
    expect(webpEndOffset(view.subarray(0, good.length - 1))).toBeNull();
  });
});

// ─── (1) WebP à l'envoi, vrai ffmpeg ────────────────────────────────────────

describe.runIf(HAS_FFMPEG)("T163 : WebP borné à sa taille RIFF, vrai ffmpeg", () => {
  it("garde-fous : les WebP de ffmpeg annoncent leur taille exacte ; le sans-perte a un bloc impair complété", () => {
    expect(riffSize(webp) + 8).toBe(webp.length);
    expect(riffSize(webpLossless) + 8).toBe(webpLossless.length);
    expect(Buffer.from(webpLossless.subarray(12, 16)).toString("latin1")).toBe("VP8L");
    expect(new DataView(webpLossless.buffer).getUint32(16, true) % 2).toBe(1);
  });

  it("WebP entier : accepté, le fichier reçu est décodé directement (pas de copie)", async () => {
    const spy = await spyFfmpeg("espion-entier");
    deps.tools = async () => ({ ...realTools, ffmpeg: spy.bin });
    const { media } = await importAs("a.webp", webp);
    expect(media.mimeType).toBe("image/webp");
    const [call] = await spy.calls();
    expect(call!.size).toBe(webp.length);
    expect(call!.dir).toEqual([path.basename(call!.input)]);
    expect(hook.copies).toEqual([]);
  });

  it("WebP entier suivi de HTML : accepté, gardé tel quel ; ffmpeg décode une copie `.part` limitée à l'image, supprimée ensuite", async () => {
    const spy = await spyFfmpeg("espion-html");
    deps.tools = async () => ({ ...realTools, ffmpeg: spy.bin });
    const file = concat(webp, html());
    const { media } = await importAs("a.webp", file);
    expect(media).toMatchObject({ mimeType: "image/webp", sizeBytes: file.length });
    expect(new Uint8Array(await readFile(path.join(b.deps.config.storageDir, "media", `${media.id}.webp`)))).toEqual(file);
    const [call] = await spy.calls();
    expect(path.dirname(call!.input)).toBe(incomingDir());
    expect(isIncomingPartName(path.basename(call!.input))).toBe(true);
    expect(call!.size).toBe(webp.length);
    expect(call!.dir).toHaveLength(2); // fichier reçu + copie
    expect(hook.copies).toEqual([call!.input]);
    expect(await filesIn(incomingDir())).toEqual([]);
  });

  it("WebP entier suivi d'un autre WebP, entier ou coupé : accepté (seule la première image est décodée)", async () => {
    for (const [name, file] of [
      ["deux.webp", concat(webp, webp)],
      ["entier-puis-coupe.webp", concat(webp, webp.subarray(0, Math.floor(webp.length / 2)))],
      ["sans-perte-puis-avec.webp", concat(webpLossless, webp)],
    ] as const) {
      expect((await importAs(name, file)).media.mimeType, name).toBe("image/webp");
    }
    expect(await filesIn(incomingDir())).toEqual([]);
  });

  it("WebP coupé suivi d'un WebP entier (avec et sans perte, coupé à divers endroits) : refusé « fichier illisible »", async () => {
    for (const [label, image] of [
      ["avec perte", webp],
      ["sans perte", webpLossless],
    ] as const) {
      for (const cut of [21, 30, 0.25, 0.5, 0.75, 0.99, image.length - 12, image.length - 1]) {
        const at = cut < 1 ? Math.floor(image.length * cut) : cut;
        const file = concat(image.subarray(0, at), image);
        expect(await rejection(importAs("coupe-puis-entier.webp", file)), `${label} ${at}`).toBe(UNREADABLE_FILE);
      }
    }
    await expectNothingLeft();
  }, 120_000);

  it("garde-fou : sans le contrôle de l'en-tête, ffmpeg décoderait ce WebP coupé (limité à sa taille RIFF) sans rien voir", async () => {
    const file = concat(webp.subarray(0, Math.floor(webp.length / 2)), webp);
    expect(await ffmpegAlone("garde-fou-coupe.webp", file.subarray(0, riffSize(file) + 8))).toBe("accepté");
  });

  it("le cas des remarques sans copie : WebP coupé suivi d'un WebP entier refusé sans lancer ffmpeg", async () => {
    const ffmpeg = await trap("ffmpeg-piege-remarque");
    deps.tools = async () => ({ ...realTools, ffmpeg: ffmpeg.bin });
    await expectRejected(importAs("a.webp", concat(webp.subarray(0, Math.floor(webp.length / 2)), webp)), UNREADABLE_FILE);
    expect(await ffmpeg.launched()).toBe(false);
  });

  it("taille annoncée plus grande que le fichier (de 2 octets, de 1 Mo, 2^32 - 2) : refusé sans lancer ffmpeg, même si ffprobe lit les dimensions", async () => {
    const ffmpeg = await trap("ffmpeg-piege-taille");
    deps.tools = async () => ({ ffmpeg: ffmpeg.bin, ffprobe: await probeSaying640(), canEncodeH264: false });
    for (const size of [riffSize(webp) + 2, riffSize(webp) + 1_000_000, 0xfffffffe]) {
      expect(await rejection(importAs("trop-court.webp", withRiffSize(webp, size))), String(size)).toBe(UNREADABLE_FILE);
    }
    await expectNothingLeft();
    expect(await ffmpeg.launched()).toBe(false);
  });

  it("taille impaire : avec l'octet de complément, accepté ; sans lui, refusé sans lancer ffmpeg (ffmpeg seul le refuse aussi)", async () => {
    // Bloc VP8L impair : la taille RIFF sans l'octet de complément est impaire.
    const odd = withRiffSize(webpLossless, riffSize(webpLossless) - 1);
    expect(riffSize(odd) % 2).toBe(1);
    expect((await importAs("impair.webp", odd)).media.mimeType).toBe("image/webp");
    await clearMedia();
    const withoutPad = odd.subarray(0, odd.length - 1);
    expect(withoutPad.length).toBe(riffSize(odd) + 8);
    expect(await ffmpegAlone("impair-sans-complement.webp", withoutPad)).toBe("refusé");
    const ffmpeg = await trap("ffmpeg-piege-impair");
    deps.tools = async () => ({ ...realTools, ffmpeg: ffmpeg.bin });
    await expectRejected(importAs("impair-sans-complement.webp", withoutPad), UNREADABLE_FILE);
    expect(await ffmpeg.launched()).toBe(false);
  });

  it("taille annoncée de 0 à 3 octets : refusé sans lancer ffmpeg (ffmpeg seul décodait pourtant le fichier entier)", async () => {
    expect(await ffmpegAlone("taille-0.webp", withRiffSize(webp, 0))).toBe("accepté");
    const ffmpeg = await trap("ffmpeg-piege-petit");
    deps.tools = async () => ({ ffmpeg: ffmpeg.bin, ffprobe: await probeSaying640(), canEncodeH264: false });
    for (const size of [0, 1, 2, 3]) {
      expect(await rejection(importAs("petit.webp", withRiffSize(webp, size))), String(size)).toBe(UNREADABLE_FILE);
    }
    await expectNothingLeft();
    expect(await ffmpeg.launched()).toBe(false);
  });

  it("taille annoncée de 4 à 13 octets (pas de place pour une image) : la copie limitée est décodée, refusée", async () => {
    for (const size of [4, 5, 11, 12, 13]) {
      expect(await rejection(importAs("minuscule.webp", withRiffSize(webp, size))), String(size)).toBe(UNREADABLE_FILE);
    }
    await expectNothingLeft();
  });

  it("taille annoncée trop petite (l'image dépasse la fin annoncée) : refusé", async () => {
    await expectRejected(importAs("court.webp", withRiffSize(webp, riffSize(webp) - 2)), UNREADABLE_FILE);
  });

  it("sans ffmpeg (ffprobe seul) : rien ne change, WebP coupé suivi d'un WebP entier et taille 0 acceptés comme avant", async () => {
    deps.tools = async () => ({ ...realTools, ffmpeg: null });
    expect((await importAs("a.webp", concat(webp.subarray(0, Math.floor(webp.length / 2)), webp))).media.mimeType).toBe("image/webp");
    deps.tools = async () => ({ ffmpeg: null, ffprobe: await probeSaying640(), canEncodeH264: false });
    expect((await importAs("b.webp", withRiffSize(webp, 0))).media.mimeType).toBe("image/webp");
    expect((await importAs("c.webp", withRiffSize(webp, riffSize(webp) + 1_000))).media.mimeType).toBe("image/webp");
  });

  it("WebP animé à la taille annoncée fausse : garde son refus « images animées », avant ffprobe et ffmpeg", async () => {
    const anim = riff(concat(ascii("VP8X"), Uint8Array.from([10, 0, 0, 0, 0x02, 0, 0, 0, 0x7f, 0x02, 0, 0xdf, 0x01, 0]), webp.subarray(12)));
    const tool = await trap("outil-piege-anime");
    deps.tools = async () => ({ ffmpeg: tool.bin, ffprobe: tool.bin, canEncodeH264: true });
    for (const file of [anim, withRiffSize(anim, riffSize(anim) + 1_000), withRiffSize(anim, 0), concat(anim.subarray(0, 40), anim)]) {
      expect(await rejection(importAs("anime.webp", file))).toBe(ANIMATED_IMAGE);
    }
    await expectNothingLeft();
    expect(await tool.launched()).toBe(false);
  });

  it("ffmpeg qui plante sur la copie d'un WebP suivi d'octets : erreur de traitement, copie supprimée", async () => {
    const crash = await script("ffmpeg-crash-webp", "echo 'Segmentation fault' >&2\nexit 139");
    deps.tools = async () => ({ ...realTools, ffmpeg: crash });
    const error = await importAs("a.webp", concat(webp, html())).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MediaProcessingError);
    expect((error as Error).message).toBe(SERVER_PROCESSING_ERROR);
    expect(hook.copies).toHaveLength(1);
    await expectNothingLeft();
  });

  it("WebP abîmé puis octets en trop : la copie limitée est décodée, refus, rien ne reste", async () => {
    // ffprobe ne lit déjà rien de ce fichier : un faux ffprobe laisse le décodage juger.
    deps.tools = async () => ({ ...realTools, ffprobe: await probeSaying640() });
    const broken = Uint8Array.from(webp);
    broken[12 + 8 + 3] = broken[12 + 8 + 3]! ^ 0xff; // code de départ VP8 (9d 01 2a) abîmé
    await expectRejected(importAs("abime.webp", concat(broken, html())), UNREADABLE_FILE);
    expect(hook.copies).toHaveLength(1);
  });

  it("copie au nom déjà pris (EEXIST) : ce fichier-là n'est pas supprimé, échec qui n'est pas un refus", async () => {
    hook.failWrite = "EEXIST"; // la panne simulée laisse 10 octets : « le fichier d'un autre »
    const error = await importAs("a.webp", concat(webp, html())).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(MediaRejectedError);
    expect(hook.copies).toHaveLength(1);
    expect(await filesIn(incomingDir())).toEqual([path.basename(hook.copies[0]!)]);
    expect((await readFile(hook.copies[0]!)).length).toBe(10);
  });

  it("isolation : un WebP suivi d'octets accepté pour le client A reste invisible pour le client B", async () => {
    const { media } = await importAs("a.webp", concat(webp, html()));
    await expect(data.media.get(b.ctx.b, media.id)).rejects.toThrow(NotFoundError);
    expect(await data.media.list(b.ctx.b)).toEqual([]);
    expect((await data.media.list(b.ctx.a)).map((m) => m.id)).toEqual([media.id]);
  });
});

// ─── (2) et (3) Sortie d'erreur : coupée = refus, UTF-8 entier ──────────────

let emitterCount = 0;
/**
 * Faux programme qui écrit `pieces` (octets) sur sa sortie d'erreur en
 * écritures séparées (pause de `pauseMs` entre deux), puis sort avec `code`.
 */
async function emitting(pieces: Buffer[], options: { pauseMs?: number; code?: number } = {}): Promise<string> {
  const n = ++emitterCount;
  const dataFile = path.join(scratch, `emetteur-${n}.json`);
  await writeFile(dataFile, JSON.stringify(pieces.map((p) => p.toString("base64"))));
  const js = path.join(scratch, `emetteur-${n}.cjs`);
  await writeFile(
    js,
    [
      'const fs = require("node:fs");',
      "const wait = new Int32Array(new SharedArrayBuffer(4));",
      `const pieces = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));`,
      "pieces.forEach((p, i) => {",
      `  if (i > 0 && ${options.pauseMs ?? 0} > 0) Atomics.wait(wait, 0, 0, ${options.pauseMs ?? 0});`,
      '  fs.writeSync(2, Buffer.from(p, "base64"));',
      "});",
      `process.exitCode = ${options.code ?? 0};`,
    ].join("\n"),
  );
  return script(`emetteur-${n}`, `exec ${shellQuote(process.execPath)} ${shellQuote(js)} ${shellQuote(dataFile)}`);
}

const ERROR_LINE = "[webp @ 0x55d0c0ffee00] Invalid start code 0x2a0162";
const ALL_KINDS: MediaInputType[] = ["image/jpeg", "image/png", "image/webp", "image", "video", "video/mp4"];

const decodes = (ffmpeg: string, kind: MediaInputType) =>
  checkDecodes(ffmpeg, path.join(scratch, "sans-importance"), kind, 20_000).then(
    () => "accepté",
    (e: unknown) => (e instanceof MediaToolError ? "refusé" : `autre erreur ${String(e)}`),
  );

/** Verdict de la recompression et de la version longue avec ce faux ffmpeg. */
async function videoVerdicts(ffmpeg: string): Promise<string[]> {
  const out = path.join(scratch, "sortie.mp4");
  const verdict = (p: Promise<void>) =>
    p.then(
      () => "accepté",
      (e: unknown) => (e instanceof MediaToolError ? "refusé" : `autre erreur ${String(e)}`),
    );
  return [
    await verdict(recompressVideo(ffmpeg, out, out, { width: 640, height: 480 }, 20_000)),
    await verdict(makeVideoLoop(ffmpeg, out, out, 2, 20_000)),
  ];
}

describe("T163 : sortie d'erreur coupée, toujours un refus", () => {
  it("vraie erreur suivie de plus de 2000 retours à la ligne : refusé pour tous les formats, recompression et version longue", async () => {
    const fake = await emitting([Buffer.from(`${ERROR_LINE}\n${"\n".repeat(2100)}`)]);
    for (const kind of ALL_KINDS) expect(await decodes(fake, kind), kind).toBe("refusé");
    expect(await videoVerdicts(fake)).toEqual(["refusé", "refusé"]);
  }, 60_000);

  it("seuls des blancs (retours à la ligne, espaces, tabulations) au-delà de 2000 caractères : refusé ; 2000 pile : accepté", async () => {
    const blanks = (n: number) => Buffer.from(" \t\r\n".repeat(Math.ceil(n / 4)).slice(0, n));
    const over = await emitting([blanks(2001)]);
    const exact = await emitting([blanks(2000)]);
    const newlines = await emitting([Buffer.from("\n".repeat(5000))], { pauseMs: 0 });
    for (const kind of ALL_KINDS) {
      expect(await decodes(over, kind), kind).toBe("refusé");
      expect(await decodes(newlines, kind), kind).toBe("refusé");
      expect(await decodes(exact, kind), kind).toBe("accepté");
    }
    expect(await videoVerdicts(over)).toEqual(["refusé", "refusé"]);
    expect(await videoVerdicts(exact)).toEqual(["accepté", "accepté"]);
  }, 60_000);

  it("même sortie envoyée en plusieurs morceaux (coupe au milieu, octet par octet) : refusé", async () => {
    const text = Buffer.from(`${ERROR_LINE}\n${"\n".repeat(2100)}`);
    for (const pieces of [
      [text.subarray(0, 1000), text.subarray(1000)],
      [text.subarray(0, text.length - 2000), text.subarray(text.length - 2000)],
      Array.from({ length: 300 }, (_, i) => text.subarray(i * 8, (i + 1) * 8)),
    ]) {
      const fake = await emitting(pieces, { pauseMs: 1 });
      expect(await decodes(fake, "image/png")).toBe("refusé");
      expect(await decodes(fake, "video")).toBe("refusé");
    }
  }, 60_000);

  it("le refus le dit dans le journal technique : « sortie d'erreur coupée » et la fin gardée", async () => {
    const fake = await emitting([Buffer.from(`${ERROR_LINE}\n${"\n".repeat(2100)}`)]);
    const error = await checkDecodes(fake, path.join(scratch, "x"), "image/jpeg", 20_000).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MediaToolError);
    expect((error as MediaToolError).details).toBe("[sortie d'erreur coupée]");
    expect((error as MediaToolError).crashed).toBe(false);
    expect((error as MediaToolError).timedOut).toBe(false);
    const long = await emitting([Buffer.from(`${ERROR_LINE}\n${"x".repeat(3000)}`)]);
    const error2 = await checkDecodes(long, path.join(scratch, "x"), "image/png", 20_000).catch((e: unknown) => e);
    expect((error2 as MediaToolError).details).toBe(`[sortie d'erreur coupée] ${"x".repeat(2000)}`);
  });

  it("sortie vide, ou courte et vide une fois nettoyée : acceptée comme avant (rien ne change pour une image normale)", async () => {
    const silent = await emitting([]);
    const fewBlanks = await emitting([Buffer.from("\n\n  \n")]);
    for (const kind of ALL_KINDS) {
      expect(await decodes(silent, kind), kind).toBe("accepté");
      expect(await decodes(fewBlanks, kind), kind).toBe("accepté");
    }
    expect(await videoVerdicts(silent)).toEqual(["accepté", "accepté"]);
  }, 60_000);

  it.runIf(HAS_FFMPEG)("parcours d'envoi complet : JPEG, PNG et WebP refusés « fichier illisible » si la sortie est coupée, même vide", async () => {
    const png = await generated("entier.png", ["-f", "lavfi", "-i", "testsrc2=size=64x48:rate=1", "-frames:v", "1"]);
    const fake = await emitting([Buffer.from("\n".repeat(2500))]);
    deps.tools = async () => ({ ...realTools, ffmpeg: fake });
    for (const [name, file] of [
      ["a.jpg", jpeg],
      ["a.png", png],
      ["b.png", concat(png, html())],
      ["a.webp", webp],
      ["b.webp", concat(webp, html())],
    ] as const) {
      expect(await rejection(importAs(name, file)), name).toBe(UNREADABLE_FILE);
    }
    await expectNothingLeft();
  }, 60_000);
});

describe("T163 : sortie d'erreur lue en UTF-8 sans casser un caractère coupé", () => {
  const cases: { label: string; text: string; char: string; splitAt: number[] }[] = [
    { label: "« é » (2 octets) coupé au milieu", text: "Données abîmées : é", char: "é", splitAt: [1] },
    { label: "« € » (3 octets) coupé après 1 et 2 octets", text: "Somme 12 € perdue", char: "€", splitAt: [1, 2] },
    { label: "emoji (4 octets) coupé en trois", text: "Image 🖼 illisible", char: "🖼", splitAt: [1, 3] },
  ];

  for (const { label, text, char, splitAt } of cases) {
    it(`${label}, en écritures séparées : pas de caractère de remplacement (succès et échec du programme)`, async () => {
      const bytes = Buffer.from(text);
      const start = bytes.indexOf(Buffer.from(char));
      const cuts = [start + splitAt[0]!, ...splitAt.slice(1).map((s) => start + s)];
      const pieces = [0, ...cuts].map((from, i) => bytes.subarray(from, cuts[i] ?? bytes.length));
      expect(Buffer.concat(pieces)).toEqual(bytes);
      expect(pieces.length).toBe(splitAt.length + 1);

      const ok = await emitting(pieces, { pauseMs: 30 });
      const r = await runToolDetailed(ok, [], { timeoutMs: 20_000 });
      expect(r.stderr).toBe(text);
      expect(r.stderr.includes("\ufffd")).toBe(false);
      expect(r.stderrTruncated).toBe(false);

      const failing = await emitting(pieces, { pauseMs: 30, code: 1 });
      const error = await runToolDetailed(failing, [], { timeoutMs: 20_000 }).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(MediaToolError);
      expect((error as MediaToolError).details).toBe(text);

      const decoding = await checkDecodes(ok, path.join(scratch, "x"), "image/jpeg", 20_000).catch((e: unknown) => e);
      expect((decoding as MediaToolError).details).toBe(text);
    });
  }

  it("2000 « é » écrits octet par octet : 2000 caractères, pas de coupe signalée, aucun caractère de remplacement", async () => {
    const text = "é".repeat(2000);
    const bytes = Buffer.from(text);
    const fake = await emitting(Array.from({ length: bytes.length }, (_, i) => bytes.subarray(i, i + 1)));
    const r = await runToolDetailed(fake, [], { timeoutMs: 20_000 });
    expect(r.stderr).toBe(text);
    expect(r.stderrTruncated).toBe(false);
  }, 60_000);
});

// ─── (4) JPEG à l'EXIF mal formé ─────────────────────────────────────────────

/** JPEG dont le premier bloc après SOI est un APP1 « Exif\0\0 » suivi de `tiff`. */
function jpegWithExif(image: Uint8Array, tiff: Uint8Array): Uint8Array {
  const payload = concat(ascii("Exif\0\0"), tiff);
  const head = Uint8Array.from([0xff, 0xe1, 0, 0]);
  new DataView(head.buffer).setUint16(2, payload.length + 2);
  return concat(image.subarray(0, 2), head, payload, image.subarray(2));
}

/** En-tête TIFF invalide (ni « II* » ni « MM* »), suivi d'un répertoire vide. */
const BAD_TIFF = concat(ascii("XXXX"), Uint8Array.from([0, 0, 0, 8, 0, 0, 0, 0, 0, 0]));
/** TIFF valide minimal (grand-boutiste, un répertoire vide). */
const GOOD_TIFF = Uint8Array.from([0x4d, 0x4d, 0, 0x2a, 0, 0, 0, 8, 0, 0, 0, 0, 0, 0]);

describe.runIf(HAS_FFMPEG)("T163 : JPEG à l'EXIF mal formé (vrai ffmpeg)", () => {
  it("garde-fous : le même JPEG sans EXIF, ou avec un EXIF bien formé, est accepté", async () => {
    expect((await importAs("sans-exif.jpg", jpeg)).media.mimeType).toBe("image/jpeg");
    expect((await importAs("exif-ok.jpg", jpegWithExif(jpeg, GOOD_TIFF))).media.mimeType).toBe("image/jpeg");
  });

  it("LIMITE (constat) : JPEG entier à l'en-tête TIFF invalide refusé aujourd'hui « fichier illisible », jamais une erreur de traitement", async () => {
    // ffmpeg 6.1 décode l'image mais écrit « mjpeg: invalid TIFF header in EXIF data » au niveau
    // « error » : refus (le filtre EXIF de T114 ne vaut que pour le WebP). Pas de changement ici.
    await expectRejected(importAs("exif-mal-forme.jpg", jpegWithExif(jpeg, BAD_TIFF)), UNREADABLE_FILE);
  });

  it.fails("LIMITE — JPEG à l'EXIF mal formé refusé", async () => {
    const { media } = await importAs("exif-mal-forme.jpg", jpegWithExif(jpeg, BAD_TIFF));
    expect(media.mimeType).toBe("image/jpeg");
  });
});
