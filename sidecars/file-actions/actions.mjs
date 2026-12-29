import { statSync } from 'node:fs';
import { copyFile, open } from 'node:fs/promises';
import { posix, win32 } from 'node:path';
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
export const DEFAULT_APP_CACHE_TTL_MS = 60_000;

const MACOS_PICKER_SCRIPT = [
  'on run argv',
  '  try',
  '    set folderRef to (POSIX file (item 1 of argv)) as alias',
  '    if (count of argv) is 1 then',
  '      set picked to choose file of type {"com.apple.application-bundle"} default location folderRef',
  '    else',
  '      set picked to choose file name default name (item 2 of argv) default location folderRef',
  '    end if',
  '    return POSIX path of picked',
  '  on error number -128',
  '    return ""',
  '  end try',
  'end run',
].join('\n');

const RESOLVE_DEFAULT_APP_SCRIPT = [
  "$ProgressPreference = 'SilentlyContinue'",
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
  '    int hr1 = AssocQueryStringW(0, 4, ext, "open", null, ref len);',
  '    if ((hr1 != 0 && hr1 != 1) || len == 0 || len > 4096) return "";',
  '    var sb = new StringBuilder((int)len);',
  '    int hr2 = AssocQueryStringW(0, 4, ext, "open", sb, ref len);',
  '    return hr2 == 0 ? sb.ToString() : "";',
  '  }',
  '}',
  '"@',
  'Add-Type -TypeDefinition $code -ErrorAction Stop | Out-Null',
  '[Console]::Write([AgyFileAssoc]::GetFriendlyName($env:AGY_FILE_EXT))',
].join('\n');

const defaultAppCache = new Map();
const defaultAppInFlight = new Map();
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

