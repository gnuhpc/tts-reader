# TTS Reader for Obsidian (`tts-reader`)

A multi-engine text-to-speech reader for Obsidian. It reads Markdown notes and PDFs aloud with real-time sentence/word highlighting, a draggable floating player, lossless speed control, per-document resume, a 200 MB synthesized-audio disk cache, and MP3/WAV export. Markdown syntax is deeply cleaned before speaking, so frontmatter, tags, wiki-links, code blocks and callout markers are never read out loud.

## Features

- **Five pluggable TTS backends**: Edge Neural TTS (free, word-level timestamps), Readify AI speech gateway (300+ voices, no login required), any OpenAI-compatible endpoint, Alibaba DashScope, and the built-in Web Speech engine as an offline fallback.
- **Follow-along highlighting in every view**: CodeMirror 6 decorations in live preview, zero-DOM `CSS.highlights` in reading view, and a non-destructive overlay for PDFs.
- **Per-document reading position memory**: pause, restart Obsidian, or stop — playback resumes from the exact within-sentence offset, remapped intelligently if the note was edited.
- **Audio disk cache (default 200 MB, LRU)**: segments synthesized while reading are reused verbatim when exporting, and survive restarts.
- **Export**: merge the whole document or a selection into one MP3/WAV file inside the Vault, optionally embedding `![[audio]]` at the top of the note.

## Installation

