// EMBEDDERS: turn text into vectors (lists of 1,024 numbers).
//
// Texts with similar MEANING get vectors that point in a similar direction.
// We compare directions with cosine distance in Postgres (pgvector's <=>).
//
// THE ONE RULE: a question and the passages it is compared with must be
// embedded by the SAME model. Two models build two different "maps" of
// meaning; a point on one map means nothing on the other, even when both
// lists have 1,024 numbers. So every stored vector records its model, and a
// search only compares against passages with the same model name.
//
// Two embedders:
//   * bge-m3 on Workers AI (@cf/baai/bge-m3): the real model, used by the
//     live Worker (AI binding), by `npm run embed` and by the measured
//     `npm run eval:retrieval`.
//   * the TEST embedder: a deterministic word-hashing function. No network,
//     no Cloudflare login, same input -> same numbers every time. Unit tests
//     and CI use it. It only "understands" shared words, not meaning, so it is
//     measured separately and has its own threshold.
//
// This file has no imports, so the Node.js scripts can load it as-is.

export const DIMENSIONS = 1024;
export const BGE_M3 = "@cf/baai/bge-m3";
export const TEST_MODEL = "test-hash-v1";

export type Embedder = {
  /** Stored next to each vector, so a search never mixes two models. */
  model: string;
  embed(texts: string[]): Promise<number[][]>;
};

/**
 * Fails LOUDLY unless there is one vector per text and every vector has
 * exactly 1,024 finite numbers. A wrong-sized vector would also be refused
 * by the vector(1024) column, but failing here gives a clear message.
 */
export function checkVectors(vectors: unknown, expected: number, model: string): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== expected) {
    throw new Error(`${model} returned ${Array.isArray(vectors) ? vectors.length : "no"} vectors for ${expected} texts.`);
  }
  for (const [i, v] of vectors.entries()) {
    if (!Array.isArray(v) || v.length !== DIMENSIONS) {
      throw new Error(`${model} returned a vector of ${Array.isArray(v) ? v.length : "?"} numbers for text ${i + 1}; expected ${DIMENSIONS}.`);
    }
    if (!v.every((n) => typeof n === "number" && Number.isFinite(n))) {
      throw new Error(`${model} returned a vector with a non-number for text ${i + 1}.`);
    }
  }
  return vectors as number[][];
}

/** The shape of env.AI that we use (kept small so tests can fake it). */
export type AiRunner = { run(model: string, input: { text: string[] }): Promise<unknown> };

/** Workers AI allows up to 100 texts per call; we stay well under. */
const BATCH = 50;

/** bge-m3 through the Worker's AI binding (or anything with the same run()). */
export function workersAiEmbedder(ai: AiRunner): Embedder {
  return {
    model: BGE_M3,
    async embed(texts) {
      const out: number[][] = [];
      for (let i = 0; i < texts.length; i += BATCH) {
        const batch = texts.slice(i, i + BATCH);
        const result = (await ai.run(BGE_M3, { text: batch })) as { data?: unknown };
        out.push(...checkVectors(result?.data, batch.length, BGE_M3));
      }
      return out;
    },
  };
}

// ---------------------------------------------------------------------------
// The deterministic test embedder.
// Each word (lower-cased, crudely stemmed, common words dropped) is hashed to
// two positions in the 1,024 numbers; character 4-grams add a little weight so
// "refund" and "refunds" stay close. The vector is scaled to length 1.
// ---------------------------------------------------------------------------
const STOP = new Set(
  "a an and are as at be by can do does for from has have how i if in is it its may me my no not of on or our the their them they this to up we what when which who with within you your".split(" "),
);

function fnv1a(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function stem(word: string): string {
  return word.replace(/(ing|ed|es|s)$/, "") || word;
}

export function testVector(text: string): number[] {
  const v = new Array<number>(DIMENSIONS).fill(0);
  const add = (feature: string, weight: number) => {
    const h = fnv1a(feature);
    v[h % DIMENSIONS] += (h & 0x80000000 ? -1 : 1) * weight;
  };
  const words = text.toLowerCase().match(/[a-z0-9]+(?:-[a-z0-9]+)*/g) ?? [];
  for (const raw of words) {
    if (STOP.has(raw)) continue;
    const word = stem(raw);
    add(`w:${word}`, 1);
    for (let i = 0; i + 4 <= word.length; i++) add(`g:${word.slice(i, i + 4)}`, 0.25);
  }
  const length = Math.hypot(...v) || 1;
  return v.map((n) => n / length);
}

export function testEmbedder(): Embedder {
  return { model: TEST_MODEL, embed: async (texts) => checkVectors(texts.map(testVector), texts.length, TEST_MODEL) };
}

/** pgvector's text form of a vector: '[0.1,0.2,...]'. Sent as a parameter. */
export function toVectorLiteral(vector: number[]): string {
  return `[${vector.join(",")}]`;
}