export function encodedPowerShell(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

function getPathApi(platform) {
  return platform === 'darwin' ? posix : win32;
}

export function isSupportedPlatform(platform = process.platform) {
  return platform === 'win32' || platform === 'darwin';
}

export function isMacAppBundle(targetPath, platform = process.platform) {
  return platform === 'darwin' && typeof targetPath === 'string' && targetPath.toLowerCase().endsWith('.app');
}

export function getFileExtension(rawPath, { platform = process.platform } = {}) {
  if (typeof rawPath !== 'string') return '';
  const pathApi = getPathApi(platform);
  const ext = pathApi.extname(rawPath);
  return ext.length > 1 ? ext.slice(1).toLowerCase() : '';
}

export function getExtensionKey(rawPath, { platform = process.platform } = {}) {
  if (typeof rawPath !== 'string') return '';
  const cleaned = rawPath.trim().replace(/[\\/]+$/, '');
  const ext = getFileExtension(cleaned, { platform });
  if (!ext) return '';
  const dotted = `.${ext}`;
  return /^\.[a-z0-9_+-]{1,32}$/.test(dotted) ? dotted : '';
}

export function normalizePlatformPath(value, { platform = process.platform } = {}) {
  if (typeof value !== 'string' || !isSupportedPlatform(platform)) return '';
  if (/[\0\r\n]/.test(value)) return '';

  if (platform === 'darwin') {
    const trimmed = value.trim();
    if (!trimmed.startsWith('/')) return '';
    const normalized = posix.normalize(trimmed);
    if (!normalized.startsWith('/')) return '';
    return normalized.length > 1 && normalized.endsWith('/')
      ? normalized.slice(0, -1)
      : normalized;
  }

  if (value.includes('"')) return '';
  const trimmed = value.trim();
  if (/^\\\\[?.]\\/.test(trimmed)) return '';
  if (!/^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/.test(trimmed)) return '';
  const normalized = win32.normalize(trimmed);
  if (normalized.startsWith('\\\\')) {
    const parts = normalized.slice(2).split('\\').filter(Boolean);
    if (parts.length < 2) return '';
    const uncRoot = `\\\\${parts[0]}\\${parts[1]}`;
    if (normalized === `${uncRoot}\\`) return uncRoot;
  }
  return normalized.length > 3 && normalized.endsWith('\\')
    ? normalized.slice(0, -1)
    : normalized;
}

export function safePath(value, { platform = process.platform, statImpl = statSync } = {}) {
  const cleaned = normalizePlatformPath(value, { platform });
  if (!cleaned) return '';
  try {
    statImpl(cleaned);
    return cleaned;
  } catch {
    return '';
  }
}

export function inspectTarget(rawPath, { platform = process.platform, statImpl = statSync } = {}) {
  const target = normalizePlatformPath(rawPath, { platform });
  if (!target) return null;
  try {
    const stat = statImpl(target);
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

function psSpec(script, { sta = false, env = {} } = {}) {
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
      env: { ...process.env, ...env },
    },
  };
}

function macPbcopySpec() {
  return {
    command: '/usr/bin/pbcopy',
    args: [],
    options: {
      detached: false,
      stdio: ['pipe', 'ignore', 'pipe'],
      windowsHide: true,
      env: {
        ...process.env,
        LANG: process.env.LANG || 'en_US.UTF-8',
        LC_CTYPE: 'UTF-8',
      },
    },
  };
}

export function buildActionSpec(action, info, { language, platform = process.platform } = {}) {
  if (!info?.path || !isSupportedPlatform(platform)) return null;
  const target = info.path;

  if (platform === 'darwin') {
    if (action === 'reveal') {
      const revealFile = !info.isDirectory || isMacAppBundle(target, platform);
      return {
        command: '/usr/bin/open',
        args: revealFile ? ['-R', target] : [target],
        options: {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        },
      };
    }

    if (action === 'open-default') {
      return {
        command: '/usr/bin/open',
        args: [target],
        options: {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        },
      };
    }

    if (action === 'open-with') {
      if (info.isDirectory && !isMacAppBundle(target, platform)) return null;
      return {
        command: '/usr/bin/osascript',
        args: ['-e', MACOS_PICKER_SCRIPT, '/Applications'],
        options: {
          encoding: 'utf8',
          timeout: 120_000,
          windowsHide: true,
        },
      };
    }

    if (action === 'save-as') {
      if (!info.isFile) return null;
      return {
        command: '/usr/bin/osascript',
        args: ['-e', MACOS_PICKER_SCRIPT, posix.dirname(target), posix.basename(target)],
        options: {
          encoding: 'utf8',
          timeout: 120_000,
          windowsHide: true,
        },
      };
    }

    if (action === 'copy-path') {
      return macPbcopySpec();
    }

    if (action === 'copy-content') {
      if (!info.isFile) return null;
      const ext = getFileExtension(target, { platform });
      if (!TEXT_EXTENSIONS.has(ext) || info.size > MAX_COPY_CONTENT_BYTES) return null;
      return macPbcopySpec();
    }

    return null;
  }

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
    return psSpec('Start-Process -FilePath $env:AGY_FILE_TARGET', {
      env: { AGY_FILE_TARGET: target },
    });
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
    const allFiles = getMessages(language || detectSystemLanguageSync(), { platform }).saveAsAllFiles;
    const script = [
      'Add-Type -AssemblyName System.Windows.Forms',
      '$source = $env:AGY_FILE_TARGET',
      '$ext = [IO.Path]::GetExtension($source)',
      '$owner = New-Object System.Windows.Forms.Form',
      '$owner.TopMost = $true',
      '$dialog = New-Object System.Windows.Forms.SaveFileDialog',
      '$dialog.InitialDirectory = [IO.Path]::GetDirectoryName($source)',
      '$dialog.FileName = [IO.Path]::GetFileName($source)',
      'if ($ext) { $label = $ext.TrimStart(\'.\').ToUpperInvariant(); $dialog.Filter = "$label (*$ext)|*$ext|" + $env:AGY_SAVE_ALL_FILES + " (*.*)|*.*" } else { $dialog.Filter = $env:AGY_SAVE_ALL_FILES + " (*.*)|*.*" }',
      'if ($dialog.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { [IO.File]::Copy($source, $dialog.FileName, $true) }',
      '$owner.Dispose()',
    ].join('; ');
    return psSpec(script, {
      sta: true,
      env: { AGY_FILE_TARGET: target, AGY_SAVE_ALL_FILES: allFiles },
    });
  }

  if (action === 'copy-path') {
    return psSpec('Set-Clipboard -Value $env:AGY_FILE_TARGET', {
      sta: true,
      env: { AGY_FILE_TARGET: target },
    });
  }

  if (action === 'copy-content') {
    if (!info.isFile) return null;
    const ext = getFileExtension(target, { platform });
    if (!TEXT_EXTENSIONS.has(ext) || info.size > MAX_COPY_CONTENT_BYTES) return null;
    const script = [
      `$max = ${MAX_COPY_CONTENT_BYTES}`,
      'if ((Get-Item -LiteralPath $env:AGY_FILE_TARGET).Length -gt $max) { exit 1 }',
      '$text = [IO.File]::ReadAllText($env:AGY_FILE_TARGET)',
      'if ($text.Length -eq 0) { Set-Clipboard -Value $null } else { Set-Clipboard -Value $text }',
    ].join('; ');
    return psSpec(script, {
      sta: true,
      env: { AGY_FILE_TARGET: target },
    });
  }

  return null;
}

