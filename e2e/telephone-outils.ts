// Outils partagés des parcours « téléphone » (T16c2, T14o) : largeur 360 px,
// défilement horizontal, taille des zones cliquables. Pas un fichier de test.
import { expect, type Page } from "@playwright/test";

export const DEMO_PASSWORD = "demo-tevee-2026";
export const WIDTH = 360;
/** Taille minimale d'une zone cliquable (CLAUDE.md : « Zones cliquables ≥ 44 px »). */
export const MIN_TARGET = 44;

/**
 * Échoue s'il y a un défilement horizontal, en listant les éléments qui
 * dépassent à droite. `soft` : l'échec est noté et le parcours continue.
 */
export async function expectNoHorizontalScroll(page: Page, step: string, { soft = false } = {}) {
  const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
  if (scrollWidth <= WIDTH) return;
  const wide = await page.evaluate((width) => {
    const out: string[] = [];
    for (const el of Array.from(document.querySelectorAll("body *"))) {
      const r = el.getBoundingClientRect();
      if (r.right > width + 0.5 && r.width > 0)
        out.push(`${el.tagName}.${el.className} → ${Math.round(r.right)} « ${(el.textContent ?? "").slice(0, 40)} »`);
    }
    return out.slice(0, 8);
  }, WIDTH);
  (soft ? expect.soft : expect)(scrollWidth, `${step} : défilement horizontal (${wide.join(" | ")})`).toBeLessThanOrEqual(WIDTH);
}

/**
 * Zones cliquables trop petites (< 44 × 44 px) dans `main` et dans le menu
 * (`aside`) : `a`, `button`, `select`, `summary`, `input`, `textarea`.
 * Règles (voir docs/decisions.md, « 2026-12-01 — T14o ») :
 * - case à cocher / bouton radio / champ fichier : on mesure sa `label`
 *   (englobante ou `for=`), qui est la vraie zone de toucher ;
 * - un élément plus petit, enveloppé dans une `label` ≥ 44 × 44 : accepté ;
 * - exceptions : lien dans une phrase de texte courant (exception « en ligne »
 *   des règles d'accessibilité : lien affiché en ligne dont le parent a au
 *   moins un nœud texte direct non vide ; le texte d'un élément frère, un
 *   `<span>` ou un `sr-only` par exemple, ne compte pas), élément caché ou invisible (`hidden`,
 *   `display: none`, `<details>` fermé, élément réservé aux lecteurs d'écran
 *   d'un pixel). Rien d'autre.
 * Renvoie une ligne lisible par élément fautif (balise, texte, taille).
 */
export async function smallTargets(page: Page): Promise<string[]> {
  return page.evaluate((min) => {
    const tolerance = 0.5;
    const big = (r: DOMRect) => r.width >= min - tolerance && r.height >= min - tolerance;
    const describe = (el: Element, r: DOMRect) => {
      const text = (el.getAttribute("aria-label") || (el as HTMLElement).innerText || el.getAttribute("value") || el.getAttribute("name") || "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 50);
      const type = el.getAttribute("type");
      return `<${el.tagName.toLowerCase()}${type ? ` type=${type}` : ""}> « ${text} » ${Math.round(r.width * 10) / 10}×${Math.round(r.height * 10) / 10}`;
    };
    const labelOf = (el: Element): HTMLLabelElement | null => {
      const wrapping = el.closest("label");
      if (wrapping) return wrapping;
      const id = el.getAttribute("id");
      return id ? document.querySelector<HTMLLabelElement>(`label[for="${CSS.escape(id)}"]`) : null;
    };
    /**
     * Lien « en ligne » : affiché en ligne, et son parent a au moins un nœud
     * texte DIRECT non vide (la phrase qui l'entoure). Tous les nœuds texte du
     * parent sont regardés (React peut couper une phrase en plusieurs nœuds) ;
     * le texte d'un élément frère ne compte pas.
     */
    const inlineInSentence = (el: Element) => {
      if (el.tagName !== "A" || getComputedStyle(el).display !== "inline") return false;
      const parent = el.parentElement;
      if (!parent) return false;
      return Array.from(parent.childNodes).some(
        (n) => n.nodeType === Node.TEXT_NODE && (n.textContent ?? "").trim().length > 0,
      );
    };
    const out: string[] = [];
    // Une seule requête : un `<aside>` placé dans `main` n'est pas mesuré deux fois.
    for (const el of Array.from(
      document.querySelectorAll(
        ":is(main, aside) :is(a[href], button, select, summary, input:not([type=hidden]), textarea)",
      ),
    )) {
      if (el.closest("[hidden]")) continue;
      if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) continue;
      const type = (el.getAttribute("type") ?? "").toLowerCase();
      const isChoice = el.tagName === "INPUT" && ["checkbox", "radio", "file"].includes(type);
      const label = labelOf(el);
      if (isChoice) {
        // La zone de toucher est la label ; sans label, on mesure l'élément lui-même.
        const target = label ?? el;
        const r = target.getBoundingClientRect();
        if (r.width === 0 && r.height === 0) continue;
        if (!big(r)) out.push(`${describe(el, r)}${label ? " (sa label)" : ""}`);
        continue;
      }
      const r = el.getBoundingClientRect();
      // Réservé aux lecteurs d'écran (sr-only) : un pixel, pas une zone à toucher.
      if (r.width <= 1 && r.height <= 1) continue;
      if (big(r)) continue;
      if (label && big(label.getBoundingClientRect())) continue;
      if (inlineInSentence(el)) continue;
      out.push(describe(el, r));
    }
    return out;
  }, MIN_TARGET);
}

/**
 * Échoue si une zone cliquable visible fait moins de 44 × 44 px (liste les
 * fautifs). `soft` : l'échec est noté et le parcours continue (toutes les pages
 * fautives apparaissent dans le même rapport).
 */
export async function expectTargetsBigEnough(page: Page, step: string, { soft = false } = {}) {
  const small = await smallTargets(page);
  const check = soft ? expect.soft : expect;
  check(small, `${step} : zones cliquables < 44 × 44 px :\n  ${small.join("\n  ")}`).toEqual([]);
}
