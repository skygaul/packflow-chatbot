import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// GitHub Pages serves the site under /<repository name>/. The deploy workflow passes that path in PF_BASE;
// local dev and preview stay at '/'.
export default defineConfig({
  base: process.env.PF_BASE ?? '/',
  plugins: [react()],
})
