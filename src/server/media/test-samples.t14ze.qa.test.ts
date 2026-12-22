// QA T14ze : les échantillons vidéo des tests média doivent vraiment avoir
// l'index (« moov ») là où les tests le supposent. Un ffmpeg de test qui le
// range toujours en tête (faux ffmpeg de /usr/local/bin, vu le 2026-12-22)
// fait échouer plusieurs tests média sans message clair : ce test le dit.
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HAS_FFMPEG, TEST_FFMPEG, makeSamples, type Samples } from "./test-samples";
import { isFastStart } from "./tools";

const WRONG_FFMPEG =
  "échantillon généré avec -movflags -faststart mais index en tête : le ffmpeg des tests ignore l'option " +
  "(essayer FFMPEG_PATH=/usr/bin/ffmpeg FFPROBE_PATH=/usr/bin/ffprobe)";

describe.runIf(HAS_FFMPEG)("QA T14ze — place de l'index dans les échantillons", () => {
  let dir: string;
  let samples: Samples;
  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "tevee-qa-t14ze-"));
    samples = await makeSamples();
  }, 120_000);
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("échantillon MP4 commun (makeSamples) : index après les données, comme le supposent les tests de recompression", async () => {
    const file = path.join(dir, "v.mp4");
    await writeFile(file, samples.mp4);
    expect(await isFastStart(file), WRONG_FFMPEG).toBe(false);
  });

  it("même vidéo recopiée avec +faststart : index en tête (le contrôle sait faire la différence)", async () => {
    const plain = path.join(dir, "plain.mp4");
    const fast = path.join(dir, "fast.mp4");
    await writeFile(plain, samples.mp4);
    const r = spawnSync(TEST_FFMPEG, ["-v", "error", "-y", "-i", plain, "-c", "copy", "-movflags", "+faststart", fast], { stdio: ["ignore", "ignore", "pipe"] });
    expect(r.status, r.stderr?.toString()).toBe(0);
    expect(await isFastStart(fast)).toBe(true);
  });
});
