import { describe, expect, it } from '@jest/globals';
import { COSTS, usdPerMillionTokens } from './cost-estimates.js';

describe('usdPerMillionTokens', () => {
  it('matches OpenAI model tier keywords case-insensitively (#1608)', () => {
    expect(usdPerMillionTokens('openai', 'TEXT-EMBEDDING-3-LARGE')).toBe(
      COSTS.openai['text-embedding-3-large'],
    );
    expect(usdPerMillionTokens('openai', 'Text-Embedding-Ada-002')).toBe(
      COSTS.openai['text-embedding-ada-002'],
    );
    expect(usdPerMillionTokens('openai', 'text-embedding-3-small')).toBe(COSTS.openai.default);
    expect(usdPerMillionTokens('ollama', 'TEXT-EMBEDDING-3-LARGE')).toBe(0);
  });
});
