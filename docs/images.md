# Image generation and editing

Venice generators and editors are native Pi `image` models, not chat models in `/model`. Use them
through the opt-in [`venice_image` tool](tools.md#venice_image), or through codemode as described
below. Both can incur a charge and use the same Venice credentials, [gateway](models.md#custom-gateway) and [key selection](key-rotation.md) as chat.

| Use | For |
| --- | --- |
| `venice_image` | Quality, transparency, variants and Venice's other options, full-size edit inputs, saving to a chosen path |
| codemode `models.generateImages()` | Scripts that also use other providers, or that pass an image between models without saving it |

After updating, run `/reload` and `/venice-refresh-models`. For the codemode route, enable Pi's `codemode` tool if needed
(`"defaultTools": ["+codemode"]` in `settings.json`, or add `+codemode` to your existing list).
Extensions can use `ctx.modelRegistry.generateImages()` without codemode, and pass the options listed
for [`venice_image`](tools.md#venice_image) under their Venice names, for example
`{ metadata: { venice: { quality: "low" } } }`. There `style_references` takes `{ image, strength? }`
with a data URI, and `format` also applies to edits.

## Choose a model

In codemode, inspect the catalog without generating anything:

```js
const modelsList = await models.getAvailableOfType("image", "venice");
return modelsList.map(m => ({
  id: m.id, name: m.name, operation: m.venice?.operation,
  sizes: m.venice?.resolutions, prices: m.venice?.pricing,
  maxInputs: m.inputLimits?.images?.maxPerRequest,
}));
```

`venice.operation` is `generate` (text only) or `edit` (text plus images). Names include the
privacy tier and mark editors with `edit`. Choose the actual editor ID from the list; appending
`-edit` to a generator ID is not reliable. Use `models.getModelOfType("image", "venice", id)` to
inspect one model's `venice` metadata, including `aspectRatios`, `maxPromptLength`, `defaultQuality`,
`defaultResolution` and optional `features` when known.

## Generate

```js
const result = await models.generateImages(
  { provider: "venice", id: "z-image-turbo" },
  { input: [{ type: "text", text: "A red sailboat on a lake, paper cutout" }] },
  { aspectRatio: "16:9" },
);
if (result.stopReason !== "stop") return result.errorMessage;
for (const block of result.output) {
  if (block.type === "image") image(block);
  else text(block.text);
}
```

`image(block)` saves the image to a temporary file and shows it. Copy the file if you need to
keep it. Do not print the base64 data. The provider requests WebP; use the returned `mimeType`
rather than assuming a file format. Generation can take minutes, so avoid short script timeouts.

## Edit

```js
const source = await tools.read({ path: "sailboat.webp" });
const result = await models.generateImages(
  { provider: "venice", id: "muse-image-2-edit" },
  { input: [source, { type: "text", text: "Make the sail yellow" }] },
  { size: "2K" },
);
if (result.stopReason !== "stop") return result.errorMessage;
for (const block of result.output) {
  if (block.type === "image") image(block);
  else text(block.text);
}
```

To combine images, add more image blocks to `input`. The first is the base; the rest are
references. Pi's `read` tool may resize large files. Within one script you can also pass a
generated image block directly to an editor. Venice requires each input to be under 25 MB and
between 16,384 and 33,177,600 pixels. The whole multi-edit JSON request, including base64, must
be under 32 MiB.

## Sizing and cost

- Omit `aspectRatio` and `size` to use the model defaults. For edits, omitting the ratio or
  using `"auto"` lets Venice infer it from the first image. Some editors only allow a ratio
  with multiple inputs (`singleImageAspectRatio: false`).
- Use a listed `aspectRatios` value where provided. Pixel-sized generators instead convert a
  positive ratio to dimensions on the model's pixel grid, up to 1280 per side (1024 for a square).
- `size` is a resolution tier such as `"2K"`, not dimensions. An empty `resolutions` list means
  omit `size`. Codemode doesn't accept quality, seed, negative prompt or transparency options; use
  [`venice_image`](tools.md#venice_image) for those.
- Pi's session cost includes a **catalog estimate**, not a Venice billing receipt. `pricing` is in
  USD. `byResolution` uses the default quality price when available, otherwise the tier price;
  `byQuality` lists every quality, and models without tier prices use `flat`. `inputImages.additional` applies to each input beyond
  `inputImages.included`, which can be zero. Missing prices produce no usage estimate.
  Charges for prompt enhancement, web search and style references are not included.
- No automatic retry except key rotation on HTTP 402. A timeout does **not** prove a request was
  free. A policy rejection with `credits_refunded: false` counts toward estimated cost even though
  the result is an error. Blocked placeholders are discarded. Blurred images and model replacements
  come with text notices. The API key's Safe Mode setting is left unchanged.

## Configuration and troubleshooting

Use `providers.venice.imageModelOverrides` in `models.json` to adjust an existing entry while
preserving catalog metadata. For example, limit an editor to one input:

```json
{
  "providers": {
    "venice": {
      "imageModelOverrides": {
        "muse-image-2-edit": { "inputLimits": { "images": { "maxPerRequest": 1 } } }
      }
    }
  }
}
```

A new `models` entry needs `type: "image"`, `api: "venice-image-generate"` or
`"venice-image-edit"`, and a base URL on the entry or provider. Set `input: ["text", "image"]`
for an editor. Unlike overrides, these entries replace any discovered entry with the same ID and
have no Venice pricing or size metadata. Verify options before using them: Venice may silently
ignore an unsupported ratio.

Gateways must forward `GET /models?type=image`, `GET /models?type=inpaint` and binary responses
from `POST /image/generate`, `POST /image/edit` and `POST /image/multi-edit` under the configured
base URL. If discovery works but generation returns 404, check the gateway's POST allowlist.
