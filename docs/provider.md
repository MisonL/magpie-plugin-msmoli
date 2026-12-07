# Why its own provider, with no models

The plugin registers `msmoli` instead of riding on the built-in `modelscope`
preset:

1. magpie renames a plugin id that collides with a preset to `<id>-plugin`, so
   a plugin called `modelscope` would not be the same provider anyway.
2. **Safety.** magpie's gateway passes over an account whose usage window reads
   as used up. If a check-in plugin served the provider chat routes through,
   reporting 100% would take the whole chat path out of magpie.

So chat keeps using the `modelscope` preset with your API key, and this plugin
only carries the sign-in its check-in runs as. The Providers page shows both:

| | `ModelScope` (preset) | `ModelScope 魔粒` (this plugin) |
|---|---|---|
| Serves chat models | yes | no; `magpie models` never lists it |
| Usage card | none (no balance endpoint) | the credit balance and today's spend |
| Check-in | not built in | once a day |
| Used by the gateway | yes | no, so a card at 100% can't block chat |

Its row reads 未暴露模型 / no models exposed until told it serves none on
purpose; `magpie provider models msmoli none` (see [Install](install.md)) makes
it read 仅看用量 / usage only. Either way nothing is served.

Entering the same `ms-` token in both is expected: a preset keeps its key in
`providers.json`, a plugin in `plugin-auth.json`. They fail independently;
remove either and the other keeps working. International accounts are extra
accounts under the same `msmoli` row, not new rows.

> [!TIP]
> The preset's card is empty because ModelScope's inference API has no balance
> endpoint, so the gateway only learns the credits are gone from the vendor's
> `429 insufficient balance`. You can give the preset a reading: in its editor,
> set Balance URL `https://modelscope.cn/openapi/v1/magicubes/balance` and
> Balance field `data.available_balance`. `magpie quota modelscope` then shows a
> number.

[Back to README](../README.md)
