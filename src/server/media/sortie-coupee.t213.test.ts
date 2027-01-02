// T213 : sortie d'erreur de ffmpeg coupée aux 2 000 derniers caractères.
// La coupe peut tomber au milieu d'un emoji : la moitié restée en tête de la
// fin gardée est retirée à la coupe, dans `runToolDetailed`. Tous les refus en
// profitent (`checkDecodes`, recompression, version longue, code non nul,
// arrêt brutal ; journal technique bien formé), ainsi que son `stderr`. Le
// refus reste un refus ; une sortie non coupée ne change pas.
// Même faux ffmpeg que `images-coupees.t163.test.ts` (programme qui écrit des
// octets précis sur sa sortie d'erreur), donc sans le vrai ffmpeg.
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { shellQuote } from "./test-samples";
import {
  checkDecodes,
  makeVideoLoop,
  MediaToolError,
  recompressVideo,
  runToolDetailed,
  type MediaInputType,
} from "./tools";

let scratch: string;

beforeAll(async () => {
  scratch = await mkdtemp(path.join(tmpdir(), "tevee-t213-"));
});
afterAll(async () => {
  await rm(scratch, { recursive: true, force: true });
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
 * ou se tue avec `signal` (même faux ffmpeg que T163).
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

/** Emoji « cadre » U+1F5BC : deux unités UTF-16 (une paire), quatre octets UTF-8. */
const EMOJI = "\ud83d\uddbc";
/** Moitié d'emoji isolée (avec le drapeau `u`, une paire complète n'est pas visée). */
const LONE_HALF = /\p{Surrogate}/u;
const PREFIX = "[sortie d'erreur coupée]";
const ERROR_LINE = "[webp @ 0x55d0c0ffee00] Invalid start code 0x2a0162";
const ALL_KINDS: MediaInputType[] = ["image/jpeg", "image/png", "image/webp", "image", "video", "video/mp4"];

const decodeError = (ffmpeg: string, kind: MediaInputType = "image/jpeg") =>
  checkDecodes(ffmpeg, path.join(scratch, "sans-importance"), kind, 20_000).then(
    () => {
      throw new Error("accepté : un refus était attendu");
    },
    (e: unknown) => {
      expect(e).toBeInstanceOf(MediaToolError);
      return e as MediaToolError;
    },
  );

/** Verdict de la recompression et de la version longue avec ce faux ffmpeg (détails du refus). */
async function videoDetails(ffmpeg: string): Promise<string[]> {
  const out = path.join(scratch, "sortie.mp4");
  const details = (p: Promise<void>) =>
    p.then(
      () => "accepté",
      (e: unknown) => (e instanceof MediaToolError ? e.details : `autre erreur ${String(e)}`),
    );
  return [
    await details(recompressVideo(ffmpeg, out, out, { width: 640, height: 480 }, 20_000)),
    await details(makeVideoLoop(ffmpeg, out, out, 2, 20_000)),
  ];
}

describe("T213 : garde-fous du test", () => {
  it("l'emoji est une paire bien formée ; le contrôle voit une moitié isolée, haute ou basse, et pas la paire", () => {
    expect(EMOJI).toHaveLength(2);
    expect(Buffer.from(EMOJI)).toHaveLength(4);
    expect(EMOJI.isWellFormed()).toBe(true);
    expect(LONE_HALF.test(EMOJI)).toBe(false);
    expect(LONE_HALF.test(`x${EMOJI.slice(1)}`)).toBe(true);
    expect(LONE_HALF.test(`${EMOJI.slice(0, 1)}x`)).toBe(true);
    // Sans le nettoyage, la coupe laisserait bien une moitié basse en tête.
    const text = `A${EMOJI}${"x".repeat(1999)}`;
    expect(text).toHaveLength(2002);
    expect(LONE_HALF.test(text.slice(-2000))).toBe(true);
  });
});

describe("T213 : sortie d'erreur coupée au milieu d'un emoji", () => {
  it("coupe au milieu d'un emoji (moitié basse en tête) : moitié retirée de `stderr` et des détails, toujours refusé", async () => {
    const text = `A${EMOJI}${"x".repeat(1999)}`;
    const fake = await emitting([Buffer.from(text)]);
    const r = await runToolDetailed(fake, [], { timeoutMs: 20_000 });
    expect(r.stderrTruncated).toBe(true);
    expect(r.stderr).toBe("x".repeat(1999));
    expect(r.stderr.isWellFormed()).toBe(true);
    const error = await decodeError(fake);
    expect(LONE_HALF.test(error.details)).toBe(false);
    expect(error.details.isWellFormed()).toBe(true);
    expect(error.details).toBe(`${PREFIX} ${"x".repeat(1999)}`);
    expect(error.crashed).toBe(false);
    expect(error.timedOut).toBe(false);
  });

  it("vraie erreur suivie d'emojis, coupe au milieu de l'un d'eux : les emojis entiers restent, refusé pour tous les formats, recompression et version longue", async () => {
    const text = `${ERROR_LINE}\n${EMOJI.repeat(1000)}y`;
    const kept = `${PREFIX} ${EMOJI.repeat(999)}y`;
    const fake = await emitting([Buffer.from(text)]);
    for (const kind of ALL_KINDS) {
      const error = await decodeError(fake, kind);
      expect(LONE_HALF.test(error.details), kind).toBe(false);
      expect(error.details, kind).toBe(kept);
    }
    expect(await videoDetails(fake)).toEqual([kept, kept]);
  }, 60_000);

  it("même sortie envoyée en plusieurs morceaux (coupes successives, emoji coupé entre deux écritures) : aucune moitié isolée, refusé", async () => {
    const bytes = Buffer.from(`${ERROR_LINE}\n${EMOJI.repeat(1500)}z`);
    // Sans le nettoyage, la coupe aux 2 000 derniers caractères laisserait bien une moitié en tête.
    expect(LONE_HALF.test(bytes.toString("utf8").slice(-2000))).toBe(true);
    for (const pieces of [
      [bytes.subarray(0, 1001), bytes.subarray(1001)],
      [bytes.subarray(0, 4001), bytes.subarray(4001, 5003), bytes.subarray(5003)],
      Array.from({ length: Math.ceil(bytes.length / 7) }, (_, i) => bytes.subarray(i * 7, (i + 1) * 7)),
    ]) {
      const fake = await emitting(pieces, { pauseMs: 1 });
      const r = await runToolDetailed(fake, [], { timeoutMs: 20_000 });
      expect(r.stderrTruncated).toBe(true);
      expect(r.stderr).toBe(`${EMOJI.repeat(999)}z`);
      const error = await decodeError(fake, "image/png");
      expect(LONE_HALF.test(error.details)).toBe(false);
      expect(error.details.startsWith(`${PREFIX} ${EMOJI}`)).toBe(true);
      expect(error.details.endsWith(`${EMOJI}${EMOJI}z`)).toBe(true);
    }
  }, 60_000);

  it("programme en échec (code non nul), sortie coupée au milieu d'un emoji : aucune moitié isolée dans les détails", async () => {
    const fake = await emitting([Buffer.from(`A${EMOJI}${"x".repeat(1999)}`)], { code: 1 });
    const error = await runToolDetailed(fake, [], { timeoutMs: 20_000 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MediaToolError);
    expect((error as MediaToolError).message).toBe(`${fake} a échoué (code 1).`);
    expect((error as MediaToolError).details).toBe("x".repeat(1999));
    expect(LONE_HALF.test((error as MediaToolError).details)).toBe(false);
    expect((error as MediaToolError).crashed).toBe(false);
  });

  it("arrêt brutal (SIGSEGV), sortie coupée au milieu d'un emoji : aucune moitié isolée dans les détails", async () => {
    const fake = await emitting([Buffer.from(`A${EMOJI}${"x".repeat(1999)}`)], { signal: "SIGSEGV" });
    const error = await runToolDetailed(fake, [], { timeoutMs: 20_000 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MediaToolError);
    expect((error as MediaToolError).message).toBe(`${fake} s'est arrêté brutalement (SIGSEGV).`);
    expect((error as MediaToolError).details).toBe("x".repeat(1999));
    expect(LONE_HALF.test((error as MediaToolError).details)).toBe(false);
    expect((error as MediaToolError).crashed).toBe(true);
  });
});

describe("T213 : emoji entier juste après la coupe, sorties non coupées", () => {
  it("emoji entier juste après la coupe : gardé en tête des détails, refusé", async () => {
    const text = `ab${EMOJI}${"x".repeat(1998)}`;
    expect(text.slice(-2000).startsWith(EMOJI)).toBe(true);
    const fake = await emitting([Buffer.from(text)]);
    const r = await runToolDetailed(fake, [], { timeoutMs: 20_000 });
    expect(r.stderrTruncated).toBe(true);
    expect(r.stderr).toBe(`${EMOJI}${"x".repeat(1998)}`);
    const error = await decodeError(fake);
    expect(error.details).toBe(`${PREFIX} ${EMOJI}${"x".repeat(1998)}`);
  });

  it("sortie courte avec un emoji : détails identiques à avant (texte tel quel), refusé ; en échec aussi", async () => {
    const text = `Image ${EMOJI} illisible`;
    const fake = await emitting([Buffer.from(text)]);
    const r = await runToolDetailed(fake, [], { timeoutMs: 20_000 });
    expect(r.stderrTruncated).toBe(false);
    expect(r.stderr).toBe(text);
    expect((await decodeError(fake)).details).toBe(text);
    expect(await videoDetails(fake)).toEqual([text, text]);
    const failing = await emitting([Buffer.from(text)], { code: 1 });
    const error = await runToolDetailed(failing, [], { timeoutMs: 20_000 }).catch((e: unknown) => e);
    expect((error as MediaToolError).details).toBe(text);
  });

  it("2 000 caractères pile faits d'emojis (1 000 paires), écrits octet par octet : non coupé, texte identique", async () => {
    const text = EMOJI.repeat(1000);
    expect(text).toHaveLength(2000);
    const bytes = Buffer.from(text);
    const fake = await emitting(Array.from({ length: bytes.length }, (_, i) => bytes.subarray(i, i + 1)));
    const r = await runToolDetailed(fake, [], { timeoutMs: 20_000 });
    expect(r.stderrTruncated).toBe(false);
    expect(r.stderr).toBe(text);
    expect((await decodeError(fake)).details).toBe(text);
  }, 60_000);
});
