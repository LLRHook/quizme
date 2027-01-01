import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import LLMProvider, { OPENAI_DEFAULT, ANTHROPIC_DEFAULT } from '../lib/llm.js';
import { createMockQuizPayload } from './helpers/mocks.mjs';

const input = 'A synthetic page about the city ferry';
const quiz = createMockQuizPayload('trial');
const mockFetch = (t, impl) => {
  const saved = globalThis.fetch;
  t.after(() => { globalThis.fetch = saved; });
  globalThis.fetch = impl;
};
const ok = value => ({ ok: true, status: 200, json: async () => value });
const openai = model => new LLMProvider({ provider: 'openai', openaiModel: model, openaiKey: 'demo-key' });
const anthropic = model => new LLMProvider({ provider: 'anthropic', anthropicModel: model, anthropicKey: 'demo-key' });

test('worker, popup and options show consistent model defaults', () => {
  const html = readFileSync(new URL('../options/options.html', import.meta.url), 'utf8');
  for (const model of [OPENAI_DEFAULT, ANTHROPIC_DEFAULT]) {
    assert.ok(html.includes('value="' + model + '"'));
    for (const f of ['options/options.js', 'popup/popup.js']) {
      assert.ok(readFileSync(new URL('../' + f, import.meta.url), 'utf8').includes("'" + model + "'"));
    }
  }
});

test('Luna and Astra use strict response shapes for quizzes and explanations at standard speed', async t => {
  const calls = [];
  mockFetch(t, async (url, options) => {
    assert.equal(url, 'https://api.openai.com/v1/chat/completions');
    const body = JSON.parse(options.body);
    calls.push(body);
    assert.equal(body.store, false);
    assert.equal(body.service_tier, 'default');
    assert.equal(body.reasoning_effort, body.model === 'gpt-6.3-astra' ? 'high' : undefined);
    assert.equal(body.temperature, undefined);
    assert.equal(body.response_format.type, 'json_schema');
    const { schema, strict, name } = body.response_format.json_schema;
    assert.equal(strict, true);
    assert.deepEqual(schema.required, [name]);
    assert.equal(schema.properties[name].minItems, quiz.questions.length);
    assert.equal(schema.properties[name].maxItems, quiz.questions.length);
    if (name === 'questions') {
      const fields = schema.properties[name].items.properties;
      assert.equal(fields.options.maxItems, 4);
      assert.deepEqual(fields.correctIndex.enum, [0, 1, 2, 3]);
    }
    const answer = name === 'questions' ? quiz : { explanations: quiz.questions.map(q => q.explanation) };
    return ok({ choices: [{ message: { content: JSON.stringify(answer) } }] });
  });
  for (const model of [undefined, 'gpt-6.3-astra']) {
    const llm = openai(model);
    assert.deepEqual(await llm.generateQuiz(input, 3), quiz);
    assert.equal((await llm.generateExplanations(input, quiz.questions)).explanations.length, 3);
  }
  assert.deepEqual(calls.map(c => c.model), ['gpt-6-luna', 'gpt-6-luna', 'gpt-6.3-astra', 'gpt-6.3-astra']);
});

test('Claude handles multiple text blocks and ignores thinking blocks', async t => {
  mockFetch(t, async (url, options) => {
    const body = JSON.parse(options.body);
    assert.equal(url, 'https://api.anthropic.com/v1/messages');
    assert.equal(body.model, ANTHROPIC_DEFAULT);
    assert.equal(body.speed, undefined);
    const response = JSON.stringify(quiz);
    return ok({ content: [
      { type: 'thinking', thinking: 'ignore' },
      { type: 'text', text: response.slice(0, 4) },
      { type: 'text', text: response.slice(4) },
    ] });
  });
  assert.deepEqual(await anthropic().generateQuiz(input, 3), quiz);
});

test('a retired saved choice requires a decision before sending a quiz', async t => {
  let requests = 0;
  mockFetch(t, () => { requests++; throw new Error('Unexpected request'); });
  for (const model of ['claude-sonnet-4-5', 'claude-sonnet-4-5-20250929']) {
    const llm = anthropic(model);
    await assert.rejects(llm.generateQuiz(input, 3), /retired/);
    assert.match((await llm.testConnection()).message, /retired/);
  }
  assert.equal(requests, 0);
});

test('connection checks request a single model record and never generate text', async t => {
  const urls = [];
  mockFetch(t, async (url, options) => {
    assert.equal(options.body, undefined);
    assert.equal(options.method ?? 'GET', 'GET');
    urls.push(url);
    return ok({ id: url.split('/').at(-1) });
  });
  assert.equal((await anthropic('claude-haiku-5-5').testConnection()).success, true);
  assert.equal((await openai('gpt-6.3-astra').testConnection()).success, true);
  assert.deepEqual(urls, ['https://api.anthropic.com/v1/models/claude-haiku-5-5',
    'https://api.openai.com/v1/models/gpt-6.3-astra']);
});

test('model and truncation errors give useful guidance without displaying provider payloads', async t => {
  mockFetch(t, async () => ({ ok: false, status: 404, text: async () => 'raw body' }));
  await assert.rejects(openai().generateQuiz(input, 3), /model is unavailable/);
  assert.doesNotMatch((await anthropic().testConnection()).message, /raw body/);
  globalThis.fetch = async () => ok({ choices: [{ finish_reason: 'length' }] });
  await assert.rejects(openai().generateQuiz(input, 3), /fewer questions/);
  globalThis.fetch = async () => ok({ stop_reason: 'max_tokens' });
  await assert.rejects(anthropic().generateQuiz(input, 3), /fewer questions/);
});
