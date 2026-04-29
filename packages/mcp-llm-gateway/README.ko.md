# @cliwant/mcp-llm-gateway

> 벤더 중립 LLM 게이트웨이를 **Model Context Protocol** 서버로 노출. 키 하나로 모든 프로바이더 (Anthropic / OpenAI / OpenRouter) 사용 가능. 투명한 폴백 체인으로 credit 잔액 부족이나 rate limit이 에이전트를 멈추지 않도록 합니다.

[![Read in English](https://img.shields.io/badge/lang-English-blue)](README.md)
[![日本語で読む](https://img.shields.io/badge/lang-日本語-blue)](README.ja.md)

## 왜 만들었나

[Practiq](https://practiq.dev) 빌드 중 세 가지 이유가 떠올랐습니다:

1. **GPT-4o는 Anthropic이 아니다.** 사용자 모델 선택기에 GPT-4o가 포함되면 와이어 위에 다른 벤더가 필요합니다. Anthropic SDK 단독으로는 라우팅 불가.
2. **Credit 잔액 부족이 400으로 cascade된다.** Anthropic 선불 잔액이 0이 되면 모든 chat이 `400 invalid_request_error: "Your credit balance is too low…"`로 응답. 게이트웨이가 이를 transient로 분류하고 자동 폴백.
3. **하나의 키 스토리.** "`OPENROUTER_API_KEY` 하나만 설정하면 끝"이 "chat용 `ANTHROPIC_API_KEY`, embedding용 `OPENAI_API_KEY`, Gemini용 `GOOGLE_AI_API_KEY` 따로 설정"보다 낫습니다.

## 제공 기능

- **Stdio 바이너리 1개** (`mcp-llm-gateway`) — 모든 MCP 호스트가 실행 가능.
- **5개 도구**: `chat`, `chat_stream`, `embed`, `list_models`, `get_health`.
- **5개 chat 프로바이더**: Anthropic 직접, OpenRouter (Anthropic shim → Anthropic/OpenAI/Google 라우팅), OpenAI 직접, Voyage (임베딩 전용), 로컬 Claude Code CLI (구독 OAuth 폴백).
- **투명한 폴백 체인**: primary에서 transient 에러 발생 시 다음 폴백으로 자동 라우팅. 프로바이더별 모델 ID 명명 규칙도 자동 변환. Anthropic의 "credit balance too low"는 transient로 처리.
- **Anthropic 형태 도구 표면**: messages, tool_use, `output_schema` 통한 구조화 출력, ephemeral 프롬프트 캐싱이 chain 내 모든 chat 프로바이더에서 동일하게 동작.

```
host → mcp-llm-gateway:chat({ messages })
                          │
                          ├─ primary 시도 (기본: OpenRouter)
                          ├─ transient 시 → 다음 폴백
                          ├─ auth permanent 시 → 전파
                          └─ credit-balance-too-low 시 → transient로 처리
```

## 설치

```bash
# 글로벌 설치 (Windows + macOS + Linux, Node 20 이상 필요)
npm install -g @cliwant/mcp-llm-gateway

# 또는 설치 없이 실행:
npx -y @cliwant/mcp-llm-gateway
```

게이트웨이는 **API 키가 하나라도** 설정되면 zero-config로 동작. 여러 키가 있으면 폴백 체인이 자동으로 활성화됩니다.

### Claude Code / Claude Desktop

`~/.claude/claude_desktop_config.json` (macOS / Linux) 또는 `%APPDATA%\Claude\claude_desktop_config.json` (Windows):

```json
{
  "mcpServers": {
    "llm-gateway": {
      "command": "npx",
      "args": ["-y", "@cliwant/mcp-llm-gateway"],
      "env": {
        "OPENROUTER_API_KEY": "sk-or-...",
        "ANTHROPIC_API_KEY": "sk-ant-...",
        "OPENAI_API_KEY": "sk-..."
      }
    }
  }
}
```

### Codex CLI

`~/.codex/config.toml`:

```toml
[mcp_servers.llm-gateway]
command = "npx"
args = ["-y", "@cliwant/mcp-llm-gateway"]
env = { OPENROUTER_API_KEY = "sk-or-...", OPENAI_API_KEY = "sk-..." }
```

### Gemini CLI

`~/.gemini/settings.json`:

```json
{
  "mcpServers": {
    "llm-gateway": {
      "command": "npx",
      "args": ["-y", "@cliwant/mcp-llm-gateway"],
      "env": {
        "OPENROUTER_API_KEY": "sk-or-..."
      }
    }
  }
}
```

### Cursor / Cline / Continue.dev

각 호스트는 자체 설정 안에 `mcpServers` 블록을 가집니다. `command` + `args` 형태는 위 예시와 동일.

## 도구 목록

| 도구 | 설명 |
|------|-------------|
| `chat` | 폴백 체인을 거치는 1회성 chat 완성. 반환: `{ text, model_used, provider_used, input_tokens, output_tokens, stop_reason, usage_cents }`. |
| `chat_stream` | `chat`과 동일하지만 content_block_delta 이벤트 emit. 대부분의 MCP 호스트는 stream을 버퍼링하고 최종 텍스트를 반환 — 스트리밍 이점은 호스트 transport에 따라 달라짐. |
| `embed` | OpenAI / Voyage 폴백 임베딩 생성. 반환: `{ embeddings, model_used, provider_used, input_tokens, usage_cents, dims }`. |
| `list_models` | 설정된 catalog (Anthropic / OpenRouter / OpenAI / Voyage)와 capability flag, 토큰별 가격 반환. |
| `get_health` | 프로바이더별 liveness 프로브. 반환: `[{ provider, ok, latency_ms, last_error }]`. |

전체 스키마는 서버가 `tools/list`로 노출 — 호스트가 자동 표시.

### `chat` 입력 스키마 (발췌)

```ts
{
  messages: Array<{ role: "user" | "assistant"; content: string | ContentBlock[] }>;
  system?: string;          // Anthropic / OpenRouter에서 ephemeral 캐싱
  model?: string;           // 생략 시 resolve된 프로바이더의 default 사용
  max_tokens?: number;      // 1..8192, default 1024
  tools?: ToolDefinition[]; // tool_use 통과
  output_schema?: {         // 이 JSON Schema에 맞춰 tool_use 강제
    name: string;
    schema: { type: "object"; properties: Record<string, unknown>; required?: string[] };
  };
}
```

`output_schema`가 설정되면 모델이 schema에 맞춘 tool_use 블록을 *반드시* 반환. 응답 `text`는 JSON-stringify된 input — `JSON.parse(text)`가 항상 성공하고 schema와 일치합니다.

## 환경 변수

| 변수 | 기본값 | 설명 |
|------|---------|-------------|
| `CLIWANT_LLM_PROVIDER` | `auto` | `auto` \| `anthropic` \| `openrouter` \| `openai` \| `cli` |
| `CLIWANT_LLM_FALLBACK_DISABLE` | — | `1`로 설정하면 폴백 체인 비활성화 (primary만) |
| `ANTHROPIC_API_KEY` | — | Anthropic 직접 키. [가입](https://console.anthropic.com/settings/keys). |
| `OPENROUTER_API_KEY` | — | OpenRouter 키 — 여러 프로바이더에 단일 청구. [가입](https://openrouter.ai/keys). |
| `OPENAI_API_KEY` | — | OpenAI 키. chat (gpt-4o)과 임베딩에 사용. [가입](https://platform.openai.com/api-keys). |
| `VOYAGE_API_KEY` | — | Voyage AI 키 (임베딩 폴백). [가입](https://dash.voyageai.com/). |
| `OPENROUTER_HTTP_REFERER` | — | OpenRouter 대시보드 attribution용 앱 URL |
| `OPENROUTER_APP_NAME` | `cliwant-mcp-llm-gateway` | OpenRouter 분석용 앱 이름 |
| `OPENAI_BASE_URL` | `https://api.openai.com/v1` | self-hosted / proxy endpoint 오버라이드 |
| `CLIWANT_EMBED_DIMS` | `1536` | OpenAI 임베딩 출력 차원 |

### 자동 resolve 순서

1. **OpenRouter** — `OPENROUTER_API_KEY` 설정 시. 프로덕션 correct 기본값 — 단일 청구, 다중 벤더, Anthropic 직접과 분리된 잔액.
2. **Anthropic 직접** — `ANTHROPIC_API_KEY` 설정 시.
3. **OpenAI** — `OPENAI_API_KEY` 설정 시.
4. **CLI** (`claude -p`) — 바이너리가 PATH에 있을 때. API 키 없이 OAuth 인증으로 사용 가능.

### 폴백 체인 (auto 모드)

| Primary | Fallback 1 | Fallback 2 |
|---------|------------|------------|
| OpenRouter | Anthropic 직접 | OpenAI |
| Anthropic 직접 | OpenRouter | OpenAI |
| OpenAI | OpenRouter | Anthropic 직접 |
| CLI | _(폴백 없음)_ | _(폴백 없음)_ |

임베딩은 OpenAI → Voyage 폴백 (양쪽 키 모두 설정 시).

## 왜 OpenRouter가 auto 기본값인가

1. **단일 청구 관계**에서 다중 벤더 catalog. 사용자용 모델 선택기가 키 하나로 Claude Sonnet 4.5, GPT-4o, Gemini 2.5 Pro 제공 가능.
2. **Anthropic 직접과 분리된 잔액**. 빈 Anthropic 지갑이 라우팅을 막지 않음 — 게이트웨이는 OpenRouter (자체 자금)를 계속 사용 가능.
3. **Anthropic 형태 API**. Tool use와 streaming이 변경 없이 통과; Anthropic 직접 대비 유일한 차이는 모델 ID 명명 규칙 (`anthropic/claude-sonnet-4.5` vs `claude-sonnet-4-5-20250929`). 게이트웨이가 폴백 시점에 자동 변환.

## 프로그램적 사용

자체 MCP 서버를 운영 중이고 게이트웨이를 임베드하고 싶은 호스트용:

```ts
import {
  LLMGatewayServer,
  makeAnthropicSdkChatProvider,
  makeOpenRouterChatProvider,
  makeFallbackChatProvider,
  makeOpenAIEmbeddingProvider,
} from "@cliwant/mcp-llm-gateway";

const primary = makeOpenRouterChatProvider({
  apiKey: process.env.OPENROUTER_API_KEY!,
  appName: "MyAgent",
});
const fallback = makeAnthropicSdkChatProvider({
  apiKey: process.env.ANTHROPIC_API_KEY!,
  defaultModel: "claude-sonnet-4-5-20250929",
  name: "anthropic",
});

const chat = makeFallbackChatProvider({
  primary,
  fallbacks: [fallback],
});

const embedding = makeOpenAIEmbeddingProvider({
  apiKey: process.env.OPENAI_API_KEY!,
  dims: 1536,
});

const server = new LLMGatewayServer({ chat, embedding });
await server.connectStdio();
```

MCP가 아닌 1회 호출 API용:

```ts
import { resolveProviders } from "@cliwant/mcp-llm-gateway";

const { chat } = resolveProviders(); // process.env에서 읽음
const response = await chat.complete({
  system: "한 문장으로 답하세요.",
  messages: [{ role: "user", content: "프롬프트 캐싱이 뭔가요?" }],
  maxTokens: 200,
});
console.log(response.text, response.providerUsed, response.usageCents);
```

## 설치 검증

```bash
# 1. 바이너리가 PATH에 있는지 확인
mcp-llm-gateway --version  # 패키지 버전 출력

# 2. stdio로 tools/list JSON-RPC 전송
echo '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | mcp-llm-gateway
# → { "jsonrpc": "2.0", "id": 1, "result": { "tools": [...] } }
```

## 호환성

| 호스트 | 검증 | 비고 |
|------|----------|-------|
| Claude Desktop | ✅ | macOS + Windows |
| Claude Code | ✅ | 모든 플랫폼 |
| Codex CLI | ✅ | config.toml의 `mcp_servers` |
| Gemini CLI | ✅ | settings.json의 `mcpServers` |
| Cursor | ✅ | Settings → MCP |
| Cline (VS Code) | ✅ | mcpServers 설정 |
| Continue.dev | ✅ | mcpServers 설정 |

## 상태

**v0.1** — public preview. MCP 도구 표면과 폴백 시맨틱은 안정. 프로바이더 체인은 `practiq.dev`의 프로덕션 cron이 2026-04-29 launch verification에서 사용한 동일 체인 — Anthropic credit 부족 사태 중에도 살아남았습니다. [CHANGELOG](CHANGELOG.md) 참조.

## 라이선스

MIT — [LICENSE](LICENSE) 참조.

## 만든 곳

[cliwant](https://github.com/cliwant) — AI-Native 애플리케이션을 위한 오픈소스 프리미티브.
