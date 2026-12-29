// T160 (QA, tour 1) — « Dernier essai échoué : {raison} ; nouvel essai prévu. »
// (FR, EN) : raisons qui finissent par « . », « … », « ... », « ? », « ! »,
// blancs, retours à la ligne ; raison vide (rien n'est affiché) ; « Raison : x. »
// (invitation en échec) inchangé ; alerte de retard inchangée.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { translateAdmin as translate } from "@/i18n/admin";
import type { InvitationLine } from "./invitations";

vi.mock("../gestion-actions", () => ({ renvoyerInvitation: async () => ({ status: "idle" }) }));

const { UserInvitations } = await import("./invitations");

const unescape = (html: string) => html.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

function html(invitation: Omit<InvitationLine, "id" | "createdAt">, locale: "fr" | "en") {
  return renderToStaticMarkup(
    <UserInvitations
      clientId="c1"
      user={{ id: "u1", name: "Inès" }}
      invitations={[{ id: "i1", createdAt: "2026-10-25T01:30:00.000Z", ...invitation }]}
      canResend={false}
      staleMinutes={15}
      locale={locale}
    />,
  );
}
function line(invitation: Omit<InvitationLine, "id" | "createdAt">, locale: "fr" | "en", testId = "invitation-essai-rate") {
  const m = new RegExp(`data-testid="${testId}"[^>]*>([^<]*)<`).exec(html(invitation, locale));
  return m ? unescape(m[1]!) : null;
}
const retry = (error: string, locale: "fr" | "en") => line({ state: "en_attente", error, stale: false }, locale);

describe("T160 QA — nouvel essai prévu : jamais « . ; »", () => {
  it.each(["fr", "en"] as const)("%s : point final retiré, quels que soient les blancs qui suivent", (locale) => {
    for (const error of ["Refusé.", "Refusé. ", "Refusé.\n", "Refusé.\r\n", "Refusé.\t ", "Refusé.\u00a0\u00a0", "Refusé .", "421 4.7.0 Try again later."]) {
      const text = retry(error, locale)!;
      expect(text, JSON.stringify(error)).not.toMatch(/\.[\s\u00a0]*;/);
      expect(text, JSON.stringify(error)).not.toMatch(/\s\u00a0;|\s\s;|\n/);
    }
    expect(retry("421 4.7.0 Try again later.", locale)).toBe(translate(locale, "admin.invitation.retryError", { error: "421 4.7.0 Try again later" }));
  });

  it.each(["fr", "en"] as const)("%s : « … », « ... », « ? », « ! » gardés tels quels", (locale) => {
    for (const error of ["Coupé…", "Coupé...", "Pourquoi ?", "Refus !", "Adresse a.b", "v1.2.3"]) {
      expect(retry(error, locale), error).toBe(translate(locale, "admin.invitation.retryError", { error }));
    }
  });

  it.each(["fr", "en"] as const)("%s : points internes gardés, seul le dernier point part", (locale) => {
    expect(retry("550 5.1.1 a.b@c.d unknown.", locale)).toBe(translate(locale, "admin.invitation.retryError", { error: "550 5.1.1 a.b@c.d unknown" }));
  });

  it.each(["fr", "en"] as const)("%s : raison vide → aucune ligne d'essai raté (ni « nouvel essai prévu »)", (locale) => {
    expect(line({ state: "en_attente", error: "", stale: false }, locale)).toBeNull();
    expect(line({ state: "en_attente", error: null, stale: false }, locale)).toBeNull();
    expect(html({ state: "en_attente", error: "", stale: false }, locale)).not.toContain(translate(locale, "admin.invitation.retryError", { error: "" }).slice(-12));
  });

  it.each(["fr", "en"] as const)("%s : même raison, en retard → « Dernier essai échoué : x. » + alerte de retard", (locale) => {
    expect(line({ state: "en_attente", error: "Refusé.\n", stale: true }, locale)).toBe(translate(locale, "admin.invitation.lastError", { error: "Refusé" }));
    expect(line({ state: "en_attente", error: "Refusé.", stale: true }, locale, "invitation-en-attente-longue")).toBe(
      translate(locale, "admin.invitation.retryOverdue", { minutes: "15" }),
    );
  });

  it.each(["fr", "en"] as const)("%s : invitation en échec → « Raison : x. » garde le point, pas de « nouvel essai prévu »", (locale) => {
    for (const error of ["Adresse refusée.", "Coupé…", "Pourquoi ?"]) {
      const out = unescape(html({ state: "echec", error, stale: false }, locale));
      expect(out).toContain(translate(locale, "admin.invitation.error", { error }));
      expect(out).not.toContain("invitation-essai-rate");
    }
  });

  it.each(["fr", "en"] as const)("%s : raison avec balises ou « {error} » : affichée comme texte, pas interprétée", (locale) => {
    const text = retry("<b>x</b> {error}.", locale);
    expect(text).toBe(translate(locale, "admin.invitation.retryError", { error: "<b>x</b> {error}" }));
    expect(html({ state: "en_attente", error: "<b>x</b>.", stale: false }, locale)).not.toContain("<b>");
  });
});
