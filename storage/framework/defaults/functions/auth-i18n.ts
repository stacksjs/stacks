/**
 * Default English messages and browser-safe helpers for the framework's auth
 * components (stacksjs/stacks#3661).
 *
 * Kept free of Node imports so both `<script server>` and `<script client>`
 * blocks can import it. Every nested property maps 1:1 to `auth.<section>.<key>`
 * in an app's `locales/<locale>.yml` (for example `auth.login.title`).
 */

export const AUTH_DEFAULT_MESSAGES = {
  common: {
    emailLabel: 'Email address',
    emailPlaceholder: 'you@example.com',
    passwordLabel: 'Password',
    passwordPlaceholder: 'Enter your password',
    showPassword: 'Show password',
    hidePassword: 'Hide password',
    backToSignIn: 'Back to sign in',
    signIn: 'Sign in',
    signUp: 'Sign up',
    tryAgain: 'Try again',
    cancel: 'Cancel',
    done: 'Done',
  },
  strength: {
    ariaLabel: 'Password strength',
    weak: 'Weak',
    fair: 'Fair',
    good: 'Good',
    strong: 'Strong',
  },
  errors: {
    emailRequired: 'Email is required',
    emailInvalid: 'Please enter a valid email address',
    emailInvalidShort: 'Please enter a valid email',
    passwordRequired: 'Password is required',
    passwordTooShort: 'Password must be at least {min} characters',
    passwordsMismatch: 'Passwords do not match',
    passwordsMustMatch: 'Both passwords must match',
    nameRequired: 'Name is required',
    termsRequired: 'You must agree to the terms',
    invalidCredentials: 'Invalid credentials',
    loginError: 'An error occurred during login',
    twoFactorInvalidOrExpired: 'Invalid or expired login attempt. Please sign in again.',
    twoFactorVerifyError: 'Unable to verify the authentication code',
    twoFactorCodeHint: 'Enter a 6-digit authenticator code or a recovery code',
    passkeyUnrecognised: 'That passkey was not recognised.',
    passkeyFailed: 'Passkey sign-in failed',
    signInExpired: 'This sign-in expired. Please try again.',
    signInFailed: 'Sign-in could not be completed. Please try again.',
    registrationFailed: 'Registration failed',
    registrationError: 'An error occurred during registration',
    resetSendFailed: 'Failed to send reset link',
    resetVerifyFailed: 'Could not verify this reset link right now. Please try again.',
    resetLinkExpired: 'That password reset link is invalid or has expired. Request a new one via Forgot password.',
    resetChangeFailed: 'Could not change your password',
    magicLinkInvalid: 'That sign-in link is not valid.',
    magicLinkCodeInvalid: 'Invalid authentication code.',
    magicLinkVerifyFailed: 'Could not verify code.',
    tooManyRequests: 'Too many attempts. Please wait a moment and try again.',
  },
  signedOut: {
    idle: 'You were signed out after a period without activity. Sign in again to continue.',
    lifetime: 'Your session reached its time limit. Sign in again to continue.',
  },
  socialError: {
    access_denied: 'Sign-in was cancelled. Please try again.',
    state_mismatch: 'Your sign-in session expired. Please try again.',
    invalid_provider: 'That sign-in provider is not configured.',
    already_linked: 'That external account is already connected to another user.',
    unverified_email: 'Please verify your email address with your provider before signing in.',
    expired: 'This sign-in expired. Please try again.',
    failed: 'Social sign-in could not be completed. Please try again.',
  },
  login: {
    title: 'Welcome back',
    subtitle: 'Sign in to your account',
    rememberMe: 'Remember me',
    forgotPassword: 'Forgot password?',
    submit: 'Sign in',
    submitting: 'Signing in…',
    passkey: 'Sign in with a passkey',
    noAccount: 'Don\'t have an account?',
    signUpLink: 'Sign up',
  },
  register: {
    title: 'Create an account',
    subtitle: 'Get started with your free account',
    nameLabel: 'Full name',
    namePlaceholder: 'John Doe',
    passwordPlaceholder: 'At least {min} characters',
    confirmPasswordLabel: 'Confirm password',
    confirmPasswordPlaceholder: 'Confirm your password',
    agreePrefix: 'I agree to the',
    termsOfService: 'Terms of Service',
    agreeAnd: 'and',
    privacyPolicy: 'Privacy Policy',
    submit: 'Create account',
    submitting: 'Creating account...',
    haveAccount: 'Already have an account?',
    signInLink: 'Sign in',
  },
  forgotPassword: {
    title: 'Forgot password?',
    subtitle: 'Enter your email and we\'ll send you a reset link',
    checkEmailTitle: 'Check your email',
    sentPrefix: 'We\'ve sent a password reset link to',
    noEmailHint: 'Didn\'t receive the email? Check your spam folder or',
    tryAgain: 'try again',
    submit: 'Send reset link',
    submitting: 'Sending...',
  },
  confirmPassword: {
    title: 'Confirm your password',
    subtitle: 'Enter your password again to continue',
    submit: 'Continue',
    submitting: 'Checking...',
    failed: 'Could not confirm your password. Please try again.',
  },
  resetPassword: {
    title: 'Choose a new password',
    subtitle: 'Set the password you will use to sign in',
    checking: 'Checking your link',
    invalidTitle: 'This link no longer works',
    invalidBody: 'Reset links expire, and each one can be used only once. Ask for a fresh link and it will arrive in a moment.',
    sendNewLink: 'Send a new link',
    successTitle: 'Password changed',
    successBody: 'You can sign in with your new password now.',
    goToSignIn: 'Go to sign in',
    newPasswordLabel: 'New password',
    confirmPasswordLabel: 'Confirm new password',
    confirmPasswordPlaceholder: 'Repeat your new password',
    submit: 'Change password',
    submitting: 'Saving...',
  },
  twoFactor: {
    title: 'Two-factor authentication',
    subtitle: 'Enter a 6-digit code from your authenticator app or a recovery code.',
    codeLabel: 'Authentication or recovery code',
    codePlaceholder: '123456 or recovery code',
    submit: 'Verify and sign in',
    submitting: 'Verifying…',
  },
  magicLink: {
    failedTitle: 'Sign-in link problem',
    workingTitle: 'Signing you in',
    workingBody: 'One moment.',
    readyTitle: 'Continue to sign in',
    readyBody: 'Tap below to finish signing in with your emailed link.',
    continueButton: 'Continue',
  },
  accessTokens: {
    title: 'Access Tokens',
    subtitle: 'Create and revoke personal API credentials for the signed-in account.',
    createButton: 'Create Token',
    totalTokens: 'Total Tokens',
    active: 'Active',
    expired: 'Expired',
    personalTitle: 'Personal Access Tokens',
    personalSubtitle: 'Existing token values are hashed and cannot be retrieved.',
    refresh: 'Refresh',
    loadingLabel: 'Loading access tokens',
    signInTitle: 'Sign in to manage access tokens',
    signInDescription: 'Personal access tokens belong to an authenticated account. Sign in to create, inspect, or revoke them.',
    emptyTitle: 'No access tokens',
    emptyDescription: 'Create a scoped token when an integration needs API access.',
    colToken: 'Token',
    colScopes: 'Scopes',
    colStatus: 'Status',
    colExpires: 'Expires',
    createdPrefix: 'Created {date}',
    never: 'Never',
    unknown: 'Unknown',
    revoke: 'Revoke',
    revoking: 'Revoking...',
    revokeAria: 'Revoke {name}',
    revokeConfirmTitle: 'Revoke this access token?',
    revokeConfirmDescription: 'This access token will immediately stop authorizing API requests.',
    revokeConfirmNamed: '{name} will immediately stop authorizing API requests.',
    tokenCreated: 'Token created. Copy it now because it will not be shown again.',
    tokenRevoked: 'Access token revoked.',
    verifyAccountFailed: 'The signed-in account could not be verified.',
    loadFailed: 'Access tokens could not be loaded.',
    createFailed: 'The access token could not be created.',
    revokeFailed: 'The access token could not be revoked.',
  },
  accessTokenCreate: {
    title: 'Create Access Token',
    description: 'Grant only the scopes this integration needs.',
    newTokenLabel: 'New token',
    newTokenAriaLabel: 'New access token',
    tokenNameLabel: 'Token name',
    tokenNamePlaceholder: 'CI deployment',
    expiresAfterLabel: 'Expires after',
    expiry1Hour: '1 hour',
    expiry1Day: '1 day',
    expiry7Days: '7 days',
    expiry30Days: '30 days',
    scopesLegend: 'Scopes',
    scopeRead: 'Read application resources',
    scopeWrite: 'Create and update resources',
    scopeDelete: 'Delete application resources',
    scopeDeploy: 'Run deployment operations',
    scopeAdmin: 'Use administrative operations',
    nameRequired: 'Enter a name for this token.',
    scopeRequired: 'Select at least one scope.',
    clipboardUnavailable: 'Clipboard access is unavailable. Select and copy the token manually.',
    copied: 'Copied',
    copyToken: 'Copy Token',
    creating: 'Creating...',
    createToken: 'Create Token',
    closeUncopiedTitle: 'Close without copying token?',
    closeUncopiedDescription: 'This personal access token will not be shown again once you close this dialog.',
    closeAnyway: 'Close anyway',
  },
} as const

