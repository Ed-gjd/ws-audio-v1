import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    host: true, port: 5194,
    proxy: {
      '/ws': { target: 'ws://127.0.0.1:8105', ws: true },
    },
  },
  build: { outDir: 'dist' }
})
