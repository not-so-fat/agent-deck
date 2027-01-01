import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'path'

// https://vite.dev/config/
export default defineConfig({
  // Relative asset URLs so one production build serves both the origin
  // root and any proxy mount prefix: with the default '/' base the build
  // emits /assets/..., which a prefix-only proxy (serving just /app/)
  // never routes, so the app never boots. Relative URLs resolve against
  // the runtime <base> injected by index.html, which pins them to the
  // detected mount (or / at the root).
  base: './',
  publicDir: path.resolve(__dirname, '../../assets'),
  plugins: [react()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
    dedupe: ["react", "react-dom"],
  },
  server: {
    port: 3000,
    proxy: {
      '/api': {
        target: 'http://localhost:8000',
        changeOrigin: true,
      },
      '/ws': {
        target: 'ws://localhost:8000',
        ws: true,
      },
    },
  },
})
