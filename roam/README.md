# Venice AI

Venice AI's models for Pi Roam: chat, image and decision models from Venice's live catalog, over your own Venice API
key.

## For people

- **Add it:** in a place's Settings, + New → Venice AI, enter an API key from [venice.ai](https://venice.ai/settings/api)
  and press Make. Everyone whose sessions use that place can then choose its models, billed to that key.
- **Its Settings** show the models and when they were last refreshed, and let its maker refresh them, enter another key,
  and change the prompt cache. The list also refreshes by itself every four hours while in use.
- **Model names** say how Venice handles your data: `private` or `anonymized`, `TEE` for models in an attested enclave,
  and `deprecated` with a date for those going away.
- **One key per provider.** For a second key, add a second Venice AI provider. There is no automatic switch to it when
  the first runs out of balance.

## For agents

- Chat models are listed by `pi__providers__model_provider__models`, like any provider's.
- Image and decision (classifier) models work through the model tools: `pi__model_tools__tools__models`, then
  `generate_images` or `classify`. Models named `edit` need an input image; the others take text only.

## Rules

- The key is kept in Pi's vault. A session's worker gets it for one request at a time, and it is taken out of error
  texts before they reach the conversation.
- Costs are what Venice billed for chat, and catalog estimates for images.
- Environment variables such as `VENICE_API_KEY` are not read: they belong to whoever runs the server.
