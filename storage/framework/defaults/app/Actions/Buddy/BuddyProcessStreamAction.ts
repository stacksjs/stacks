import { Action } from '@stacksjs/actions/runtime'
import { apiKeys, applyChanges, buddyProcessStreaming, buddyState, buddyStreamSimple, openRepository } from '@stacksjs/ai'

/**
 * Process a command with streaming output (Server-Sent Events)
 *
 * This endpoint streams Claude CLI output in real-time as it's generated.
 * Use EventSource or fetch with streaming to consume this endpoint.
 *
 * Request body:
 * - command: The user's command/instruction (required)
 * - repo/repository: Repository path or GitHub URL (required if no repo is currently open)
 * - driver: (optional) AI driver to use (only claude-cli-local supports streaming)
 * - mode: (optional) 'simple' for Q&A with true token-by-token streaming, 'agentic' for tool use (default)
 */
export default new Action({
  name: 'BuddyProcessStreamAction',
  description: 'Process a command with streaming AI output',
  method: 'POST',

  async handle(request: RequestInstance) {
    try {
      const command = request.get<string>('command')
      const repo = request.get<string>('repo') || request.get<string>('repository')
      const driver = request.get<string>('driver')
      const history = request.get('history') as Array<{role: string; content: string}> | undefined
      const mode = request.get('mode') as string | undefined // 'simple' or 'agentic'

      if (!command) {
        return new Response(JSON.stringify({ error: 'Command is required' }), {
          status: 422,
          headers: { 'Content-Type': 'application/json' },
        })
      }

      // Determine actual mode - simple mode requires API key, otherwise falls back to agentic
      const useSimpleMode = mode === 'simple' && apiKeys.anthropic

      // Check if we need to open a repo (required for agentic mode)
      const currentState = buddyState.getState()
      if (!useSimpleMode) {
        if (!currentState.repo) {
          if (!repo) {
            return new Response(JSON.stringify({
              error: 'No repository is currently open. Please provide a repo path or URL.',
            }), {
              status: 422,
              headers: { 'Content-Type': 'application/json' },
            })
          }
          await openRepository(repo)
        }
        else if (repo && repo !== currentState.repo.path) {
          await openRepository(repo)
        }
      }
      const { stream, fullResponse } = useSimpleMode
        ? await buddyStreamSimple(command, history)
        : await buddyProcessStreaming(command, driver || undefined, history)

      // Create SSE response
      const encoder = new TextEncoder()
      const decoder = new TextDecoder()

      const isSimpleMode = useSimpleMode
      let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null
      let closed = false

      const safeEnqueue = (controller: ReadableStreamDefaultController<Uint8Array>, chunk: string) => {
        if (closed)
          return
        try {
          controller.enqueue(encoder.encode(chunk))
        }
        catch {
          closed = true
        }
      }

      const safeClose = (controller: ReadableStreamDefaultController<Uint8Array>) => {
        if (closed)
          return
        closed = true
        try {
          controller.close()
        }
        catch {
          // Stream already closed by client disconnect
        }
      }

      const sseStream = new ReadableStream<Uint8Array>({
        async start(controller) {
          // Send initial event
          safeEnqueue(controller, `event: start\ndata: ${JSON.stringify({ status: 'processing', mode: isSimpleMode ? 'simple' : 'agentic' })}\n\n`)

          const reader = stream.getReader()
          activeReader = reader

          try {
            let result = await reader.read()
            while (!result.done && !closed) {
              // Convert chunk to text and send as SSE data event
              const text = decoder.decode(result.value, { stream: true })
              safeEnqueue(controller, `event: chunk\ndata: ${JSON.stringify({ text })}\n\n`)
              result = await reader.read()
            }

            if (closed)
              return

            // Wait for full response
            const response = await fullResponse

            // Only apply changes for agentic mode (simple mode has no file changes)
            let modifiedFiles: string[] = []
            if (!isSimpleMode && !closed) {
              modifiedFiles = await applyChanges(response)
            }

            // Send completion event with metadata
            safeEnqueue(controller, `event: done\ndata: ${JSON.stringify({
              status: 'complete',
              hasChanges: modifiedFiles.length > 0,
              modifiedFiles,
              repo: buddyState.getState().repo,
            })}\n\n`)

            safeClose(controller)
          }
          catch (error) {
            console.error('[BuddyProcessStreamAction] Stream error:', error)
            safeEnqueue(controller, `event: error\ndata: ${JSON.stringify({
              error: 'Stream processing failed',
            })}\n\n`)
            safeClose(controller)
          }
          finally {
            try {
              reader.releaseLock()
            }
            catch {
              // Ignore if already released
            }
            activeReader = null
          }
        },
        cancel() {
          closed = true
          if (activeReader) {
            activeReader.cancel().catch(() => {})
            activeReader = null
          }
        },
      })

      return new Response(sseStream, {
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-store',
          'Connection': 'keep-alive',
        },
      })
    }
    catch (error) {
      console.error('[BuddyProcessStreamAction] Error:', error)
      return new Response(JSON.stringify({ error: 'Unable to process streaming request' }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' },
      })
    }
  },
})
