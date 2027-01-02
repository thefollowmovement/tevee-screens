// T71 : dernière sauvegarde sur /admin. Vraie page (session better-auth →
// garde → base) ; seuls `next/*` sont simulés.
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { AccessDeniedError, createDataAccess } from "@/server/auth";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { serviceHeartbeat, serviceState, users } from "@/server/db/schema";

const state = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown }));
vi.mock("next/headers", () => ({
  headers: async () => state.headers,
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
}));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw new Error(`→ ${url}`);
  },
  notFound: () => {
    throw new Error("404");
  },
  usePathname: () => "/admin",
  useRouter: () => ({ refresh: () => undefined, push: () => undefined }),
}));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

const MIN = 60_000;
const ago = (min: number) => new Date(Date.now() - min * MIN);
let f: AuthFixture;
let adminHeaders: Headers;
beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
  adminHeaders = await f.login("admin");
});
afterAll(() => f.close());
beforeEach(async () => {
  state.headers = adminHeaders;
  await f.handle.db.update(users).set({ locale: "fr" });
  await setup(null);
});

async function setup(patch: Partial<typeof serviceState.$inferInsert> | null, lastRun = 0) {
  await f.handle.db.delete(serviceState);
  await f.handle.db.delete(serviceHeartbeat);
  if (!patch) return;
  await f.handle.db.insert(serviceHeartbeat).values({ id: 1, lastRunAt: ago(lastRun), lastSyncOkAt: ago(lastRun) });
  await f.handle.db.insert(serviceState).values({ id: 1, backupCheckedAt: ago(5), ...patch });
}

async function section(): Promise<{ html: string; text: string; alert: boolean }> {
  const Page = (await import("./page")).default;
  const all = renderToStaticMarkup((await Page({ searchParams: Promise.resolve({}) } as never)) as ReactElement);
  const html = /<section[^>]*data-testid="etat-sauvegarde"[\s\S]*?<\/section>/.exec(all)![0];
  return { html, text: html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/[^\S\u00a0]+/g, " ").trim(), alert: html.includes('role="alert"') };
}

it("récente : la date, à l'heure de Paris, discrète ; en anglais aussi", async () => {
  const last = ago(60);
  await setup({ backupStatus: "found", backupLastAt: last });
  let s = await section();
  expect(s.text).toMatch(/^Dernière sauvegarde\u00a0: \d\d\/\d\d\/\d{4} \d\d:\d\d \( ?heure de Paris\)\.$/);
  expect(s.html).toContain(`dateTime="${last.toISOString()}"`);
  expect(s.alert).toBe(false);
  await f.handle.db.update(users).set({ locale: "en" });
  s = await section();
  expect(s.text).toMatch(/^Last backup: .* \( ?Paris time\)\.$/);
});

