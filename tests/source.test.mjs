import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractFilePath, makeRendererSource } from '../sidecars/file-actions/source.mjs';
import {
  buildActionSpec,
  buildResolveDefaultAppScript,
  cleanAppName,
  clearDefaultAppCache,
  getExtensionKey,
  getFileExtension,
  inspectTarget,
  normalizePlatformPath,
  resolveDefaultAppName,
  resolveTargetMeta,
  runAction,
  safePath,
} from '../sidecars/file-actions/actions.mjs';
import {
  MESSAGES,
  detectSystemLanguage,
  formatOpenDefaultLabel,
  getMessages,
  normalizeLanguage,
  parseDefaultsLanguages,
  parseRegQueryLocale,
} from '../sidecars/file-actions/i18n.mjs';

function decodeEncodedCommand(args) {
  const index = args.indexOf('-EncodedCommand');
  assert.notEqual(index, -1);
  return Buffer.from(args[index + 1], 'base64').toString('utf16le');
}

function makeFakeStat({ isDirectory = false, isFile = true, size = 12 } = {}) {
  return {
    isDirectory: () => isDirectory,
    isFile: () => isFile,
    size,
  };
}

function createFakeChild({ exitCode = 0, emitError = null, emitStdinError = null } = {}) {
  const child = new EventEmitter();
  child.stderr = new EventEmitter();
  child.stdin = new EventEmitter();
  child.written = [];
  child.unreffed = false;
  child.unref = () => { child.unreffed = true; };
  child.stdin.end = chunk => {
    if (chunk !== undefined) child.written.push(Buffer.from(chunk));
    queueMicrotask(() => {
      if (emitStdinError) child.stdin.emit('error', emitStdinError);
      if (emitError) child.emit('error', emitError);
      else child.emit('close', exitCode);
    });
  };
  return child;
}

