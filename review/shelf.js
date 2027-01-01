'use strict';

// The directory is independent of the much larger questions and answer rows.
// A library listing never deserializes a question, even after an upgrade.
function openReviewShelf(onWaiting = () => {}, name = 'quizme-review') {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(name, 2);
    request.onupgradeneeded = event => {
      const db = request.result;
      const heads = db.createObjectStore('heads', { keyPath: 'id' });
      heads.createIndex('title', 'title');
      if (event.oldVersion === 0) {
        db.createObjectStore('deck');
        db.createObjectStore('answers');
      } else {
        // 1.1 used the key 'base' and numeric answer keys. Keep those
        // records intact. The first resume supplies the missing dates.
        const old = request.transaction.objectStore('deck');
        const header = old.get('head');
        header.onsuccess = () => {
          if (header.result) {
            heads.add({ ...header.result, id: 'base', copy: 1 });
            old.delete('head');
          }
        };
      }
    };
    request.onerror = () => reject(request.error);
    request.onblocked = () => onWaiting('Close older review tabs to finish opening your saved decks.');
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => db.close();
      resolve(makeShelf(db));
    };
  });
}

function makeShelf(db) {
  const stores = ['heads', 'deck', 'answers'];

  // All reads used to decide a write, and every part of the write itself,
  // belong to one transaction. Complete only after IndexedDB commits it.
  function transact(names, mode, operation) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction(names, mode);
      let result, error;
      function read(request, next) {
        request.onsuccess = () => {
          try { next(request.result); }
          catch (cause) { error = cause; tx.abort(); }
        };
      }
      const context = { read, done: value => { result = value; } };
      for (const name of names) context[name] = tx.objectStore(name);
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(error || tx.error || new Error('Unable to change the saved deck.'));
      try { operation(context); }
      catch (cause) { error = cause; tx.abort(); }
    });
  }

  const answerKey = (id, index) => id === 'base' ? index : [id, index];
  const range = id => IDBKeyRange.bound(answerKey(id, 0), answerKey(id, Number.MAX_SAFE_INTEGER));
  function change(names, expected, action) {
    return transact(names, 'readwrite', ctx => {
      ctx.read(ctx.heads.get(expected.id), current => {
        if (!current || current.revision !== expected.revision) {
          throw new Error('Saved progress changed elsewhere. Download this copy before resuming the newer one.');
        }
        action(ctx, current);
      });
    });
  }

  return {
    close: () => db.close(),
    inspect() {
      return transact(['heads'], 'readonly', ({ heads, read, done }) => read(heads.getAll(), done));
    },
    keep(plan) {
      const value = plan.deck;
      return transact(['heads', 'deck'], 'readwrite', ({ heads, deck, read, done }) => {
        read(heads.index('title').getAll(value.title), matches => {
          const copy = matches.reduce((n, row) => Math.max(n, row.copy), 0) + 1;
          const head = {
            id: crypto.randomUUID(), title: value.title, size: value.questions.length,
            revision: crypto.randomUUID(), copy, updated: Date.now(), calendar: plan.calendar(),
          };
          deck.add(value, head.id);
          heads.add(head);
          done(head);
        });
      });
    },
    resume(id) {
      return transact(stores, 'readonly', ({ heads, deck, answers, read, done }) => {
        read(heads.get(id), head => {
          if (!head) throw new Error('This saved deck is no longer available. Reopen My decks.');
          read(deck.get(id), base => {
            if (!base) throw new Error('This saved deck is incomplete. Try opening your progress file.');
            read(answers.getAll(range(id)), patches => done({ head, base, patches }));
          });
        });
      });
    },
    refresh(head, calendar) {
      return change(['heads'], head, ({ heads, done }, current) => {
        const next = { ...current, calendar };
        heads.put(next);
        done(next);
      });
    },
    record(head, index, review, calendar) {
      return change(['heads', 'answers'], head, ({ heads, answers, done }, current) => {
        if (!Number.isInteger(index) || index < 0 || index >= current.size) {
          throw new Error('Question outside this deck.');
        }
        const next = { ...current, revision: crypto.randomUUID(), updated: Date.now(), calendar };
        answers.put({ index, review }, answerKey(head.id, index));
        heads.put(next);
        done(next);
      });
    },
    forget(head) {
      return change(stores, head, ({ heads, deck, answers }) => {
        heads.delete(head.id);
        deck.delete(head.id);
        answers.delete(range(head.id));
      });
    },
  };
}
