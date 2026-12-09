// Types for env.mjs, so the TypeScript tests can import it.
export function setting(name: string, options?: { required?: true }): string;
export function setting(name: string, options: { required: false }): string | undefined;
export function hostOf(url: string): string;
