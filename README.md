# Antigravity File Actions / Antigravity 文件操作菜单 (`antigravity-file-actions`)

为 **Google Antigravity Desktop（Windows / macOS）** 中的原生文件胶囊、本地 `file:` 链接及带本机路径的文件条目注入贴合宿主原生玻璃态风格（支持深色/浅色模式自动切换）的右键上下文菜单，支持**中文 / 英文双语**与**系统语言自动检测**。

Injects a host-styled glassmorphic context menu (with automatic light/dark mode) for native file pills, local `file:` links, and elements carrying local paths in **Google Antigravity Desktop (Windows / macOS)**. Supports **English and Chinese** with automatic system language detection.

## 界面预览 / Preview

**简体中文 · 浅色玻璃态（自动检测 `zh-CN`）**

![Antigravity File Actions Chinese Light Preview](assets/preview-zh-light.png)

**English · Dark Glass（自动检测 `en-US`）**

![Antigravity File Actions English Dark Preview](assets/preview-en-dark.png)

## 功能与菜单项 / Features

右击聊天或界面中可识别出本机绝对路径的文件/目录条目时，根据当前系统平台与语言显示对应菜单项：

| 操作 / Action | 中文界面 | English UI | Windows | macOS |
| :--- | :--- | :--- | :--- | :--- |
| Reveal | 在资源管理器中打开 / 在访达中显示 | Reveal in File Explorer / Reveal in Finder | `explorer.exe /select,"<path>"`（目录直接打开） | `/usr/bin/open -R <path>`（普通目录直接打开，`.app` 包高亮定位） |
| Open in sidebar | 在侧边栏中打开 | Open in Sidebar | 触发宿主原生点击行为 | 触发宿主原生点击行为 |
| Open default | 在 `<应用>` 中打开 / 在默认应用中打开 | Open in `<App>` / Open in Default App | 通过 `AssocQueryStringW` 动态显示默认应用名（60s 缓存，含中英文占位词过滤），执行 `Start-Process -FilePath` | 执行 `/usr/bin/open <path>`（0.5.0 使用通用文案） |
| Open with | 打开方式 › 选择其他应用… / 选择应用程序… | Open With › Choose Another App… / Choose Application… | `rundll32.exe shell32.dll,OpenAs_RunDLL`（仅文件） | `osascript`（`argv` 传参）选择器 + `/usr/bin/open -a`（仅文件） |
| Save as | 另存为… | Save As… | 置顶 `SaveFileDialog` + 文件复制（仅文件） | `osascript` 保存对话框 + `fs.copyFile`（仅文件，取消不报错） |
| Copy path | 复制路径 | Copy Path | PowerShell `Set-Clipboard`（静态脚本 + 环境变量传参） | `/usr/bin/pbcopy` stdin 管道 |
| Copy contents | 复制文件内容 | Copy File Contents | `≤ 1 MiB` 文本/代码文件写入剪贴板 | `≤ 1 MiB` 严格 UTF-8 无 NUL 文本文件经 `pbcopy` 写入（空文件清空剪贴板） |

右击**文件夹**时，自动隐藏仅适用于文件的 `open-default`、`open-with-menu`、`save-as` 和 `copy-content`，保留 `reveal`、`open-file`、`copy-path`。

## 语言检测与覆盖 / Language Detection

菜单语言映射为简体中文（`zh`）或英文（`en`，其他非中文系统语言默认回退至英文）：

- **Windows**：`window.__agyFileActionsLang` → `AGY_FILE_ACTIONS_LANG` / `LC_ALL` / `LC_MESSAGES` / `LANG` → Windows 注册表（`PreferredUILanguages` → `MachinePreferredUILanguages` → `LocaleName`）→ `navigator.languages` / `Intl`。
- **macOS**：`window.__agyFileActionsLang` → `AGY_FILE_ACTIONS_LANG` → `defaults read -g AppleLanguages` → `LC_ALL` / `LC_MESSAGES` / `LANG` → `navigator.languages` / `Intl`。

## 运行前提 / Prerequisites

