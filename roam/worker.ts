import { defineFacet } from "@earendil-works/pi-roam/v1";
import { thingHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { ModelProviderCode } from "@earendil-works/pi-roam/v1/worker/providers";
import { VeniceProvider } from "./contract.ts";
import { veniceRequests } from "./requests.ts";

export default defineFacet((_host, self) => {
	thingHarness(self, VeniceProvider);
	self.contribute(ModelProviderCode, [{ kind: VeniceProvider.name, load: veniceRequests }]);
});
