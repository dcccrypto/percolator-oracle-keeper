# v22d-layout-probe

Prints `core::mem::offset_of!` / `size_of` for the engine structs that make up a v2.2 market account
(`MarketGroupV16HeaderAccount`, `V16ConfigAccount`, `AssetStateV16Account`, `EngineAssetSlotV16Account`).
Its output is `src/test-fixtures/v22d-rust-offsets.json`, which `src/market-layout-v22d.test.ts` pins the keeper's
4,107-byte (variant D) offsets against.

Committed output: engine `dcccrypto/percolator` `feat/v22-engine-rc23-2026-10-22` @ `e474de3d` (the `../percolator`
path dependency of `percolator-prog` `feat/v22-rc23-2026-10-22` @ `33372277`), 2026-12-07.

Regenerate (engine checked out as a sibling of this repo, at the commit the wrapper builds with):

```sh
cd scripts/v22d-layout-probe
cargo run -q > /tmp/v22d-probe.txt
python3 - <<'PY'
import json
d = {k: int(v) for k, v in (l.split() for l in open("/tmp/v22d-probe.txt"))}
j = json.load(open("../../src/test-fixtures/v22d-rust-offsets.json"))
j["offsets"] = d
json.dump(j, open("../../src/test-fixtures/v22d-rust-offsets.json", "w"), indent=2)
PY
```

Read-only: it compiles the engine crate as a library and prints numbers; it sends nothing anywhere.
