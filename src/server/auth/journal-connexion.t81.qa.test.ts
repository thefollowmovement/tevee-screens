// QA T81 — essais de fuite dans la console, journal de better-auth actif comme
// en production. Les pannes sont « étranges » : la cause porte elle-même le
// jeton ou l'adresse, dans son code, son nom, son message, une cause
// imbriquée, ou n'est pas une erreur du tout. Toutes les fonctions de la
// console et les deux sorties du processus sont écoutées, pour la lecture de
// la session, la connexion et la déconnexion (espace client ouvert compris).
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { inspect } from "node:util";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sessions } from "@/server/db/schema";
import { createAuthFixture, EMAILS, PASSWORDS, type AuthFixture } from "./auth-test-helpers";
import { createAuth, type Auth } from "./better-auth";
import { logBetterAuth } from "./safe-log";
import { createAuthService, type AuthService } from "./session";

const METHODS = (Object.keys(console) as (keyof Console)[]).filter((name) => typeof console[name] === "function" && name !== "Console");

let f: AuthFixture;
let auth: Auth;
let service: AuthService;
let output: string[];

const everything = (value: unknown) =>
  typeof value === "string" ? value : inspect(value, { depth: null, showHidden: true, maxStringLength: null, maxArrayLength: null });
const written = () => output.join("\n");

function listen() {
  output = [];
  for (const method of METHODS) {
    vi.spyOn(console, method as "log").mockImplementation((...args: unknown[]) => void output.push(args.map(everything).join(" ")));
  }
  for (const stream of [process.stdout, process.stderr]) {
    vi.spyOn(stream, "write").mockImplementation((chunk) => (output.push(String(chunk)), true));
  }
}

beforeEach(async () => {
  f = await createAuthFixture();
  auth = createAuth(f.handle.db, { baseURL: "http://localhost:3000", log: true });
  service = createAuthService({ db: f.handle.db, auth });
  await auth.$context;
});
afterEach(async () => {
  vi.restoreAllMocks();
  await f.close();
});

/** Erreurs levées par la base ; `secret` : tout ce que la requête contenait, plus l'adresse et le mot de passe. */
const STRANGE: [string, (secret: string) => unknown][] = [
  ["code, nom et message portent la valeur", (s) => Object.assign(new Error(s), { code: s, name: s, detail: s, hint: s, parameters: [s] })],
  ["nom qui finit par Error", (s) => Object.assign(new Error(s), { name: `${s} Error` })],
  ["code sur plusieurs lignes", (s) => Object.assign(new Error(s), { code: `ECONNREFUSED\n${s}` })],
  ["causes imbriquées, code tout au fond", (s) => new Error(s, { cause: new Error(s, { cause: Object.assign(new Error(s), { code: s }) }) })],
  ["erreurs groupées", (s) => new AggregateError([new Error(s)], s)],
  ["un objet, pas une erreur", (s) => ({ code: s, name: s, message: s, stack: s })],
  ["un simple texte", (s) => s],
  ["rien", () => undefined],
];

type Query = (...args: unknown[]) => Promise<unknown>;
interface Client {
  query: Query;
  transaction: (work: (tx: { query: Query }) => Promise<unknown>) => Promise<unknown>;
}
/** À partir de la requête numéro `from` (une seule, ou toutes les suivantes), la base lève `make(valeurs)`. */
function breakDown(from: number, onlyOne: boolean, make: (secret: string) => unknown) {
  const client = (f.handle.db as unknown as { $client: Client }).$client;
  const down = { hits: 0, count: 0, tokens: new Set<string>() };
  const through = (query: Query): Query => async (...args) => {
    const values = everything(args[1]);
    for (const [, token] of values.matchAll(/'([A-Za-z0-9]{32})'/g)) down.tokens.add(token!);
    const index = down.count++;
    if (onlyOne ? index !== from : index < from) return query(...args);
    down.hits++;
    throw make(`${values} ${EMAILS.a} ${EMAILS.admin} ${PASSWORDS.a} ${PASSWORDS.admin}`);
  };
  const query = client.query.bind(client);
  const transaction = client.transaction.bind(client);
  const spies = [
    vi.spyOn(client, "query").mockImplementation(through(query)),
    vi.spyOn(client, "transaction").mockImplementation((work) =>
      transaction((tx) => {
        const inside = through(tx.query.bind(tx));
        return work(new Proxy(tx, { get: (target, key) => (key === "query" ? inside : Reflect.get(target, key, target)) }));
      }),
    ),
  ];
  return Object.assign(down, { repair: () => spies.forEach((spy) => spy.mockRestore()) });
}

