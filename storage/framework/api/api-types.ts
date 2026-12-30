/** Generated from OpenAPI. Do not edit; run buddy generate:openapi. */

export interface paths {
  "/.well-known/jwks.json": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/.well-known/oauth-authorization-server": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/.well-known/openid-configuration": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/_stacks/email/unsubscribe/{token}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "token": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "token": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/_stacks/mail/preview": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/_stacks/mail/preview/{name}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "name": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/_stacks/mail/preview/{name}/raw": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "name": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/ai/ask": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody: { content: { "application/json": { "question": string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/ai/complete": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/ai/summary": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody: { content: { "application/json": { "text": string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/analytics/blog": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/analytics/browsers": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/analytics/commerce": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/analytics/countries": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/analytics/devices": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/analytics/events": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/analytics/marketing": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/analytics/pages": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/analytics/referrers": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/analytics/sales": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/analytics/web": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/auth/impersonation/status": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/auth/impersonation/stop": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/cart": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/cart/add": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/cart/discount": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/cart/update": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/checkout/contact": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody: { content: { "application/json": { "email": string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/checkout/place": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/checkout/shipping": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody: { content: { "application/json": { "shipping_name": string; "shipping_address": string; "shipping_city": string; "shipping_state": string; "shipping_zip": string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/commerce/coupons": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/commerce/coupons/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/commerce/couriers": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/commerce/couriers/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/commerce/customers": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/commerce/customers/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/commerce/dashboard": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/commerce/delivery-routes": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/commerce/delivery-routes/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/commerce/digital-deliveries": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/commerce/digital-deliveries/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/commerce/gift-cards": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/commerce/gift-cards/stats": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/commerce/gift-cards/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/commerce/gift-cards/{id}/balance": {
    get?: never
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/commerce/license-keys": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/commerce/license-keys/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/commerce/orders": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/commerce/orders/export": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/commerce/orders/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/commerce/payment-stats": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/commerce/payment-trends": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/commerce/payments": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/commerce/payments/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/commerce/pos": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/commerce/print-devices": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/commerce/print-devices/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/commerce/product-categories": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/commerce/product-categories/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/commerce/product-manufacturers": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/commerce/product-manufacturers/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/commerce/products": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/commerce/products/reviews": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/commerce/products/reviews/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/commerce/products/units": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/commerce/products/units/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/commerce/products/variants": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/commerce/products/variants/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/commerce/products/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/commerce/products/{productId}/variants": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "productId": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/commerce/receipts": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/commerce/receipts/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/commerce/shipping-methods": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/commerce/shipping-methods/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/commerce/shipping-rates": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/commerce/shipping-rates/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/commerce/shipping-zones": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/commerce/shipping-zones/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/commerce/tax-rates": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/commerce/tax-rates/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/commerce/waitlist/products": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/commerce/waitlist/products/analytics": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/commerce/waitlist/products/quantity-distribution": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/commerce/waitlist/products/status": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/commerce/waitlist/products/time-series": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/commerce/waitlist/products/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/commerce/waitlist/restaurants": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/commerce/waitlist/restaurants/dashboard": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/commerce/waitlist/restaurants/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/contact": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/activity": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/analytics/marketing": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/analytics/sales": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/analytics/web": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/auth/me": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/authors": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/authors/{id}": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/billing": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/blog": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/blog/{slug}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "slug": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "slug": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "slug": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/buddy/chat": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/buddy/chat/clear": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/categories": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/categories/{id}": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/ci/repos/{owner}/{name}/runs": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "owner": string; "name": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/ci/repos/{owner}/{name}/runs/{runId}/jobs": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "owner": string; "name": string; "runId": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/ci/runner-history": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/ci/status": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/cloud": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/comments": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/comments/{id}": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/commerce/categories": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/commerce/categories/{id}": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/commerce/coupons": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/commerce/coupons/export": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/commerce/coupons/{id}": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/commerce/couriers": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/commerce/couriers/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/commerce/customer-choices": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/commerce/customers": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/commerce/customers/export": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/commerce/customers/{id}": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/commerce/delivery": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/commerce/delivery-routes": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/commerce/delivery-routes/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/commerce/digital-deliveries": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/commerce/digital-deliveries/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/commerce/discounts": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/commerce/discounts/{id}": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/commerce/gift-cards": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/commerce/gift-cards/export": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/commerce/gift-cards/{id}": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/commerce/gift-cards/{id}/balance": {
    get?: never
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/commerce/license-key-options": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/commerce/license-keys": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/commerce/license-keys/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/commerce/manufacturers": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/commerce/manufacturers/{id}": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/commerce/orders": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/commerce/orders/customers": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/commerce/orders/export": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/commerce/orders/{id}": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/commerce/payments": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/commerce/payments/export": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/commerce/payments/{id}/refund": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/commerce/pos": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/commerce/pos/checkout": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/commerce/pos/products": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/commerce/print-devices": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/commerce/print-devices/{id}": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/commerce/print-logs": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/commerce/print-logs/export": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/commerce/print-logs/{id}": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/commerce/product-choices": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/commerce/products": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/commerce/products/export": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/commerce/products/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/commerce/reviews": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/commerce/reviews/{id}": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/commerce/shipping-methods": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/commerce/shipping-methods/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/commerce/shipping-rates": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/commerce/shipping-rates/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/commerce/shipping-zones": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/commerce/shipping-zones/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/commerce/stats": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/commerce/taxes": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/commerce/taxes/{id}": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/commerce/taxes/{id}/default": {
    get?: never
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/commerce/units": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/commerce/units/{id}": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/commerce/units/{id}/default": {
    get?: never
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/commerce/upsells": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/commerce/upsells/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/commerce/variants": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/commerce/variants/{id}": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/commerce/waitlist-products": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/commerce/waitlist-products/{id}": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/commerce/waitlist-restaurants": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/commerce/waitlist-restaurants/{id}": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/content/overview": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/data/activity": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/data/subscribers": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/data/teams": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/data/users": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/deployments": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/deployments/avg-time": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/deployments/count": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/deployments/preview": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/deployments/recent": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/deployments/rollback": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/deployments/rollback/preview": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/deployments/script": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/deployments/terminal": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/deployments/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/dns": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/email/activity": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/email/captured": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/email/captured/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/email/inbox": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/email/inbox/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/email/inbox/{id}/attachments/{attachmentId}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string; "attachmentId": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/email/preferences": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/email/read": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/email/send": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody: { content: { "application/json": { "to": string; "subject": string; "body": string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/email/stats": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/email/unread": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/environment": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/event-metrics": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/files": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/files/directories": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/files/duplicates": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/files/favorite": {
    get?: never
    put: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/files/inspect": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/files/reprocess": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/files/tags": {
    get?: never
    put: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/files/transform": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/files/uploads": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/files/visibility": {
    get?: never
    put: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/health": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/home": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/insights": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/jobs": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/jobs/definitions": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/jobs/stats": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/jobs/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/jobs/{id}/retry": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/kanban/boards": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/kanban/boards/reorder": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/kanban/boards/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/kanban/cards": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/kanban/cards/reorder": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/kanban/cards/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/kanban/cards/{id}/assignees": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/kanban/cards/{id}/comments": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/kanban/cards/{id}/labels": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/kanban/columns": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/kanban/columns/reorder": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/kanban/columns/{id}": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/kanban/comments/{id}": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/kanban/labels": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/kanban/labels/{id}": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/kanban/users": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/library/components": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/library/dependencies": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/library/functions": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/library/packages": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/logs": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/mail-settings": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/mailboxes": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/markdown": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/marketing/abandoned-carts": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/marketing/abandoned-carts/campaign": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/marketing/campaigns": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/marketing/campaigns/{id}": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/marketing/campaigns/{id}/cancel": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/marketing/campaigns/{id}/schedule": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/marketing/campaigns/{id}/send": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/marketing/lists": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/marketing/lists/{id}": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/marketing/social-posts": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/marketing/social-posts/{id}": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/marketplace": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/marketplace/checkout": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/marketplace/install": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/marketplace/verify-license": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/models": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/models/{dashboardModel}/{id}/actions/{dashboardAction}": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "dashboardModel": string; "id": string; "dashboardAction": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/models/{slug}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "slug": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "slug": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/models/{slug}/export": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "slug": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/models/{slug}/options": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "slug": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/models/{slug}/uploads": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "slug": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/models/{slug}/{id}": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "slug": string; "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "slug": string; "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/models/{slug}/{id}/related": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "slug": string; "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/models/{slug}/{id}/save": {
    get?: never
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "slug": string; "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/monitoring/errors": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/monitoring/errors/group": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/monitoring/errors/ignore": {
    get?: never
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/monitoring/errors/resolve": {
    get?: never
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/monitoring/errors/stats": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/monitoring/errors/timeline": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/monitoring/errors/unresolve": {
    get?: never
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/monitoring/errors/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/notification-deliveries": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/notification-deliveries/history": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/notification-deliveries/overview": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/notification-deliveries/{id}/retry": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/onboarding/app": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/operations/audit": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/operations/audit/application": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/operations/changes": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/operations/changes/releases/{id}/decision": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/operations/incidents": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/operations/incidents/{id}": {
    get?: never
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/operations/migrations": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/operations/migrations/apply": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/operations/migrations/reconcile": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/operations/recovery": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/operations/recovery/destinations": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/operations/recovery/destinations/{id}/test": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/operations/recovery/points/{id}/protection": {
    get?: never
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/operations/recovery/points/{id}/restore": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/operations/recovery/points/{id}/verify": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/operations/recovery/policies": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/operations/recovery/policies/{id}/run": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/operations/recovery/retention": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/operations/scheduler": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/operations/scheduler/{name}": {
    get?: never
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "name": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/operations/scheduler/{name}/run": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "name": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/page-builder": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/page-builder/generate": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/page-builder/save": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/pages": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/pages/{id}": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/posts": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/posts/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/preferences": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/queries": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/queries/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/queue/batches": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/queue/batches/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/queue/batches/{id}/cancel": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/queue/dlq": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/queue/dlq/{id}/retry": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/queue/failed": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/queue/failed/{id}": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/queue/metrics": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/queue/pause": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/queue/quarantine": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/queue/quarantine/{jobName}": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "jobName": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/queue/resume": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/queue/retry-failed": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/queue/stats": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/queue/workers": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/rbac/permissions": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/rbac/permissions/{name}": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "name": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/rbac/roles": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/rbac/roles/{name}": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "name": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/rbac/roles/{name}/permissions": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "name": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "name": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/rbac/users": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/rbac/users/{id}/roles": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/realtime": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/releases": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/remote/commands": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/remote/run": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/remote/terminals": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/remote/terminals/{id}": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/remote/terminals/{id}/input": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/remote/terminals/{id}/resize": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/remote/terminals/{id}/stream": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/requests": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/search": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/search-engine": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/security/compliance": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/security/compliance/evidence": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/security/quarantine": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/security/quarantine/{id}": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/security/quarantine/{id}/restore": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/serverless": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/servers": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/servers/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/setup": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody: { content: { "application/json": { "name": string; "email": string; "password": string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/setup/validate": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/sidebar-order": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": { [key: string]: unknown } } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
      "503": { content: never }
    }
  }
    put: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody: { content: { "application/json": { "order": Record<string, unknown>; "scope": string } } }
    responses: {
      "200": { content: { "application/json": { [key: string]: unknown } } }
      "401": { content: never }
      "403": { content: never }
      "409": { content: never }
      "422": { content: never }
      "500": { content: never }
      "503": { content: never }
    }
  }
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/source/actions": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/source/commands": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/source/commands/run": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/stats": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/tags": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/tags/{id}": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/teams/{id}/invitations": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/teams/{id}/invitations/{invitationId}": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string; "invitationId": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/teams/{id}/invitations/{invitationId}/resend": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string; "invitationId": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/teams/{id}/members/{memberId}": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string; "memberId": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string; "memberId": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/teams/{id}/people": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/users/invitations": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/webhooks/deliveries/{id}/redeliver": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/webhooks/endpoints": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/webhooks/endpoints/{id}": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/dashboard/webhooks/endpoints/{id}/deliveries": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/webhooks/endpoints/{id}/rotate": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/webhooks/endpoints/{id}/test": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/dashboard/webhooks/events": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/data/activity": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/data/subscribers": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/data/teams": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/data/users": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/email/confirm": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/email/subscribe": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/email/unsubscribe": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/feedback/{token}": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "token": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/forms/{uuid}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "uuid": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/forms/{uuid}/drafts": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "uuid": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/forms/{uuid}/drafts/resume": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "uuid": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/forms/{uuid}/drafts/{token}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "uuid": string; "token": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/forms/{uuid}/submissions": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "uuid": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/forms/{uuid}/uploads": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "uuid": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/hello": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/marketing/campaigns": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/marketing/lists": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/marketing/social-posts": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/me": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "password"?: string; "code"?: string; "ceremony"?: string; "credential"?: Record<string, unknown> } } }
    responses: {
      "200": { content: { "application/json": { "deleted": boolean } } }
      "401": { content: never }
      "403": { content: never }
      "409": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/monitoring/errors": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/monitoring/errors/group": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/monitoring/errors/ignore": {
    get?: never
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/monitoring/errors/resolve": {
    get?: never
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/monitoring/errors/stats": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/monitoring/errors/timeline": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/monitoring/errors/unresolve": {
    get?: never
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/monitoring/errors/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/newsletter/webhooks/{provider}": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "provider": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/notifications/dashboard": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/notifications/email": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/notifications/history": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/notifications/sms": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/orders/offers/accept": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/orders/offers/decline": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/queries/dashboard": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/queries/frequent": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/queries/prune": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/queries/recent": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/queries/slow": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/queries/stats": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/queries/timeline": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/queries/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/reviews/submit": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/serverless": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/settings/mail": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/team-invitation-links/{token}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "token": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/team-invitations/{token}/accept": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "token": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/teams": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/teams/{id}": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/teams/{id}/invitations": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/teams/{id}/invitations/{invitationId}": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string; "invitationId": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/teams/{id}/invitations/{invitationId}/resend": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string; "invitationId": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/teams/{id}/leave": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/teams/{id}/members/{memberId}": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string; "memberId": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string; "memberId": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/api/teams/{id}/people": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/teams/{id}/switch": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/api/teams/{id}/transfer-ownership": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/auth/abilities": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/auth/magic-link": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody: { content: { "application/json": { "email": string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/auth/magic-link/consume": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody: { content: { "application/json": { "token": string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/auth/oauth/clients": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/auth/oauth/clients/{id}": {
    get?: never
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/auth/oauth/clients/{id}/disable": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/auth/oauth/clients/{id}/rotate-secret": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/auth/oauth/connections": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/auth/oauth/connections/{id}/disconnect": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/auth/passkeys": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/auth/passkeys/authentication": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/auth/passkeys/authentication/options": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/auth/passkeys/confirmation/options": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/auth/passkeys/registration": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/auth/passkeys/registration/options": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/auth/passkeys/{id}": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/auth/refresh": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/auth/token": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/auth/tokens": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/auth/tokens/{id}": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/cms/authors": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody: { content: { "application/json": { "name": string; "email": string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/cms/authors/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: { content: { "application/json": { "name"?: string; "email"?: string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/cms/categories": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/cms/categories/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/cms/comments": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/cms/comments/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/cms/dashboard": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/cms/files": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/cms/pages": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/cms/pages/{id}": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/cms/posts": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/cms/posts/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/cms/posts/{id}/views": {
    get?: never
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/cms/tags": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/cms/tags/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/confirm-password": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody: { content: { "application/json": { "password": string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/dashboard/activity": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/dashboard/buddy": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/dashboard/cms/authors": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/dashboard/cms/categories": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/dashboard/cms/comments": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/dashboard/cms/pages": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/dashboard/cms/posts": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/dashboard/cms/tags": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/dashboard/commerce/coupons": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/dashboard/commerce/customers": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/dashboard/commerce/delivery": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/dashboard/commerce/discounts": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/dashboard/commerce/gift-cards": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/dashboard/commerce/orders": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/dashboard/commerce/payments": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/dashboard/commerce/products": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/dashboard/commerce/reviews": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/dashboard/commerce/taxes": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/dashboard/commerce/upsells": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/dashboard/health": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/dashboard/home": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/dashboard/services": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/dashboard/settings": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/dashboard/stats": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/delivery/pings": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/delivery/routes/{id}/start": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/delivery/stops/{id}/complete": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/delivery/stops/{id}/fail": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/delivery/stops/{id}/start": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/deployments/": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/deployments/avg-time": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/deployments/count": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/deployments/preview": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/deployments/recent": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/deployments/script": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/deployments/terminal": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/disable-two-factor": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody: { content: { "application/json": { "password": string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/email/change/{token}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "token": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/email/verification-notification": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/enable-two-factor": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody: { content: { "application/json": { "code": string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/generate-authentication-options": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/generate-registration-options": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/generate-two-factor-secret": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/infrastructure/cloud": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/infrastructure/dns": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/infrastructure/environment": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/infrastructure/insights": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/infrastructure/logs": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/infrastructure/mailboxes": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/infrastructure/permissions": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/infrastructure/servers": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/jobs/": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/jobs/stats": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/jobs/{id}/retry": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/library/components": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/library/components/downloads": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/library/dependencies": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/library/downloads": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/library/functions": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/library/functions/downloads": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/library/packages": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/library/releases": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/library/releases/avg-time": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/library/releases/count": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/locale/{locale}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "locale": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/login": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody: { content: { "application/json": { "email": string; "password": string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/logout": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/logout-all": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/me": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/me/data-export": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "429": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/me/email": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/me/password": {
    get?: never
    put: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody: { content: { "application/json": { "current_password": string; "password": string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/me/sessions": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/me/sessions/{id}": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/me/social-accounts": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/me/social-accounts/{id}": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/me/teams": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/models/": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/models/subscriber-count": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/models/user-count": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/oauth/authorize": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/oauth/introspect": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/oauth/revoke": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/oauth/token": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/password/forgot": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody: { content: { "application/json": { "email": string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/password/reset": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody: { content: { "application/json": { "email": string; "token": string; "password": string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/password/verify-token": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/payments/cancel-subscription/{id}": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/payments/checkout/{id}": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/payments/create-invoice-subscription/{id}": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/payments/create-payment-intent/{id}": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/payments/create-setup-intent/{id}": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/payments/create-subscription/{id}": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/payments/default-payment-method/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/payments/delete-payment-method/{id}": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/payments/fetch-active-subscription/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/payments/fetch-customer/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/payments/fetch-product/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/payments/fetch-transaction-history/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/payments/fetch-user-subscriptions/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/payments/payment-method/{id}": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/payments/payment-methods/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/payments/set-default-payment-method/{id}": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/payments/store-transaction/{id}": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/payments/update-customer/{id}": {
    get?: never
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    trace?: never
  }
  "/payments/update-default-payment-method/{id}": {
    get?: never
    put: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/payments/update-subscription/{id}": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/payments/user-default-payment-method/{id}": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/queue/batches": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/queue/batches/{id}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/queue/batches/{id}/cancel": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/queue/dlq": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/queue/dlq/{id}/retry": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/queue/failed": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/queue/failed/{id}": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/queue/metrics": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/queue/pause": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/queue/quarantine": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/queue/quarantine/{jobName}": {
    get?: never
    put?: never
    post?: never
    delete: {
    parameters: {
      query?: never
      header?: never
      path: { "jobName": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/queue/resume": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/queue/retry-failed": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/queue/stats": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/queue/workers": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/queues/": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/realtime/stats": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/realtime/websockets": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/referrals": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/referrals/code": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/register": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody: { content: { "application/json": { "email": string; "password": string; "name": string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/releases/": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/releases/stats": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "403": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/robots.txt": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/sitemap.xml": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/two-factor": {
    get: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/two-factor/recovery-codes": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody: { content: { "application/json": { "code": string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/verify-authentication": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/verify-email/{id}/{token}": {
    get: {
    parameters: {
      query?: never
      header?: never
      path: { "id": string; "token": string }
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    put?: never
    post?: never
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/verify-registration": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "401": { content: never }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/verify-two-factor-login": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody: { content: { "application/json": { "challenge_token": string; "code": string } } }
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/webhooks/email/commshq": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/webhooks/email/mailgun": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/webhooks/email/postmark": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/webhooks/email/postshiba": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/webhooks/email/sendgrid": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/webhooks/email/ses": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
  "/webhooks/payments": {
    get?: never
    put?: never
    post: {
    parameters: {
      query?: never
      header?: never
      path?: never
      cookie?: never
    }
    requestBody?: never
    responses: {
      "200": { content: { "application/json": Record<string, unknown> } }
      "422": { content: never }
      "500": { content: never }
    }
  }
    delete?: never
    options?: never
    head?: never
    patch?: never
    trace?: never
  }
}

export interface components {
  schemas: {

  }
  requestSchemas: {

  }
}
