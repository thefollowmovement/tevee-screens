// QA T151a, tour 2 : la ligne « user.email_change » sur la page Journal,
// écrite par un vrai changement d'adresse, avec son libellé FR et EN (dans la
// liste des lignes et dans le filtre), ses détails (ancienne → nouvelle
// adresse) et rien de secret. Un compte client n'y a pas accès.
import { eq } from "drizzle-orm";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createAuthFixture, EMAILS, type AuthFixture } from "@/server/auth/auth-test-helpers";
import { createEmailChangeService } from "@/server/auth/email-change";
import { LoginRateLimiter } from "@/server/auth/login-rate-limit";
import { readPasswordHash } from "@/server/auth/password-storage";
import { auditLog, sessions, users } from "@/server/db/schema";
import { auditActionLabel } from "./journal/labels";

const state = vi.hoisted(() => ({ headers: new Headers(), handle: undefined as unknown }));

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
  usePathname: () => "/admin/journal",
}));
vi.mock("@/server/db/unsafe-system", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/db/unsafe-system")>()),
  getSystemDatabase: () => state.handle,
}));

let f: AuthFixture;
beforeAll(async () => {
  f = await createAuthFixture();
  state.handle = f.handle;
  await f.handle.db.delete(auditLog);
  const service = createEmailChangeService({
    db: f.handle.db,
    auth: f.auth,
    secret: "secret-de-test-qa-journal-t151a-0123456789abcdef",
    passwordLimiter: new LoginRateLimiter(),
  });
  await service.changeEmail(
    { userId: f.ids.admin, role: "admin", clientId: null },
    { userId: f.ids.userA, email: "Nouvelle.Adresse@Comptoir.Example.com" },
  );
});
afterAll(() => f?.close());
beforeEach(async () => {
  await f.handle.db.delete(sessions);
});

async function page(params: Record<string, string> = {}): Promise<string> {
  const { default: Page } = await import("./journal/page");
  return renderToStaticMarkup((await Page({ params: Promise.resolve({}), searchParams: Promise.resolve(params) } as never)) as ReactElement);
}
async function adminIn(locale: "fr" | "en") {
  await f.handle.db.update(users).set({ locale }).where(eq(users.id, f.ids.admin));
  state.headers = await f.login("admin");
}

describe("QA T151a tour 2 — journal : adresse e-mail changée", () => {
  it("libellés FR et EN (pas le code seul)", () => {
    expect(auditActionLabel("user.email_change", "fr")).toBe("Adresse e-mail changée");
    expect(auditActionLabel("user.email_change", "en")).toBe("Email address changed");
  });

  it.each([
    ["fr", "Adresse e-mail changée"],
    ["en", "Email address changed"],
  ] as const)("page en %s : ligne et filtre avec le libellé, ancienne et nouvelle adresse, aucun secret", async (locale, label) => {
    await adminIn(locale);
    const html = await page();
    // Ligne + option du filtre.
    expect(html.split(label).length - 1).toBeGreaterThanOrEqual(2);
    expect(html).toContain("user.email_change");
    expect(html).toContain("nouvelle.adresse@comptoir.example.com");
    expect(html).toContain(EMAILS.a);
    const hash = (await readPasswordHash(f.handle.db, f.ids.userA))!;
    expect(html).not.toContain(hash);
    expect(html).not.toMatch(/\$argon|\$2[aby]\$|scrypt/i);
  });

  it("filtre sur l'action : seule cette ligne", async () => {
    await adminIn("fr");
    const html = await page({ action: "user.email_change" });
    expect(html).toContain("nouvelle.adresse@comptoir.example.com");
    expect(html).toContain("1 ligne");
    expect(html).not.toContain("2 lignes");
  });

  it("un compte client : pas de page journal", async () => {
    state.headers = await f.login("b");
    await expect(page()).rejects.toThrow(/404|redirect/);
  });
});
