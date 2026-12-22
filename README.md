# TTS Reader for Obsidian

A multi-engine **text-to-speech** reader for Obsidian. It reads Markdown notes and PDFs aloud with real-time sentence/word highlighting, a draggable floating player, lossless speed control, per-document resume, a 200 MB synthesized-audio disk cache, and MP3/WAV export. Markdown syntax is deeply cleaned before speaking, so frontmatter, tags, wiki-links, code blocks and callout markers are never read out loud.

> 🎉 Available in the Obsidian Community Plugin Directory — [community.obsidian.md/plugins/tts-reader](https://community.obsidian.md/plugins/tts-reader) — install it directly from Obsidian's built-in community plugin browser (search "TTS Reader").

[中文说明在下方](#中文说明)

## Features

- **Five pluggable TTS backends**: Edge Neural TTS (free, word-level timestamps), Readify AI speech gateway (300+ voices, no login required), OpenAI TTS (gpt-4o-mini-tts, 13 voices), Alibaba DashScope, and the built-in Web Speech engine as an offline fallback.
- **Bilingual UI (English / 中文)**: follows your Obsidian interface language by default, switchable in settings.
- **Follow-along highlighting in every view**: CodeMirror 6 decorations in live preview, zero-DOM `CSS.highlights` in reading view, and a non-destructive overlay for PDFs.
- **Per-document reading position memory**: pause, restart Obsidian, or stop — playback resumes from the exact within-sentence offset, remapped intelligently if the note was edited.
- **Audio disk cache (default 200 MB, LRU)**: segments synthesized while reading are reused verbatim when exporting, and survive restarts.
- **Export**: merge the whole document or a selection into one MP3/WAV file inside the Vault, optionally embedding `![[audio]]` at the top of the note.

## Installation

### From the community plugin browser (recommended)

Open Obsidian → Settings → Community plugins → Browse → search **"TTS Reader"** → Install → Enable.

### Via BRAT (beta channel)

Add the beta plugin `gnuhpc/tts-reader` in [BRAT](https://github.com/TfTHacker/obsidian42-brat).

### Manual

Download `main.js`, `manifest.json`, `styles.css` from the [latest release](https://github.com/gnuhpc/tts-reader/releases) into `.obsidian/plugins/tts-reader/` and enable the plugin.

## Quick start

1. Click the 🎧 ribbon icon (or the floating player's play button) to start reading the active note.
2. The default engine is **Edge Neural TTS** — free, with word-level highlighting, works out of the box.
3. Want more voices? Open the floating player's voice panel and switch to the **Readify** tab (300+ voices, no login), or bring your own OpenAI / DashScope endpoint in settings.
4. Pause anywhere — even close Obsidian — and press play again later: reading resumes exactly where you left off.
5. Export the whole note (or a selection) to MP3/WAV from the floating player's download button; already-synthesized segments are reused from cache.

## Network & Privacy

- The plugin only speaks the content of the document you actively play. It does not enumerate the Vault, and writes only to its own cache folder and to the export folder you configure.
- **Edge Neural TTS** sends the text of each segment to Microsoft's public Edge TTS endpoint for synthesis. No account needed.
- **Readify AI gateway** sends segment text to Readify's official speech service (`speech.readifyai.com` / `speech.aicubes.cn`) using the public client credentials of Readify's official apps (no user account binding; overridable in settings with your own licensed credentials). Optional web login (for personal cloned voices) is performed in an embedded official login page; its tokens are stored only in the plugin's local `data.json`.
- **OpenAI / DashScope** backends send segment text to the endpoint you configure, with the API key you provide. Keys are stored locally in `data.json` and never leave your machine except to that endpoint.
- The plugin contains no telemetry, no ads, and no self-update code. All cache files stay inside the vault's plugin-data folder, accessed through Obsidian's own storage APIs.

## Development

```bash
npm ci
npm run check   # lint + typecheck + tests + production build
```

MIT licensed. Requires desktop Obsidian 1.13.0+ (Node APIs are used for caching and proxy-capable networking).

---

# 中文说明

为 Obsidian 打造的多引擎 AI 朗读、实时高亮跟随与音频导出插件（界面中英双语，默认跟随 Obsidian 语言）：深度清洗 Markdown 语法（绝不把语法读出声）、句/词双层高亮、可拖拽悬浮播放器、可插拔 TTS 引擎（Edge / Readify / OpenAI / 百炼 / 系统语音）、逐文档进度记忆、200MB 音频磁盘缓存与 MP3/WAV 无损导出。已上架 Obsidian 官方社区插件目录（[community.obsidian.md/plugins/tts-reader](https://community.obsidian.md/plugins/tts-reader)），在 Obsidian「设置 → 第三方插件 → 浏览」中搜索 **TTS Reader** 即可安装。

## 核心能力

1. **全视图朗读与零语法干扰**：
   - **Markdown 深度清洗**：彻底屏蔽 Frontmatter、`%%注释%%`、`***粗斜体***`、`_斜体_`、`~~删除线~~`、`==高亮==`、`#标签` 符号、`^block-id`、引用式链接 `[text][ref]`、`[ref]: url`、反斜杠转义、代码块、Callout 标记与分隔线，确保绝不把 Markdown 语法读出来，同时维持精确字符偏移映射。
   - **三视图双层高亮**：Markdown 编辑态（CodeMirror 6 `Decoration.mark`）、阅读态（原生 `CSS.highlights` 零 DOM 侵入）、PDF 阅读器（独立 `.readify-tts-pdf-overlay` 叠加层，兼容 `pdf-plus`）。
2. **可插拔 TTS 引擎**：
   - **Edge Neural TTS（默认免费）**：支持 Sec-MS-GEC v2、`WordBoundary` 精确词级时间戳，并自动识别 Obsidian `--proxy-server` / 环境变量 / 系统代理。
   - **Readify AI 语音网关（免登录即用）**：直连 Readify 官方流式语音服务 —— HMAC-SHA1 网关令牌签名换取短期 `speech-auth-v2` 令牌，国内/海外双线路 WebSocket 流式合成（16kHz PCM + 词级时间戳），受限网络自动线路回退与代理隧道兜底；开箱即用 300+ 官方音色，可选一键登录同步个人克隆音色。
   - **OpenAI TTS**（gpt-4o-mini-tts，13 种音色）+ **阿里云百炼 DashScope TTS** + **系统离线语音（Web Speech）**。
3. **朗读音频导出（MP3 / WAV）**：
   - 支持将当前文档或选中片段无损拼接导出为 `.mp3` / `.wav` 存入 Vault 目录（默认 `Readify Audio/`），可选自动在笔记开头插入 `![[音频]]` 嵌入链接。
4. **音频磁盘缓存（默认 200 MB）**：
   - 朗读时自动缓存已合成片段（含词级时间戳）；点「导出音频」时已生成片段直接复用缓存、不再重复合成；
   - LRU 自动淘汰，可在设置中调整上限或一键清空。
5. **逐文档朗读进度记忆**：
   - 暂停 / 停止 / 重启 Obsidian 后再次播放同一笔记，自动从上次的句内位置继续（含段内偏移），并提示「已从上次位置继续：第 X / Y 句」；
   - 笔记被编辑后按字符偏移智能重映射到最接近的句子；全文读完自动清除进度、下次从头开始。
6. **可拖拽悬浮播放器**：展开/折叠迷你胶囊、播放/暂停、上/下一句、进度条跳转、`0.5x–3.0x` 无损倍速、一键切换音色与一键导出音频。

## 安装

### 方式一：官方社区插件目录（推荐）

Obsidian「设置 → 第三方插件 → 浏览」→ 搜索 **TTS Reader** → 安装并启用。

### 方式二：BRAT（Beta 渠道）

在 [BRAT](https://github.com/TfTHacker/obsidian42-brat) 中 Add Beta plugin，填入 `gnuhpc/tts-reader`。

### 方式三：手动安装

从 [Releases](https://github.com/gnuhpc/tts-reader/releases) 最新版本下载 `main.js`、`manifest.json`、`styles.css` 三个文件，放入 `.obsidian/plugins/tts-reader/` 后在第三方插件中启用。

## 网络与隐私

- 插件只朗读你主动播放的文档内容，不枚举 Vault，只写入自己的缓存目录与你配置的导出目录；
- **Edge Neural TTS** 将分段文本发送至微软公共 Edge TTS 端点合成，无需账号；
- **Readify AI 网关** 将分段文本发送至 Readify 官方语音服务（使用官方客户端公共凭证，不绑定用户；可在设置中替换为你持有的授权凭证）；可选网页登录仅用于同步个人克隆音色，令牌只存本地 `data.json`；
- **OpenAI / 百炼** 引擎将文本发送至你配置的端点，API Key 只保存在本地；
- 无遥测、无广告、无自更新代码；缓存文件全部保存在 Vault 插件数据目录内，通过 Obsidian 官方存储 API 访问。

## TTS 引擎说明

| 引擎 | 费用 | 登录 | 特性 |
|---|---|---|---|
| Edge Neural TTS | 免费 | 无需 | `WordBoundary` 精确词级时间戳、自动代理识别 |
| Readify AI 语音网关 | 按官方账号策略 | 可选（克隆音色需登录） | 300+ 官方音色、双线路流式、词级时间戳 |

| OpenAI TTS | BYOK | API Key | gpt-4o-mini-tts、tts-1 等 |
| 阿里云百炼 | BYOK | API Key | qwen3-tts-flash / cosyvoice 等模型 |
| 系统离线语音 | 免费 | 无需 | Web Speech 离线兜底 |

## 开发

```bash
npm ci
npm run check   # lint + 类型检查 + 测试 + 生产构建
```

MIT 许可。需要桌面版 Obsidian 1.13.0+（缓存与代理网络使用 Node API）。