1. **操作系统 / OS**：支持 **Windows** 与 **macOS**；Linux 等其他平台会记录一次警告并保持空闲，不会注入菜单或触发重启循环。
2. **开启本机调试端口 / Remote Debugging Port**：该 sidecar 插件通过 `DevToolsActivePort` 上的 Chrome DevTools Protocol 挂接主窗口界面（仅连接 `127.0.0.1` / `localhost` 回环地址）：
   - Windows：`%APPDATA%\Antigravity\DevToolsActivePort`
   - macOS：`~/Library/Application Support/Antigravity/DevToolsActivePort`
   若启动后缺少该文件，请为 Antigravity 启动参数添加：
   ```text
   --remote-debugging-port=0 --remote-debugging-address=127.0.0.1
   ```

## 安装方法 / Installation

### 方式一：克隆后通过 Antigravity CLI 安装

```bash
git clone https://github.com/Eureka-o/antigravity-file-actions.git
agy plugin install ./antigravity-file-actions
```

从 `0.4.x` 升级至 `0.5.0` 后请**完全重启 Antigravity 桌面客户端**使新绑定（`agyFileActionsV2`）生效。

### 方式二：从 GitHub Releases 下载或手动放置

从 [Releases](https://github.com/Eureka-o/antigravity-file-actions/releases/latest) 下载压缩包（或直接克隆本仓库），解压到：

- Windows：`%USERPROFILE%\.gemini\config\plugins\antigravity-file-actions`
- macOS：`~/.gemini/config/plugins/antigravity-file-actions`

重启 Antigravity 桌面客户端即可自动发现并拉起 sidecar。

## 目录结构 / Structure

```text
antigravity-file-actions/
├── plugin.json                      # Antigravity 插件清单
├── package.json                     # 版本与测试脚本配置
├── README.md                        # 双语说明文档
├── LICENSE                          # MIT 协议
├── assets/
│   ├── logo.svg                     # 插件图标
│   ├── preview-zh-light.png         # 中文浅色玻璃态预览图
│   └── preview-en-dark.png          # 英文深色玻璃态预览图
├── sidecars/
│   └── file-actions/
│       ├── sidecar.json             # Sidecar 声明
│       ├── main.mjs                 # 平台配置、CDP 发现、多实例 owner 协调与绑定
│       ├── i18n.mjs                 # 双语词典、平台覆盖与系统语言自动检测
│       ├── source.mjs               # 注入页面的双平台自适应右键菜单 UI
│       └── actions.mjs              # 跨平台路径校验、默认应用查询与动作执行
└── tests/
    └── source.test.mjs              # 单元测试（含 macOS mock 测试）
```

## 安全与边界说明 / Security & Scope

- **仅作用于可识别的本机绝对路径**：Windows 接受盘符路径与完整 UNC 共享路径（拒绝 `\\?\` / `\\.\` 设备命名空间与双引号）；macOS 接受 `file:` 本地 URI（拒绝远端 host）、结构化路径属性以及明确文件上下文中受限根（`/Users/`、`/Volumes/`、`/Applications/`、`/tmp/`、`/var/`、`/private/`、`/opt/`）下的路径。不会把普通网页 URL 或斜杠命令识别为文件。
- **避免命令行/脚本注入**：Windows PowerShell 使用静态脚本 + 环境变量传参（`$env:AGY_FILE_TARGET`、`$env:AGY_SAVE_ALL_FILES`、`$env:AGY_FILE_EXT`），避免弯引号等定界符问题；macOS `osascript` 通过 `argv` 传参，`pbcopy` 通过 `stdin` 管道传字节流。
- **无远程通信**：全部桥接均通过 `127.0.0.1` 本地回环 CDP 完成；绑定已升级为 `agyFileActionsV2` 并带 `owner` 实例令牌校验。
- **验证说明**：`0.5.0` 的 macOS 分支已在 Windows 环境下完成命令构造与 mock 单测，尚未在 macOS 实机完成端到端交互验收（欢迎在 macOS 上测试反馈）。

## 验证与测试 / Verification

```bash
agy plugin validate --strict .
node --test tests/source.test.mjs
```
