// T213 — QA : cas limites de la sortie d'erreur de ffmpeg coupée aux 2 000
// derniers caractères. Les détails d'un refus (`checkDecodes`, recompression,
// version longue) ne commencent jamais par une moitié d'emoji isolée ; seule
// la tête est touchée (emojis entiers, drapeaux, accents gardés ailleurs) ; le
// préfixe « [sortie d'erreur coupée] » reste ; le refus reste un refus ; une
// sortie non coupée est rendue telle quelle. Depuis le tour 2, la moitié est
// retirée dès la coupe (`runToolDetailed`) : `stderr` et tous les refus (code
// non nul, arrêt brutal compris) en profitent.
// Même faux ffmpeg que `images-coupees.t163.test.ts` (programme qui écrit des
// octets précis sur sa sortie d'erreur). Les caractères sont construits par
// leur numéro (aucun caractère invisible ni moitié d'emoji brute ici).
import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess } from "@/server/auth";
import { jobs, media as mediaTable } from "@/server/db/schema";
import { closeSharedDatabase, createBench, type Bench } from "@/worker/test-utils";
import { importMedia, MediaRejectedError, UNREADABLE_FILE } from "./import";
import { HAS_FFMPEG, shellQuote, TEST_FFMPEG } from "./test-samples";
import {
  checkDecodes,
  detectMediaTools,
  makeVideoLoop,
  MediaToolError,
  recompressVideo,
  runToolDetailed,
  type MediaInputType,
} from "./tools";

let scratch: string;

beforeAll(async () => {
  scratch = await mkdtemp(path.join(tmpdir(), "tevee-t213-qa-"));
});
afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
  await closeSharedDatabase();
});

/** Petit script shell exécutable dans le dossier de travail. */
async function script(name: string, body: string): Promise<string> {
  const file = path.join(scratch, name);
  await writeFile(file, `#!/bin/sh\n${body}\n`);
  await chmod(file, 0o755);
  return file;
}

let emitterCount = 0;
/**
 * Faux programme qui écrit `pieces` (octets) sur sa sortie d'erreur en
 * écritures séparées (pause de `pauseMs` entre deux), puis sort avec `code`
 * (ou s'arrête par le signal `signal`).
 */
async function emitting(
  pieces: Buffer[],
  options: { pauseMs?: number; code?: number; signal?: NodeJS.Signals } = {},
): Promise<string> {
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
      options.signal ? `process.kill(process.pid, ${JSON.stringify(options.signal)});` : "",
    ].join("\n"),
  );
  return script(`emetteur-${n}`, `exec ${shellQuote(process.execPath)} ${shellQuote(js)} ${shellQuote(dataFile)}`);
}

/** Emoji « cadre » U+1F5BC (une paire UTF-16). */
const EMOJI = String.fromCodePoint(0x1f5bc);
/** Moitié basse de cet emoji, telle que la coupe la laisse en tête. */
const LOW = EMOJI.slice(1);
/** Drapeau français : deux indicateurs régionaux, donc deux paires. */
const FLAG = String.fromCodePoint(0x1f1eb, 0x1f1f7);
/** Famille (emojis reliés par des liaisons sans chasse, U+200D). */
const FAMILY = String.fromCodePoint(0x1f469, 0x200d, 0x1f469, 0x200d, 0x1f467);
const NBSP = String.fromCharCode(0xa0);
const REPLACEMENT = String.fromCharCode(0xfffd);
const LONE_HALF = /\p{Surrogate}/u;
const LONE_HALVES = /\p{Surrogate}/gu;
const PREFIX = "[sortie d'erreur coupée]";
const ERROR_LINE = "[webp @ 0x55d0c0ffee00] Invalid start code 0x2a0162";
const ALL_KINDS: MediaInputType[] = ["image/jpeg", "image/png", "image/webp", "image", "video", "video/mp4"];

const count = (text: string, part: string) => text.split(part).length - 1;

/** Refus de `checkDecodes` avec ce faux ffmpeg (un refus est attendu). */
function decodeError(ffmpeg: string, kind: MediaInputType = "image/jpeg"): Promise<MediaToolError> {
  return checkDecodes(ffmpeg, path.join(scratch, "sans-importance"), kind, 20_000).then(
    () => {
      throw new Error(`accepté (${kind}) : un refus était attendu`);
    },
    (e: unknown) => {
      expect(e).toBeInstanceOf(MediaToolError);
      return e as MediaToolError;
    },
  );
}

