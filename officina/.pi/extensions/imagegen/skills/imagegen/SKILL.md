---
name: "imagegen"
description: "Generate or edit raster images with the configured GPT or Gemini image provider. Use for bitmap assets, mockups, illustrations, textures, or image edits; prefer editing existing SVG/vector/code-native assets directly instead."
---

# Image Generation (Officina)

Adapted from the Codex `imagegen` skill (Apache-2.0, see `LICENSE.txt`).
Officina routes generation through the `image_generate` tool and the
`/image-provider` toggle; GPT is the default, Gemini is the alternative.

## Provider choice

- Check the active provider with `/image-provider` (bare shows/chooses it).
- Change it with `/image-provider gpt` or `/image-provider gemini`.
- A single call may override with `provider: "gpt"` or `"gemini"`; do not
  silently switch providers on failure.
- GPT uses `OPENAI_API_KEY` (Images API) or a Pi ChatGPT OAuth credential;
  Gemini uses `GEMINI_API_KEY` / `GOOGLE_API_KEY` (Nano Banana Interactions API).

## Workflow

1. Decide intent: **generate** a new image or **edit** an existing one.
2. Collect inputs: prompt, exact text/constraints, optional local reference
   paths (each labeled by role: reference, edit target, style input).
3. Choose the provider/model if the user asked for one; otherwise use the
   configured default. Do not switch models silently.
4. Call `image_generate`:
   - `prompt`: structured prompt (see schema below)
   - optional `reference_paths`: local files for references or edits
   - optional `provider`, `size`, `aspect_ratio`, `image_size`, `quality`,
     `background`, `output_format`, `out_path`, `save_dir`
5. The tool validates the bytes, saves non-destructively under
   `output/imagegen/` (unless `out_path`/`save_dir` is given), and returns the
   path, dimensions, provider and model. It does not overwrite existing files.
6. Inspect the result when quality matters (the model may use `read` on the
   returned path if it has vision); iterate with a single targeted change.
7. Report the final saved path(s), the final prompt, and which provider/model
   was used.

## Prompt schema

Use only the lines that help; do not invent extra content:

```text
Use case: <photorealistic-natural | product-mockup | ui-mockup | logo-brand | illustration-story | stylized-concept | ...>
Asset type: <where the asset will be used>
Primary request: <user's main prompt>
Input images: <Image 1: role; Image 2: role>
Scene/backdrop: <environment>
Subject: <main subject>
Style/medium: <photo/illustration/3D/etc>
Composition/framing: <wide/close/top-down; placement>
Lighting/mood: <lighting + mood>
Color palette: <palette notes>
Text (verbatim): "<exact text>"
Constraints: <must keep/must avoid>
Avoid: <negative constraints>
```

For edits, state invariants explicitly (`change only X; keep Y unchanged`).
For transparent output, prefer Gemini Nano Banana 3's transparent background
or ask for a clean cutout and verify alpha; never promise transparency for a
provider/model that cannot produce it.

## Provider notes

- **GPT** (`gpt-image-2` by default, `OFFICINA_GPT_IMAGE_MODEL` overrides):
  `size` accepts standard sizes or `auto`; `quality` is `low|medium|high|auto`;
  `output_format` is `png|jpeg|webp`; reference images use the edits endpoint.
- **Gemini** (`gemini-nano-banana-3` by default,
  `OFFICINA_GEMINI_IMAGE_MODEL` overrides): use `aspect_ratio` (e.g. `16:9`),
  `image_size` (`1K|2K|4K`), `background` (`auto|opaque|transparent`), and
  `output_format`; reference images are sent as input image blocks.

## Output rules

- Prefer project-local `output/imagegen/` for final assets; use `save_dir` or
  `out_path` when the project has a specific asset location.
- Never overwrite an existing asset unless the user asked for replacement;
  the store versions filename collisions automatically (`-v2`, …).
- Do not leave project-referenced assets only in a cache directory.
- Never print API keys or full request headers.

See `references/prompting.md` and `references/sample-prompts.md` for shared
prompt guidance and examples.
