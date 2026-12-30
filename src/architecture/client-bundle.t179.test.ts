// T179 — Ce que les composants client emportent dans le navigateur.
//
// T129 (`src/app/(client)/ecrans/[id]/editor-imports.t129*.test.ts`) ne suit
// que la cascade d'`editor.tsx`. Ici, le point de départ est CHAQUE fichier de
// `src/` (hors tests) qui commence par la directive "use client", trouvé par
// le test lui-même. On suit tout ce qui est chargé à l'exécution (`import`,
// `export … from`, `export *`, `import()`, `require()` relevés par
// `collectUsages` du verrou d'import ; les imports de type seul sont ignorés),
// sauf les modules "use server" de `src/app/` (Next les remplace par des
// références ; liste exacte SERVER_ACTIONS).
//
// Refusé, en nommant le fichier et la ligne : un module intégré de Node, un
// fichier de `src/worker/`, de `src/db/` (même marqué "use server"), un module
// "use server" hors de `src/app/`, un fichier de `src/server/` hors de la liste
// exacte SERVER_MODULES, hors de `src/`, un import local introuvable ou à
// plusieurs fichiers candidats, un dictionnaire admin atteint depuis un point
// de départ hors de `src/app/admin/` ; `fetch`, `XMLHttpRequest`, « xibo » (et
// les autres appels réseau du test QA T129) dans les noms et les textes
// décodés, hors de la liste exacte TEXT_EXCEPTIONS. Voir docs/decisions.md (T179).
import fs from "node:fs";
import { builtinModules } from "node:module";
import os from "node:os";
import path from "node:path";
import ts from "typescript";
import { afterAll, describe, expect, it } from "vitest";
import { collectUsages } from "@/architecture/import-boundaries";

const REPO = path.resolve(import.meta.dirname, "../..");

// ---------------------------------------------------------------------------
// Listes exactes (à relire en revue quand elles changent)
// ---------------------------------------------------------------------------

/**
 * Seuls fichiers de `src/server/` atteints par les composants client : modules
 * purs (calculs, textes), sans base, sans Xibo, sans Node. Liste exacte,
 * triée : un fichier de plus ou de moins dans la cascade fait échouer le test.
 */
const SERVER_MODULES: readonly string[] = [
  "src/server/auth/period-limits.ts",
  "src/server/campaigns/advice.ts",
  "src/server/campaigns/calendar.ts",
  "src/server/campaigns/describe.ts",
  "src/server/campaigns/occurrences.ts",
  "src/server/campaigns/rule.ts",
  "src/server/campaigns/validate.ts",
  "src/server/campaigns/week-preview.ts",
  "src/server/express/closing-end.ts",
  "src/server/express/display.ts",
  "src/server/express/end-input.ts",
  "src/server/express/recap.ts",
  "src/server/express/rules.ts",
  "src/server/media/formats.ts",
  "src/server/publish/period.ts",
  "src/server/restaurants/closing.ts",
  "src/server/screens/format.ts",
  "src/server/text.ts",
];

/**
 * Seules occurrences permises (par fichier) d'un mot interdit dans le code
 * atteint, sous la forme « fichier : nom|texte <texte décodé> ». Une entrée
 * par occurrence (les doublons comptent) ; une entrée qui ne sert plus fait
 * aussi échouer le test.
 */
const TEXT_EXCEPTIONS: readonly string[] = [
  // Envoi d'un fichier vers notre serveur avec barre de progression (T07) :
  // `fetch` ne donne pas l'avancement de l'envoi. Adresse : notre route.
  "src/app/(client)/mediatheque/import-zone.tsx : nom XMLHttpRequest",
  // Écran admin « Supprimer un écran » : nom d'un champ (booléen) calculé côté serveur.
  "src/app/admin/ecrans/suppression.tsx : nom missingInXibo",
  "src/app/admin/ecrans/suppression.tsx : nom missingInXibo",
  "src/app/admin/ecrans/suppression.tsx : nom missingInXibo",
  // Calcul pur d'une date « AAAA-MM-JJ HH:MM:SS » (aucun appel) ; la fonction
  // est dans le fichier, pas forcément utilisée par le navigateur.
  "src/server/campaigns/calendar.ts : nom xiboWallDate",
  // Champ « identifiant de l'événement » lu pour l'état d'une diffusion
  // express (type, lecture `b.xiboEventId`, `Pick<…, "xiboEventId">`).
  "src/server/express/display.ts : nom xiboEventId",
  "src/server/express/display.ts : nom xiboEventId",
  "src/server/express/display.ts : nom xiboEventId",
  "src/server/express/display.ts : texte xiboEventId",
  // Libellé du menu admin (comme T129).
  "src/i18n/en.ts : texte Differences with Xibo",
  "src/i18n/fr.ts : texte Écarts avec Xibo",
];

/**
 * Modules "use server" atteints par les composants client (non parcourus :
 * Next n'en envoie que des références). Liste exacte, triée ; tous dans
 * `src/app/` (ailleurs, refusé).
 */
const SERVER_ACTIONS: readonly string[] = [
  "src/app/(client)/campagnes/actions.ts",
  "src/app/(client)/diffusion-express/actions.ts",
  "src/app/(client)/ecrans/[id]/actions.ts",
  "src/app/(client)/ecrans/actions.ts",
  "src/app/(client)/mediatheque/actions.ts",
  "src/app/admin/equipe/actions.ts",
  "src/app/admin/gestion-actions.ts",
  "src/app/connexion/actions.ts",
  "src/app/invitation/actions.ts",
];

/**
 * Dictionnaires de l'espace admin (chargés par les composants client de
 * `src/app/admin/`, et seulement par eux : un autre point de départ qui les
 * atteint est refusé) : l'équipe Tevee y lit « Xibo » en clair. Nombre exact
 * de textes (clés comprises) qui contiennent « xibo » et rien d'autre
 * d'interdit ; un nom, `fetch`, `XMLHttpRequest`… n'y est jamais permis.
 */
const ADMIN_XIBO_TEXTS: Readonly<Record<string, number>> = {
  "src/i18n/admin/en.ts": 51,
  "src/i18n/admin/fr.ts": 51,
};

