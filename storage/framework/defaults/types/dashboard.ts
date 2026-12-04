export interface ValidationError {
  [key: string]: {
    message: string
  }[]
}

export type ResponseError = {
  error: string
} | ValidationError

export function isGeneralError(error: ResponseError): error is { error: string } {
  return 'error' in error
}

export interface RegisterError {
  errors?: ResponseError
  error?: string
  message?: string
}

export type LoginError = RegisterError

// LoginAction/RegisterAction/AuthUserAction respond via `response.json(...)`,
// which serializes flat (see @stacksjs/bun-router's ResponseFactory.json) —
// there is no `{ data: ... }` envelope, unlike endpoints built on
// `response.success()` or a JsonResource. These types mirror the actual
// flat wire shape.
export interface RegisterResponse {
  token: string
  user: {
    id: number
    email: string
    name: string
  }
}

// LoginAction additionally mints an OAuth2-compatible token pack; `token`
// is kept alongside `access_token` for backward compatibility.
export interface LoginResponse {
  access_token: string
  refresh_token?: string
  token_type: string
  expires_in: number
  token: string
  user: {
    id: number
    email: string
    name: string
  }
}

export interface TwoFactorLoginChallenge {
  requires_two_factor: true
  challenge_token: string
}

export type LoginResult = LoginResponse | TwoFactorLoginChallenge

export interface Response<T> {
  errors: ResponseError
  data: T
}

export interface AuthUser {
  email: string
  password: string
  remember?: boolean
}

export interface RegisterCredentials extends AuthUser {
  name: string
  password_confirmation: string
  /** The hidden honeypot input's value (`createHoneypot().fields()`). */
  _hp?: string
  /** Milliseconds the form was open before it was sent. */
  _renderedMs?: number
  /** Whether the terms checkbox was ticked; sent only when `auth.registration.terms` is set. */
  terms_accepted?: boolean
  /** The terms version the form showed, checked against the one in force. */
  terms_version?: string
}

export interface ErrorResponse {
  message: string
}

export interface UserData {
  id: number
  email: string
  name: string
}

export type MeResponse = UserData
