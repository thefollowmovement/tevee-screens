// QA T141 — reprises des espaces de T102d3 : cas limites.
//
// 1. Les quatre refus « vérifiés seulement par le balayage du source » sont
//    provoqués pour de vrai (vrai code `XiboHttp` / `XiboClient`, fausse
//    fonction `fetch`, aucun réseau) et comparés au caractère près, dans toutes
//    leurs variantes : méthodes GET / PUT / DELETE pour l'envoi de fichier,
//    mode « queue » et « replace » pour le changement de contenu, réponse
//    juste au seuil et juste au-dessus pour « La réponse de Xibo dépasse … »
//    (taille annoncée, taille lue en un ou plusieurs morceaux, octets et non
//    caractères, aucun nouvel essai).
// 2. Les messages d'erreur écrits aujourd'hui par le client Xibo (insécable
//    avant « : » et « ; ») suivent le même chemin d'affichage que les anciens
//    textes en base (espace ordinaire) : le commerçant ne voit jamais ni
//    « Xibo », ni chemin d'API, ni code HTTP, en français comme en anglais ;
//    l'équipe Tevee (admin) lit le texte exact en français, un renvoi vers le
//    détail technique en anglais.
// 3. Insécable (U+00A0) et fine insécable (U+202F) : nos textes n'écrivent que
//    la première ; un texte en base écrit avec la seconde, ou qui mélange les
//    sortes d'espace, est reconnu de la même façon.
import { describe, expect, it } from "vitest";
import { LOCALES, translate, translateRef, type MessageKey } from "@/i18n";
import { translateAdmin } from "@/i18n/admin";
import { prepareJobView } from "@/server/admin/prepare-status";
import type { Job, Media, Screen } from "@/server/auth";
import { campaignSync } from "@/server/campaigns/sync-state";
import { CAMPAIGN_MESSAGES } from "@/server/campaigns/sync-messages";
import { clientMessageForJob, localizeMediaMessage, mediaState } from "@/server/media/library";
import { PUBLISH_MEDIA_NOT_READY, publicationState, refusalRef } from "@/server/publish/state";
import { CAPTURE_GAVE_UP_OFFLINE, CAPTURE_TIMEOUT, clientCaptureFailure } from "@/server/screens/capture-errors";
import { captureRequestStatus } from "@/server/screens/overview";
import { XiboClient } from "@/server/xibo/client";
import {
  XiboError,
  XiboNotFoundError,
  XiboResponseTooLargeError,
  XiboUnavailableError,
  XiboValidationError,
} from "@/server/xibo/errors";
import { MAX_ERROR_BODY_BYTES, XiboHttp, type XiboMethod } from "@/server/xibo/http";
import { NBSP, NNBSP } from "@/test-utils/espaces";

// ─── Faux Xibo (fausse fonction fetch) ─────────────────────────────────────

interface Call {
  method: string;
  url: string;
}

type Answer = (call: Call, init: RequestInit) => Response | Promise<Response>;

/** Fausse fonction `fetch` : token factice, puis la réponse donnée ; chaque appel est noté. */
function fakeFetch(answer: Answer) {
  const calls: Call[] = [];
  const fetch = async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const call = { method: init.method ?? "GET", url: String(input) };
    calls.push(call);
    if (call.url.endsWith("/authorize/access_token")) return Response.json({ access_token: "jeton-factice", expires_in: 3600 });
    return answer(call, init);
  };
  /** Appels hors demande de token. */
  const apiCalls = () => calls.filter((c) => !c.url.endsWith("/authorize/access_token"));
  return { fetch, calls, apiCalls };
}

const CONFIG = {
  url: "http://localhost:4010",
  clientId: "exemple",
  clientSecret: "valeur-factice-des-tests",
  retryBaseDelayMs: 0,
  timeoutMs: 2000,
} as const;

function httpWith(answer: Answer, retries = 0) {
  const fake = fakeFetch(answer);
  return { http: new XiboHttp({ ...CONFIG, retries, fetch: fake.fetch }), ...fake };
}

function clientWith(answer: Answer, retries = 0) {
  const fake = fakeFetch(answer);
  return { client: new XiboClient({ ...CONFIG, retries, fetch: fake.fetch }), ...fake };
}

