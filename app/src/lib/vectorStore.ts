import type { Chunk, Hit, VectorFile } from './types.ts'

export class VectorStore {
  private byId = new Map<string, Chunk>()
  constructor(private chunks: Chunk[], private file: VectorFile) {
    chunks.forEach((c) => this.byId.set(c.id, c))
  }

  get allChunks() {
    return this.chunks
  }
  get dim() {
    return this.file.dim
  }
  get size() {
    return this.file.ids.length
  }
  get engine() {
    return `${this.file.engine} · ${this.file.model} (${this.file.dtype})`
  }

  /** 벡터가 모두 L2 정규화되어 있으므로 내적 = 코사인 유사도 */
  search(q: number[], k = 10): Hit[] {
    const hits: Hit[] = this.file.vectors.map((v, i) => {
      let s = 0
      for (let j = 0; j < v.length; j++) s += v[j] * q[j]
      return { chunk: this.byId.get(this.file.ids[i])!, score: s }
    })
    return hits.sort((a, b) => b.score - a.score).slice(0, k)
  }
}

export async function loadStore(vectorUrl = 'vectors.onnx.json'): Promise<VectorStore> {
  const base = import.meta.env.BASE_URL
  const [chunks, file] = await Promise.all([
    fetch(`${base}chunks.json`).then((r) => r.json() as Promise<Chunk[]>),
    fetch(`${base}${vectorUrl}`).then((r) => r.json() as Promise<VectorFile>),
  ])
  return new VectorStore(chunks, file)
}
