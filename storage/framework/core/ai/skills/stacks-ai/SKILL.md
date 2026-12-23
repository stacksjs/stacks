---
name: stacks-ai
description: Use for AI features - Anthropic/OpenAI/Ollama/Bedrock drivers, embeddings, RAG, vision, audio, MCP clients, or buddy AI. Covers @stacksjs/ai and config/ai.ts.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Stacks AI

Comprehensive AI/LLM integration with 4 provider drivers, image generation, vision, RAG, MCP support, and personalization.

## Key Paths
- Core package: `storage/framework/core/ai/src/`
- Configuration: `config/ai.ts`

## Source Files
```
ai/src/
├── drivers/
│   ├── anthropic/index.ts # Claude driver
│   ├── openai/index.ts    # GPT + image + transcription + TTS
│   ├── ollama/index.ts    # Local LLM driver
│   └── bedrock/          # Amazon Bedrock, through the Converse API
├── complete.ts           # complete()/completeStream(): inline ghost-text completions
├── image.ts              # Image generation & vision
├── speech.ts             # Provider-neutral text-to-speech & speech-to-text
├── search.ts             # RAG, embeddings, vector index
├── mcp.ts                # Model Context Protocol client
├── personalization.ts    # Sentiment, classification, recommendations
├── buddy.ts              # AI coding assistant
├── claude-agent.ts       # Claude CLI agent (local & EC2)
├── claude-agent-sdk.ts   # Claude Agent SDK driver
└── text.ts               # ask() / summarize(), on the Bedrock driver
```

## Anthropic Driver

```typescript
import { anthropic } from '@stacksjs/ai'

anthropic.configure({ apiKey: '...', model: 'claude-sonnet-5-5', maxTokens: 4096 })
const result = await anthropic.chat([{ role: 'user', content: 'Hello' }])
const stream = await anthropic.streamChat(messages, options)
const response = await anthropic.prompt('Summarize this text...')
const tokens = anthropic.estimateTokens(text)
```

## OpenAI Driver

```typescript
import { openai } from '@stacksjs/ai'

openai.configure({ apiKey: '...', model: 'gpt-4o', embeddingModel: 'text-embedding-3-small' })
const result = await openai.chat(messages, { temperature: 0.7 })
const stream = await openai.streamChat(messages)
const embeddings = await openai.embed('text to embed')
const image = await openai.generateImage('a sunset over mountains')
const transcription = await openai.transcribe(audioFile)
const speech = await openai.textToSpeech('Hello world')
```

## Bedrock Driver

```typescript
import { bedrock } from '@stacksjs/ai'

bedrock.configure({ model: 'global.anthropic.claude-sonnet-5-5', region: 'us-east-1' })
const result = await bedrock.chat([{ role: 'user', content: 'Hello' }], { system: 'Be brief.' })
```

- Every request goes through Bedrock's Converse API, so one shape serves Nova,
  Claude and Llama; the model is configuration. `bedrock.streamChat()` and
  `streamChatEvents()` stream through `converse-stream` (ts-cloud >= 0.16.44).
- Credentials come from the AWS credential chain, never config. Region:
  `drivers.bedrock.region`, `AWS_REGION`, `AWS_DEFAULT_REGION`, us-east-1.
- Default model `amazon.nova-lite-v1:0`: on demand, no profile, no agreement.
- Claude and the newer Nova/Llama models are invoked by **inference profile**
  id (`global.anthropic.claude-sonnet-5-5`, `us.meta.llama4-...`). The bare
  `anthropic.claude-...` id is refused by Bedrock. `bedrockModels` in
  `@stacksjs/types` lists the ids Bedrock serves, each in invocable form.
- `buddy ai:access` (or `requestModelAccess()`) makes the models in
  `config/ai.ts` invocable and reports each one.

## Tool Calls

```typescript
import { assistantTurn, toolResultsTurn } from '@stacksjs/ai'

const result = await client.generate(messages, { tools })
// result.toolCalls: [{ id, name, arguments }] - same shape from every driver
messages.push(assistantTurn(result), toolResultsTurn(
  result.toolCalls!.map(call => ({ toolCallId: call.id, name: call.name, content: run(call) })),
))
```

- `content` is the model's text, `''` when it only called tools.
- `responseFormat` JSON is `content`, never a tool call. On Anthropic,
  `json_schema` uses the Messages API's own JSON mode: every object in the
  schema is sent closed (`additionalProperties: false`), and numeric and length
  limits are left out of what is sent; `generateObject()` still checks them.
- Current Claude models (Opus 5.5, Sonnet 5.5) refuse a forced
  `toolChoice` (`'required'` / `{ name }`) with a 400; leave it unset. Models
  that refuse `temperature` and `topP` (Claude since Opus 4.7, OpenAI's
  reasoning models) are never sent them, so a value set for them has no effect.
- `timeoutMs` limits a whole answer (default ten minutes), or, when streaming,
  the silence between two parts (default two minutes). `0` waits forever.
- `createAIBudgetGuard({ maxCostUsd })` stops a tenant with
  `AIUnpricedModelError` once it used a model without a known price. Name the
  price with `registerModelPricing()`, or pass `unpricedModels: 'warn'` or
  `'allow'`. Ollama models are free and never count.
- Ollama refuses `toolChoice: 'required'` / `{ name }`; it cannot force a call.
- Streaming takes the same `tools`. `streamChat()` yields text and returns the
  full `AIResult` (with `toolCalls`) when it ends; `streamChatEvents()` yields
  `{ type: 'text' }`, `{ type: 'tool_call', call }` (whole, once its arguments
  have streamed) and a final `{ type: 'done', result }`. Every driver,
  Bedrock included.

