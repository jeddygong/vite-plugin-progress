import { wrapHooks } from './hooks';

// Rollup validates assets after generateBundle, without passing validation
// errors to closeBundle. Assets awaiting a source aren't in the bundle yet.
interface EmissionContext {
    emitFile(file: { type: string; source?: unknown; fileName?: string }): string;
    getModuleInfo(id: string): unknown;
}

const inputHooks = [
    'buildStart', 'resolveId', 'resolveDynamicImport', 'load', 'shouldTransformCachedModule',
    'transform', 'moduleParsed', 'buildEnd',
];
const hooks = [
    ...inputHooks,
    'renderStart', 'banner', 'footer', 'intro', 'outro', 'renderDynamicImport', 'resolveFileUrl',
    'resolveImportMeta', 'augmentChunkHash', 'renderChunk', 'generateBundle',
];

export function createAssetTracker() {
    // Rollup binds getModuleInfo to the graph and shares it across that graph's
    // plugin contexts, including output plugins shared by concurrent workers.
    const graphs = new WeakMap<EmissionContext['getModuleInfo'], { input: Set<string>; output: Set<string> }>();
    const contexts = new WeakMap<EmissionContext, EmissionContext>();
    const outputContexts = new WeakMap<EmissionContext, EmissionContext>();

    // Keep the original plugin and Rollup context intact, including hook options
    // and the transform hook's separate emitFile implementation.
    const track = wrapHooks<EmissionContext>(hooks, (handler, name) => {
        const inputHook = inputHooks.includes(name);
        const proxies = inputHook ? contexts : outputContexts;
        return function (...args) {
            let context = proxies.get(this);
            if (!context) {
                const emitFile: EmissionContext['emitFile'] = file => {
                    const id = this.emitFile(file);
                    if (file.type === 'asset' && file.source === undefined && file.fileName === undefined) {
                        let references = graphs.get(this.getModuleInfo);
                        if (!references) {
                            references = { input: new Set(), output: new Set() };
                            graphs.set(this.getModuleInfo, references);
                        }
                        (inputHook ? references.input : references.output).add(id);
                    }
                    return id;
                };
                context = new Proxy(this, {
                    get: (target, key) => key === 'emitFile' ? emitFile : Reflect.get(target, key),
                });
                proxies.set(this, context);
            }
            return handler.apply(context, args);
        };
    });

    return {
        track,
        // An input asset needs a source in every format. Assets created while
        // rendering belong only to the current output.
        ready(context: { getFileName(id: string): string; getModuleInfo(id: string): unknown }) {
            const references = graphs.get(context.getModuleInfo);
            if (!references) return true;
            const { input, output } = references;
            try {
                for (const id of input) context.getFileName(id);
                for (const id of output) context.getFileName(id);
                return true;
            } catch {
                // Let Rollup throw its original ASSET_SOURCE_MISSING error.
                return false;
            } finally {
                output.clear();
            }
        },
    };
}
