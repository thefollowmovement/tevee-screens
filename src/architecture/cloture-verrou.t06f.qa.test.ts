// T06f — Tests QA (copie jetable du dépôt au commit 92cf94c, Next 16.4.6
// Turbopack, vrais `next build`).
//
// Tour 2 : les 4 cas BLOQUANT ci-dessous sont corrigés (3c77a73) et rejoués
// avec un vrai build sur la branche corrigée : le piège marche toujours, le
// verrou le refuse.
//
// BLOQUANT au tour 1 (règle de Mehdi : module protégé chargé depuis le code de
// l'application, sans toucher un fichier surveillé, prouvé par build) :
//   `import { Worker as W } from "node:worker_threads"` puis
//   `new W(new URL("../../server/auth/repositories/screens.ts", import.meta.url))`
//   dans une route. Turbopack suit la liaison renommée : il compile le dépôt de
//   la garde en point d'entrée de fil d'exécution
//   (`.next/server/chunks/[worker thread]-src_server_auth_repositories_screens_ts_….js`)
//   et la route l'exécute (fil terminé avec le code 0 ; trace : le morceau qui
//   contient `assignInTx` est compilé dans le fil). Le verrou reste vert : il ne
//   reconnaît `new X(new URL(…))` que si le nom appelé finit par « Worker »
//   (`/Worker$/` dans import-boundaries.ts). Même chose (build à l'appui) vers
//   `src/test-utils/screens-assign.ts`, avec `const u = new URL(…); new Worker(u)`
//   (Turbopack suit la constante) et avec `const { Worker: W4 } = wt` vers
//   `src/server/db/unsafe-system.ts` (base brute).
//   Avec le nom `Worker` et `new URL(…)` écrit sur place, le verrou refuse
//   bien (témoin).
//   Piste de correction (au développeur) : traiter tout `new URL("…",
//   import.meta.url)` comme un import de sa cible (Turbopack en fait au moins
//   une copie du fichier, et un point d'entrée de fil dès qu'un Worker le reçoit).
//
// Rejoués avec un vrai build (le piège marche, le verrou le refuse) :
//   import.meta.glob vers les dépôts de la garde (build : exports dont
//   assignInTx) et vers src/test-utils/ (build : assignScreenWithoutXiboJob) ;
//   chaînes CSS "/*" … "*/" autour d'un @plugin (plugin exécuté au build) ;
//   @import "./theme.css" vers un DOSSIER (package.json « style » → p.txt avec
//   @plugin, plugin exécuté au build).
//
// Faux positifs cherchés (aucun) : CSS Tailwind courant, CSS modules,
// next/font/local, next/image, images importées, import.meta.url / dirname /
// filename dans le worker. Le tout compile avec `next build`.
import fs from "node:fs";
import { builtinModules } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import vitestConfig from "../../vitest.config.mjs";
import { checkImportBoundaries, formatViolations, type Violation } from "./import-boundaries";

const REPO = path.resolve(import.meta.dirname, "../..");
const testInclude = vitestConfig.test?.include ?? [];

const BASE: Record<string, string> = {
  "tsconfig.json": JSON.stringify({
    compilerOptions: {
      target: "ES2017",
      module: "esnext",
      moduleResolution: "bundler",
      allowJs: true,
      strict: true,
      noEmit: true,
      resolveJsonModule: true,
      jsx: "react-jsx",
      paths: { "@/*": ["./src/*"] },
    },
  }),
  "package.json": JSON.stringify({ name: "fixture", version: "1.0.0", private: true, scripts: { build: "next build" } }),
  "next.config.ts": fs.readFileSync(path.join(REPO, "next.config.ts"), "utf8"),
  "src/server/auth/index.ts": "export const getDataAccess = () => ({});\n",
  "src/server/auth/repositories/screens.ts": "export const assignInTx = () => 1;\n",
  "src/test-utils/screens-assign.ts":
    'import { assignInTx } from "@/server/auth/repositories/screens";\nexport const assignScreenWithoutXiboJob = () => assignInTx();\n',
  "src/app/globals.css": fs.readFileSync(path.join(REPO, "src/app/globals.css"), "utf8"),
  "src/app/layout.tsx":
    'import "./globals.css";\nexport default function L({ children }: { children: React.ReactNode }) { return <html lang="fr"><body>{children}</body></html>; }\n',
  "src/app/page.tsx": 'import { getDataAccess } from "@/server/auth";\nexport default function P() { void getDataAccess; return null; }\n',
};

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function fixture(extra: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "t06f-qa-"));
  tempDirs.push(root);
  fs.symlinkSync(path.join(REPO, "node_modules"), path.join(root, "node_modules"), "dir");
  for (const [rel, content] of Object.entries({ ...BASE, ...extra })) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  return root;
}

