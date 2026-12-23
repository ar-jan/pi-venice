# Key rotation

A second (or third) key can take over when the current key runs out of credits.

## Configuring fallback keys

### Stored credential

Once the active store has a Venice credential whose key resolves, repeat login stops. Pi's login
hook receives no raw credential to append to. To add a fallback, use the first unused
`VENICE_API_KEY_N` starting at 2 across the environment and the active Venice credential's `env`.
For file-backed profiles, edit that profile's `auth.json`. SDK hosts with an injected store can edit
the Venice entry in that store. Keep the primary key (including any `$VAR` or `!command` reference)
and existing fallback numbers as written. To replace the whole credential, run `/logout venice` and
log in again. Logging out also removes its stored fallbacks.

A stored key that does not resolve, such as a `!command` that fails or an unset `$VAR`, can be
entered again with `/login venice` (Pi's `/login` marks it `stored key did not resolve`). The new
key replaces only the primary: the credential's `env`, with its fallbacks, is kept.

### Environment

If the primary key comes from `VENICE_API_KEY`, `/login venice` explains which variable to export
instead, because a stored key would override the environment. Add fallbacks with `VENICE_API_KEY_2`,
`VENICE_API_KEY_3`, ... (each may also be a comma- or whitespace-separated list):

```bash
export VENICE_API_KEY=key-1
export VENICE_API_KEY_2=key-2
```

In the active profile's `auth.json`, provider-scoped values take precedence over the process
environment for the same fallback number.

```json
{
  "venice": {
    "type": "api_key",
    "key": "key-1",
    "env": { "VENICE_API_KEY_2": "key-2", "VENICE_API_KEY_3": "key-3" }
  }
}
```

## Automatic failover

Rotation is transparent and costs no extra requests in normal use: when Venice rejects a request
with HTTP status 402 (`INSUFFICIENT_BALANCE`, `API_KEY_USD_SPEND_LIMIT_EXCEEDED`, or
`API_KEY_DIEM_SPEND_LIMIT_EXCEEDED`), the request is retried once on the next key. The switch is
remembered for the process lifetime, so later requests go straight to the working key. When every
key fails, the next request returns to your selected key, or the primary when none is selected.
Restart Pi to retry the primary key after topping it up.

Rotation applies to [decision model](models.md#decision-models), [image generation and editing](images.md)
and [Venice tool](tools.md) requests the same way it does to chat requests.

Only the HTTP status counts, never the error text: an error that mentions a balance or 402, such as
one inside a response that has already started streaming, does not switch keys. Rotation needs Pi
1.6.1 or later, the first version that reports the status of failed responses to the provider;
older versions pass the 402 through without trying the next key.

Venice does not need Pi's `authHeader` setting, since the key is already sent as
`Authorization: Bearer`. If it is set, the header follows the key through failover and `/venice-key`.
A request whose `Authorization` header (from `headers` in `models.json`) carries any other
credential is sent as configured and never rotated: switching keys could not change it.

## Choosing the active key

Run `/venice-key` to pick which key a request starts with, or `/venice-key 2` to select by number.
The selector lists each key's source (stored credential, `VENICE_API_KEY_2`, ...), shows only the
last four characters, and marks the current key. The choice is persisted in
`~/.pi/agent/venice-keys.json` as a SHA-256 fingerprint (not the key itself) and is restored on the
next start. Automatic failover still advances to the next key; when all keys fail, the next request
returns to your selected key. Run `/venice-key 1` to go back to the primary.
