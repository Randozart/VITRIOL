# Third-party notices

## OmniRoute

- Project: OmniRoute — local AI gateway
- Upstream: https://github.com/diegosouzapw/OmniRoute
- Copyright: Copyright (c) 2026 diegosouzapw
- License: MIT
- Vendored install: `~/.vitriol/vendor/omniroute/node_modules/omniroute`
- Pinned version: 3.8.53
- Usage: Officina's **Caduceus** gateway integration. OmniRoute remains a
  separately installed MIT-licensed dependency; the upstream license text is
  retained at the vendor path above.

The MIT License permits use, copy, modification, merger, publication,
distribution, sublicensing, and sale, provided the copyright notice and
permission notice are included. The software is provided "as is", without
warranty of any kind.

## OmniRoute license text

```
MIT License

Copyright (c) 2026 diegosouzapw

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## imagegen skill (adapted from Codex)

- Project: OpenAI Codex `imagegen` skill
- Upstream: local Codex installation (`~/.codex/skills/.system/imagegen/`)
- License: Apache License 2.0 (full text retained at
  `officina/.pi/extensions/imagegen/skills/imagegen/LICENSE.txt`)
- Usage: Officina's `imagegen` extension adapts the prompt schema, workflow
  rules, and selected reference guidance for its `image_generate` tool and
  GPT/Gemini provider toggle. The original skill's `LICENSE.txt` and
  `references/prompting.md`, `references/sample-prompts.md` are retained with
  attribution; the provider implementation is original Officina code.
