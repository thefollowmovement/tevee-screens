// T111 QA tour 2 — `withoutFinalPeriod` et « Dernier essai échoué : {error}. »
// (FR et EN) : jamais deux points de suite, points de suspension gardés,
// raison vide ou réduite à un point sans texte cassé.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { translateAdmin as translate } from "@/i18n/admin";

vi.mock("../gestion-actions", () => ({ renvoyerInvitation: async () => ({ status: "idle" }) }));

const { UserInvitations, withoutFinalPeriod } = await import("./invitations");

function line(error: string, locale: "fr" | "en", stale = true) {
  const html = renderToStaticMarkup(
    <UserInvitations
      clientId="c1"
      user={{ id: "u1", name: "Inès" }}
      invitations={[{ id: "i1", state: "en_attente", createdAt: "2026-10-25T00:30:00.000Z", error, stale }]}
      canResend={false}
      staleMinutes={15}
      locale={locale}
    />,
  );
  const m = /data-testid="invitation-essai-rate"[^>]*>([^<]*)</.exec(html);
  return m ? m[1]!.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&") : null;
}

describe("T111 QA2 — withoutFinalPeriod", () => {
  it.each([
    ["x.", "x"],
    ["x..", "x.."],
    ["x...", "x..."],
    ["x\u2026", "x\u2026"],
    ["x. ", "x"],
    ["x.  \n", "x"],
    ["x.\u00a0", "x"],
    ["x", "x"],
    ["x ", "x"],
    ["", ""],
    [".", ""],
    [" .", ""],
    ["a. b.", "a. b"],
    ["v1.2", "v1.2"],
    ["550 5.1.1 User unknown.", "550 5.1.1 User unknown"],
    ["Délai dépassé (30 s).", "Délai dépassé (30 s)"],
    ["Fin ?", "Fin ?"],
    ["Fin !", "Fin !"],
  ])("%j → %j", (input, expected) => {
    expect(withoutFinalPeriod(input)).toBe(expected);
  });

  it("n'enlève jamais plus d'un caractère de texte (seul le point final et les blancs qui le suivent)", () => {
    for (const s of ["abc.", "abc. ", "abc", "a..", "..."]) {
      const out = withoutFinalPeriod(s);
      expect(s.startsWith(out)).toBe(true);
      expect(s.trimEnd().length - out.length).toBeLessThanOrEqual(1);
    }
  });
});

describe("T111 QA2 — ligne « Dernier essai échoué » (FR, EN)", () => {
  it.each(["fr", "en"] as const)("%s : aucune raison ne donne « .. » sauf des points de suspension voulus", (locale) => {
    const prefix = translate(locale, "admin.invitation.lastError", { error: "" }).replace(/\.$/, "");
    for (const [error, shownError] of [
      ["Refusé.", "Refusé."],
      ["Refusé. ", "Refusé."],
      ["Refusé", "Refusé."],
      ["Refusé\u2026", "Refusé\u2026."],
      ["550 5.1.1 User unknown.", "550 5.1.1 User unknown."],
    ] as const) {
      expect(line(error, locale)).toBe(`${prefix}${shownError}`);
    }
    // « x.. » / « x... » d'origine : les points de suspension restent, + le point du texte.
    expect(line("x...", locale)).toBe(`${prefix}x....`);
  });

  it.each(["fr", "en"] as const)("%s : raison réduite à « . » → pas de « : . . », juste la phrase sans raison", (locale) => {
    const text = line(".", locale);
    expect(text).not.toBeNull();
    expect(text).not.toContain("..");
    expect(text).toBe(translate(locale, "admin.invitation.lastError", { error: "" }));
  });

  // T160 : la raison perd aussi son point final devant « ; nouvel essai prévu. ».
  it.each(["fr", "en"] as const)("%s : essai pas encore en retard → « nouvel essai prévu », raison sans son point final (T160)", (locale) => {
    expect(line("Refusé.", locale, false)).toBe(translate(locale, "admin.invitation.retryError", { error: "Refusé" }));
    expect(line("Refusé.", locale, false)).not.toMatch(/\.\s*;/);
  });

  it("raison vide : pas de ligne d'essai raté (rien à afficher)", () => {
    expect(line("", "fr")).toBeNull();
  });
});
