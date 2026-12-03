export interface Chunk {
  id: string
  text: string
  url: string
  section: string
}

export interface VectorFile {
  engine: string
  model: string
  dtype: string
  dim: number
  ids: string[]
  vectors: number[][]
}

export interface Hit {
  chunk: Chunk
  score: number
}