/** Paquets de node_modules atteints, chemin complet tel qu'écrit dans l'import (liste exacte, triée). */
const PACKAGES: readonly string[] = ["next/link", "next/navigation", "react"];

/** En dessous, le filtre des points de départ est sûrement cassé. */
const MIN_ENTRIES = 30;

// ---------------------------------------------------------------------------
// Contrôle
// ---------------------------------------------------------------------------

type CheckOptions = {
  /** Racine du dépôt contrôlé (contient `src/` et `tsconfig.json`). */
  root: string;
  /** Dossier node_modules où chercher les paquets (par défaut celui de `root`). */
  nodeModules?: string;
  serverModules: readonly string[];
  textExceptions: readonly string[];
  /**
   * Nombre exact, par fichier, de textes permis qui ne contiennent que « xibo »
   * (voir ADMIN_XIBO_TEXTS). Ces fichiers, comme tout `src/i18n/admin/`, ne
   * doivent être atteints que depuis les points de départ de `src/app/admin/`.
   */
  xiboTextCounts?: Readonly<Record<string, number>>;
};

type Report = {
  /** Points de départ ("use client"), relatifs à la racine, triés. */
  entries: string[];
  /** Fichiers parcourus, triés. */
  files: string[];
  /** Fichiers de `src/server/` atteints (permis ou non), triés. */
  serverFiles: string[];
  /** Modules "use server" de `src/app/` atteints (non parcourus), triés. */
  serverActions: string[];
  /** Paquets atteints (chemin complet), triés. */
  packages: string[];
  /** Feuilles de style atteintes (non parcourues : `@import` est contrôlé par le verrou d'import), triées. */
  styles: string[];
  /** Problèmes, chacun commençant par le fichier fautif. */
  problems: string[];
};

const CODE_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".mts", ".cts"];
const CODE_FILE = /\.(ts|tsx|js|jsx|mjs|cjs|mts|cts)$/;
const DECLARATION_FILE = /\.d\.(ts|mts|cts)$/;
const TEST_FILE = /\.test\.[^/]+$/;
const STYLE_FILE = /\.css$/;

const toPosix = (p: string) => p.split(path.sep).join("/");

function isFile(abs: string): boolean {
  try {
    return fs.statSync(abs).isFile();
  } catch {
    return false;
  }
}

function scriptKind(file: string): ts.ScriptKind {
  if (/\.(tsx)$/.test(file)) return ts.ScriptKind.TSX;
  if (/\.(jsx)$/.test(file)) return ts.ScriptKind.JSX;
  if (/\.(js|mjs|cjs)$/.test(file)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

const parse = (file: string, source: string) => ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKind(file));

/** Directives du prologue (textes décodés), dans l'ordre. */
function prologue(sf: ts.SourceFile): string[] {
  const out: string[] = [];
  for (const st of sf.statements) {
    if (!ts.isExpressionStatement(st) || !ts.isStringLiteral(st.expression)) break;
    out.push(st.expression.text);
  }
  return out;
}

/**
 * Point de départ : une directive "use client" dans le prologue (la première
 * instruction en pratique ; on prend tout le prologue, plus large).
 */
function isClientEntry(file: string, source: string): boolean {
  return prologue(parse(file, source)).includes("use client");
}

/**
 * Module non suivi : sa première instruction est exactement la directive
 * "use server" (texte brut, sans échappement : sinon Next ne la reconnaît
 * pas et le module serait embarqué).
 */
function isServerActionsModule(file: string, source: string): boolean {
  const first = parse(file, source).statements[0];
  if (!first || !ts.isExpressionStatement(first) || !ts.isStringLiteral(first.expression)) return false;
  const raw = first.expression.getText();
  return raw === '"use server"' || raw === "'use server'";
}

/** Fichiers de code de `src/` (hors tests et `.d.ts`), relatifs à la racine, triés. */
function listSrcCodeFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules") walk(abs);
      } else if (entry.isFile() && CODE_FILE.test(entry.name) && !DECLARATION_FILE.test(entry.name) && !TEST_FILE.test(entry.name)) {
        out.push(toPosix(path.relative(root, abs)));
      }
    }
  };
  walk(path.join(root, "src"));
  return out.sort();
}

function findClientEntries(root: string): string[] {
  return listSrcCodeFiles(root).filter((rel) => isClientEntry(rel, fs.readFileSync(path.join(root, rel), "utf8")));
}

function compilerOptions(root: string): ts.CompilerOptions {
  const configPath = path.join(root, "tsconfig.json");
  const read = ts.readConfigFile(configPath, (p) => ts.sys.readFile(p));
  if (read.error) throw new Error(ts.flattenDiagnosticMessageText(read.error.messageText, "\n"));
  // Pas d'énumération des fichiers du projet : seules les options comptent.
  const host: ts.ParseConfigHost = { ...ts.sys, readDirectory: () => [] };
  return ts.parseJsonConfigFileContent(read.config, host, root, undefined, configPath).options;
}

/** Fichiers candidats d'un import local (tous ceux qui existent, sans doublon). */
function localCandidates(base: string): string[] {
  const out = new Set<string>();
  if (isFile(base)) out.add(base);
  for (const ext of CODE_EXTENSIONS) {
    if (isFile(base + ext)) out.add(base + ext);
    if (isFile(path.join(base, `index${ext}`))) out.add(path.join(base, `index${ext}`));
  }
  // `./x.js` peut désigner `x.ts` ou `x.tsx` (résolution « bundler »).
  const jsLike = /\.(m|c)?jsx?$/.exec(base);
  if (jsLike) {
    const stem = base.slice(0, -jsLike[0].length);
    const tsExts = jsLike[1] === "m" ? [".mts"] : jsLike[1] === "c" ? [".cts"] : [".ts", ".tsx"];
    for (const ext of tsExts) if (isFile(stem + ext)) out.add(stem + ext);
  }
  return [...out].sort();
}

function packageName(specifier: string): string {
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : (parts[0] ?? specifier);
}

const BUILTINS = new Set(builtinModules);
function isNodeBuiltin(specifier: string): boolean {
  return specifier.startsWith("node:") || BUILTINS.has(specifier) || BUILTINS.has(specifier.split("/")[0] ?? specifier);
}

