type Handler<Context> = (this: Context, ...args: unknown[]) => unknown;

// Vite and Rollup accept nested plugin arrays, promises and object-form hooks.
// Keep the user's plugin reusable (including frozen plugins) and preserve hook order.
export function wrapHooks<Context>(
    names: string[],
    wrap: (handler: Handler<Context>, name: string) => Handler<Context>,
) {
    return function track<T>(plugin: T): T {
        if (Array.isArray(plugin)) return plugin.map(track) as T;
        if (plugin instanceof Promise) return plugin.then(track) as T;
        if (!plugin || typeof plugin !== 'object') return plugin;

        let descriptors: PropertyDescriptorMap | undefined;
        for (const name of names) {
            const hook = Reflect.get(plugin as object, name);
            const handler = typeof hook === 'function' ? hook : hook?.handler;
            if (typeof handler !== 'function') continue;
            const wrapped = wrap(handler, name);
            const value = typeof hook === 'function' ? wrapped : { ...hook, handler: wrapped };
            descriptors ??= Object.getOwnPropertyDescriptors(plugin);
            descriptors[name] = { value, enumerable: true, configurable: true, writable: true };
        }
        return descriptors ? Object.create(Object.getPrototypeOf(plugin), descriptors) : plugin;
    };
}