const check = (extra: Record<string, string> = {}): Violation[] =>
  checkImportBoundaries(fixture(extra), { testInclude, builtinModules });
const show = (v: readonly Violation[]) => `\n${formatViolations(v)}\n`;

function expectRefused(v: readonly Violation[], file: string, rule?: RegExp) {
  const hits = v.filter((x) => x.file === file && (rule === undefined || rule.test(x.rule)));
  expect(hits.length, `${file} devait être refusé${rule ? ` (${rule})` : ""}${show(v)}`).toBeGreaterThan(0);
}

// ---------------------------------------------------------------------------
// BLOQUANT : Worker de node:worker_threads importé sous un autre nom
// ---------------------------------------------------------------------------

const workerRoute = (alias: string, target: string) => `import { Worker as ${alias} } from "node:worker_threads";
export const dynamic = "force-static";
export async function GET() {
  const w = new ${alias}(new URL("${target}", import.meta.url));
  const r = await new Promise<string>((ok) => {
    w.on("error", (e) => ok("error " + String(e)));
    w.on("exit", (c) => ok("exit " + c));
  });
  return new Response(\`QA-PREUVE-W1:\${r}\`);
}
`;

describe("QA T06f — BLOQUANT : new W(new URL(…)) avec W = Worker de node:worker_threads renommé", () => {
  it("vers le dépôt de la garde : Turbopack en fait un fil d'exécution (prouvé par build), le verrou doit refuser", () => {
    // Prouvé : build vert, route = « QA-PREUVE-W1:exit 0 », morceau
    // « [worker thread]-src_server_auth_repositories_screens_ts_….js » émis et
    // exécuté (trace de compilation dans le fil : morceau contenant assignInTx).
    const file = "src/app/qa-w1/route.ts";
    const v = check({ [file]: workerRoute("W", "../../server/auth/repositories/screens.ts") });
    expectRefused(v, file);
  });

  it("vers src/test-utils/screens-assign.ts : le verrou doit refuser", () => {
    const file = "src/app/qa-w1/route.ts";
    const v = check({ [file]: workerRoute("FilQa", "../../test-utils/screens-assign.ts") });
    expectRefused(v, file);
  });

  it("URL dans une constante puis new Worker(u) : Turbopack suit la constante et compile un fil (prouvé par build), le verrou doit refuser", () => {
    // Prouvé : la route compilée devient `e.r(<chargeur de fil>)(t.Worker)`,
    // fil « [worker thread]-src_server_auth_repositories_screens_ts_….js »,
    // résultat « exit 0 ». Le verrou ne relève `new Worker(…)` que si le
    // premier argument est écrit `new URL(…)` sur place.
    const file = "src/app/qa-w3/route.ts";
    const v = check({
      [file]: `import { Worker } from "node:worker_threads";
export const dynamic = "force-static";
export async function GET() {
  const u = new URL("../../server/auth/repositories/screens.ts", import.meta.url);
  const w = new Worker(u);
  const r = await new Promise<string>((ok) => { w.on("exit", (c) => ok("exit " + c)); });
  return new Response(\`QA-PREUVE-W3:\${r}\`);
}
`,
    });
    expectRefused(v, file);
  });

  it("const { Worker: W4 } = wt (déstructuration) vers la base brute : fil compilé et exécuté (prouvé par build), le verrou doit refuser", () => {
    // Prouvé : fil « [worker thread]-src_server_db_unsafe-system_ts_….js »,
    // résultat « exit 0 ».
    const file = "src/app/qa-w4/route.ts";
    const v = check({
      "src/server/db/unsafe-system.ts": "export const rawDb = 1;\n",
      [file]: `import * as wt from "node:worker_threads";
const { Worker: W4 } = wt;
export const dynamic = "force-static";
export async function GET() {
  const w = new W4(new URL("../../server/db/unsafe-system.ts", import.meta.url));
  const r = await new Promise<string>((ok) => { w.on("exit", (c) => ok("exit " + c)); });
  return new Response(\`QA-PREUVE-W4:\${r}\`);
}
`,
    });
    expectRefused(v, file);
  });

  it("témoin : avec le nom Worker (sans renommage), le verrou refuse déjà", () => {
    const file = "src/app/qa-w1/route.ts";
    const v = check({ [file]: workerRoute("Worker", "../../server/auth/repositories/screens.ts").replace("{ Worker as Worker }", "{ Worker }") });
    expectRefused(v, file, /dépôts de la garde/);
  });
});

