// QA T14e — FFMPEG_PATH / FFPROBE_PATH : cas limites.
// - chemins piégés (guillemets, `$`, `;`, `$(…)`, accent grave, `|`, `&&`,
//   `*`, apostrophe, espaces) lancés tels quels, sans shell : aucun effet de bord ;
// - chemin vers un dossier, fichier non exécutable, chemin avec arguments
//   (« /usr/bin/ffmpeg -version ») : outil absent, jamais de repli sur le PATH ;
// - espaces Unicode seuls (insécable…) : refusés comme des espaces ;
// - le chemin réglé ne fuit jamais dans la réponse d'envoi vue par le
//   commerçant (outil qui plante, outil disparu après détection) ;
// - `shellQuote` des tests : le chemin cité ressort à l'identique.
import { spawnSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDataAccess } from "@/server/auth";
import type { CurrentSession } from "@/server/auth/session";
import { closeSharedDatabase, createBench, type Bench } from "@/worker/test-utils";
import { readWorkerConfig } from "@/worker/config";
import { SERVER_PROCESSING_ERROR } from "./formats";
import { handleUploadRequest, SPACE_HEADER } from "./http";
import type { MediaServiceDeps } from "./import";
import { HAS_FFMPEG, makeSamples, shellQuote, TEST_FFMPEG, TEST_FFPROBE, type Samples } from "./test-samples";
import { MediaToolPathError, readMediaToolPaths } from "./tool-paths";
import { detectMediaTools, NO_MEDIA_TOOLS } from "./tools";

let dir: string;
/** Dossier dont le nom contient tout ce qu'un shell interpréterait. */
let weird: string;

/** Faux ffmpeg / ffprobe qui note ses appels (chemin lancé + arguments). */
function fakeTool(kind: "ffmpeg" | "ffprobe"): string {
  const answer =
    kind === "ffmpeg"
      ? `if [ "$2" = "-encoders" ]; then echo " V..... libx264 H.264"; echo " A..... aac AAC"; else echo "ffmpeg version factice"; fi`
      : `echo "ffprobe version factice"`;
  return `#!/bin/sh\nprintf '%s\\t%s\\n' "$0" "$*" >> ${shellQuote(path.join(dir, "appels"))}\n${answer}\n`;
}

async function writeExec(file: string, content: string, mode = 0o755) {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content);
  await chmod(file, mode);
}

const calls = async () =>
  (await readFile(path.join(dir, "appels"), "utf8").catch(() => ""))
    .split("\n")
    .filter(Boolean);

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "tevee-qa-t14e-"));
  weird = path.join(dir, `d "q" $HOME ;touch PWN1; $(touch PWN2) \`touch PWN3\` | && * 'a'`);
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});
afterEach(async () => {
  await rm(path.join(dir, "appels"), { force: true });
});

