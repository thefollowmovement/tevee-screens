// T191 : `safeEmailError` calcule les formes du secret SMTP (et leurs vues de
// recherche) UNE fois par appel, au lieu d'une fois par masquage (environ 7).
// Preuves : (1) `prepareSmtpRedaction` appelé une seule fois par appel, sa
// fonction préparée servant à tous les masquages ; (2) `decodeURIComponent`
// (lu seulement par le calcul des formes) appelé autant de fois que pour UN
// calcul de formes. Et la fonction préparée donne exactement le résultat de
// `redactSmtpSecrets`. Faux réglage, aucune connexion ; adresses example.com.
import { afterEach, describe, expect, it, vi } from "vitest";
import * as emailConfig from "@/server/alerts/email-config";
import { prepareSmtpRedaction, readAlertEmailConfig, redactSmtpSecrets, type AlertEmailConfig } from "@/server/alerts/email-config";
import { NBSP, NNBSP } from "@/test-utils/espaces";
import { safeEmailError } from "./notify";

const USER = "alertes-t191@example.com";
const BS = "\\";
const PASSWORD = `Mot${NBSP}de passe-t191`;

/** Réglage actif (type rétréci : `smtpUrl` lisible). */
const configFor = (password: string): Extract<AlertEmailConfig, { enabled: true }> => {
  const config = readAlertEmailConfig({
    ALERT_SMTP_URL: `smtps://${encodeURIComponent(USER)}:${encodeURIComponent(password)}@smtp.example.com:465`,
    ALERT_EMAIL_TO: "equipe@example.com",
    ALERT_EMAIL_FROM: "tevee@example.com",
  });
  if (!config.enabled) throw new Error(config.reason);
  return config;
};

const config = configFor(PASSWORD);

/** Erreur qui renvoie le mot de passe autrement (espaces changées, retour à la ligne) et l'adresse entière. */
const error = () => new Error(`535 auth Mot de\npasse-t191 refusée pour ${config.smtpUrl} (${USER})`);
const EXPECTED = "Error: 535 auth *** refusée pour *** (***)";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("safeEmailError : formes du secret SMTP calculées une seule fois par appel", () => {
  it("détail attendu (témoin, sans espion)", () => {
    expect(safeEmailError(error(), config)).toBe(EXPECTED);
  });

  it("`prepareSmtpRedaction` appelé une fois par appel ; sa fonction préparée sert à tous les masquages", () => {
    const real = emailConfig.prepareSmtpRedaction;
    let masks = 0;
    const prepare = vi.spyOn(emailConfig, "prepareSmtpRedaction").mockImplementation((smtpUrl) => {
      const redact = real(smtpUrl);
      return (text) => {
        masks++;
        return redact(text);
      };
    });
    expect(safeEmailError(error(), config)).toBe(EXPECTED);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(prepare).toHaveBeenCalledWith(config.smtpUrl);
    // Environ 7 masquages par appel (3 + 3 + au moins 1 après l'échappement).
    expect(masks).toBeGreaterThanOrEqual(7);
    // Deux appels : deux préparations, pas plus.
    expect(safeEmailError(error(), config, ["lien-t191"])).toBe(EXPECTED);
    expect(prepare).toHaveBeenCalledTimes(2);
  });

  it("calcul des formes (lu par `decodeURIComponent`) : autant d'appels que pour UN calcul, quel que soit le nombre de masquages", () => {
    const decode = vi.spyOn(globalThis, "decodeURIComponent");
    prepareSmtpRedaction(config.smtpUrl);
    const once = decode.mock.calls.length;
    expect(once).toBeGreaterThan(0);
    decode.mockClear();
    // La fonction préparée ne recalcule rien.
    const redact = prepareSmtpRedaction(config.smtpUrl);
    decode.mockClear();
    for (let n = 0; n < 5; n++) redact(`auth ${PASSWORD} refusée`);
    expect(decode).not.toHaveBeenCalled();
    // `safeEmailError` : un seul calcul pour tout l'appel.
    expect(safeEmailError(error(), config)).toBe(EXPECTED);
    expect(decode.mock.calls.length).toBe(once);
  });

  it("réglage désactivé : rien n'est préparé, détail inchangé", () => {
    const prepare = vi.spyOn(emailConfig, "prepareSmtpRedaction");
    const disabled = readAlertEmailConfig({});
    expect(disabled.enabled).toBe(false);
    expect(safeEmailError(new Error(`auth ${PASSWORD} refusée`), disabled)).toBe("Error: auth Mot de passe-t191 refusée");
    expect(prepare).not.toHaveBeenCalled();
  });
});

describe("prepareSmtpRedaction : même résultat que redactSmtpSecrets", () => {
  const texts = [
    "aucun secret ici\nligne 2",
    `auth ${PASSWORD} refusée`,
    "auth Mot de passe-t191 refusée",
    "auth Mot  de passe-t191 refusée",
    `auth Mot${BS}nde${NNBSP}passe-t191 refusée`,
    `auth Mot${BS}${BS}nde passe-t191 : barre échappée, pas un retour à la ligne`,
    `adresse ${config.smtpUrl} et utilisateur ${USER}`,
    `base64 ${Buffer.from(PASSWORD).toString("base64")}`,
    `JSON ${JSON.stringify({ password: PASSWORD })}`,
    "",
  ];

  it.each(texts.map((text) => [text]))("%j", (text) => {
    const redact = prepareSmtpRedaction(config.smtpUrl);
    const expected = redactSmtpSecrets(text, config.smtpUrl);
    expect(redact(text)).toBe(expected);
    // Réutilisée : même résultat à chaque fois.
    expect(redact(text)).toBe(expected);
  });

  it("deux fonctions préparées pour deux réglages, appelées en alternance : chacune son résultat", () => {
    const other = configFor("pw ab-t191");
    const redactA = prepareSmtpRedaction(config.smtpUrl);
    const redactB = prepareSmtpRedaction(other.smtpUrl);
    for (let n = 0; n < 20; n++) {
      expect(redactA("x Mot de passe-t191 y")).toBe("x *** y");
      expect(redactB(`x pw${BS}tab-t191 y`)).toBe("x *** y");
      expect(redactB("x Mot de passe-t191 y")).toBe("x Mot de passe-t191 y");
    }
  });

  it("adresse SMTP illisible : seule la valeur entière est retirée, comme avant", () => {
    const raw = "pas une adresse t191";
    expect(prepareSmtpRedaction(raw)(`erreur ${raw} fin`)).toBe(redactSmtpSecrets(`erreur ${raw} fin`, raw));
    expect(prepareSmtpRedaction(raw)(`erreur ${raw} fin`)).toBe("erreur *** fin");
  });
});