function createMockDom({ navigator = {}, intlLocale = 'en-US' } = {}) {
  const docListeners = new Map();
  const winListeners = new Map();
  let nextTimerId = 1;

  const toDatasetKey = attr => attr.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());

  class MockElement {
    constructor(tagName) {
      this.tagName = String(tagName || 'DIV').toUpperCase();
      this.attributes = new Map();
      this.dataset = {};
      this.children = [];
      this.parentElement = null;
      this.style = {};
      this.hidden = false;
      this.disabled = false;
      this.title = '';
      this.lang = '';
      this._id = '';
      this._className = '';
      this._textContent = '';
      this._listeners = new Map();
      this.isConnected = true;
      this.classList = {
        contains: cls => this._className.split(/\s+/).filter(Boolean).includes(cls),
        add: cls => {
          const set = new Set(this._className.split(/\s+/).filter(Boolean));
          set.add(cls);
          this._className = [...set].join(' ');
        },
        remove: cls => {
          const list = this._className.split(/\s+/).filter(Boolean).filter(c => c !== cls);
          this._className = list.join(' ');
        },
      };
    }

    get id() { return this._id; }
    set id(val) { this._id = String(val); this.attributes.set('id', this._id); }

    get className() { return this._className; }
    set className(val) { this._className = String(val); this.attributes.set('class', this._className); }

    get textContent() {
      return this.children.length
        ? this.children.map(child => child.textContent).join('')
        : this._textContent;
    }
    set textContent(val) {
      this.children = [];
      this._textContent = String(val ?? '');
    }

    set innerHTML(html) {
      this.children = [];
      this._textContent = '';
      const stack = [this];
      const tokenRe = /<(\/?)([a-zA-Z0-9-]+)([^>]*?)(\/?)>/g;
      let match;
      while ((match = tokenRe.exec(String(html))) !== null) {
        const [, closing, tag, rawAttrs, selfClosing] = match;
        if (closing) {
          if (stack.length > 1) stack.pop();
          continue;
        }
        const el = new MockElement(tag);
        const attrRe = /([a-zA-Z0-9:-]+)(?:="([^"]*)")?/g;
        let attrMatch;
        while ((attrMatch = attrRe.exec(rawAttrs)) !== null) {
          const [, name, value = ''] = attrMatch;
          el.setAttribute(name, value);
        }
        stack.at(-1).appendChild(el);
        if (!selfClosing) stack.push(el);
      }
    }

    setAttribute(name, value) {
      const str = String(value);
      this.attributes.set(name, str);
      if (name === 'id') this._id = str;
      else if (name === 'class') this._className = str;
      else if (name === 'hidden') this.hidden = true;
      else if (name === 'disabled') this.disabled = true;
      else if (name.startsWith('data-')) this.dataset[toDatasetKey(name)] = str;
    }

    getAttribute(name) {
      return this.attributes.has(name) ? this.attributes.get(name) : null;
    }

    hasAttribute(name) {
      return this.attributes.has(name);
    }

    appendChild(child) {
      child.parentElement = this;
      this.children.push(child);
      return child;
    }

    append(...nodes) {
      for (const node of nodes) this.appendChild(node);
    }

    remove() {
      if (!this.parentElement) return;
      this.parentElement.children = this.parentElement.children.filter(c => c !== this);
      this.parentElement = null;
    }

    contains(node) {
      let cur = node;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentElement;
      }
      return false;
    }

    matchesSimple(part) {
      let token = part;
      if (token.endsWith(':not(:disabled)')) {
        if (this.disabled) return false;
        token = token.slice(0, -':not(:disabled)'.length);
      }
      if (token.startsWith('.')) return this.classList.contains(token.slice(1));
      const attrMatch = token.match(/^\[([^=\]]+)(?:="([^"]*)")?\]$/);
      if (attrMatch) {
        const [, attr, expected] = attrMatch;
        const actual = this.getAttribute(attr);
        return expected === undefined ? actual !== null : actual === expected;
      }
      return this.tagName === token.toUpperCase();
    }

    matches(selector) {
      return selector.split(',').some(group => {
        const chain = group.trim().split(/\s+/);
        let cur = this;
        for (let i = chain.length - 1; i >= 0; i -= 1) {
          const token = chain[i];
          if (i === chain.length - 1) {
            if (!cur.matchesSimple(token)) return false;
          } else {
            cur = cur.parentElement;
            while (cur && !cur.matchesSimple(token)) cur = cur.parentElement;
            if (!cur) return false;
          }
        }
        return true;
      });
    }

    querySelectorAll(selector) {
      const results = [];
      const walk = node => {
        for (const child of node.children) {
          if (child.matches(selector)) results.push(child);
          walk(child);
        }
      };
      walk(this);
      return results;
    }

    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }

    closest(selector) {
      let cur = this;
      while (cur) {
        if (cur.matches(selector)) return cur;
        cur = cur.parentElement;
      }
      return null;
    }

    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }

    dispatchEvent(event) {
      event.target ??= this;
      for (const fn of this._listeners.get(event.type) || []) fn(event);
    }

    click() {
      this.dispatchEvent({ type: 'click', stopPropagation() {} });
    }

    focus() {
      document.activeElement = this;
    }

    getBoundingClientRect() {
      return { left: 0, top: 0, right: 240, bottom: 220, width: 240, height: 220 };
    }
  }

  const head = new MockElement('HEAD');
  const documentElement = new MockElement('HTML');
  const body = new MockElement('BODY');
  documentElement.append(head, body);

  const findById = (root, id) => {
    for (const child of root.children) {
      if (child.id === id) return child;
      const nested = findById(child, id);
      if (nested) return nested;
    }
    return null;
  };

  const document = {
    head,
    documentElement,
    body,
    activeElement: null,
    createElement: tag => new MockElement(tag),
    getElementById: id => findById(documentElement, id),
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, new Set());
      docListeners.get(type).add(fn);
    },
    removeEventListener: (type, fn) => {
      docListeners.get(type)?.delete(fn);
    },
    dispatchEvent: event => {
      for (const fn of docListeners.get(event.type) || []) fn(event);
    },
  };

  const sandbox = {
    Element: MockElement,
    document,
    navigator,
    innerWidth: 1280,
    innerHeight: 800,
    getComputedStyle: () => ({ colorScheme: 'light' }),
    setTimeout: () => nextTimerId++,
    clearTimeout: () => {},
    addEventListener: (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, new Set());
      winListeners.get(type).add(fn);
    },
    removeEventListener: (type, fn) => {
      winListeners.get(type)?.delete(fn);
    },
    dispatchWindowEvent: event => {
      for (const fn of winListeners.get(event.type) || []) fn(event);
    },
    Intl: {
      DateTimeFormat: () => ({
        resolvedOptions: () => ({ locale: intlLocale }),
      }),
    },
    docListeners,
    winListeners,
  };
  sandbox.window = sandbox;
  return sandbox;
}

function openMenuFor(sandbox, path) {
  const target = sandbox.document.createElement('a');
  target.setAttribute('data-path', path);
  sandbox.document.body.appendChild(target);
  sandbox.document.dispatchEvent({
    type: 'contextmenu',
    target,
    clientX: 40,
    clientY: 60,
    preventDefault() {},
    stopPropagation() {},
  });
  return {
    menu: sandbox.document.getElementById('agy-file-actions-menu'),
    submenu: sandbox.document.getElementById('agy-file-actions-submenu'),
  };
}

