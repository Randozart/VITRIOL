import { asset } from '$app/paths';

/**
 * Prefix an app-relative API path with SvelteKit's configured base/assets path.
 * SvelteKit 3 removed the public `base` export from `$app/paths`; `asset`
 * preserves the same base-prefix behavior without hard-coding the mount path.
 */
export function appPath(path: string): string {
	const relative = path.replace(/^\/+/, '');

	return asset(relative as Parameters<typeof asset>[0]);
}
