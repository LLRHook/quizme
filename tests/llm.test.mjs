import test from 'node:test';
import assert from 'node:assert/strict';

import LLMProvider, { buildQuizPrompt, parseQuizJSON, validateQuizPayload } from '../lib/llm.js';
import { createMockQuizPayload } from './helpers/mocks.mjs';

test('buildQuizPrompt preserves $& and $$ replacement tokens and includes difficulty', () => {
  const source = 'Shell syntax uses $& and prices like $$50 or $\' must remain literal.';
  const prompt = buildQuizPrompt(source, 5, 'hard');

  assert.ok(prompt.includes('exactly 5 multiple choice questions'));
  assert.ok(prompt.includes('hard (focus on deeper analysis'));
  assert.ok(prompt.includes('$& and prices like $$50 or $\' must remain literal.'));
  assert.equal(prompt.includes('{text}'), false);
});

test('parseQuizJSON handles raw JSON, fenced JSON, and prose-wrapped JSON', () => {
  const expected = createMockQuizPayload('parse');
  const raw = JSON.stringify(expected);

  assert.deepEqual(parseQuizJSON(raw), expected);
  assert.deepEqual(parseQuizJSON(`\`\`\`json\n${raw}\n\`\`\``), expected);
  assert.deepEqual(parseQuizJSON(`Here is your quiz:\n${raw}\nGood luck!`), expected);
  assert.throws(() => parseQuizJSON('not json at all'), /Failed to parse quiz response as JSON/);
});

test('validateQuizPayload rejects malformed quiz structures', () => {
  assert.throws(() => validateQuizPayload({}), /did not contain any valid questions/);
  assert.throws(() => validateQuizPayload({ questions: [] }), /did not contain any valid questions/);
  assert.throws(() => validateQuizPayload({
    questions: [{ question: 'Q1?', options: ['A', 'B'], correctIndex: 5 }],
  }), /Invalid question structure/);
});

test('LLMProvider preserves Ollama, OpenAI, and Anthropic API contracts offline', async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  const validQuiz = createMockQuizPayload('provider');

  globalThis.fetch = async (url, opts = {}) => {
    requests.push({ url: String(url), opts });
    if (String(url).includes('/api/generate')) {
      return { ok: true, status: 200, async json() { return { response: JSON.stringify(validQuiz) }; } };
    }
    if (String(url).includes('api.openai.com/v1/chat/completions')) {
      return { ok: true, status: 200, async json() { return { choices: [{ message: { content: JSON.stringify(validQuiz) } }] }; } };
    }
    if (String(url).includes('api.anthropic.com/v1/messages')) {
      return { ok: true, status: 200, async json() { return { content: [{ text: JSON.stringify(validQuiz) }] }; } };
    }
    throw new Error(`Unexpected URL ${url}`);
  };

  try {
    const ollama = new LLMProvider({ provider: 'ollama', ollamaBaseUrl: 'http://localhost:11434', ollamaModel: 'llama3', difficulty: 'easy' });
    const q1 = await ollama.generateQuiz('Sample educational text about algorithms.', 3);
    assert.equal(q1.questions.length, 3);
    assert.equal(requests[0].url, 'http://localhost:11434/api/generate');
    assert.equal(JSON.parse(requests[0].opts.body).model, 'llama3');

    const openai = new LLMProvider({ provider: 'openai', openaiKey: 'test-key', openaiModel: 'gpt-4o-mini' });
    const q2 = await openai.generateQuiz('Sample educational text about algorithms.', 3);
    assert.equal(q2.questions.length, 3);
    assert.equal(requests[1].url, 'https://api.openai.com/v1/chat/completions');
    assert.equal(requests[1].opts.headers.Authorization, 'Bearer test-key');
    assert.equal(JSON.parse(requests[1].opts.body).model, 'gpt-4o-mini');

    const anthropic = new LLMProvider({ provider: 'anthropic', anthropicKey: 'test-ant', anthropicModel: 'claude-sonnet-4-5-20250929' });
    const q3 = await anthropic.generateQuiz('Sample educational text about algorithms.', 3);
    assert.equal(q3.questions.length, 3);
    assert.equal(requests[2].url, 'https://api.anthropic.com/v1/messages');
    assert.equal(requests[2].opts.headers['x-api-key'], 'test-ant');
    assert.equal(JSON.parse(requests[2].opts.body).model, 'claude-sonnet-4-5-20250929');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('LLMProvider aborts hung requests cleanly on timeout', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (_url, opts = {}) => new Promise((_resolve, reject) => {
    if (opts.signal) {
      opts.signal.addEventListener('abort', () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      });
    }
  });

  try {
    const provider = new LLMProvider({
      provider: 'ollama',
      ollamaModel: 'llama3',
      requestTimeoutMs: 25,
    });
    await assert.rejects(
      () => provider.generateQuiz('Some text', 3),
      /Request timed out after 25ms/
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('a blank option cannot shift the selected answer to a different index', () => {
  const item = { question: 'Which number is even?', options: ['', '2', '3', '5'], correctIndex: 1 };
  assert.throws(() => validateQuizPayload({ questions: [item] }), /Invalid question/);
});
