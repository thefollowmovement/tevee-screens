import { describe, expect, it } from "vitest";
import { cleanDisplayName, detectMediaFormat, formatForMime, MAX_DISPLAY_NAME_LENGTH } from "./formats";
import { mediaFilePath } from "./paths";
import { MAGIC } from "./test-samples";
import { parseProbe, recompressArgs, runTool, detectMediaTools, MediaToolError } from "./tools";

describe("reconnaissance des formats par le contenu", () => {
  it("reconnaît JPG, PNG, WebP et MP4", () => {
    expect(detectMediaFormat(MAGIC.jpg())?.mimeType).toBe("image/jpeg");
    expect(detectMediaFormat(MAGIC.png())?.mimeType).toBe("image/png");
    expect(detectMediaFormat(MAGIC.webp())?.mimeType).toBe("image/webp");
    expect(detectMediaFormat(MAGIC.mp4())).toMatchObject({ kind: "video", mimeType: "video/mp4", extension: "mp4" });
  });

  it("refuse PDF, exécutable, GIF, MOV (QuickTime), HEIC, texte, vide", () => {
    for (const data of [MAGIC.pdf(), MAGIC.exe(), MAGIC.gif(), MAGIC.mov(), MAGIC.heic(), new TextEncoder().encode("bonjour tout le monde"), new Uint8Array(0)]) {
      expect(detectMediaFormat(data)).toBeNull();
    }
  });

  it("type MIME en base → format ; inconnu → null", () => {
    expect(formatForMime("image/webp")?.extension).toBe("webp");
    expect(formatForMime("image/gif")).toBeNull();
    expect(formatForMime("constructor")).toBeNull();
  });

  it("chemin du fichier déduit de l'id (UUID) et du type, jamais d'autre chose", () => {
    const id = "3f2b8c1e-1a2b-4c3d-8e9f-0a1b2c3d4e5f";
    expect(mediaFilePath({ id, mimeType: "video/mp4" })).toBe(`media/${id}.mp4`);
    expect(mediaFilePath({ id: "../../etc/passwd", mimeType: "image/png" })).toBeNull();
    expect(mediaFilePath({ id, mimeType: "text/html" })).toBeNull();
  });
});

describe("nom affiché nettoyé", () => {
  it("retire dossiers, caractères de contrôle et invisibles", () => {
    expect(cleanDisplayName("../../etc/passwd")).toBe("passwd");
    expect(cleanDisplayName("C:\\Users\\moi\\promo.jpg")).toBe("promo.jpg");
    expect(cleanDisplayName("promo\u0000.jpg")).toBe("promo.jpg");
    expect(cleanDisplayName("ligne1\nligne2\tfin.png")).toBe("ligne1ligne2fin.png");
    expect(cleanDisplayName("facture\u202Egpj.exe")).toBe("facturegpj.exe");
    expect(cleanDisplayName("  Soldes   d'été  .png ")).toBe("Soldes d'été .png");
  });

  it("nom vide, fait de points ou non textuel → « Sans nom »", () => {
    for (const value of ["", "   ", "..", "../", "\u0000\u0001", undefined, 42]) {
      expect(cleanDisplayName(value)).toBe("Sans nom");
    }
  });

  it("longueur bornée sans couper un caractère (emoji)", () => {
    const long = "é".repeat(2000);
    expect(Array.from(cleanDisplayName(long))).toHaveLength(MAX_DISPLAY_NAME_LENGTH);
    const emojis = "😀".repeat(500);
    const cleaned = cleanDisplayName(emojis);
    expect(Array.from(cleaned)).toHaveLength(MAX_DISPLAY_NAME_LENGTH);
    expect(cleaned).toBe("😀".repeat(MAX_DISPLAY_NAME_LENGTH));
  });
});

describe("outils ffmpeg / ffprobe", () => {
  it("lit la sortie de ffprobe (pochette ignorée)", () => {
    const probe = parseProbe(
      JSON.stringify({
        streams: [
          { codec_type: "video", codec_name: "mjpeg", width: 600, height: 600, disposition: { attached_pic: 1 } },
          { codec_type: "video", codec_name: "h264", width: 1920, height: 1080 },
          { codec_type: "audio", codec_name: "aac" },
        ],
        format: { duration: "12.345" },
      }),
    );
    expect(probe).toEqual({
      hasVideo: true,
      hasAudio: true,
      width: 1920,
      height: 1080,
      durationMs: 12345,
      videoCodec: "h264",
      audioCodec: "aac",
      pixelFormat: null,
      rotation: 0,
    });
    expect(() => parseProbe("pas du json")).toThrow(MediaToolError);
    expect(parseProbe("{}")).toMatchObject({ hasVideo: false, width: null, durationMs: null });
  });

  it("recompression : H.264/AAC, veryfast, 1080p au plus selon l'orientation, sans shell", () => {
    const paysage = recompressArgs("/x/in", "/x/out", { width: 3840, height: 2160 });
    expect(paysage).toEqual(expect.arrayContaining(["libx264", "veryfast", "aac", "-crf", "+faststart"]));
    expect(paysage.join(" ")).toContain("min(1920,iw)");
    expect(paysage.join(" ")).toContain("min(1080,ih)");
    const portrait = recompressArgs("/x/in", "/x/out", { width: 1080, height: 1920 * 2 });
    expect(portrait.join(" ")).toContain("min(1080,iw)");
    expect(portrait.join(" ")).toContain("min(1920,ih)");
    // Fichier d'entrée et de sortie : arguments séparés, jamais interprétés.
    expect(paysage).toContain("/x/in");
    expect(paysage.at(-1)).toBe("/x/out");
  });

  it("un programme trop long est tué au bout du délai", async () => {
    const start = Date.now();
    const error = await runTool(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { timeoutMs: 300 }).catch((e) => e);
    expect(error).toBeInstanceOf(MediaToolError);
    expect(error.timedOut).toBe(true);
    expect(Date.now() - start).toBeLessThan(5000);
  });

  it("les arguments ne passent pas par un shell", async () => {
    const out = await runTool(process.execPath, ["-e", "console.log(process.argv[1])", "$(echo pirate); ls"], { timeoutMs: 5000 });
    expect(out.trim()).toBe("$(echo pirate); ls");
  });

  it("outils introuvables → détectés comme absents", async () => {
    const tools = await detectMediaTools({ FFMPEG_PATH: "/nulle-part/ffmpeg", FFPROBE_PATH: "/nulle-part/ffprobe" });
    expect(tools).toEqual({ ffmpeg: null, ffprobe: null, canEncodeH264: false });
  });
});