## Provider-Neutral Client

Use the config-driven client for application features that can run against
Anthropic, OpenAI, Ollama, or Bedrock. `default` is a provider name or a model
id that implies one: `claude-...` Anthropic, `gpt-...` OpenAI, any Bedrock
model or profile id (`amazon.nova-lite-v1:0`, `global.anthropic.claude-...`)
Bedrock. Configuration inspection is safe to return from a
status endpoint because it never includes credentials.

```typescript
import { createAIClient, getAIProviderConfiguration } from '@stacksjs/ai'
import aiConfig from './config/ai'

const configuration = getAIProviderConfiguration(aiConfig)
// { provider: 'openai', model: 'gpt-4o-mini', configured: true, source: 'environment' }

if (configuration.configured) {
  const client = createAIClient(aiConfig)
  const result = await client.generate([{ role: 'user', content: 'Draft a launch plan.' }])
}
```

## Speech (Text-to-Speech, Speech-to-Text)

Provider-neutral, in `ai/src/speech.ts`. The driver is the `driver` option, else
`default` from `config/ai.ts`. Only `openai` implements speech (`SPEECH_DRIVERS`);
any other driver throws naming itself and the supported ones - do not catch that
and fall back to a different provider.

```typescript
import { speechToText, storeSpeech, textToSpeech } from '@stacksjs/ai'

const speech = await textToSpeech('Hello', { voice: 'nova', format: 'mp3', speed: 1.1 })
// { audio: Uint8Array, mimeType: 'audio/mpeg', format, driver, model, voice }
await storeSpeech(speech, 'audio/hello.mp3', { disk: 'public' }) // disk name or adapter
const { text } = await speechToText(Bun.file('memo.m4a'), { language: 'en' })
```

Defaults: model `gpt-4o-mini-tts`, voice `alloy`, format `mp3`, speed omitted
(provider default 1.0); transcription model `whisper-1`. `instructions` is
rejected for `tts-1` / `tts-1-hd`. OpenAI caps input at 4096 characters per
request. HTTP failures throw with the status and a body snippet. In tests, mock
`globalThis.fetch` and pass `config` explicitly (see `ai/tests/speech.test.ts`).

## config/ai.ts

```typescript
{
  default: 'anthropic',                       // or 'openai', 'ollama', 'bedrock', a model id
  models: ['amazon.nova-lite-v1:0'],          // Bedrock models `buddy ai:access` enables
  deploy: false,
  drivers: {
    anthropic: { model: 'claude-sonnet-5-5' },
    bedrock: { model: 'global.anthropic.claude-sonnet-5-5' },
  },
  completion: { enabled: true, maxTokens: 48 }, // optional: driver, model for inline completions
}
```

## Disclosed References

Load these reference files only when the task touches their scope:

- [AI Drivers, RAG, MCP Tools, Speech, and Realtime Audio](references/drivers-mcp-and-speech.md) - Ollama, image generation, RAG/vector search, MCP client/server/router generation, Claude Agent SDK, inline completions, local CPU speech, realtime audio, durable SQL retrieval (Ollama Driver (Local LLMs), Image Generation, RAG & Vector Search, MCP (Model Context Protocol), Personalization, Buddy AI Assistant, Compact Project Context, Claude Agent, Claude Agent SDK, Inline completions (ghost text), Serving MCP tools, Generate MCP tools from router APIs, Local CPU transcription, Local CPU speech model installation, Realtime audio transport, Durable SQL retrieval).

## Gotchas
- API keys should be in `.env` - `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`
- Ollama requires a local server running on port 11434
- Image generation uses OpenAI DALL-E by default
- Vision supports both GPT-4V and Claude models
- VectorIndex is in-memory - not persisted between restarts
- RAG combines chunking + embedding + vector search + LLM generation
- MCP supports stdio (subprocess), SSE, and HTTP transports
- The buddy assistant has git integration (commit, push, apply changes)
- Claude Agent SDK wraps the Claude Code CLI for agentic workflows
- A Bedrock id as `default` selects the Bedrock driver; it never reaches api.anthropic.com
- Sentiment/classification use AI models - they're not rule-based. They throw when the
  model gives no usable answer, so handle the error rather than expect a neutral result

## Usage, retries and multimodal messages

The public package also exposes `onUsage/recordUsage/listUsageReporters`
(and clearUsageReporters for teardown), `estimateTokens/estimateMessageTokens`,
`sanitizePrompt`, `fetchWithRetry`, and
`buildMessageWithImages/normalizeMessagesForProvider`. Use the exported
types and their `utils/` implementations before composing a provider-neutral
message or reporting costs. Token estimates are heuristic, usage callback data
comes from provider results, and sanitizing a prompt is not authorization for
executing a suggested tool.

Provider capabilities differ: embeddings currently use OpenAI/Ollama; RAG supports
Anthropic/OpenAI/Ollama; speech uses OpenAI only. The shared chat client and
tool-turn helpers support the four chat providers but do not imply those other
features are implemented by Bedrock. VectorIndex is memory-only; its constructor
accepts EmbeddingOptions (provider/model), not an arbitrary vector dimensions
setting. Runtime credentials come from env/provider configuration, never a
browser-exported config response.

Tests: `storage/framework/core/ai/tests/usage-and-tokens.test.ts`,
`vision.test.ts`, `retry.test.ts`, `driver-retry.test.ts`,
`tool-calls.test.ts` and `client.test.ts`. Verify chosen model/provider
capabilities from config and registry rather than assuming a marketing model name
is usable for every API.
