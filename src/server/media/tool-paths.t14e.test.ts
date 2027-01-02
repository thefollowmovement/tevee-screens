// T14e — chemins de ffmpeg / ffprobe réglables (FFMPEG_PATH, FFPROBE_PATH) :
// lus à un seul endroit, validés, utilisés par la détection des outils (sans
// lancer le vrai ffmpeg : de faux programmes écrits pour le test), refusés
// dès le démarrage du serveur et du worker s'ils sont invalides.
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { readWorkerConfig } from "@/worker/config";
import { MediaToolPathError, readMediaToolPaths } from "./tool-paths";
import { detectMediaTools } from "./tools";

describe("readMediaToolPaths", () => {
  it("par défaut : ffmpeg / ffprobe du PATH (variables absentes ou vides)", () => {
    expect(readMediaToolPaths({})).toEqual({ ffmpeg: "ffmpeg", ffprobe: "ffprobe" });
    expect(readMediaToolPaths({ FFMPEG_PATH: "", FFPROBE_PATH: "" })).toEqual({ ffmpeg: "ffmpeg", ffprobe: "ffprobe" });
  });

  it("valeurs renseignées : utilisées telles quelles (espaces autour retirés), chacune pour son programme", () => {
    expect(readMediaToolPaths({ FFMPEG_PATH: "/opt/ff/bin/ffmpeg", FFPROBE_PATH: " /opt/ff/bin/ffprobe " })).toEqual({
      ffmpeg: "/opt/ff/bin/ffmpeg",
      ffprobe: "/opt/ff/bin/ffprobe",
    });
    expect(readMediaToolPaths({ FFPROBE_PATH: "/usr/bin/ffprobe" })).toEqual({ ffmpeg: "ffmpeg", ffprobe: "/usr/bin/ffprobe" });
    expect(readMediaToolPaths({ FFMPEG_PATH: "/usr/bin/ffmpeg" })).toEqual({ ffmpeg: "/usr/bin/ffmpeg", ffprobe: "ffprobe" });
  });

  it.each([
    ["FFMPEG_PATH", "   "],
    ["FFPROBE_PATH", " "],
  ])("%s ne contenant que des espaces : refusé avec un message clair", (name, value) => {
    expect(() => readMediaToolPaths({ [name]: value })).toThrow(MediaToolPathError);
    expect(() => readMediaToolPaths({ [name]: value })).toThrow(new RegExp(`^${name} ne contient que des espaces`));
  });

  it.each([
    ["/usr/bin/ffmpeg\n"],
    ["/usr/bin/ff\nmpeg"],
    ["\t/usr/bin/ffmpeg"],
    ["/usr/bin/ffmpeg\u0000"],
    ["/usr/bin/ffmpeg\r"],
    ["/usr/bin/\u001bffmpeg"],
    ["/usr/bin/ffmpeg\u007f"],
    ["/usr/bin/ffmpeg\u0085"],
  ])("caractère de contrôle (%j) : refusé, pour les deux variables", (value) => {
    expect(() => readMediaToolPaths({ FFMPEG_PATH: value })).toThrow(/^FFMPEG_PATH contient un caractère de contrôle/);
    expect(() => readMediaToolPaths({ FFPROBE_PATH: value })).toThrow(/^FFPROBE_PATH contient un caractère de contrôle/);
  });

  it("caractères ordinaires d'un chemin acceptés (espaces internes, accents, apostrophe)", () => {
    const value = "/Applications/Outils vidéo/l'ffmpeg";
    expect(readMediaToolPaths({ FFMPEG_PATH: value }).ffmpeg).toBe(value);
  });
});

