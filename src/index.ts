import type { Plugin, ResolvedConfig } from 'vite';
import { canRedraw, clearProgressLine } from './bar';
import { createBuild } from './build';
import { createEnvironments } from './environment';
import { configureLegacyBuild } from './legacy';
import { resolveSettings } from './settings';
import type { PluginOptions, ProgressPlugin } from './types';
import { withLoggerHooks } from './watch-logger';
import { registerLegacyWorkerSetup } from './worker';

export type { PluginOptions, ProgressBar, ProgressPlugin, ProgressStream } from './types';

// Vite 5 configs have no environments. Vite 8's ResolvedConfig type would rule that out.
type BuildConfig = { root: string; cacheDir: string; logLevel?: string; build: { outDir: string } };

/**
 * Show build progress for each Vite build, including rebuilds in watch mode.
 * @param options Progress bar appearance, output stream and source directory.
 * @returns A plugin that reports build progress through the configured stream.
 */
export default function viteProgressBar(options: PluginOptions = {}): ProgressPlugin {
    const settings = resolveSettings(options);
    const create = () => createBuild(settings);
    const legacy = create();
    const environments = createEnvironments(create, legacy.setup);
    const plugin = {
        ...legacy.hooks,
        enforce: 'pre' as const,
        apply: 'build' as const,
        configResolved: {
            order: 'pre' as const,
            async handler(config: BuildConfig) {
                const resolved = config as ResolvedConfig & { mainConfig?: ResolvedConfig };
                if ((resolved.logLevel ?? 'info') === 'info' && canRedraw(settings.stream)) {
                    Object.assign(config, { logger: withLoggerHooks(resolved.logger, { beforeOutput: () => clearProgressLine(settings.stream) }) });
                }
                await Promise.resolve();
                if (!('environments' in config) && !resolved.isWorker) return configureLegacyBuild(resolved, legacy, create);
                environments.install(resolved);
                // A Vite 5 worker's resolved config exposes its parent's list.
                if (!('environments' in config)) legacy.configure(resolved, 'client', 'legacy');
            },
        },
        applyToEnvironment: environments.apply,
    };
    registerLegacyWorkerSetup(plugin, legacy.setup);
    return plugin satisfies Plugin;
}
