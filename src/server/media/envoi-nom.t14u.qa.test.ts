// QA T14u : parcours réel d'envoi d'un fichier par la médiathèque
// (`POST /api/medias?nom=…` → `handleUploadRequest` → `importMedia` → garde →
// base → tâche d'envoi exécutée par le worker contre le Xibo simulé) avec un
// nom d'origine à emoji composé, espaces insécables, inversion du sens
// d'écriture, invisibles, nom très long. Vérifie le nom renvoyé, le nom en
// base, le nom listé par la médiathèque, le journal d'audit, l'isolation, et
// la recherche par nom dans la médiathèque. Caractères invisibles écrits en
// échappements.
import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { createDataAccess, type DataAccess } from "@/server/auth";
import type { CurrentSession } from "@/server/auth/session";
import { auditLog, jobs, media as mediaTable } from "@/server/db/schema";
import { hasForbiddenCharacters } from "@/server/text";
import { createUploadMediaHandler } from "@/worker/jobs/media";
import { runNextJob, type JobHandlers } from "@/worker/jobs/runner";
import { closeSharedDatabase, createBench, type Bench } from "@/worker/test-utils";
import { MAX_DISPLAY_NAME_LENGTH } from "./formats";
import { handleUploadRequest, SPACE_HEADER } from "./http";
import type { MediaServiceDeps } from "./import";
import { listLibrary } from "./library";
import { MAGIC } from "./test-samples";
import { NO_MEDIA_TOOLS } from "./tools";

const ZWJ = "\u200d";
const ZWNJ = "\u200c";
const NBSP = "\u00a0";
const FINE = "\u202f";
const FAMILLE = `\u{1F468}${ZWJ}\u{1F469}${ZWJ}\u{1F467}`;
const ARC_EN_CIEL = `\u{1F3F3}\ufe0f${ZWJ}\u{1F308}`;

let b: Bench;
let data: DataAccess;
let deps: MediaServiceDeps;

beforeEach(async () => {
  b = await createBench();
  data = createDataAccess(b.handle.db);
  deps = { data, storageDir: b.deps.config.storageDir, tools: async () => NO_MEDIA_TOOLS };
});
afterEach(async () => {
  await b?.close();
});
afterAll(closeSharedDatabase);

function session(who: "a" | "b" | "adminInA"): CurrentSession {
  const base = { sessionId: "s", user: { id: "u", email: "x@example.com", name: "X", role: "client" as const } };
  switch (who) {
    case "a":
      return { ...base, ctx: b.ctx.a, client: { id: b.ids.A, name: "Le Comptoir" }, actingAs: false };
    case "b":
      return { ...base, ctx: b.ctx.b, client: { id: b.ids.B, name: "Boulangerie Martin" }, actingAs: false };
    case "adminInA":
      return {
        ...base,
        user: { ...base.user, role: "admin" },
        ctx: { ...b.ctx.admin, actingAsClientId: b.ids.A },
        client: { id: b.ids.A, name: "Le Comptoir" },
        actingAs: true,
      };
  }
}

/** Requête d'envoi telle que la construit la médiathèque (nom encodé dans l'adresse). */
function upload(name: string, space: string, body: Uint8Array = MAGIC.png()): Request {
  const headers = new Headers({
    host: "app.example.com",
    "content-type": "application/octet-stream",
    origin: "http://app.example.com",
    [SPACE_HEADER]: space,
  });
  const url = new URL("http://app.example.com/api/medias");
  url.searchParams.set("nom", name);
  return new Request(url, { method: "POST", body: body as BodyInit, headers, duplex: "half" } as RequestInit);
}

async function send(name: string, who: "a" | "b" | "adminInA" = "a") {
  const space = who === "b" ? b.ids.B : b.ids.A;
  const response = await handleUploadRequest(upload(name, space), session(who), deps);
  const body = (await response.json()) as { ok: boolean; error?: string; media?: { id: string; name: string } };
  return { status: response.status, body };
}

const handlers = (): JobHandlers => ({ upload_media: createUploadMediaHandler({ tools: async () => NO_MEDIA_TOOLS }) });
async function runAll(max = 10): Promise<void> {
  for (let i = 0; i < max && (await runNextJob(b.deps, handlers())); i++) {
    // tâches prêtes
  }
}

async function storedName(id: string): Promise<string> {
  const [row] = await b.handle.db.select().from(mediaTable).where(eq(mediaTable.id, id));
  return row!.name;
}

