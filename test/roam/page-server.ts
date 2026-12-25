/** What the page tests' servers load: the plugin with its core, which a folder of its own would lack. */
import { pluginCopy } from "./world.ts";

export async function server() {
	const { dir, remove } = await pluginCopy();
	return { options: { plugins: [dir] }, close: remove };
}