/** Détails des refus de tous les chemins qui lisent la sortie d'erreur. */
async function allDetails(ffmpeg: string): Promise<string[]> {
  const out = path.join(scratch, "sortie.mp4");
  const refused = (p: Promise<void>) =>
    p.then(
      () => "accepté",
      (e: unknown) => (e instanceof MediaToolError ? e.details : `autre erreur ${String(e)}`),
    );
  const details: string[] = [];
  for (const kind of ALL_KINDS) {
    const error = await decodeError(ffmpeg, kind);
    expect(error.message, kind).toBe(`${ffmpeg} a signalé des erreurs de lecture.`);
    expect(error.crashed, kind).toBe(false);
    expect(error.timedOut, kind).toBe(false);
    details.push(error.details);
  }
  details.push(await refused(recompressVideo(ffmpeg, out, out, { width: 640, height: 480 }, 20_000)));
  details.push(await refused(makeVideoLoop(ffmpeg, out, out, 2, 20_000)));
  return details;
}

/** Tous les chemins refusent avec exactement `expected`. */
async function expectEverywhere(ffmpeg: string, expected: string): Promise<void> {
  const details = await allDetails(ffmpeg);
  expect(details).toEqual(details.map(() => expected));
  for (const d of details) {
    expect(LONE_HALF.test(d)).toBe(false);
    expect(d.isWellFormed()).toBe(true);
  }
}

/** Sortie brute relevée par `runToolDetailed` (coupée ou non). */
async function raw(ffmpeg: string) {
  return runToolDetailed(ffmpeg, [], { timeoutMs: 20_000 });
}

describe("T213 QA : garde-fous", () => {
  it("les caractères construits sont ceux attendus (paires, moitié, drapeau, famille)", () => {
    expect(EMOJI).toHaveLength(2);
    expect(EMOJI.isWellFormed()).toBe(true);
    expect(LOW).toHaveLength(1);
    expect(LOW.charCodeAt(0)).toBeGreaterThanOrEqual(0xdc00);
    expect(LONE_HALF.test(LOW)).toBe(true);
    expect(FLAG).toHaveLength(4);
    expect(FAMILY).toHaveLength(8);
    expect(LONE_HALF.test(`${EMOJI}${FLAG}${FAMILY}`)).toBe(false);
  });
});

