// QA T163 (tour 1) : cas limites des reprises des images coupées.
// - WebP « réels » au conteneur étendu (VP8X) avec transparence (ALPH),
//   profil couleur (ICCP), EXIF, XMP, bloc inconnu, blocs impairs complétés :
//   jamais refusés à tort, bornés à leur taille RIFF, coupés = refusés.
// - Bornes RIFF : fichier de 12 octets, 0xFFFFFFFF, dernier bloc impair sans
//   octet de complément, ±1 octet.
// - Copie de travail `.part` : envois simultanés (A et B), copie d'un autre
//   jamais touchée, disque plein, droits refusés, suppression ratée, ffmpeg tué.
// - PNG inchangé (la règle « RIFF ….WEBP » ne vaut que pour le WebP).
// - Sortie d'erreur : UTF-8 à la frontière des 2000 caractères, octet final
//   incomplet, faux ffmpeg qui enveloppe le vrai (vidéo réelle, image réelle).
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDataAccess, NotFoundError, type DataAccess } from "@/server/auth";
import { jobs, media as mediaTable } from "@/server/db/schema";
import { closeSharedDatabase, createBench, type Bench } from "@/worker/test-utils";
import { ANIMATED_IMAGE, SERVER_FULL, SERVER_PROCESSING_ERROR, webpEndOffset } from "./formats";
import {
  importMedia,
  MediaProcessingError,
  MediaRejectedError,
  StorageFullError,
  UNREADABLE_FILE,
  type MediaServiceDeps,
} from "./import";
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

