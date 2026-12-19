import { wrapHooks } from './hooks';

// Rollup validates assets after generateBundle, without passing validation
// errors to closeBundle. Assets awaiting a source aren't in the bundle yet.
interface EmissionContext {
    emitFile(file: { type: string; source?: unknown; fileName?: string }): string;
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
    const input = new Set<string>();
    const output = new Set<string>();
    const contexts = new WeakMap<EmissionContext, EmissionContext>();

    // Keep the original plugin and Rollup context intact, including hook options
    // and the transform hook's separate emitFile implementation.
    const track = wrapHooks<EmissionContext>(hooks, (handler, name) => {
        const references = inputHooks.includes(name) ? input : output;
        return function (...args) {
            let context = contexts.get(this);
            if (!context) {
                const emitFile: EmissionContext['emitFile'] = file => {
                    const id = this.emitFile(file);
                    if (file.type === 'asset' && file.source === undefined && file.fileName === undefined) {
                        references.add(id);
                    }
                    return id;
                };
                context = new Proxy(this, {
                    get: (target, key) => key === 'emitFile' ? emitFile : Reflect.get(target, key),
                });
                contexts.set(this, context);
            }
            return handler.apply(context, args);
        };
    });

    return {
        track,
        reset() {
            input.clear();
            output.clear();
        },
        // An input asset needs a source in every format. Assets created while
        // rendering belong only to the current output.
        ready(context: { getFileName(id: string): string }) {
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
