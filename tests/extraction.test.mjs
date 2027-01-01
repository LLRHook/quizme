import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { extractPageText, DEFAULT_MAX_EXTRACTED_CHARS } from '../background/background.js';
import { buildLargeArticleDocument, buildTeaserFirstDocument } from './helpers/mocks.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

test('background extractPageText runs standalone in isolated MV3 executeScript context without cloning', () => {
  const { document, window, metrics } = buildLargeArticleDocument({ sectionCount: 120 });

  // Serialize func.toString() into a fresh VM sandbox with zero outer closure access
  const isolatedExtract = vm.runInNewContext(`(${extractPageText.toString()})`, {
    document,
    window,
    Set, Map, Array, Object, String, Number, Math, RegExp, Boolean, JSON, Error,
  });

  const result = isolatedExtract({ maxChars: DEFAULT_MAX_EXTRACTED_CHARS });

  assert.equal(metrics.cloneNodeCalls, 0, 'must never deep-clone the DOM');
  assert.equal(metrics.clonedNodes, 0, 'must allocate 0 cloned DOM nodes');
  assert.equal(metrics.innerTextReads, 0, 'must not trigger layout-dependent innerText reads');
  assert.equal(metrics.querySelectorAllCalls, 0, 'fast path should not run full-document querySelectorAll');
  assert.ok(result.text.length <= DEFAULT_MAX_EXTRACTED_CHARS, 'extracted text must respect maxChars budget');
  assert.ok(result.text.length > 20000, 'should extract substantial article text up to budget');
  assert.equal(result.truncated, true, 'large document should report truncation');
  assert.ok(result.wordCount >= 2500, 'word count should remain rich enough for max quiz length');

  // Verify noise filtering
  for (const noise of ['NAV_NOISE_', 'SCRIPT_NOISE_', 'SVG_NOISE_', 'HIDDEN_NOISE_TEXT', 'INLINE_AD_NOISE_', 'COMMENT_NOISE_']) {
    assert.equal(result.text.includes(noise), false, `must filter out ${noise}`);
  }
  assert.ok(result.text.includes('Consensus Architecture Overview'), 'must keep substantive article heading');
});

test('background extractPageText skips hidden and tiny teaser articles to find real article', () => {
  const { document, window, metrics } = buildTeaserFirstDocument();

  const isolatedExtract = vm.runInNewContext(`(${extractPageText.toString()})`, {
    document,
    window,
    Set, Map, Array, Object, String, Number, Math, RegExp, Boolean, JSON, Error,
  });

  const result = isolatedExtract({ maxChars: 24000 });

  assert.equal(metrics.cloneNodeCalls, 0);
  assert.equal(result.text.includes('HIDDEN_TEASER_ARTICLE'), false);
  assert.ok(result.text.includes('REAL_ARTICLE_CONTENT'));
  assert.ok(result.wordCount >= 100);
});

test('content.js extractText preserves message API with zero cloning and zero layout thrashing', () => {
  const contentCode = fs.readFileSync(path.join(REPO_ROOT, 'content/content.js'), 'utf8');
  const { document, window, metrics } = buildLargeArticleDocument({ sectionCount: 120 });

  let listener = null;
  const sandbox = {
    document,
    window,
    chrome: {
      runtime: {
        onMessage: {
          addListener(fn) { listener = fn; },
        },
      },
    },
    Set, Map, Array, Object, String, Number, Math, RegExp, Boolean, JSON, Error,
  };
  vm.runInNewContext(contentCode, sandbox);
  assert.equal(typeof listener, 'function');

  let response = null;
  const keepAlive = listener({ action: 'extractText' }, {}, (resp) => { response = resp; });

  assert.equal(keepAlive, true);
  assert.equal(response.success, true);
  assert.equal(response.data.title, 'Consensus Guide');
  assert.ok(response.data.text.length <= DEFAULT_MAX_EXTRACTED_CHARS);
  assert.ok(response.data.wordCount >= 2500);
  assert.equal(metrics.cloneNodeCalls, 0);
  assert.equal(metrics.clonedNodes, 0);
  assert.equal(metrics.innerTextReads, 0);
  assert.equal(metrics.getComputedStyleCalls, 0);
  assert.equal(metrics.getBoundingClientRectCalls, 0);

  for (const noise of ['NAV_NOISE_', 'SCRIPT_NOISE_', 'SVG_NOISE_', 'HIDDEN_NOISE_TEXT', 'INLINE_AD_NOISE_', 'COMMENT_NOISE_']) {
    assert.equal(response.data.text.includes(noise), false, `content.js must filter ${noise}`);
  }
});