describe("detectMediaTools utilise FFMPEG_PATH / FFPROBE_PATH (faux programmes)", () => {
  let dir: string;
  let fakeFfmpeg: string;
  let fakeFfprobe: string;

  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "tevee-t14e-outils-"));
    // Faux programmes : ils notent chaque appel (nom + arguments) et répondent comme ffmpeg / ffprobe.
    fakeFfmpeg = path.join(dir, "mon ffmpeg");
    fakeFfprobe = path.join(dir, "mon-ffprobe");
    await writeFile(
      fakeFfmpeg,
      `#!/bin/sh\necho "ffmpeg $*" >> "${dir}/appels"\nif [ "$2" = "-encoders" ]; then echo " V..... libx264 H.264"; echo " A..... aac AAC"; else echo "ffmpeg version factice"; fi\n`,
    );
    await writeFile(fakeFfprobe, `#!/bin/sh\necho "ffprobe $*" >> "${dir}/appels"\necho "ffprobe version factice"\n`);
    await chmod(fakeFfmpeg, 0o755);
    await chmod(fakeFfprobe, 0o755);
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  afterEach(async () => {
    await rm(path.join(dir, "appels"), { force: true });
  });

  it("les chemins réglés sont ceux lancés et renvoyés (y compris l'encodage H.264)", async () => {
    const tools = await detectMediaTools({ FFMPEG_PATH: fakeFfmpeg, FFPROBE_PATH: fakeFfprobe, PATH: "/nulle-part" });
    expect(tools).toEqual({ ffmpeg: fakeFfmpeg, ffprobe: fakeFfprobe, canEncodeH264: true });
    const calls = (await readFile(path.join(dir, "appels"), "utf8")).trim().split("\n").sort();
    expect(calls).toEqual(["ffmpeg -hide_banner -encoders", "ffmpeg -hide_banner -version", "ffprobe -hide_banner -version"]);
  });

  it("chemin réglé introuvable : outil absent (pas de repli silencieux sur le PATH)", async () => {
    const tools = await detectMediaTools({ FFMPEG_PATH: path.join(dir, "absent"), FFPROBE_PATH: fakeFfprobe });
    expect(tools).toEqual({ ffmpeg: null, ffprobe: fakeFfprobe, canEncodeH264: false });
  });

  it("valeur invalide : refusée avant tout lancement de programme", async () => {
    await expect(detectMediaTools({ FFMPEG_PATH: `${fakeFfmpeg}\n`, FFPROBE_PATH: fakeFfprobe })).rejects.toThrow(MediaToolPathError);
    expect(await readdir(dir)).not.toContain("appels");
  });
});

describe("refus dès le démarrage", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("worker : readWorkerConfig refuse FFMPEG_PATH / FFPROBE_PATH invalides, accepte les valeurs normales", () => {
    expect(() => readWorkerConfig({ FFMPEG_PATH: "\t" })).toThrow(/^FFMPEG_PATH contient un caractère de contrôle/);
    expect(() => readWorkerConfig({ FFPROBE_PATH: "  " })).toThrow(/^FFPROBE_PATH ne contient que des espaces/);
    expect(() => readWorkerConfig({ FFMPEG_PATH: "/usr/bin/ffmpeg", FFPROBE_PATH: "/usr/bin/ffprobe" })).not.toThrow();
  });

  async function demarrerServeur(env: Record<string, string>) {
    vi.stubEnv("NEXT_RUNTIME", "nodejs");
    vi.stubEnv("NEXT_PHASE", "phase-production-server");
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("BETTER_AUTH_SECRET", "s".repeat(32));
    vi.stubEnv("BETTER_AUTH_URL", "https://ecrans.example.com");
    vi.stubEnv("TRUSTED_PROXY_HOPS", "1");
    vi.stubEnv("DATABASE_URL", "pglite:./.pglite/e2e");
    vi.stubEnv("XIBO_CLIENT_SECRET", "");
    vi.stubEnv("FFMPEG_PATH", "");
    vi.stubEnv("FFPROBE_PATH", "");
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const exit = vi.fn();
    const { register } = await import("@/instrumentation");
    await register(exit);
    return { exit, errors: error.mock.calls.map((c) => String(c[0])).join("\n") };
  }

  it("serveur : FFPROBE_PATH avec un retour à la ligne → arrêt avec un message clair", async () => {
    const { exit, errors } = await demarrerServeur({ FFPROBE_PATH: "/usr/bin/ffprobe\n" });
    expect(exit).toHaveBeenCalledWith(1);
    expect(errors).toMatch(/le serveur ne démarre pas\u00a0: FFPROBE_PATH contient un caractère de contrôle/);
  });

  it("serveur : chemins normaux (ou absents) → démarre", async () => {
    expect((await demarrerServeur({ FFMPEG_PATH: "/usr/bin/ffmpeg", FFPROBE_PATH: "/usr/bin/ffprobe" })).exit).not.toHaveBeenCalled();
    expect((await demarrerServeur({})).exit).not.toHaveBeenCalled();
  });
});

describe("lues à un seul endroit", () => {
  it("aucun autre fichier de l'application ne lit FFMPEG_PATH / FFPROBE_PATH", async () => {
    const root = path.resolve(import.meta.dirname, "../../..");
    const { listSourceFiles } = await import("@/architecture/import-boundaries");
    const offenders: string[] = [];
    const { files } = listSourceFiles(root);
    // Témoin : le parcours voit bien les fichiers de l'application.
    expect(files).toContain("src/server/media/tools.ts");
    expect(files).toContain("src/worker/config.ts");
    for (const file of files) {
      if (/\.test\.tsx?$/.test(file) || file === "src/server/media/tool-paths.ts") continue;
      if (!/\.(ts|tsx|mts|cts|js|mjs|cjs)$/.test(file)) continue;
      const source = await readFile(path.join(root, file), "utf8");
      // Lecture : `.FFMPEG_PATH`, `["FFMPEG_PATH"]`, ou le nom entre guillemets passé à une fonction.
      if (/["'`]FF(MPEG|PROBE)_PATH["'`]|\.FF(MPEG|PROBE)_PATH\b/.test(source)) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });
});
