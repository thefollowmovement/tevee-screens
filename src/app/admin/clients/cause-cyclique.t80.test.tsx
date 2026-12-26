// @vitest-environment jsdom
// T80 — `isNavigation` (bouton « Désactiver ») : une erreur dont la cause
// pointe sur elle-même, ou forme une boucle, ne bloque plus la page (boucle sans
// fin avant T80). La réponse ne change pas pour le reste : une redirection de
// Next, elle-même ou en cause (même dans une boucle), reste une navigation.
import { redirect } from "next/navigation";
import { describe, expect, it } from "vitest";
import { isNavigation } from "../../navigation-error";

/** Erreur de redirection, telle que Next la lève. */
function redirection(): unknown {
  try {
    redirect("/admin/clients/c-comptoir?ok=utilisateur-desactive");
  } catch (error) {
    return error;
  }
  throw new Error("redirect() aurait dû lever une erreur");
}

describe("T80 — isNavigation, causes en boucle", () => {
  it("cause qui pointe sur l'erreur elle-même : pas une navigation, réponse immédiate", () => {
    const error = new Error("réseau coupé");
    error.cause = error;
    expect(isNavigation(error)).toBe(false);
  });

  it("boucle de deux et de trois erreurs : pas une navigation", () => {
    const a = new Error("a");
    const b = new Error("b", { cause: a });
    a.cause = b;
    expect(isNavigation(a)).toBe(false);
    const c = new Error("c");
    const d = new Error("d", { cause: c });
    const e = new Error("e", { cause: d });
    c.cause = e;
    expect(isNavigation(e)).toBe(false);
  });

  it("redirection dans une boucle de causes : reste une navigation", () => {
    const outer = new Error("enveloppe");
    const nav = redirection() as Error;
    outer.cause = nav;
    const back = new Error("retour", { cause: outer });
    // La redirection est en cause de l'enveloppe ; la boucle repasse par elle.
    Object.defineProperty(nav, "cause", { value: back, configurable: true });
    expect(isNavigation(outer)).toBe(true);
  });

  it("comme avant : redirection seule ou en cause → navigation ; erreur ordinaire ou valeur quelconque → non", () => {
    expect(isNavigation(redirection())).toBe(true);
    expect(isNavigation(new Error("enveloppe", { cause: redirection() }))).toBe(true);
    expect(isNavigation(new Error("a", { cause: new Error("b", { cause: redirection() }) }))).toBe(true);
    expect(isNavigation(new Error("réseau coupé"))).toBe(false);
    expect(isNavigation(new Error("a", { cause: "texte" }))).toBe(false);
    expect(isNavigation("texte")).toBe(false);
    expect(isNavigation(undefined)).toBe(false);
    expect(isNavigation(null)).toBe(false);
  });
});