describe("T213 QA : coupe au milieu d'un emoji, moitié basse en tête", () => {
  it("coupe à 2 001 caractères (emoji en tout premier) : moitié retirée, refusé partout", async () => {
    const text = `${EMOJI}${"x".repeat(1999)}`;
    expect(text).toHaveLength(2001);
    const fake = await emitting([Buffer.from(text)]);
    const r = await raw(fake);
    expect(r.stderrTruncated).toBe(true);
    // T213 tour 2 : la moitié est retirée dès la coupe (`runToolDetailed`).
    expect(r.stderr).toBe("x".repeat(1999));
    expect(r.stderr).toHaveLength(1999);
    await expectEverywhere(fake, `${PREFIX} ${"x".repeat(1999)}`);
  }, 60_000);

  it("fin de ligne finale (comme ffmpeg) : 2 000 caractères + « \\n » suffisent à couper ; moitié retirée, préfixe gardé", async () => {
    const text = `${EMOJI}${"x".repeat(1998)}\n`;
    expect(text).toHaveLength(2001);
    const fake = await emitting([Buffer.from(text)]);
    const r = await raw(fake);
    expect(r.stderrTruncated).toBe(true);
    expect(r.stderr).toBe("x".repeat(1998));
    expect(r.stderr).toHaveLength(1998);
    await expectEverywhere(fake, `${PREFIX} ${"x".repeat(1998)}`);
  }, 60_000);

  it("sortie coupée faite seulement d'une moitié (puis des blancs) : détails = préfixe seul, toujours refusé", async () => {
    for (const blank of [" ", "\n", "\t"]) {
      const text = `A${EMOJI}${blank.repeat(1999)}`;
      const fake = await emitting([Buffer.from(text)]);
      const r = await raw(fake);
      expect(r.stderrTruncated).toBe(true);
      // Moitié retirée, puis blancs rognés : la fin gardée est vide, mais la
      // sortie reste marquée coupée (et donc refusée).
      expect(r.stderr).toBe("");
      await expectEverywhere(fake, PREFIX);
    }
  }, 60_000);

  it("moitié puis saut de ligne et vraie erreur : la vraie erreur reste, seule la moitié part", async () => {
    const tail = "y".repeat(2002 - 3 - 1 - ERROR_LINE.length - 1);
    const text = `A${EMOJI}\n${ERROR_LINE}\n${tail}`;
    expect(text).toHaveLength(2002);
    const fake = await emitting([Buffer.from(text)]);
    const r = await raw(fake);
    // Moitié retirée à la coupe, puis le saut de ligne de tête est rogné.
    expect(r.stderrTruncated).toBe(true);
    expect(r.stderr).toBe(`${ERROR_LINE}\n${tail}`);
    expect(r.stderr).toHaveLength(2002 - 3 - 1);
    await expectEverywhere(fake, `${PREFIX} ${ERROR_LINE}\n${tail}`);
  }, 60_000);

  it("balayage de la coupe sur une suite d'emojis : moitié retirée seulement quand la coupe tombe au milieu, emojis entiers tous gardés", async () => {
    for (let k = 0; k < 8; k++) {
      const text = `${EMOJI.repeat(1100)}${"b".repeat(k)}`;
      const fake = await emitting([Buffer.from(text)]);
      const r = await raw(fake);
      expect(r.stderrTruncated, `k=${k}`).toBe(true);
      // Garde : la coupe brute tombe au milieu d'un emoji seulement pour k impair.
      expect(text.slice(-2000).startsWith(LOW), `k=${k}`).toBe(k % 2 === 1);
      expect(r.stderr, `k=${k}`).toBe(k % 2 === 1 ? text.slice(-1999) : text.slice(-2000));
      expect(r.stderr, `k=${k}`).toHaveLength(k % 2 === 1 ? 1999 : 2000);
      expect(r.stderr.startsWith(EMOJI), `k=${k}`).toBe(true);
      const kept = r.stderr;
      const error = await decodeError(fake, k % 2 === 0 ? "image/webp" : "image/png");
      expect(error.details, `k=${k}`).toBe(`${PREFIX} ${kept}`);
      expect(count(error.details, EMOJI), `k=${k}`).toBe(Math.floor((2000 - k) / 2));
      expect(LONE_HALF.test(error.details), `k=${k}`).toBe(false);
    }
  }, 120_000);
});

