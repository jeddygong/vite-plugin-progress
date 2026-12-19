type Handler<Context> = (this: Context, ...args: unknown[]) => unknown;

export function mapPlugins<T>(plugin: T, visit: (plugin: object) => object): T {
    if (Array.isArray(plugin)) return plugin.map(child => mapPlugins(child, visit)) as T;
    if (plugin instanceof Promise) return plugin.then(child => mapPlugins(child, visit)) as T;
    return plugin && typeof plugin === 'object' ? visit(plugin) as T : plugin;
}

// Vite and Rollup accept nested plugin arrays, promises and object-form hooks.
// Keep the user's plugin reusable (including frozen plugins) and preserve hook order.
export function wrapHooks<Context>(
    names: string[],
    wrap: (handler: Handler<Context>, name: string) => Handler<Context>,
) {
    return <T>(plugins: T): T => mapPlugins(plugins, plugin => {
        let descriptors: PropertyDescriptorMap | undefined;
        for (const name of names) {
            const hook = Reflect.get(plugin, name);
            const handler = typeof hook === 'function' ? hook : hook?.handler;
            if (typeof handler !== 'function') continue;
            const wrapped = wrap(handler, name);
            const value = typeof hook === 'function' ? wrapped : { ...hook, handler: wrapped };
            descriptors ??= Object.getOwnPropertyDescriptors(plugin);
            descriptors[name] = { value, enumerable: true, configurable: true, writable: true };
        }
        if (!descriptors) return plugin;
        const wrapped = Object.create(Object.getPrototypeOf(plugin), descriptors);
        // A worker output plugin can expose its name or hooks through a getter
        // backed by a private field. Only the original instance owns that field.
        return new Proxy(wrapped, { get: (target, key) => Reflect.get(target, key, plugin) });
    });
}
