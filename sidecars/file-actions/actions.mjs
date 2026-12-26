import { statSync } from 'node:fs';
import { win32 } from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { detectSystemLanguageSync, getMessages } from './i18n.mjs';

export const TEXT_EXTENSIONS = new Set([
  'txt', 'md', 'markdown', 'tex', 'json', 'jsonl', 'csv', 'tsv', 'xml', 'svg',
  'html', 'htm', 'css', 'scss', 'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx',
  'py', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf', 'log', 'sh', 'bat',
  'cmd', 'ps1', 'sql', 'bib', 'cls', 'sty', 'c', 'cpp', 'h', 'hpp', 'rs',
  'go', 'java',
]);

export const MAX_COPY_CONTENT_BYTES = 1048576;

export function encodedPowerShell(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

function psEscape(value) {
  return String(value).replaceAll("'", "''");
}

export function safePath(value) {
  if (typeof value !== 'string' || /[\0\r\n"]/.test(value)) return '';
  const trimmed = value.trim();
  if (!/^(?:[A-Za-z]:[\\/]|\\\\)/.test(trimmed)) return '';
  const normalized = win32.normalize(trimmed);
  const cleaned = normalized.length > 3 && normalized.endsWith('\\')
    ? normalized.slice(0, -1)
    : normalized;
  try {
    statSync(cleaned);
    return cleaned;
  } catch {
    return '';
  }
}

export function inspectTarget(rawPath) {
  const target = safePath(rawPath);
  if (!target) return null;
  try {
    const stat = statSync(target);
    return {
      path: target,
      isDirectory: stat.isDirectory(),
      isFile: stat.isFile(),
      size: stat.size,
    };
  } catch {
    return null;
  }
}

function psSpec(script, { sta = false } = {}) {
  const args = ['-NoProfile', '-NonInteractive'];
  if (sta) args.push('-STA');
  args.push('-EncodedCommand', encodedPowerShell(script));
  return {
    command: 'powershell.exe',
    args,
    // Detached PowerShell on Windows exits immediately without running -EncodedCommand
    // because DETACHED_PROCESS removes its console host before startup completes.
    options: {
      detached: false,
      stdio: 'ignore',
      windowsHide: true,
    },
  };
}

export function buildActionSpec(action, info, { language } = {}) {
  if (!info?.path) return null;
  const target = info.path;

  if (action === 'reveal') {
    const isDriveRoot = /^[A-Za-z]:\\$/.test(target);
    const arg = info.isDirectory
      ? (isDriveRoot ? target : `"${target}"`)
      : `/select,"${target}"`;
    return {
      command: 'explorer.exe',
      args: [arg],
      options: {
        // Explorer's /select, parser fails if Node wraps "/select,<path>" in outer quotes.
        windowsVerbatimArguments: true,
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      },
    };
  }

  if (action === 'open-default') {
    return psSpec(`Start-Process -LiteralPath '${psEscape(target)}'`);
  }

  if (action === 'open-with') {
    if (info.isDirectory) return null;
    return {
      command: 'rundll32.exe',
      args: [`shell32.dll,OpenAs_RunDLL ${target}`],
      options: {
        // OpenAs_RunDLL expects the unquoted command tail after the entry point name.
        windowsVerbatimArguments: true,
        detached: true,
        stdio: 'ignore',
        windowsHide: false,
      },
    };
  }

  if (action === 'save-as') {
    if (!info.isFile) return null;
    const source = psEscape(target);
    const allFiles = psEscape(getMessages(language || detectSystemLanguageSync()).saveAsAllFiles);
    const script = [
      'Add-Type -AssemblyName System.Windows.Forms',
      `$source = '${source}'`,
      '$ext = [IO.Path]::GetExtension($source)',
      '$owner = New-Object System.Windows.Forms.Form',
      '$owner.TopMost = $true',
      '$dialog = New-Object System.Windows.Forms.SaveFileDialog',
      '$dialog.InitialDirectory = [IO.Path]::GetDirectoryName($source)',
      '$dialog.FileName = [IO.Path]::GetFileName($source)',
      `if ($ext) { $label = $ext.TrimStart('.').ToUpperInvariant(); $dialog.Filter = "$label (*$ext)|*$ext|" + '${allFiles} (*.*)|*.*' } else { $dialog.Filter = '${allFiles} (*.*)|*.*' }`,
      'if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { [IO.File]::Copy($source, $dialog.FileName, $true) }',
      '$owner.Dispose()',
    ].join('; ');
    return psSpec(script, { sta: true });
  }

  if (action === 'copy-path') {
    return psSpec(`Set-Clipboard -Value '${psEscape(target)}'`, { sta: true });
  }

  if (action === 'copy-content') {
    if (!info.isFile) return null;
    const extension = target.split('.').pop().toLowerCase();
    if (!TEXT_EXTENSIONS.has(extension) || info.size > MAX_COPY_CONTENT_BYTES) return null;
    const source = psEscape(target);
    const script = `$text = [IO.File]::ReadAllText('${source}'); if ($text.Length -eq 0) { Set-Clipboard -Value $null } else { Set-Clipboard -Value $text }`;
    return psSpec(script, { sta: true });
  }

  return null;
}

export const DEFAULT_APP_CACHE_TTL_MS = 60_000;
const defaultAppCache = new Map();

export function getExtensionKey(rawPath) {
  if (typeof rawPath !== 'string') return '';
  const cleaned = rawPath.trim().replace(/[\\/]+$/, '');
  const base = cleaned.split(/[\\/]/).pop() || '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return '';
  const ext = base.slice(dot).toLowerCase();
  return /^\.[a-z0-9_+-]{1,32}$/.test(ext) ? ext : '';
}

export function cleanAppName(raw) {
  if (typeof raw !== 'string') return '';
  const name = raw.replace(/[\0\r\n]+/g, ' ').trim();
  if (!name || name.length > 80) return '';
  if (/^(?:unknown|pick an app|select an app)$/i.test(name)) return '';
  return name;
}

export function buildResolveDefaultAppScript(ext) {
  const escaped = psEscape(ext);
  return [
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    '$code = @"',
    'using System;',
    'using System.Runtime.InteropServices;',
    'using System.Text;',
    'public static class AgyFileAssoc {',
    '  [DllImport("shlwapi.dll", CharSet = CharSet.Unicode, SetLastError = true)]',
    '  public static extern int AssocQueryStringW(int flags, int str, string pszAssoc, string pszExtra, StringBuilder pszOut, ref uint pcchOut);',
    '  public static string GetFriendlyName(string ext) {',
    '    uint len = 0;',
    '    AssocQueryStringW(0, 4, ext, "open", null, ref len);',
    '    if (len == 0) return "";',
    '    var sb = new StringBuilder((int)len);',
    '    int hr = AssocQueryStringW(0, 4, ext, "open", sb, ref len);',
    '    return hr == 0 ? sb.ToString() : "";',
    '  }',
    '}',
    '"@',
    'Add-Type -TypeDefinition $code -ErrorAction Stop | Out-Null',
    `[Console]::Write([AgyFileAssoc]::GetFriendlyName('${escaped}'))`,
  ].join('\n');
}

export function clearDefaultAppCache() {
  defaultAppCache.clear();
}

export async function resolveDefaultAppName(rawPath, {
  execFileImpl = execFile,
  platform = process.platform,
  now = Date.now,
  cacheTtlMs = DEFAULT_APP_CACHE_TTL_MS,
} = {}) {
  if (platform !== 'win32') return '';
  const info = inspectTarget(rawPath);
  if (!info || !info.isFile) return '';
  const ext = getExtensionKey(info.path);
  if (!ext) return '';

  const cached = defaultAppCache.get(ext);
  if (cached && now() - cached.at < cacheTtlMs) {
    return cached.name;
  }

  const script = buildResolveDefaultAppScript(ext);
  const name = await new Promise(resolve => {
    try {
      execFileImpl(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodedPowerShell(script)],
        { windowsHide: true, timeout: 5000, encoding: 'utf8' },
        (error, stdout) => {
          resolve(error ? '' : cleanAppName(stdout));
        }
      );
    } catch {
      resolve('');
    }
  });

  defaultAppCache.set(ext, { name, at: now() });
  return name;
}

export async function resolveTargetMeta(rawPath, options = {}) {
  const info = inspectTarget(rawPath);
  if (!info) return { appName: '', isDirectory: false, isFile: false };
  if (info.isDirectory) return { appName: '', isDirectory: true, isFile: false };
  const appName = await resolveDefaultAppName(info.path, options);
  return { appName, isDirectory: false, isFile: true };
}

export function runAction(action, rawPath, { spawnImpl = spawn, platform = process.platform, language } = {}) {
  const info = inspectTarget(rawPath);
  if (!info) {
    console.warn('[file-actions] ignored action with invalid or missing path');
    return false;
  }
  if (platform !== 'win32') {
    console.warn('[file-actions] action unavailable on this platform');
    return false;
  }
  const spec = buildActionSpec(action, info, { language });
  if (!spec) {
    console.warn(`[file-actions] unsupported action or target: ${String(action).slice(0, 32)}`);
    return false;
  }
  console.info(`[file-actions] action received: ${String(action).slice(0, 32)}`);
  const child = spawnImpl(spec.command, spec.args, spec.options);
  child.on('error', error => console.error(`[file-actions] ${spec.command} failed: ${error.code || error.name}`));
  if (spec.options.detached) child.unref();
  return true;
}
