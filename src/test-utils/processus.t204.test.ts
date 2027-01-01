// T204 : `estNode` et `estLeWorker` (src/test-utils/processus.ts) sur des
// lignes de commande fabriquées, sans lancer de processus. Les vrais
// lancements restent dans `src/worker/script-npm.t104.test.ts`.
import { realpathSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { estLeWorker, estNode } from "./processus";
import { scriptNpm } from "./scripts-npm";

/** Node de Vitest fabriqué, qui ne s'appelle pas `node`. */
const NODE_VITEST = "/opt/outils/runtime-js-22";

describe("T204 — estNode : reconnu par l'exécutable", () => {
  it.each([
    ["/usr/bin/node", "Node du système"],
    ["/home/gerant/.nvm/versions/node/v22.11.0/bin/node", "Node de nvm"],
    ["/usr/bin/nodejs", "nom `nodejs` (Debian)"],
    ["/usr/local/lib/nodejs/bin/nodejs", "`nodejs` dans un autre dossier"],
  ])("%s (%s), même si la ligne de commande a été changée (process.title)", (exe) => {
    expect(estNode(exe, ["worker-tevee"], NODE_VITEST)).toBe(true);
    expect(estNode(exe, [], NODE_VITEST)).toBe(true);
  });

  it("chemin exact du Node de Vitest, même s'il ne s'appelle pas node", () => {
    expect(estNode(NODE_VITEST, ["runtime-js-22", "script.js"], NODE_VITEST)).toBe(true);
    expect(estNode(NODE_VITEST, [], NODE_VITEST)).toBe(true);
  });

  it("chemin exact seulement : un autre exécutable du même dossier ou au nom proche n'est pas le Node de Vitest", () => {
    expect(estNode("/opt/outils/runtime-js-2", ["runtime-js-2"], NODE_VITEST)).toBe(false);
    expect(estNode("/opt/outils/runtime-js-22-bis", ["runtime-js-22-bis"], NODE_VITEST)).toBe(false);
    expect(estNode("/autre/opt/outils/runtime-js-22", ["runtime-js-22"], NODE_VITEST)).toBe(false);
  });

  it("le vrai Node de Vitest (lien résolu par realpath) est reconnu par son exécutable", () => {
    const vrai = realpathSync(process.execPath);
    expect(estNode(vrai, ["titre-change"], vrai)).toBe(true);
  });
});

describe("T204 — estNode : reconnu par argv[0] seulement (exécutable illisible)", () => {
  it.each([["node"], ["nodejs"], ["/usr/local/bin/node"], ["/home/gerant/.nvm/versions/node/v20.18.0/bin/node"]])(
    "exécutable null, argv[0] = %s",
    (programme) => {
      expect(estNode(null, [programme, "--import", "tsx", "src/worker/index.ts"], NODE_VITEST)).toBe(true);
    },
  );

  it("copie de Node sous un autre nom lancée par le nom `node` : comptée (argv[0])", () => {
    expect(estNode("/opt/copie/mon-runtime", ["node", "script.js"], NODE_VITEST)).toBe(true);
  });

  it("exécutable null et ligne de commande vide (processus fini) : pas compté", () => {
    expect(estNode(null, [], NODE_VITEST)).toBe(false);
  });
});

describe("T204 — estNode : processus qui ne sont pas Node", () => {
  it.each([
    ["ffprobe", "/usr/bin/ffprobe", ["/usr/bin/ffprobe", "-v", "error", "-show_format", "/tmp/video.mp4"]],
    ["pg_dump", "/usr/lib/postgresql/16/bin/pg_dump", ["pg_dump", "--version"]],
    [
      "esbuild (service de tsx)",
      "/srv/tevee/node_modules/@esbuild/linux-x64/bin/esbuild",
      ["/srv/tevee/node_modules/@esbuild/linux-x64/bin/esbuild", "--service=0.25.0", "--ping"],
    ],
    ["sh lancé par npm", "/usr/bin/dash", ["sh", "-c", "node --conditions=react-server --import tsx src/worker/index.ts"]],
    ["nom qui commence par node", "/usr/local/bin/nodemon", ["nodemon", "src/worker/index.ts"]],
    ["outil dans un dossier `node`", "/opt/node/bin/outil", ["/opt/node/bin/outil"]],
  ])("%s", (_nom, exe, ligne) => {
    expect(estNode(exe, ligne, NODE_VITEST)).toBe(false);
    expect(estNode(null, ligne, NODE_VITEST)).toBe(false);
  });

  it("limite écrite : copie de Node renommée et lancée sous son propre nom, pas comptée", () => {
    expect(estNode("/opt/copie/mon-runtime", ["mon-runtime", "script.js"], NODE_VITEST)).toBe(false);
  });
});

describe("T204 — estLeWorker : le worker reconnu", () => {
  it("`node --conditions=react-server --import tsx src/worker/index.ts`", () => {
    const ligne = ["node", "--conditions=react-server", "--import", "tsx", "src/worker/index.ts"];
    expect(estLeWorker("/usr/bin/node", ligne, NODE_VITEST)).toBe(true);
    expect(estLeWorker(null, ligne, NODE_VITEST)).toBe(true);
    expect(estLeWorker(NODE_VITEST, ["titre", ...ligne.slice(1)], NODE_VITEST)).toBe(true);
  });

  it("la forme exacte du script `npm run worker` de package.json", () => {
    const ligne = scriptNpm("worker").split(" ");
    expect(ligne[0]).toBe("node");
    expect(ligne).toContain("--env-file-if-exists=.env.local");
    expect(estLeWorker("/usr/bin/node", ligne, NODE_VITEST)).toBe(true);
    expect(estLeWorker(null, ligne, NODE_VITEST)).toBe(true);
  });

  it("autre argument entre `--import tsx` et le chemin du worker", () => {
    const ligne = ["node", "--import", "tsx", "--env-file-if-exists=.env.local", "src/worker/index.ts"];
    expect(estLeWorker("/usr/bin/node", ligne, NODE_VITEST)).toBe(true);
  });
});

describe("T204 — estLeWorker : pas le worker", () => {
  it.each([
    ["ancien relais `…/tsx/dist/cli.mjs src/worker/index.ts`", ["node", "/srv/tevee/node_modules/tsx/dist/cli.mjs", "src/worker/index.ts"]],
    [
      "enfant de l'ancien relais : `--import file://…/loader.mjs src/worker/index.ts`",
      [
        "node",
        "--require",
        "/srv/tevee/node_modules/tsx/dist/preflight.cjs",
        "--import",
        "file:///srv/tevee/node_modules/tsx/dist/loader.mjs",
        "src/worker/index.ts",
      ],
    ],
    ["`tsx` sans `--import`", ["node", "--conditions=react-server", "tsx", "src/worker/index.ts"]],
    ["`tsx` sans `--import` juste devant", ["node", "--import", "--conditions=react-server", "tsx", "src/worker/index.ts"]],
    ["`src/worker/index.ts` placé avant `--import tsx`", ["node", "src/worker/index.ts", "--import", "tsx"]],
    ["`--import tsx` sans le chemin du worker", ["node", "--import", "tsx", "src/worker/autre.ts"]],
    ["`--import` est argv[0], pas un argument", ["--import", "tsx", "src/worker/index.ts"]],
  ])("%s", (_nom, ligne) => {
    expect(estLeWorker("/usr/bin/node", ligne, NODE_VITEST)).toBe(false);
  });

  it.each([
    ["ffprobe", "/usr/bin/ffprobe", "ffprobe"],
    ["sh", "/usr/bin/dash", "sh"],
    ["esbuild", "/srv/tevee/node_modules/@esbuild/linux-x64/bin/esbuild", "esbuild"],
  ])("processus non-Node (%s) avec les mêmes arguments que le worker", (_nom, exe, programme) => {
    const ligne = [programme, "--conditions=react-server", "--import", "tsx", "src/worker/index.ts"];
    expect(estLeWorker(exe, ligne, NODE_VITEST)).toBe(false);
    expect(estLeWorker(null, ligne, NODE_VITEST)).toBe(false);
  });
});
