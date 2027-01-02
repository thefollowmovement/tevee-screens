// T160 — « Dernier essai échoué : {error} ; nouvel essai prévu. » (FR, EN) :
// la raison passe par `withoutFinalPeriod`, comme pour « Dernier essai
// échoué : {error}. » (T111). Plus jamais « x. ; nouvel essai prévu. ».
// « Raison : {error} » (invitation en échec) reste tel quel.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { translateAdmin as translate } from "@/i18n/admin";
import type { InvitationLine } from "./invitations";

vi.mock("../gestion-actions", () => ({ renvoyerInvitation: async () => ({ status: "idle" }) }));

const { UserInvitations } = await import("./invitations");

const unescape = (html: string) => html.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");

function shown(invitation: Omit<InvitationLine, "id" | "createdAt">, locale: "fr" | "en", testId?: string) {
  const html = renderToStaticMarkup(
    <UserInvitations
      clientId="c1"
      user={{ id: "u1", name: "Inès" }}
      invitations={[{ id: "i1", createdAt: "2026-03-29T00:30:00.000Z", ...invitation }]}
      canResend={false}
      staleMinutes={15}
      locale={locale}
    />,
  );
  if (!testId) return unescape(html);
  const m = new RegExp(`data-testid="${testId}"[^>]*>([^<]*)<`).exec(html);
  return m ? unescape(m[1]!) : null;
}

const retry = (error: string, locale: "fr" | "en") => shown({ state: "en_attente", error, stale: false }, locale, "invitation-essai-rate");

describe("T160 — essai raté, nouvel essai prévu : pas de point avant « ; »", () => {
  it.each(["fr", "en"] as const)("%s : raison qui finit par un point → point retiré", (locale) => {
    for (const error of ["Error: 421 occupé.", "Error: 421 occupé. ", "Error: 421 occupé.\u00a0"]) {
      const text = retry(error, locale);
      expect(text).toBe(translate(locale, "admin.invitation.retryError", { error: "Error: 421 occupé" }));
      expect(text).not.toMatch(/\.\s*;/);
    }
  });

  it("texte exact en français et en anglais", () => {
    expect(retry("Refusé.", "fr")).toBe("Dernier essai échoué\u00a0: Refusé\u00a0; nouvel essai prévu.");
    expect(retry("Refused.", "en")).toBe("Last attempt failed: Refused; another attempt is scheduled.");
  });

  it.each(["fr", "en"] as const)("%s : raison sans point, ou points de suspension → inchangée", (locale) => {
    expect(retry("Error: 421 occupé", locale)).toBe(translate(locale, "admin.invitation.retryError", { error: "Error: 421 occupé" }));
    expect(retry("Texte coupé\u2026", locale)).toBe(translate(locale, "admin.invitation.retryError", { error: "Texte coupé\u2026" }));
    expect(retry("550 5.1.1 User unknown...", locale)).toBe(translate(locale, "admin.invitation.retryError", { error: "550 5.1.1 User unknown..." }));
  });

  it.each(["fr", "en"] as const)("%s : en retard (alerte) → « Dernier essai échoué : x. », toujours sans double point", (locale) => {
    const text = shown({ state: "en_attente", error: "Refusé.", stale: true }, locale, "invitation-essai-rate");
    expect(text).toBe(translate(locale, "admin.invitation.lastError", { error: "Refusé" }));
    expect(text).not.toContain("..");
  });

  it.each(["fr", "en"] as const)("%s : invitation en échec → « Raison : x. » garde la raison telle quelle", (locale) => {
    const html = shown({ state: "echec", error: "Adresse refusée.", stale: false }, locale)!;
    expect(html).toContain(translate(locale, "admin.invitation.error", { error: "Adresse refusée." }));
    expect(html).not.toContain(translate(locale, "admin.invitation.retryError", { error: "Adresse refusée" }));
  });
});
