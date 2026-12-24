// T82 — « envoi en erreur » : le journal garde le code de la cause (base ou
// disque), jamais la requête, ses valeurs ni le nom du fichier envoyé.
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { createDataAccess } from "@/server/auth";
import { breakQueries, everything } from "@/server/auth/auth-test-helpers";
import type { CurrentSession } from "@/server/auth/session";
import { closeSharedDatabase, createBench, type Bench } from "@/worker/test-utils";
import { handleUploadRequest, SPACE_HEADER, UPLOAD_SERVER_ERROR } from "./http";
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

async function send(storageDir = b.deps.config.storageDir) {
  const session: CurrentSession = {
    sessionId: "s",
    user: { id: "u", email: "x@example.com", name: "X", role: "client" },
    ctx: b.ctx.a,
    client: { id: b.ids.A, name: "Le Comptoir" },
    actingAs: false,
  };
  const request = new Request(`http://app.example.com/api/medias?nom=${WITNESS}.png`, {
    method: "POST",
    body: MAGIC.png() as BodyInit,
    headers: { host: "app.example.com", origin: "http://app.example.com", [SPACE_HEADER]: b.ids.A },
    duplex: "half",
  } as RequestInit);
  const response = await handleUploadRequest(request, session, {
    data: createDataAccess(b.handle.db),
    storageDir,
    tools: async () => NO_MEDIA_TOOLS,
  });
  return { status: response.status, body: await response.json() };
}
const calls = () => METHODS.flatMap((m) => vi.mocked(console[m]).mock.calls);

it("base en panne à l'enregistrement du média : le code, pas la requête", async () => {
  const down = breakQueries(b.handle, (text) => /^insert into "media"/.test(text));
  repair = down.repair;
  expect(await send()).toEqual({ status: 500, body: { ok: false, error: UPLOAD_SERVER_ERROR } });
  expect(down.hits).toBe(1);
  expect(down.values).toContain(WITNESS);
  expect(everything(calls())).not.toContain(WITNESS);
  expect(calls()).toEqual([["Médiathèque\u00a0: envoi en erreur\u00a0: ECONNREFUSED."]]);
});

it("dossier de stockage inutilisable : le code du disque, pas le chemin", async () => {
  const file = path.join(b.deps.config.storageDir, WITNESS);
  await writeFile(file, "");
  // Un fichier à la place d'un dossier : vraie erreur du disque.
  expect(await send(path.join(file, "stockage"))).toEqual({ status: 500, body: { ok: false, error: UPLOAD_SERVER_ERROR } });
  expect(everything(calls())).not.toContain(WITNESS);
  expect(calls()).toEqual([["Médiathèque\u00a0: envoi en erreur\u00a0: ENOTDIR."]]);
});
