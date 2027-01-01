'use strict';

// Use a fresh random database per run, separate from the review library.
const result = document.getElementById('result');
const nameForTest = 'quizme-test-' + crypto.randomUUID();
const day = '2027-01-01';
const passed = [];
function check(condition, message) {
  if (!condition) throw new Error(message);
  passed.push(message);
}
function request(event) {
  return new Promise((resolve, reject) => {
    event.onsuccess = () => resolve(event.result);
    event.onerror = () => reject(event.error);
  });
}
const question = () => ({
  question: 'Which number is even?', options: ['3', '5', '2', '7'],
  correct_index: 2, explanation: 'Two is divisible by two.',
});
const fixture = () => new QuizReview.Plan(QuizReview.parse({
  title: 'Arithmetic', questions: [question(), question()],
}), day);

async function setupLegacy() {
  const pending = indexedDB.open(nameForTest, 1);
  pending.onupgradeneeded = () => {
    const deck = pending.result.createObjectStore('deck');
    const answers = pending.result.createObjectStore('answers');
    const plan = fixture();
    deck.add(plan.deck, 'base');
    deck.add({ title: plan.deck.title, size: 2, revision: 'before' }, 'head');
    answers.add({ index: 0, review: plan.answer(0, 0).review }, 0);
  };
  return request(pending);
}

async function run() {
  const old = await setupLegacy();
  let a, b;
  try {
    let waiting = 0;
    a = await openReviewShelf(() => { waiting++; old.close(); }, nameForTest);
    b = await openReviewShelf(undefined, nameForTest);
    check(waiting === 1, 'A blocked upgrade continues when the old tab closes.');
    const [legacy] = await a.inspect();
    const { head, base, patches } = await b.resume(legacy.id);
    check(head.revision === 'before' && base.questions.length === 2 &&
      patches.length === 1 && patches[0].review.due === '2027-01-02', '1.1 base and numeric-key answer survived.');
    const oldPlan = fixture();
    oldPlan.answer(0, 0);
    const migrated = await a.refresh(legacy, oldPlan.calendar());
    check(migrated.calendar.unseen === 1, 'First resume can populate the old entry.');
    const plan = fixture(), another = fixture();
    const [first, second] = await Promise.all([a.keep(plan), b.keep(another)]);
    check(first.id !== second.id && first.copy !== second.copy && first.copy > 1 && second.copy > 1,
      'Two simultaneous imports with the same name are distinct.');
    const answer = plan.answer(0, 2).review;
    const race = await Promise.allSettled([
      a.record(first, 0, answer, plan.calendar()), b.record(first, 0, answer, plan.calendar()),
    ]);
    check(race.filter(r => r.status === 'fulfilled').length === 1 &&
      race.some(r => /changed elsewhere/.test(r.reason?.message)), 'Only one edit per revision can win.');
    const stale = await Promise.allSettled([b.forget(first), a.refresh(first, plan.calendar())]);
    check(stale.every(r => /changed elsewhere/.test(r.reason?.message)), 'Stale forget and refresh fail.');
    check((await a.resume(second.id)).patches.length === 0, 'Answers do not leak to adjacent decks.');
    const two = await a.record(second, 0, another.answer(0, 1).review, another.calendar());
    const broken = await Promise.allSettled([
      b.record(two, 1, { cannotClone: () => {} }, another.calendar()),
      b.record(two, 2, answer, plan.calendar()),
    ]);
    const retained = await a.resume(second.id);
    check(broken.every(r => r.status === 'rejected') && retained.head.revision === two.revision &&
      retained.patches.length === 1, 'Failed writes keep the last saved revision and answer set.');
    const updated = await a.record(migrated, 1, oldPlan.answer(1, 2).review, oldPlan.calendar());
    check((await b.resume(legacy.id)).patches.length === 2, 'Can update a migrated entry.');
    await b.forget(updated);
    check((await a.resume(first.id)).patches[0].review.correct === 1 &&
      (await a.resume(second.id)).patches[0].review.correct === 0, 'Legacy deletion keeps both newer answer sets.');
    await a.forget(two);
    check((await b.inspect()).length === 1 && (await b.resume(first.id)).patches.length === 1,
      'Deleting a new deck only removes its own rows.');
    const missing = await Promise.allSettled([b.resume(two.id), b.record(two, 1, answer, plan.calendar())]);
    check(missing.every(r => r.status === 'rejected'), 'A stale tab cannot resurrect a removed copy.');
    a.close();
    b.close();
    const db = await request(indexedDB.open(nameForTest, 2));
    try {
      const tx = db.transaction(['heads', 'deck', 'answers']);
      const counts = await Promise.all(['heads', 'deck', 'answers'].map(store => request(tx.objectStore(store).count())));
      check(counts.every(count => count === 1), 'No leftover records in any store.');
    } finally { db.close(); }
  } finally {
    old.close();
    a?.close();
    b?.close();
    await request(indexedDB.deleteDatabase(nameForTest));
  }
}
run().then(() => {
  result.textContent = ['PASS', ...passed].join('\n');
}).catch(error => {
  result.textContent = ['FAIL', ...passed, error.message].join('\n');
});
