import vm from 'node:vm';

export function createDomMetrics() {
  return {
    cloneNodeCalls: 0,
    clonedNodes: 0,
    querySelectorAllCalls: 0,
    querySelectorAllScanned: 0,
    querySelectorCalls: 0,
    childNodesReads: 0,
    innerTextReads: 0,
    getComputedStyleCalls: 0,
    getBoundingClientRectCalls: 0,
    removeCalls: 0,
  };
}

class MockNode {
  constructor(nodeType, metrics) {
    this.nodeType = nodeType;
    this._metrics = metrics;
    this.parentNode = null;
    this._childNodes = [];
  }

  get childNodes() {
    this._metrics.childNodesReads++;
    return this._childNodes;
  }

  appendChild(child) {
    if (child.parentNode) child.remove();
    child.parentNode = this;
    this._childNodes.push(child);
    return child;
  }

  remove() {
    this._metrics.removeCalls++;
    if (!this.parentNode) return;
    const idx = this.parentNode._childNodes.indexOf(this);
    if (idx >= 0) this.parentNode._childNodes.splice(idx, 1);
    this.parentNode = null;
  }
}

export class MockTextNode extends MockNode {
  constructor(text, metrics) {
    super(3, metrics);
    this.nodeValue = String(text);
    this.textContent = this.nodeValue;
  }

  cloneNode() {
    this._metrics.clonedNodes++;
    return new MockTextNode(this.nodeValue, this._metrics);
  }
}

function matchesSimpleSelector(el, selector) {
  const s = selector.trim();
  if (!s) return false;
  if (s === '*') return true;
  if (s.startsWith('.')) {
    const cls = s.slice(1);
    return String(el.className || '').split(/\s+/).filter(Boolean).includes(cls);
  }
  if (s.startsWith('#')) {
    return el.id === s.slice(1);
  }
  const attrMatch = s.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
  if (attrMatch) {
    const [, attrName, attrVal] = attrMatch;
    const actual = el.getAttribute(attrName);
    if (attrVal === undefined) return actual !== null;
    return actual === attrVal;
  }
  return el.tagName.toLowerCase() === s.toLowerCase();
}

function matchesSelectorList(el, selectorList) {
  return selectorList.split(',').some(part => matchesSimpleSelector(el, part));
}

export class MockElement extends MockNode {
  constructor(tagName, attrs = {}, metrics) {
    super(1, metrics);
    this.tagName = tagName.toUpperCase();
    this._attrs = new Map();
    this.id = attrs.id || '';
    this.className = attrs.class || attrs.className || '';
    this.hidden = Boolean(attrs.hidden);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'className') this._attrs.set('class', String(v));
      else if (k === 'hidden') {
        if (v) this._attrs.set('hidden', '');
      } else if (!k.startsWith('_')) {
        this._attrs.set(k, String(v));
      }
    }
    this._rect = attrs._rect || { width: 800, height: 600 };
    this._computedStyle = attrs._computedStyle || { display: 'block', visibility: 'visible' };
  }

  get children() {
    return this._childNodes.filter(n => n.nodeType === 1);
  }

  getAttribute(name) {
    if (name === 'id') return this.id || null;
    if (name === 'class') return this.className || null;
    return this._attrs.has(name) ? this._attrs.get(name) : null;
  }

  getBoundingClientRect() {
    this._metrics.getBoundingClientRectCalls++;
    return this._rect;
  }

  cloneNode(deep = false) {
    this._metrics.cloneNodeCalls++;
    return this._cloneInternal(deep);
  }

  _cloneInternal(deep) {
    this._metrics.clonedNodes++;
    const attrs = {};
    for (const [k, v] of this._attrs.entries()) attrs[k] = v;
    if (this.hidden) attrs.hidden = true;
    attrs._rect = this._rect;
    attrs._computedStyle = this._computedStyle;
    const copy = new MockElement(this.tagName, attrs, this._metrics);
    if (deep) {
      for (const child of this._childNodes) {
        copy.appendChild(child.nodeType === 1 ? child._cloneInternal(true) : child.cloneNode(true));
      }
    }
    return copy;
  }

  _collectText(parts) {
    for (const child of this._childNodes) {
      if (child.nodeType === 3) parts.push(child.nodeValue);
      else if (child.nodeType === 1) {
        child._collectText(parts);
        if (['P', 'DIV', 'SECTION', 'ARTICLE', 'LI', 'H1', 'H2', 'H3', 'BR'].includes(child.tagName)) {
          parts.push('\n');
        }
      }
    }
  }

  get innerText() {
    this._metrics.innerTextReads++;
    const parts = [];
    this._collectText(parts);
    return parts.join('');
  }

  querySelectorAll(selectorList) {
    this._metrics.querySelectorAllCalls++;
    const results = [];
    const stack = [...this._childNodes].reverse();
    while (stack.length > 0) {
      const node = stack.pop();
      if (node.nodeType !== 1) continue;
      this._metrics.querySelectorAllScanned++;
      if (matchesSelectorList(node, selectorList)) results.push(node);
      for (let i = node._childNodes.length - 1; i >= 0; i--) {
        stack.push(node._childNodes[i]);
      }
    }
    return results;
  }

  querySelector(selectorList) {
    this._metrics.querySelectorCalls++;
    const stack = [...this._childNodes].reverse();
    while (stack.length > 0) {
      const node = stack.pop();
      if (node.nodeType !== 1) continue;
      if (matchesSelectorList(node, selectorList)) return node;
      for (let i = node._childNodes.length - 1; i >= 0; i--) {
        stack.push(node._childNodes[i]);
      }
    }
    return null;
  }
}