/**
 * `import { type A, type B } from "x"` et `export { type A } from "x"` : tout
 * est type, TypeScript efface la déclaration. `collectUsages` les compte ; on
 * les retire (clé ligne + chemin, avec le nombre d'occurrences).
 */
function allTypeOnlyKeys(sf: ts.SourceFile): Map<string, number> {
  const keys = new Map<string, number>();
  const add = (node: ts.Node, spec: ts.Expression) => {
    if (!ts.isStringLiteral(spec)) return;
    const key = `${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}\0${spec.text}`;
    keys.set(key, (keys.get(key) ?? 0) + 1);
  };
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st)) {
      const clause = st.importClause;
      const named = clause?.namedBindings;
      if (clause && !clause.isTypeOnly && !clause.name && named && ts.isNamedImports(named) && named.elements.length > 0 && named.elements.every((e) => e.isTypeOnly)) {
        add(st, st.moduleSpecifier);
      }
    } else if (ts.isExportDeclaration(st) && st.moduleSpecifier && !st.isTypeOnly) {
      const named = st.exportClause;
      if (named && ts.isNamedExports(named) && named.elements.length > 0 && named.elements.every((e) => e.isTypeOnly)) {
        add(st, st.moduleSpecifier);
      }
    }
  }
  return keys;
}

/** Modules chargés à l'exécution par un fichier, avec leur ligne. */
function runtimeUsages(file: string, source: string, sf: ts.SourceFile) {
  const typeOnly = allTypeOnlyKeys(sf);
  const out: { specifier: string; line: number }[] = [];
  const problems: { line: number; message: string }[] = [];
  for (const usage of collectUsages(file, source)) {
    if (usage.kind === "syntax") {
      problems.push({ line: usage.line, message: `${usage.rule} (${usage.text})` });
      continue;
    }
    if (usage.kind === "url") {
      problems.push({ line: usage.line, message: `new URL(« ${usage.specifier} », import.meta.url) non suivi par ce contrôle` });
      continue;
    }
    const key = `${usage.line}\0${usage.specifier}`;
    const left = typeOnly.get(key) ?? 0;
    if (left > 0) {
      typeOnly.set(key, left - 1);
      continue;
    }
    out.push({ specifier: usage.specifier, line: usage.line });
  }
  return { usages: out, problems };
}

/**
 * Noms interdits (comparés au nom décodé, casse ignorée) : ceux du test QA
 * T129. `fetch` compte où qu'il soit (appel, `fetch?.(`, `(0, fetch)(`,
 * propriété, texte de `window["fetch"]`).
 */
const NETWORK_NAMES = new Set(
  ["fetch", "XMLHttpRequest", "WebSocket", "EventSource", "sendBeacon", "importScripts", "WebTransport", "require"].map((n) => n.toLowerCase()),
);
/** Dans un nom ou un texte décodé, n'importe où (casse ignorée). */
const NETWORK_TEXT = /fetch\s*\(|xmlhttprequest/i;
const XIBO = /xibo/i;

/** `\uXXXX`, `\u{…}`, `\xXX` d'une expression régulière (texte brut). */
function decodeEscapes(raw: string): string {
  return raw
    .replace(/\\u\{([0-9a-f]+)\}/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/\\u([0-9a-f]{4})/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\x([0-9a-f]{2})/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16)));
}

/** Entités numériques HTML (`&#105;`, `&#x69;`) : React les décode dans le JSX. */
function decodeJsxEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#([0-9]+);/g, (_, d: string) => String.fromCodePoint(parseInt(d, 10)));
}

function isModulePath(node: ts.Node): boolean {
  const p = node.parent;
  if (!p) return false;
  if ((ts.isImportDeclaration(p) || ts.isExportDeclaration(p)) && p.moduleSpecifier === node) return true;
  if (ts.isExternalModuleReference(p) && p.expression === node) return true;
  return ts.isCallExpression(p) && p.expression.kind === ts.SyntaxKind.ImportKeyword && p.arguments[0] === node;
}

const inJsx = (node: ts.Node) => node.parent !== undefined && (ts.isJsxAttribute(node.parent) || ts.isJsxText(node));

/**
 * Mots interdits d'un fichier (commentaires exclus : ce ne sont pas des
 * nœuds), noms et textes DÉCODÉS, types compris. Seuls les chemins d'import
 * sont sautés : leur cible est contrôlée par la résolution.
 */
