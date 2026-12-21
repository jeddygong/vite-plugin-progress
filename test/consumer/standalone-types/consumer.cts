import plugin = require('vite-plugin-progress');

const stream: plugin.ProgressStream = { write() {} };
const options: plugin.PluginOptions = { stream };
const instance: plugin.ProgressPlugin = plugin.default(options);
// @ts-expect-error Progress hooks are internal.
instance.transform;

plugin.default({
    stream: {
        isTTY: true,
        columns: 80,
        write(text) { return text.length > 0; },
        clearLine() {},
        cursorTo() {},
    },
    callback(bar) {
        bar satisfies plugin.ProgressBar;
        const completed: boolean = bar.complete;
        return completed;
    },
});