describe("QA T14e — chemins piégés exécutés tels quels, sans shell", () => {
  it("guillemets, $, ;, $(…), accent grave, |, &&, *, apostrophe, espaces : lancés à l'identique, aucun effet de bord", async () => {
    const ffmpeg = path.join(weird, "ff mpeg;$X");
    const ffprobe = path.join(weird, "ffprobe$(id)`id`");
    await writeExec(ffmpeg, fakeTool("ffmpeg"));
    await writeExec(ffprobe, fakeTool("ffprobe"));
    const before = await readdir(dir);
    const tools = await detectMediaTools({ FFMPEG_PATH: ffmpeg, FFPROBE_PATH: ` ${ffprobe}  ` });
    expect(tools).toEqual({ ffmpeg, ffprobe, canEncodeH264: true });
    const seen = (await calls()).map((c) => c.split("\t")[0]);
    expect(new Set(seen)).toEqual(new Set([ffmpeg, ffprobe]));
    // Aucune commande glissée dans le chemin n'a tourné (ni dans le dossier, ni à la racine du dépôt).
    expect((await readdir(dir)).filter((f) => f !== "appels")).toEqual(before);
    expect(await readdir(weird)).toEqual(expect.not.arrayContaining(["PWN1", "PWN2", "PWN3"]));
    expect(await readdir(process.cwd())).toEqual(expect.not.arrayContaining(["PWN1", "PWN2", "PWN3"]));
  });

  it("valeur « programme + arguments » (« /…/ffmpeg -version ») : pas découpée, outil absent", async () => {
    const ffmpeg = path.join(dir, "ffmpeg-ok");
    await writeExec(ffmpeg, fakeTool("ffmpeg"));
    const tools = await detectMediaTools({ FFMPEG_PATH: `${ffmpeg} -version`, FFPROBE_PATH: path.join(dir, "absent") });
    expect(tools).toEqual({ ffmpeg: null, ffprobe: null, canEncodeH264: false });
    expect(await calls()).toEqual([]);
  });

  it("chemin vers un dossier : outil absent, sans exception ni repli sur le PATH", async () => {
    const folder = path.join(dir, "un-dossier");
    await mkdir(folder, { recursive: true });
    const tools = await detectMediaTools({ FFMPEG_PATH: folder, FFPROBE_PATH: folder });
    expect(tools).toEqual({ ffmpeg: null, ffprobe: null, canEncodeH264: false });
  });

  it("fichier non exécutable : outil absent, sans exception ni repli sur le PATH", async () => {
    const file = path.join(dir, "ffmpeg-non-executable");
    await writeExec(file, fakeTool("ffmpeg"), 0o644);
    const tools = await detectMediaTools({ FFMPEG_PATH: file, FFPROBE_PATH: file });
    expect(tools).toEqual({ ffmpeg: null, ffprobe: null, canEncodeH264: false });
    expect(await calls()).toEqual([]);
  });

  it("nom de programme seul (sans « / ») : cherché dans le PATH du processus, tel quel", async () => {
    const bin = path.join(dir, "bin-perso");
    await writeExec(path.join(bin, "mon-ffprobe-7"), fakeTool("ffprobe"));
    vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`);
    try {
      const tools = await detectMediaTools({ FFMPEG_PATH: "ffmpeg-qui-n-existe-pas", FFPROBE_PATH: "mon-ffprobe-7" });
      expect(tools).toMatchObject({ ffmpeg: null, ffprobe: "mon-ffprobe-7" });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("QA T14e — validation des valeurs", () => {
  it.each([[" "], ["　"], [" "], ["   "], ["﻿"]])(
    "espaces Unicode seuls (%j) : refusés comme des espaces, au démarrage du worker aussi",
    (value) => {
      expect(() => readMediaToolPaths({ FFMPEG_PATH: value })).toThrow(MediaToolPathError);
      expect(() => readWorkerConfig({ FFPROBE_PATH: value })).toThrow(/^FFPROBE_PATH ne contient que des espaces/);
    },
  );

  it("le message de refus ne recopie pas la valeur reçue (journal propre)", () => {
    const value = "/opt/secret-chemin/ffmpeg\n";
    try {
      readMediaToolPaths({ FFMPEG_PATH: value });
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).not.toContain("secret-chemin");
    }
  });

  it("une seule variable invalide suffit au refus, même si l'autre est correcte", () => {
    expect(() => readMediaToolPaths({ FFMPEG_PATH: "/usr/bin/ffmpeg", FFPROBE_PATH: "\t" })).toThrow(/^FFPROBE_PATH/);
    expect(() => readMediaToolPaths({ FFMPEG_PATH: " ", FFPROBE_PATH: "/usr/bin/ffprobe" })).toThrow(/^FFMPEG_PATH/);
  });

  it("autres variables ignorées (ffmpeg_path en minuscules, FFMPEG) : défaut du PATH", () => {
    expect(readMediaToolPaths({ ffmpeg_path: "/x", FFMPEG: "/y", FFPROBE: "/z" })).toEqual({ ffmpeg: "ffmpeg", ffprobe: "ffprobe" });
  });
});

describe("QA T14e — shellQuote (scripts de test qui relaient vers ffmpeg)", () => {
  it.each([["/usr/bin/ffmpeg"], ["/a b/c'd/$HOME/`id`/\"q\"/;x"], ["''"], ["\\n"]])("%j ressort à l'identique dans sh", (value) => {
    const r = spawnSync("sh", ["-c", `printf %s ${shellQuote(value)}`], { encoding: "utf8" });
    expect(r.stdout).toBe(value);
  });

  it("TEST_FFMPEG / TEST_FFPROBE suivent FFMPEG_PATH / FFPROBE_PATH du lancement des tests", () => {
    expect({ ffmpeg: TEST_FFMPEG, ffprobe: TEST_FFPROBE }).toEqual(readMediaToolPaths(process.env));
  });
});

// ─── Ce que voit le commerçant ───────────────────────────────────────────────

describe.runIf(HAS_FFMPEG)("QA T14e — le chemin réglé ne fuit pas dans la réponse d'envoi", () => {
  let b: Bench;
  let deps: MediaServiceDeps;
  let samples: Samples;

  beforeAll(async () => {
    samples = await makeSamples();
  }, 60_000);
  beforeEach(async () => {
    b = await createBench();
    deps = { data: createDataAccess(b.handle.db), storageDir: b.deps.config.storageDir, tools: async () => NO_MEDIA_TOOLS };
  }, 60_000);
  afterEach(async () => {
    vi.restoreAllMocks();
    await b?.close();
  }, 60_000);
  afterAll(closeSharedDatabase);

  const session = (): CurrentSession => ({
    sessionId: "s",
    user: { id: "u", email: "x@example.com", name: "X", role: "client" },
    ctx: b.ctx.a,
    client: { id: b.ids.A, name: "Le Comptoir" },
    actingAs: false,
  });
  const upload = (body: Uint8Array) =>
    new Request("http://app.example.com/api/medias?nom=Promo.png", {
      method: "POST",
      body: body as BodyInit,
      headers: { host: "app.example.com", origin: "http://app.example.com", "content-type": "application/octet-stream", [SPACE_HEADER]: b.ids.A },
      duplex: "half",
    } as RequestInit);

  async function expectNoLeak(response: Response) {
    const text = await response.text();
    expect(response.status).toBe(503);
    expect(JSON.parse(text)).toEqual({ ok: false, error: SERVER_PROCESSING_ERROR });
    for (const piece of ["SECRET-CHEMIN", dir, "ffprobe", "Segmentation", "ENOENT", "spawn"]) expect(text).not.toContain(piece);
  }

  it("ffprobe réglé qui plante (code 139) : 503, message générique, ni chemin ni sortie d'erreur", async () => {
    const crash = path.join(dir, "SECRET-CHEMIN $x", "ffprobe");
    await writeExec(crash, `#!/bin/sh\necho "Segmentation fault in $0" >&2\nexit 139\n`);
    const tools = await detectMediaTools({ FFMPEG_PATH: TEST_FFMPEG, FFPROBE_PATH: crash });
    expect(tools.ffprobe).toBeNull(); // détection en échec (code 139 dès -version)…
    // … mais un outil qui passe la détection puis plante à l'usage :
    const flaky = path.join(dir, "SECRET-CHEMIN $x", "ffprobe-instable");
    await writeExec(flaky, `#!/bin/sh\nif [ "$2" = "-version" ]; then echo ok; exit 0; fi\necho "Segmentation fault in $0" >&2\nexit 139\n`);
    const detected = await detectMediaTools({ FFMPEG_PATH: TEST_FFMPEG, FFPROBE_PATH: flaky });
    expect(detected.ffprobe).toBe(flaky);
    deps.tools = async () => detected;
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expectNoLeak(await handleUploadRequest(upload(samples.png), session(), deps));
  }, 60_000);

  it("ffprobe réglé supprimé après la détection : 503, message générique, chemin absent de la réponse", async () => {
    const gone = path.join(dir, "SECRET-CHEMIN-2", "ffprobe");
    await writeExec(gone, `#!/bin/sh\necho ok\n`);
    const detected = await detectMediaTools({ FFMPEG_PATH: TEST_FFMPEG, FFPROBE_PATH: gone });
    expect(detected.ffprobe).toBe(gone);
    await rm(gone);
    deps.tools = async () => detected;
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expectNoLeak(await handleUploadRequest(upload(samples.png), session(), deps));
  }, 60_000);
});