function forbiddenWords(sf: ts.SourceFile): { line: number; label: string; onlyXiboText: boolean }[] {
  const hits: { line: number; label: string; onlyXiboText: boolean }[] = [];
  const lineOf = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const check = (node: ts.Node, kind: "nom" | "texte", text: string) => {
    const network = NETWORK_NAMES.has(text.trim().toLowerCase()) || NETWORK_TEXT.test(text);
    if (network || XIBO.test(text)) {
      hits.push({ line: lineOf(node), label: `${kind} ${text.trim().replace(/\s+/g, " ").slice(0, 80)}`, onlyXiboText: kind === "texte" && !network });
    }
  };
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) || ts.isPrivateIdentifier(node)) {
      check(node, "nom", node.text);
    } else if (ts.isJsxNamespacedName(node)) {
      check(node, "nom", `${node.namespace.text}:${node.name.text}`);
      return;
    } else if (ts.isJsxText(node)) {
      check(node, "texte", decodeJsxEntities(node.text));
    } else if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) {
      if (!isModulePath(node)) check(node, "texte", inJsx(node) ? decodeJsxEntities(node.text) : node.text);
    } else if (ts.isRegularExpressionLiteral(node)) {
      check(node, "texte", decodeEscapes(node.text));
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

function checkClientBundle(options: CheckOptions): Report {
  const { root } = options;
  const nodeModules = options.nodeModules ?? path.join(root, "node_modules");
  const src = path.join(root, "src");
  const tsOptions = compilerOptions(root);
  const tsCache = ts.createModuleResolutionCache(root, (f) => f, tsOptions);
  const relOf = (abs: string) => toPosix(path.relative(root, abs));

  const entries = findClientEntries(root);
  const seen = new Set<string>();
  const serverFiles = new Set<string>();
  const serverActions = new Set<string>();
  const packages = new Set<string>();
  const styles = new Set<string>();
  const problems: string[] = [];
  const hits: { rel: string; line: number; label: string; onlyXiboText: boolean }[] = [];
  // Deux parcours : d'abord depuis les points de départ hors de src/app/admin/
  // (là, atteindre un dictionnaire admin est refusé), puis depuis ceux de
  // src/app/admin/ (fichiers pas encore vus seulement).
  const isAdminEntry = (rel: string) => rel.startsWith("src/app/admin/");
  const queue = entries.filter((rel) => !isAdminEntry(rel)).map((rel) => path.join(root, rel));
  const adminQueue = entries.filter(isAdminEntry).map((rel) => path.join(root, rel));
  let outsideAdmin = true;

  while (queue.length > 0 || adminQueue.length > 0) {
    if (queue.length === 0) {
      outsideAdmin = false;
      queue.push(...adminQueue.splice(0));
    }
    const abs = queue.shift()!;
    if (seen.has(abs)) continue;
    seen.add(abs);
    const rel = relOf(abs);
    const source = fs.readFileSync(abs, "utf8");
    const sf = parse(abs, source);
    const { usages, problems: syntax } = runtimeUsages(abs, source, sf);
    for (const p of syntax) problems.push(`${rel} : ligne ${p.line} : ${p.message}`);

    for (const { specifier: spec, line } of usages) {
      const at = `${rel} : ligne ${line}`;
      const local = spec.startsWith("@/") || spec.startsWith(".") || spec.startsWith("/");
      if (!local) {
        if (isNodeBuiltin(spec)) problems.push(`${at} : module intégré de Node « ${spec} »`);
        else if (!isFile(path.join(nodeModules, packageName(spec), "package.json"))) problems.push(`${at} : « ${spec} » n'est pas un paquet installé`);
        else packages.add(spec);
        continue;
      }
      if (spec.startsWith("/")) {
        problems.push(`${at} : chemin absolu « ${spec} » interdit`);
        continue;
      }
      const base = spec.startsWith("@/") ? path.join(src, spec.slice(2)) : path.resolve(path.dirname(abs), spec);
      const candidates = localCandidates(base);
      if (candidates.length === 0) {
        problems.push(`${at} : import local « ${spec} » introuvable`);
        continue;
      }
      if (candidates.length > 1) {
        problems.push(`${at} : import local « ${spec} » ambigu, plusieurs fichiers candidats : ${candidates.map(relOf).join(", ")}`);
        continue;
      }
      const target = candidates[0]!;
      const targetRel = relOf(target);
      if (!targetRel.startsWith("src/")) {
        problems.push(`${at} : « ${spec} » mène hors de src/ (${targetRel})`);
        continue;
      }
      if (STYLE_FILE.test(target)) {
        styles.add(targetRel);
        continue;
      }
      if (!CODE_FILE.test(target) || DECLARATION_FILE.test(target)) {
        problems.push(`${at} : « ${spec} » mène à ${targetRel}, qui n'est pas un fichier de code contrôlé`);
        continue;
      }
      // Contre-vérification par TypeScript (tsconfig de la racine, alias compris).
      const byTs = ts.resolveModuleName(spec, abs, tsOptions, ts.sys, tsCache).resolvedModule;
      if (!byTs || path.resolve(byTs.resolvedFileName) !== target) {
        problems.push(`${at} : « ${spec} » : TypeScript le résout autrement (${byTs ? relOf(path.resolve(byTs.resolvedFileName)) : "introuvable"}) que ce contrôle (${targetRel})`);
        continue;
      }
      // Refus d'abord : un fichier de src/worker/, src/db/ ou src/server/
      // marqué "use server" n'échappe pas au contrôle.
      if (targetRel.startsWith("src/worker/") || targetRel.startsWith("src/db/")) {
        problems.push(`${at} : « ${spec} » mène à ${targetRel} (${targetRel.split("/")[1]}/ ne doit jamais partir dans le navigateur)`);
        continue;
      }
      if (isServerActionsModule(target, fs.readFileSync(target, "utf8"))) {
        if (!targetRel.startsWith("src/app/")) {
          problems.push(`${at} : « ${spec} » mène à ${targetRel}, module "use server" hors de src/app/ (ses fonctions deviendraient des actions serveur appelables par n'importe quel navigateur)`);
          continue;
        }
        serverActions.add(targetRel);
        continue;
      }
      if (outsideAdmin && (targetRel.startsWith("src/i18n/admin/") || options.xiboTextCounts?.[targetRel] !== undefined)) {
        problems.push(`${at} : « ${spec} » mène à ${targetRel} (dictionnaire admin, réservé aux composants client de src/app/admin/)`);
      }
      if (targetRel.startsWith("src/server/")) {
        serverFiles.add(targetRel);
        if (!options.serverModules.includes(targetRel)) {
          problems.push(`${at} : « ${spec} » mène à ${targetRel} (src/server/ hors de la liste des modules purs permis)`);
          continue;
        }
      }
      queue.push(target);
    }
    for (const hit of forbiddenWords(sf)) hits.push({ rel, ...hit });
  }

  // Mots interdits : chaque exception sert une fois ; le reste est refusé.
  const left = new Map<string, number>();
  for (const e of options.textExceptions) left.set(e, (left.get(e) ?? 0) + 1);
  const xiboCounts = new Map<string, number>();
  for (const hit of hits) {
    const key = `${hit.rel} : ${hit.label}`;
    const n = left.get(key) ?? 0;
    if (n > 0) left.set(key, n - 1);
    else if (hit.onlyXiboText && options.xiboTextCounts?.[hit.rel] !== undefined) xiboCounts.set(hit.rel, (xiboCounts.get(hit.rel) ?? 0) + 1);
    else problems.push(`${hit.rel} : ligne ${hit.line} : contient ${hit.label} (fetch, XMLHttpRequest, xibo et autres appels réseau interdits dans le code du navigateur)`);
  }
  for (const [e, n] of left) for (let i = 0; i < n; i++) problems.push(`${e} : exception inutilisée (à retirer de la liste)`);
  for (const [rel, expected] of Object.entries(options.xiboTextCounts ?? {})) {
    const found = xiboCounts.get(rel) ?? 0;
    if (found !== expected) problems.push(`${rel} : ${found} texte(s) avec « xibo » au lieu de ${expected} (nombre exact à relire et mettre à jour)`);
  }

  return {
    entries,
    files: [...seen].map(relOf).sort(),
    serverFiles: [...serverFiles].sort(),
    serverActions: [...serverActions].sort(),
    packages: [...packages].sort(),
    styles: [...styles].sort(),
    problems,
  };
}

// ---------------------------------------------------------------------------
// Le code de l'application
// ---------------------------------------------------------------------------

describe("T179 — ce que les composants client emportent dans le navigateur", () => {
  const report = checkClientBundle({
    root: REPO,
    serverModules: SERVER_MODULES,
    textExceptions: TEXT_EXCEPTIONS,
    xiboTextCounts: ADMIN_XIBO_TEXTS,
  });

  it(`points de départ : les fichiers "use client" de src/, trouvés par le test (au moins ${MIN_ENTRIES})`, () => {
    expect(report.entries.length).toBeGreaterThanOrEqual(MIN_ENTRIES);
    expect(report.entries).toEqual(expect.arrayContaining(["src/app/(client)/ecrans/[id]/editor.tsx", "src/app/(client)/mediatheque/import-zone.tsx"]));
    expect(report.entries.every((rel) => rel.startsWith("src/") && !TEST_FILE.test(rel))).toBe(true);
  });

  it("aucun problème dans la cascade (Node, worker, base, serveur hors liste, mots interdits, imports ambigus ou introuvables)", () => {
    expect(report.problems).toEqual([]);
    // Le parcours descend bien : points de départ, modules serveur permis,
    // dictionnaires, et la cascade d'editor.tsx relevée par la QA T129.
    expect(report.files).toEqual(
      expect.arrayContaining([
        ...report.entries,
        ...SERVER_MODULES,
        "src/i18n/admin/fr.ts",
        "src/i18n/fr.ts",
        "src/app/(client)/ecrans/[id]/editor-state.ts",
        "src/components/double-click.ts",
      ]),
    );
  });

  it("fichiers de src/server/ atteints : exactement la liste des modules purs permis", () => {
    expect(report.serverFiles).toEqual([...SERVER_MODULES].sort());
    expect(SERVER_MODULES).toEqual([...SERVER_MODULES].sort());
  });

  it("paquets atteints : liste exacte, chemin complet", () => {
    expect(report.packages).toEqual(PACKAGES);
  });

  it("feuilles de style atteintes : liste exacte (non parcourues)", () => {
    expect(report.styles).toEqual(["src/app/globals.css"]);
  });

  it("modules \"use server\" atteints : liste exacte, triée, tous dans src/app/, non parcourus", () => {
    expect(report.serverActions).toEqual(SERVER_ACTIONS);
    expect(SERVER_ACTIONS).toEqual([...SERVER_ACTIONS].sort());
    expect(SERVER_ACTIONS.length).toBeGreaterThan(0);
    for (const rel of SERVER_ACTIONS) {
      expect(rel.startsWith("src/app/"), rel).toBe(true);
      expect(report.files, rel).not.toContain(rel);
    }
  });
});

// ---------------------------------------------------------------------------
// Le contrôle mord (petits dépôts créés dans un dossier temporaire)
// ---------------------------------------------------------------------------

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "t179-")));
afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

