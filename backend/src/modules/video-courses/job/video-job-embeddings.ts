/** Embeddings via OpenRouter para o job de vídeo (sem `config/env.ts` nem o OpenRouterClient do worker). */
const EMBEDDINGS_URL = 'https://openrouter.ai/api/v1/embeddings';

export type VideoJobEmbeddingsConfig = { apiKey: string; model: string; dimensions: number; fetcher?: typeof fetch };

export function createVideoJobEmbeddings(config: VideoJobEmbeddingsConfig) {
  const doFetch = config.fetcher ?? fetch;
  return {
    model: config.model,
    async createEmbeddings(input: string[], signal?: AbortSignal): Promise<number[][]> {
      if (input.length === 0) return [];
      const response = await doFetch(EMBEDDINGS_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${config.apiKey}`, 'Content-Type': 'application/json' },
        ...(signal ? { signal } : {}),
        body: JSON.stringify({ model: config.model, input, dimensions: config.dimensions, encoding_format: 'float' }),
      });
      if (!response.ok) throw Object.assign(new Error('OpenRouter retornou erro de embeddings.'), { status: response.status });
      const payload = (await response.json()) as { data?: Array<{ index: number; embedding: number[] }> };
      if (!payload.data) throw new Error('OpenRouter retornou resposta inválida de embeddings.');
      const embeddings = [...payload.data].sort((a, b) => a.index - b.index).map((item) => item.embedding);
      if (embeddings.length !== input.length || embeddings.some((e) => e.length !== config.dimensions)) throw new Error('OpenRouter retornou quantidade ou dimensao de embeddings inesperada.');
      return embeddings;
    },
  };
}
