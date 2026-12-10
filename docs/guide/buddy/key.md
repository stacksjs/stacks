---
title: Key Command
description: "The buddy key:generate command generates and sets a cryptographically secure application key for your Stacks project, used for encryption and security purposes."
---
# Key Command

The `buddy key:generate` command generates and sets a cryptographically secure application key for your Stacks project, used for encryption and security purposes.

## Basic Usage

```bash
buddy key:generate
```

## Command Syntax

```bash
buddy key:generate [options]
```

### Options

| Option | Description |
|--------|-------------|
| `-p, --project [project]` | Target a specific project |
| `--verbose` | Enable verbose output |

## What It Does

The `key:generate` command:

1. **Generates** a cryptographically secure random key
2. **Validates** the key meets security requirements
3. **Updates** your `.env` file with the new `APP_KEY`
4. **Confirms** successful key generation

## Examples

### Generate Application Key

```bash
buddy key:generate
```

Output:

```
buddy key:generate

Random application key set.

Completed in 0.12s
```

### Generate with Verbose Output

```bash
buddy key:generate --verbose
```

### Generate for Specific Project

```bash
buddy key:generate -p my-project
```

## Environment File Update

The command automatically updates your `.env` file:

```bash
# Before
APP_KEY=

# After
APP_KEY=base64:xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

## When to Generate a New Key

### New Project Setup

Generate a key when setting up a new project:

```bash
panx buddy new my-project
cd my-project
buddy key:generate
```

### Security Incident

If the key was exposed, use your incident response procedure. While an old key is retained, the app can still accept values and links authenticated by it. Limit access during recovery and remove the old key as soon as the data and dependent services have been migrated.

### Key Rotation

Rotate the key in the env file the application uses:

```bash
buddy key:rotate
buddy key:rotate --env staging
buddy key:rotate --file .env.production
```

Run only the command for the environment being rotated. The command replaces `APP_KEY` and prepends the former key to `APP_PREVIOUS_KEYS` in one write. It uses the existing dotenv keypair when the file is encrypted and prints only the number of retained keys. For a deployment whose keys come from a secret manager, update both variables there as well.

Restart the processes that read and write encrypted data with the complete keyring. In the target runtime, with its database and new key configured, run:

```bash
buddy key:reencrypt --dry-run
buddy key:reencrypt
```

The command reports counts for encrypted model attributes, sealed TOTP secrets, and both outbound-webhook secrets. It rewrites only authenticated old-key ciphertext and leaves unreadable values in place for investigation. A run with remaining values exits unsuccessfully so an automated rotation cannot silently retire keys it still needs. The dry run lists pending values and makes no database changes.

Before removing previous keys, also account for queued encrypted jobs, signed links and sessions, restorable backups, and ciphertext held in app-defined stores outside the declared encrypted attributes. See [Encryption](/security/encryption#replacing-the-app-key).
## Key Format

The generated key follows this format:

```
base64:[32 random bytes encoded as base64]
```

Example:

```
APP_KEY=base64:Fd5VcGvY7JZO2h8jU3cR1QpZvN4bM9xK0wL6eT5fH8I=
```

## Security Considerations

### Keep Your Key Secret

- Never commit `.env` files to version control
- Use different keys for different environments
- Store production keys securely

### Environment-Specific Keys

Generate unique keys for each environment:

```bash
# Development
buddy key:generate  # Updates .env

# Staging
APP_ENV=staging buddy key:generate  # Updates .env.staging

# Production
APP_ENV=production buddy key:generate  # Updates .env.production
```

### Key Length

The generated key is:

- 32 bytes (256 bits) of random data
- Base64 encoded for storage
- Suitable for AES-256 encryption

## What the Key Is Used For

The application key is used for:

### Encryption

- Encrypting sensitive data in the database
- Securing cookies and session data
- Protecting API tokens

### Security Tokens

- CSRF token generation
- Password reset tokens
- Email verification links

### Sessions

- Signing session cookies
- Encrypting session data

## Troubleshooting

### Key Not Set Error

```
Error: Application key not set
```

**Solution**: Generate a key:

```bash
buddy key:generate
```

### Invalid Key Format

```
Error: Invalid application key format
```

**Solution**: Regenerate the key:

```bash
buddy key:generate
```

### Permission Denied

```
Error: Cannot write to .env file
```

**Solution**: Fix file permissions:

```bash
chmod 600 .env
```

### Key Already Exists

The command will overwrite existing keys. If you want to preserve the current key:

```bash
# Check current key
grep APP_KEY .env

# Only generate if empty
if [ -z "$(grep 'APP_KEY=' .env | cut -d'=' -f2)" ]; then
  buddy key:generate
fi
```

## Best Practices

### Secure Key Storage

For production environments:

1. Use environment variables instead of files
2. Use secrets management (AWS Secrets Manager, etc.)
3. Never log or display the key

### Different Keys Per Environment

```bash
# Development (.env)
APP_KEY=base64:devkey...

# Staging (.env.staging)
APP_KEY=base64:stagingkey...

# Production (.env.production)
APP_KEY=base64:prodkey...
```

### Backup Before Rotation

Keep a protected backup of the environment keyring and database under your normal recovery policy. Use `key:rotate` for existing applications so readable data survives the key change.

### CI/CD Configuration

In CI/CD, set the key as an environment variable:

```yaml
# GitHub Actions
env:
  APP_KEY: ${{ secrets.APP_KEY }}
```

```yaml
# Docker
environment:

  - APP_KEY=${APP_KEY}

```

## Related Commands

- [buddy env](/guide/buddy/intro) - Environment management
- [buddy deploy](/guide/buddy/deploy) - Deploy application
- [buddy generate](/guide/buddy/generate) - Code generation