const FIXTURE_TSCONFIG = JSON.stringify({
  compilerOptions: { module: "esnext", moduleResolution: "bundler", allowJs: true, jsx: "react-jsx", strict: true, paths: { "@/*": ["./src/*"] } },
});
const CLIENT = '"use client";\n';
let fixtureCount = 0;

/** Petit dépôt : `files` (chemin relatif → contenu) plus un tsconfig avec l'alias `@/`. */
function fixture(files: Record<string, string>): string {
  const root = path.join(TMP, `cas-${++fixtureCount}`);
  for (const [rel, content] of Object.entries({ "tsconfig.json": FIXTURE_TSCONFIG, ...files })) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  return root;
}

function check(files: Record<string, string>, options: Partial<Omit<CheckOptions, "root">> = {}): Report {
  return checkClientBundle({ root: fixture(files), nodeModules: path.join(REPO, "node_modules"), serverModules: [], textExceptions: [], ...options });
}

const A = "src/components/a.tsx";
/** Un seul composant client `a.tsx` (directive + `code`), plus d'autres fichiers. */
const problemsOf = (code: string, files: Record<string, string> = {}, options: Partial<Omit<CheckOptions, "root">> = {}) =>
  check({ [A]: `${CLIENT}${code}\n`, ...files }, options).problems;

const DB = { "src/server/db/index.ts": "export const db = 1;\nexport type Db = number;\n" };

describe("T179 — points de départ", () => {
  it("directive \"use client\" en tête (commentaires permis avant), tous les fichiers de code ; pas les tests ni une directive après un import", () => {
    const report = check({
      "src/app/commentaire.tsx": `// Composant.\n/* bloc */\n${CLIENT}export const A = 1;\n`,
      "src/app/apostrophes.ts": "'use client';\nexport const B = 1;\n",
      "src/components/c.jsx": `${CLIENT}export const C = 1;\n`,
      "src/components/d.mjs": `${CLIENT}export const D = 1;\n`,
      "src/components/apres-import.tsx": `import "./c.jsx";\n${CLIENT}export const E = 1;\n`,
      "src/components/serveur.tsx": "export const F = 1;\n",
      "src/components/x.test.tsx": `${CLIENT}export const G = 1;\n`,
      "src/components/types.d.ts": `${CLIENT}export declare const H: number;\n`,
      "src/components/texte.ts": 'export const I = "use client";\n',
    });
    expect(report.entries).toEqual(["src/app/apostrophes.ts", "src/app/commentaire.tsx", "src/components/c.jsx", "src/components/d.mjs"]);
    expect(report.problems).toEqual([]);
  });
});

