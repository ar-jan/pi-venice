/** Give the shared code in core/ Pi's functions and environment. Imported for its side effect. */
import {
	calculateCost,
	createAssistantMessageEventStream,
	getIdentityHeaders,
	isModelType,
	mergeHeaders,
} from "@earendil-works/pi-ai";
import { getImageDimensions } from "@earendil-works/pi-tui";
import { setHost } from "../../core/host.ts";

setHost({
	calculateCost,
	createAssistantMessageEventStream,
	getIdentityHeaders,
	getImageDimensions,
	isModelType,
	mergeHeaders,
	env: process.env,
});
