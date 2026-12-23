import type { ProviderClassifier } from "@earendil-works/pi-ai";
import { getClassifierApiProvider } from "@earendil-works/pi-ai/compat";

/** Venice's /systemone is a drop-in alias for TypeSafe System One. Reuse Pi's registered client. */
export function borrowedSystemOne(): ProviderClassifier | undefined {
	return getClassifierApiProvider("typesafe-system-one");
}
