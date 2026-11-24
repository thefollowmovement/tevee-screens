// @vitest-environment jsdom
// T08d QA : non-régression de `uploadFile` (extrait de la médiathèque, partagé
// avec le dépôt sur la page d'un écran). XMLHttpRequest simulé.
import { afterEach, describe, expect, it, vi } from "vitest";
import { uploadFile } from "./import-zone";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined }) }));

type Outcome = { status: number; body: string } | "error" | "abort";
const sent: { url: string; headers: Record<string, string>; body: unknown }[] = [];

function fakeXhr(outcome: Outcome) {
  class FakeXhr {
    status = 0;
    responseText = "";
    upload: { onprogress: ((e: { lengthComputable: boolean; loaded: number; total: number }) => void) | null } = { onprogress: null };
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onabort: (() => void) | null = null;
    private url = "";
    private headers: Record<string, string> = {};
    open(_m: string, url: string) {
      this.url = url;
    }
    setRequestHeader(k: string, v: string) {
      this.headers[k.toLowerCase()] = v;
    }
    send(body: unknown) {
      sent.push({ url: this.url, headers: this.headers, body });
      setTimeout(() => {
        this.upload.onprogress?.({ lengthComputable: true, loaded: 5, total: 10 });
        if (outcome === "error") return this.onerror?.();
        if (outcome === "abort") return this.onabort?.();
        this.status = outcome.status;
        this.responseText = outcome.body;
        this.onload?.();
      }, 0);
    }
  }
  vi.stubGlobal("XMLHttpRequest", FakeXhr);
}

afterEach(() => {
  vi.unstubAllGlobals();
  sent.length = 0;
});

const file = (name = "Affiche été.png") => new File([new Uint8Array([1])], name, { type: "image/png" });

describe("T08d QA : uploadFile", () => {
  it("succès : identifiant et nom du média ; route, nom encodé et espace envoyés", async () => {
    fakeXhr({ status: 201, body: JSON.stringify({ ok: true, media: { id: "m1", name: "Affiche été.png" } }) });
    const progress: number[] = [];
    const result = await uploadFile(file(), "espace-a", (p) => progress.push(p));
    expect(result).toEqual({ ok: true, mediaId: "m1", name: "Affiche été.png" });
    expect(sent[0]!.url).toBe(`/api/medias?nom=${encodeURIComponent("Affiche été.png")}`);
    expect(Object.values(sent[0]!.headers)).toContain("espace-a");
    expect(progress).toEqual([50]);
  });

  it("401 : message « reconnectez-vous »", async () => {
    fakeXhr({ status: 401, body: "{}" });
    const result = await uploadFile(file(), "espace-a", () => undefined);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).toMatch(/connect/i);
  });

  it("refus avec message du serveur : message repris tel quel", async () => {
    fakeXhr({ status: 413, body: JSON.stringify({ ok: false, error: "Fichier trop lourd : 20 Mo au maximum pour une image." }) });
    expect(await uploadFile(file(), "espace-a", () => undefined)).toEqual({ ok: false, error: "Fichier trop lourd : 20 Mo au maximum pour une image." });
  });

  it("réponse illisible (page d'erreur d'un proxy) : message générique sans jargon", async () => {
    fakeXhr({ status: 502, body: "<html>Bad Gateway</html>" });
    const result = await uploadFile(file(), "espace-a", () => undefined);
    expect(result.ok).toBe(false);
    expect(!result.ok && result.error).not.toMatch(/502|gateway|html|http/i);
  });

  it.each(["error", "abort"] as const)("connexion coupée (%s) : message « interrompu »", async (outcome) => {
    fakeXhr(outcome);
    const result = await uploadFile(file(), "espace-a", () => undefined);
    expect(!result.ok && result.error).toMatch(/interrompu/i);
  });

  it("nom de fichier avec un caractère invalide (demi-paire UTF-16) : erreur claire, pas d'exception", async () => {
    fakeXhr({ status: 201, body: JSON.stringify({ ok: true, media: { id: "m2", name: "x" } }) });
    const result = await uploadFile(file("promo\uD800.png"), "espace-a", () => undefined).catch((e: unknown) => ({ thrown: e }));
    expect(result).not.toHaveProperty("thrown");
  });
});