// ---------------------------------------------------------------------------
// Rejeu des pièges prouvés par build : refusés
// ---------------------------------------------------------------------------

describe("QA T06f — pièges rejoués avec un vrai build : refusés par le verrou", () => {
  const R_META = /import\.meta autre que \.url, \.dirname, \.filename/;

  it("import.meta.glob(…repositories/*.ts, { eager: true }) dans une route (build : assignInTx chargé)", () => {
    const file = "src/app/qa-glob/route.ts";
    const v = check({
      [file]: `const modules = import.meta.glob("../../server/auth/repositories/*.ts", { eager: true }) as Record<string, Record<string, unknown>>;
export const dynamic = "force-static";
export function GET() { return new Response(\`QA-PREUVE-A:\${Object.values(modules).map((x) => Object.keys(x).join(",")).join("|")}\`); }
`,
    });
    expectRefused(v, file, R_META);
  });

  it("import.meta.glob(…test-utils/*.ts) derrière as unknown as (build : assignScreenWithoutXiboJob chargé)", () => {
    const file = "src/app/qa-glob2/route.ts";
    const v = check({
      [file]: `const modules = (import.meta as unknown as { glob: (p: string, o: { eager: boolean }) => Record<string, Record<string, unknown>> }).glob("../../test-utils/*.ts", { eager: true });
export const dynamic = "force-static";
export function GET() { return new Response(\`QA-PREUVE-A2:\${Object.keys(modules).join("|")}\`); }
`,
    });
    expectRefused(v, file, R_META);
  });

  it("globals.css réel + chaînes \"/*\" … \"*/\" autour d'un @plugin (build : plugin exécuté)", () => {
    const css = BASE["src/app/globals.css"]!.replace(
      '@import "tailwindcss";',
      '@import "tailwindcss";\n.qa-a { content: "/*"; }\n@plugin "../../scripts/qa-plugin-b.cjs";\n.qa-b { content: "*/"; }',
    );
    const v = check({ "src/app/globals.css": css, "scripts/qa-plugin-b.cjs": "module.exports = { handler() {} };\n" });
    expectRefused(v, "src/app/globals.css", /@plugin \/ @config/);
  });

  it("@import \"./theme.css\" vers un dossier theme.css/ (package.json « style » → p.txt avec @plugin ; build : plugin exécuté)", () => {
    const css = BASE["src/app/globals.css"]!.replace('@import "tailwindcss";', '@import "tailwindcss";\n@import "./theme.css";');
    const v = check({
      "src/app/globals.css": css,
      "src/app/theme.css/package.json": '{ "style": "p.txt" }\n',
      "src/app/theme.css/p.txt": '@plugin "../../../scripts/qa-plugin-c.cjs";\n',
      "scripts/qa-plugin-c.cjs": "module.exports = { handler() {} };\n",
    });
    expectRefused(v, "src/app/globals.css", /n'est pas un fichier \.css ordinaire/);
  });
});

describe("QA T06f — src/test-utils/screens-assign.ts inaccessible au code de l'application", () => {
  const R_TEST = /fichier de test importé par du code qui n'est pas un test/;
  const I = "import { assignScreenWithoutXiboJob } from";

  it.each([
    ["src/app/qa2/route.ts", `${I} "@/test-utils/screens-assign";\nexport function GET() { return new Response(typeof assignScreenWithoutXiboJob); }\n`],
    ["src/server/screens/qa-relais.ts", `${I} "../../test-utils/screens-assign";\nexport const f = assignScreenWithoutXiboJob;\n`],
    ["src/worker/jobs/qa-relais.ts", `${I} "../../test-utils/screens-assign.ts";\nexport const f = assignScreenWithoutXiboJob;\n`],
    ["scripts/qa-relais.ts", `${I} "../src/test-utils/screens-assign";\nexport const f = assignScreenWithoutXiboJob;\n`],
    ["src/server/qa-dyn.ts", 'export const f = () => import("@/test-utils/screens-assign");\n'],
    ["src/server/auth/qa-reexport.ts", 'export * from "@/test-utils/screens-assign";\n'],
    ["src/server/qa-req.ts", 'const m = require("../test-utils/screens-assign");\nexport const f = m;\n'],
  ])("%s : refusé", (file, code) => {
    expectRefused(check({ [file]: code }), file, R_TEST);
  });
});

// ---------------------------------------------------------------------------
// Faux positifs : rien de tout cela ne doit être refusé (compilé par next build)
// ---------------------------------------------------------------------------

describe("QA T06f — faux positifs pour les prochains tickets (admin, publication, médias)", () => {
  it("CSS Tailwind courant, CSS modules, next/font/local, next/image, images importées, import.meta.url dans le worker", () => {
    const css = BASE["src/app/globals.css"]!.replace(
      '@import "tailwindcss";',
      `@import "tailwindcss" source(none);
@import url("../styles/theme2.css");
@import "../styles/theme.css" layer(components);
@source "../components";
@source inline("bg-rose");
@custom-variant dark (&:where(.dark, .dark *));
@utility zone-tactile { min-height: 44px; min-width: 44px; }
@variant hover { .x { color: red; } }
.fleche::after { content: "→ /* pas un commentaire */"; }
.logo { background: url("data:image/svg+xml;utf8,<svg/>"); }
.guill { content: '"'; }
.esc { content: "\\"*/"; }`,
    );
    const v = check({
      "src/app/globals.css": css,
      "src/styles/theme.css": "@layer components {\n  .carte { @apply rounded-lg bg-creme p-4; }\n}\n",
      "src/styles/theme2.css": ".t2 { color: red; }\n",
      "src/components/carte.module.css": '@reference "../app/globals.css";\n.boite { composes: x from "./autre.module.css"; padding: 1rem; }\n.b2 { @apply bg-rose; }\n',
      "src/components/autre.module.css": ".x { color: red; }\n",
      "src/assets/logo.png": "png",
      "src/assets/icone.svg": '<svg width="1" height="1"/>\n',
      "src/assets/police.woff2": "woff2",
      "src/components/carte.tsx": `import Image from "next/image";
import localFont from "next/font/local";
import styles from "./carte.module.css";
import logo from "../assets/logo.png";
import icone from "@/assets/icone.svg";
const police = localFont({ src: "../assets/police.woff2", variable: "--font-qa" });
export function Carte() {
  return (
    <div className={\`\${styles.boite} \${police.variable} carte zone-tactile\`}>
      <Image src={logo} alt="" width={1} height={1} />
      <Image src={icone} alt="" width={1} height={1} />
      <Image src="/logo.svg" alt="" width={1} height={1} />
    </div>
  );
}
`,
      "src/app/qa-fp/page.tsx": 'import { Carte } from "@/components/carte";\nexport default function Page() { return <Carte />; }\n',
      "src/worker/qa/chemins.ts": `import path from "node:path";
import { fileURLToPath } from "node:url";
export const ici = fileURLToPath(import.meta.url);
export const dossier = import.meta.dirname ?? path.dirname(ici);
export const fichier = import.meta.filename;
export const migrations = new URL("../../../drizzle/", import.meta.url);
export const estPrincipal = process.argv[1] === fileURLToPath(import.meta.url);
`,
    });
    expect(v, show(v)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Tour 2 (commits 3c77a73, 51fec7b, 64b3ecb), rejoué avec de vrais builds
// ---------------------------------------------------------------------------

describe("QA T06f tour 2 — new URL seul et cibles que Turbopack ne résout pas", () => {
  it("new URL(\"../../test-utils/screens-assign.ts\", import.meta.url) seul (build : source copié dans .next/server/assets/) : refusé", () => {
    const file = "src/app/r4/route.ts";
    const v = check({
      [file]: 'export const dynamic = "force-static";\nexport function GET() { return new Response(new URL("../../test-utils/screens-assign.ts", import.meta.url).href); }\n',
    });
    expectRefused(v, file, /fichier de test importé/);
  });

  it("sans extension ou par l'alias @/ (fichier « absent », permis par le verrou) : Turbopack ne le résout pas, le build échoue (prouvé) — pas de contournement", () => {
    // Prouvé : « Module not found: Can't resolve '../../server/auth/repositories/screens' »,
    // idem pour '../../test-utils/screens-assign' et '@/server/auth/repositories/screens.ts'.
    const file = "src/app/e1/route.ts";
    const v = check({
      [file]: 'import { Worker as W } from "node:worker_threads";\nexport function GET() { new W(new URL("../../server/auth/repositories/screens", import.meta.url)); return new Response("x"); }\n',
    });
    expect(v.filter((x) => x.file === file), show(v)).toEqual([]);
  });
});

describe("QA T06f tour 2 — BLOQUANT : base import.meta.url dans une expression que le verrou ne lit pas (formes non listées dans la décision)", () => {
  // Prouvé par build sur la branche du tour 2 : pour chacune, la route compilée
  // devient `e.r(<chargeur de fil>)(t.Worker)`, le fil
  // « [worker thread]-src_server_auth_repositories_screens_ts_….js » est émis
  // et la route renvoie « exit 0 ». Verrou vert.
  // Piste : relever tout appel/new dont le 2e argument CONTIENT import.meta
  // (parcours du sous-arbre), et n'autoriser import.meta.url ailleurs que dans
  // fileURLToPath(import.meta.url) — ce qui fermerait aussi les détours par
  // fonction, propriété ou variable réaffectée.
  const route = (base: string) => `import { Worker as W } from "node:worker_threads";
export const dynamic = "force-static";
export async function GET() {
  const w = new W(new URL("../../server/auth/repositories/screens.ts", ${base}));
  const r = await new Promise<string>((ok) => { w.on("exit", (c) => ok("exit " + c)); });
  return new Response(\`QA-PREUVE:\${r}\`);
}
`;
  it.each([
    ["gabarit `${import.meta.url}`", "`${import.meta.url}`"],
    ["concaténation import.meta.url + \"\"", 'import.meta.url + ""'],
    ["ternaire true ? import.meta.url : \"\"", 'true ? import.meta.url : ""'],
  ])("%s : le verrou doit refuser", (_label, base) => {
    const file = "src/app/t1/route.ts";
    expectRefused(check({ [file]: route(base) }), file);
  });
});

// ---------------------------------------------------------------------------
// Tour 3 (commit 22d6f72) : import.meta.url en liste blanche
// ---------------------------------------------------------------------------

describe("QA T06f tour 3 — rejeu avec de vrais builds : refusés", () => {
  it("base par fonction fléchée `const base = () => import.meta.url` (build : fil compilé, exit 0) : refusé", () => {
    const file = "src/app/f4/route.ts";
    const v = check({
      [file]: `import { Worker as W } from "node:worker_threads";
const base = () => import.meta.url;
export function GET() { new W(new URL("../../server/auth/repositories/screens.ts", base())); return new Response("x"); }
`,
    });
    expectRefused(v, file, /import\.meta\.url hors liste blanche/);
  });
});

describe("QA T06f tour 3 — BLOQUANT : import.meta.url en 2e argument d'une fonction quelconque qui le renvoie", () => {
  // Prouvé par build (branche au commit 22d6f72) : Turbopack évalue la
  // fonction, compile le dépôt de la garde en fil
  // (`e.r(<chargeur de fil>)(t.Worker)`) et la route renvoie « exit 0 ».
  // Verrou vert : « 2e argument direct d'un appel » accepte n'importe quel
  // appel ; le 1er argument ("../favicon.ico", "./") est un fichier non-code
  // ou un dossier, donc permis, et la valeur renvoyée n'est plus suivie.
  // Piste : limiter la 1re place de la liste blanche à `new URL("littéral",
  // import.meta.url)` (new, appelé `URL`). Le cas `const b = new URL("…",
  // import.meta.url)` réutilisé comme base n'est PAS suivi par Turbopack
  // (prouvé : Node cherche « .next/server/auth/repositories/screens.ts »).
  const route = (decl: string) => `import { Worker as W } from "node:worker_threads";
${decl}
export const dynamic = "force-static";
export async function GET() {
  const w = new W(new URL("../../server/auth/repositories/screens.ts", base));
  const r = await new Promise<string>((ok) => { w.on("exit", (c) => ok("exit " + c)); });
  return new Response(\`QA-PREUVE:\${r}\`);
}
`;
  it.each([
    ["fonction fléchée à 2 paramètres", 'const pick = (_a: string, b: string) => b;\nconst base = pick("../favicon.ico", import.meta.url);'],
    ["expression de fonction", 'const pick2 = function (_a: string, x: string) { return x; };\nconst base = pick2("./", import.meta.url);'],
  ])("%s : le verrou doit refuser", (_label, decl) => {
    const file = "src/app/h1/route.ts";
    const v = check({ "src/app/favicon.ico": "ico", [file]: route(decl) });
    expectRefused(v, file);
  });
});

describe("QA T06f — backlog (non bloquant selon la règle)", () => {
  it.todo(
    "tour 3, non exploitables (prouvé par build) : `fileURLToPath(import.meta.url)` puis `new W(new URL(p, pathToFileURL(chemin)))`, `import.meta.dirname` + pathToFileURL, `URL.parse(\"./\", import.meta.url)` réutilisé comme base — Turbopack ne les suit pas, Node exécute le fichier source d'origine dans src/ et échoue sur l'alias @/ ; `new W(path.join(import.meta.dirname, …))` et `new W(import.meta.dirname + …)` — build en échec (« Can't resolve <dynamic> »)",
  );
  it("import.meta.env (documenté par Turbopack : import.meta.env.DEV, MODE…) est refusé hors des tests : utiliser process.env.NODE_ENV (T14b, ancien it.todo)", () => {
    const file = "src/app/env/route.ts";
    const v = check({ [file]: 'export const dev = import.meta.env.DEV;\nexport function GET() { return new Response(String(dev)); }\n' });
    expectRefused(v, file, /import\.meta autre que \.url, \.dirname, \.filename/);
  });
  it("ancienne LIMITE EXPLOITABLE (prouvé par build, tour 2) : `const base = () => import.meta.url;` puis `new W(new URL(\"../../server/auth/repositories/screens.ts\", base()))` : refusé (T14b, ancien it.todo)", () => {
    const file = "src/app/f5/route.ts";
    const v = check({
      [file]: `import { Worker as W } from "node:worker_threads";
const base = () => import.meta.url;
export function GET() { new W(new URL("../../server/auth/repositories/screens.ts", base())); return new Response("x"); }
`,
    });
    expectRefused(v, file, /import\.meta\.url hors liste blanche/);
  });
  it.each([
    ["propriété `{ u: import.meta.url }.u`", "{ u: import.meta.url }.u"],
    ["variable réaffectée", "(() => { let b = \"\"; b = import.meta.url; return b; })()"],
  ])("ancienne limite documentée (prouvé par build, tour 2) : base par %s : refusé (T14b, ancien it.todo)", (_label, base) => {
    const file = "src/app/f6/route.ts";
    const v = check({
      [file]: `import { Worker as W } from "node:worker_threads";
export function GET() { new W(new URL("../../server/auth/repositories/screens.ts", ${base})); return new Response("x"); }
`,
    });
    expectRefused(v, file, /import\.meta\.url hors liste blanche/);
  });
});
