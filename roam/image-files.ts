/** Image files on the machine a conversation works on. */
import { randomBytes } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/pi-roam/v1";
import type { ExecutionEnv, ImageContent } from "@earendil-works/pi-roam/v1/worker";
import { FORMAT_EXTENSIONS, formatOfPath, type ImageFormat, MIME_FORMATS } from "../core/image-options.ts";
import { checkMultiEditSize, MAX_INPUT_IMAGE_BYTES, MAX_STYLE_REFERENCE_BYTES } from "../core/images.ts";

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

/** Check the whole batch before loading it, then read one file at a time, bounded by its checked size. */
export async function readImages(
	env: ExecutionEnv,
	paths: readonly string[],
	kind: "edit" | "multi-edit" | "style",
	context: Context,
): Promise<ImageContent[]> {
	const maxBytes = kind === "style" ? MAX_STYLE_REFERENCE_BYTES : MAX_INPUT_IMAGE_BYTES;
	const opened = [];
	const images: ImageContent[] = [];
	let encoded = 0;
	try {
		for (const path of paths) {
			const file = await fullPath(env, path, context);
			const what = `Cannot read image ${file}`;
			const reader = done(await env.openBinaryReader(file, undefined, context), what);
			const entry = { reader, file, size: 0 };
			opened.push(entry);
			entry.size = done(await reader.info(context), what).size;
			if (entry.size >= maxBytes) throw new Error(`${file} must be under ${maxBytes / 1024 / 1024} MB`);
			encoded += 4 * Math.ceil(entry.size / 3);
			if (kind === "multi-edit") checkMultiEditSize(encoded);
		}
		for (const { reader, file, size } of opened) {
			const bytes = done(await reader.read(0, size + 1, context), `Cannot read image ${file}`);
			if (bytes.length !== size) throw new Error(`${file} changed size while being read`);
			const mimeType = typeOf(bytes);
			if (mimeType === undefined) throw new Error(`${file} is not a PNG, JPEG, WebP or GIF image`);
			images.push({ type: "image", mimeType, data: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64") });
		}
		return images;
	} finally {
		await Promise.all(opened.map(({ reader }) => reader.close(BACKGROUND_CONTEXT)));
	}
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

/** Publish to a new name only. ExecutionEnv.writeFile and renameFile both replace an existing file. */
async function writeNew(env: ExecutionEnv, path: string, image: ImageContent, upload: boolean, context: Context) {
	const folder = path.slice(0, Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);
	done(await env.createDir(folder, { recursive: true }, context), folder);
	const bytes = Buffer.from(image.data, "base64");
	// This device shares Node's file namespace, including when Pi uses its local daemon.
	if (env.id === "node:local") {
		await writeFile(path, bytes, { flag: "wx", signal: context.abortSignal });
		return path;
	}

	// On a remote machine write inside a newly claimed directory. For an explicit name, publish
	// with a hard link (no shell, no replacement, no following a destination directory). If the
	// machine lacks ln -T or hard links, keep the image in uploads rather than risking a clobber.
	const dir = done(await env.joinPath([folder, `venice-${randomBytes(12).toString("hex")}`], context), folder);
	const staged = done(await env.joinPath([dir, path.slice(folder.length)], context), path);
	done(await env.createDir(dir, { recursive: false }, context), dir);
	let keep = false;
	try {
		done(await env.writeFile(staged, bytes, context), staged);
		if (upload) {
			keep = true;
			return staged;
		}
		const result = done(await env.exec(["/bin/ln", "-T", staged, path], { timeout: 10 }, context), path);
		if (result.exitCode !== 0) throw new Error(`Cannot exclusively create ${path} with ln -T`);
		return path;
	} finally {
		if (!keep) await env.remove(dir, { recursive: true, force: true }, BACKGROUND_CONTEXT);
	}
}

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
	const prefix = randomBytes(12).toString("hex");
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
			path = await attempt("the image", () => writeNew(env, wanted, image, false, context));
			if (path !== undefined && formatOfPath(path) !== format) {
				notices.push(`${path} contains ${image.mimeType} data, which Venice returned instead.`);
			}
		}
		path ??= await attempt("the image to the uploads folder", async () => {
			const name = `${prefix}-venice${at === 0 ? "" : `-${at + 1}`}${format === undefined ? ".bin" : FORMAT_EXTENSIONS[format]}`;
			const file = done(await env.joinPath([...(await uploads()), name], context), name);
			return writeNew(env, file, image, true, context);
		});
		saved.push({ ...(path === undefined ? {} : { path }), mimeType: image.mimeType });
	}
	return { saved, notices };
}
