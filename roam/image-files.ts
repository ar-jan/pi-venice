/** Image files on the machine a conversation works on, read and written through its environment. */
import { randomBytes } from "node:crypto";
import type { Context } from "@earendil-works/pi-roam/v1";
import type { ExecutionEnv, ImageContent } from "@earendil-works/pi-roam/v1/worker";
import { FORMAT_EXTENSIONS, formatOfPath, type ImageFormat, MIME_FORMATS } from "../core/image-options.ts";

type FileResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: Error };

function done<T>(result: FileResult<T>, what: string): T {
	if (result.ok) return result.value;
	throw new Error(`${what}: ${result.error.message}`);
}

/** Models copy `@file` from prompts. */
async function fullPath(env: ExecutionEnv, path: string, context: Context): Promise<string> {
	const plain = path.trim().replace(/^@/, "");
	if (plain === "") throw new Error("Empty file path");
	return done(await env.absolutePath(plain, context), plain);
}

function typeOf(bytes: Uint8Array): string | undefined {
	const text = Buffer.from(bytes.subarray(0, 12)).toString("latin1");
	if (text.startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
	if (text.startsWith("\xff\xd8\xff")) return "image/jpeg";
	if (text.startsWith("GIF8")) return "image/gif";
	return text.startsWith("RIFF") && text.endsWith("WEBP") ? "image/webp" : undefined;
}

export async function readImage(
	env: ExecutionEnv,
	path: string,
	maxBytes: number,
	context: Context,
): Promise<ImageContent> {
	const file = await fullPath(env, path, context);
	const { size } = done(await env.fileInfo(file, context), `Cannot read image ${file}`);
	if (size >= maxBytes) throw new Error(`${file} must be under ${maxBytes / 1024 / 1024} MB`);
	const bytes = done(await env.readBinaryFile(file, context), `Cannot read image ${file}`);
	const mimeType = typeOf(bytes);
	if (mimeType === undefined) throw new Error(`${file} is not a PNG, JPEG, WebP or GIF image`);
	return { type: "image", mimeType, data: Buffer.from(bytes).toString("base64") };
}

/** Where a call's images go: named files, or the session's uploads folder. */
export type Destination = { readonly format: ImageFormat; readonly paths?: readonly string[] };

/** Settles what can go wrong with `outputPath` before anything is paid for; writes nothing. */
export async function planOutput(
	env: ExecutionEnv,
	outputPath: string | undefined,
	asked: ImageFormat | undefined,
	variants: number,
	context: Context,
): Promise<Destination> {
	if (outputPath === undefined) return { format: asked ?? "webp" };
	const path = await fullPath(env, outputPath, context);
	const format = formatOfPath(path);
	if (format === undefined) throw new Error("output_path must end in .webp, .png, .jpg or .jpeg");
	if (asked !== undefined && asked !== format) throw new Error(`output_path is a ${format} file but format is ${asked}`);
	const dot = path.lastIndexOf(".");
	const paths =
		variants > 1
			? Array.from({ length: variants }, (_, at) => `${path.slice(0, dot)}-${at + 1}${path.slice(dot)}`)
			: [path];
	for (const each of paths) await assertFree(env, each, context);
	return { format, paths };
}

async function assertFree(env: ExecutionEnv, path: string, context: Context): Promise<void> {
	if (done(await env.exists(path, context), `Cannot check ${path}`)) {
		throw new Error(`${path} already exists; choose another output_path`);
	}
}

export type SavedImage = { path?: string; mimeType: string };

/**
 * Writes paid images to their destination, or else to the session's folder in `uploads()`. Never throws for a file: the
 * images are paid for, and the caller still has them.
 */
export async function saveImages(
	env: ExecutionEnv,
	images: readonly ImageContent[],
	paths: readonly string[] | undefined,
	uploads: () => Promise<readonly string[]>,
	context: Context,
): Promise<{ readonly saved: SavedImage[]; readonly notices: string[] }> {
	const saved: SavedImage[] = [];
	const notices: string[] = [];
	const prefix = randomBytes(4).toString("hex");
	const write = async (path: string, image: ImageContent) => {
		const folder = path.slice(0, Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
		done(await env.createDir(folder, { recursive: true }, context), folder);
		done(await env.writeFile(path, Buffer.from(image.data, "base64"), context), path);
	};
	const attempt = async (what: string, run: () => Promise<string>): Promise<string | undefined> => {
		try {
			return await run();
		} catch (error) {
			context.abortSignal?.throwIfAborted();
			notices.push(`Could not save ${what}: ${error instanceof Error ? error.message : String(error)}`);
			return undefined;
		}
	};
	for (const [at, image] of images.entries()) {
		const format = MIME_FORMATS[image.mimeType];
		const wanted = paths?.[at];
		let path: string | undefined;
		if (wanted !== undefined) {
			path = await attempt("the image", async () => {
				// Something may have taken the name while the image was made.
				await assertFree(env, wanted, context);
				await write(wanted, image);
				return wanted;
			});
			if (path !== undefined && formatOfPath(path) !== format) {
				notices.push(`${path} contains ${image.mimeType} data, which Venice returned instead.`);
			}
		}
		path ??= await attempt("the image to the uploads folder", async () => {
			const name = `${prefix}-venice${at === 0 ? "" : `-${at + 1}`}${format === undefined ? ".bin" : FORMAT_EXTENSIONS[format]}`;
			const file = done(await env.joinPath([...(await uploads()), name], context), name);
			await write(file, image);
			return file;
		});
		saved.push({ ...(path === undefined ? {} : { path }), mimeType: image.mimeType });
	}
	return { saved, notices };
}
