import fs from 'node:fs';

const VOID_TAGS = new Set([
  'AREA', 'BASE', 'BR', 'COL', 'EMBED', 'HR', 'IMG', 'INPUT',
  'LINK', 'META', 'PARAM', 'SOURCE', 'TRACK', 'WBR', 'PATH', 'LINE', 'CIRCLE', 'RECT',
]);

function decodeEntities(text) {
  return String(text)
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function camelDataKey(attrName) {
  return attrName
    .slice(5)
    .replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
}

class ClassList {
  constructor(el) {
    this._el = el;
  }

  _tokens() {
    return String(this._el._className || '').split(/\s+/).filter(Boolean);
  }

  _save(tokens) {
    this._el._className = tokens.join(' ');
    this._el._attrs.set('class', this._el._className);
  }

  add(...names) {
    const set = new Set(this._tokens());
    for (const n of names) if (n) set.add(n);
    this._save([...set]);
  }

  remove(...names) {
    const drop = new Set(names);
    this._save(this._tokens().filter(t => !drop.has(t)));
  }

  toggle(name, force) {
    const has = this.contains(name);
    const shouldHave = force === undefined ? !has : Boolean(force);
    if (shouldHave) this.add(name);
    else this.remove(name);
    return shouldHave;
  }

  contains(name) {
    return this._tokens().includes(name);
  }
}

export class HtmlTextNode {
  constructor(text) {
    this.nodeType = 3;
    this.nodeValue = String(text);
    this.parentNode = null;
  }
}

export class HtmlElement {
  constructor(tagName, attrs = {}) {
    this.nodeType = 1;
    this.tagName = tagName.toUpperCase();
    this.parentNode = null;
    this.childNodes = [];
    this._attrs = new Map();
    this._listeners = new Map();
    this._className = '';
    this.style = {};
    this.dataset = {};
    this.disabled = false;
    this.checked = false;
    this.hidden = false;
    this.href = '';
    this.download = '';
    this._value = '';
    this._selectedIndex = 0;
    this._rawInnerHTML = '';

    for (const [k, v] of Object.entries(attrs)) {
      this.setAttribute(k, v);
    }

    this.classList = new ClassList(this);
  }

  get id() {
    return this._attrs.get('id') || '';
  }

  set id(v) {
    this._attrs.set('id', String(v));
  }

  get className() {
    return this._className;
  }

  set className(v) {
    this._className = String(v);
    this._attrs.set('class', this._className);
  }

  get type() {
    return this._attrs.get('type') || '';
  }

  set type(v) {
    this._attrs.set('type', String(v));
  }

  get value() {
    if (this.tagName === 'SELECT') {
      if (this._value) return this._value;
      const opts = this.children.filter(c => c.tagName === 'OPTION');
      if (opts[this._selectedIndex]) return opts[this._selectedIndex].value;
      return '';
    }
    return this._value;
  }

  set value(v) {
    this._value = String(v);
    if (this.tagName === 'SELECT') {
      const opts = this.children.filter(c => c.tagName === 'OPTION');
      const idx = opts.findIndex(o => o.value === this._value);
      if (idx >= 0) this._selectedIndex = idx;
    }
  }

  get selectedIndex() {
    return this._selectedIndex;
  }

  set selectedIndex(idx) {
    this._selectedIndex = idx;
    if (this.tagName === 'SELECT') {
      const opts = this.children.filter(c => c.tagName === 'OPTION');
      if (opts[idx]) this._value = opts[idx].value;
    }
  }

  get children() {
    return this.childNodes.filter(n => n.nodeType === 1);
  }

  get textContent() {
    let out = '';
    for (const child of this.childNodes) {
      if (child.nodeType === 3) out += child.nodeValue;
      else if (child.nodeType === 1) out += child.textContent;
    }
    return out;
  }

  set textContent(val) {
    this.childNodes = [];
    this._rawInnerHTML = '';
    const str = String(val ?? '');
    if (str.length > 0) {
      const t = new HtmlTextNode(str);
      t.parentNode = this;
      this.childNodes.push(t);
    }
  }

  get innerHTML() {
    return this._rawInnerHTML;
  }

  set innerHTML(html) {
    this._rawInnerHTML = String(html ?? '');
    this.childNodes = [];
    if (this._rawInnerHTML.trim()) {
      const frag = parseHtmlFragment(this._rawInnerHTML);
      for (const node of frag) {
        this.appendChild(node);
      }
    }
  }

  getAttribute(name) {
    const key = name.toLowerCase();
    return this._attrs.has(key) ? this._attrs.get(key) : null;
  }

  setAttribute(name, value) {
    const key = name.toLowerCase();
    const val = value === undefined ? '' : String(value);
    this._attrs.set(key, val);
    if (key === 'class') this._className = val;
    if (key === 'disabled') this.disabled = true;
    if (key === 'checked') this.checked = true;
    if (key === 'hidden') this.hidden = true;
    if (key === 'href') this.href = val;
    if (key === 'download') this.download = val;
    if (key === 'value') this._value = val;
    if (key.startsWith('data-')) {
      this.dataset[camelDataKey(key)] = val;
    }
  }

  appendChild(child) {
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }

  remove() {
    if (!this.parentNode) return;
    const idx = this.parentNode.childNodes.indexOf(this);
    if (idx >= 0) this.parentNode.childNodes.splice(idx, 1);
    this.parentNode = null;
  }

  addEventListener(event, handler) {
    if (!this._listeners.has(event)) this._listeners.set(event, []);
    this._listeners.get(event).push(handler);
  }

  dispatchEvent(eventName, eventObj = {}) {
    const list = this._listeners.get(eventName) || [];
    for (const fn of [...list]) {
      fn({ type: eventName, target: this, ...eventObj });
    }
  }

  click() {
    if (this.disabled) return;
    this.dispatchEvent('click');
  }

  querySelectorAll(selector) {
    const results = [];
    const parts = selector.split(',').map(s => s.trim()).filter(Boolean);
    const stack = [...this.childNodes].reverse();
    while (stack.length > 0) {
      const node = stack.pop();
      if (node.nodeType !== 1) continue;
      if (parts.some(p => matchesCompoundSelector(node, p))) {
        results.push(node);
      }
      for (let i = node.childNodes.length - 1; i >= 0; i--) {
        stack.push(node.childNodes[i]);
      }
    }
    return results;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
}

function matchesCompoundSelector(el, selector) {
  let rem = selector.trim();
  if (!rem) return false;

  // Handle :checked pseudo-class
  if (rem.includes(':checked')) {
    if (!el.checked) return false;
    rem = rem.replace(/:checked/g, '');
  }

  // Extract attribute selectors [name="val"] or [name]
  const attrRegex = /\[([^=\]]+)(?:="([^"]*)")?\]/g;
  let attrMatch;
  while ((attrMatch = attrRegex.exec(rem)) !== null) {
    const [, attrName, expected] = attrMatch;
    const actual = attrName === 'value' ? el.value : el.getAttribute(attrName);
    if (expected === undefined) {
      if (actual === null) return false;
    } else if (actual !== expected) {
      return false;
    }
  }
  rem = rem.replace(attrRegex, '');

  // Extract #id
  const idMatch = rem.match(/#([a-zA-Z0-9_-]+)/);
  if (idMatch) {
    if (el.id !== idMatch[1]) return false;
    rem = rem.replace(idMatch[0], '');
  }

  // Extract .class tokens
  const classRegex = /\.([a-zA-Z0-9_-]+)/g;
  let clsMatch;
  while ((clsMatch = classRegex.exec(rem)) !== null) {
    if (!el.classList.contains(clsMatch[1])) return false;
  }
  rem = rem.replace(classRegex, '').trim();

  if (rem && rem !== '*') {
    if (el.tagName.toLowerCase() !== rem.toLowerCase()) return false;
  }
  return true;
}

function parseAttributes(rawAttrs) {
  const attrs = {};
  const regex = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = regex.exec(rawAttrs)) !== null) {
    const name = m[1];
    const value = m[2] ?? m[3] ?? m[4] ?? '';
    attrs[name] = decodeEntities(value);
  }
  return attrs;
}

