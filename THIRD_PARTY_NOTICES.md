# Third-Party Notices

This project incorporates and builds upon the following open-source components and references:

## 1. Dubias / lm-detector (`Ikaleio/dubias`)
- Repository: https://github.com/Ikaleio/dubias (https://lm.ikale.io/)
- License: MIT License (Copyright (c) 2026 xqy2006 / Ikaleio contributors; algorithm inspiration from `xqy2006/ModelTrace`)
- Files adapted/included:
  - `src/engines/dubias/*` (11-language challenge templates, `shared-detector-v2` feature extraction, 3-metric sequence screening, shortlist WASM rerank kernel `rerank.ts`/`rerank-wasm.ts` from `b721cd5`, ranking & calibration math, differential tokenizer active-learning & Bayesian posterior)
  - `data/tokenizer_bank.json` (`tokenizer-bank-v1`, 72 probes, 62 open tokenizer classes)
- Challenge generation, parsing, feature extraction, ranking formulas, and tokenizer Bayesian math follow `Ikaleio/dubias` `main`.

## 2. Magpie Ecosystem References
- `yetone/magpie` plugin page/service/bridge contract (`_magpie/bridge.js`, `_magpie/service/` subpath proxy, `MAGPIE_ADDR` normalization).
- `@magpie-community/page-pelican-bench`, `@magpie-community/page-fingerprint`, `xiaopeng66/magpie-model-lab`, `fengcyborg/magpie-pelican-hour`, `FibonaAI/llm-mini-bench`, `Zelayan/magpie-model-eval`, and `ppz102524/PelicanBench` for architectural patterns and evaluation concepts.

## 3. Bundled Pure-JS Runtime Libraries
- `fzstd` (MIT): pure JavaScript Zstandard decompression for Dubias reference bank chunks.
- `gifenc` (MIT): pure JavaScript browser-side GIF encoder for headless/Docker-compatible pelican animation export.
