import { defineConfig } from 'vite';
import progress from 'vite-plugin-progress';

export default defineConfig({
    plugins: [progress(), progress({ width: 20, stream: process.stderr })],
});
