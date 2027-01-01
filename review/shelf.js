'use strict';

// One opt-in checkpoint. Import writes the base once. Each scored answer writes
// one small row plus the revision, even if the deck has thousands of cards.
function openReviewShelf() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('quizme-review', 1);
    request.onupgradeneeded = () => {
      request.result.createObjectStore('deck');
      request.result.createObjectStore('answers');
    };
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error('Close the other review tabs and try again.'));
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      resolve(makeShelf(db));
    };
  });
}

function makeShelf(db) {
  function withDeck(mode, expected, operation) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(['deck', 'answers'], mode);
      const deck = tx.objectStore('deck');
      const answers = tx.objectStore('answers');
      const head = deck.get('head');
      let result, error;
      head.onsuccess = () => {
        try {
          const current = head.result;
          if (expected !== undefined && (current?.revision ?? null) !== expected) {
            throw new Error('Saved progress changed elsewhere. Download this copy before resuming the newer one.');
          }
          result = operation(deck, answers, current);
        } catch (cause) {
          error = cause;
          tx.abort();
        }
      };
      tx.oncomplete = () => resolve(result());
      tx.onabort = () => reject(error || tx.error || new Error('Could not save the deck.'));
    });
  }
  return {
    inspect: () => withDeck('readonly', undefined, (_, __, head) => () => head),
    resume: () => withDeck('readonly', undefined, (deck, answers, head) => {
      const saved = deck.get('base');
      const patches = answers.getAll();
      return () => ({ head, base: saved.result, patches: patches.result });
    }),
    keep: value => withDeck('readwrite', null, (deck, answers) => {
      const head = { title: value.title, size: value.questions.length, revision: crypto.randomUUID() };
      deck.put(value, 'base');
      deck.put(head, 'head');
      answers.clear();
      return () => head;
    }),
    record(revision, index, review) {
      return withDeck('readwrite', revision, (deck, answers, head) => {
        const next = { ...head, revision: crypto.randomUUID() };
        answers.put({ index, review }, index);
        deck.put(next, 'head');
        return () => next;
      });
    },
    forget: revision => withDeck('readwrite', revision, (deck, answers) => {
      deck.clear();
      answers.clear();
      return () => undefined;
    }),
  };
}