export function buildLargeArticleDocument({ sectionCount = 80, topic = 'Consensus' } = {}) {
  const metrics = createDomMetrics();
  const body = new MockElement('body', {}, metrics);

  const nav = new MockElement('nav', { role: 'navigation', class: 'top-nav' }, metrics);
  for (let i = 0; i < 60; i++) {
    const a = new MockElement('a', {}, metrics);
    a.appendChild(new MockTextNode(`NAV_NOISE_${i}`, metrics));
    nav.appendChild(a);
  }
  body.appendChild(nav);

  const article = new MockElement('article', { class: 'main-article' }, metrics);
  const h1 = new MockElement('h1', {}, metrics);
  h1.appendChild(new MockTextNode(`${topic} Architecture Overview`, metrics));
  article.appendChild(h1);

  const script = new MockElement('script', {}, metrics);
  script.appendChild(new MockTextNode('SCRIPT_NOISE_PAYLOAD = 123;', metrics));
  article.appendChild(script);

  const svg = new MockElement('svg', {}, metrics);
  for (let i = 0; i < 200; i++) {
    const p = new MockElement('path', {}, metrics);
    p.appendChild(new MockTextNode(`SVG_NOISE_${i}`, metrics));
    svg.appendChild(p);
  }
  article.appendChild(svg);

  const hidden = new MockElement('div', { style: 'display: none', 'aria-hidden': 'true' }, metrics);
  hidden.appendChild(new MockTextNode('HIDDEN_NOISE_TEXT must not be extracted.', metrics));
  article.appendChild(hidden);

  for (let s = 1; s <= sectionCount; s++) {
    const sec = new MockElement('section', {}, metrics);
    const p = new MockElement('p', {}, metrics);
    p.appendChild(new MockTextNode(
      `${topic} section ${s} explains deterministic state replication, quorum logs, leader election, ` +
      `write-ahead durability, and snapshot compaction across distributed browser storage engines. ` +
      `Special tokens like $& and $$42 remain intact in prompts. `,
      metrics
    ));
    sec.appendChild(p);

    if (s % 10 === 0) {
      const ad = new MockElement('div', { class: 'ad-slot' }, metrics);
      ad.appendChild(new MockTextNode(`INLINE_AD_NOISE_${s}`, metrics));
      sec.appendChild(ad);
    }
    article.appendChild(sec);
  }

  const comments = new MockElement('div', { class: 'comments' }, metrics);
  for (let i = 0; i < 100; i++) {
    const c = new MockElement('p', {}, metrics);
    c.appendChild(new MockTextNode(`COMMENT_NOISE_${i}`, metrics));
    comments.appendChild(c);
  }
  article.appendChild(comments);

  body.appendChild(article);

  return {
    document: {
      title: `${topic} Guide`,
      body,
      querySelector: (sel) => body.querySelector(sel),
      querySelectorAll: (sel) => body.querySelectorAll(sel),
    },
    window: {
      getComputedStyle: (el) => {
        metrics.getComputedStyleCalls++;
        return el._computedStyle;
      },
    },
    metrics,
  };
}

export function buildTeaserFirstDocument() {
  const metrics = createDomMetrics();
  const body = new MockElement('body', {}, metrics);

  const hiddenArticle = new MockElement('article', { hidden: true }, metrics);
  hiddenArticle.appendChild(new MockTextNode('HIDDEN_TEASER_ARTICLE should be ignored completely.', metrics));
  body.appendChild(hiddenArticle);

  const tinyTeaser = new MockElement('article', { class: 'teaser-card' }, metrics);
  tinyTeaser.appendChild(new MockTextNode('Short teaser.', metrics));
  body.appendChild(tinyTeaser);

  const realArticle = new MockElement('article', { class: 'full-story' }, metrics);
  for (let i = 0; i < 12; i++) {
    const p = new MockElement('p', {}, metrics);
    p.appendChild(new MockTextNode(
      `REAL_ARTICLE_CONTENT paragraph ${i + 1} discusses memory hierarchies, cache locality, ` +
      `branch prediction, and pipeline hazards in modern microprocessor architectures.`,
      metrics
    ));
    realArticle.appendChild(p);
  }
  body.appendChild(realArticle);

  return {
    document: {
      title: 'Microarchitecture Notes',
      body,
      querySelector: (sel) => body.querySelector(sel),
      querySelectorAll: (sel) => body.querySelectorAll(sel),
    },
    window: {
      getComputedStyle: (el) => {
        metrics.getComputedStyleCalls++;
        return el._computedStyle;
      },
    },
    metrics,
  };
}

