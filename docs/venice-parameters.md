# Venice parameters

By default, the extension disables Venice's own system prompt
(`venice_parameters.include_venice_system_prompt: false`), and sets `disable_thinking: true` at
thinking level `off` on verified models (see [Thinking](thinking.md)).

Set other [`venice_parameters`](https://docs.venice.ai/api-reference/endpoint/chat/completions) per
model in `~/.pi/agent/models.json`. They are merged with the extension's defaults, so the Venice
system prompt stays off unless you set `include_venice_system_prompt: true`, and thinking stays off
at `off` unless you set `disable_thinking: false`.

Unlike other sampling parameters, `venice_parameters` merges key by key across the model's
`samplingParams`, the thinking level's `samplingParamsByThinkingLevel` entry, and request-level
`samplingParams`, with later layers winning per key. A thinking level can override a key but not
remove it, so set an explicit value such as `"off"`:

```json
{
  "providers": {
    "venice": {
      "modelOverrides": {
        "kimi-k3": {
          "samplingParams": { "venice_parameters": { "enable_web_search": "auto" } },
          "samplingParamsByThinkingLevel": {
            "off": { "venice_parameters": { "enable_web_search": "off" } },
            "high": { "venice_parameters": { "strip_thinking_response": true } }
          }
        }
      }
    }
  }
}
```
