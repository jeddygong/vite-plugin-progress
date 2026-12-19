import type { Plugin, ResolvedConfig } from 'vite';
import { createAssetTracker } from './assets';

// A Vite config and its worker can load different package entries or spread
// a plugin into a new object. Carry the setup across both boundaries.
export const legacyWorkerSetup = Symbol.for('vite-plugin-progress:legacy-worker-setup');
const observedWorkerFactories = new WeakSet<ResolvedConfig['worker']>();

export function registerLegacyWorkerSetup(plugin: Plugin, setup: Plugin) {
    Object.defineProperty(plugin, legacyWorkerSetup, { value: setup, enumerable: true });
}

export function prepareLegacyWorkers(worker: ResolvedConfig['worker']) {
    if (observedWorkerFactories.has(worker)) return;
    observedWorkerFactories.add(worker);
    // Vite 5 returns a fresh array of resolved plugins for each worker, but
    // passes the parent's list to the worker's configResolved hook.
    const options = worker as unknown as { plugins(chain: string[]): Promise<Plugin[]> };
    const createPlugins = options.plugins;
    options.plugins = async chain => {
        const plugins = await createPlugins(chain);
        const resolved = [...plugins];
        for (const plugin of plugins) {
            const setup = Reflect.get(plugin, legacyWorkerSetup) as Plugin | undefined;
            if (setup && !resolved.includes(setup)) resolved.push(setup);
        }
        return resolved;
    };
}

// All workers of a project share the same worker output options. Record the
// generated output itself so concurrent workers can use one output observer.
const generatedWorkerOutputs = new WeakSet<object>();
export const workerAssets = createAssetTracker();
const workerOutputEnd = {
    name: 'vite-plugin-progress:worker-output',
    generateBundle: {
        order: 'post',
        handler(output) {
            if (workerAssets.ready(this)) generatedWorkerOutputs.add(output);
        },
    },
} satisfies Plugin;

export function workerOutputGenerated(output: object | undefined): boolean {
    return output !== undefined && generatedWorkerOutputs.has(output);
}

export function observeWorkerOutput(options: ResolvedConfig['worker']['rollupOptions'], rollup: boolean) {
    const output = Array.isArray(options.output) ? options.output[0] : options.output;
    const plugins = output?.plugins;
    const list = Array.isArray(plugins) ? plugins : plugins ? [plugins] : [];
    if (list.at(-1) === workerOutputEnd) return;
    const others = list.filter(plugin => plugin !== workerOutputEnd);
    const tracked = { ...output, plugins: [...(rollup ? workerAssets.track(others) : others), workerOutputEnd] };
    options.output = Array.isArray(options.output) ? [tracked, ...options.output.slice(1)] : tracked;
}
