// T65 : ce que lisent le commerçant et l'équipe Tevee quand le worker ou Xibo
// ne répond plus. Vraies pages rendues côté serveur (page → garde → session
// better-auth → base PGlite) ; seuls `next/*` sont simulés.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { alerts, jobs, screens, serviceHeartbeat, users } from "@/server/db/schema";
import { CAPTURE_GAVE_UP_OFFLINE } from "@/server/screens/capture-errors";
import { withQueryLog } from "@/test-utils/query-log";
import type { CaptureState } from "@/app/(client)/ecrans/capture-messages";

const state = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown, queries: [] as { query: string; params: unknown[] }[] }));

vi.mock("next/headers", () => ({
  headers: async () => state.headers,
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`redirect ${url}`);
  },
  notFound: () => {
    throw new Error("404");
  },
  usePathname: () => "/",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

const MIN = 60_000;
const OFFLINE_WORDS = /hors ligne|ne répond plus|ne répond pas|vérifiez|éteint/i;
const OFFLINE_WORDS_EN = /offline|isn(?:'|&#x27;)t responding|check that|switched off/i;

let f: AuthFixture;
let storageDir: string;
let sessionHeaders: { a: Headers; b: Headers; admin: Headers };
const ids = { vitrine: "", bar: "" };

beforeAll(async () => {
  storageDir = await mkdtemp(path.join(tmpdir(), "tevee-t65-"));
  vi.stubEnv("STORAGE_DIR", storageDir);
  f = await createAuthFixture();
  state.handle = { ...f.handle, db: withQueryLog(f.handle.db, state.queries).db };
  sessionHeaders = { a: await f.login("a"), b: await f.login("b"), admin: await f.login("admin") };
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await f.close();
  await rm(storageDir, { recursive: true, force: true });
});
afterEach(() => void vi.stubEnv("SCREEN_OFFLINE_AFTER_MIN", undefined));

const ago = (minutes: number) => new Date(Date.now() - minutes * MIN);

/** Deux écrans vus par Xibo il y a `lastSeen` minutes (« Vitrine » à jour, « Bar » dit hors ligne par Xibo). */
async function reset(lastSeen: number) {
  const { db } = f.handle;
  await db.delete(serviceHeartbeat);
  await db.delete(alerts);
  await db.delete(jobs);
  await db.delete(screens);
  await db.update(users).set({ locale: "fr" });
  const make = async (name: string, n: number, online: boolean) => {
    const [row] = await db
      .insert(screens)
      .values({
        clientId: f.ids.A,
        name,
        online,
        mediaStatus: "up_to_date",
        lastSeenAt: ago(lastSeen),
        xiboDisplayId: n,
        xiboDisplayGroupId: 100 + n,
        xiboPlaylistId: 200 + n,
        xiboLayoutId: 300 + n,
        xiboCampaignId: 400 + n,
      })
      .returning();
    await db.insert(jobs).values({
      clientId: f.ids.A,
      type: "prepare_screen",
      status: "succeeded",
      createdByRole: "admin",
      payload: { screenId: row!.id },
    });
    return row!.id;
  };
  ids.vitrine = await make("Vitrine", 1, true);
  ids.bar = await make("Bar", 2, false);
}
beforeEach(() => reset(20));

const beat = (run: number, ok: number | null, resumed: number | null = null) =>
  f.handle.db.insert(serviceHeartbeat).values({
    lastRunAt: ago(run),
    lastSyncOkAt: ok === null ? null : ago(ok),
    resumedAt: resumed === null ? null : ago(resumed),
  });

const openOfflineAlert = (screenId: string) =>
  f.handle.db.insert(alerts).values({
    clientId: f.ids.A,
    type: "screen_offline",
    message: "technique",
    targetType: "screen",
    targetId: screenId,
    details: { screenId },
  });

const none = { params: Promise.resolve({}), searchParams: Promise.resolve({}) };
async function render(who: "a" | "b" | "admin", page: () => Promise<ReactElement>) {
  state.headers = sessionHeaders[who];
  state.queries.length = 0;
  return renderToStaticMarkup(await page()).replaceAll("&#x27;", "'");
}
const ecrans = async () => (await import("@/app/(client)/ecrans/page")).default(none);
const ecran = async (id: string) => (await import("@/app/(client)/ecrans/[id]/page")).default({ ...none, params: Promise.resolve({ id }) });
const alertes = async () => (await import("@/app/(client)/alertes/page")).default();
const express = async () => (await import("@/app/(client)/diffusion-express/page")).default();
const admin = async () => (await import("@/app/admin/page")).default(none);
const badges = (html: string) => [...html.matchAll(/data-testid="voyant" data-etat="(\w+)"/g)].map((m) => m[1]);
const block = (html: string, testId: string) => new RegExp(`<(\\w+)[^>]*data-testid="${testId}"[^>]*>(.*?)</\\1>`, "s").exec(html)?.[2];
const heartbeatReads = () => state.queries.filter((q) => q.query.includes("service_heartbeat")).length;

const SILENCES = [
  ["worker silencieux", 6, 6],
  ["Xibo injoignable", 0, 6],
  ["Xibo jamais joint", 0, null],
] as const;

describe("commerçant", () => {
  it.each(SILENCES)("Mes écrans, %s : message neutre unique, aucun écran accusé, aucun compteur", async (_name, run, ok) => {
    await beat(run, ok);
    await openOfflineAlert(ids.bar);
    const html = await render("a", ecrans);
    expect(html.match(/data-testid="etats-inconnus"/g)).toHaveLength(1);
    expect(block(html, "etats-inconnus")).toContain("L'état de vos écrans est inconnu pour l'instant.");
    expect(badges(html)).toEqual(["unknown", "unknown"]);
    expect(html).toContain("État inconnu pour l'instant");
    expect(html).not.toMatch(OFFLINE_WORDS);
    expect(html).not.toContain("il y a ");
    expect(block(html, "resume-ecrans")).toBe("2 écrans");
    expect(heartbeatReads()).toBe(1);
  });

  it("seuil « hors ligne » réglé plus court (1 min) : le silence du worker n'accuse toujours personne", async () => {
    vi.stubEnv("SCREEN_OFFLINE_AFTER_MIN", "1");
    await f.handle.db.update(screens).set({ online: true, lastSeenAt: ago(4.5) });
    await beat(4, 4);
    const html = await render("a", ecrans);
    expect(badges(html)).toEqual(["online", "online"]);
    expect(block(html, "resume-ecrans")).toContain("2 à jour");
    expect(html).not.toContain("etats-inconnus");
  });

  it("tout va bien, ou aucune ligne (base sans worker) : rien ne change, un écran éteint est signalé", async () => {
    for (const prepare of [async () => undefined, () => beat(1, 1)]) {
      await prepare();
      const html = await render("a", ecrans);
      expect(html).not.toContain("etats-inconnus");
      expect(badges(html)).toEqual(["offline", "offline"]);
      expect(html).toContain("vérifiez qu'il est allumé");
      expect(block(html, "resume-ecrans")).toContain("2 hors ligne");
    }
  });

  it("Xibo revient à peine : seuls les écrans pas encore revus sont d'état inconnu", async () => {
    await f.handle.db.update(screens).set({ lastSeenAt: ago(0) }).where(eq(screens.id, ids.vitrine));
    await beat(0, 0, 1);
    const html = await render("a", ecrans);
    expect(badges(html).sort()).toEqual(["online", "unknown"]);
    expect(block(html, "etats-inconnus")).toContain("L'état de certains écrans");
    expect(html).not.toMatch(OFFLINE_WORDS);
  });

  it("en anglais aussi", async () => {
    await f.handle.db.update(users).set({ locale: "en" }).where(eq(users.id, f.ids.userA));
    await beat(6, 6);
    const html = await render("a", ecrans);
    expect(html).toContain("The status of your screens is unknown for now.");
    expect(html).toContain("Status unknown for now");
    expect(html).not.toMatch(OFFLINE_WORDS_EN);
  });

  it("page de l'écran : voyant, publication en attente et capture ratée sans « hors ligne » ; normal quand l'état est connu", async () => {
    const { db } = f.handle;
    await db.insert(jobs).values([
      {
        clientId: f.ids.A,
        type: "publish",
        status: "waiting",
        payload: { screenId: ids.bar },
        steps: [
          { key: "sent", label: "x", status: "succeeded" },
          { key: "downloaded", label: "x", status: "waiting" },
        ],
      },
      { clientId: f.ids.A, type: "screenshot", status: "failed", payload: { screenId: ids.bar }, error: CAPTURE_GAVE_UP_OFFLINE },
    ]);
    const known = await render("a", () => ecran(ids.bar));
    expect(known).toContain("L'écran est hors ligne\u00a0: la publication reprendra");
    await beat(6, 6);
    const html = await render("a", () => ecran(ids.bar));
    expect(badges(html)).toEqual(["unknown"]);
    expect(block(html, "message-publication")).toBe("La publication n'est pas terminée\u00a0: elle reprendra toute seule.");
    expect(block(html, "capture-echec")).toContain("n'a pas pu être prise");
    expect(html).not.toMatch(OFFLINE_WORDS);
    expect(heartbeatReads()).toBe(1);
  });

  it("alerte « hors ligne » déjà ouverte : texte neutre, alerte intacte en base", async () => {
    await openOfflineAlert(ids.bar);
    const before = await f.handle.db.select().from(alerts);
    await beat(6, 6);
    const html = await render("a", alertes);
    expect(html).toContain("L'écran « Bar » ne répondait plus\u00a0; son état est inconnu pour l'instant.");
    expect(html).not.toMatch(OFFLINE_WORDS);
    expect(heartbeatReads()).toBe(1);
    expect(await f.handle.db.select().from(alerts)).toEqual(before);
  });

  it("Diffusion express : état inconnu, écran cochable et coché ; hors ligne pour de vrai, décoché", async () => {
    const checkbox = (html: string, id: string) => [...html.matchAll(/<input[^>]*>/g)].map((m) => m[0]).find((t) => t.includes(`value="${id}"`));
    const known = await render("a", express);
    expect(checkbox(known, ids.bar)).not.toContain("checked");
    expect(known).toContain("Les écrans hors ligne ne sont pas cochés d'office");
    await beat(6, 6);
    const html = await render("a", express);
    for (const id of [ids.vitrine, ids.bar]) {
      expect(checkbox(html, id)).toContain("checked");
      expect(checkbox(html, id)).not.toContain("disabled");
    }
    expect(html).toContain("État inconnu pour l'instant");
    expect(html).not.toMatch(OFFLINE_WORDS);
    expect(heartbeatReads()).toBe(1);
  });

  it("« Rafraîchir la capture » : ni délai promis, ni « de nouveau connecté » ; note de la carte neutre", async () => {
    await beat(6, 6);
    state.headers = sessionHeaders.a;
    const { rafraichirCapture } = await import("@/app/(client)/ecrans/actions");
    const form = new FormData();
    form.set("screenId", ids.bar);
    form.set("espaceClientId", f.ids.A);
    const idle: CaptureState = { status: "idle", message: null };
    expect(await rafraichirCapture(idle, form)).toEqual({
      status: "requested",
      message: "Capture demandée — elle sera prise dès que possible.",
    });
    expect(await rafraichirCapture(idle, form)).toMatchObject({ status: "already" });
    const html = await render("a", ecrans);
    expect(html).toContain("nouvelle capture en attente");
    expect(html).not.toContain("attente de connexion");
  });

  it("isolation : l'autre commerce ne voit aucun écran de A, même pendant une panne", async () => {
    await beat(6, 6);
    const html = await render("b", ecrans);
    expect(html).not.toContain("Vitrine");
    expect(html).not.toContain("etats-inconnus");
    await expect(render("b", () => ecran(ids.bar))).rejects.toThrow("404");
  });
});

describe("équipe Tevee (/admin)", () => {
  const banner = (html: string) => /<div role="alert" data-testid="service-en-panne" data-etat="(\w+)"[\s\S]*?<\/div>/.exec(html);

  it("worker silencieux depuis plus de 10 min : bandeau, états inconnus, pas de compteur faux", async () => {
    await beat(12, 12);
    const html = await render("admin", admin);
    expect(banner(html)![1]).toBe("worker_silent");
    expect(banner(html)![0]).toContain("Le programme de fond ne répond plus depuis 12 min.");
    expect(html).toContain("2 états inconnus");
    expect(html).not.toMatch(/\d hors ligne/);
    expect(block(html, "kpi-Hors ligne")).toContain("État inconnu");
    expect(block(html, "kpi-En ligne et à jour")).toContain("État inconnu");
    expect(heartbeatReads()).toBe(1);
  });

  it("Xibo injoignable ; jamais joint", async () => {
    await beat(0, 125);
    const html = await render("admin", admin);
    expect(banner(html)![1]).toBe("xibo_unreachable");
    expect(banner(html)![0]).toContain("Xibo ne répond plus depuis 2 h 05.");
    await f.handle.db.delete(serviceHeartbeat);
    await beat(0, null);
    expect(banner(await render("admin", admin))![0]).toContain("Xibo n'a encore jamais répondu");
  });

  it("entre 5 et 10 min : états inconnus, pas encore de bandeau ; tout va bien : rien", async () => {
    await beat(7, 7);
    const html = await render("admin", admin);
    expect(banner(html)).toBeNull();
    expect(html).toContain("2 états inconnus");
    await f.handle.db.delete(serviceHeartbeat);
    await beat(1, 1);
    const fine = await render("admin", admin);
    expect(banner(fine)).toBeNull();
    expect(fine).not.toContain("service-jamais-demarre");
    expect(block(fine, "kpi-Hors ligne")).toBe("2");
  });

  it("reprise : un écran revu, un écran éteint → compteurs inconnus (pas « Hors ligne : 0 »), sans bandeau", async () => {
    await f.handle.db.update(screens).set({ lastSeenAt: ago(0) }).where(eq(screens.id, ids.vitrine));
    await beat(0, 0, 1);
    const html = await render("admin", admin);
    expect(banner(html)).toBeNull();
    expect(block(html, "kpi-Hors ligne")).toMatch(/—.*État inconnu/);
    expect(block(html, "kpi-En ligne et à jour")).toMatch(/—.*État inconnu/);
    expect(html).toContain("1 état inconnu");
  });

  it("jamais démarré : texte discret, sans alerte ; états d'après la base", async () => {
    const html = await render("admin", admin);
    expect(banner(html)).toBeNull();
    expect(block(html, "service-jamais-demarre")).toContain("n'a pas encore donné signe de vie");
    expect(block(html, "kpi-Hors ligne")).toBe("2");
  });

  it("fiche d'un client et fiche d'un écran : « État inconnu », jamais « Hors ligne »", async () => {
    await beat(12, 12);
    const at = (id: string) => ({ ...none, params: Promise.resolve({ id }) });
    for (const page of [
      async () => (await import("@/app/admin/clients/[id]/page")).default(at(f.ids.A)),
      async () => (await import("@/app/admin/ecrans/[id]/page")).default(at(ids.bar)),
    ]) {
      const html = await render("admin", page);
      expect(html).toContain("État inconnu");
      expect(html).not.toContain("Hors ligne");
      expect(heartbeatReads()).toBe(1);
    }
  });

  it("en anglais aussi", async () => {
    await f.handle.db.update(users).set({ locale: "en" }).where(eq(users.id, f.ids.admin));
    await beat(12, 12);
    expect(banner(await render("admin", admin))![0]).toContain("The background program hasn't responded for 12 minutes.");
  });
});
