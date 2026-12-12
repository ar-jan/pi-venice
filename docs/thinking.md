# Thinking

`off` is offered when Venice lists a `"none"` reasoning effort, because pi then sends
`reasoning_effort: "none"` and Venice honors it (except on TEE models; see
[TEE models](models.md#tee-models)).

Many other reasoning models have no `"none"` option, and there `venice_parameters.disable_thinking`
usually only *hides* the reasoning: Venice keeps generating and billing the tokens, sometimes at the
full default effort. Offering `off` on those models would promise something the request does not
deliver, so it stays unavailable. The exception is a set of models verified against the live API to
really stop reasoning when the toggle is set (completion tokens drop to the answer alone, or Venice
reports zero reasoning tokens). For those, `off` is offered and the request carries
`venice_parameters.disable_thinking: true` instead of a `reasoning_effort`:

`abliteration-abliterated-model-large-flash`, `claude-opus-4-6`, `claude-opus-4-7`,
`claude-opus-4-8`, `gemini-3-5-flash-lite`, `grok-4-20`, `minimax-m3-1-flash`,
`minimax-m3-preview`, `nvidia-nemotron-3-5-super-vl-120b-a12b`, `qwen-3-6-plus`, `qwen-3-7-max`,
`qwen-3-7-plus`, `qwen-3-8-flash`, `qwen3-6-35b-a3b`, `qwen3-235b-a22b-thinking-2507`,
`seed-2-1-turbo`, `zai-org-glm-4.6`, `zai-org-glm-4.7`.

A few models do not list `"none"` but were verified to stop reasoning when sent it anyway, while
the toggle only hides their reasoning. There `off` sends `reasoning_effort: "none"`:
`kimi-k2-7-code`.

Models that reason in the visible answer instead once thinking is off (`claude-opus-4-5`,
`claude-sonnet-4-6`, and `minimax-m25` with `"none"`) do not offer `off`, since it would not shorten
the reply.

Thinking levels otherwise come from the catalog: a model that accepts effort options gets exactly
the recognized levels. When no advertised effort is usable, Pi offers `medium` for the model
default without sending an explicit effort.

On a verified model, opt out of the toggle for `off` like any other
[Venice parameter](venice-parameters.md) (a layer can override a key but not remove it, so set an
explicit value):

```json
{
  "samplingParamsByThinkingLevel": {
    "off": { "venice_parameters": { "disable_thinking": false } }
  }
}
```