export function cleanAppName(raw) {
  if (typeof raw !== 'string') return '';
  const name = raw.replace(/[\0\r\n]+/g, ' ').trim();
  if (!name || name.length > 80) return '';
  // AssocQueryStringW returns localized placeholder names for unassociated extensions.
  if (/^(?:unknown|unknown application|pick an app|select an app|choose an app|选取应用|选择应用|选择一个应用|未知|未知应用)$/i.test(name)) {
    return '';
  }
  return name;
}

export function buildResolveDefaultAppScript() {
  return RESOLVE_DEFAULT_APP_SCRIPT;
}

export function clearDefaultAppCache() {
  defaultAppCache.clear();
  defaultAppInFlight.clear();
}

export async function resolveDefaultAppName(rawPath, {
  execFileImpl = execFile,
  platform = process.platform,
  now = Date.now,
  cacheTtlMs = DEFAULT_APP_CACHE_TTL_MS,
  info: providedInfo,
  statImpl = statSync,
} = {}) {
  if (platform !== 'win32') return '';
  const info = providedInfo || inspectTarget(rawPath, { platform, statImpl });
  if (!info || !info.isFile) return '';
  const ext = getExtensionKey(info.path, { platform });
  if (!ext) return '';

  const cached = defaultAppCache.get(ext);
  if (cached && now() - cached.at < cacheTtlMs) {
    return cached.name;
  }

  const pending = defaultAppInFlight.get(ext);
  if (pending) return pending;

  const lookup = new Promise(resolve => {
    try {
      execFileImpl(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodedPowerShell(RESOLVE_DEFAULT_APP_SCRIPT)],
        {
          windowsHide: true,
          timeout: 5000,
          encoding: 'utf8',
          env: { ...process.env, AGY_FILE_EXT: ext },
        },
        (error, stdout) => {
          resolve(error ? '' : cleanAppName(stdout));
        }
      );
    } catch {
      resolve('');
    }
  }).then(name => {
    defaultAppCache.set(ext, { name, at: now() });
    return name;
  }).finally(() => {
    defaultAppInFlight.delete(ext);
  });

  defaultAppInFlight.set(ext, lookup);
  return lookup;
}

export async function resolveTargetMeta(rawPath, options = {}) {
  const platform = options.platform ?? process.platform;
  const info = inspectTarget(rawPath, { platform, statImpl: options.statImpl });
  if (!info) return { appName: '', isDirectory: false, isFile: false };
  if (info.isDirectory) return { appName: '', isDirectory: true, isFile: false };
  const appName = await resolveDefaultAppName(info.path, { ...options, platform, info });
  return { appName, isDirectory: false, isFile: true };
}

async function readTextFileBounded(target, maxBytes = MAX_COPY_CONTENT_BYTES) {
  const handle = await open(target, 'r');
  try {
    const buffer = Buffer.allocUnsafe(maxBytes + 1);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, null);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset > maxBytes) return null;
    const slice = buffer.subarray(0, offset);
    if (slice.includes(0)) return null;
    try {
      utf8Decoder.decode(slice);
    } catch {
      return null;
    }
    return slice;
  } finally {
    await handle.close();
  }
}