Install from the Obsidian community plugin browser (search "TTS Reader"), or via **BRAT**: add the beta plugin `gnuhpc/tts-reader`. Manual installation: download `main.js`, `manifest.json`, `styles.css` from the [latest release](https://github.com/gnuhpc/tts-reader/releases) into `.obsidian/plugins/tts-reader/` and enable it.

## Network & Privacy

- The plugin only speaks the content of the document you actively play. It does not enumerate the Vault, and writes only to its own cache folder and to the export folder you configure.
- **Edge Neural TTS** sends the text of each segment to Microsoft's public Edge TTS endpoint for synthesis. No account needed.
- **Readify AI gateway** sends segment text to Readify's official speech service (`speech.readifyai.com` / `speech.aicubes.cn`) using the public client credentials of Readify's official apps (no user account binding; overridable in settings with your own licensed credentials). Optional web login (for personal cloned voices) is performed in an embedded official login page; its tokens are stored only in the plugin's local `data.json`.
- **OpenAI-compatible / DashScope** backends send segment text to the endpoint you configure, with the API key you provide. Keys are stored locally in `data.json` and never leave your machine except to that endpoint.
- The plugin contains no telemetry, no ads, and no self-update code. On macOS it may read the system proxy setting via the read-only `scutil --proxy` command so synthesis traffic can follow your proxy configuration.

## Development

```bash
npm ci
npm run check   # typecheck + tests + production build
```

MIT licensed. Requires desktop Obsidian (Node APIs are used for caching and proxy-capable networking).

---

# 中文说明

为 Obsidian 打造的多引擎 AI 朗读、实时高亮跟随与音频导出插件：深度清洗 Markdown 语法（绝不把语法读出声）、句/词双层高亮、可拖拽悬浮播放器、可插拔 TTS 引擎（Edge / Readify / OpenAI / 百炼 / 系统语音）、逐文档进度记忆、200MB 音频磁盘缓存与 MP3/WAV 无损导出。

## 核心能力

1. **全视图朗读与零语法干扰**：
   - **Markdown 深度清洗**：彻底屏蔽 Frontmatter、`%%注释%%`、`***粗斜体***`、`_斜体_`、`~~删除线~~`、`==高亮==`、`#标签` 符号、`^block-id`、引用式链接 `[text][ref]`、`[ref]: url`、反斜杠转义、代码块、Callout 标记与分隔线，确保绝不把 Markdown 语法读出来，同时维持精确字符偏移映射。
   - **三视图双层高亮**：Markdown 编辑态（CodeMirror 6 `Decoration.mark`）、阅读态（原生 `CSS.highlights` 零 DOM 侵入）、PDF 阅读器（独立 `.readify-tts-pdf-overlay` 叠加层，兼容 `pdf-plus`）。
2. **可插拔 TTS 引擎**：
   - **Edge Neural TTS（默认免费）**：支持 Sec-MS-GEC v2、`WordBoundary` 精确词级时间戳，并自动识别 Obsidian `--proxy-server` / 环境变量 / 系统代理。
   - **Readify AI 语音网关（免登录即用）**：直连 Readify 官方流式语音服务 —— HMAC-SHA1 网关令牌签名换取短期 `speech-auth-v2` 令牌，国内/海外双线路 WebSocket 流式合成（16kHz PCM + 词级时间戳），受限网络自动线路回退与代理隧道兜底；开箱即用 300+ 官方音色，可选一键登录同步个人克隆音色。
   - **OpenAI 兼容 / 阿里云百炼 DashScope TTS** + **系统离线语音（Web Speech）**。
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

### 方式一：BRAT 安装（推荐，可自动跟进新版本）

1. 在 Obsidian「设置 → 第三方插件」中搜索安装并启用 **BRAT**（Beta Reviewers Auto-update Tester）；
2. 打开 BRAT 的设置面板，点击 **Add Beta plugin**，填入：

   ```
   gnuhpc/tts-reader
   ```

3. 回到 Obsidian「第三方插件」列表，启用 **TTS Reader** 即可使用；
4. 之后每次新版本 Release 发布，BRAT 会在 Obsidian 启动时自动更新（也可在 BRAT 设置中点击 **Check for updates to beta plugins** 手动触发）。

### 方式二：手动安装

1. 从 [Releases](https://github.com/gnuhpc/tts-reader/releases) 最新版本下载 `main.js`、`manifest.json`、`styles.css` 三个文件；
2. 在你的 Vault 中创建 `.obsidian/plugins/tts-reader/` 目录并放入上述文件；
3. 在 Obsidian「设置 → 第三方插件」中启用 **TTS Reader**。

### 从源码构建

```bash
npm install
npm run build     # tsc 类型检查 + esbuild 产物
npm test          # vitest 单元测试
```

## 快速上手

1. 启用插件后点击悬浮播放器的「音色」按钮；
2. 默认引擎为 **Edge Neural TTS**（免费，词级高亮开箱可用）；
3. 想用 Readify 官方音色：在音色面板切换到 **Readify** 标签即可，无需登录；如需个人克隆音色，在「设置 → 3. Readify AI」一键登录；
4. 打开任意 Markdown 笔记或 PDF，点击播放，句/词高亮自动跟随；悬浮播放器支持倍速、跳句与导出音频。

## TTS 引擎说明

| 引擎 | 费用 | 登录 | 特性 |
|---|---|---|---|
| Edge Neural TTS | 免费 | 无需 | `WordBoundary` 精确词级时间戳、自动代理识别 |
| Readify AI 语音网关 | 按官方账号策略 | 可选（克隆音色需登录） | 300+ 官方音色、双线路流式、词级时间戳 |
| OpenAI 兼容 TTS | BYOK | API Key | 任意兼容端点 |
| Qwen / 阿里云百炼 | BYOK | API Key | `qwen3-tts-flash` 等模型 |
| 系统离线语音 | 免费 | 无需 | Web Speech 离线兜底 |

## 开发

- `npm run dev` / `npm run build`：esbuild 开发与生产构建；
- `npm test`：31 项单元测试；
- `scripts/e2e-readify.ts`：Readify 网关实网端到端自检（可选运行）；
- `npm run deploy:vault`：构建产物部署到本地 Obsidian Vault（可用 `OBSIDIAN_VAULT_PLUGINS_DIR` 覆盖路径）。

## License

[MIT](LICENSE)
