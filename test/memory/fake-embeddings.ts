import type { EmbeddingInput, EmbeddingProvider } from '../../src/memory/embeddings/index'

/**
 * Deterministic embedder of a configurable width. `failOnBatch` makes that embedBatch call
 * (1-based) throw, standing in for the service dying or the run being interrupted mid-way.
 */
export class FakeEmbeddings implements EmbeddingProvider {
  readonly name = 'fake'
  readonly supportsImages = false
  batchCalls = 0
  failOnBatch: number | undefined

  constructor(readonly dimensions: number) {}

  async embed(input: EmbeddingInput): Promise<Float32Array> {
    const v = new Float32Array(this.dimensions)
    const text = input.type === 'image' ? '' : input.text
    for (let i = 0; i < text.length; i++) {
      const slot = i % this.dimensions
      v[slot] = (v[slot] ?? 0) + text.charCodeAt(i) / 1000
    }
    return v
  }

  async embedBatch(inputs: EmbeddingInput[]): Promise<Float32Array[]> {
    this.batchCalls++
    if (this.failOnBatch === this.batchCalls) throw new Error('connect ECONNREFUSED')
    return Promise.all(inputs.map((i) => this.embed(i)))
  }
}

export class DownEmbeddings extends FakeEmbeddings {
  override async embed(): Promise<Float32Array> {
    throw new Error('connect ECONNREFUSED')
  }
  override async embedBatch(): Promise<Float32Array[]> {
    throw new Error('connect ECONNREFUSED')
  }
}
