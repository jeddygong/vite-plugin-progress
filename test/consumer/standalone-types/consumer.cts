import plugin = require('vite-plugin-progress');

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
