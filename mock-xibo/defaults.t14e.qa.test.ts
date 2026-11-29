// QA T14e — `npm run mock:xibo` (vrai processus, `tsx mock-xibo/index.ts`) :
// sans XIBO_CLIENT_* il accepte les identifiants de .env.example et refuse
// l'ancien secret « exemple » ; avec XIBO_CLIENT_SECRET défini, c'est lui qui
// compte. Et le client Xibo de l'app, configuré avec .env.example, obtient un token.
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readXiboConfigFromEnv } from "../src/server/xibo/config";
import { MOCK_XIBO_CLIENT_ID, MOCK_XIBO_CLIENT_SECRET } from "./defaults";

const ROOT = path.resolve(import.meta.dirname, "..");
const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")) as { scripts: Record<string, string> };

let proc: ChildProcess | undefined;
afterEach(() => {
  proc?.kill("SIGTERM");
  proc = undefined;
});

/** Lance la commande de `npm run mock:xibo` sur un port libre ; renvoie son adresse. */
async function startScript(env: Record<string, string>): Promise<string> {
  const [cmd, ...args] = pkg.scripts["mock:xibo"]!.split(/\s+/);
  expect(cmd).toBe("tsx");
  const port = 41000 + Math.floor(Math.random() * 2000);
  proc = spawn(process.execPath, ["--import", "tsx", ...args], {
    cwd: ROOT,
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", NODE_ENV: "development", MOCK_XIBO_PORT: String(port), ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  // Adresse annoncée par le script lui-même (`mock.url`), au lieu d'une URL
  // reconstruite à la main : on vérifie en plus qu'elle utilise bien MOCK_XIBO_PORT.
  const url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`mock non démarré :\n${out}`)), 30_000);
    const onData = (d: Buffer) => {
      out += d.toString();
      const annonce = /Xibo simulé démarré sur (\S+)/.exec(out);
      if (annonce) {
        clearTimeout(timer);
        resolve(annonce[1]!);
      }
    };
    proc!.stdout!.on("data", onData);
    proc!.stderr!.on("data", onData);
    proc!.on("exit", (code) => reject(new Error(`mock arrêté (code ${code}) :\n${out}`)));
  });
  const adresse = new URL(url);
  expect(adresse.hostname).toBe("127.0.0.1");
  expect(adresse.port).toBe(String(port));
  return url;
}

async function token(url: string, clientId: string, clientSecret: string): Promise<number> {
  const r = await fetch(`${url}/api/authorize/access_token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: clientId, client_secret: clientSecret }),
  });
  await r.arrayBuffer();
  return r.status;
}

const envExample = (name: string) =>
  new RegExp(`^${name}=(.*)$`, "m").exec(readFileSync(path.join(ROOT, ".env.example"), "utf8"))?.[1]?.trim() ?? "";

describe("QA T14e — npm run mock:xibo et .env.example", () => {
  it("sans XIBO_CLIENT_* : identifiants de .env.example acceptés, ancien secret « exemple » refusé", async () => {
    const url = await startScript({});
    expect(await token(url, envExample("XIBO_CLIENT_ID"), envExample("XIBO_CLIENT_SECRET"))).toBe(200);
    expect(await token(url, MOCK_XIBO_CLIENT_ID, "exemple")).toBe(401);
    expect(await token(url, "autre", MOCK_XIBO_CLIENT_SECRET)).toBe(401);
  }, 60_000);

  it("XIBO_CLIENT_SECRET défini : seul ce secret est accepté", async () => {
    const url = await startScript({ XIBO_CLIENT_ID: "mon-id", XIBO_CLIENT_SECRET: "un-autre-secret-factice" });
    expect(await token(url, "mon-id", "un-autre-secret-factice")).toBe(200);
    expect(await token(url, "mon-id", MOCK_XIBO_CLIENT_SECRET)).toBe(401);
  }, 60_000);

  it("la configuration Xibo de l'app lue depuis .env.example est acceptée (secret assez long)", () => {
    const config = readXiboConfigFromEnv({
      XIBO_URL: envExample("XIBO_URL"),
      XIBO_CLIENT_ID: envExample("XIBO_CLIENT_ID"),
      XIBO_CLIENT_SECRET: envExample("XIBO_CLIENT_SECRET"),
    });
    expect(config).toMatchObject({ clientId: MOCK_XIBO_CLIENT_ID, clientSecret: MOCK_XIBO_CLIENT_SECRET });
  });
});