describe("T179 — le contrôle mord : modules refusés, fichier et ligne nommés", () => {
  it("un module de src/server/ hors liste (la base) : refusé, non parcouru, et la liste des fichiers serveur change", () => {
    const report = check({ [A]: `${CLIENT}import { db } from "@/server/db";\nexport const x = db;\n`, ...DB });
    expect(report.problems).toEqual([`${A} : ligne 2 : « @/server/db » mène à src/server/db/index.ts (src/server/ hors de la liste des modules purs permis)`]);
    expect(report.serverFiles).toEqual(["src/server/db/index.ts"]);
    expect(report.files).toEqual([A]);
  });

  it("un module serveur permis est parcouru : ce qu'il importe est contrôlé à son tour", () => {
    const report = check(
      { [A]: `${CLIENT}export { p } from "@/server/pur";\n`, "src/server/pur.ts": 'import { db } from "./db";\nexport const p = db;\n', ...DB },
      { serverModules: ["src/server/pur.ts"] },
    );
    expect(report.problems).toEqual(["src/server/pur.ts : ligne 1 : « ./db » mène à src/server/db/index.ts (src/server/ hors de la liste des modules purs permis)"]);
    expect(report.serverFiles).toEqual(["src/server/db/index.ts", "src/server/pur.ts"]);
  });

  it("src/worker/ et src/db/ : refusés", () => {
    expect(problemsOf('import { boucle } from "@/worker/boucle";\nexport const x = boucle;', { "src/worker/boucle.ts": "export const boucle = 1;\n" })).toEqual([
      `${A} : ligne 2 : « @/worker/boucle » mène à src/worker/boucle.ts (worker/ ne doit jamais partir dans le navigateur)`,
    ]);
    expect(problemsOf('export * from "../db/schema";', { "src/db/schema.ts": "export const t = 1;\n" })).toEqual([
      `${A} : ligne 2 : « ../db/schema » mène à src/db/schema.ts (db/ ne doit jamais partir dans le navigateur)`,
    ]);
  });

  it("modules intégrés de Node : export * from \"node:fs\", fs, path, fs/promises, import()", () => {
    expect(problemsOf('export * from "node:fs";')).toEqual([`${A} : ligne 2 : module intégré de Node « node:fs »`]);
    for (const spec of ["fs", "path", "fs/promises", "crypto"]) {
      expect(problemsOf(`import "${spec}";`), spec).toEqual([`${A} : ligne 2 : module intégré de Node « ${spec} »`]);
    }
    expect(problemsOf('export const lire = () => import("node:fs/promises");')).toEqual([`${A} : ligne 2 : module intégré de Node « node:fs/promises »`]);
  });

  it("relais local qui ré-exporte un module serveur : refusé au nom du relais (deux niveaux, index.ts compris)", () => {
    const problems = problemsOf('export { s } from "./relais";', {
      "src/components/relais.ts": 'export { s } from "@/components/aide";\n',
      "src/components/aide/index.ts": '\nexport { secret as s } from "../../server/secret";\n',
      "src/server/secret.ts": "export const secret = 1;\n",
    });
    expect(problems).toEqual([
      "src/components/aide/index.ts : ligne 2 : « ../../server/secret » mène à src/server/secret.ts (src/server/ hors de la liste des modules purs permis)",
    ]);
  });

  it("import local introuvable, chemin absolu, sortie de src/, chemin calculé : refusés", () => {
    expect(problemsOf('import "./absent";')).toEqual([`${A} : ligne 2 : import local « ./absent » introuvable`]);
    expect(problemsOf('import "/src/components/b";')).toEqual([`${A} : ligne 2 : chemin absolu « /src/components/b » interdit`]);
    expect(problemsOf('import "../../dehors";', { "dehors.ts": "export const d = 1;\n" })).toEqual([`${A} : ligne 2 : « ../../dehors » mène hors de src/ (dehors.ts)`]);
    const computed = problemsOf("export const charger = (m: string) => import(m);");
    expect(computed).toHaveLength(1);
    expect(computed[0]).toMatch(/^src\/components\/a\.tsx : ligne 2 : /);
  });

  it("plusieurs fichiers candidats (.ts/.tsx, .ts/.js, .mjs/index.ts, .jsx/.ts) : refusé, les candidats nommés", () => {
    for (const [one, two] of [
      ["src/components/b.ts", "src/components/b.tsx"],
      ["src/components/b.ts", "src/components/b.js"],
      ["src/components/b.mjs", "src/components/b/index.ts"],
      ["src/components/b.jsx", "src/components/b.ts"],
    ] as const) {
      const problems = problemsOf('import { b } from "./b";\nexport const x = b;', { [one]: "export const b = 1;\n", [two]: "export const b = 2;\n" });
      const sorted = [one, two].sort();
      expect(problems, `${one} + ${two}`).toEqual([`${A} : ligne 2 : import local « ./b » ambigu, plusieurs fichiers candidats : ${sorted.join(", ")}`]);
    }
    // `./b.js` qui désigne `b.ts` alors que `b.js` existe aussi.
    const problems = problemsOf('import "./b.js";', { "src/components/b.ts": "export {};\n", "src/components/b.js": "export {};\n" });
    expect(problems).toEqual([`${A} : ligne 2 : import local « ./b.js » ambigu, plusieurs fichiers candidats : src/components/b.js, src/components/b.ts`]);
  });

  it("un candidat unique est suivi (.js, .jsx, index.tsx) ; un fichier qui n'est pas du code est refusé, une feuille de style est notée", () => {
    const report = check({
      [A]: `${CLIENT}import "./b";\nimport "./c";\nimport "./d";\nimport "./style.css";\n`,
      "src/components/b.js": "export const b = 1;\n",
      "src/components/c.jsx": "export const c = 1;\n",
      "src/components/d/index.tsx": "export const d = 1;\n",
      "src/components/style.css": "p { color: red; }\n",
    });
    expect(report.problems).toEqual([]);
    expect(report.files).toEqual([A, "src/components/b.js", "src/components/c.jsx", "src/components/d/index.tsx"]);
    expect(report.styles).toEqual(["src/components/style.css"]);
    expect(problemsOf('import "./donnees.json";', { "src/components/donnees.json": "{}\n" })).toEqual([
      `${A} : ligne 2 : « ./donnees.json » mène à src/components/donnees.json, qui n'est pas un fichier de code contrôlé`,
    ]);
  });

  it("paquets : chemin complet, liste triée ; un paquet absent de node_modules est refusé", () => {
    const report = check({ [A]: `${CLIENT}import "react/jsx-runtime";\nimport Link from "next/link";\nimport { useState } from "react";\nexport const x = [Link, useState];\n` });
    expect(report.problems).toEqual([]);
    expect(report.packages).toEqual(["next/link", "react", "react/jsx-runtime"]);
    expect(problemsOf('import "paquet-absent-t179/sous";')).toEqual([`${A} : ligne 2 : « paquet-absent-t179/sous » n'est pas un paquet installé`]);
  });
});

