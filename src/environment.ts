import type { Plugin, ResolvedConfig } from 'vite';
import type { Build } from './build';

type BuildEnvironment = { name: string; config: object };

// Vite 6+ runs a separate build for each environment and worker.
export function createEnvironments(create: () => Build, legacySetup: Plugin) {
    const builds = new WeakMap<BuildEnvironment, Build>();

    function environmentBuild(environment: BuildEnvironment) {
        let build = builds.get(environment);
        if (!build) {
            build = create();
            build.configure(environment.config as ResolvedConfig, environment.name, 'environment');
            builds.set(environment, build);
        }
        return build;
    }

    const setup: Plugin = {
        ...legacySetup,
        applyToEnvironment(environment) {
            return environmentBuild(environment).setup;
        },
    };

    return {
        install(config: ResolvedConfig & { mainConfig?: ResolvedConfig }) {
            // The bundler selects options hooks before calling any of them.
            // Register after the resolved plugins so post options can add hooks
            // before we install the completion plugin.
            // Vite 5 and 6 expose the parent list in a worker's configResolved.
            // Install their worker setup when the actual worker list is available.
            if (!config.isWorker || config.plugins !== config.mainConfig?.plugins) {
                (config.plugins as Plugin[]).push(setup);
            }
        },

        apply(environment: BuildEnvironment) {
            // A builder may reuse the top-level plugin for concurrent environments.
            const build = environmentBuild(environment);
            const config = environment.config as ResolvedConfig;
            // Vite 6 exposes the real worker list here, after configResolved.
            if (config.isWorker && !config.plugins.includes(setup) && !config.plugins.includes(build.setup)) {
                (config.plugins as Plugin[]).push(build.setup);
            }
            return build.hooks;
        },
    };
}
