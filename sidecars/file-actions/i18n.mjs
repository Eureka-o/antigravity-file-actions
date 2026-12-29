import { execFile } from 'node:child_process';

export const MESSAGES = {
  zh: {
    menuLabel: '文件操作',
    submenuLabel: '打开方式',
    reveal: '在资源管理器中打开',
    openFile: '在侧边栏中打开',
    openDefault: '在默认应用中打开',
    openDefaultNamed: '在 {app} 中打开',
    openDefaultNamedTight: '在{app}中打开',
    openWith: '打开方式',
    chooseApp: '选择其他应用…',
    saveAs: '另存为…',
    copyPath: '复制路径',
    copyContent: '复制文件内容',
    toastPathCopied: '已复制路径',
    toastContentCopied: '已复制文件内容',
    copyContentDisabledTitle: '仅支持文本文件，PDF、PPTX、DOCX 或文件夹无法复制为文本',
    copyContentEnabledTitle: '复制文本内容（不超过 1 MiB）',
    saveAsAllFiles: '所有文件',
  },
  en: {
    menuLabel: 'File Actions',
    submenuLabel: 'Open With',
    reveal: 'Reveal in File Explorer',
    openFile: 'Open in Sidebar',
    openDefault: 'Open in Default App',
    openDefaultNamed: 'Open in {app}',
    openDefaultNamedTight: 'Open in {app}',
    openWith: 'Open With',
    chooseApp: 'Choose Another App…',
    saveAs: 'Save As…',
    copyPath: 'Copy Path',
    copyContent: 'Copy File Contents',
    toastPathCopied: 'Path copied',
    toastContentCopied: 'File contents copied',
    copyContentDisabledTitle: 'Text files only; PDF, PPTX, DOCX, and folders cannot be copied as text',
    copyContentEnabledTitle: 'Copy text contents (up to 1 MiB)',
    saveAsAllFiles: 'All files',
  },
};

export const PLATFORM_MESSAGE_OVERRIDES = {
  darwin: {
    zh: {
      reveal: '在访达中显示',
      chooseApp: '选择应用程序…',
    },
    en: {
      reveal: 'Reveal in Finder',
      chooseApp: 'Choose Application…',
    },
  },
};

const WIN_LANGUAGE_KEYS = [
  ['HKCU\\Control Panel\\Desktop', 'PreferredUILanguages'],
  ['HKCU\\Control Panel\\Desktop\\MuiCached', 'MachinePreferredUILanguages'],
  ['HKCU\\Control Panel\\International', 'LocaleName'],
];

/**
 * Normalize a locale tag to `'zh'`, `'en'`, or `''` when unspecified/neutral.
 * Kept self-contained because source.mjs serializes it into the renderer page.
 */
export function normalizeLanguage(locale) {
  if (typeof locale !== 'string') return '';
  const lower = locale.trim().toLowerCase();
  if (!lower || lower === 'auto' || lower === 'c' || lower === 'posix'
    || lower.startsWith('c.') || lower.startsWith('posix.')) {
    return '';
  }
  return /^zh(?:$|[-_.@])/.test(lower) ? 'zh' : 'en';
}

/** Return the translation dictionary for the resolved language and platform. */
export function getMessages(language, { platform = process.platform } = {}) {
  const key = normalizeLanguage(language) === 'zh' ? 'zh' : 'en';
  const overrides = PLATFORM_MESSAGE_OVERRIDES[platform]?.[key];
  return overrides ? { ...MESSAGES[key], ...overrides } : MESSAGES[key];
}

/** Return both language dictionaries merged with platform-specific overrides. */
export function getLocalizedMessages({ platform = process.platform } = {}) {
  return {
    zh: getMessages('zh', { platform }),
    en: getMessages('en', { platform }),
  };
}

/**
 * Format the "Open in <App>" label for the resolved language.
 * Kept self-contained because source.mjs serializes it into the renderer page.
 */