describe("T179 — le contrôle mord : modules non suivis", () => {
  const ACTIONS = "src/app/actions.ts";
  const actionsBody = 'import fs from "node:fs";\nimport { db } from "@/server/db";\nexport async function agir() { return [fs, db, fetch]; }\n';
  const importActions = `${CLIENT}import { agir } from "@/app/actions";\nexport const x = agir;\n`;

  it("un module \"use server\" de src/app/ importé n'est pas suivi (noté à part)", () => {
    const report = check({ [A]: importActions, [ACTIONS]: `"use server";\n${actionsBody}`, ...DB });
    expect(report.problems).toEqual([]);
    expect(report.serverActions).toEqual([ACTIONS]);
    expect(report.files).toEqual([A]);
  });

  it("un module \"use server\" hors de src/app/ (src/server/, même listé, src/worker/, src/db/, src/components/) : refusé, fichier et ligne nommés", () => {
    const useServer = `"use server";\n${actionsBody}`;
    const outside = (spec: string, target: string) =>
      `${A} : ligne 2 : « ${spec} » mène à ${target}, module "use server" hors de src/app/ (ses fonctions deviendraient des actions serveur appelables par n'importe quel navigateur)`;
    for (const serverModules of [[], ["src/server/x.ts"]]) {
      const report = check({ [A]: `${CLIENT}import { agir } from "@/server/x";\nexport const x = agir;\n`, "src/server/x.ts": useServer, ...DB }, { serverModules });
      expect(report.problems, serverModules.join()).toEqual([outside("@/server/x", "src/server/x.ts")]);
      expect(report.serverActions).toEqual([]);
      expect(report.files).toEqual([A]);
    }
    const worker = check({ [A]: `${CLIENT}import { agir } from "@/worker/x";\nexport const x = agir;\n`, "src/worker/x.ts": useServer, ...DB });
    expect(worker.problems).toEqual([`${A} : ligne 2 : « @/worker/x » mène à src/worker/x.ts (worker/ ne doit jamais partir dans le navigateur)`]);
    expect(worker.serverActions).toEqual([]);
    expect(problemsOf('import "../db/x";', { "src/db/x.ts": useServer, ...DB })).toEqual([
      `${A} : ligne 2 : « ../db/x » mène à src/db/x.ts (db/ ne doit jamais partir dans le navigateur)`,
    ]);
    expect(problemsOf('import "./actions";', { "src/components/actions.ts": useServer, ...DB })).toEqual([outside("./actions", "src/components/actions.ts")]);
  });

  it("\"use server\" qui n'est pas la première instruction, ou écrit avec un échappement : le module est suivi", () => {
    for (const head of ['import "./vide";\n"use server";\n', '"use s\\u0065rver";\n']) {
      const report = check({
        [A]: importActions,
        [ACTIONS]: `${head}${actionsBody}`,
        "src/app/vide.ts": "export {};\n",
        ...DB,
      });
      expect(report.serverActions, head).toEqual([]);
      expect(report.problems.length, head).toBeGreaterThanOrEqual(3);
      expect(report.problems, head).toEqual(expect.arrayContaining([expect.stringContaining(`${ACTIONS} : ligne`), expect.stringContaining("node:fs")]));
    }
  });

  it("imports de type seul : non suivis (import type, export type, { type X } où tout est type)", () => {
    for (const code of [
      'import type { Db } from "@/server/db";\nexport type X = Db;',
      'export type { Db } from "@/server/db";',
      'import { type Db } from "@/server/db";\nexport type X = Db;',
      'import { type Db, type Db as D2 } from "@/server/db";\nexport type X = Db | D2;',
      'export { type Db } from "@/server/db";',
      'import type * as T from "node:fs";\nexport type X = typeof T;',
    ]) {
      const report = check({ [A]: `${CLIENT}${code}\n`, ...DB });
      expect(report.problems, code).toEqual([]);
      expect(report.serverFiles, code).toEqual([]);
    }
  });

  it("…mais un import mixte ou vide charge le module : refusé", () => {
    for (const code of ['import { type Db, db } from "@/server/db";\nexport const x: Db = db;', 'import {} from "@/server/db";', 'import "@/server/db";']) {
      expect(problemsOf(code, DB), code).toEqual([`${A} : ligne 2 : « @/server/db » mène à src/server/db/index.ts (src/server/ hors de la liste des modules purs permis)`]);
    }
  });
});

