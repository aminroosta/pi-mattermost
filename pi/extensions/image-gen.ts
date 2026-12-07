import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join, resolve } from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import { type ExtensionAPI, withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { Type, type Static } from "typebox";

const PROVIDER = "openai-codex";
const ENDPOINT = "https://chatgpt.com/backend-api/codex/images";
// Match the Codex harness. The backend does not report which model it actually uses.
const REQUEST_MODEL = "gpt-image-2";
const TEMP_DIR = join(tmpdir(), "pi-images");
const PNG_SIGNATURE = Buffer.from("89504e470d0a1a0a", "hex");

const Params = Type.Object({
  prompt: Type.String({ minLength: 1, description: "Image prompt or edit instruction." }),
  images: Type.Optional(Type.Array(Type.String(), { description: "Local source images for edit/reference." })),
  outputPath: Type.Optional(Type.String({ description: "Where to save the PNG. Defaults to a temporary .png file." })),
  background: Type.Optional(StringEnum(["auto", "opaque", "transparent"], { description: "Defaults to auto." })),
  quality: Type.Optional(StringEnum(["auto", "low", "medium", "high"], { description: "Defaults to auto. Higher quality can take longer." })),
}, { additionalProperties: false });

type Params = Static<typeof Params>;

type ImageResponse = {
  data?: { b64_json?: string }[];
  error?: { message?: string };
  detail?: string | { message?: string };
};

function sourceMime(bytes: Buffer, path: string) {
  if (bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  if (/^GIF8[79]a$/.test(bytes.toString("ascii", 0, 6))) return "image/gif";
  throw new Error(`Unsupported source image: ${path}. Use PNG, JPEG, WebP, or GIF.`);
}

function fullPath(cwd: string, path: string) {
  const clean = path.trim().replace(/^@/, "");
  return isAbsolute(clean) ? clean : resolve(cwd, clean);
}

function accountId(token: string) {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1] || "", "base64url").toString("utf8"));
    const id = payload?.["https://api.openai.com/auth"]?.chatgpt_account_id;
    if (typeof id === "string" && id) return id;
  } catch {}
  throw new Error("Codex Image needs a ChatGPT account token. Run /login for openai-codex.");
}

async function requestImage(token: string, params: Params, sourcePaths: string[], signal?: AbortSignal) {
  const account = accountId(token);
  const images = sourcePaths.length ? await Promise.all(sourcePaths.map(async (path) => {
    const bytes = await readFile(path, { signal });
    return { image_url: `data:${sourceMime(bytes, path)};base64,${bytes.toString("base64")}` };
  })) : undefined;

  const response = await fetch(`${ENDPOINT}/${images ? "edits" : "generations"}`, {
    method: "POST",
    redirect: "error",
    signal,
    headers: {
      Authorization: `Bearer ${token}`,
      "chatgpt-account-id": account,
      originator: "pi",
      accept: "application/json",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: REQUEST_MODEL,
      prompt: params.prompt,
      images,
      background: params.background ?? "auto",
      quality: params.quality ?? "auto",
      size: "auto",
    }),
  });

  const body: ImageResponse | undefined = await response.json().catch(() => {
    signal?.throwIfAborted();
    if (response.ok) throw new Error("Codex Image returned invalid JSON.");
  });
  if (!response.ok) {
    const detail = typeof body?.detail === "string" ? body.detail : body?.detail?.message;
    const message = body?.error?.message || detail || response.statusText;
    throw new Error(`Codex Image request failed (${response.status})${message ? `: ${message}` : ""}`);
  }

  const base64 = body?.data?.[0]?.b64_json;
  if (typeof base64 !== "string" || !base64) throw new Error("Codex Image returned no image.");
  return base64;
}

function renderArgs(args: Params) {
  return [
    args.outputPath?.trim() || "temp",
    args.images?.length ? `${args.images.length} image${args.images.length === 1 ? "" : "s"}` : undefined,
    args.background === "transparent" ? "transparent" : undefined,
    args.quality && args.quality !== "auto" ? args.quality : undefined,
  ].filter(Boolean).join(" · ");
}

export default function imageGen(pi: ExtensionAPI) {
  pi.registerTool({
    name: "image_gen",
    label: "Codex Image",
    description: "Generate or edit a PNG with Codex Image using your ChatGPT login. Supports transparent backgrounds. Saves to outputPath, or temp if omitted. Scripts receive { savedPath, image }; show the image with image(result.image), never print its base64 data.",
    promptSnippet: "Use for PNG image generation or edits. Pass outputPath when the user requested a destination.",
    parameters: Params,
    outputSchema: Type.Object({
      savedPath: Type.String(),
      image: Type.Object({
        type: Type.Literal("image"),
        data: Type.String(),
        mimeType: Type.String(),
      }),
    }),

    renderCall(args, theme) {
      return new Text(theme.fg("toolTitle", theme.bold("image_gen ")) + theme.fg("accent", renderArgs(args as Params)), 0, 0);
    },

    async execute(_id, params: Params, signal, onUpdate, ctx) {
      signal?.throwIfAborted();
      const outputPath = params.outputPath?.trim();
      const savedPath = outputPath
        ? fullPath(ctx.cwd, outputPath)
        : join(TEMP_DIR, `image-${randomUUID()}.png`);
      const extension = extname(savedPath).toLowerCase();
      if (extension && extension !== ".png") {
        throw new Error("Codex Image only saves PNGs. Use a .png output path.");
      }

      const token = await ctx.modelRegistry.getApiKeyForProvider(PROVIDER);
      if (!token) throw new Error("Codex Image needs a ChatGPT login. Run /login for openai-codex.");

      const sourcePaths = params.images?.map((path) => fullPath(ctx.cwd, path)) ?? [];
      onUpdate?.({
        content: [{ type: "text", text: sourcePaths.length ? "Editing image..." : "Generating image..." }],
        details: { outputPath, sourceImageCount: sourcePaths.length, format: "png" },
      });

      const base64 = await requestImage(token, params, sourcePaths, signal);
      signal?.throwIfAborted();
      const bytes = Buffer.from(base64, "base64");
      if (!bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
        throw new Error("Codex Image did not return a PNG. No file was saved.");
      }
      await withFileMutationQueue(savedPath, async () => {
        signal?.throwIfAborted();
        await mkdir(dirname(savedPath), { recursive: true });
        await writeFile(savedPath, bytes);
      });
      const image = { type: "image" as const, data: base64, mimeType: "image/png" };

      return {
        content: [
          { type: "text", text: `${outputPath ? "Output" : "Temp"}: ${savedPath}` },
          image,
        ],
        structuredContent: { savedPath, image },
        details: { savedPath, sourceImageCount: sourcePaths.length, format: "png" },
      };
    },
  });
}
