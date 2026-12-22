import adapter from '@sveltejs/adapter-static';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import { mdsvex } from 'mdsvex';

// CMake sets LLAMA_UI_OUT_DIR to the staging dir under the build tree; manual
// `npm run build` runs without the env var default to ./dist.
const outDir = process.env.LLAMA_UI_OUT_DIR ?? './dist';
/** @type {import('@sveltejs/kit/vite').Config} */
const config = {
	adapter: adapter({
		assets: outDir,
		fallback: 'index.html',
		pages: outDir,
		precompress: false,
		strict: true
	}),
	alias: { $lib: 'src/lib' },
	extensions: ['.svelte', '.svx'],
	output: {
		bundleStrategy: 'single'
	},
	paths: {
		relative: true
	},
	// Consult https://svelte.dev/docs/kit/integrations
	// for more information about preprocessors
	preprocess: [vitePreprocess(), mdsvex()],

	router: { type: 'hash' }
};

export default config;
