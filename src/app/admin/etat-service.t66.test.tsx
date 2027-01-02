// T66 : e-mails d'alerte, e-mail d'essai et place libre sur /admin. Vraies
// pages et vraie action (session better-auth → garde → base) ; seuls `next/*`
// sont simulés.
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { AccessDeniedError, createDataAccess } from "@/server/auth";
import { createAuthFixture, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { auditLog, serviceHeartbeat, serviceState, users } from "@/server/db/schema";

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
const GB = 1024 ** 3;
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
  await f.handle.db.delete(serviceState);
  await f.handle.db.delete(serviceHeartbeat);
  await f.handle.db.delete(auditLog).where(eq(auditLog.action, "email.test"));
  await f.handle.db.update(users).set({ locale: "fr" });
});

async function setup(patch: Partial<typeof serviceState.$inferInsert> | null, lastRun = 0) {
  await f.handle.db.insert(serviceHeartbeat).values({ id: 1, lastRunAt: ago(lastRun), lastSyncOkAt: ago(lastRun) });
  if (patch) await f.handle.db.insert(serviceState).values({ id: 1, emailEnabled: true, ...patch });
}

async function section(): Promise<{ html: string; text: string; button: string | undefined }> {
  const Page = (await import("./page")).default;
  const all = renderToStaticMarkup((await Page({ searchParams: Promise.resolve({}) } as never)) as ReactElement);
  const html = /<section[^>]*data-testid="etat-service"[\s\S]*?<\/section>/.exec(all)![0];
  const text = html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/[^\S\u00a0]+/g, " ");
  return { html, text, button: /<button[^>]*>/.exec(html)?.[0] };
}
const press = async () => (await import("./actions")).envoyerEmailEssai();