export type AuthSection = keyof typeof AUTH_DEFAULT_MESSAGES
export type AuthMessages = {
  [S in AuthSection]: {
    [K in keyof (typeof AUTH_DEFAULT_MESSAGES)[S]]: string
  }
}
export type AuthMessageKey = {
  [S in AuthSection]: `${S}.${Extract<keyof (typeof AUTH_DEFAULT_MESSAGES)[S], string>}`
}[AuthSection]

export type PartialAuthMessages = {
  [S in AuthSection]?: Partial<AuthMessages[S]>
}

/**
 * Look up a translated auth message by dotted path (`login.title`), falling
 * back to the English default, with `{name}` placeholder interpolation.
 */
export function authMessage(
  messages: PartialAuthMessages | undefined,
  key: AuthMessageKey,
  values?: Record<string, string | number>,
): string {
  const dot = key.indexOf('.')
  const section = key.slice(0, dot) as AuthSection
  const field = key.slice(dot + 1)
  const customSection = messages?.[section] as Record<string, string | undefined> | undefined
  const defaultSection = AUTH_DEFAULT_MESSAGES[section] as Record<string, string>
  const raw = (customSection && typeof customSection[field] === 'string' && customSection[field] !== '')
    ? customSection[field]!
    : defaultSection[field]!
  if (!values)
    return raw

  return raw.replace(/\{(\w+)\}/g, (match, name: string) =>
    Object.prototype.hasOwnProperty.call(values, name) ? String(values[name]) : match)
}

/**
 * Prefix a site-relative auth link (`/login`, `/register`, `/forgot-password`,
 * `/terms`, `/privacy`) with the active locale prefix (`/de`) when rendering a
 * non-default locale. External URLs and already-prefixed paths are left alone.
 */
export function localizeAuthHref(href: string, localePrefix: string): string {
  if (!href || !localePrefix)
    return href
  if (!href.startsWith('/') || href.startsWith('//'))
    return href

  const normalizedPrefix = localePrefix.startsWith('/')
    ? localePrefix.replace(/\/+$/, '')
    : `/${localePrefix.replace(/\/+$/, '')}`
  if (!normalizedPrefix || normalizedPrefix === '/')
    return href
  if (href === normalizedPrefix || href.startsWith(`${normalizedPrefix}/`) || href.startsWith(`${normalizedPrefix}?`))
    return href

  return href === '/' ? `${normalizedPrefix}/` : `${normalizedPrefix}${href}`
}
