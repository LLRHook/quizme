'use strict';
// The extension loads this script from its own package. The portable HTML
// embeds this worker together with the same review engine.
if (typeof QuizReview === 'undefined') importScripts('core.js');
self.onmessage = ({ data: bytes }) => {
  try {
    if (bytes.byteLength > QuizReview.maxBytes) throw new Error('Choose a file up to 16 MiB.');
    self.postMessage({ deck: QuizReview.fromBytes(bytes) });
  } catch (error) {
    self.postMessage({ error: error.message });
  }
};