describe("T213 QA : le reste du texte n'est pas touché", () => {
  it("emojis entiers, drapeau, famille, accents et espace insécable plus loin : gardés à l'identique", async () => {
    const middle = `\n${ERROR_LINE} ${EMOJI}${EMOJI} « café » ${FLAG}${NBSP}${FAMILY} fin${EMOJI}`;
    const filler = "x".repeat(2002 - 3 - middle.length);
    const text = `A${EMOJI}${filler}${middle}`;
    expect(text).toHaveLength(2002);
    const fake = await emitting([Buffer.from(text)]);
    const r = await raw(fake);
    expect(r.stderr).toBe(`${filler}${middle}`);
    const expected = `${PREFIX} ${filler}${middle}`;
    await expectEverywhere(fake, expected);
    expect(count(expected, EMOJI)).toBe(3);
    expect(count(expected, FLAG)).toBe(1);
    expect(count(expected, FAMILY)).toBe(1);
    expect(count(expected, NBSP)).toBe(1);
  }, 60_000);

  it("drapeau coupé entre ses deux indicateurs : la moitié part, l'indicateur entier qui suit reste", async () => {
    const second = FLAG.slice(2);
    const midPair = await emitting([Buffer.from(`A${FLAG}${"x".repeat(1997)}`)]);
    expect((await raw(midPair)).stderr).toBe(`${second}${"x".repeat(1997)}`);
    await expectEverywhere(midPair, `${PREFIX} ${second}${"x".repeat(1997)}`);
    const betweenPairs = await emitting([Buffer.from(`A${FLAG}${"x".repeat(1998)}`)]);
    await expectEverywhere(betweenPairs, `${PREFIX} ${second}${"x".repeat(1998)}`);
  }, 60_000);

  it("plusieurs coupes successives (écritures séparées) : jamais plus d'une moitié, en tête, et elle part des détails", async () => {
    const block = Buffer.from(`${EMOJI.repeat(1000)}b`);
    const fake = await emitting([block, block, block], { pauseMs: 30 });
    const r = await raw(fake);
    expect(r.stderrTruncated).toBe(true);
    expect(r.stderr).toBe(`${EMOJI.repeat(999)}b`);
    expect(r.stderr).toHaveLength(1999);
    expect(r.stderr.match(LONE_HALVES)).toBeNull();
    await expectEverywhere(fake, `${PREFIX} ${EMOJI.repeat(999)}b`);
  }, 60_000);

  it("WebP, sortie coupée qui finit par des lignes EXIF connues : lignes gardées (non filtrées), moitié retirée, refusé", async () => {
    const notice = "[webp @ 0x55d0c0ffee00] invalid TIFF header in Exif data";
    const lines = Array.from({ length: 20 }, () => notice).join("\n");
    const filler = "x".repeat(2002 - 3 - 1 - lines.length - 1);
    const fake = await emitting([Buffer.from(`A${EMOJI}${filler}\n${lines}\n`)]);
    const error = await decodeError(fake, "image/webp");
    expect(error.details).toBe(`${PREFIX} ${filler}\n${lines}`);
  }, 60_000);
});

describe("T213 QA : fins incomplètes et sorties non coupées", () => {
  it("sortie coupée qui finit au milieu d'un emoji (octets manquants) : caractère de remplacement, aucune moitié isolée, refusé", async () => {
    const partial = Buffer.from(EMOJI).subarray(0, 3);
    const fake = await emitting([Buffer.from(`A${EMOJI}${"x".repeat(1998)}`), partial], { pauseMs: 30 });
    const r = await raw(fake);
    expect(r.stderrTruncated).toBe(true);
    // La moitié basse de l'emoji arrive en tête de la fin gardée (que les
    // deux écritures soient lues ensemble ou non) et elle est retirée.
    expect(r.stderr).toBe(`${"x".repeat(1998)}${REPLACEMENT}`);
    expect(r.stderr).toHaveLength(1999);
    await expectEverywhere(fake, `${PREFIX} ${"x".repeat(1998)}${REPLACEMENT}`);
  }, 60_000);

  it("moitié haute « isolée » écrite en octets (CESU-8) : le décodage UTF-8 la remplace, jamais de moitié brute ; non coupée → telle quelle", async () => {
    const cesu = Buffer.from([0x78, 0xed, 0xa0, 0xbd, 0xed, 0xb6, 0xbc, 0x79]);
    const fake = await emitting([cesu]);
    const r = await raw(fake);
    expect(r.stderrTruncated).toBe(false);
    expect(r.stderr).toBe(`x${REPLACEMENT.repeat(6)}y`);
    await expectEverywhere(fake, r.stderr);
    const endsHigh = await emitting([Buffer.from("x".repeat(3000)), Buffer.from([0xed, 0xa0, 0xbd])], { pauseMs: 30 });
    const r2 = await raw(endsHigh);
    expect(r2.stderrTruncated).toBe(true);
    expect(LONE_HALF.test(r2.stderr)).toBe(false);
    await expectEverywhere(endsHigh, `${PREFIX} ${r2.stderr}`);
  }, 60_000);

  it("2 000 caractères pile commençant par un emoji (non coupée) : aucun préfixe, texte identique, refusé", async () => {
    const text = `${EMOJI}${"x".repeat(1998)}`;
    expect(text).toHaveLength(2000);
    const fake = await emitting([Buffer.from(text)]);
    const r = await raw(fake);
    expect(r.stderrTruncated).toBe(false);
    expect(r.stderr).toBe(text);
    await expectEverywhere(fake, text);
  }, 60_000);

  it("sortie non coupée avec emojis en tête et en fin, blancs autour : rendue comme avant (seulement rognée)", async () => {
    const text = `${EMOJI} ${ERROR_LINE} ${FLAG}${FAMILY}`;
    const fake = await emitting([Buffer.from(`\n  ${text}\n\n`)]);
    await expectEverywhere(fake, text);
  }, 60_000);

  it("emoji entier juste après une coupe en plusieurs écritures : gardé en tête, préfixe présent une seule fois", async () => {
    const bytes = Buffer.from(`ab${EMOJI}${"x".repeat(1998)}`);
    const fake = await emitting([bytes.subarray(0, 3), bytes.subarray(3, 5), bytes.subarray(5)], { pauseMs: 30 });
    const error = await decodeError(fake);
    expect(error.details).toBe(`${PREFIX} ${EMOJI}${"x".repeat(1998)}`);
    expect(count(error.details, PREFIX)).toBe(1);
  }, 60_000);
});

