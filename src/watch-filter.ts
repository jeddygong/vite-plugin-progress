import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import type { Rolldown } from 'vite';

async function loadRolldown(): Promise<typeof Rolldown> {
    const fromPlugin = createRequire(__filename);
    const fromVite = createRequire(fromPlugin.resolve('vite/package.json'));
    return import(pathToFileURL(fromVite.resolve('rolldown')).href);
}

export function createWatchFilter(watch: Rolldown.WatcherOptions) {
    function expressions(kind: 'include' | 'exclude', patterns: Rolldown.WatcherOptions['include']) {
        const list = !patterns ? [] : Array.isArray(patterns) ? patterns : [patterns];
        return list.map(pattern => ({
            kind,
            expr: { kind: 'importerId' as const, pattern, params: { cleanUrl: false } },
        }));
    }
    const rules = [...expressions('exclude', watch.exclude), ...expressions('include', watch.include)];
    if (!rules.length) return;

    let engine: ReturnType<typeof loadRolldown> | undefined;
    return async function match(paths: string[], cwd: string) {
        const accepted = new Set<string>();
        if (!paths.length) return accepted;
        // Match one batch in an isolated in-memory graph, using Vite's own
        // version of Rolldown. Importer filters share the watcher's native
        // matcher and accept the original path spelling, even for missing files.
        // No application resolver, external option or transform sees this graph.
        const { rolldown } = await (engine ??= loadRolldown());
        const probe = '\0watch-probe';
        const hit = '\0watch-match';
        const bundle = await rolldown({
            cwd, input: '\0watch-entry', logLevel: 'silent',
            plugins: [
                { name: 'match-watch-path', resolveId: { filter: rules, handler(source) {
                    if (source === probe) return { id: hit, external: true };
                } } },
                {
                    name: 'classify-watch-paths',
                    async buildStart() {
                        await Promise.all(paths.map(async path => {
                            if ((await this.resolve(probe, path, { skipSelf: false }))?.id === hit) accepted.add(path);
                        }));
                    },
                    resolveId(id) { return id === probe ? { id, external: true } : id; },
                    load() { return 'export {}'; },
                },
            ],
        });
        try {
            await bundle.generate({});
        } finally {
            await bundle.close();
        }
        return accepted;
    };
}
