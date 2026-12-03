export const EXPECTED_DIMENSIONS = 1024;

export interface EmbedEnv {
  AI?: Ai;
  USE_TEST_EMBEDDER?: string;
}

/**
 * Deterministic semantic-aware test embedder (1,024 dimensions).
 * Used when USE_TEST_EMBEDDER="true" or when Workers AI binding is absent (local/CI tests).
 * Maps domain concepts (discounts, returns, credit terms, cold storage, sensors) to
 * shared semantic buckets plus character n-gram hashing so cosine similarity behaves
 * predictably without network calls.
 */
export function deterministicTestEmbed(text: string): number[] {
  const vec = new Float64Array(EXPECTED_DIMENSIONS);
  const lower = text.toLowerCase();

  const concepts: Array<[RegExp, number]> = [
    [/discount|percent|%|\b15%\b|\b10%\b|\b5%\b|rebate|welcome|clearance/g, 10],
    [/new customer|first order|welcome/g, 25],
    [/return|refund|restocking|opened|unopened|rma|days/g, 40],
    [/credit|net 30|net 15|net 45|payment|terms|limit|invoice/g, 55],
    [/cold|vaccine|refrigerat|freezer|chill|thermal|storage/g, 70],
    [/sensor|temperature|humidity|monitor|telemetry|iot/g, 85],
    [/router|network|wifi|switch|gateway|ethernet/g, 100],
    [/hardware|custom|configured|sterile/g, 115],
  ];

  for (const [pattern, bucket] of concepts) {
    const matches = lower.match(pattern);
    if (matches) {
      for (let offset = 0; offset < 8; offset++) {
        vec[(bucket + offset) % EXPECTED_DIMENSIONS] += 3.0 * matches.length;
      }
    }
  }

  // Word & character trigram features for lexical specificity
  const tokens = lower.split(/[^a-z0-9%]+/).filter(Boolean);
  for (const tok of tokens) {
    let h = 2166136261;
    for (let i = 0; i < tok.length; i++) {
      h ^= tok.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    const idx = Math.abs(h) % EXPECTED_DIMENSIONS;
    vec[idx] += 1.0;
  }

  // Normalize to unit vector for cosine distance (<=>)
  let norm = 0;
  for (let i = 0; i < EXPECTED_DIMENSIONS; i++) {
    norm += vec[i] * vec[i];
  }
  norm = Math.sqrt(norm);
  if (norm === 0) {
    vec[0] = 1;
    norm = 1;
  }
  const out: number[] = new Array(EXPECTED_DIMENSIONS);
  for (let i = 0; i < EXPECTED_DIMENSIONS; i++) {
    out[i] = Number((vec[i] / norm).toFixed(6));
  }
  return out;
}

/**
 * Embed text using Cloudflare Workers AI (@cf/baai/bge-m3, 1,024 dimensions)
 * or the deterministic test embedder when USE_TEST_EMBEDDER="true".
 * Fails loudly if the resulting vector does not have exactly 1,024 numbers.
 */
export async function embed(text: string, env: EmbedEnv): Promise<number[]> {
  if (env.USE_TEST_EMBEDDER === "true" || !env.AI) {
    const vec = deterministicTestEmbed(text);
    if (vec.length !== EXPECTED_DIMENSIONS) {
      throw new Error(`Expected ${EXPECTED_DIMENSIONS} embedding dimensions, got ${vec.length}`);
    }
    return vec;
  }

  const response = (await env.AI.run("@cf/baai/bge-m3", { text: [text] })) as {
    data?: number[][];
  };

  const vector = response?.data?.[0];
  if (!Array.isArray(vector) || vector.length !== EXPECTED_DIMENSIONS) {
    throw new Error(
      `Workers AI @cf/baai/bge-m3 returned invalid dimensions: expected ${EXPECTED_DIMENSIONS}, got ${
        Array.isArray(vector) ? vector.length : "non-array"
      }`
    );
  }
  return vector;
}

/**
 * Format a 1,024-dim number array as a pgvector literal '[0.1,0.2,...]'.
 */
export function toPgVector(vec: number[]): string {
  if (vec.length !== EXPECTED_DIMENSIONS) {
    throw new Error(`Invalid vector length ${vec.length}; expected ${EXPECTED_DIMENSIONS}`);
  }
  return `[${vec.join(",")}]`;
}
