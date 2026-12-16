<div align="center">

# LibrePool

**一個 OpenAI 兼容端點，集合各家 AI 模型嘅免費額度。開箱即用 15 家供應商嘅 108 個模型，支援 129 家供應商。**

將幾十家供應商嘅免費額度，連同自行架設嘅 OpenAI 兼容聊天、嵌入、圖像同音訊端點，一併整合到單一 `/v1` API 後面。密鑰會加密儲存。路由器會為每個請求揀出當下最啱用嘅模型，某一家供應商被限流時就自動轉去下一家，並且逐個密鑰追蹤用量，等你一直唔會超出各家嘅免費額度。

[![CI](https://github.com/librepool/librepool/actions/workflows/ci.yml/badge.svg)](https://github.com/librepool/librepool/actions/workflows/ci.yml)
[![GitHub stars](https://img.shields.io/github/stars/librepool/librepool?style=flat&logo=github&color=yellow)](https://github.com/librepool/librepool/stargazers)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](./LICENSE)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](#參與貢獻)
[![Ask DeepWiki](https://img.shields.io/badge/DeepWiki-Ask-blue)](https://deepwiki.com/librepool/librepool)

[English](README.md) · [简体中文](README.zh-cn.md) · [العربية](README.ar.md) · [Português (Brasil)](README.pt-BR.md) · [Русский](README.ru.md) · [日本語](README.ja.md) · [Tiếng Việt](README.vi.md) · [Türkçe](README.tr.md) · **廣東話** · [한국어](README.ko.md) · [O'zbekcha](README.uz.md) · [Беларуская](README.be.md)

呢個翻譯可能會落後，最新內容以英文 README 為準。

<p align="center">
  <a href="docs/en/install/01-install.md#docker-compose"><img src="repo-assets/badges/docker.svg" height="48" alt="Self-host with Docker"></a>
</p>

![LibrePool 儀表板 —— 附每月 token 額度嘅模型頁](repo-assets/github-hero.png)

</div>

---

## 目錄

- [點解會有呢個項目](#點解會有呢個項目)
- [支援嘅供應商](#支援嘅供應商)
- [兼容嘅 CLI 同編程智能體](#兼容嘅-cli-同編程智能體)
- [功能](#功能)
- [快速開始](#快速開始)
- [桌面應用程式](#桌面應用程式)
- [兼容 OpenAI 嘅客戶端](#兼容-openai-嘅客戶端)
- [語言](#語言)
- [Premium 實時目錄](#premium-實時目錄)
- [使用 API](#使用-api)
- [截圖](#截圖)
- [運作原理](#運作原理)
- [常見問題](#常見問題)
- [限制](#限制)
- [參與貢獻](#參與貢獻)
- [免責聲明](#免責聲明)

**指南：** [安裝與部署](docs/en/install/01-install.md) · [API 參考](docs/en/api/01-rest-api.md) · [客戶端與編程智能體](docs/en/clients/01-agent-clients.md) · [提示詞壓縮](docs/en/compression/01-compression-pipeline.md) · [架構與內部實現](docs/en/architecture/00-high-level-index.md) · [文件索引](docs/en/README.md) · [貢獻者指南](CONTRIBUTING.md)

> 指南暫時只有英文版，上面嘅連結會帶你去英文頁面。

## 點解會有呢個項目

好多 AI 供應商都有免費額度。分開睇都好細，加埋就好有用，但係每家嘅 SDK、限制同故障都唔同。LibrePool 將佢哋統一喺一個喺你部機運行嘅 OpenAI 兼容端點後面。

全新安裝包含 15 家供應商嘅 108 個模型，仲有 129 家供應商嘅適配器。其他模型經 api.librepool.com 嘅簽名目錄來源推送，路由器用固定嘅公鑰驗證，每日同步兩次。

LibrePool 係 Tashfeen Ahmed 嘅 [FreeLLMAPI](https://github.com/tashfeenahmed/freellmapi) 嘅分支項目。

## 支援嘅供應商

<div align="center">
<table>
<tr>
<td align="center" width="150"><img src="repo-assets/providers/google.png" width="44" alt="Google"><br/><b>Google</b></td>
<td align="center" width="150"><picture><source media="(prefers-color-scheme: dark)" srcset="repo-assets/providers/groq-dark.png"><img src="repo-assets/providers/groq.png" width="44" alt="Groq"></picture><br/><b>Groq</b></td>
<td align="center" width="150"><img src="repo-assets/providers/cerebras.png" width="44" alt="Cerebras"><br/><b>Cerebras</b></td>
<td align="center" width="150"><picture><source media="(prefers-color-scheme: dark)" srcset="repo-assets/providers/opencode-dark.png"><img src="repo-assets/providers/opencode.png" width="44" alt="OpenCode Zen"></picture><br/><b>OpenCode Zen</b></td>
</tr>
<tr>
<td align="center"><img src="repo-assets/providers/mistral.png" width="44" alt="Mistral"><br/><b>Mistral</b></td>
<td align="center"><img src="repo-assets/providers/openrouter.png" width="44" alt="OpenRouter"><br/><b>OpenRouter</b></td>
<td align="center"><img src="repo-assets/providers/cloudflare.png" width="44" alt="Cloudflare"><br/><b>Cloudflare</b></td>
<td align="center"><img src="repo-assets/providers/cohere.png" width="44" alt="Cohere"><br/><b>Cohere</b></td>
</tr>
<tr>
<td align="center"><img src="repo-assets/providers/zhipu.png" width="44" alt="Z.ai (Zhipu)"><br/><b>Z.ai（智譜）</b></td>
<td align="center"><img src="repo-assets/providers/nvidia.png" width="44" alt="NVIDIA"><br/><b>NVIDIA</b></td>
<td align="center"><img src="repo-assets/providers/huggingface.png" width="44" alt="HuggingFace"><br/><b>HuggingFace</b></td>
</tr>
<tr>
<td align="center"><a href="https://modelscope.cn"><b>ModelScope 魔搭</b><br/>Qwen3 · DeepSeek V4 · GLM-5（需要綁定阿里雲中國站帳戶）</a></td>
</tr>
</table>

<i>…… 仲有另外 75 家免費供應商</i>

</div>

另外仲有一個 **自訂** 供應商 —— 喺密鑰頁，將聊天、嵌入、圖像或音訊模型指向任何 OpenAI 兼容端點（llama.cpp、LM Studio、vLLM、本地 Ollama，或者遠端閘道）。


## 兼容嘅 CLI 同編程智能體

<div align="center">
<table>
<tr>
<td align="center" width="150"><img src="repo-assets/agents/claude-code.png" width="44" alt="Claude Code"><br/><b>Claude Code</b></td>
<td align="center" width="150"><img src="repo-assets/agents/codex.png" width="44" alt="Codex CLI"><br/><b>Codex CLI</b></td>
<td align="center" width="150"><img src="repo-assets/agents/gemini-cli.png" width="44" alt="Gemini CLI"><br/><b>Gemini CLI</b></td>
<td align="center" width="150"><img src="repo-assets/agents/cursor.png" width="44" alt="Cursor"><br/><b>Cursor</b></td>
</tr>
<tr>
<td align="center"><img src="repo-assets/agents/cline.png" width="44" alt="Cline"><br/><b>Cline</b></td>
<td align="center"><img src="repo-assets/agents/roo-code.png" width="44" alt="Roo Code"><br/><b>Roo Code</b></td>
<td align="center"><img src="repo-assets/agents/opencode.png" width="44" alt="OpenCode"><br/><b>OpenCode</b></td>
<td align="center"><img src="repo-assets/agents/aider.png" width="44" alt="Aider"><br/><b>Aider</b></td>
</tr>
</table>

<i>…… 另外仲有 Continue、Goose、Qwen Code、Kilo Code、Crush、Zed、JetBrains AI、DeepSeek Harness、MiMo Code、AtomCode、OpenClaw、Hermes Agent、Pi、Reasonix、ZCode，以及任何 OpenAI 兼容、Anthropic、Gemini 或 Ollama 客戶端</i>

</div>

大部分智能體用一條指令就可以自行設定好：指令會讀取你嘅實時目錄、備份現有設定，再合併入去：

```bash
npx librepool setup-claude --url http://localhost:3001 --api-key <unified-key>
```

**[所有支援嘅智能體同設定指令 →](docs/en/clients/02-supported-agents.md)** · [各工具嘅設定配方、MCP 伺服器同 URL token →](docs/en/clients/01-agent-clients.md)

## 功能


- **OpenAI 全部介面** —— `/v1/chat/completions`、`/v1/responses`（Codex CLI 要用）、`/v1/completions`（編輯器嘅幽靈文字自動完成）、`/v1/images/generations`、`/v1/videos/generations`、`/v1/audio/speech`、`/v1/audio/transcriptions`、`/v1/embeddings` 同 `/v1/models`，串流同非串流都得，無論係官方 SDK 定任何 OpenAI 兼容客戶端都可以用。[API 參考 →](docs/en/api/01-rest-api.md)
- **Anthropic Messages API** —— `/v1/messages` 喺同一套路由之上用 Anthropic 嘅協定，所以 **Claude Code** 同官方 Anthropic SDK 可以直接跑喺你嘅免費池。[詳情 →](docs/en/api/01-rest-api.md#anthropic--claude-clients) Claude 模型名只係路由別名，並唔代表回覆係由 Anthropic 託管嘅 Claude 生成。預設情況下，係由你免費池入面嘅免費模型寫答案，除非你將某個系列固定去一個提供真正 Claude 模型嘅供應商。Anthropic 回應入面嘅 `model` 欄位會顯示成功路由所揀嘅模型。`X-Routed-Via` 會再加上供應商／模型配對。[@Claven07](https://github.com/Claven07) 貢獻咗[實際服務模型回報](https://github.com/tashfeenahmed/freellmapi/pull/2320)，起因係 [@hamzamas002022-wq 嘅回報](https://github.com/tashfeenahmed/freellmapi/issues/2257)。
- **原生 Gemini 同 Ollama 介面** —— Gemini CLI 可以用 `/v1beta`（`generateContent`、串流、token 計數、模型清單）；可選嘅 Ollama 模擬則為 Zed、JetBrains 同其他本地模型客戶端提供 NDJSON 嘅 chat/generate、標籤、元資料同嵌入。
- **Fusion（多模型合成）** —— 請求虛擬模型 `fusion`，路由器會將你嘅提示詞並行派俾一組風格各異嘅免費模型，再由一個評審模型由啲草稿入面合成一個答案。[詳情 →](docs/en/api/01-rest-api.md#fusion-multi-model-synthesis)
- **圖像、影片同語音生成** —— `/v1/images/generations`、`/v1/videos/generations` 同 `/v1/audio/speech` 會喺提供媒體模型嘅供應商之間路由；圖像同語音亦接受自訂嘅 OpenAI 兼容媒體端點。影片任務會統一同步同排隊式供應商，並交付一個完成嘅 MP4。
- **工具呼叫同結構化輸出** —— OpenAI 風格嘅 `tools` 可以喺各供應商之間來回傳遞（純文字形式嘅工具呼叫會被救返做真正嘅 `tool_calls`），另外 `response_format`、`seed`、`logprobs`、懲罰項同其餘取樣參數會按供應商透傳。
- **智能路由，七種策略** —— 即時嘅每模型速度、能力、穩定性評分決定你條鏈嘅次序；遇到 429/5xx 會自動轉去下一個模型，並設冷卻同密鑰輪換。[路由詳解 →](docs/en/architecture/00-high-level-index.md#how-it-works)
- **統一模型同設定檔** —— 同一個模型喺多家供應商出現時會合併成一個條目，並喺組內嚴格故障轉移；命名嘅回退鏈設定檔（例如一條編程鏈、一條視覺鏈）可以喺儀表板切換，亦可以逐個請求用 `auto:<profile>` 指定，自訂鏈仲可以喺鏈管理員入面原地改名。
- **按密鑰嘅限流追蹤** —— 以 `(platform, model, key)` 為單位嘅 RPM/RPD/TPM/TPD 計數器，會學習供應商公布嘅上限，令路由永遠唔會超出任何一個限額。
- **黏性會話同上下文交接** —— 對話會喺同一個模型停留 30 分鐘；如果中途真係轉咗模型，可選嘅精簡交接備註可以令話題保持連貫。[詳情 →](docs/en/clients/01-agent-clients.md#context-handoff)
- **提示詞壓縮（可選開啟）** —— 一條共用、失敗即放行嘅請求流程，可以喺快取查找同路由之前去除重複提示詞、過濾工具輸出、壓縮重複嘅 JSON，同修剪過時嘅上下文。[詳情 →](docs/en/compression/01-compression-pipeline.md)
- **密鑰加密，對外淨係一個 token** —— 供應商密鑰以 AES-256-GCM 加密存放喺 SQLite，每次請求喺記憶體入面解密；你嘅應用程式自始至終只會見到一個統一嘅 `librepool-…` bearer token。
- **管理儀表板同分析** —— React 介面用嚟管理密鑰、調整鏈嘅次序、使用試驗台，同埋睇 24 小時至 90 日窗口嘅 p50/p95/TTFT 分析；有登入保護、明暗主題，支援 [60 種語言](#語言)。
- **支援 ChatGPT 嘅 MCP 伺服器同互動文件** —— ChatGPT 同其他 MCP 客戶端可以透過 `/mcp` 呼叫 LibrePool 推理、列出可用模型、查看供應商健康狀況／用量／快取／路由元資料，同管理路由策略；`/v1/docs` 有一個零依賴嘅 OpenAPI 檢視器。[ChatGPT 同編程智能體 →](docs/en/clients/01-agent-clients.md#mcp-server)
- **營運上嘅方便** —— 可選嘅回應快取、加密資料庫備份、定期密鑰健康檢查、密鑰批量匯入匯出、宣告式啟動設定。[安裝與部署 →](docs/en/install/01-install.md)
- **有 Node 20+ 嘅地方都跑得** —— Windows、macOS、Linux 伺服器，或者細細部嘅 ARM 單板機（包括 Raspberry Pi）。喺 PM2 / systemd 或者你慣用嘅守護程式之下，閒置時常駐記憶體約 40 MB。

項目範圍係刻意收窄嘅，見[暫時未支援嘅部分](docs/en/architecture/00-high-level-index.md#not-yet-supported)。

## 快速開始

**Mac**（[Node.js](https://nodejs.org/) 22+）：

```bash
npx librepool@latest start
```

或者用 Docker 由原始碼建置同運行（需要 Git、Docker 同 OpenSSL）：

```bash
git clone https://github.com/librepool/librepool.git && cd librepool
printf "ENCRYPTION_KEY=%s\nPORT=3001\n" "$(openssl rand -hex 32)" > .env
docker compose up -d --build
```

打開 http://localhost:3001，開戶口，喺 **Keys** 頁加供應商密鑰，然後複製統一 API 密鑰。

Windows 指令、本地開發、設定同備份見 **[安裝指南](docs/en/install/01-install.md)**。

## 桌面應用程式

![LibrePool 桌面應用程式](repo-assets/desktop.png)

桌面版安裝程式會喺 [Releases](https://github.com/librepool/librepool/releases) 發佈。喺此之前請[由原始碼建置](docs/en/install/01-install.md#desktop-app)。冇 macOS 下載版：喺 Mac 上請執行 `npx librepool@latest start`。

## 兼容 OpenAI 嘅客戶端

任何可以指定 OpenAI 兼容 base URL 嘅工具都用得：將佢設做 `http://localhost:3001/v1`，再配上儀表板入面嘅統一密鑰。每個生成器都支援 `--dry-run`；`npx librepool launch`（Claude Code）同 `launch-codex`（Codex）完全唔會將憑證寫入設定檔。路由器同時亦係一個 MCP 伺服器，你嘅智能體可以喺對話途中查詢佢。

**ChatGPT** 透過私人嘅 Secure MCP Tunnel 連去同一個本地路由器。`ask_librepool` MCP 工具會將 ChatGPT 要求嘅任務經 `/v1/chat/completions` 路由，並將答案連同實際服務模型、後備、快取、執行同 token 元資料一併返回。Base URL 同 bearer 驗證放喺 tunnel client 嘅設定入面；預設模型由 `MCP_INFERENCE_DEFAULT_MODEL` 設定（未設定時為 `auto`）。密鑰唔應該出現喺 Git 或者 MCP URL 入面。**[ChatGPT 設定 →](docs/en/clients/01-agent-clients.md#chatgpt-private-secure-mcp-tunnel)**

供應商密鑰亦可以喺終端機管理，只要用儀表板 session token（`LIBREPOOL_DASHBOARD_TOKEN` 或者 `--token`）：`npx librepool keys add|list|remove|test <platform>`，其中 `keys test` 會重新檢查已儲存嘅密鑰。見 [cli/README.md](cli/README.md#provider-keys)。

LibrePool 設計上係本地優先、單人使用。你嘅供應商密鑰留喺你自己嘅 SQLite 資料庫入面，靜態加密，請求直接由你部機器發去你啟用嘅上游供應商。

## 語言

儀表板有 **60 種語言**（桌面系統匣選單有 6 種）。介面會喺首次載入時自動偵測你嘅瀏覽器或系統語言，之後隨時可以喺 **⋯ → Settings** 切換，選擇會被記低。由右至左書寫嘅語言（العربية、עברית、فارسی、اردو）會自動翻轉成個版面，而且只會載入目前語言嘅字典，其餘嘅完全唔使你嘅頻寬。

<img src="https://flagcdn.com/24x18/us.png" srcset="https://flagcdn.com/48x36/us.png 2x" width="24" height="18" alt="United States" title="United States"> <img src="https://flagcdn.com/24x18/cn.png" srcset="https://flagcdn.com/48x36/cn.png 2x" width="24" height="18" alt="China" title="China"> <img src="https://flagcdn.com/24x18/es.png" srcset="https://flagcdn.com/48x36/es.png 2x" width="24" height="18" alt="Spain" title="Spain"> <img src="https://flagcdn.com/24x18/fr.png" srcset="https://flagcdn.com/48x36/fr.png 2x" width="24" height="18" alt="France" title="France"> <img src="https://flagcdn.com/24x18/br.png" srcset="https://flagcdn.com/48x36/br.png 2x" width="24" height="18" alt="Brazil" title="Brazil"> <img src="https://flagcdn.com/24x18/it.png" srcset="https://flagcdn.com/48x36/it.png 2x" width="24" height="18" alt="Italy" title="Italy"> <img src="https://flagcdn.com/24x18/in.png" srcset="https://flagcdn.com/48x36/in.png 2x" width="24" height="18" alt="India" title="India"> <img src="https://flagcdn.com/24x18/sa.png" srcset="https://flagcdn.com/48x36/sa.png 2x" width="24" height="18" alt="Saudi Arabia" title="Saudi Arabia"> <img src="https://flagcdn.com/24x18/bd.png" srcset="https://flagcdn.com/48x36/bd.png 2x" width="24" height="18" alt="Bangladesh" title="Bangladesh"> <img src="https://flagcdn.com/24x18/ru.png" srcset="https://flagcdn.com/48x36/ru.png 2x" width="24" height="18" alt="Russia" title="Russia"> <img src="https://flagcdn.com/24x18/pk.png" srcset="https://flagcdn.com/48x36/pk.png 2x" width="24" height="18" alt="Pakistan" title="Pakistan"> <img src="https://flagcdn.com/24x18/id.png" srcset="https://flagcdn.com/48x36/id.png 2x" width="24" height="18" alt="Indonesia" title="Indonesia"> <img src="https://flagcdn.com/24x18/de.png" srcset="https://flagcdn.com/48x36/de.png 2x" width="24" height="18" alt="Germany" title="Germany"> <img src="https://flagcdn.com/24x18/jp.png" srcset="https://flagcdn.com/48x36/jp.png 2x" width="24" height="18" alt="Japan" title="Japan"> <img src="https://flagcdn.com/24x18/ke.png" srcset="https://flagcdn.com/48x36/ke.png 2x" width="24" height="18" alt="Kenya" title="Kenya"> <img src="https://flagcdn.com/24x18/tr.png" srcset="https://flagcdn.com/48x36/tr.png 2x" width="24" height="18" alt="Türkiye" title="Türkiye"> <img src="https://flagcdn.com/24x18/vn.png" srcset="https://flagcdn.com/48x36/vn.png 2x" width="24" height="18" alt="Vietnam" title="Vietnam"> <img src="https://flagcdn.com/24x18/kr.png" srcset="https://flagcdn.com/48x36/kr.png 2x" width="24" height="18" alt="South Korea" title="South Korea"> <img src="https://flagcdn.com/24x18/ir.png" srcset="https://flagcdn.com/48x36/ir.png 2x" width="24" height="18" alt="Iran" title="Iran"> <img src="https://flagcdn.com/24x18/th.png" srcset="https://flagcdn.com/48x36/th.png 2x" width="24" height="18" alt="Thailand" title="Thailand"> <img src="https://flagcdn.com/24x18/pl.png" srcset="https://flagcdn.com/48x36/pl.png 2x" width="24" height="18" alt="Poland" title="Poland"> <img src="https://flagcdn.com/24x18/ua.png" srcset="https://flagcdn.com/48x36/ua.png 2x" width="24" height="18" alt="Ukraine" title="Ukraine"> <img src="https://flagcdn.com/24x18/mm.png" srcset="https://flagcdn.com/48x36/mm.png 2x" width="24" height="18" alt="Myanmar" title="Myanmar"> <img src="https://flagcdn.com/24x18/ro.png" srcset="https://flagcdn.com/48x36/ro.png 2x" width="24" height="18" alt="Romania" title="Romania"> <img src="https://flagcdn.com/24x18/nl.png" srcset="https://flagcdn.com/48x36/nl.png 2x" width="24" height="18" alt="Netherlands" title="Netherlands"> <img src="https://flagcdn.com/24x18/my.png" srcset="https://flagcdn.com/48x36/my.png 2x" width="24" height="18" alt="Malaysia" title="Malaysia"> <img src="https://flagcdn.com/24x18/ph.png" srcset="https://flagcdn.com/48x36/ph.png 2x" width="24" height="18" alt="Philippines" title="Philippines"> <img src="https://flagcdn.com/24x18/ng.png" srcset="https://flagcdn.com/48x36/ng.png 2x" width="24" height="18" alt="Nigeria" title="Nigeria"> <img src="https://flagcdn.com/24x18/et.png" srcset="https://flagcdn.com/48x36/et.png 2x" width="24" height="18" alt="Ethiopia" title="Ethiopia"> <img src="https://flagcdn.com/24x18/uz.png" srcset="https://flagcdn.com/48x36/uz.png 2x" width="24" height="18" alt="Uzbekistan" title="Uzbekistan"> <img src="https://flagcdn.com/24x18/az.png" srcset="https://flagcdn.com/48x36/az.png 2x" width="24" height="18" alt="Azerbaijan" title="Azerbaijan"> <img src="https://flagcdn.com/24x18/lk.png" srcset="https://flagcdn.com/48x36/lk.png 2x" width="24" height="18" alt="Sri Lanka" title="Sri Lanka"> <img src="https://flagcdn.com/24x18/np.png" srcset="https://flagcdn.com/48x36/np.png 2x" width="24" height="18" alt="Nepal" title="Nepal"> <img src="https://flagcdn.com/24x18/kh.png" srcset="https://flagcdn.com/48x36/kh.png 2x" width="24" height="18" alt="Cambodia" title="Cambodia"> <img src="https://flagcdn.com/24x18/gr.png" srcset="https://flagcdn.com/48x36/gr.png 2x" width="24" height="18" alt="Greece" title="Greece"> <img src="https://flagcdn.com/24x18/cz.png" srcset="https://flagcdn.com/48x36/cz.png 2x" width="24" height="18" alt="Czechia" title="Czechia"> <img src="https://flagcdn.com/24x18/hu.png" srcset="https://flagcdn.com/48x36/hu.png 2x" width="24" height="18" alt="Hungary" title="Hungary"> <img src="https://flagcdn.com/24x18/se.png" srcset="https://flagcdn.com/48x36/se.png 2x" width="24" height="18" alt="Sweden" title="Sweden"> <img src="https://flagcdn.com/24x18/il.png" srcset="https://flagcdn.com/48x36/il.png 2x" width="24" height="18" alt="Israel" title="Israel"> <img src="https://flagcdn.com/24x18/dk.png" srcset="https://flagcdn.com/48x36/dk.png 2x" width="24" height="18" alt="Denmark" title="Denmark"> <img src="https://flagcdn.com/24x18/fi.png" srcset="https://flagcdn.com/48x36/fi.png 2x" width="24" height="18" alt="Finland" title="Finland"> <img src="https://flagcdn.com/24x18/no.png" srcset="https://flagcdn.com/48x36/no.png 2x" width="24" height="18" alt="Norway" title="Norway"> <img src="https://flagcdn.com/24x18/sk.png" srcset="https://flagcdn.com/48x36/sk.png 2x" width="24" height="18" alt="Slovakia" title="Slovakia"> <img src="https://flagcdn.com/24x18/bg.png" srcset="https://flagcdn.com/48x36/bg.png 2x" width="24" height="18" alt="Bulgaria" title="Bulgaria"> <img src="https://flagcdn.com/24x18/hr.png" srcset="https://flagcdn.com/48x36/hr.png 2x" width="24" height="18" alt="Croatia" title="Croatia"> <img src="https://flagcdn.com/24x18/rs.png" srcset="https://flagcdn.com/48x36/rs.png 2x" width="24" height="18" alt="Serbia" title="Serbia"> <img src="https://flagcdn.com/24x18/lt.png" srcset="https://flagcdn.com/48x36/lt.png 2x" width="24" height="18" alt="Lithuania" title="Lithuania"> <img src="https://flagcdn.com/24x18/tw.png" srcset="https://flagcdn.com/48x36/tw.png 2x" width="24" height="18" alt="Taiwan" title="Taiwan"> <img src="https://flagcdn.com/24x18/hk.png" srcset="https://flagcdn.com/48x36/hk.png 2x" width="24" height="18" alt="Hong Kong" title="Hong Kong"> <img src="https://flagcdn.com/24x18/pt.png" srcset="https://flagcdn.com/48x36/pt.png 2x" width="24" height="18" alt="Portugal" title="Portugal"> <img src="https://flagcdn.com/24x18/ge.png" srcset="https://flagcdn.com/48x36/ge.png 2x" width="24" height="18" alt="Georgia" title="Georgia">

完整嘅語言清單喺 [`client/src/i18n/locale-config.ts`](./client/src/i18n/locale-config.ts)。

最初嘅六種語言經過人手校對；較新嘅係機器翻譯，會隨住母語人士提交修正而不斷改進 —— 改一個字串嘅 PR 就係好好嘅第一次貢獻。

翻譯檔案以扁平 JSON 嘅形式放喺 [`client/src/i18n/locales/`](./client/src/i18n/locales)。想修某個字串，直接改對應語言 JSON 入面嘅值就得。想加一種語言，複製 `en.json`、翻譯入面嘅值，再喺 `client/src/i18n/locale-config.ts` 註冊呢個語言（系統匣文字仲要改 `desktop/src/i18n.ts`）；`npm test` 會檢查每種語言嘅 key 同佔位符係咪對齊 —— 歡迎提 PR。

## Premium 實時目錄

Premium 仲未開賣。路由器免費，採用 MIT 授權。簽名目錄來源已託管喺 api.librepool.com，所有安裝都會由佢同步：免費版自動攞每月快照，Premium 授權就會每隔幾日刷新一次。無論邊種情況，模型清單都會保持最新，唔使更新應用程式。

## 使用 API

```python
from openai import OpenAI

client = OpenAI(
    base_url="http://localhost:3001/v1",
    api_key="librepool-your-unified-key",
)

response = client.chat.completions.with_raw_response.create(
    model="auto",  # 交俾路由器揀；或者用 "auto:fast"、"auto:smart"、某個設定檔，或者具體嘅模型 id
    messages=[{"role": "user", "content": "用一句話概括羅馬帝國嘅衰亡。"}],
)
completion = response.parse()
print(completion.choices[0].message.content)
print("Routed via:", response.headers.get("x-routed-via"))
```

串流、`auto:*` 路由策略、工具呼叫、視覺輸入、Gemini 嘅 Google Search grounding、嵌入，以及 Anthropic Messages 介面 —— 連同各自嘅 curl 同 Python 例子 —— 全部都喺 **[docs/en/api/01-rest-api.md](docs/en/api/01-rest-api.md)**。每個回應都會帶一個 `X-Routed-Via: <platform>/<model>` 標頭，等你睇到實際係邊家供應商處理。[@Zcross091](https://github.com/Zcross091) 貢獻咗 [1min.ai 後續修正](https://github.com/tashfeenahmed/freellmapi/pull/2330)，由 [@missh4undler](https://github.com/tashfeenahmed/freellmapi/issues/2315) 回報。

## 截圖

### 模型

揀一個路由策略，睇住每月 token 額度喺成個供應商隊伍入面逐步填滿。每個模型都顯示即時嘅穩定性、速度同智能評分 —— 下面嘅次序就係而家請求路由嘅次序。

![模型頁](repo-assets/models.png)

### 密鑰

管理供應商憑證，並攞你嘅應用程式要連接用嘅統一 API 密鑰。每個密鑰都有一個狀態點，同埋最近一次健康檢查嘅時間。

![密鑰頁](repo-assets/keys.png)

### 試驗台

經路由器發一個聊天補全請求，睇下係邊家供應商處理，模型 ID 同延遲會直接印喺訊息上面。可以用按鈕、拖放或者貼上嚟加附件：圖片（PNG/JPEG/WebP/GIF）會喺瀏覽器先縮細，再當作圖像內容部分送去具備視覺能力嘅模型；文字檔案（TXT/MD/CSV/JSON/LOG）則以程式碼區塊嘅形式內嵌入提示詞。

![試驗台頁](repo-assets/playground.png)

### 分析

請求量、成功率、輸入同輸出 token、平均延遲，以及按供應商嘅細分，涵蓋 24 小時 / 7 日 / 30 日 / 90 日窗口。

![分析頁](repo-assets/analytics.png)

## 運作原理

![一個請求入，最啱嘅免費模型出 —— 附即時評分、冷卻同額度追蹤嘅回退鏈](repo-assets/router-flow.png)

一個請求入，最啱嘅免費模型出：路由器會揀出優先級最高、密鑰健康而且未超出任何限流嘅模型，喺記憶體入面解密密鑰，再呼叫供應商 —— 遇到 429/5xx 就會令嗰個密鑰進入冷卻，然後重試你條鏈上嘅下一個模型。組件導覽、路由內部實現同營運細節都喺 **[docs/en/architecture/00-high-level-index.md](docs/en/architecture/00-high-level-index.md)**。[@rome-xi](https://github.com/rome-xi) 修正咗[跨模型冷卻](https://github.com/tashfeenahmed/freellmapi/pull/2310)，起因係 [@gladorya 嘅回報](https://github.com/tashfeenahmed/freellmapi/issues/2309)。

## 常見問題

**要唔要密碼？** 桌面應用程式唔使 —— 儀表板會用一個隱藏嘅本地帳戶自動登入，所以冇嘢要設定，亦冇嘢會忘記。可以由系統匣圖示 → **Open Dashboard** 打開，或者喺同一部電腦用任何瀏覽器（例如 http://127.0.0.1:31415）；兩種方式都會自動登入。其他裝置經區域網絡存取嘅話，仍然會見到登入表單。伺服器安裝（Docker、一行指令、`npm run dev`）就有 email 加密碼嘅帳戶。

**喺伺服器安裝忘記咗密碼點算？** 喺登入頁撳 **Forgot password?**。因為冇電郵可以寄連結，一次性代碼會印喺伺服器日誌入面 —— 用 `docker compose logs -f librepool` 睇（或者喺運行伺服器嘅終端機，或者桌面應用程式嘅日誌檔案入面睇），然後喺重設表單輸入。代碼有效期 15 分鐘。

**日誌喺邊度？** Docker 喺容器日誌入面；由原始碼運行就喺終端機；桌面應用程式就喺 `<data dir>/logs/freeapi.log` —— 可以由系統匣選單嘅 **Open Logs Folder** 打開。

**點樣解除安裝？** 移除應用程式（macOS 拖去垃圾桶、Windows 喺 *Settings → Apps*、Docker 用 `docker compose down -v`），然後刪除資料目錄：`%APPDATA%\LibrePool\`、`~/Library/Application Support/LibrePool/` 或者 `~/.config/LibrePool/`。解除安裝本身從來唔會動嗰個資料夾。用 `npx` 執行嘅話，冇應用程式要移除：停咗佢，再刪除 `~/.librepool`。

更詳細嘅答案，按安裝方式分類：**[docs/en/install/01-install.md#faq-passwords-logs-uninstall](docs/en/install/01-install.md#faq-passwords-logs-uninstall)**。

## 限制

疊加免費額度係有實實在在嘅取捨：冇前沿模型、延遲唔穩定、冇 SLA —— 而且去到一日嘅後半段，頂級模型陸續用完當日上限，呢個端點實際嘅智能水平會跌，等上限重置後先會回復。大部分每日計數用滾動 24 小時計算，Google 喺太平洋時間午夜重置；因為明確嘅每日配額錯誤而被擱置嘅模型，會喺下一個 UTC 午夜，或者供應商嘅 Retry-After 完結後返嚟。喺用佢做任何正經嘢之前，請先睇晒 **[docs/en/architecture/00-high-level-index.md#limitations](docs/en/architecture/00-high-level-index.md#limitations)** 入面嗰份老實嘅清單。

## 參與貢獻

非常歡迎貢獻者！開發流程、PR 要求，以及關於 AI/LLM 輔助貢獻嘅政策（簡單講：歡迎，質素標準同其他 PR 一樣），都喺 [CONTRIBUTING.md](CONTRIBUTING.md)。適合入手嘅第一個 PR：

- **加一家供應商** —— 複製 `server/src/providers/openai-compat.ts` 做範本，喺 `server/src/providers/index.ts` 接駁，喺 `server/src/db/migrations/` 下面新增一個 migration 嚟植入佢嘅模型，並喺 `server/src/__tests__/providers/` 加一個測試。
- **加一個端點** —— 其他 OpenAI 兼容介面（例如 `/v1/realtime`）。供應商基類可以擴充新方法，各個 adapter 宣告自己支援邊啲。
- **改進路由器** —— 成本感知路由（最平、最健康、最快之間嘅取捨）、更好嘅延遲加權優先級、區域固定。
- **打磨儀表板** —— 分析頁嘅圖表、密鑰輪換嘅操作體驗、由 `.env` 批量匯入密鑰。
- **文件** —— 更多例子、Go/Rust 等語言嘅客戶端片段、Docker 或 Fly 嘅部署配方。

`npm install && npm run dev` 就可以起動：伺服器喺 :3001，儀表板喺 :5173，兩邊都有 HMR。想要可重複嘅設定，Bash 用 `./scripts/dev-bootstrap.sh`，PowerShell 用 `.\scripts\dev-bootstrap.ps1`；兩者都會保留現有嘅 `.env`。PR 應該包含測試、保持現有測試套件通過（`npm test`），並跟返倉庫入面已有嘅 tsconfig 預設值。資料庫 migration 流程同完整嘅貢獻者流程見 [CONTRIBUTING.md](./CONTRIBUTING.md)。

### 貢獻者

[@jcole666](https://github.com/jcole666) 喺 [@gladorya 測試過四個 Brave 方案](https://github.com/tashfeenahmed/freellmapi/issues/2324)之後，貢獻咗 [Brave Search 密鑰驗證](https://github.com/tashfeenahmed/freellmapi/pull/2331)。

貢獻者頭像牆維護喺[英文 README](README.md#contributors) 入面。佢差唔多每次合併都會變，所以淨係保留一份，唔喺各語言版本重複。

## 免責聲明

**呢個項目係用嚟做個人實驗同學習，唔適合生產環境。** 免費額度存在嘅目的，係等開發者拎嚟做原型；佢哋唔係穩定、有支援嘅推理基礎設施，亦唔應該當成咁樣。如果你要喺 LibrePool 之上做真正嘅產品，上線前請換成付費 API。你同每家上游供應商之間嘅關係，受你註冊帳戶時接受嘅條款約束；流量經由本項目代理時，呢啲條款依然適用，遵守佢哋係你嘅責任。

各家供應商嘅服務條款點睇一個個人、單人使用嘅代理，已經喺 2026 年 5 月逐家審查過，結論喺 [docs/en/architecture/00-high-level-index.md#terms-of-service-review](docs/en/architecture/00-high-level-index.md#terms-of-service-review)。

## 授權條款

[MIT](./LICENSE)

---

<sub>本頁嘅廣東話翻譯由 [@jchodev](https://github.com/jchodev) 貢獻。</sub>
