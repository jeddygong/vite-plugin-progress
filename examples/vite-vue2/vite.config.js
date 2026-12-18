import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue2'
import progress from 'vite-plugin-progress'

export default defineConfig({
  plugins: [vue(), progress()]
})