describe("QA T14u — envoi réel : nom d'origine gardé", () => {
  it("emojis composés et insécables : même nom renvoyé, en base, listé, au journal ; envoi à Xibo simulé réussi", async () => {
    const nom = `Menu ${FAMILLE} ${ARC_EN_CIEL} Prix${FINE}: 10${NBSP}€.png`;
    const { status, body } = await send(nom);
    expect(status).toBe(201);
    expect(body.media!.name).toBe(nom);
    expect(await storedName(body.media!.id)).toBe(nom);
    const listed = await listLibrary(b.ctx.a, {}, deps);
    expect(listed.map((m) => m.name)).toEqual([nom]);
    const [audit] = await b.handle.db.select().from(auditLog).where(eq(auditLog.action, "media.create"));
    expect(audit!.details).toMatchObject({ name: nom });

    await runAll();
    const [row] = await b.handle.db.select().from(mediaTable).where(eq(mediaTable.id, body.media!.id));
    expect(row!.xiboMediaId).not.toBeNull();
    expect(row!.name).toBe(nom);
    const [job] = await b.handle.db.select().from(jobs).where(eq(jobs.type, "upload_media"));
    expect(job!.status).toBe("succeeded");
  });

  it("anti-liant persan gardé ; liant perdu en tête et en fin retiré", async () => {
    const { body } = await send(`${ZWJ}می${ZWNJ}خواهم.jpg${ZWJ}`);
    expect(await storedName(body.media!.id)).toBe(`می${ZWNJ}خواهم.jpg`);
  });

  it("inversion du sens d'écriture (U+202E) et autres invisibles : retirés partout (réponse, base, journal)", async () => {
    const { status, body } = await send(`facture\u202e\u2066gnp\u200b\ufeff.exe\u2069.png`);
    expect(status).toBe(201);
    expect(body.media!.name).toBe("facturegnp.exe.png");
    expect(await storedName(body.media!.id)).toBe("facturegnp.exe.png");
    const audits = await b.handle.db.select().from(auditLog);
    expect(JSON.stringify(audits.map((a) => a.details))).not.toMatch(/\\u202e|\u202e|\u2066|\u2069|\u200b|\ufeff/u);
  });

  it("contrôles (NUL, tabulation, retour à la ligne, C1) : retirés, l'envoi passe (jamais refusé pour son nom)", async () => {
    const { status, body } = await send("Pro\u0000mo\t du\njour\u0085.png");
    expect(status).toBe(201);
    expect(body.media!.name).toBe("Promo dujour.png");
    expect(hasForbiddenCharacters(await storedName(body.media!.id))).toBe(false);
  });

  it("nom invisible (liants, insécables, U+200B) : « Sans nom », envoi accepté", async () => {
    const { status, body } = await send(`${ZWJ}${NBSP}\u200b${FINE}${ZWNJ}`);
    expect(status).toBe(201);
    expect(await storedName(body.media!.id)).toBe("Sans nom");
  });

  it("nom de 200 caractères avec un emoji composé à la coupe : 120 au plus, emoji entier ou absent", async () => {
    const { body } = await send(`${"a".repeat(117)}${FAMILLE}${"b".repeat(80)}.png`);
    const nom = await storedName(body.media!.id);
    expect(nom).toBe("a".repeat(117));
    expect(Array.from(nom).length).toBeLessThanOrEqual(MAX_DISPLAY_NAME_LENGTH);

    const { body: body2 } = await send(`${"a".repeat(115)}${FAMILLE}${"b".repeat(80)}.png`);
    expect(await storedName(body2.media!.id)).toBe(`${"a".repeat(115)}${FAMILLE}`);
  });

  it("admin dans l'espace de A : même nom gardé, média chez A ; B ne le voit pas", async () => {
    const nom = `Équipe ${FAMILLE}.png`;
    const { status, body } = await send(nom, "adminInA");
    expect(status).toBe(201);
    const [row] = await b.handle.db.select().from(mediaTable).where(eq(mediaTable.id, body.media!.id));
    expect(row).toMatchObject({ clientId: b.ids.A, name: nom });
    expect(await listLibrary(b.ctx.b, {}, deps)).toEqual([]);
    expect(await listLibrary(b.ctx.b, { search: FAMILLE }, deps)).toEqual([]);
  });

  it("nom avec chemin de dossier piégé (envoyé par B) : chemin retiré, média chez B seulement", async () => {
    const { status, body } = await send(`..\\..\\${b.ids.A}\\${FAMILLE}${NBSP}pain.png`, "b");
    expect(status).toBe(201);
    const [row] = await b.handle.db.select().from(mediaTable).where(eq(mediaTable.id, body.media!.id));
    expect(row).toMatchObject({ clientId: b.ids.B, name: `${FAMILLE}${NBSP}pain.png` });
    expect(await listLibrary(b.ctx.a, {}, deps)).toEqual([]);
  });
});

describe("QA T14u — recherche dans la médiathèque d'un nom gardé", () => {
  // DÉFAUT (régression introduite par T14u) : la recherche de la médiathèque
  // (`cleanSearch`, src/server/auth/repositories/media.ts) retire tous les
  // caractères Cf — donc les liants U+200D/U+200C — et remplace chaque espace
  // (insécables comprises) par une espace ordinaire. Avant T14u, le nom gardé
  // subissait le même traitement et la recherche le trouvait. Depuis T14u, le
  // nom gardé contient les liants et les insécables, mais pas la recherche :
  // copier-coller le nom (ou un morceau) d'un fichier dans la recherche ne le
  // retrouve plus.
  it("recherche « 10 € » (espace ordinaire tapée au clavier) : trouve « Prix 10 € » envoyé avec une insécable", async () => {
    const { body } = await send(`Prix 10${NBSP}€.png`);
    const found = await listLibrary(b.ctx.a, { search: "10 €" }, deps);
    expect(found.map((m) => m.id)).toEqual([body.media!.id]);
  });

  it("recherche du nom exact copié-collé (avec l'insécable) : le retrouve", async () => {
    const nom = `Prix 10${NBSP}€.png`;
    const { body } = await send(nom);
    const found = await listLibrary(b.ctx.a, { search: nom }, deps);
    expect(found.map((m) => m.id)).toEqual([body.media!.id]);
  });

  it("recherche d'un emoji composé copié-collé (famille) : retrouve le fichier qui le porte", async () => {
    const nom = `Menu ${FAMILLE}.png`;
    const { body } = await send(nom);
    const found = await listLibrary(b.ctx.a, { search: FAMILLE }, deps);
    expect(found.map((m) => m.id)).toEqual([body.media!.id]);
  });

  it("recherche d'un mot ordinaire du nom : trouvé (non régressé)", async () => {
    const nom = `Menu ${FAMILLE} Prix 10${NBSP}€.png`;
    const { body } = await send(nom);
    const found = await listLibrary(b.ctx.a, { search: "menu" }, deps);
    expect(found.map((m) => m.id)).toEqual([body.media!.id]);
  });
});