describe("/admin : e-mails d'alerte", () => {
  it("worker jamais démarré, puis silencieux : jamais « actifs », pas de bouton", async () => {
    let s = await section();
    expect(s.text).toContain("état inconnu, le programme de fond n'a pas encore tourné");
    expect(s.text).toContain("Place libre sur le disque\u00a0: inconnue");
    expect(s.button).toBeUndefined();
    await setup({}, 11);
    s = await section();
    expect(s.text).toContain("état inconnu, le programme de fond ne répond plus");
    expect(s.text).not.toContain("actifs");
    expect(s.button).toBeUndefined();
    expect((await press()).message).toMatch(/ne répond pas/);
  });

  it("actifs, avec ou sans dernier envoi ; place libre ; en anglais aussi", async () => {
    await setup({ diskFreeBytes: 42.5 * GB, diskCheckedAt: ago(4) });
    let s = await section();
    expect(s.text).toContain("E-mails d'alerte\u00a0: actifs, aucun envoyé pour l'instant.");
    expect(s.text).toContain("Place libre sur le disque\u00a0: 42 Go.");
    expect(s.button).not.toContain(`disabled=""`);
    // Heure répétée d'octobre : été ou hiver précisé.
    await f.handle.db.update(serviceState).set({ emailLastOkAt: new Date("2026-10-25T00:30:00Z"), diskLowSince: ago(4) });
    s = await section();
    expect(s.text).toMatch(/dernier envoi réussi le 25\/10\/2026 02:30 \( ?heure d'été, heure de Paris\)/);
    expect(s.text).toContain("42 Go, c'est peu.");
    await f.handle.db.update(users).set({ locale: "en" });
    s = await section();
    expect(s.text).toContain("Alert emails: on, last successful sending on");
    expect(s.text).toContain("Free disk space: 42 GB");
  });

  it("éteints : quoi faire, raison repliée, pas de bouton, action refusée", async () => {
    await setup({ emailEnabled: false, emailDisabledReason: "ALERT_EMAIL_TO manquant(s)" });
    const s = await section();
    expect(s.text).toContain("E-mails d'alerte\u00a0: éteints. Pour les recevoir");
    expect(s.html).toMatch(/<details[\s\S]*ALERT_EMAIL_TO manquant/);
    expect(s.button).toBeUndefined();
    expect((await press()).message).toMatch(/éteints/);
    expect((await f.handle.db.select().from(serviceState))[0]!.emailTestStatus).toBeNull();
  });

  it("en échec : avertissement écrit, détail replié et échappé", async () => {
    await setup({ emailFailingSince: new Date("2026-12-17T05:12:00Z"), emailLastError: "Error: 535 <b>refus</b> de ***" });
    const s = await section();
    expect(s.html).toMatch(/role="alert"[^>]*data-testid="etat-emails"/);
    expect(s.text).toMatch(/Attention\u00a0: e-mails d'alerte en échec depuis le 17\/12\/2026 06:12 \( ?heure de Paris\)/);
    expect(s.html).toMatch(/<details[\s\S]*&lt;b&gt;refus/);
    expect(s.html).not.toMatch(/<details[^>]*open/);
  });
});

describe("/admin : e-mail d'essai", () => {
  it("demandé → en attente (bouton inactif), second appui sans effet, une ligne au journal d'audit", async () => {
    await setup({});
    expect(await press()).toEqual({ message: null });
    expect(await press()).toEqual({ message: null });
    const s = await section();
    expect(s.text).toContain("E-mail d'essai en attente d'envoi");
    expect(s.button).toContain(`disabled=""`);
    expect(await f.handle.db.select().from(auditLog).where(eq(auditLog.action, "email.test"))).toHaveLength(1);
  });

  it("parti, raté (détail replié), expiré, interrompu ; un par minute", async () => {
    const requested = { emailTestId: "x", emailTestRequestedAt: ago(0.5), emailTestFinishedAt: ago(0.4) };
    await setup({ ...requested, emailTestStatus: "sent" });
    let s = await section();
    expect(s.text).toMatch(/E-mail d'essai parti à \d\d:\d\d .*regardez votre boîte, et les indésirables/);
    expect(s.button).not.toContain(`disabled=""`);
    expect((await press()).message).toMatch(/Un essai par minute/);
    const set = (patch: Partial<typeof serviceState.$inferInsert>) => f.handle.db.update(serviceState).set(patch);
    await set({ emailTestStatus: "failed", emailTestError: "ECONNREFUSED" });
    s = await section();
    expect(s.text).toContain("L'e-mail d'essai n'est pas parti");
    expect(s.html).toMatch(/<details[\s\S]*ECONNREFUSED/);
    await set({ emailTestStatus: "pending", emailTestRequestedAt: ago(11), emailTestFinishedAt: null });
    s = await section();
    expect(s.text).toContain("Il ne partira plus.");
    await set({ emailTestStatus: "sending", emailTestRequestedAt: ago(13) });
    expect((await section()).text).toContain("on ne sait pas s'il est parti");
    expect(await press()).toEqual({ message: null });
  });

  it("refusé à un commerçant, à un gérant, à un admin dans un espace, sans session", async () => {
    await setup({});
    state.headers = await f.login("a");
    await expect(press()).rejects.toThrow("404");
    state.headers = new Headers();
    await expect(press()).rejects.toThrow("→ /connexion");
    const data = createDataAccess(f.handle.db).serviceState;
    const client = { userId: f.ids.userA, role: "client" as const, clientId: f.ids.A };
    const denied = [
      client,
      { ...client, restaurantIds: ["un-restaurant"] },
      { userId: f.ids.admin, role: "admin" as const, clientId: null, actingAsClientId: f.ids.A },
    ];
    for (const ctx of denied) {
      await expect(data.requestEmailTest(ctx)).rejects.toThrow(AccessDeniedError);
      await expect(data.get(ctx)).rejects.toThrow(AccessDeniedError);
    }
    expect((await f.handle.db.select().from(serviceState))[0]!.emailTestStatus).toBeNull();
  });
});

describe("T73 : résultat de l'essai", () => {
  const test = { emailTestRequestedAt: ago(1), emailTestFinishedAt: ago(1) };

  it("même erreur : écrite une seule fois ; erreur différente : les deux", async () => {
    const failed = { ...test, emailFailingSince: ago(5), emailTestStatus: "failed" as const };
    await setup({ ...failed, emailLastError: "Error: 535 refus", emailTestError: "Error: 535 refus" });
    let s = await section();
    expect(s.text).toContain("L'e-mail d'essai n'est pas parti");
    expect(s.text.match(/535 refus/g)).toHaveLength(1);
    expect(s.html.match(/<details/g)).toHaveLength(1);
    await f.handle.db.update(serviceState).set({ emailLastError: "Error: connexion refusée" });
    s = await section();
    expect(s.text).toContain("connexion refusée");
    expect(s.text.match(/535 refus/g)).toHaveLength(1);
    // Depuis, une vraie alerte est partie : le détail de l'essai raté reste lisible.
    await f.handle.db.update(serviceState).set({ emailFailingSince: null, emailLastError: null });
    expect((await section()).text.match(/535 refus/g)).toHaveLength(1);
  });

  it("parti pour une partie seulement : dit avec l'adresse refusée, en français et en anglais", async () => {
    await setup({ ...test, emailTestStatus: "sent", emailTestError: "partie@example.com" });
    const s = await section();
    expect(s.text).toContain("mais pas à tous les destinataires");
    expect(s.text).toContain("Refusé par le serveur d'e-mail pour\u00a0: partie@example.com.");
    expect(s.text).toContain("E-mails d'alerte\u00a0: actifs");
    await f.handle.db.update(users).set({ locale: "en" });
    expect((await section()).text).toContain("Refused by the email server for: partie@example.com.");
    await f.handle.db.update(serviceState).set({ emailTestError: null });
    expect((await section()).text).not.toMatch(/not to everyone|Refused/);
  });
});
