// QA T14zc : `redactSmtpSecrets`, cas limites du masquage par union des
// plages. Chevauchements multiples et imbriqués, utilisateur contenu dans le
// mot de passe, base64 qui chevauche une forme JSON, secrets très courts,
// texte très long, idempotence, et propriété vérifiée contre un oracle simple
// (caractère par caractère) sur des textes tirés au hasard (suite
// reproductible). Adresses example.com uniquement ; caractères spéciaux en
// échappements.
import { describe, expect, it } from "vitest";
import { redactSmtpSecrets } from "./email-config";

const smtpUrl = (user: string, password: string) =>
  `smtps://${encodeURIComponent(user)}:${encodeURIComponent(password)}@smtp.example.com:465`;
const json = (text: string) => JSON.stringify(text).slice(1, -1);
const b64 = (text: string) => Buffer.from(text).toString("base64");

/** Formes attendues (spécification T14n/T14zb/T14zc), écrites indépendamment du code. */
function expectedForms(user: string, password: string): string[] {
  const url = smtpUrl(user, password);
  const base = new Set<string>([url, user, password, encodeURIComponent(user), encodeURIComponent(password)]);
  const all = new Set<string>(base);
  for (const s of base) {
    let cur = s;
    for (let i = 0; i < 3; i++) {
      cur = json(cur);
      all.add(cur);
    }
  }
  all.add(b64(`\u0000${user}\u0000${password}`));
  all.add(b64(password));
  return [...all].filter((s) => s.length >= 3);
}

/**
 * Vue de recherche de T144, écrite à part : toute suite d'espaces et
 * d'échappements `\n`, `\r`, `\t` devient une espace ; `\\` est lu d'abord.
 * Chaque caractère de la vue garde sa plage `[start, end)` du texte.
 */
function searchViewOracle(text: string): { c: string; start: number; end: number }[] {
  const spaceAt = (k: number) => (/\s/.test(text[k] ?? "x") ? 1 : text[k] === "\\" && "nrt".includes(text[k + 1] ?? "x") ? 2 : 0);
  const out: { c: string; start: number; end: number }[] = [];
  let i = 0;
  while (i < text.length) {
    if (text.startsWith("\\\\", i)) {
      out.push({ c: "\\", start: i, end: i + 1 }, { c: "\\", start: i + 1, end: i + 2 });
      i += 2;
    } else if (spaceAt(i) > 0) {
      const start = i;
      while (i < text.length && spaceAt(i) > 0) i += spaceAt(i);
      out.push({ c: " ", start, end: i });
    } else {
      out.push({ c: text[i]!, start: i, end: i + 1 });
      i += 1;
    }
  }
  return out;
}

/**
 * Oracle : chaque caractère couvert par une occurrence d'une forme est masqué ;
 * chaque suite masquée devient `***`. T144 : aussi chaque occurrence de la vue
 * d'une forme dans la vue du texte (sans les espaces de bord de la forme).
 */
function oracle(text: string, forms: string[]): string {
  const covered = new Array<boolean>(text.length).fill(false);
  for (const f of forms) {
    for (let i = 0; i + f.length <= text.length; i++) {
      if (text.startsWith(f, i)) for (let k = i; k < i + f.length; k++) covered[k] = true;
    }
  }
  const view = searchViewOracle(text);
  const viewText = view.map((v) => v.c).join("");
  for (const f of forms) {
    const vf = searchViewOracle(f).map((v) => v.c).join("");
    if (vf.length < 3) continue;
    const lead = vf.startsWith(" ") ? 1 : 0;
    const trail = vf.endsWith(" ") ? 1 : 0;
    for (let i = 0; i + vf.length <= viewText.length; i++) {
      if (!viewText.startsWith(vf, i)) continue;
      for (let k = view[i + lead]!.start; k < view[i + vf.length - 1 - trail]!.end; k++) covered[k] = true;
    }
  }
  // Deux plages qui se touchent forment un seul `***` (décision T14zc).
  let out = "";
  for (let i = 0; i < text.length; i++) {
    if (!covered[i]) out += text[i];
    else if (i === 0 || !covered[i - 1]) out += "***";
  }
  return out;
}

