import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const API_URL = process.env.API_URL ?? 'http://localhost:4000';

export default defineConfig({
  plugins: [react()],
  server: { port: 5173, proxy: { '/api': { target: API_URL, changeOrigin: true } } },
  preview: { port: 5173, proxy: { '/api': { target: API_URL, changeOrigin: true } } },
});
