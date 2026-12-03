import { env } from '@huggingface/transformers'

/**
 * Model file cache in the browser's private file storage (OPFS), used in place of the browser Cache API.
 *
 * Why: the embedding model's weight file (model_quantized.onnx_data, about 300MB) failed to go into the
 * Cache API ("Failed to execute 'put' on 'Cache': Unexpected internal error"), so it was downloaded again on
 * every page load. OPFS stores a file that size without trouble (302MB written in about 0.5s, read in 0.14s).
 *
 * A file counts as stored only once its ".ok" marker exists, so a download cut off halfway (tab closed)
 * is never read back as a model. Browsers without OPFS writable files keep transformers.js's default cache.
 */
const DIR = 'pf-model-cache'
let missed = false

/** Whether any model file was not in the cache during this page load (i.e. something is being downloaded). */
export const hadCacheMiss = () => missed

async function folder() {
  const root = await navigator.storage.getDirectory()
  return root.getDirectoryHandle(DIR, { create: true })
}

/** File name for a cache key (a URL): SHA-256 hex, so any URL becomes a short, safe name */
async function nameFor(key: string) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key))
  return Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('')
}

const keyOf = (k: RequestInfo | URL) => (typeof k === 'string' ? k : k instanceof URL ? k.href : k.url)

export const opfsCache = {
  async match(request: RequestInfo | URL): Promise<Response | undefined> {
    try {
      const dir = await folder()
      const name = await nameFor(keyOf(request))
      await dir.getFileHandle(`${name}.ok`)
      const file = await (await dir.getFileHandle(name)).getFile()
      return new Response(file, { headers: { 'content-length': String(file.size) } })
    } catch {
      missed = true
      return undefined
    }
  },

  async put(request: RequestInfo | URL, response: Response): Promise<void> {
    const dir = await folder()
    const name = await nameFor(keyOf(request))
    await dir.removeEntry(`${name}.ok`).catch(() => {})
    const handle = await dir.getFileHandle(name, { create: true })
    const writable = await handle.createWritable()
    try {
      if (response.body) await response.body.pipeTo(writable)
      else await writable.close()
    } catch (e) {
      await dir.removeEntry(name).catch(() => {})
      throw e
    }
    await dir.getFileHandle(`${name}.ok`, { create: true })
  },
}

function opfsWritable(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    typeof navigator.storage?.getDirectory === 'function' &&
    typeof FileSystemFileHandle !== 'undefined' &&
    'createWritable' in FileSystemFileHandle.prototype
  )
}

// Browser only (page or Web Worker): Node scripts keep transformers.js's own file cache and settings.
const inBrowser = typeof window !== 'undefined' || typeof (globalThis as { WorkerGlobalScope?: unknown }).WorkerGlobalScope !== 'undefined'
if (inBrowser) env.allowLocalModels = false
if (inBrowser && opfsWritable()) {
  env.useCustomCache = true
  env.customCache = opfsCache
  // The old Cache API copy is no longer read; free its space (it held up to about 320MB).
  if (typeof caches !== 'undefined') caches.delete('transformers-cache').catch(() => {})
}