async function failure(promise: Promise<unknown>): Promise<Error> {
  const outcome = await promise.then(
    () => null,
    (error: unknown) => error,
  );
  expect(outcome).toBeInstanceOf(Error);
  return outcome as Error;
}

/** Corps lu en plusieurs morceaux, sans taille annoncée. */
function chunked(...chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

const bytes = (n: number) => new Uint8Array(n).fill(0x41);

/** Espaces placées avant « ; : ? ! » dans un texte, dans l'ordre. */
const spacesBeforeSigns = (text: string) => [...text.matchAll(/(.)(?=[;:?!])/gu)].map((m) => m[1]!).filter((c) => /\s/u.test(c));

// ─── 1. Les quatre refus, au texte exact ───────────────────────────────────

describe("QA T141 — « Envoi de fichier impossible en … » au texte exact", () => {
  it.each(["GET", "PUT", "DELETE"] as const)("%s avec fichier : refusé avant toute demande (pas même de token)", async (method) => {
    const { http, calls } = httpWith(() => Response.json({}));
    const e = await failure(
      http.request(method, "/library/{mediaId}", { path: { mediaId: 7 }, multipart: { params: { name: "a" }, files: {} } }),
    );
    expect(e).toBeInstanceOf(XiboError);
    expect(e.message).toBe(`Envoi de fichier impossible en ${method}${NBSP}: Xibo n'accepte le multipart qu'en POST.`);
    expect(e.message).toBe(`Envoi de fichier impossible en ${method}\u00a0: Xibo n'accepte le multipart qu'en POST.`);
    expect(spacesBeforeSigns(e.message)).toEqual([NBSP]);
    expect(calls).toEqual([]);
  });

  it("POST avec fichier : accepté, la demande part bien (le refus ne vise que les autres méthodes)", async () => {
    const { http, apiCalls } = httpWith(() => Response.json({ files: [] }));
    await http.request("POST", "/library", { multipart: { params: { name: "a" }, files: {} } });
    expect(apiCalls()).toEqual([{ method: "POST", url: "http://localhost:4010/api/library" }]);
  });

  it("PUT et DELETE sans fichier : aucun refus", async () => {
    const { http, apiCalls } = httpWith(() => Response.json({}));
    await http.request("PUT", "/library/{mediaId}", { path: { mediaId: 7 }, form: { name: "a" } });
    await http.request("DELETE", "/library/{mediaId}", { path: { mediaId: 7 } });
    expect(apiCalls().map((c) => c.method)).toEqual(["PUT", "DELETE"]);
  });
});

describe("QA T141 — « Changement de contenu impossible » au texte exact", () => {
  const EXPECTED = `Changement de contenu impossible${NBSP}: il faut un layoutId ou un campaignId.`;

  it.each(["queue", "replace"] as const)("mode %s sans layoutId ni campaignId : refusé avant tout appel", async (changeMode) => {
    const { client, calls } = clientWith(() => Response.json({}));
    for (const input of [{ changeMode }, { changeMode, duration: 30, downloadRequired: true }, { changeMode, layoutId: undefined }]) {
      const e = await failure(client.changeLayout(12, input));
      expect(e).toBeInstanceOf(XiboValidationError);
      expect(e.message).toBe(EXPECTED);
      expect(spacesBeforeSigns(e.message)).toEqual([NBSP]);
    }
    expect(calls).toEqual([]);
  });

  it("avec un layoutId (même 0) ou un campaignId : la demande part", async () => {
    const { client, apiCalls } = clientWith(() => Response.json({}));
    await client.changeLayout(12, { changeMode: "queue", layoutId: 0 });
    await client.changeLayout(12, { changeMode: "replace", campaignId: 5 });
    expect(apiCalls()).toEqual([
      { method: "POST", url: "http://localhost:4010/api/displaygroup/12/action/changeLayout" },
      { method: "POST", url: "http://localhost:4010/api/displaygroup/12/action/changeLayout" },
    ]);
  });
});

describe("QA T141 — « Modification de campagne refusée » au texte exact", () => {
  it("liste vide (avec ou sans dossier) : refusée avant tout appel", async () => {
    const { client, calls } = clientWith(() => Response.json({ campaignId: 3 }));
    for (const input of [{ name: "Vide", layoutIds: [] }, { name: "Vide : été", folderId: 4, layoutIds: [] }]) {
      const e = await failure(client.setCampaignLayouts(3, input));
      expect(e).toBeInstanceOf(XiboValidationError);
      expect(e.message).toBe(`Modification de campagne refusée${NBSP}: la liste des layouts serait vide.`);
      expect(spacesBeforeSigns(e.message)).toEqual([NBSP]);
    }
    expect(calls).toEqual([]);
  });

  it("un seul layout : la demande part (PUT)", async () => {
    const { client, apiCalls } = clientWith(() => Response.json({ campaignId: 3 }));
    await client.setCampaignLayouts(3, { name: "Une", layoutIds: [9] });
    expect(apiCalls()).toEqual([{ method: "PUT", url: "http://localhost:4010/api/campaign/3" }]);
  });
});

describe("QA T141 — « La réponse de Xibo dépasse … » au seuil et juste au-dessus", () => {
  const LIMIT = 10;
  const tooLarge = (method: XiboMethod, max = LIMIT) =>
    `La réponse de Xibo dépasse ${max} octets (${method} /display/screenshot/{displayId})${NBSP}: lecture abandonnée.`;
  const call = (http: XiboHttp, method: XiboMethod, maxBytes = LIMIT) =>
    http.request<{ data: Uint8Array }>(method, "/display/screenshot/{displayId}", {
      path: { displayId: 1 },
      maxBytes,
      responseType: "binary",
    });

  it.each(["GET", "POST", "PUT", "DELETE"] as const)("%s : juste au seuil lu en entier, un octet de plus refusé", async (method) => {
    const at = httpWith(() => new Response(bytes(LIMIT)));
    expect((await call(at.http, method)).data.data.byteLength).toBe(LIMIT);

    const over = httpWith(() => new Response(bytes(LIMIT + 1)));
    const e = await failure(call(over.http, method));
    expect(e).toBeInstanceOf(XiboResponseTooLargeError);
    expect(e.message).toBe(tooLarge(method));
    expect(spacesBeforeSigns(e.message)).toEqual([NBSP]);
    expect((e as XiboResponseTooLargeError).status).toBe(200);
  });

  it("taille annoncée (Content-Length) : au seuil acceptée, au-dessus refusée avant lecture", async () => {
    const at = httpWith(() => new Response(bytes(LIMIT), { headers: { "Content-Length": String(LIMIT) } }));
    expect((await call(at.http, "GET")).data.data.byteLength).toBe(LIMIT);
    const over = httpWith(() => new Response(bytes(LIMIT + 1), { headers: { "Content-Length": String(LIMIT + 1) } }));
    expect((await failure(call(over.http, "GET"))).message).toBe(tooLarge("GET"));
  });

  it("taille annoncée trop petite ou illisible : la lecture compte quand même les octets reçus", async () => {
    for (const announced of [String(LIMIT), "abc", "-1", ""]) {
      const lying = httpWith(() => new Response(chunked(bytes(6), bytes(5)), { headers: { "Content-Length": announced } }));
      expect((await failure(call(lying.http, "GET"))).message, announced).toBe(tooLarge("GET"));
    }
  });

  it("lecture en plusieurs morceaux : 5 + 5 acceptés, 6 + 5 refusés, 10 + 1 refusés", async () => {
    const at = httpWith(() => new Response(chunked(bytes(5), bytes(5))));
    expect((await call(at.http, "GET")).data.data.byteLength).toBe(LIMIT);
    for (const parts of [
      [bytes(6), bytes(5)],
      [bytes(10), bytes(1)],
    ]) {
      const over = httpWith(() => new Response(chunked(...parts)));
      expect((await failure(call(over.http, "GET"))).message).toBe(tooLarge("GET"));
    }
  });

  it("la limite compte des octets, pas des caractères (« é » = 2 octets)", async () => {
    const at = httpWith(() => new Response("ééééé"));
    expect((await call(at.http, "GET")).data.data.byteLength).toBe(LIMIT);
    const over = httpWith(() => new Response("éééééé"));
    expect((await failure(call(over.http, "GET"))).message).toBe(tooLarge("GET"));
  });

  it("aucun nouvel essai : relire donnerait la même réponse trop lourde", async () => {
    const over = httpWith(() => new Response(bytes(LIMIT + 1)), 3);
    expect((await failure(call(over.http, "GET"))).message).toBe(tooLarge("GET"));
    expect(over.apiCalls()).toHaveLength(1);
  });

  it("par le client (capture d'écran) : même texte, opération citée telle qu'au swagger", async () => {
    const over = clientWith(() => new Response(bytes(51), { headers: { "Content-Type": "image/png" } }));
    expect((await failure(over.client.getScreenshot(1, { maxBytes: 50 }))).message).toBe(tooLarge("GET", 50));
    const at = clientWith(() => new Response(bytes(50), { headers: { "Content-Type": "image/png" } }));
    await expect(at.client.getScreenshot(1, { maxBytes: 50 })).resolves.toBeDefined();
  });

  it("réponse d'ERREUR trop lourde : pas « dépasse », mais l'erreur du code HTTP sans le détail de Xibo", async () => {
    const over = httpWith(() => new Response(bytes(LIMIT + 1), { status: 404 }));
    const e = await failure(call(over.http, "GET"));
    expect(e).toBeInstanceOf(XiboNotFoundError);
    expect(e.message).toBe(`Élément introuvable dans Xibo (GET /display/screenshot/{displayId}). Détail de Xibo trop long${NBSP}: non lu.`);
  });

  it("plafond des erreurs par défaut : détail lu juste au seuil, « trop long » un octet au-dessus", async () => {
    const shell = (filler: string) => JSON.stringify({ error: { message: filler } });
    const exact = (size: number) => shell("x".repeat(size - shell("").length));
    expect(new TextEncoder().encode(exact(MAX_ERROR_BODY_BYTES)).byteLength).toBe(MAX_ERROR_BODY_BYTES);
    const at = httpWith(() => new Response(exact(MAX_ERROR_BODY_BYTES), { status: 500 }));
    const read = await failure(at.http.request("GET", "/display"));
    expect(read).toBeInstanceOf(XiboUnavailableError);
    // Détail de Xibo lu, coupé à 500 caractères.
    expect(read.message).toBe(`Xibo est en erreur (code 500) pour GET /display, après 1 essai(s). Xibo indique${NBSP}: « ${"x".repeat(500)} ».`);
    const over = httpWith(() => new Response(exact(MAX_ERROR_BODY_BYTES + 1), { status: 500 }));
    expect((await failure(over.http.request("GET", "/display"))).message).toBe(
      `Xibo est en erreur (code 500) pour GET /display, après 1 essai(s). Détail de Xibo trop long${NBSP}: non lu.`,
    );
  });
});

// ─── 2. Messages d'aujourd'hui : même affichage que les anciens ────────────

/** Ce que le commerçant ne doit jamais lire : nom de Xibo, chemin d'API, méthode, code HTTP, mots techniques. */
const JARGON =
  /xibo|https?:|localhost|\/api|\/display|\/library|\/campaign|\{\w+\}|\b(GET|POST|PUT|DELETE)\b|\b[1-5]\d\d\b|multipart|layout|campaignId|token|worker|octets|bytes/i;

/** Messages produits aujourd'hui par le vrai client (fausse fonction fetch), avec leur nom. */
async function currentMessages(): Promise<[string, string][]> {
  const xiboDetail = { error: { message: "SQL : GET http://localhost:4010/api/display/1 ; jeton ?" } };
  const status = (code: number, body: unknown = xiboDetail) => () => Response.json(body, { status: code });
  const one = async (answer: Answer, run: (h: XiboHttp) => Promise<unknown>, retries = 0) =>
    (await failure(run(httpWith(answer, retries).http))).message;
  const screenshot = (h: XiboHttp) => h.request("GET", "/display/screenshot/{displayId}", { path: { displayId: 1 } });
  const request = (h: XiboHttp) => h.request("PUT", "/display/requestscreenshot/{displayId}", { path: { displayId: 1 } });
  const upload = (h: XiboHttp) => h.request("POST", "/library", { multipart: { params: {}, files: {} } });
  const slow: Answer = (_call, init) =>
    new Promise((_resolve, reject) => init.signal?.addEventListener("abort", () => reject(init.signal?.reason)));
  const slowHttp = (method: XiboMethod) => {
    const fake = fakeFetch(slow);
    return new XiboHttp({ ...CONFIG, timeoutMs: 20, retries: 0, fetch: fake.fetch }).request(method, "/display");
  };
  const messages: [string, string][] = [
    ["500 GET après 3 essais", await one(status(500), screenshot, 2)],
    ["500 POST incertain", await one(status(500), upload)],
    ["502 page HTML", await one(() => new Response("<html>Bad Gateway : nginx</html>", { status: 502 }), screenshot)],
    ["404 avec détail", await one(status(404), request)],
    ["404 détail trop long", await one(status(404, { error: { message: "x".repeat(MAX_ERROR_BODY_BYTES * 2) } }), request)],
    ["401", await one(status(401), screenshot)],
    ["403", await one(status(403), screenshot)],
    ["409", await one(status(409), upload)],
    ["422", await one(status(422), upload)],
    ["301", await one(() => new Response(null, { status: 301, headers: { Location: "http://localhost:4011/" } }), screenshot)],
    ["délai GET", (await failure(slowHttp("GET"))).message],
    ["délai POST incertain", (await failure(slowHttp("POST"))).message],
    ["dépasse", await one(() => new Response(bytes(11)), (h) => h.request("GET", "/display/screenshot/{displayId}", { path: { displayId: 1 }, maxBytes: 10 }))],
    ["envoi de fichier en PUT", await one(() => Response.json({}), (h) => h.request("PUT", "/library/{mediaId}", { path: { mediaId: 1 }, multipart: { params: {}, files: {} } }))],
  ];
  const client = clientWith(() => Response.json({})).client;
  messages.push(
    ["changement de contenu", (await failure(client.changeLayout(1, { changeMode: "queue" }))).message],
    ["campagne vide", (await failure(client.setCampaignLayouts(1, { name: "x", layoutIds: [] }))).message],
  );
  return messages;
}

const CURRENT = await currentMessages();

/** Chaque texte en ses écritures possibles en base : ordinaire (ancien), insécable (aujourd'hui), fine, et mélangée. */
function spellings(text: string): [string, string][] {
  let n = 0;
  const mixed = text.replace(/[ \u00a0\u202f](?=[;:?!])/g, () => [NBSP, " ", NNBSP][n++ % 3]!);
  return [
    ["ordinaire", text.replace(/[ \u00a0\u202f](?=[;:?!])/g, " ")],
    ["insécable", text.replace(/[ \u00a0\u202f](?=[;:?!])/g, NBSP)],
    ["fine", text.replace(/[ \u00a0\u202f](?=[;:?!])/g, NNBSP)],
    ["mélangée", mixed],
  ];
}

const CASES = CURRENT.flatMap(([name, text]) => spellings(text).map(([spelling, stored]) => ({ name: `${name} (${spelling})`, stored })));

const NOW = new Date("2026-11-20T10:00:00Z");
const SCREEN = { id: "ecran-1", clientId: "client-a", lastScreenshotAt: null } as unknown as Screen;
const MEDIA = { id: "media-1", clientId: "client-a", deletingAt: null, xiboMediaId: null } as unknown as Media;

function job(patch: Partial<Job>): Job {
  return {
    id: "job-1",
    type: "screenshot",
    clientId: "client-a",
    status: "failed",
    error: null,
    attempts: 1,
    resultUncertain: false,
    steps: [],
    currentStep: null,
    payload: { screenId: "ecran-1", mediaId: "media-1" },
    createdAt: NOW,
    updatedAt: NOW,
    finishedAt: NOW,
    runAfter: null,
    ...patch,
  } as Job;
}

describe("QA T141 — messages d'aujourd'hui produits par le vrai code", () => {
  it("chaque message est écrit avec l'insécable seule avant « : ; ? ! » (jamais l'espace fine, jamais l'ordinaire), hors texte de Xibo cité", () => {
    expect(CURRENT.length).toBe(16);
    for (const [name, message] of CURRENT) {
      const own = message.replace(/« .* »/u, "« … »");
      expect(own, name).not.toMatch(/[ \u202f](?=[;:?!])/);
      expect(message, name).not.toContain(NNBSP);
    }
    // Messages avec un signe : l'insécable est bien là (pas un message sans signe qui passerait tout seul).
    // Sans signe : 502 sans détail (page HTML) et délai sur un GET.
    const withSign = CURRENT.filter(([, m]) => /[;:?!]/.test(m.replace(/« .* »/u, "")));
    expect(withSign.map(([name]) => name)).toEqual([
      "500 GET après 3 essais",
      "500 POST incertain",
      "404 avec détail",
      "404 détail trop long",
      "401",
      "403",
      "409",
      "422",
      "301",
      "délai POST incertain",
      "dépasse",
      "envoi de fichier en PUT",
      "changement de contenu",
      "campagne vide",
    ]);
    for (const [name, message] of withSign) expect(message, name).toMatch(/\u00a0[;:]/);
  });

  it("le texte de Xibo cité entre « » est recopié tel quel (ses espaces ordinaires gardées)", () => {
    const detail = CURRENT.find(([name]) => name === "404 avec détail")![1];
    expect(detail).toBe(
      `Élément introuvable dans Xibo (PUT /display/requestscreenshot/{displayId}). Xibo indique${NBSP}: « SQL : GET http://localhost:4010/api/display/1 ; jeton ? ».`,
    );
  });
});

describe("QA T141 — même affichage pour le commerçant, quelle que soit l'écriture en base", () => {
  it.each(LOCALES)("capture d'écran (%s) : message générique, sans jargon", (locale) => {
    const generic = translate(locale, "capture.failed.generic");
    for (const { name, stored } of CASES) {
      expect(clientCaptureFailure(stored, locale), name).toBe(generic);
      const status = captureRequestStatus(SCREEN, [job({ type: "screenshot", error: stored })], undefined, locale);
      expect(status, name).toEqual({ kind: "failed", note: generic });
      expect(status!.note, name).not.toMatch(JARGON);
    }
  });

  it.each(LOCALES)("campagne (%s) : message générique, sans jargon", (locale) => {
    const generic = translate(locale, "campaignSync.failed");
    for (const { name, stored } of CASES) {
      const sync = campaignSync(job({ type: "sync_campaign", error: stored }), {}, locale);
      expect(sync, name).toEqual({ kind: "failed", message: generic });
      expect(generic).not.toMatch(JARGON);
    }
  });

  it.each(LOCALES)("médiathèque (%s) : envoi et suppression en échec, message générique, sans jargon", (locale) => {
    const upload = translateRef(locale, { key: "mediaError.uploadFailedGeneric" });
    const deletion = translateRef(locale, { key: "mediaError.deleteFailedGeneric" });
    for (const { name, stored } of CASES) {
      const failedUpload = job({ type: "upload_media", error: stored });
      expect(localizeMediaMessage(locale, clientMessageForJob(failedUpload)), name).toBe(upload);
      const state = mediaState(MEDIA, failedUpload, undefined);
      expect(state.kind, name).toBe("upload_failed");
      const shown = state.kind === "upload_failed" ? localizeMediaMessage(locale, state.message) : "";
      expect(shown, name).toBe(upload);
      expect(shown, name).not.toMatch(JARGON);
      const failedDelete = job({ type: "delete_media", error: stored });
      expect(localizeMediaMessage(locale, clientMessageForJob(failedDelete), "mediaError.deleteFailedGeneric"), name).toBe(deletion);
      expect(deletion).not.toMatch(JARGON);
    }
  });

  it.each(LOCALES)("publication (%s) : jamais un « refus connu », message d'échec de l'étape, sans jargon", (locale) => {
    for (const { name, stored } of CASES) {
      expect(refusalRef(stored), name).toBeNull();
      const state = publicationState(
        {
          id: "job-1",
          status: "failed",
          steps: [{ key: "sent", label: "Envoyée au serveur", status: "failed" }] as Job["steps"],
          createdAt: NOW,
          finishedAt: NOW,
          error: stored,
        },
        true,
      );
      expect(state.messageRef, name).toEqual({ key: "publication.failed.sent" });
      expect(translateRef(locale, state.messageRef), name).not.toMatch(JARGON);
    }
  });

  it("anciens textes en base (espace ordinaire, cas de T102d3) : même résultat que les textes d'aujourd'hui", () => {
    const former = [
      "Xibo est en erreur (code 500) pour GET /display/screenshot/{displayId}, après 3 essai(s). Détail de Xibo trop long : non lu.",
      "Élément introuvable dans Xibo (GET /display/screenshot/{displayId}). Détail de Xibo trop long : non lu.",
      `Élément introuvable dans Xibo (PUT /display/requestscreenshot/{displayId}). Xibo indique : « ${CAPTURE_GAVE_UP_OFFLINE} »`,
      "Envoi de fichier impossible en PUT : Xibo n'accepte le multipart qu'en POST.",
      "Changement de contenu impossible : il faut un layoutId ou un campaignId.",
      "Modification de campagne refusée : la liste des layouts serait vide.",
      "La réponse de Xibo dépasse 10 octets (GET /display/screenshot/{displayId}) : lecture abandonnée.",
    ];
    for (const locale of LOCALES) {
      for (const text of former) {
        const today = text.replace(/ (?=[;:])/g, NBSP);
        expect(clientCaptureFailure(text, locale), text).toBe(clientCaptureFailure(today, locale));
        expect(clientCaptureFailure(text, locale)).toBe(translate(locale, "capture.failed.generic"));
        expect(campaignSync(job({ type: "sync_campaign", error: text }), {}, locale)).toEqual(
          campaignSync(job({ type: "sync_campaign", error: today }), {}, locale),
        );
        expect(clientMessageForJob(job({ type: "upload_media", error: text }))).toBe(clientMessageForJob(job({ type: "upload_media", error: today })));
      }
    }
  });
});

describe("QA T141 — l'équipe Tevee (admin) lit le texte exact en français, un renvoi en anglais", () => {
  it.each(CASES.map((c) => [c.name, c.stored] as const))("%s", (_name, stored) => {
    const failed = job({ type: "prepare_screen", error: stored, payload: { screenId: "ecran-1" } });
    const fr = prepareJobView(failed, "fr");
    expect(fr.message).toBe(stored);
    expect(fr.technical.error).toBe(stored);
    const en = prepareJobView(failed, "en");
    expect(en.message).toBe(translateAdmin("en", "admin.prepare.seeTechnical"));
    // Détail technique : le texte enregistré, au caractère près (aucune espace remplacée).
    expect(en.technical.error).toBe(stored);
    expect([...(en.technical.error ?? "")].map((c) => c.codePointAt(0))).toEqual([...stored].map((c) => c.codePointAt(0)));
  });
});

// ─── 3. Insécable, fine insécable, écritures mélangées des textes connus ───

describe("QA T141 — textes connus en base : insécable, fine ou mélange, toujours reconnus", () => {
  const known: [string, MessageKey][] = [
    [CAPTURE_TIMEOUT, "capture.failed.timeout"],
    [CAPTURE_GAVE_UP_OFFLINE, "capture.failed.offline"],
  ];
  it.each(LOCALES)("capture (%s)", (locale) => {
    for (const [text, key] of known) {
      for (const [spelling, stored] of spellings(text)) {
        expect(clientCaptureFailure(stored, locale), `${key} ${spelling}`).toBe(translateRef(locale, { key }));
      }
      // Une autre espace (fine NON insécable U+2009, double espace) : texte inconnu, message générique.
      expect(clientCaptureFailure(text.replace(NBSP, "\u2009"), locale)).toBe(translate(locale, "capture.failed.generic"));
      expect(clientCaptureFailure(text.replace(NBSP, "  "), locale)).toBe(translate(locale, "capture.failed.generic"));
    }
  });

  it.each(LOCALES)("campagne (%s)", (locale) => {
    for (const [spelling, stored] of spellings(CAMPAIGN_MESSAGES.mediaTooLarge)) {
      expect(campaignSync(job({ type: "sync_campaign", error: stored }), {}, locale), spelling).toEqual({
        kind: "failed",
        message: translate(locale, "campaignSync.mediaTooLarge"),
      });
    }
  });

  it("refus de publication : nom de média qui contient déjà une insécable, gabarit à l'espace ordinaire ou fine", () => {
    const name = `Promo${NBSP}: été ; -20${NNBSP}%`;
    const template = PUBLISH_MEDIA_NOT_READY("\u0000");
    for (const [spelling, stored] of spellings(template)) {
      const error = stored.replace("\u0000", name);
      // Le nom du média est repris tel qu'écrit, au caractère près.
      expect(refusalRef(error), spelling).toEqual({ key: "publication.mediaNotReady", params: { name } });
    }
  });
});