export function formatOpenDefaultLabel(language, appName, dict = MESSAGES) {
  const t = dict[language === 'zh' ? 'zh' : 'en'] || dict.en;
  const name = typeof appName === 'string' ? appName.trim() : '';
  if (!name) return t.openDefault;
  const hasLatinEdge = /^[A-Za-z0-9]|[A-Za-z0-9]$/.test(name);
  const template = language === 'zh' && !hasLatinEdge
    ? (t.openDefaultNamedTight || t.openDefaultNamed)
    : t.openDefaultNamed;
  return template.replace('{app}', () => name);
}

/** Extract the first locale entry from `reg.exe query` stdout. */
export function parseRegQueryLocale(stdout, valueName = '') {
  if (typeof stdout !== 'string' || !stdout) return '';
  const expected = valueName ? valueName.toLowerCase() : '';
  for (const line of stdout.split(/\r?\n/)) {
    const match = line.match(/^\s*(\S+)\s+REG_(?:MULTI_)?SZ\s+(.+?)\s*$/);
    if (!match) continue;
    if (expected && match[1].toLowerCase() !== expected) continue;
    const token = match[2].split(/\\0|\0/).map(part => part.trim()).find(Boolean);
    if (token) return token;
  }
  return '';
}

/** Extract the first locale entry from `defaults read -g AppleLanguages` stdout. */
export function parseDefaultsLanguages(stdout) {
  if (typeof stdout !== 'string') return '';
  const trimmed = stdout.trim();
  if (!trimmed.startsWith('(') || !trimmed.endsWith(')')) return '';
  const body = trimmed.slice(1, -1);
  const match = body.match(/^\s*(?:"([A-Za-z]{2,3}(?:[-_][A-Za-z0-9]+)*)"|([A-Za-z]{2,3}(?:[-_][A-Za-z0-9]+)*))\s*(?:,|$)/);
  return match ? (match[1] || match[2] || '') : '';
}

function detectEnvLanguage(env, keys = ['AGY_FILE_ACTIONS_LANG', 'LC_ALL', 'LC_MESSAGES', 'LANG']) {
  if (!env) return '';
  for (const key of keys) {
    const lang = normalizeLanguage(env[key]);
    if (lang) return lang;
  }
  return '';
}

function detectIntlLanguage(intlLocale) {
  if (intlLocale !== undefined) return normalizeLanguage(intlLocale);
  try {
    return normalizeLanguage(Intl.DateTimeFormat().resolvedOptions().locale);
  } catch {
    return '';
  }
}

function execText(execFileImpl, command, args, timeout) {
  return new Promise(resolve => {
    try {
      execFileImpl(
        command,
        args,
        { windowsHide: true, timeout, encoding: 'utf8' },
        (error, stdout) => {
          resolve(error ? '' : String(stdout || ''));
        }
      );
    } catch {
      resolve('');
    }
  });
}

/** Synchronously resolve `'zh'` or `'en'` from environment overrides or JS Intl locale. */
export function detectSystemLanguageSync({ env = process.env, intlLocale } = {}) {
  return detectEnvLanguage(env) || detectIntlLanguage(intlLocale) || 'en';
}

/** Asynchronously resolve `'zh'` or `'en'`, preferring native OS UI language settings. */
export async function detectSystemLanguage({
  env = process.env,
  platform = process.platform,
  execFileImpl = execFile,
  intlLocale,
} = {}) {
  if (platform === 'darwin') {
    const explicit = detectEnvLanguage(env, ['AGY_FILE_ACTIONS_LANG']);
    if (explicit) return explicit;
    const raw = await execText(execFileImpl, '/usr/bin/defaults', ['read', '-g', 'AppleLanguages'], 1500);
    const macLang = normalizeLanguage(parseDefaultsLanguages(raw));
    if (macLang) return macLang;
    return detectEnvLanguage(env, ['LC_ALL', 'LC_MESSAGES', 'LANG']) || detectIntlLanguage(intlLocale) || 'en';
  }

  const fromEnv = detectEnvLanguage(env);
  if (fromEnv) return fromEnv;

  if (platform === 'win32') {
    for (const [key, valueName] of WIN_LANGUAGE_KEYS) {
      const raw = await execText(execFileImpl, 'reg.exe', ['query', key, '/v', valueName], 1500);
      const lang = normalizeLanguage(parseRegQueryLocale(raw, valueName));
      if (lang) return lang;
    }
  }

  return detectIntlLanguage(intlLocale) || 'en';
}