/** Pannes injectées sur la copie de travail `.part` (écriture après 10 octets, suppression). */
const hook = vi.hoisted(() => ({
  failWrite: undefined as string | undefined,
  failRm: undefined as string | undefined,
  copies: [] as string[],
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const fail = (code: string) => Object.assign(new Error(`${code}: panne simulée`), { code });
  const writeFile = (async (file: unknown, data: unknown, ...rest: unknown[]) => {
    if (String(file).endsWith(".part")) {
      hook.copies.push(String(file));
      if (hook.failWrite) {
        await (actual.writeFile as (...a: unknown[]) => Promise<void>)(file, (data as Uint8Array).subarray(0, 10), ...rest);
        throw fail(hook.failWrite);
      }
    }
    return (actual.writeFile as (...a: unknown[]) => Promise<void>)(file, data, ...rest);
  }) as typeof actual.writeFile;
  const rm = (async (target: unknown, ...rest: unknown[]) => {
    if (hook.failRm && hook.copies.includes(String(target))) throw fail(hook.failRm);
    return (actual.rm as (...a: unknown[]) => Promise<void>)(target, ...rest);
  }) as typeof actual.rm;
  return { ...actual, default: { ...actual, writeFile, rm }, writeFile, rm };
});

const { chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } = fsPromises;

let b: Bench;
let data: DataAccess;
let deps: MediaServiceDeps;
let realTools: MediaTools;
let scratch: string;
/** Bloc « VP8 » (avec perte) d'un WebP 64 × 48 produit par ffmpeg. */
let vp8Chunk: Uint8Array;
/** Bloc « VP8L » (sans perte, avec transparence) d'un WebP 64 × 48 produit par ffmpeg. */
let vp8lChunk: Uint8Array;
/** WebP simple sans perte avec transparence (VP8L seul), tel que produit par ffmpeg. */
let webpLosslessAlpha: Uint8Array;
let webp: Uint8Array;
let png: Uint8Array;
let mp4: Uint8Array;

async function generated(name: string, args: string[]): Promise<Uint8Array> {
  const out = path.join(scratch, name);
  const r = spawnSync(TEST_FFMPEG, ["-v", "error", "-y", ...args, out], { stdio: ["ignore", "ignore", "pipe"] });
  if (r.status !== 0) throw new Error(`ffmpeg : ${r.stderr?.toString()}`);
  return new Uint8Array(await readFile(out));
}

const W = 64;
const H = 48;

beforeAll(async () => {
  realTools = await detectMediaTools();
  scratch = await mkdtemp(path.join(tmpdir(), "tevee-t163-qa-"));
  if (HAS_FFMPEG) {
    const src = ["-f", "lavfi", "-i", `testsrc2=size=${W}x${H}:rate=1`, "-frames:v", "1"];
    webp = await generated("petit.webp", src);
    vp8Chunk = webp.subarray(12);
    webpLosslessAlpha = await generated("sans-perte-alpha.webp", [
      "-f", "lavfi", "-i", `testsrc2=size=${W}x${H}:rate=1,format=rgba`, "-frames:v", "1", "-lossless", "1",
    ]);
    vp8lChunk = webpLosslessAlpha.subarray(12);
    png = await generated("petit.png", src);
    mp4 = await generated("court.mp4", [
      "-f", "lavfi", "-i", "testsrc=size=160x120:rate=10", "-t", "1",
      "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p",
    ]);
  }
}, 60_000);
beforeEach(async () => {
  hook.failWrite = undefined;
  hook.failRm = undefined;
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

async function expectNothingLeft(except: string[] = []) {
  expect(await b.handle.db.select().from(mediaTable)).toHaveLength(0);
  expect(await b.handle.db.select().from(jobs)).toHaveLength(0);
  expect((await filesIn(incomingDir())).sort()).toEqual([...except].sort());
}

async function rejection(promise: Promise<unknown>): Promise<string> {
  const error = await promise.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(MediaRejectedError);
  return (error as Error).message;
}

async function script(name: string, body: string): Promise<string> {
  const file = path.join(scratch, name);
  await writeFile(file, `#!/bin/sh\n${body}\n`);
  await chmod(file, 0o755);
  return file;
}

/** ffmpeg espion : note le fichier décodé (`-i`) et sa taille, puis lance le vrai ffmpeg. */
async function spyFfmpeg(name: string) {
  const log = path.join(scratch, `${name}.log`);
  await writeFile(log, "");
  const bin = await script(
    name,
    [
      'in=""; prev=""',
      'for a in "$@"; do if [ "$prev" = "-i" ]; then in="$a"; fi; prev="$a"; done',
      `printf '%s|%s\\n' "$in" "$(wc -c < "$in" | tr -d ' ')" >> ${shellQuote(log)}`,
      `exec ${shellQuote(TEST_FFMPEG)} "$@"`,
    ].join("\n"),
  );
  const calls = async () =>
    (await readFile(log, "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [input = "", size = ""] = line.split("|");
        return { input, size: Number(size) };
      });
  return { bin, calls };
}

const u32le = (n: number) => {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, n >>> 0, true);
  return out;
};
const riffSize = (file: Uint8Array) => new DataView(file.buffer, file.byteOffset, file.byteLength).getUint32(4, true);

/** Bloc RIFF : type, taille (sans complément), données, octet de complément si la taille est impaire. */
function chunk(type: string, payload: Uint8Array, pad = true): Uint8Array {
  return concat(ascii(type), u32le(payload.length), payload, pad && payload.length % 2 ? new Uint8Array(1) : new Uint8Array(0));
}

/** WebP : « RIFF », taille réelle (ou `announced`), « WEBP », blocs. */
function webpOf(body: Uint8Array, announced = 4 + body.length): Uint8Array {
  return concat(ascii("RIFF"), u32le(announced), ascii("WEBP"), body);
}

/** En-tête étendu VP8X (10 octets) : drapeaux, largeur - 1 et hauteur - 1 sur 3 octets. */
function vp8x(flags: number): Uint8Array {
  const p = new Uint8Array(10);
  p[0] = flags;
  p[4] = (W - 1) & 0xff;
  p[5] = ((W - 1) >> 8) & 0xff;
  p[7] = (H - 1) & 0xff;
  p[8] = ((H - 1) >> 8) & 0xff;
  return chunk("VP8X", p);
}

const FLAG_ICC = 0x20;
const FLAG_ALPHA = 0x10;
const FLAG_EXIF = 0x08;
const FLAG_XMP = 0x04;

/** Transparence brute (méthode 0) : 1 octet d'en-tête + W × H octets → 3073 octets, bloc impair. */
const alph = () => concat(Uint8Array.from([0]), Uint8Array.from({ length: W * H }, (_, i) => (i * 7) % 256));
/** Profil couleur factice de 129 octets (impair) : ffmpeg ne fait que le joindre. */
const icc = () => Uint8Array.from({ length: 129 }, (_, i) => i);
/** EXIF minimal bien formé (TIFF petit-boutiste, répertoire vide) + 1 octet : 15 octets, impair. */
const exif = () => concat(ascii("II*\0"), u32le(8), Uint8Array.from([0, 0]), u32le(0), Uint8Array.from([0]));
/** XMP de 37 octets (impair). */
const xmp = (text = '<x:xmpmeta xmlns:x="adobe:ns:meta/"/>') => ascii(text);

/** WebP « réels » au conteneur étendu, tous bien formés (blocs impairs complétés). */
function legitWebps(): [string, Uint8Array][] {
  return [
    ["VP8X seul, avec perte", webpOf(concat(vp8x(0), vp8Chunk))],
    ["VP8X + transparence ALPH (bloc impair)", webpOf(concat(vp8x(FLAG_ALPHA), chunk("ALPH", alph()), vp8Chunk))],
    [
      "VP8X + ICCP + ALPH + VP8 + EXIF + XMP (avec perte, blocs impairs)",
      webpOf(
        concat(
          vp8x(FLAG_ICC | FLAG_ALPHA | FLAG_EXIF | FLAG_XMP),
          chunk("ICCP", icc()),
          chunk("ALPH", alph()),
          vp8Chunk,
          chunk("EXIF", exif()),
          chunk("XMP ", xmp()),
        ),
      ),
    ],
    [
      "VP8X + ICCP + VP8L + EXIF + XMP (sans perte, transparence)",
      webpOf(
        concat(
          vp8x(FLAG_ICC | FLAG_ALPHA | FLAG_EXIF | FLAG_XMP),
          chunk("ICCP", icc()),
          vp8lChunk,
          chunk("EXIF", exif()),
          chunk("XMP ", xmp()),
        ),
      ),
    ],
    ["VP8X + bloc inconnu impair en fin", webpOf(concat(vp8x(0), vp8Chunk, chunk("ABCD", ascii("xyz"))))],
    ["VP8L simple sans perte avec transparence (ffmpeg)", webpLosslessAlpha],
  ];
}

/** Débuts des blocs d'un WebP (après « WEBP »), et fin. */
function chunkStarts(file: Uint8Array): number[] {
  const out: number[] = [];
  let at = 12;
  while (at + 8 <= file.length) {
    out.push(at);
    const n = new DataView(file.buffer, file.byteOffset, file.byteLength).getUint32(at + 4, true);
    at += 8 + n + (n & 1);
  }
  out.push(at);
  return out;
}

/** Points de coupe : chaque début de bloc ±1, en-tête de bloc coupé, et le dernier octet. */
function cutsOf(file: Uint8Array): number[] {
  const cuts = new Set<number>();
  for (const s of chunkStarts(file)) for (const d of [-1, 0, 1, 4, 9]) cuts.add(s + d);
  cuts.add(file.length - 1);
  cuts.add(Math.floor(file.length / 2));
  return [...cuts].filter((c) => c >= 12 && c < file.length).sort((x, y) => x - y);
}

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

/** `.part` d'un autre envoi en cours (écrit hors du crochet `writeFile`). */
async function foreignPart(): Promise<string> {
  await mkdir(incomingDir(), { recursive: true });
  const name = "00000000-0000-4000-8000-000000000abc.part";
  writeFileSync(path.join(incomingDir(), name), "envoi d'un autre client en cours");
  expect(isIncomingPartName(name)).toBe(true);
  return name;
}

// ─── WebP réels (VP8X, métadonnées) : pas de faux refus, bornes ────────────

describe.runIf(HAS_FFMPEG)("QA T163 : WebP au conteneur étendu (ALPH, ICCP, EXIF, XMP), vrai ffmpeg", () => {
  it("garde-fous : chaque WebP est bien formé, se décode avec ffmpeg seul, et sa taille RIFF est la sienne (paire)", async () => {
    for (const [label, file] of legitWebps()) {
      expect(riffSize(file) + 8, label).toBe(file.length);
      expect(riffSize(file) % 2, label).toBe(0);
      expect(chunkStarts(file).at(-1), label).toBe(file.length);
      expect(await ffmpegAlone("garde-fou.webp", file), label).toBe("accepté");
    }
  }, 60_000);

  it("WebP entier : accepté, décodé directement ; suivi de HTML : accepté, copie limitée exactement à l'image, supprimée", async () => {
    const spy = await spyFfmpeg("espion-vp8x");
    deps.tools = async () => ({ ...realTools, ffmpeg: spy.bin });
    for (const [label, file] of legitWebps()) {
      expect(webpEndOffset(file), label).toBe(file.length);
      expect((await importAs("entier.webp", file)).media.mimeType, label).toBe("image/webp");
      const withTail = concat(file, html());
      expect((await importAs("suivi.webp", withTail)).media.sizeBytes, label).toBe(withTail.length);
    }
    const calls = await spy.calls();
    expect(calls).toHaveLength(2 * legitWebps().length);
    // Une copie par fichier suivi d'octets, aucune pour le fichier entier (décodé tel quel).
    expect(hook.copies).toHaveLength(legitWebps().length);
    legitWebps().forEach(([label, file], i) => {
      expect(hook.copies.includes(calls[2 * i]!.input), label).toBe(false);
      expect(calls[2 * i]!.size, label).toBe(file.length);
      expect(calls[2 * i + 1]!.input, label).toBe(hook.copies[i]);
      expect(calls[2 * i + 1]!.size, label).toBe(file.length);
    });
    expect(await filesIn(incomingDir())).toEqual([]);
  }, 120_000);

  it("WebP entier suivi d'un autre WebP au conteneur étendu (pile à la fin) : accepté", async () => {
    const all = legitWebps().map(([, f]) => f);
    for (let i = 0; i < all.length; i++) {
      const file = concat(all[i]!, all[(i + 1) % all.length]!);
      expect((await importAs("deux.webp", file)).media.mimeType, String(i)).toBe("image/webp");
    }
    expect(await filesIn(incomingDir())).toEqual([]);
  }, 120_000);

  it("coupé à chaque frontière de bloc (±1, en-tête de bloc coupé) : null seul et suivi du même WebP entier", () => {
    for (const [label, file] of legitWebps()) {
      for (const cut of cutsOf(file)) {
        expect(webpEndOffset(file.subarray(0, cut)), `${label} seul ${cut}`).toBeNull();
        expect(webpEndOffset(concat(file.subarray(0, cut), file)), `${label} + entier ${cut}`).toBeNull();
        expect(webpEndOffset(concat(file.subarray(0, cut), webp)), `${label} + WebP simple ${cut}`).toBeNull();
      }
    }
  });

  it("coupé (dans ALPH, dans l'image, dans EXIF/XMP après l'image) puis WebP entier, ou seul : refusé « fichier illisible »", async () => {
    for (const [label, file] of legitWebps()) {
      const starts = chunkStarts(file);
      for (const cut of [Math.min(starts[2] ?? 30, file.length - 30), file.length - 20, file.length - 1]) {
        expect(await rejection(importAs("coupe.webp", file.subarray(0, cut))), `${label} seul ${cut}`).toBe(UNREADABLE_FILE);
        expect(await rejection(importAs("coupe-entier.webp", concat(file.subarray(0, cut), file))), `${label} + entier ${cut}`).toBe(
          UNREADABLE_FILE,
        );
      }
    }
    await expectNothingLeft();
  }, 180_000);

  it("dernier bloc (XMP) impair sans octet de complément, taille RIFF impaire = fichier : refusé (norme RIFF), alors que ffmpeg seul l'acceptait", async () => {
    // Constat d'un changement voulu (brief : « suivre la norme RIFF ») ; libwebp (navigateurs) refuse aussi ce fichier.
    const body = concat(vp8x(FLAG_XMP), vp8Chunk, chunk("XMP ", xmp(), false));
    const file = webpOf(body);
    expect(riffSize(file) % 2).toBe(1);
    expect(riffSize(file) + 8).toBe(file.length);
    expect(webpEndOffset(file)).toBeNull();
    expect(await ffmpegAlone("xmp-sans-complement.webp", file)).toBe("accepté");
    expect(await rejection(importAs("xmp-sans-complement.webp", file))).toBe(UNREADABLE_FILE);
    // Avec l'octet de complément (taille RIFF toujours impaire) : accepté.
    expect((await importAs("xmp-complement.webp", concat(file, new Uint8Array(1)))).media.mimeType).toBe("image/webp");
    // Sans ffmpeg : rien ne change, accepté comme avant.
    deps.tools = async () => ({ ...realTools, ffmpeg: null });
    expect((await importAs("xmp-sans-complement.webp", file)).media.mimeType).toBe("image/webp");
  }, 60_000);

  it("LIMITE (constat, écrite dans decisions.md) : un XMP qui contient le texte « RIFF….WEBP » fait refuser un WebP entier", async () => {
    const trap = webpOf(concat(vp8x(FLAG_XMP), vp8Chunk, chunk("XMP ", xmp("<x>RIFF\u0000\u0000\u0000\u0000WEBP</x>"))));
    expect(webpEndOffset(trap)).toBeNull();
    expect(await rejection(importAs("xmp-riff.webp", trap))).toBe(UNREADABLE_FILE);
    // « RIFF » et « WEBP » séparés d'une autre distance, ou « RIFF WEBP » : accepté.
    for (const text of ["<x>RIFF WEBP</x>", "<x>RIFF\u0000\u0000\u0000\u0000\u0000WEBP</x>", "<x>RIFF\u0000\u0000\u0000WEBP</x>"]) {
      const ok = webpOf(concat(vp8x(FLAG_XMP), vp8Chunk, chunk("XMP ", xmp(text))));
      expect(webpEndOffset(ok), text).toBe(ok.length);
      expect((await importAs("xmp-ok.webp", ok)).media.mimeType, text).toBe("image/webp");
    }
  }, 60_000);
});

// ─── Bornes RIFF de l'envoi ───────────────────────────────────────────────

describe.runIf(HAS_FFMPEG)("QA T163 : bornes RIFF à l'envoi", () => {
  it("fichier de 12 octets (« WEBP » seul, taille 4) et taille 0xFFFFFFFF sur 12 octets : refusés, rien ne reste", async () => {
    const twelve = webpOf(new Uint8Array(0));
    expect(twelve.length).toBe(12);
    expect(webpEndOffset(twelve)).toBe(12);
    expect(await rejection(importAs("douze.webp", twelve))).toBe(UNREADABLE_FILE);
    const huge = webpOf(new Uint8Array(0), 0xffffffff);
    expect(webpEndOffset(huge)).toBeNull();
    expect(await rejection(importAs("enorme.webp", huge))).toBe(UNREADABLE_FILE);
    expect(await rejection(importAs("enorme-suivi.webp", concat(huge, webp)))).toBe(UNREADABLE_FILE);
    await expectNothingLeft();
  });

  it("taille 4 (« WEBP » seul) suivie d'un WebP entier : refusé (en-tête RIFF à l'octet 12, pile à la fin : la copie de 12 octets est décodée)", async () => {
    const file = concat(webpOf(new Uint8Array(0)), webp);
    expect(webpEndOffset(file)).toBe(12);
    expect(await rejection(importAs("vide-puis-entier.webp", file))).toBe(UNREADABLE_FILE);
    expect(hook.copies).toHaveLength(1);
    await expectNothingLeft();
  });

  it("taille annoncée de l'image ±1, ±2, -3 avec des octets en trop : exacte (ou -1 complétée) acceptée, plus courte refusée", async () => {
    const size = riffSize(webp);
    const tail = concat(new Uint8Array(4), html());
    expect((await importAs("exacte.webp", concat(webp, tail))).media.mimeType).toBe("image/webp");
    // Plus courte de 1 : impaire, l'octet de complément ramène pile à la fin de l'image : acceptée.
    const minusOne = concat(Uint8Array.from(webp), tail);
    new DataView(minusOne.buffer).setUint32(4, size - 1, true);
    expect(webpEndOffset(minusOne)).toBe(webp.length);
    expect((await importAs("moins-un.webp", minusOne)).media.mimeType).toBe("image/webp");
    for (const announced of [size - 2, size - 3]) {
      const file = concat(Uint8Array.from(webp), tail);
      new DataView(file.buffer).setUint32(4, announced, true);
      expect(await rejection(importAs("courte.webp", file)), String(announced)).toBe(UNREADABLE_FILE);
    }
    // Plus longue de 1 (impaire → +2 avec le complément) ou de 2 : les octets nuls de la fin sont dans la copie.
    for (const announced of [size + 1, size + 2]) {
      const file = concat(Uint8Array.from(webp), tail);
      new DataView(file.buffer).setUint32(4, announced, true);
      expect(webpEndOffset(file), String(announced)).toBe(webp.length + 2);
    }
    expect(await filesIn(incomingDir())).toEqual([]);
  });

  it("WebP animé suivi d'octets ou coupé puis entier : toujours « images animées », jamais « fichier illisible »", async () => {
    const anim = webpOf(concat(vp8x(0x02), chunk("ANIM", new Uint8Array(6)), vp8Chunk));
    for (const file of [concat(anim, html()), concat(anim.subarray(0, 25), anim), concat(anim, anim), anim.subarray(0, 21)]) {
      expect(await rejection(importAs("anime.webp", file))).toBe(ANIMATED_IMAGE);
    }
    expect(hook.copies).toEqual([]);
    await expectNothingLeft();
  });
});

// ─── Copie de travail `.part` : isolation et pannes ────────────────────────

describe.runIf(HAS_FFMPEG)("QA T163 : copie de travail du WebP, envois simultanés et pannes", () => {
  it("envois simultanés (clients A et B, WebP et PNG suivis d'octets, WebP coupé) : chaque copie est la sienne, bonne taille, toutes supprimées", async () => {
    const spy = await spyFfmpeg("espion-simultane");
    deps.tools = async () => ({ ...realTools, ffmpeg: spy.bin });
    const [, full] = legitWebps()[2]!;
    const jobsList = [
      { name: "a1.webp", file: concat(webp, html()), ctx: b.ctx.a, ok: true },
      { name: "b1.webp", file: concat(full, html()), ctx: b.ctx.b, ok: true },
      { name: "a2.png", file: concat(png, html()), ctx: b.ctx.a, ok: true },
      { name: "b2.webp", file: concat(webpLosslessAlpha, webp), ctx: b.ctx.b, ok: true },
      { name: "a3.webp", file: concat(full.subarray(0, 900), full), ctx: b.ctx.a, ok: false },
      { name: "b3.webp", file: concat(webp, html(), html()), ctx: b.ctx.b, ok: true },
    ];
    const results = await Promise.allSettled(jobsList.map((j) => importAs(j.name, j.file, j.ctx)));
    results.forEach((r, i) => {
      expect(r.status, jobsList[i]!.name).toBe(jobsList[i]!.ok ? "fulfilled" : "rejected");
      if (r.status === "rejected") {
        expect(r.reason).toBeInstanceOf(MediaRejectedError);
        expect((r.reason as Error).message).toBe(UNREADABLE_FILE);
      }
    });
    const calls = await spy.calls();
    const copies = calls.filter((c) => hook.copies.includes(c.input));
    // Une copie par fichier suivi d'octets (a1, b1, a2, b2, b3) ; jamais pour a3 (refusé avant ffmpeg).
    expect(calls).toHaveLength(5);
    expect(copies).toHaveLength(5);
    expect(hook.copies).toHaveLength(5);
    expect(hook.copies.every((c) => path.dirname(c) === incomingDir() && isIncomingPartName(path.basename(c)))).toBe(true);
    expect(new Set(copies.map((c) => c.input)).size).toBe(5);
    expect(new Set(hook.copies).size).toBe(hook.copies.length);
    expect(copies.map((c) => c.size).sort((x, y) => x - y)).toEqual(
      [webp.length, full.length, png.length, webpLosslessAlpha.length, webp.length].sort((x, y) => x - y),
    );
    expect(await filesIn(incomingDir())).toEqual([]);
    // Isolation : chacun ne voit que les siens.
    const mineA = (await data.media.list(b.ctx.a)).map((m) => m.id);
    const mineB = (await data.media.list(b.ctx.b)).map((m) => m.id);
    expect(mineA).toHaveLength(2);
    expect(mineB).toHaveLength(3);
    for (const id of mineB) await expect(data.media.get(b.ctx.a, id)).rejects.toThrow(NotFoundError);
    for (const id of mineA) await expect(data.media.get(b.ctx.b, id)).rejects.toThrow(NotFoundError);
  }, 120_000);

  it("le `.part` d'un autre envoi en cours n'est jamais touché (accepté, refusé, ffmpeg qui plante, disque plein)", async () => {
    const other = await foreignPart();
    expect((await importAs("ok.webp", concat(webp, html()))).media.mimeType).toBe("image/webp");
    await b.handle.db.delete(jobs);
    await b.handle.db.delete(mediaTable);
    expect(await rejection(importAs("coupe.webp", concat(webp.subarray(0, 300), webp)))).toBe(UNREADABLE_FILE);
    const crash = await script("ffmpeg-crash", "echo 'Segmentation fault' >&2\nexit 139");
    deps.tools = async () => ({ ...realTools, ffmpeg: crash });
    await expect(importAs("crash.webp", concat(webp, html()))).rejects.toBeInstanceOf(MediaProcessingError);
    deps.tools = async () => realTools;
    hook.failWrite = "ENOSPC";
    await expect(importAs("plein.webp", concat(webp, html()))).rejects.toBeInstanceOf(StorageFullError);
    expect(hook.copies.every((c) => path.basename(c) !== other)).toBe(true);
    await expectNothingLeft([other]);
    expect(await readFile(path.join(incomingDir(), other), "utf8")).toBe("envoi d'un autre client en cours");
  }, 60_000);

  it("écriture de la copie : disque plein → « serveur plein » ; droits refusés → pas un refus ; rien ne reste", async () => {
    hook.failWrite = "ENOSPC";
    const full = await importAs("a.webp", concat(webp, html())).catch((e: unknown) => e);
    expect(full).toBeInstanceOf(StorageFullError);
    expect((full as Error).message).toBe(SERVER_FULL);
    await expectNothingLeft();
    hook.failWrite = "EACCES";
    const denied = await importAs("a.webp", concat(webp, html())).catch((e: unknown) => e);
    expect(denied).toBeInstanceOf(Error);
    expect(denied).not.toBeInstanceOf(MediaRejectedError);
    expect(hook.copies).toHaveLength(2);
    await expectNothingLeft();
  });

  it("suppression de la copie ratée : le résultat ne change pas (accepté, ou refusé « fichier illisible »)", async () => {
    hook.failRm = "EBUSY";
    expect((await importAs("a.webp", concat(webp, html()))).media.mimeType).toBe("image/webp");
    await clearMediaRows();
    const broken = Uint8Array.from(webp);
    broken[12 + 8 + 3] = broken[12 + 8 + 3]! ^ 0xff;
    deps.tools = async () => ({ ...realTools, ffprobe: await probeSaying640() });
    expect(await rejection(importAs("abime.webp", concat(broken, html())))).toBe(UNREADABLE_FILE);
    // Les copies restantes sont des `.part` au nom du serveur : nettoyées par T14g.
    const left = await filesIn(incomingDir());
    expect(left.length).toBeLessThanOrEqual(2);
    expect(left.every(isIncomingPartName)).toBe(true);
  });

  it("ffmpeg tué par un signal pendant le décodage de la copie : erreur de traitement, copie supprimée", async () => {
    const killed = await script("ffmpeg-tue", "kill -KILL $$");
    deps.tools = async () => ({ ...realTools, ffmpeg: killed });
    const error = await importAs("a.webp", concat(webp, html())).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MediaProcessingError);
    expect((error as Error).message).toBe(SERVER_PROCESSING_ERROR);
    expect(hook.copies).toHaveLength(1);
    await expectNothingLeft();
  });
});

async function clearMediaRows() {
  await b.handle.db.delete(jobs);
  await b.handle.db.delete(mediaTable);
  await rm(path.join(b.deps.config.storageDir, "media"), { recursive: true, force: true }).catch(() => undefined);
  await mkdir(incomingDir(), { recursive: true });
}

/** Faux ffprobe qui lit toujours une image de 640 × 480. */
const probeSaying640 = () =>
  script(
    "ffprobe-640",
    `cat <<'JSON'\n{"streams":[{"codec_type":"video","codec_name":"webp","width":640,"height":480}],"format":{}}\nJSON`,
  );

// ─── PNG inchangé ──────────────────────────────────────────────────────────

describe.runIf(HAS_FFMPEG)("QA T163 : PNG inchangé (la règle « RIFF ….WEBP » ne vaut que pour le WebP)", () => {
  it("PNG suivi d'un WebP entier ou coupé, PNG dont un bloc tEXt contient « RIFF….WEBP » : acceptés", async () => {
    const text = concat(ascii("tEXt"), ascii("c\u0000RIFF\u0000\u0000\u0000\u0000WEBP"));
    const textChunk = concat(Uint8Array.from([0, 0, 0, text.length - 4]), text, new Uint8Array(4));
    const withText = concat(png.subarray(0, 33), textChunk, png.subarray(33));
    for (const [name, file] of [
      ["png-puis-webp.png", concat(png, webp)],
      ["png-puis-webp-coupe.png", concat(png, webp.subarray(0, 100))],
      ["png-texte-riff.png", withText],
    ] as const) {
      expect((await importAs(name, file)).media.mimeType, name).toBe("image/png");
    }
    expect(await filesIn(incomingDir())).toEqual([]);
  });

  it("WebP suivi d'un PNG entier : accepté (seule la première image est décodée)", async () => {
    expect((await importAs("webp-puis-png.webp", concat(webp, png))).media.mimeType).toBe("image/webp");
  });
});

// ─── Sortie d'erreur : UTF-8 à la frontière, octet incomplet, faux ffmpeg ───

let emitterCount = 0;
/** Faux programme qui écrit `pieces` sur sa sortie d'erreur en écritures séparées, puis sort avec `code`. */
async function emitting(pieces: Buffer[], options: { pauseMs?: number; code?: number } = {}): Promise<string> {
  const n = ++emitterCount;
  const dataFile = path.join(scratch, `qa-emetteur-${n}.json`);
  await writeFile(dataFile, JSON.stringify(pieces.map((p) => p.toString("base64"))));
  const js = path.join(scratch, `qa-emetteur-${n}.cjs`);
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
  return script(`qa-emetteur-${n}`, `exec ${shellQuote(process.execPath)} ${shellQuote(js)} ${shellQuote(dataFile)}`);
}

/** Coupe `text` (UTF-8) en deux écritures au milieu du caractère qui commence à l'octet `at`. */
function splitInside(text: string, char: string, offsetInChar = 1): Buffer[] {
  const bytes = Buffer.from(text);
  const at = bytes.lastIndexOf(Buffer.from(char)) + offsetInChar;
  return [bytes.subarray(0, at), bytes.subarray(at)];
}

const ALL_KINDS: MediaInputType[] = ["image/jpeg", "image/png", "image/webp", "image", "video", "video/mp4"];
const decodes = (ffmpeg: string, kind: MediaInputType) =>
  checkDecodes(ffmpeg, path.join(scratch, "sans-importance"), kind, 20_000).then(
    () => "accepté",
    (e: unknown) => (e instanceof MediaToolError ? "refusé" : `autre erreur ${String(e)}`),
  );

describe("QA T163 : UTF-8 à la frontière des 2000 caractères", () => {
  it("1999 « a » + « é » coupé en deux écritures : 2000 caractères pile, pas de coupe, « é » entier", async () => {
    const text = `${"a".repeat(1999)}é`;
    const r = await runToolDetailed(await emitting(splitInside(text, "é"), { pauseMs: 20 }), [], { timeoutMs: 20_000 });
    expect(r.stderr).toBe(text);
    expect(r.stderr).toHaveLength(2000);
    expect(r.stderrTruncated).toBe(false);
  });

  it("2000 « a » + « é » coupé : coupe signalée, fin gardée = 1999 « a » + « é », pas de U+FFFD", async () => {
    const text = `${"a".repeat(2000)}é`;
    const r = await runToolDetailed(await emitting(splitInside(text, "é"), { pauseMs: 20 }), [], { timeoutMs: 20_000 });
    expect(r.stderrTruncated).toBe(true);
    expect(r.stderr).toBe(`${"a".repeat(1999)}é`);
    expect(r.stderr.includes("\ufffd")).toBe(false);
  });

  it("emoji (4 octets) coupé en quatre écritures pile à la frontière (1998 « a » + emoji) : entier, pas de coupe", async () => {
    const text = `${"a".repeat(1998)}\u{1F5BC}`;
    const bytes = Buffer.from(text);
    const pieces = [bytes.subarray(0, 1999), bytes.subarray(1999, 2000), bytes.subarray(2000, 2001), bytes.subarray(2001)];
    const r = await runToolDetailed(await emitting(pieces, { pauseMs: 20 }), [], { timeoutMs: 20_000 });
    expect(r.stderr).toBe(text);
    expect(r.stderrTruncated).toBe(false);
  });

  it("1999 « a » + emoji : coupe signalée, emoji entier en fin ; LIMITE (écrite) emoji + 1999 « a » : demi-paire en tête, jamais U+FFFD ; refusés", async () => {
    const atEnd = await emitting(splitInside(`${"a".repeat(1999)}\u{1F5BC}`, "\u{1F5BC}", 2), { pauseMs: 20 });
    const r1 = await runToolDetailed(atEnd, [], { timeoutMs: 20_000 });
    expect(r1.stderrTruncated).toBe(true);
    expect(r1.stderr).toBe(`${"a".repeat(1998)}\u{1F5BC}`);
    const atHead = await emitting(splitInside(`\u{1F5BC}${"a".repeat(1999)}`, "\u{1F5BC}", 2), { pauseMs: 20 });
    const r = await runToolDetailed(atHead, [], { timeoutMs: 20_000 });
    expect(r.stderrTruncated).toBe(true);
    expect(r.stderr).toHaveLength(2000);
    expect(r.stderr.charCodeAt(0)).toBe(0xddbc); // demi-paire basse de U+1F5BC
    expect(r.stderr.slice(1)).toBe("a".repeat(1999));
    expect(r.stderr.includes("\ufffd")).toBe(false);
    const fake = atHead;
    for (const kind of ALL_KINDS) expect(await decodes(fake, kind), kind).toBe("refusé");
  });

  it("2001 « é » écrits octet par octet : coupe signalée, 2000 « é » gardés ; refusé pour tous les formats", async () => {
    const bytes = Buffer.from("é".repeat(2001));
    const fake = await emitting(Array.from({ length: bytes.length }, (_, i) => bytes.subarray(i, i + 1)));
    const r = await runToolDetailed(fake, [], { timeoutMs: 20_000 });
    expect(r.stderrTruncated).toBe(true);
    expect(r.stderr).toBe("é".repeat(2000));
    expect(await decodes(fake, "image/webp")).toBe("refusé");
  }, 60_000);

  it("sortie d'erreur limitée à un octet UTF-8 incomplet (début de « é ») : jamais vide, refusé partout", async () => {
    const fake = await emitting([Buffer.from([0xc3])]);
    const r = await runToolDetailed(fake, [], { timeoutMs: 20_000 });
    expect(r.stderr).not.toBe("");
    for (const kind of ALL_KINDS) expect(await decodes(fake, kind), kind).toBe("refusé");
    const out = path.join(scratch, "sortie.mp4");
    await expect(recompressVideo(fake, out, out, { width: 64, height: 48 }, 20_000)).rejects.toBeInstanceOf(MediaToolError);
    await expect(makeVideoLoop(fake, out, out, 2, 20_000)).rejects.toBeInstanceOf(MediaToolError);
  });

  it("2000 blancs puis 1 octet invalide (0xFF) : refusé ; sortie coupée et code de sortie non nul : refusé, pas un plantage", async () => {
    const fake = await emitting([Buffer.from(" ".repeat(2000)), Buffer.from([0xff])], { pauseMs: 10 });
    expect(await decodes(fake, "image/png")).toBe("refusé");
    const failing = await emitting([Buffer.from("\n".repeat(3000))], { code: 1 });
    const error = await checkDecodes(failing, path.join(scratch, "x"), "video", 20_000).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MediaToolError);
    expect((error as MediaToolError).crashed).toBe(false);
    expect((error as MediaToolError).timedOut).toBe(false);
  });
});