test('renderer source embeds bilingual messages and platform-specific labels', () => {
  const winSource = makeRendererSource('agyFileActionsV2', { platform: 'win32' });
  assert.match(winSource, /contextmenu/);
  assert.match(winSource, /在资源管理器中打开/);
  assert.match(winSource, /Reveal in File Explorer/);
  assert.match(winSource, /agyFileActionsV2/);

  const macSource = makeRendererSource('agyFileActionsV2', { platform: 'darwin', language: 'zh' });
  assert.match(macSource, /在访达中显示/);
  assert.match(macSource, /Reveal in Finder/);
  assert.match(macSource, /选择应用程序…/);
  assert.match(macSource, /Choose Application…/);
});

test('extractFilePath handles Windows, POSIX URIs, structured punctuation, and rejects false positives', () => {
  assert.equal(
    extractFilePath({ attributes: ['file:///c%3A/Users/19890/space%20dir/a.pdf#L0-16'] }, 'win32'),
    'c:\\Users\\19890\\space dir\\a.pdf'
  );
  assert.equal(
    extractFilePath({ attributes: ['\\\\server\\share\\folder\\test.txt'] }, 'win32'),
    '\\\\server\\share\\folder\\test.txt'
  );
  assert.equal(
    extractFilePath({ attributes: ['C:\\temp\\folder (2)'] }, 'win32'),
    'C:\\temp\\folder (2)'
  );
  assert.equal(
    extractFilePath({ attributes: ['slashCommand:compact'] }, 'win32'),
    ''
  );
  assert.equal(
    extractFilePath({ text: 'Visit https://example.org/help for docs', signature: 'file-link' }, 'win32'),
    ''
  );

  // macOS POSIX URIs and safe text extraction
  assert.equal(
    extractFilePath({ attributes: ['file:///Users/alice/my%20doc%20%231.md#L10-L20'] }, 'darwin'),
    '/Users/alice/my doc #1.md'
  );
  assert.equal(
    extractFilePath({ attributes: ['file://evil.com/Users/alice/secret.txt'] }, 'darwin'),
    ''
  );
  assert.equal(
    extractFilePath({ attributes: ['/Users/alice/folder (2)'] }, 'darwin'),
    '/Users/alice/folder (2)'
  );
  assert.equal(
    extractFilePath({ href: '/pricing', signature: 'a nav-link' }, 'darwin'),
    ''
  );
  assert.equal(
    extractFilePath({ text: 'match /bar/baz regex', signature: 'file-pill' }, 'darwin'),
    ''
  );
  assert.equal(
    extractFilePath({ text: 'See (/Users/alice/notes.md)', signature: 'file-pill' }, 'darwin'),
    '/Users/alice/notes.md'
  );
});

