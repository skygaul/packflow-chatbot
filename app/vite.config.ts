import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'

/**
 * Content Security Policy for the deployed site. GitHub Pages cannot set response headers, so it goes in a meta tag.
 * Build only: the dev server injects inline styles that this policy would block.
 * - connect-src https: — the model server address is typed in by each visitor (ngrok etc.), and models come from Hugging Face.
 *   localhost is allowed for a model server on the same machine.
 * - 'wasm-unsafe-eval' and blob: — ONNX Runtime compiles WebAssembly and loads its glue code from a blob URL.
 *   Only this site's own scripts can create blob URLs, so no outside script source is allowed.
 * - font-src data: — Vite inlines small font files as data URIs.
 */
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval' blob:",
  "worker-src 'self' blob:",
  "style-src 'self' https://api.fontshare.com",
  "font-src 'self' data: https://cdn.fontshare.com",
  "img-src 'self' data:",
  "connect-src 'self' https: http://localhost:* http://127.0.0.1:*",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ')

function csp(): Plugin {
  return {
    name: 'pf-csp',
    apply: 'build',
    transformIndexHtml: (html) =>
      html.replace('<meta charset="UTF-8" />', `<meta charset="UTF-8" />\n    <meta http-equiv="Content-Security-Policy" content="${CSP}" />`),
  }
}

// GitHub Pages serves the site under /<repository name>/. The deploy workflow passes that path in PF_BASE;
// local dev and preview stay at '/'.
export default defineConfig({
  base: process.env.PF_BASE ?? '/',
  plugins: [react(), csp()],
})
