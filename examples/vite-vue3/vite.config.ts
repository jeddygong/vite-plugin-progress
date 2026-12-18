import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import progress from 'vite-plugin-progress';
import { fileURLToPath } from 'node:url';

// https://vitejs.dev/config/
export default defineConfig({
    resolve: {
        alias: {
            '@': fileURLToPath(new URL('./src', import.meta.url))
        }
    },
    plugins: [vue(), progress({
        format: 'Building [:bar] :percent',
        total: 200,
        width: 60,
        complete: '=',
        incomplete: '-',
    })],
    server: {
        port: 8080,
        hmr: {
            host: 'localhost',
            port: 8080
        },
        proxy: {
            '/api': {
                target: 'your https address',
                changeOrigin: true,
                rewrite: (path: string) => path.replace(/^\/api/, '')
            }
        }
    }
});