export function buildShortDocument() {
  const metrics = createDomMetrics();
  const body = new MockElement('body', {}, metrics);
  const p = new MockElement('p', {}, metrics);
  p.appendChild(new MockTextNode('Too short to quiz.', metrics));
  body.appendChild(p);
  return {
    document: {
      title: 'Short Page',
      body,
      querySelector: (sel) => body.querySelector(sel),
      querySelectorAll: (sel) => body.querySelectorAll(sel),
    },
    window: { getComputedStyle: () => ({ display: 'block', visibility: 'visible' }) },
    metrics,
  };
}

export function createChromeMock({ docFactory, initialStorage = {} } = {}) {
  const storage = { ...initialStorage };
  const storageListeners = [];
  const messageListeners = [];
  const notificationClickListeners = [];

  const stats = {
    storageGets: 0,
    storageSets: 0,
    executeScriptCalls: 0,
    notificationsCreated: [],
    openOptionsCalls: 0,
  };

  const chrome = {
    storage: {
      local: {
        async get(keys) {
          stats.storageGets++;
          if (keys == null) return { ...storage };
          if (typeof keys === 'string') return { [keys]: storage[keys] };
          if (Array.isArray(keys)) {
            const out = {};
            for (const k of keys) {
              if (k in storage) out[k] = storage[k];
            }
            return out;
          }
          const out = { ...keys };
          for (const k of Object.keys(keys)) {
            if (k in storage) out[k] = storage[k];
          }
          return out;
        },
        async set(updates) {
          stats.storageSets++;
          const changes = {};
          for (const [k, v] of Object.entries(updates)) {
            const oldValue = storage[k];
            storage[k] = v;
            changes[k] = { oldValue, newValue: v };
          }
          for (const fn of [...storageListeners]) {
            fn(changes, 'local');
          }
        },
      },
      onChanged: {
        addListener(fn) {
          storageListeners.push(fn);
        },
        removeListener(fn) {
          const idx = storageListeners.indexOf(fn);
          if (idx >= 0) storageListeners.splice(idx, 1);
        },
      },
    },
    tabs: {
      async query() {
        return [{ id: 42, url: 'https://example.edu/article', title: 'Article' }];
      },
    },
    scripting: {
      async executeScript({ func, args = [] }) {
        stats.executeScriptCalls++;
        const { document, window } = docFactory();
        // Run serialized func.toString() inside an isolated VM context (enforces MV3 executeScript rules)
        const isolatedFn = vm.runInNewContext(`(${func.toString()})`, {
          document,
          window,
          Set, Map, Array, Object, String, Number, Math, RegExp, Boolean, JSON, Error,
        });
        return [{ result: isolatedFn(...args) }];
      },
    },
    notifications: {
      create(id, opts) {
        stats.notificationsCreated.push({ id, opts });
        return id;
      },
      onClicked: {
        addListener(fn) {
          notificationClickListeners.push(fn);
        },
      },
    },
    action: {
      async openPopup() {},
    },
    runtime: {
      lastError: null,
      getURL(p) {
        return `chrome-extension://test-id/${p}`;
      },
      openOptionsPage() {
        stats.openOptionsCalls++;
      },
      getPlatformInfo(callback) {
        stats.keepAwakeCalls = (stats.keepAwakeCalls || 0) + 1;
        callback({ os: 'test' });
      },
      onMessage: {
        addListener(fn) {
          messageListeners.push(fn);
        },
      },
      sendMessage(message, callback) {
        let replied = false;
        const sendResponse = (resp) => {
          if (replied) return;
          replied = true;
          if (callback) callback(resp);
        };
        for (const fn of messageListeners) {
          fn(message, {}, sendResponse);
        }
      },
    },
  };

  function sendMessageAsync(message) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage(message, resolve);
    });
  }

  return { chrome, storage, stats, sendMessageAsync, storageListeners };
}

export function createMockQuizPayload(tag = 'default') {
  return {
    questions: [
      {
        question: `[${tag}] What keeps replicated state machines linearizable?`,
        options: ['Quorum log ordering', 'Ignoring disk writes', 'Removing leaders', 'Disabling timeouts'],
        correctIndex: 0,
        explanation: 'Quorum log ordering enforces a single agreed sequence of commands.',
      },
      {
        question: `[${tag}] Why do consensus systems take snapshots?`,
        options: ['To block readers', 'To compact historical log state', 'To delete metadata', 'To skip elections'],
        correctIndex: 1,
        explanation: 'Snapshots bound log growth while letting readers continue.',
      },
      {
        question: `[${tag}] What happens before acknowledging a commit?`,
        options: ['Write-ahead entries are persisted', 'All caches are purged', 'Peers disconnect', 'Timers stop'],
        correctIndex: 0,
        explanation: 'Write-ahead persistence ensures committed entries survive crashes.',
      },
    ],
  };
}