describe("T179 — le contrôle mord : mots interdits, noms et textes décodés", () => {
  const word = (code: string) => {
    const problems = problemsOf(code);
    expect(problems, code).toHaveLength(1);
    expect(problems[0], code).toMatch(/^src\/components\/a\.tsx : ligne \d+ : contient /);
    return problems[0]!;
  };

  it("fetch sous toutes ses formes (nom décodé, ?.(, (0, fetch)(, window[\"fetch\"], globalThis.fetch)", () => {
    expect(word('export const go = () => f\\u0065tch("/api");')).toContain("contient nom fetch ");
    expect(word('export const go = () => fetch?.("/api");')).toContain("contient nom fetch ");
    expect(word('export const go = () => (0, fetch)("/api");')).toContain("contient nom fetch ");
    expect(word('export const go = () => window["fetch"]("/api");')).toContain("contient texte fetch ");
    expect(word('export const go = () => window["f\\x65tch"]("/api");')).toContain("contient texte fetch ");
    expect(word("export const go = () => globalThis.fetch ( '/api' );")).toContain("contient nom fetch ");
    expect(word('export const s = "appel fetch(1)";')).toContain("contient texte appel fetch(1) ");
  });

  it("XMLHttpRequest (même échappé, casse ignorée) et les autres appels réseau du test QA T129", () => {
    expect(word("export const r = () => new XML\\u0048ttpRequest();")).toContain("contient nom XMLHttpRequest ");
    expect(word('export const r = "xmlhttprequest";')).toContain("contient texte xmlhttprequest ");
    for (const name of ["WebSocket", "EventSource", "sendBeacon", "importScripts", "WebTransport"]) {
      expect(word(`export const r = () => ${name};`)).toContain(`contient nom ${name} `);
    }
  });

  it("« xibo » décodé, casse ignorée : texte, nom, gabarit, JSX (entités comprises), expression régulière", () => {
    expect(word('export const s = "X\\u0069bo";')).toContain("contient texte Xibo ");
    expect(word("export const s = `Serveur X\\u{69}bo ${1}`;")).toContain("contient texte Serveur Xibo ");
    expect(word("export const XIBO_ID = 1;")).toContain("contient nom XIBO_ID ");
    expect(word("export const P = () => <p>X&#105;bo</p>;")).toContain("contient texte Xibo ");
    expect(word('export const P = () => <p title="X&#x69;bo" />;')).toContain("contient texte Xibo ");
    expect(word("export const P = () => <p data-xibo />;")).toContain("contient nom data-xibo ");
    expect(word("export const r = /X\\u0069bo/;")).toContain("contient texte /Xibo/ ");
    expect(word("export type T = { xiboId: number };")).toContain("contient nom xiboId ");
  });

  it("dans un fichier atteint par la cascade : refusé au nom de ce fichier", () => {
    const problems = problemsOf('export { go } from "./aide";', { "src/components/aide.ts": '\nexport const go = () => fetch("/api");\n' });
    expect(problems).toEqual([expect.stringMatching(/^src\/components\/aide\.ts : ligne 2 : contient nom fetch /)]);
  });

  it("commentaires et chemins d'import : ignorés", () => {
    expect(problemsOf('// fetch("/api") vers Xibo\n/** XMLHttpRequest */\nexport const ok = 1;')).toEqual([]);
    expect(problemsOf('import "./xibo-aide";', { "src/components/xibo-aide.ts": "export {};\n" })).toEqual([]);
  });

  it("exceptions : chaque entrée sert une fois, une occurrence de plus est refusée, une entrée inutile aussi", () => {
    const code = 'export const a = "Xibo";\nexport const b = "Xibo";';
    expect(problemsOf(code, {}, { textExceptions: [`${A} : texte Xibo`, `${A} : texte Xibo`] })).toEqual([]);
    expect(problemsOf(code, {}, { textExceptions: [`${A} : texte Xibo`] })).toEqual([expect.stringMatching(/^src\/components\/a\.tsx : ligne 3 : contient texte Xibo /)]);
    expect(problemsOf(code, {}, { textExceptions: [`${A} : texte Xibo`, `${A} : texte Xibo`, `${A} : nom fetch`] })).toEqual([
      `${A} : nom fetch : exception inutilisée (à retirer de la liste)`,
    ]);
  });

  const ADMIN = "src/app/admin/a.tsx";
  const dict = "src/i18n/admin.ts";
  const two = 'export const t = { a: "Xibo", b: "dans Xibo" };\n';
  /** Composant client de src/app/admin/ qui charge le dictionnaire `dict`, plus d'autres fichiers. */
  const adminProblems = (body: string, counts: Record<string, number>, files: Record<string, string> = {}) =>
    check({ [ADMIN]: `${CLIENT}export { t } from "@/i18n/admin";\n`, [dict]: body, ...files }, { xiboTextCounts: counts }).problems;

  it("nombre exact de textes « xibo » d'un dictionnaire : un de plus ou de moins est refusé ; fetch et les noms n'y sont jamais permis", () => {
    expect(adminProblems(two, { [dict]: 2 })).toEqual([]);
    expect(adminProblems(two, { [dict]: 3 })).toEqual([`${dict} : 2 texte(s) avec « xibo » au lieu de 3 (nombre exact à relire et mettre à jour)`]);
    const withFetch = 'export const t = { a: "Xibo", b: "dans Xibo", c: "fetch(Xibo)" };\nexport const xiboNom = 1;\n';
    expect(adminProblems(withFetch, { [dict]: 2 })).toEqual([
      expect.stringMatching(/^src\/i18n\/admin\.ts : ligne 1 : contient texte fetch\(Xibo\) /),
      expect.stringMatching(/^src\/i18n\/admin\.ts : ligne 2 : contient nom xiboNom /),
    ]);
  });

  it("dictionnaire admin atteint depuis un point de départ hors de src/app/admin/ (directement ou par un relais) : refusé, fichier et ligne nommés", () => {
    const reserved = (file: string, spec: string, target: string) =>
      `${file} : ligne 2 : « ${spec} » mène à ${target} (dictionnaire admin, réservé aux composants client de src/app/admin/)`;
    // Directement, même avec le bon décompte (et même si un composant admin le charge aussi).
    expect(adminProblems(two, { [dict]: 2 }, { [A]: `${CLIENT}export { t } from "@/i18n/admin";\n` })).toEqual([reserved(A, "@/i18n/admin", dict)]);
    // Par un relais hors de src/app/admin/ (le relais est nommé).
    expect(
      adminProblems(two, { [dict]: 2 }, { [A]: `${CLIENT}import "./relais";\n`, "src/components/relais.ts": '\nexport { t } from "../i18n/admin";\n' }),
    ).toEqual([reserved("src/components/relais.ts", "../i18n/admin", dict)]);
    // Un fichier de src/i18n/admin/ sans décompte : refusé aussi.
    expect(problemsOf('import "@/i18n/admin/outils";', { "src/i18n/admin/outils.ts": "export const o = 1;\n" })).toEqual([
      reserved(A, "@/i18n/admin/outils", "src/i18n/admin/outils.ts"),
    ]);
  });
});