describe.runIf(HAS_FFMPEG)("QA T163 : faux ffmpeg qui enveloppe le vrai (vidéo et image réelles)", () => {
  /** Lance le vrai ffmpeg, puis écrit `tail` sur la sortie d'erreur (code de sortie du vrai). */
  const wrapper = (name: string, tail: string) =>
    script(name, `${shellQuote(TEST_FFMPEG)} "$@"\ncode=$?\nprintf '${tail}' >&2\nexit $code`);

  it("vraie recompression, vraie version longue et vrai décodage, suivis de 2100 retours à la ligne : refusés ; sans eux : acceptés", async () => {
    const input = path.join(scratch, "entree.mp4");
    await writeFile(input, mp4);
    const silent = await wrapper("ffmpeg-enveloppe-muet", "");
    const blanks = await wrapper("ffmpeg-enveloppe-blancs", "\\n".repeat(2100));
    const out = (n: string) => path.join(scratch, n);
    await expect(recompressVideo(silent, input, out("r1.mp4"), { width: 160, height: 120 }, 60_000)).resolves.toBeUndefined();
    await expect(makeVideoLoop(silent, input, out("l1.mp4"), 2, 60_000)).resolves.toBeUndefined();
    await expect(checkDecodes(silent, input, "video/mp4", 60_000)).resolves.toBeUndefined();
    await expect(recompressVideo(blanks, input, out("r2.mp4"), { width: 160, height: 120 }, 60_000)).rejects.toBeInstanceOf(
      MediaToolError,
    );
    await expect(makeVideoLoop(blanks, input, out("l2.mp4"), 2, 60_000)).rejects.toBeInstanceOf(MediaToolError);
    await expect(checkDecodes(blanks, input, "video/mp4", 60_000)).rejects.toBeInstanceOf(MediaToolError);
    // Le vrai ffmpeg a bien écrit la vidéo : seule la sortie d'erreur coupée fait refuser.
    expect((await readFile(out("r2.mp4"))).length).toBeGreaterThan(0);
  }, 120_000);

  it("parcours d'envoi : WebP au conteneur étendu suivi d'octets, décodé par le faux ffmpeg qui noie la sortie : refusé, rien ne reste", async () => {
    const blanks = await wrapper("ffmpeg-enveloppe-blancs-2", " ".repeat(2001));
    deps.tools = async () => ({ ...realTools, ffmpeg: blanks });
    const [, full] = legitWebps()[2]!;
    expect(await rejection(importAs("a.webp", concat(full, html())))).toBe(UNREADABLE_FILE);
    expect(await rejection(importAs("b.webp", full))).toBe(UNREADABLE_FILE);
    expect(hook.copies).toHaveLength(1);
    await expectNothingLeft();
  }, 60_000);
});