it("non réglée, ou aucune encore : une phrase, aucun avertissement", async () => {
  await setup({ backupStatus: "off" });
  expect(await section()).toMatchObject({ text: expect.stringMatching(/^Sauvegarde automatique non réglée/), alert: false });
  await setup({ backupStatus: "none", backupMissingSince: ago(60) });
  expect(await section()).toMatchObject({ text: expect.stringMatching(/^Dernière sauvegarde\u00a0: aucune pour l'instant/), alert: false });
});

it("plus de 26 h : avertissement écrit, dès que la page le constate, sans attendre l'alerte", async () => {
  for (const patch of [
    { backupStatus: "found", backupLastAt: ago(26 * 60 + 1) },
    { backupStatus: "found", backupLastAt: new Date("2026-10-25T00:30:00Z"), backupLateSince: ago(60) },
    { backupStatus: "none", backupMissingSince: ago(27 * 60) },
    { backupStatus: "none", backupMissingSince: ago(60), backupLateSince: ago(60) },
  ] as const) {
    await setup(patch);
    const s = await section();
    expect(s.alert).toBe(true);
    expect(s.text).toMatch(/^Attention\u00a0: pas de sauvegarde depuis plus de 26 heures\..*journal « tevee-sauvegarde »/);
    expect(s.text.includes("Dernière sauvegarde connue")).toBe("backupLastAt" in patch);
  }
  await setup({ backupStatus: "found", backupLastAt: ago(26 * 60 - 1) });
  expect((await section()).alert).toBe(false);
});

it("T75a, dossier qui ne contient plus la sauvegarde connue : averti avant 26 h, et en plus du retard après ; en anglais aussi", async () => {
  await setup({ backupStatus: "none", backupLastAt: ago(60) });
  let s = await section();
  expect(s.alert).toBe(true);
  expect(s.text).toMatch(/^Attention\u00a0: il n'y a aucune sauvegarde dans le dossier.* Dernière sauvegarde connue\u00a0: .*ne contient plus cette sauvegarde\u00a0: disque débranché\u00a0\?.*vérifier que le disque/);
  await f.handle.db.update(users).set({ locale: "en" });
  expect((await section()).text).toMatch(/^Warning: there is no backup in the backup folder\. Last known backup: .*is the disk unplugged\?/);
  await f.handle.db.update(users).set({ locale: "fr" });
  await setup({ backupStatus: "none", backupLastAt: ago(27 * 60) });
  s = await section();
  expect(s.text).toMatch(/^Attention\u00a0: pas de sauvegarde depuis plus de 26 heures\. Dernière sauvegarde connue\u00a0: .*disque débranché\u00a0\?/);
});

it("T77a, que des sauvegardes datées dans le futur : l'horloge de la machine, jamais le disque ; en anglais aussi", async () => {
  for (const patch of [{ backupLastAt: ago(60) }, { backupMissingSince: ago(60) }, { backupLastAt: ago(27 * 60) }, { backupMissingSince: ago(27 * 60) }]) {
    await setup({ backupStatus: "future", ...patch });
    const s = await section();
    expect(s.alert).toBe(true);
    expect(s.text).toMatch(/^Attention\u00a0: .*datées dans le futur\u00a0: l'horloge du serveur est ou a été fausse\. À faire sur le serveur\u00a0: vérifier la date et l'heure/);
    expect(s.text).not.toMatch(/disque|aucune pour l'instant/);
    expect(s.text.includes("depuis plus de 26 heures")).toBe(Object.values(patch)[0]! < ago(26 * 60));
    expect(s.text.includes("Dernière sauvegarde connue")).toBe("backupLastAt" in patch);
  }
  await f.handle.db.update(users).set({ locale: "en" });
  expect((await section()).text).toMatch(/^Warning: .*dated in the future: the server's clock is or was wrong\. To do on the server: check the date and time/);
});

it("dossier illisible : avertissement, cause repliée et échappée, dernière sauvegarde connue", async () => {
  await setup({ backupStatus: "unreadable", backupLastAt: ago(60), backupError: "droits insuffisants pour lire /x/<b>" });
  const s = await section();
  expect(s.alert).toBe(true);
  expect(s.text).toMatch(/ne peut pas être lu\. On ne sait pas si les sauvegardes se font\. Dernière sauvegarde connue/);
  expect(s.html).toMatch(/<details[\s\S]*\/x\/&lt;b&gt;/);
});

it("worker jamais lancé, silencieux, constat trop vieux ou dans le futur : on dit qu'on ne sait pas", async () => {
  const cases: [Partial<typeof serviceState.$inferInsert> | null, number][] = [
    [null, 0],
    [{ backupStatus: null, backupCheckedAt: null }, 0],
    [{ backupStatus: "found", backupLastAt: ago(60) }, 11],
    [{ backupStatus: "found", backupLastAt: ago(60), backupCheckedAt: ago(46) }, 0],
    [{ backupStatus: "found", backupLastAt: ago(60), backupCheckedAt: ago(-9000) }, 0],
  ];
  for (const [patch, lastRun] of cases) {
    await setup(patch, lastRun);
    expect(await section()).toMatchObject({ text: expect.stringMatching(/^Dernière sauvegarde\u00a0: on ne sait pas/), alert: false });
  }
});

it("isolation : refusé à un commerçant, à un gérant et à un admin dans l'espace d'un client", async () => {
  await setup({ backupStatus: "unreadable", backupError: "/chemin/secret" });
  const data = createDataAccess(f.handle.db).serviceState;
  const client = { userId: f.ids.userA, role: "client" as const, clientId: f.ids.A };
  for (const ctx of [client, { ...client, restaurantIds: ["un-restaurant"] }, { userId: f.ids.admin, role: "admin" as const, clientId: null, actingAsClientId: f.ids.A }]) {
    await expect(data.get(ctx)).rejects.toThrow(AccessDeniedError);
  }
  state.headers = await f.login("a");
  await expect(section()).rejects.toThrow();
});