function parseHtmlFragment(html) {
  const cleaned = html
    .replace(/<!DOCTYPE[^>]*>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '');

  const root = new HtmlElement('fragment');
  const stack = [root];
  const tokenRegex = /<\/([a-zA-Z0-9:-]+)\s*>|<([a-zA-Z0-9:-]+)([\s\S]*?)(\/?)>|([^<]+)/g;
  let match;

  while ((match = tokenRegex.exec(cleaned)) !== null) {
    const [, closeTag, openTag, rawAttrs, selfClose, text] = match;
    if (closeTag) {
      const upper = closeTag.toUpperCase();
      for (let i = stack.length - 1; i >= 1; i--) {
        if (stack[i].tagName === upper) {
          stack.length = i;
          break;
        }
      }
      continue;
    }

    if (openTag) {
      const attrs = parseAttributes(rawAttrs || '');
      const el = new HtmlElement(openTag, attrs);
      stack[stack.length - 1].appendChild(el);
      if (!selfClose && !VOID_TAGS.has(el.tagName)) {
        stack.push(el);
      }
      continue;
    }

    if (text) {
      const decoded = decodeEntities(text);
      if (decoded) {
        const node = new HtmlTextNode(decoded);
        stack[stack.length - 1].appendChild(node);
      }
    }
  }

  return root.childNodes;
}

export function loadHtmlDocument(filePath) {
  const html = fs.readFileSync(filePath, 'utf8');
  const root = new HtmlElement('document');
  for (const node of parseHtmlFragment(html)) {
    root.appendChild(node);
  }

  const docListeners = new Map();
  const winListeners = new Map();
  const clickedLinks = [];

  const document = {
    body: root.querySelector('body') || root,
    getElementById(id) {
      return root.querySelector(`#${id}`);
    },
    querySelector(selector) {
      return root.querySelector(selector);
    },
    querySelectorAll(selector) {
      return root.querySelectorAll(selector);
    },
    createElement(tag) {
      const el = new HtmlElement(tag);
      if (el.tagName === 'A') {
        const origClick = el.click.bind(el);
        el.click = () => {
          clickedLinks.push({
            href: el.href,
            download: el.download,
            connected: Boolean(el.parentNode),
          });
          origClick();
        };
      }
      return el;
    },
    getClickedLinks() {
      return clickedLinks;
    },
    addEventListener(event, fn) {
      if (!docListeners.has(event)) docListeners.set(event, []);
      docListeners.get(event).push(fn);
    },
    async triggerDOMContentLoaded() {
      const handlers = docListeners.get('DOMContentLoaded') || [];
      for (const fn of handlers) {
        await fn();
      }
    },
  };

  let windowClosed = false;
  const windowObj = {
    addEventListener(event, fn) {
      if (!winListeners.has(event)) winListeners.set(event, []);
      winListeners.get(event).push(fn);
    },
    triggerUnload() {
      const handlers = winListeners.get('unload') || [];
      for (const fn of handlers) fn();
    },
    close() {
      windowClosed = true;
    },
    isClosed: () => windowClosed,
  };

  return { document, window: windowObj, root };
}
