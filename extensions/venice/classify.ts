/**
 * Borrow Pi's built-in TypeSafe System One classifier implementation.
 *
 * Venice documents `POST /api/v1/systemone` as a drop-in alias for TypeSafe's System One
 * endpoint, so reusing Pi's implementation keeps request encoding, retries, error formatting,
 * and usage parsing aligned with Pi without duplicating internal helpers.
 *
 * Pi's extension loader maps `@earendil-works/pi-ai/providers/all` onto the host package,
 * whereas `@earendil-works/pi-ai/api/*` is not mapped and Pi 1.9–1.10's `@earendil-works/pi-ai/compat`
 * does not expose classifier APIs (`getClassifierApiProvider` was added in Pi 1.11.0).
 */

import type { ProviderClassifier } from "@earendil-works/pi-ai";
import { builtinProviders } from "@earendil-works/pi-ai/providers/all";

export function borrowedSystemOne(): ProviderClassifier | undefined {
	const classify = builtinProviders().find((p) => p.id === "typesafe")?.classify;
	return classify && { classify: (model, context, options) => classify(model, context, options) };
}