function expectNoPiece(out: string, secret: string, min = 4) {
  for (let k = min; k <= secret.length; k++) {
    for (let i = 0; i + k <= secret.length; i++) {
      expect(out, `morceau « ${secret.slice(i, i + k)} »`).not.toContain(secret.slice(i, i + k));
    }
  }
}

describe("QA T14zc — chevauchements multiples et imbriqués", () => {
  const USER = "zoe@example.com";
  const PASSWORD = 'z"oe@example.com-pw\\z';
  const URL_ = smtpUrl(USER, PASSWORD);

  it("utilisateur contenu dans le mot de passe (préfixe, suffixe, milieu) : un seul `***`", () => {
    for (const password of [`${USER}-suite`, `debut-${USER}`, `ab${USER}cd`]) {
      const url = smtpUrl(USER, password);
      for (const text of [password, `${password}${USER}`, `${USER}${password}`, `x${password.slice(0, 3)}${password}y`]) {
        const out = redactSmtpSecrets(text, url);
        expect(out, text).toBe(oracle(text, expectedForms(USER, password)));
        expectNoPiece(out, password, 6);
      }
    }
  });

  it("mot de passe contenu dans l'utilisateur : masqué entier", () => {
    const user = "alertes-motdepasse42@example.com";
    const url = smtpUrl(user, "motdepasse42");
    expect(redactSmtpSecrets(`login ${user} refusé`, url)).toBe("login *** refusé");
  });

  it("quatre formes imbriquées (URL ⊃ utilisateur ; JSON ⊃ brut ; chaîne de chevauchements) : rien en clair", () => {
    // Brute, puis JSON et encodée qui commencent chacune sur le « z » final de la précédente.
    const text = `[${URL_}|${PASSWORD}${json(PASSWORD).slice(1)}${encodeURIComponent(PASSWORD).slice(1)}]`;
    const out = redactSmtpSecrets(text, URL_);
    expect(out).toBe(oracle(text, expectedForms(USER, PASSWORD)));
    expect(out).toBe("[***|***]");
    expectNoPiece(out, PASSWORD);
  });

  it("forme base64 qui chevauche une forme JSON de niveau 2 : rien en clair", () => {
    // Mot de passe qui finit par la première lettre de sa forme base64 et contient un guillemet.
    let password = "";
    for (const tail of "abcdefghijklmnopqrstuvwxyz") {
      const candidate = `p"w-${tail}`;
      if (b64(candidate)[0] === tail) password = candidate;
    }
    // Sinon : construction directe (la forme base64 commence toujours par « c » pour « p »).
    if (password === "") password = 'p"w-c';
    expect(b64(password)[0]).toBe(password.at(-1));
    const level2 = json(json(password));
    const text = `<${level2}${b64(password).slice(1)}>`;
    expect(text).toContain(b64(password));
    const out = redactSmtpSecrets(text, smtpUrl(USER, password));
    expect(out).toBe("<***>");
  });

  it("chevauchements en chaîne sur un texte répétitif : un seul `***` pour toute la chaîne", () => {
    const password = "abaab";
    const text = `X${"abaab".repeat(5)}aab${"ab".repeat(3)}Y`;
    const out = redactSmtpSecrets(text, smtpUrl(USER, password));
    expect(out).toBe(oracle(text, expectedForms(USER, password)));
  });

  it("plages disjointes séparées d'un seul caractère : deux `***` (le caractère reste)", () => {
    expect(redactSmtpSecrets(`${PASSWORD}-${PASSWORD}`, URL_)).toBe("***-***");
    expect(redactSmtpSecrets(`${PASSWORD} ${USER}`, URL_)).toBe("*** ***");
  });
});