/** Refus de `runToolDetailed` (un refus est attendu). */
function rawError(ffmpeg: string): Promise<MediaToolError> {
  return raw(ffmpeg).then(
    () => {
      throw new Error("accepté : un refus était attendu");
    },
    (e: unknown) => {
      expect(e).toBeInstanceOf(MediaToolError);
      return e as MediaToolError;
    },
  );
}

describe("T213 QA tour 2 : coupe nettoyée dans runToolDetailed", () => {
  it("2 001 caractères dont un emoji entier juste au bord de la coupe : coupée, emoji gardé entier (rien retiré)", async () => {
    const text = `x${EMOJI}${"x".repeat(1998)}`;
    expect(text).toHaveLength(2001);
    expect(text.slice(-2000).startsWith(EMOJI)).toBe(true);
    const fake = await emitting([Buffer.from(text)]);
    const r = await raw(fake);
    expect(r.stderrTruncated).toBe(true);
    expect(r.stderr).toBe(`${EMOJI}${"x".repeat(1998)}`);
    expect(r.stderr).toHaveLength(2000);
    await expectEverywhere(fake, `${PREFIX} ${EMOJI}${"x".repeat(1998)}`);
  }, 60_000);

  it("plusieurs emojis en tête, coupe au milieu du premier : seule sa moitié part, les 4 suivants restent", async () => {
    const text = `A${EMOJI.repeat(5)}${"x".repeat(1991)}`;
    expect(text).toHaveLength(2002);
    const fake = await emitting([Buffer.from(text)]);
    const r = await raw(fake);
    expect(r.stderrTruncated).toBe(true);
    expect(r.stderr).toBe(`${EMOJI.repeat(4)}${"x".repeat(1991)}`);
    expect(r.stderr).toHaveLength(1999);
    await expectEverywhere(fake, `${PREFIX} ${EMOJI.repeat(4)}${"x".repeat(1991)}`);
  }, 60_000);

  it("sortie coupée qui finit par un emoji arrivé en deux écritures (moitié haute en fin de morceau) : emoji final gardé entier", async () => {
    const emojiBytes = Buffer.from(EMOJI);
    const fake = await emitting(
      [Buffer.concat([Buffer.from(`A${EMOJI}${"x".repeat(1997)}`), emojiBytes.subarray(0, 2)]), emojiBytes.subarray(2)],
      { pauseMs: 30 },
    );
    const r = await raw(fake);
    expect(r.stderrTruncated).toBe(true);
    expect(r.stderr).toBe(`${"x".repeat(1997)}${EMOJI}`);
    expect(r.stderr).toHaveLength(1999);
    await expectEverywhere(fake, `${PREFIX} ${"x".repeat(1997)}${EMOJI}`);
  }, 60_000);

  it("petite écriture après une coupe nettoyée : la marque « coupée » reste, préfixe gardé, aucune moitié", async () => {
    const fake = await emitting([Buffer.from(`A${EMOJI}${"x".repeat(1999)}`), Buffer.from("y")], { pauseMs: 30 });
    const r = await raw(fake);
    expect(r.stderrTruncated).toBe(true);
    expect(r.stderr).toBe(`${"x".repeat(1999)}y`);
    expect(r.stderr).toHaveLength(2000);
    await expectEverywhere(fake, `${PREFIX} ${"x".repeat(1999)}y`);
  }, 60_000);

  it("code de plantage (139), sortie coupée au milieu d'un emoji : refus « plantage », détails exacts sans moitié", async () => {
    const fake = await emitting([Buffer.from(`A${EMOJI.repeat(5)}${"x".repeat(1991)}`)], { code: 139 });
    const error = await rawError(fake);
    expect(error.message).toBe(`${fake} a échoué (code 139).`);
    expect(error.crashed).toBe(true);
    expect(error.timedOut).toBe(false);
    expect(error.details).toBe(`${EMOJI.repeat(4)}${"x".repeat(1991)}`);
    expect(error.details.isWellFormed()).toBe(true);
  }, 60_000);

  it("code non nul (2), sortie coupée faite d'une moitié puis de blancs : détails vides, toujours un refus", async () => {
    const fake = await emitting([Buffer.from(`A${EMOJI}${"\n".repeat(1999)}`)], { code: 2 });
    const error = await rawError(fake);
    expect(error.message).toBe(`${fake} a échoué (code 2).`);
    expect(error.crashed).toBe(false);
    expect(error.details).toBe("");
  }, 60_000);

  it("arrêt brutal (SIGKILL et SIGABRT), sortie coupée au milieu d'un emoji : détails exacts sans moitié", async () => {
    for (const signal of ["SIGKILL", "SIGABRT"] as const) {
      const fake = await emitting([Buffer.from(`A${EMOJI}\n${ERROR_LINE}\n${"x".repeat(1997 - ERROR_LINE.length)}`)], {
        signal,
      });
      const error = await rawError(fake);
      expect(error.message, signal).toBe(`${fake} s'est arrêté brutalement (${signal}).`);
      expect(error.crashed, signal).toBe(true);
      expect(error.details, signal).toBe(`${ERROR_LINE}\n${"x".repeat(1997 - ERROR_LINE.length)}`);
    }
  }, 60_000);

  it("code non nul et arrêt brutal, sortie NON coupée commençant par un emoji : détails identiques à la sortie (rognée)", async () => {
    const text = `${EMOJI}${FLAG} ${ERROR_LINE} ${FAMILY}`;
    const failing = await emitting([Buffer.from(`\n${text}\n`)], { code: 1 });
    const e1 = await rawError(failing);
    expect(e1.message).toBe(`${failing} a échoué (code 1).`);
    expect(e1.details).toBe(text);
    const killed = await emitting([Buffer.from(`\n${text}\n`)], { signal: "SIGKILL" });
    const e2 = await rawError(killed);
    expect(e2.message).toBe(`${killed} s'est arrêté brutalement (SIGKILL).`);
    expect(e2.details).toBe(text);
  }, 60_000);
});