function execFilePromise(execFileImpl, command, args, options) {
  return new Promise((resolve, reject) => {
    execFileImpl(command, args, options, (error, stdout, stderr) => {
      if (error) reject(error);
      else resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

function runWithStdin(spawnImpl, spec, buffer) {
  return new Promise(resolve => {
    let settled = false;
    const done = ok => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    const child = spawnImpl(spec.command, spec.args, spec.options);
    let stderr = '';
    child.stderr?.on?.('data', chunk => {
      if (stderr.length < 512) stderr += String(chunk);
    });
    child.on('error', error => {
      console.error(`[file-actions] ${spec.command} failed: ${error.code || error.name}`);
      done(false);
    });
    child.stdin?.on?.('error', error => {
      console.error(`[file-actions] ${spec.command} stdin failed: ${error.code || error.name}`);
      done(false);
    });
    child.on('close', code => {
      if (code !== 0) {
        console.error(`[file-actions] ${spec.command} exited with ${code}${stderr ? `: ${stderr.trim()}` : ''}`);
      }
      done(code === 0);
    });
    child.stdin?.end(buffer);
  });
}

function spawnSpec(spawnImpl, spec) {
  const child = spawnImpl(spec.command, spec.args, spec.options);
  child.on('error', error => console.error(`[file-actions] ${spec.command} failed: ${error.code || error.name}`));
  if (spec.options.detached) child.unref();
}

export async function runAction(action, rawPath, {
  spawnImpl = spawn,
  execFileImpl = execFile,
  copyFileImpl = copyFile,
  statImpl = statSync,
  readFileBoundedImpl = readTextFileBounded,
  platform = process.platform,
  language,
} = {}) {
  const info = inspectTarget(rawPath, { platform, statImpl });
  if (!info) {
    console.warn('[file-actions] ignored action with invalid or missing path');
    return false;
  }
  if (!isSupportedPlatform(platform)) {
    console.warn('[file-actions] action unavailable on this platform');
    return false;
  }
  const spec = buildActionSpec(action, info, { language, platform });
  if (!spec) {
    console.warn(`[file-actions] unsupported action or target: ${String(action).slice(0, 32)}`);
    return false;
  }

  console.info(`[file-actions] action received: ${String(action).slice(0, 32)}`);

  if (platform === 'darwin' && (action === 'open-with' || action === 'save-as')) {
    let stdout;
    try {
      ({ stdout } = await execFilePromise(execFileImpl, spec.command, spec.args, spec.options));
    } catch (error) {
      console.error(`[file-actions] osascript failed: ${error.code || error.name}`);
      return false;
    }
    const picked = stdout.replace(/\r?\n$/, '');
    if (!picked) return false;
    const dest = normalizePlatformPath(picked, { platform });
    if (!dest) {
      console.warn('[file-actions] ignored invalid picker path');
      return false;
    }
    if (action === 'open-with') {
      spawnSpec(spawnImpl, {
        command: '/usr/bin/open',
        args: ['-a', dest, info.path],
        options: { detached: true, stdio: 'ignore', windowsHide: true },
      });
      return true;
    }
    if (dest === info.path) {
      console.warn('[file-actions] save-as destination matches source');
      return false;
    }
    try {
      await copyFileImpl(info.path, dest);
      return true;
    } catch (error) {
      console.error(`[file-actions] save-as copy failed: ${error.code || error.name}`);
      return false;
    }
  }

  if (platform === 'darwin' && action === 'copy-path') {
    return runWithStdin(spawnImpl, spec, Buffer.from(info.path, 'utf8'));
  }

  if (platform === 'darwin' && action === 'copy-content') {
    let content;
    try {
      content = await readFileBoundedImpl(info.path, MAX_COPY_CONTENT_BYTES);
    } catch (error) {
      console.error(`[file-actions] copy-content read failed: ${error.code || error.name}`);
      return false;
    }
    if (content === null) {
      console.warn('[file-actions] copy-content rejected oversized, binary, or non-UTF-8 file');
      return false;
    }
    return runWithStdin(spawnImpl, spec, content);
  }

  spawnSpec(spawnImpl, spec);
  return true;
}