function expectClean(tokens: Iterable<string>, where: string) {
  const text = written();
  for (const secret of [...tokens, ...Object.values(EMAILS), ...Object.values(PASSWORDS)]) {
    expect(text.includes(secret), `${where} : « ${secret} » dans la console`).toBe(false);
  }
  expect(text, where).not.toMatch(/[0-9a-f]{32}:[0-9a-f]{64}/);
  expect(text, where).not.toMatch(/failed query|params|select |delete from|insert into/i);
}

const ACTIONS = ["lecture de la session", "connexion", "déconnexion"] as const;

describe("QA T81 — la cause de la panne contient elle-même un secret", () => {
  // Les pannes étranges se relaient d'une requête à l'autre : toutes les
  // combiner (vérifié une fois à la main) prendrait plus d'une minute.
  it.each(ACTIONS)("%s, panne à chaque requête", async (action) => {
    listen();
    const used = new Set<string>();
    let turn = 0;
    for (let round = 0; round < 2; round++) {
      for (const onlyOne of [true, false]) {
        for (let from = 0; ; from++) {
          const [name, make] = STRANGE[turn++ % STRANGE.length]!;
          // Équipe Tevee dans l'espace d'un client : le chemin le plus long (fermeture de l'espace comprise).
          const calm = createAuthService({ db: f.handle.db, auth });
          await f.handle.db.delete(sessions);
          const headers = await f.login("admin", `203.0.113.${from}`);
          await calm.openClientSpace((await calm.getSession(headers))!, f.ids.A);
          const [row] = await f.handle.db.select({ token: sessions.token }).from(sessions).where(eq(sessions.userId, f.ids.admin));
          service = createAuthService({ db: f.handle.db, auth });
          const down = breakDown(from, onlyOne, make);
          const work =
            action === "lecture de la session"
              ? service.getSession(headers)
              : action === "déconnexion"
                ? service.signOut(headers)
                : service.signIn({ email: EMAILS.admin, password: PASSWORDS.admin, ip: "203.0.113.250", headers });
          const failed = await work.then(() => false, () => true);
          down.repair();
          expectClean([row!.token, ...down.tokens], `${action}, panne à la requête ${from} (${name})`);
          // La connexion répond toujours, même en panne.
          if (action === "connexion") expect(failed).toBe(false);
          if (down.hits === 0) break;
          used.add(name);
        }
      }
    }
    expect(used.size).toBe(STRANGE.length);
    // Le journal n'est pas muet : la panne est bien notée.
    expect(written()).toContain("INTERNAL_SERVER_ERROR");
  }, 120_000);
});

describe("QA T81 — textes de better-auth", () => {
  const DIST = path.join(process.cwd(), "node_modules/better-auth/dist");
  const code = readdirSync(DIST, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".mjs"))
    .map((file) => readFileSync(path.join(DIST, file), "utf8"))
    .join("\n");

  it("tout texte avec une valeur interpolée, dans la version installée, est masqué", () => {
    listen();
    const templates = [...code.matchAll(/logger\??\.(?:error|warn|info|debug)\(`([^`]*\$\{[^`]*)`/g)].map((m) => m[1]!);
    expect(templates.length).toBeGreaterThan(5);
    for (const template of templates) logBetterAuth("error", template.replace(/\$\{[^}]*\}/g, "lea@example.com"), { email: "lea@example.com" });
    expect(output).toHaveLength(templates.length);
    for (const line of output) expect(line).toBe("Connexion (better-auth, error)\u00a0: message masqué (texte non prévu, il peut contenir une donnée)");
  });

  it("chaque texte recopié existe encore, sans valeur, dans la version installée", () => {
    listen();
    const fixed = new Set([...code.matchAll(/logger\??\.(?:error|warn|info|debug)\("([^"]*)"/g)].map((m) => m[1]!));
    const source = readFileSync(path.join(process.cwd(), "src/server/auth/safe-log.ts"), "utf8");
    const list = source.slice(source.indexOf("new Set(["), source.indexOf("]);"));
    const known = [...list.matchAll(/^\s*"([^"]+)",$/gm)].map((m) => m[1]!);
    expect(known.length).toBeGreaterThan(5);
    expect(known.filter((text) => !fixed.has(text))).toEqual([]);
    for (const text of known) logBetterAuth("warn", text);
    known.forEach((text, i) => expect(output[i]).toBe(`Connexion (better-auth, warn)\u00a0: ${text}`));
  });

  it("valeurs passées à côté d'un texte connu : ignorées, même sans être une erreur", () => {
    listen();
    logBetterAuth("error", "INTERNAL_SERVER_ERROR", { token: "jeton-factice" }, "jeton-factice", ["jeton-factice"]);
    logBetterAuth("error", { message: "jeton-factice", toString: () => "jeton-factice" });
    logBetterAuth("debug", undefined, null);
    expect(written()).not.toContain("jeton-factice");
    expect(output).toHaveLength(3);
  });
});
