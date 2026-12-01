// Tests unitaires : encodage formulaire, dates (dont changements d'heure), configuration.
import { describe, expect, it } from "vitest";
import { parisDateToEpoch } from "../../../mock-xibo/state";
import { normalizeXiboUrl, readXiboConfigFromEnv } from "./config";
import { formatXiboDate } from "./dates";
import { XiboConfigError, XiboValidationError } from "./errors";
import { flattenParams, paramNames, toSearchParams } from "./form";

describe("encodage formulaire", () => {
  it("encode tableaux en nom[], objets en nom[clé], booléens en 1/0", () => {
    const params = {
      displayGroupIds: [3, 4],
      widgets: { 12: 2, 15: 1 },
      useDuration: true,
      isDynamic: false,
      name: "Vitrine été",
      vide: null,
      absent: undefined,
    };
    expect(flattenParams(params)).toEqual([
      ["displayGroupIds[]", "3"],
      ["displayGroupIds[]", "4"],
      ["widgets[12]", "2"],
      ["widgets[15]", "1"],
      ["useDuration", "1"],
      ["isDynamic", "0"],
      ["name", "Vitrine été"],
      ["vide", ""],
    ]);
    expect(toSearchParams(params).toString()).toContain("displayGroupIds%5B%5D=3&displayGroupIds%5B%5D=4");
    expect(paramNames(params)).toEqual(["displayGroupIds", "widgets", "useDuration", "isDynamic", "name", "vide"]);
  });
});

describe("dates Xibo (Europe/Paris)", () => {
  it("formate en Y-m-d H:i:s heure de Paris", () => {
    expect(formatXiboDate(new Date("2026-07-14T08:05:09Z"))).toBe("2026-07-14 10:05:09");
    expect(formatXiboDate(new Date("2026-01-10T23:30:00Z"))).toBe("2026-01-11 00:30:00");
  });

  it("passage à l'heure d'été (dernier dimanche de mars : 29/03/2026) : 02:00 n'existe pas", () => {
    expect(formatXiboDate(new Date("2026-03-29T00:59:59Z"))).toBe("2026-03-29 01:59:59");
    expect(formatXiboDate(new Date("2026-03-29T01:00:00Z"))).toBe("2026-03-29 03:00:00");
  });

  it("passage à l'heure d'hiver (dernier dimanche d'octobre : 25/10/2026) : 02:30 existe deux fois", () => {
    expect(formatXiboDate(new Date("2026-10-25T00:30:00Z"))).toBe("2026-10-25 02:30:00");
    expect(formatXiboDate(new Date("2026-10-25T01:30:00Z"))).toBe("2026-10-25 02:30:00");
    expect(formatXiboDate(new Date("2026-10-25T02:30:00Z"))).toBe("2026-10-25 03:30:00");
  });

  it("le Xibo simulé relit les dates de Paris de part et d'autre des changements d'heure", () => {
    for (const iso of ["2026-03-29T00:59:59Z", "2026-03-29T01:00:00Z", "2026-10-25T02:30:00Z", "2026-07-01T12:00:00Z"]) {
      const d = new Date(iso);
      expect(parisDateToEpoch(formatXiboDate(d))).toBe(d.getTime() / 1000);
    }
  });

  it("accepte une chaîne déjà au bon format et refuse le reste", () => {
    expect(formatXiboDate("2026-05-01 18:00:00")).toBe("2026-05-01 18:00:00");
    expect(() => formatXiboDate("01/05/2026 18:00")).toThrow(XiboValidationError);
    expect(() => formatXiboDate(new Date("pas une date"))).toThrow(XiboValidationError);
    expect(formatXiboDate("2028-02-29 23:59:59")).toBe("2028-02-29 23:59:59"); // année bissextile
    expect(() => formatXiboDate("2026-02-29 10:00:00")).toThrow(XiboValidationError);
    expect(() => formatXiboDate("2026-04-31 10:00:00")).toThrow(XiboValidationError);
  });
});

describe("configuration", () => {
  it("lit les variables d'environnement et normalise l'adresse", () => {
    const config = readXiboConfigFromEnv({
      XIBO_URL: "http://localhost:4010/api/",
      XIBO_CLIENT_ID: "exemple",
      XIBO_CLIENT_SECRET: "secret-factice-01",
    });
    expect(config.url).toBe("http://localhost:4010");
    expect(config.clientId).toBe("exemple");
    expect(normalizeXiboUrl("http://localhost:4010/")).toBe("http://localhost:4010");
  });

  it("signale les variables manquantes sans afficher le secret", () => {
    let erreur: unknown;
    try {
      readXiboConfigFromEnv({ XIBO_URL: "http://localhost:4010", XIBO_CLIENT_SECRET: "ne-pas-afficher" });
    } catch (e) {
      erreur = e;
    }
    expect(erreur).toBeInstanceOf(XiboConfigError);
    expect((erreur as Error).message).toContain("XIBO_CLIENT_ID");
    expect((erreur as Error).message).not.toContain("ne-pas-afficher");
  });

  it("refuse une adresse invalide", () => {
    expect(() => normalizeXiboUrl("ftp://localhost")).toThrow(XiboConfigError);
    expect(() => normalizeXiboUrl("pas une url")).toThrow(XiboConfigError);
  });
});
