import type { Plugin, ResolvedConfig, Rolldown } from 'vite';
import type { Build } from './build';
import { legacyWorkerSetup, prepareLegacyWorkers } from './worker';

export type BundleOptions = { output?: Rolldown.OutputOptions | Rolldown.OutputOptions[] };
type PrepareOutputs = (bundle: BundleOptions) => void;
const legacyOutputPreparers = new WeakMap<ResolvedConfig['build'], Set<PrepareOutputs>>();

export function prepareLegacyOutputs(build: ResolvedConfig['build'], prepare: PrepareOutputs) {
    const registered = legacyOutputPreparers.get(build);
    if (registered) {
        registered.add(prepare);
        return;
    }
    const preparers = new Set([prepare]);
    legacyOutputPreparers.set(build, preparers);
    let rollupOptions = build.rollupOptions;
    // Vite 5 copies each output before running options hooks, and it awaits
    // configResolved hooks in parallel. Prepare the outputs when Vite reads them.
    Object.defineProperty(build, 'rollupOptions', {
        configurable: true,
        enumerable: true,
        get() {
            for (const prepare of preparers) prepare(rollupOptions);
            return rollupOptions;
        },
        set(options: typeof rollupOptions) {
            rollupOptions = options;
        },
    });
}

/**
 * Vite 5 runs the resolved plugins directly. Give each caller its own build
 * hooks even when concurrent configs share this plugin.
 */
export function configureLegacyBuild(config: ResolvedConfig, shared: Build, create: () => Build) {
    const plugins = config.plugins as Plugin[];
    // A wrapper can delegate to the original hooks. Keep that whole set
    // together: a delegated hook still closes over the original state.
    const index = plugins.findIndex(entry => Reflect.get(entry, legacyWorkerSetup) === shared.setup &&
        Object.entries(shared.hooks).every(([key, hook]) => key === 'name' || Reflect.get(entry, key) === hook));
    const build = index >= 0 ? create() : shared;
    build.configure(config, 'client', 'legacy');
    prepareLegacyWorkers(config.worker);
    if (index >= 0) {
        const original = plugins[index];
        const scoped = { ...original, ...build.hooks, name: original.name };
        plugins[index] = Object.setPrototypeOf(scoped, Object.getPrototypeOf(original));
    }
    plugins.push(build.setup);
}