describe("T213 QA : parcours d'envoi complet", () => {
  let b: Bench | undefined;
  beforeEach(async () => {
    b = await createBench();
  }, 60_000);
  afterEach(async () => {
    await b?.close();
    b = undefined;
  }, 60_000);

  it.runIf(HAS_FFMPEG)(
    "JPEG dont le décodage écrit une sortie coupée au milieu d'un emoji : refusé « fichier illisible », rien n'est gardé",
    async () => {
      const bench = b as Bench;
      const jpegFile = path.join(scratch, "entier.jpg");
      const made = spawnSync(
        TEST_FFMPEG,
        ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=64x48:rate=1", "-frames:v", "1", jpegFile],
        { stdio: ["ignore", "ignore", "pipe"] },
      );
      expect(made.status).toBe(0);
      const jpeg = new Uint8Array(await readFile(jpegFile));
      const realTools = await detectMediaTools();
      const fake = await emitting([Buffer.from(`A${EMOJI}${"x".repeat(1999)}`)]);
      const deps = {
        data: createDataAccess(bench.handle.db),
        storageDir: bench.deps.config.storageDir,
        tools: async () => ({ ...realTools, ffmpeg: fake }),
      };
      const error = await importMedia(bench.ctx.a, { fileName: "photo.jpg", buffer: jpeg }, deps).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(MediaRejectedError);
      expect((error as Error).message).toBe(UNREADABLE_FILE);
      expect(await bench.handle.db.select().from(mediaTable)).toHaveLength(0);
      expect(await bench.handle.db.select().from(jobs)).toHaveLength(0);
    },
    60_000,
  );
});