test('normalizePlatformPath and safePath validate Windows and macOS boundaries', () => {
  assert.equal(normalizePlatformPath('C:\\', { platform: 'win32' }), 'C:\\');
  assert.equal(normalizePlatformPath('\\\\server\\share\\', { platform: 'win32' }), '\\\\server\\share');
  assert.equal(normalizePlatformPath('\\\\server', { platform: 'win32' }), '');
  assert.equal(normalizePlatformPath('\\\\?\\C:\\temp\\a.txt', { platform: 'win32' }), '');
  assert.equal(normalizePlatformPath('C:\\temp\\bad".txt', { platform: 'win32' }), '');

  assert.equal(normalizePlatformPath('/', { platform: 'darwin' }), '/');
  assert.equal(normalizePlatformPath('/Users/alice/dir/', { platform: 'darwin' }), '/Users/alice/dir');
  assert.equal(normalizePlatformPath('/Users/alice/quote "file" \'ok\' \\name.txt', { platform: 'darwin' }), '/Users/alice/quote "file" \'ok\' \\name.txt');
  assert.equal(normalizePlatformPath('relative/path.txt', { platform: 'darwin' }), '');
  assert.equal(normalizePlatformPath('/Users/alice/\0bad', { platform: 'darwin' }), '');
  assert.equal(normalizePlatformPath('/tmp/test', { platform: 'linux' }), '');

  const dir = mkdtempSync(join(tmpdir(), 'agy file actions '));
  try {
    const file = join(dir, 'hello world.mjs');
    writeFileSync(file, 'console.log(1);\n', 'utf8');
    const forward = file.replaceAll('\\', '/');
    assert.equal(safePath(forward, { platform: 'win32' }), file);
    assert.equal(safePath(file + '"', { platform: 'win32' }), '');
    assert.equal(safePath(join(dir, 'missing.txt'), { platform: 'win32' }), '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('getFileExtension and getExtensionKey match path.extname for dotfiles and uppercase names', () => {
  assert.equal(getFileExtension('/Users/alice/.txt', { platform: 'darwin' }), '');
  assert.equal(getFileExtension('/Users/alice/.config.MD', { platform: 'darwin' }), 'md');
  assert.equal(getFileExtension('C:\\temp\\.txt', { platform: 'win32' }), '');
  assert.equal(getExtensionKey('C:\\temp\\report.MD', { platform: 'win32' }), '.md');
  assert.equal(getExtensionKey('C:\\temp\\.hidden', { platform: 'win32' }), '');
});

test('Windows buildActionSpec uses static scripts with env vars and -FilePath', () => {
  const target = "C:\\temp\\it’s ‘quoted’ + 中文.md";
  const fileInfo = { path: target, isDirectory: false, isFile: true, size: 64 };
  const dirInfo = { path: 'C:\\temp\\my dir', isDirectory: true, isFile: false, size: 0 };
  const dotInfo = { path: 'C:\\temp\\.txt', isDirectory: false, isFile: true, size: 12 };

  const revealFile = buildActionSpec('reveal', fileInfo, { platform: 'win32' });
  assert.equal(revealFile.command, 'explorer.exe');
  assert.deepEqual(revealFile.args, [`/select,"${target}"`]);
  assert.equal(revealFile.options.windowsVerbatimArguments, true);

  const revealDir = buildActionSpec('reveal', dirInfo, { platform: 'win32' });
  assert.deepEqual(revealDir.args, ['"C:\\temp\\my dir"']);

  const openDefault = buildActionSpec('open-default', fileInfo, { platform: 'win32' });
  assert.equal(openDefault.command, 'powershell.exe');
  assert.equal(openDefault.options.detached, false);
  assert.equal(openDefault.options.env.AGY_FILE_TARGET, target);
  const openDefaultScript = decodeEncodedCommand(openDefault.args);
  assert.equal(openDefaultScript, 'Start-Process -FilePath $env:AGY_FILE_TARGET');
  assert.doesNotMatch(openDefaultScript, /-LiteralPath/);

  const openWith = buildActionSpec('open-with', fileInfo, { platform: 'win32' });
  assert.equal(openWith.command, 'rundll32.exe');
  assert.deepEqual(openWith.args, [`shell32.dll,OpenAs_RunDLL ${target}`]);
  assert.equal(buildActionSpec('open-with', dirInfo, { platform: 'win32' }), null);

  const saveAsZh = buildActionSpec('save-as', fileInfo, { language: 'zh', platform: 'win32' });
  assert.equal(saveAsZh.options.env.AGY_FILE_TARGET, target);
  assert.equal(saveAsZh.options.env.AGY_SAVE_ALL_FILES, '所有文件');
  assert.match(decodeEncodedCommand(saveAsZh.args), /\$env:AGY_SAVE_ALL_FILES/);
  assert.equal(buildActionSpec('save-as', dirInfo, { platform: 'win32' }), null);

  const copyPath = buildActionSpec('copy-path', fileInfo, { platform: 'win32' });
  assert.equal(copyPath.options.env.AGY_FILE_TARGET, target);
  assert.equal(decodeEncodedCommand(copyPath.args), 'Set-Clipboard -Value $env:AGY_FILE_TARGET');

  const copyContent = buildActionSpec('copy-content', fileInfo, { platform: 'win32' });
  assert.equal(copyContent.options.env.AGY_FILE_TARGET, target);
  assert.match(decodeEncodedCommand(copyContent.args), /Get-Item -LiteralPath \$env:AGY_FILE_TARGET/);
  assert.equal(buildActionSpec('copy-content', dotInfo, { platform: 'win32' }), null);
});

test('macOS buildActionSpec and runAction handle Finder, picker cancel/success, copyFile, and pbcopy', async () => {
  const filePath = '/Users/alice/My "Notes" 中文.MD';
  const fileInfo = { path: filePath, isDirectory: false, isFile: true, size: 12 };
  const dirInfo = { path: '/Users/alice/folder', isDirectory: true, isFile: false, size: 0 };
  const appInfo = { path: '/Applications/Demo.app', isDirectory: true, isFile: false, size: 0 };
  const dotInfo = { path: '/Users/alice/.txt', isDirectory: false, isFile: true, size: 5 };

  assert.deepEqual(buildActionSpec('reveal', fileInfo, { platform: 'darwin' }).args, ['-R', filePath]);
  assert.deepEqual(buildActionSpec('reveal', dirInfo, { platform: 'darwin' }).args, [dirInfo.path]);
  assert.deepEqual(buildActionSpec('reveal', appInfo, { platform: 'darwin' }).args, ['-R', appInfo.path]);
  assert.deepEqual(buildActionSpec('open-default', fileInfo, { platform: 'darwin' }).args, [filePath]);
  assert.equal(buildActionSpec('open-with', dirInfo, { platform: 'darwin' }), null);
  assert.equal(buildActionSpec('save-as', dirInfo, { platform: 'darwin' }), null);
  assert.equal(buildActionSpec('copy-content', dotInfo, { platform: 'darwin' }), null);

  const openWithSpec = buildActionSpec('open-with', fileInfo, { platform: 'darwin' });
  assert.equal(openWithSpec.command, '/usr/bin/osascript');
  assert.equal(openWithSpec.args[0], '-e');
  assert.equal(openWithSpec.args[2], '/Applications');

  const saveAsSpec = buildActionSpec('save-as', fileInfo, { platform: 'darwin' });
  assert.equal(saveAsSpec.args[2], '/Users/alice');
  assert.equal(saveAsSpec.args[3], 'My "Notes" 中文.MD');

  const statImpl = path => {
    if (path === filePath) return makeFakeStat({ isFile: true, size: 12 });
    if (path === dirInfo.path) return makeFakeStat({ isDirectory: true, isFile: false });
    throw new Error('ENOENT');
  };

  // open-with cancel returns false without spawning open
  const spawned = [];
  const spawnImpl = (cmd, args, opts) => {
    const child = createFakeChild();
    spawned.push({ cmd, args, opts, child });
    return child;
  };
  assert.equal(
    await runAction('open-with', filePath, {
      platform: 'darwin',
      statImpl,
      spawnImpl,
      execFileImpl: (_cmd, _args, _opts, cb) => cb(null, '\n', ''),
    }),
    false
  );
  assert.equal(spawned.length, 0);

  // open-with success spawns /usr/bin/open -a <picked> <target>
  assert.equal(
    await runAction('open-with', filePath, {
      platform: 'darwin',
      statImpl,
      spawnImpl,
      execFileImpl: (_cmd, _args, _opts, cb) => cb(null, '/Applications/Visual Studio Code.app\n', ''),
    }),
    true
  );
  assert.equal(spawned.at(-1).cmd, '/usr/bin/open');
  assert.deepEqual(spawned.at(-1).args, ['-a', '/Applications/Visual Studio Code.app', filePath]);

  // save-as rejects same-as-source and copies to chosen new path
  const copies = [];
  assert.equal(
    await runAction('save-as', filePath, {
      platform: 'darwin',
      statImpl,
      execFileImpl: (_cmd, _args, _opts, cb) => cb(null, `${filePath}\n`, ''),
      copyFileImpl: async (s, d) => copies.push([s, d]),
    }),
    false
  );
  assert.equal(copies.length, 0);

  assert.equal(
    await runAction('save-as', filePath, {
      platform: 'darwin',
      statImpl,
      execFileImpl: (_cmd, _args, _opts, cb) => cb(null, '/Users/alice/copy.md\n', ''),
      copyFileImpl: async (s, d) => copies.push([s, d]),
    }),
    true
  );
  assert.deepEqual(copies, [[filePath, '/Users/alice/copy.md']]);

  // save-as osascript error returns false
  assert.equal(
    await runAction('save-as', filePath, {
      platform: 'darwin',
      statImpl,
      execFileImpl: (_cmd, _args, _opts, cb) => cb(new Error('boom'), '', ''),
    }),
    false
  );

  // copy-path pipes exact UTF-8 bytes to pbcopy
  assert.equal(await runAction('copy-path', filePath, { platform: 'darwin', statImpl, spawnImpl }), true);
  assert.equal(spawned.at(-1).cmd, '/usr/bin/pbcopy');
  assert.equal(Buffer.concat(spawned.at(-1).child.written).toString('utf8'), filePath);

  // copy-content clears clipboard on empty file and rejects binary/oversized/non-UTF-8 (null)
  assert.equal(
    await runAction('copy-content', filePath, {
      platform: 'darwin',
      statImpl,
      spawnImpl,
      readFileBoundedImpl: async () => Buffer.alloc(0),
    }),
    true
  );
  assert.equal(Buffer.concat(spawned.at(-1).child.written).length, 0);

  assert.equal(
    await runAction('copy-content', filePath, {
      platform: 'darwin',
      statImpl,
      spawnImpl,
      readFileBoundedImpl: async () => null,
    }),
    false
  );

  // pbcopy nonzero exit or stdin error returns false
  assert.equal(
    await runAction('copy-path', filePath, {
      platform: 'darwin',
      statImpl,
      spawnImpl: () => createFakeChild({ exitCode: 1 }),
    }),
    false
  );
  assert.equal(
    await runAction('copy-path', filePath, {
      platform: 'darwin',
      statImpl,
      spawnImpl: () => createFakeChild({ emitStdinError: new Error('EPIPE') }),
    }),
    false
  );

  // unsupported platform returns false
  assert.equal(await runAction('reveal', '/tmp', { platform: 'linux', statImpl: () => makeFakeStat({ isDirectory: true, isFile: false }) }), false);
});

test('runAction only unrefs detached child processes on Windows', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy run '));
  try {
    const file = join(dir, 'note.md');
    writeFileSync(file, '# hi\n', 'utf8');
    const calls = [];
    const fakeSpawn = (command, args, options) => {
      const child = createFakeChild();
      calls.push({ command, args, options, child });
      return child;
    };

    assert.equal(await runAction('reveal', file, { spawnImpl: fakeSpawn, platform: 'win32' }), true);
    assert.equal(calls.at(-1).child.unreffed, true);

    assert.equal(await runAction('copy-path', file, { spawnImpl: fakeSpawn, platform: 'win32' }), true);
    assert.equal(calls.at(-1).child.unreffed, false);
    assert.equal(calls.at(-1).options.detached, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('i18n parses AppleLanguages, respects platform overrides, and escapes replacement tokens', async () => {
  for (const tag of ['zh', 'zh-CN', 'zh_CN.UTF-8', 'zh-Hans-CN', 'zh-TW', 'zh-HK']) {
    assert.equal(normalizeLanguage(tag), 'zh', tag);
  }
  for (const tag of ['en', 'en-US', 'ja-JP', 'de-DE']) {
    assert.equal(normalizeLanguage(tag), 'en', tag);
  }
  for (const tag of ['', 'auto', 'C', 'POSIX', 'C.UTF-8', null, undefined]) {
    assert.equal(normalizeLanguage(tag), '', String(tag));
  }

  assert.equal(
    parseRegQueryLocale('    PreferredUILanguages    REG_MULTI_SZ    en-US\\0zh-CN\r\n', 'PreferredUILanguages'),
    'en-US'
  );
  assert.equal(parseDefaultsLanguages('(\n    "zh-Hans-CN",\n    "en-US"\n)\n'), 'zh-Hans-CN');
  assert.equal(parseDefaultsLanguages('(en-GB, ja)'), 'en-GB');
  assert.equal(parseDefaultsLanguages('not a plist'), '');

  assert.equal(getMessages('zh', { platform: 'darwin' }).reveal, '在访达中显示');
  assert.equal(getMessages('en', { platform: 'darwin' }).chooseApp, 'Choose Application…');
  assert.equal(getMessages('zh', { platform: 'win32' }).reveal, '在资源管理器中打开');

  assert.equal(formatOpenDefaultLabel('zh', 'A $& B'), '在 A $& B 中打开');
  assert.equal(formatOpenDefaultLabel('zh', '记事本'), '在记事本中打开');
  assert.equal(formatOpenDefaultLabel('en', 'Visual Studio Code'), 'Open in Visual Studio Code');

  // macOS prefers AppleLanguages over LANG when AGY_FILE_ACTIONS_LANG is unset
  assert.equal(
    await detectSystemLanguage({
      platform: 'darwin',
      env: { LANG: 'en_US.UTF-8' },
      intlLocale: 'en-US',
      execFileImpl: (_cmd, _args, _opts, cb) => cb(null, '(\n    "zh-Hans-CN",\n    "en-US"\n)\n'),
    }),
    'zh'
  );
  assert.equal(
    await detectSystemLanguage({
      platform: 'darwin',
      env: { AGY_FILE_ACTIONS_LANG: 'en', LANG: 'zh_CN.UTF-8' },
      intlLocale: 'zh-CN',
      execFileImpl: () => { throw new Error('should not be called'); },
    }),
    'en'
  );
  assert.equal(
    await detectSystemLanguage({
      platform: 'darwin',
      env: { LANG: 'zh_CN.UTF-8' },
      intlLocale: 'en-US',
      execFileImpl: (_cmd, _args, _opts, cb) => cb(new Error('missing'), ''),
    }),
    'zh'
  );
});

test('resolveDefaultAppName deduplicates in-flight lookups, skips dirs, and filters localized placeholders', async () => {
  clearDefaultAppCache();
  assert.match(buildResolveDefaultAppScript(), /\$env:AGY_FILE_EXT/);
  assert.match(buildResolveDefaultAppScript(), /hr1 != 0 && hr1 != 1/);

  for (const placeholder of ['', 'unknown', 'Unknown Application', 'Pick an app', 'Choose an app', '选取应用', '选择应用', '未知', '未知应用']) {
    assert.equal(cleanAppName(placeholder), '', placeholder);
  }
  assert.equal(cleanAppName('照片查看器\r\n'), '照片查看器');

  let calls = 0;
  let statCalls = 0;
  const statImpl = p => {
    statCalls += 1;
    if (p.endsWith('dir')) return makeFakeStat({ isDirectory: true, isFile: false });
    return makeFakeStat({ isFile: true, size: 10 });
  };
  const mockExec = (_cmd, _args, opts, cb) => {
    calls += 1;
    assert.equal(opts.env.AGY_FILE_EXT, '.md');
    setTimeout(() => cb(null, 'Visual Studio Code\r\n'), 10);
  };

  try {
    const [r1, r2] = await Promise.all([
      resolveTargetMeta('C:\\temp\\one.md', { execFileImpl: mockExec, statImpl, platform: 'win32' }),
      resolveTargetMeta('C:\\temp\\two.md', { execFileImpl: mockExec, statImpl, platform: 'win32' }),
    ]);
    assert.deepEqual(r1, { appName: 'Visual Studio Code', isDirectory: false, isFile: true });
    assert.deepEqual(r2, { appName: 'Visual Studio Code', isDirectory: false, isFile: true });
    assert.equal(calls, 1);
    assert.equal(statCalls, 2);

    assert.deepEqual(await resolveTargetMeta('C:\\temp\\mydir', { execFileImpl: mockExec, statImpl, platform: 'win32' }), {
      appName: '',
      isDirectory: true,
      isFile: false,
    });
    assert.equal(calls, 1);
    assert.equal(await resolveDefaultAppName('/Users/alice/a.md', { platform: 'darwin', statImpl }), '');
  } finally {
    clearDefaultAppCache();
  }
});

test('renderer prevents dotted directory cache bypass, rejects stale/wrong-owner replies, and handles submenu focus/Escape', () => {
  const payloads = [];
  const owner = { startedAt: 1000, pid: 10, token: 'tok-new' };
  const sandbox = createMockDom({ navigator: { language: 'zh-CN', languages: ['zh-CN'] }, intlLocale: 'zh-CN' });
  sandbox.agyFileActionsV2 = payload => payloads.push(JSON.parse(payload));
  vm.runInNewContext(makeRendererSource('agyFileActionsV2', { language: 'zh', platform: 'win32', owner }), sandbox);

  // Older owner must not supersede newer structured owner
  vm.runInNewContext(makeRendererSource('agyFileActionsV2', { language: 'en', platform: 'win32', owner: { startedAt: 999, pid: 99, token: 'tok-old' } }), sandbox);
  assert.equal(sandbox.__agyFileActionsOwner.token, 'tok-new');

  // 1. Resolve file notes.md -> populates .md extension cache
  const { menu, submenu } = openMenuFor(sandbox, 'C:\\temp\\notes.md');
  const reqNotes = payloads.at(-1);
  assert.equal(reqNotes.owner, 'tok-new');
  sandbox.__agyFileActionsSetAppInfo('tok-new', 'C:\\temp\\notes.md', 'Visual Studio Code', reqNotes.requestId, false, true);
  assert.equal(menu.querySelector('[data-action="open-default"] .agy-action-label').textContent, '在 Visual Studio Code 中打开');

  // Reopening exact same cached file skips IPC and shows cached app immediately
  const countBeforeSame = payloads.length;
  openMenuFor(sandbox, 'C:\\temp\\notes.md');
  assert.equal(payloads.length, countBeforeSame);
  assert.equal(menu.querySelector('[data-action="open-default"] .agy-action-label').textContent, '在 Visual Studio Code 中打开');

  // 2. Unseen directory named archive.md MUST still send IPC instead of trusting .md extension cache
  const countBeforeArchive = payloads.length;
  openMenuFor(sandbox, 'C:\\temp\\archive.md');
  assert.equal(payloads.length, countBeforeArchive + 1);
  const reqArchive = payloads.at(-1);
  assert.equal(reqArchive.path, 'C:\\temp\\archive.md');

  // Stale owner reply and wrong requestId reply must be ignored
  sandbox.__agyFileActionsSetAppInfo('tok-old', 'C:\\temp\\archive.md', 'Evil', reqArchive.requestId, false, true);
  sandbox.__agyFileActionsSetAppInfo('tok-new', 'C:\\temp\\archive.md', 'Stale', reqArchive.requestId + 99, false, true);
  assert.equal(menu.querySelector('[data-action="open-default"]').hidden, false);

  // Move focus into submenu before async directory reply arrives
  menu.querySelector('[data-action="open-with-menu"]').dispatchEvent({ type: 'pointerenter' });
  submenu.querySelector('[data-action="open-with"]').focus();
  sandbox.__agyFileActionsSetAppInfo('tok-new', 'C:\\temp\\archive.md', '', reqArchive.requestId, true, false);
  assert.equal(menu.querySelector('[data-action="open-default"]').hidden, true);
  assert.equal(menu.querySelector('[data-action="open-with-menu"]').hidden, true);
  assert.equal(menu.querySelector('[data-action="save-as"]').hidden, true);
  assert.equal(menu.querySelector('[data-action="copy-content"]').hidden, true);
  assert.equal(menu.querySelector('[data-action="reveal"]').hidden, false);
  assert.equal(menu.querySelector('[data-action="open-file"]').hidden, false);
  assert.equal(menu.querySelector('[data-action="copy-path"]').hidden, false);
  assert.equal(sandbox.document.activeElement, menu.querySelector('[data-action="reveal"]'));

  // 3. Missing file reply (isDirectory=false, isFile=false) must not poison extension cache
  openMenuFor(sandbox, 'C:\\temp\\missing.md');
  const reqMissing = payloads.at(-1);
  sandbox.__agyFileActionsSetAppInfo('tok-new', 'C:\\temp\\missing.md', '', reqMissing.requestId, false, false);
  openMenuFor(sandbox, 'C:\\temp\\notes.md');
  assert.equal(menu.querySelector('[data-action="open-default"] .agy-action-label').textContent, '在 Visual Studio Code 中打开');

  // 4. First Escape closes submenu only, second Escape closes whole menu
  menu.querySelector('[data-action="open-with-menu"]').dispatchEvent({ type: 'pointerenter' });
  assert.equal(submenu.hidden, false);
  sandbox.document.dispatchEvent({ type: 'keydown', key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.equal(submenu.hidden, true);
  assert.equal(menu.hidden, false);
  assert.equal(sandbox.document.activeElement, menu.querySelector('[data-action="open-with-menu"]'));
  sandbox.document.dispatchEvent({ type: 'keydown', key: 'Escape', preventDefault() {}, stopPropagation() {} });
  assert.equal(menu.hidden, true);

  // 5. Same-path stale reply after reopen must not overwrite newer state
  openMenuFor(sandbox, 'C:\\temp\\same.txt');
  const r1 = payloads.at(-1).requestId;
  sandbox.document.dispatchEvent({ type: 'keydown', key: 'Escape', preventDefault() {}, stopPropagation() {} });
  openMenuFor(sandbox, 'C:\\temp\\same.txt');
  const r2 = payloads.at(-1).requestId;
  sandbox.__agyFileActionsSetAppInfo('tok-new', 'C:\\temp\\same.txt', 'NewApp', r2, false, true);
  sandbox.__agyFileActionsSetAppInfo('tok-new', 'C:\\temp\\same.txt', 'OldApp', r1, false, true);
  assert.equal(menu.querySelector('[data-action="open-default"] .agy-action-label').textContent, '在 NewApp 中打开');

  sandbox.__agyFileActionsDispose();
  assert.equal(sandbox.__agyFileActionsOwner, undefined);
  assert.equal(sandbox.__agyFileActionsSetAppInfo, undefined);
});

test('renderer keeps macOS Finder labels across live EN/ZH switching', () => {
  const sandbox = createMockDom({ navigator: { language: 'en-US', languages: ['en-US'] }, intlLocale: 'en-US' });
  sandbox.agyFileActionsV2 = () => {};
  vm.runInNewContext(makeRendererSource('agyFileActionsV2', { platform: 'darwin', language: 'en' }), sandbox);

  const { menu, submenu } = openMenuFor(sandbox, '/Users/alice/readme.md');
  assert.equal(menu.querySelector('[data-action="reveal"] .agy-action-label').textContent, 'Reveal in Finder');
  assert.equal(submenu.querySelector('[data-action="open-with"] .agy-action-label').textContent, 'Choose Application…');

  sandbox.__agyFileActionsLang = 'zh';
  openMenuFor(sandbox, '/Users/alice/readme.md');
  assert.equal(menu.querySelector('[data-action="reveal"] .agy-action-label').textContent, '在访达中显示');
  assert.equal(submenu.querySelector('[data-action="open-with"] .agy-action-label').textContent, '选择应用程序…');
});
