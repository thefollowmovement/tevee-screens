// QA T82 — envoi d'un média : panne de la base à CHAQUE requête, erreurs de
// disque et formes étranges ; le journal garde un code utile, jamais le nom du
// fichier, le dossier ni une valeur. Isolation entre clients inchangée.
import { readdir } from "node:fs/promises";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDataAccess } from "@/server/auth";
import { breakQueries, everything } from "@/server/auth/auth-test-helpers";
import type { CurrentSession } from "@/server/auth/session";
import { media } from "@/server/db/schema";
import { closeSharedDatabase, createBench, type Bench } from "@/worker/test-utils";
import { handleFileRequest, handleUploadRequest, SPACE_HEADER, UPLOAD_SERVER_ERROR } from "./http";
import { MAGIC } from "./test-samples";
import { NO_MEDIA_TOOLS } from "./tools";

const METHODS = ["error", "warn", "log", "info", "debug", "trace", "dir"] as const;
const WITNESS = "Promo-temoin";
let b: Bench;
let repair: (() => void) | undefined;

beforeEach(async () => {
  b = await createBench();
  for (const method of METHODS) vi.spyOn(console, method).mockImplementation(() => undefined);
});
afterEach(async () => {
  vi.restoreAllMocks();
  repair?.();
  repair = undefined;
  await b.close();
});
afterAll(closeSharedDatabase);

function send({ body = MAGIC.png(), tools = async () => NO_MEDIA_TOOLS, space = b.ids.A } = {}) {
  const session: CurrentSession = {
    sessionId: "s",
    user: { id: "u", email: "x@example.com", name: "X", role: "client" },
    ctx: b.ctx.a,
    client: { id: b.ids.A, name: "Le Comptoir" },
    actingAs: false,
  };
  const request = new Request(`http://app.example.com/api/medias?nom=${WITNESS}.png`, {
    method: "POST",
    body: body as BodyInit,
    headers: { host: "app.example.com", origin: "http://app.example.com", [SPACE_HEADER]: space },
    duplex: "half",
  } as RequestInit);
  return handleUploadRequest(request, session, { data: createDataAccess(b.handle.db), storageDir: b.deps.config.storageDir, tools });
}
const calls = () => METHODS.flatMap((m) => vi.mocked(console[m]).mock.calls);
const forget = () => METHODS.forEach((m) => vi.mocked(console[m]).mockClear());

it("panne à chaque requête de l'envoi : 500 et le code seul ; aucun fichier ne reste", async () => {
  let down = breakQueries(b.handle, () => false);
  repair = down.repair;
  expect((await send()).status).toBe(201);
  const total = down.count;
  down.repair();
  await b.handle.db.delete(media);
  const files = async () => (await readdir(b.deps.config.storageDir, { recursive: true, withFileTypes: true })).filter((e) => e.isFile()).length;
  const before = await files();
  expect(total).toBeGreaterThan(0);
  for (const lasting of [false, true]) {
    for (let at = 0; at < total; at++) {
      forget();
      down = breakQueries(b.handle, (_text, index) => (lasting ? index >= at : index === at));
      repair = down.repair;
      const response = await send();
      down.repair();
      expect(response.status).toBe(500);
      expect(await response.json()).toEqual({ ok: false, error: UPLOAD_SERVER_ERROR });
      expect(calls()).toEqual([["Médiathèque\u00a0: envoi en erreur\u00a0: ECONNREFUSED."]]);
      // T83b : la ligne et sa tâche sont créées ensemble, rien ne reste même si la panne dure.
      expect(await b.handle.db.select().from(media)).toEqual([]);
      expect(await files()).toBe(before);
    }
  }
});

it.each([
  ["EACCES", Object.assign(new Error(`EACCES: permission denied, open '/x/${WITNESS}.png'`), { code: "EACCES", errno: -13, path: `/x/${WITNESS}.png` }), "EACCES"],
  ["EIO sous une autre erreur", new Error(WITNESS, { cause: Object.assign(new Error(WITNESS), { code: "EIO" }) }), "EIO"],
  ["code qui est un nom de fichier", Object.assign(new Error(WITNESS), { code: `${WITNESS}.png` }), "Error"],
  ["texte lancé", WITNESS, "inconnue"],
])("erreur inattendue (%s) : code exploitable, sans nom de fichier", async (_name, thrown, label) => {
  const response = await send({
    tools: async () => {
      throw thrown;
    },
  });
  expect(response.status).toBe(500);
  expect(await response.json()).toEqual({ ok: false, error: UPLOAD_SERVER_ERROR });
  // T83b : une vraie erreur sans code dit aussi l'endroit (ici ce fichier).
  const place = label === "Error" ? String.raw` \(src/server/media/journal-envoi\.t82\.qa\.test\.ts:\d+\)` : "";
  expect(calls()).toEqual([[expect.stringMatching(new RegExp(`^Médiathèque\u00a0: envoi en erreur\u00a0: ${label}${place}\\.$`))]]);
  expect(everything(calls())).not.toContain(WITNESS);
});

it("refus ordinaires inchangés, sans une ligne au journal : fichier vide, mauvais format, autre espace, média d'un autre client", async () => {
  expect((await send({ body: new Uint8Array() as never })).status).toBe(400);
  expect((await send({ body: new TextEncoder().encode("pas une image") as never })).status).toBe(415);
  expect((await send({ space: b.ids.B })).status).toBeGreaterThanOrEqual(400);
  const created = (await (await send()).json()) as { media: { id: string } };
  const deps = { data: createDataAccess(b.handle.db), storageDir: b.deps.config.storageDir };
  expect((await handleFileRequest({ ctx: b.ctx.b }, created.media.id, "original", deps)).status).toBe(404);
  expect(await b.handle.db.select().from(media)).toHaveLength(1);
  expect(calls()).toEqual([]);
});
