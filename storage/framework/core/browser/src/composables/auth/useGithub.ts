import type { StacksBrowserConfig } from '../../types/globals'
import type { Ref } from '@stacksjs/stx'
import { onMounted, ref } from '@stacksjs/stx'
import { withCsrfHeader } from '../csrf'

interface GitHubOAuthReturn {
  login: () => void
  handleCallback: () => Promise<void>
  accessToken: Ref<string | null>
  error: Ref<string | null>
  isLoading: Ref<boolean>
}

interface GitHubTokenResponse {
  access_token: string
}

export function useGitHubOAuth(): GitHubOAuthReturn {
  const stacksConfig: StacksBrowserConfig = globalThis.__STACKS_CONFIG__
    || (typeof window !== 'undefined' ? window.__STACKS_CONFIG__ : undefined)
    || {}
  const clientId = stacksConfig.GITHUB_CLIENT_ID || ''
  const baseUrl = stacksConfig.APP_URL || (typeof window !== 'undefined' ? window.location.origin : '')
  const redirectUri = `${baseUrl}/auth/github/callback`

  const accessToken = ref<string | null>(null)
  const error = ref<string | null>(null)
  const isLoading = ref(false)

  const STATE_STORAGE_KEY = 'stacks_github_oauth_state'

  function generateState(): string {
    const bytes = new Uint8Array(24)
    crypto.getRandomValues(bytes)
    return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('')
  }

  function login() {
    if (typeof window === 'undefined')
      return

    const state = generateState()

    try {
      if (typeof sessionStorage !== 'undefined')
        sessionStorage.setItem(STATE_STORAGE_KEY, state)
    }
    catch {
      // sessionStorage may be unavailable in restricted contexts
    }

    const params = new URLSearchParams({
      client_id: String(clientId),
      redirect_uri: redirectUri,
      scope: 'read:user user:email',
      state,
    })
    window.location.href = `https://github.com/login/oauth/authorize?${params.toString()}`
  }

  async function fetchAccessToken(code: string, state: string) {
    isLoading.value = true
    error.value = null

    try {
      const apiUrl = stacksConfig.APP_URL || (typeof window !== 'undefined' ? window.location.origin : '')
      const res = await fetch(`${apiUrl}/api/github/token`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: withCsrfHeader({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ code, state }),
      })

      if (!res.ok) {
        throw new Error('Failed to exchange code for access token')
      }

      const data = await res.json() as GitHubTokenResponse
      accessToken.value = data.access_token
    }
    catch (err: unknown) {
      error.value = err instanceof Error ? err.message : 'Unknown error'
    }
    finally {
      isLoading.value = false
    }
  }

  async function handleCallback(): Promise<void> {
    if (typeof window === 'undefined')
      return

    const params = new URLSearchParams(window.location.search)
    const code = params.get('code')
    const returnedState = params.get('state')

    if (code) {
      let expectedState: string | null = null

      try {
        if (typeof sessionStorage !== 'undefined') {
          expectedState = sessionStorage.getItem(STATE_STORAGE_KEY)
          sessionStorage.removeItem(STATE_STORAGE_KEY)
        }
      }
      catch {
        expectedState = null
      }

      if (!expectedState || !returnedState || returnedState !== expectedState) {
        error.value = 'Invalid OAuth state parameter'
        return
      }

      await fetchAccessToken(code, returnedState)
    }
  }

  if (typeof window !== 'undefined') {
    onMounted(() => {
      void handleCallback()
    })
  }

  return {
    login,
    handleCallback,
    accessToken,
    error,
    isLoading,
  }
}
