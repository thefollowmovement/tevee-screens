// QA T203 — l'aide `exactText` de `langue.t16c1.test.tsx` (texte rendu SANS
// normaliser les espaces), utilisée après `decode` pour contrôler les insécables
// de la page « Écarts avec Xibo ». Les deux aides ne sont pas exportées (fichier
// de test) : elles sont recopiées ici et un test vérifie que la copie est mot pour
// mot celle du fichier d'origine (si elle change, ce test le dit).
// Cas : balises imbriquées, fins de blocs, scripts (une ligne, plusieurs lignes,
// attributs), U+00A0 et U+202F gardés, blancs ordinaires regroupés, entité
// `&nbsp;` (écrite dans le JSX, ou brute dans le HTML), séparateurs de React
// entre nœuds de texte (`<!-- -->`, absents de `renderToStaticMarkup`).
import { readFileSync } from "node:fs";
import path from "node:path";
import { renderToStaticMarkup, renderToString } from "react-dom/server";
import { describe, expect, it } from "vitest";

const NB = "\u00a0";
const NNB = "\u202f";

// --- Copies exactes de `langue.t16c1.test.tsx` -------------------------------------
const decode = (s: string) =>
  s
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&");
const exactText = (html: string) =>
  html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, " ")
    .replace(/<\/?(time|a|strong|span|code)\b[^>]*>/g, "")
    .replace(/<[^>]+>/g, " ")
    .replace(/[ \t\r\n]+/g, " ");
// ----------------------------------------------------------------------------------

const SOURCE = readFileSync(path.join(process.cwd(), "src/app/admin/langue.t16c1.test.tsx"), "utf8");
const OWN = readFileSync(path.join(process.cwd(), "src/app/admin/exact-text.t203.qa.test.tsx"), "utf8");

/** Texte de la déclaration `const <name> = … ;` (jusqu'au premier `;` en fin de ligne). */
function declaration(file: string, name: string): string {
  const start = file.indexOf(`const ${name} = (`);
  expect(start, name).toBeGreaterThanOrEqual(0);
  const end = file.indexOf(";\n", start);
  return file.slice(start, end + 1);
}

/** Comme `render` + `exactText` du fichier d'origine. */
const shown = (html: string) => exactText(decode(html));

describe("QA T203 — exactText : copie fidèle", () => {
  it("decode et exactText sont ceux de langue.t16c1.test.tsx, mot pour mot", () => {
    for (const name of ["decode", "exactText"]) expect(declaration(OWN, name), name).toBe(declaration(SOURCE, name));
  });
});

describe("QA T203 — exactText : balises", () => {
  it("balises de texte imbriquées retirées sans espace, l'insécable d'après reste collée", () => {
    const html = `<p>Revérifié à <time datetime="x"><strong><span class="a">10:30</span></strong></time>${NB}: 1 écart.</p>`;
    expect(shown(html)).toBe(` Revérifié à 10:30${NB}: 1 écart. `);
  });

  it("lien et code imbriqués dans une phrase", () => {
    const html = `<li>Le média <a href="/m?x=1&amp;y=2"><code>«${NB}Promo${NB}»</code></a>${NB}: absent</li>`;
    expect(shown(html)).toBe(` Le média «${NB}Promo${NB}»${NB}: absent `);
  });

  it("fin de bloc = une espace (jamais de mots collés) ; espace ordinaire devant « : » alors visible", () => {
    expect(shown("<dl><dt>Client</dt><dd>Le Comptoir</dd></dl>")).toBe(" Client Le Comptoir ");
    // Un « : » dans un autre bloc que le mot d'avant : vu comme « Client : » (le contrôle reste sévère).
    expect(shown("<div>Client</div><div>: Le Comptoir</div>")).toMatch(/ [:;?!]/);
  });

  it("balise inconnue commençant comme une balise de texte (abbr, article, spanx) : traitée comme un bloc", () => {
    expect(shown("<p>a<abbr>b</abbr>c</p>")).toBe(" a b c ");
    expect(shown("<article>a</article><article>b</article>")).toBe(" a b ");
  });

  it("span de lecteur d'écran dans un bouton : texte gardé, avec son insécable", () => {
    const html = `<button type="submit">Revérifier<span class="sr-only">${NB}: Vitrine</span></button>`;
    expect(shown(html)).toBe(` Revérifier${NB}: Vitrine `);
  });
});

