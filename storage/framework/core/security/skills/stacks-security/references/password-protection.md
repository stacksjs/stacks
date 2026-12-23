# Password Protected Environments

`APP_ACCESS_PASSWORD` in an environment's env file puts a password in front of everything that
deployment serves, production included. Set it with `buddy protect <environment>`, never by hand in
plain text; `buddy protect:link <environment>` prints an expiring link past it.

- The gate is `@stacksjs/router/password-protection`. The API's request handler and all four page
  servers run it before anything else. A new server entrypoint must call `passwordProtection()` in its
  request hook and wrap its response hook in `withPasswordProtection()`.
- A server-to-server call to the app's own API sends `accessHeaders()`, or it is refused.
- `security.passwordProtection.required` (`true` or environment names) fails closed: no usable
  password means 503 for every request, and the deploy is refused.
- It is not authentication. Routes keep their own `auth` middleware behind it.
- Settings, what stays reachable and the WebSocket recipe: `docs/security/password-protection.md`.
