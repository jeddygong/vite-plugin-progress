type Handler<Context> = (this: Context, ...args: unknown[]) => unknown;

export function mapPlugins<T>(plugin: T, visit: (plugin: object) => object): T {
    if (Array.isArray(plugin)) return plugin.map(child => mapPlugins(child, visit)) as T;
    if (plugin instanceof Promise) return plugin.then(child => mapPlugins(child, visit)) as T;
    return plugin && typeof plugin === 'object' ? visit(plugin) as T : plugin;
}

function overrideProperties(source: object, overrides: Record<string, unknown>): object {
    // Keep a separate target so even a frozen handler can be wrapped. Mirror
    // the source's own keys for bundlers that spread or enumerate plugins.
    const view = Object.create(Object.getPrototypeOf(source), Object.getOwnPropertyDescriptors(overrides));
    for (const key of Reflect.ownKeys(source)) {
        if (Object.hasOwn(view, key)) continue;
        const property = Reflect.getOwnPropertyDescriptor(source, key);
        if (!property) continue;
        Object.defineProperty(view, key, {
            enumerable: property.enumerable,
            configurable: property.configurable,
            get: () => Reflect.get(source, key),
            set: property.writable || property.set ? value => { Reflect.set(source, key, value); } : undefined,
        });
    }
    // Look up inherited and virtual properties on the source too. Each layer
    // observes the preceding wrapper's handlers and the original proxy/getters.
    return new Proxy(view, {
        get: (target, key, receiver) => Object.hasOwn(target, key) ? Reflect.get(target, key, receiver) : Reflect.get(source, key),
        has: (target, key) => Object.hasOwn(target, key) || Reflect.has(source, key),
    });
}

// Vite and Rollup accept nested plugin arrays, promises and object-form hooks.
// Keep the user's plugin reusable (including frozen plugins) and preserve hook order.
export function wrapHooks<Context>(
    names: string[],
    wrap: (handler: Handler<Context>, name: string) => Handler<Context>,
) {
    return <T>(plugins: T): T => mapPlugins(plugins, plugin => {
        let overrides: Record<string, unknown> | undefined;
        for (const name of names) {
            const hook = Reflect.get(plugin, name);
            const handler = typeof hook === 'function' ? hook : hook?.handler;
            if (typeof handler !== 'function') continue;
            const wrapped = wrap(handler, name);
            overrides ??= {};
            overrides[name] = typeof hook === 'function' ? wrapped : overrideProperties(hook, { handler: wrapped });
        }
        return overrides ? overrideProperties(plugin, overrides) : plugin;
    });
}