describe("QA T203 — exactText : scripts", () => {
  it("script en ligne retiré (attributs, plusieurs lignes, « : » précédé d'une espace dedans)", () => {
    const html = `<p>Aucun écart${NB}: ok</p><script nonce="n" id="x">\nself.a = { b : 1 } ;\nif (x ? y : z) {}\n</script><p>fin</p>`;
    const text = shown(html);
    expect(text).toBe(` Aucun écart${NB}: ok fin `);
    expect(text).not.toMatch(/ [:;?!]/);
  });

  it("deux scripts : le texte entre les deux est gardé (retrait non gourmand)", () => {
    expect(shown("<script>a</script><p>milieu</p><script>b</script>")).toBe(" milieu ");
  });
});

describe("QA T203 — exactText : espaces", () => {
  it("U+00A0 et U+202F jamais transformées ni regroupées ; blancs ordinaires regroupés", () => {
    expect(shown(`<p>a \t\n ${NB}${NB} b${NNB}!</p>`)).toBe(` a ${NB}${NB} b${NNB}! `);
  });

  it("espace ordinaire devant « ; ? ! » détectée, insécable et fine acceptées", () => {
    for (const p of [":", ";", "?", "!"]) {
      expect(shown(`<p>x ${p}</p>`)).toMatch(/ [:;?!]/);
      expect(shown(`<p>x${NB}${p}</p>`)).not.toMatch(/ [:;?!]/);
      expect(shown(`<p>x${NNB}${p}</p>`)).not.toMatch(/ [:;?!]/);
    }
  });
});

describe("QA T203 — exactText : rendu React et entités", () => {
  it("`&nbsp;` écrit dans le JSX : React rend le caractère U+00A0 (pas l'entité), gardé par exactText", () => {
    const html = renderToStaticMarkup(
      <p>
        Client&nbsp;: <strong>Le Comptoir</strong>
      </p>,
    );
    expect(html).not.toContain("&nbsp;");
    expect(shown(html)).toBe(` Client${NB}: Le Comptoir `);
  });

  it("texte avec U+00A0 passé en valeur : idem", () => {
    const html = renderToStaticMarkup(<p>{`Revérifié à 10:30${NB}: aucun écart.`}</p>);
    expect(shown(html)).toBe(` Revérifié à 10:30${NB}: aucun écart. `);
  });

  it("nœuds de texte voisins : renderToStaticMarkup ne met aucun séparateur, le texte reste exact", () => {
    const time = "10:30";
    const html = renderToStaticMarkup(
      <p>
        {"Revérifié à "}
        {time}
        {`${NB}: 1 écart toujours présent.`}
      </p>,
    );
    expect(html).not.toContain("<!--");
    expect(shown(html)).toBe(` Revérifié à 10:30${NB}: 1 écart toujours présent. `);
  });

  it("limite connue : avec renderToString, les séparateurs `<!-- -->` deviennent des espaces (contrôle plus sévère, jamais plus laxiste)", () => {
    const time = "10:30";
    const html = renderToString(
      <p>
        {"Client"}
        {`${NB}: `}
        {time}
      </p>,
    );
    expect(html).toContain("<!-- -->");
    const text = shown(html);
    // Une espace ordinaire apparaît devant l'insécable : `toContain("Client\u00a0:")` échouerait.
    expect(text).toContain(`Client ${NB}:`);
    expect(text).not.toContain(`Client${NB}:`);
  });

  it("limite connue : une entité `&nbsp;` brute dans le HTML devient une espace ordinaire (decode) — contrôle plus sévère", () => {
    const text = shown("<p>Client&nbsp;: Le Comptoir</p>");
    expect(text).toBe(" Client : Le Comptoir ");
    expect(text).toMatch(/ [:;?!]/);
  });

  it("entités échappées par React (&amp; &quot; &#x27;) rendues en clair", () => {
    const html = renderToStaticMarkup(<p>{`L'écran « A & B » "x"`}</p>);
    expect(shown(html)).toBe(` L'écran « A & B » "x" `);
  });

  it("limite connue : un « <mot> » écrit dans le texte (échappé par React) est décodé puis retiré comme une balise", () => {
    const html = renderToStaticMarkup(<p>{"Nom <test> fin"}</p>);
    expect(html).toContain("&lt;test&gt;");
    expect(shown(html)).toBe(" Nom fin ");
  });
});