describe("QA T14zc — secrets très courts", () => {
  it("utilisateur et mot de passe de moins de 3 caractères : jamais masqués seuls", () => {
    const url = smtpUrl("ab", "xy");
    expect(redactSmtpSecrets("ab xy abxy a b", url)).toBe("ab xy abxy a b");
  });

  it("utilisateur de 3 caractères : masqué", () => {
    expect(redactSmtpSecrets("user bob refusé", smtpUrl("bob", "un-long-mot-de-passe"))).toBe("user *** refusé");
  });

  it("adresse complète toujours masquée, même avec des identifiants très courts", () => {
    const url = smtpUrl("ab", "xy");
    expect(redactSmtpSecrets(`connexion à ${url} impossible`, url)).toBe("connexion à *** impossible");
  });

  it("adresse illisible (pas une URL) : seule la valeur entière est masquée, sans lever", () => {
    expect(redactSmtpSecrets("valeur pas-une-url ici", "pas-une-url")).toBe("valeur *** ici");
    expect(redactSmtpSecrets("rien", "")).toBe("rien");
  });

  it("mot de passe mal encodé (%E0%A4%A) : pas d'exception, forme brute masquée", () => {
    const url = "smtps://user-qa:mdp%E0%A4%A-qa@smtp.example.com:465";
    expect(() => redactSmtpSecrets("x", url)).not.toThrow();
    expect(redactSmtpSecrets("auth mdp%E0%A4%A-qa refusé", url)).toBe("auth *** refusé");
  });
});

describe("QA T14zc — texte très long : temps raisonnable", () => {
  const USER = "alertes-long@example.com";
  const PASSWORD = 'Lg"pw\\t14zc-42';
  const URL_ = smtpUrl(USER, PASSWORD);

  it("300 Kio avec des centaines d'occurrences de toutes les formes : < 1 s, rien en clair", () => {
    const piece = `ok ${PASSWORD} ${json(PASSWORD)} ${json(json(PASSWORD))} ${b64(PASSWORD)} ${USER} ${"x".repeat(200)}\n`;
    const text = piece.repeat(Math.ceil((300 * 1024) / piece.length));
    const t0 = performance.now();
    const out = redactSmtpSecrets(text, URL_);
    const ms = performance.now() - t0;
    expect(ms).toBeLessThan(1000);
    expectNoPiece(out.slice(0, 5000), PASSWORD, 6);
    expect(out).not.toContain(PASSWORD);
    expect(out).not.toContain(USER);
  });

  it("300 Kio sans aucun secret : < 1 s, rendu à l'identique", () => {
    const text = "Erreur SMTP 535 authentification refusée ; ".repeat(7500);
    const t0 = performance.now();
    expect(redactSmtpSecrets(text, URL_)).toBe(text);
    expect(performance.now() - t0).toBeLessThan(1000);
  });

  it("pire cas de chevauchements (texte d'une seule lettre, secret de 3 lettres) : < 1 s", () => {
    const text = "a".repeat(300 * 1024);
    const t0 = performance.now();
    expect(redactSmtpSecrets(text, smtpUrl("aaa", "aaaa"))).toBe("***");
    expect(performance.now() - t0).toBeLessThan(1000);
  });
});

describe("QA T14zc — propriété contre un oracle sur des textes tirés au hasard", () => {
  function prng(seed: number): () => number {
    let s = seed >>> 0;
    return () => {
      s = (s + 0x6d2b79f5) >>> 0;
      let t = s;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const CASES: [string, string][] = [
    ["zoe@example.com", 'z"oe@example.com-pw\\z'],
    ["ab", 'a"\\b'],
    ["alertes@example.com", "secret-pass-c"],
    ["u-qa@example.com", "\tqaé\u{1F600}\"\\"],
  ];

  it.each(CASES)("utilisateur %j, mot de passe %j : 1 500 textes, sortie = oracle, idempotente", (user, password) => {
    const forms = expectedForms(user, password);
    const url = smtpUrl(user, password);
    const pieces = [...forms, ...forms.map((f) => f.slice(1)), ...forms.map((f) => f.slice(0, -1)), "a", " ", '"', "\\", "z", "%", "*"];
    const random = prng(20261209 + password.length);
    for (let i = 0; i < 1500; i++) {
      let text = "";
      const n = Math.floor(random() * 8);
      for (let j = 0; j < n; j++) text += pieces[Math.floor(random() * pieces.length)]!;
      const out = redactSmtpSecrets(text, url);
      expect(out, JSON.stringify(text)).toBe(oracle(text, forms));
      // Aucune forme ne reste (aucune ne contient « * »).
      for (const f of forms) expect(out.includes(f), `${JSON.stringify(text)} / ${JSON.stringify(f)}`).toBe(false);
      expect(redactSmtpSecrets(out, url), JSON.stringify(text)).toBe(out);
    }
  });
});
