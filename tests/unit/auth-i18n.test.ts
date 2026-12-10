import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { resolve } from 'node:path'
import { addTranslations, setLocale } from '@stacksjs/i18n'
import { processDirectives } from '@stacksjs/stx'
import { describeAuthError } from '../../storage/framework/defaults/functions/auth'
import { AUTH_DEFAULT_MESSAGES, localizeAuthHref } from '../../storage/framework/defaults/functions/auth-i18n'

/**
 * Auth components read their strings from `auth.*` in the active locale's
 * translations (stacksjs/stacks#3661), falling back to English defaults when
 * the app has not provided overrides.
 */

const components = resolve('storage/framework/defaults/resources/components/Dashboard')

const DE_AUTH = {
  common: {
    emailLabel: 'E-Mail-Adresse',
    emailPlaceholder: 'name@beispiel.de',
    passwordLabel: 'Passwort',
    passwordPlaceholder: 'Passwort eingeben',
    showPassword: 'Passwort anzeigen',
    hidePassword: 'Passwort verbergen',
    backToSignIn: 'Zurück zur Anmeldung',
    signIn: 'Anmelden',
    signUp: 'Registrieren',
    tryAgain: 'Erneut versuchen',
    cancel: 'Abbrechen',
    done: 'Fertig',
  },
  strength: {
    ariaLabel: 'Passwortstärke',
    weak: 'Schwach',
    fair: 'Ausreichend',
    good: 'Gut',
    strong: 'Stark',
  },
  errors: {
    emailRequired: 'E-Mail ist erforderlich',
    emailInvalid: 'Bitte gib eine gültige E-Mail-Adresse ein',
    emailInvalidShort: 'Bitte gib eine gültige E-Mail ein',
    passwordRequired: 'Passwort ist erforderlich',
    passwordTooShort: 'Das Passwort muss mindestens {min} Zeichen lang sein',
    passwordsMismatch: 'Die Passwörter stimmen nicht überein',
    passwordsMustMatch: 'Beide Passwörter müssen übereinstimmen',
    nameRequired: 'Name ist erforderlich',
    termsRequired: 'Du musst den Bedingungen zustimmen',
    invalidCredentials: 'Ungültige Zugangsdaten',
    loginError: 'Bei der Anmeldung ist ein Fehler aufgetreten',
    twoFactorInvalidOrExpired: 'Ungültiger oder abgelaufener Anmeldeversuch. Bitte melde dich erneut an.',
    twoFactorVerifyError: 'Der Bestätigungscode konnte nicht geprüft werden',
    twoFactorCodeHint: 'Gib einen 6-stelligen Code oder einen Wiederherstellungscode ein',
    passkeyUnrecognised: 'Dieser Passkey wurde nicht erkannt.',
    passkeyFailed: 'Anmeldung mit Passkey fehlgeschlagen',
    signInExpired: 'Diese Anmeldung ist abgelaufen. Bitte versuche es erneut.',
    signInFailed: 'Die Anmeldung konnte nicht abgeschlossen werden.',
    registrationFailed: 'Registrierung fehlgeschlagen',
    registrationError: 'Bei der Registrierung ist ein Fehler aufgetreten',
    resetSendFailed: 'Link zum Zurücksetzen konnte nicht gesendet werden',
    resetVerifyFailed: 'Der Link konnte gerade nicht geprüft werden.',
    resetChangeFailed: 'Dein Passwort konnte nicht geändert werden',
    magicLinkInvalid: 'Dieser Anmeldelink ist ungültig.',
    magicLinkCodeInvalid: 'Ungültiger Bestätigungscode.',
    magicLinkVerifyFailed: 'Code konnte nicht geprüft werden.',
    tooManyRequests: 'Zu viele Versuche. Bitte warte kurz und versuche es erneut.',
  },
  signedOut: {
    idle: 'Du wurdest nach längerer Inaktivität abgemeldet. Melde dich erneut an.',
    lifetime: 'Deine Sitzung ist abgelaufen. Melde dich erneut an.',
  },
  socialError: {
    access_denied: 'Die Anmeldung wurde abgebrochen.',
    state_mismatch: 'Deine Anmeldesitzung ist abgelaufen.',
    invalid_provider: 'Dieser Anbieter ist nicht eingerichtet.',
    already_linked: 'Dieses externe Konto ist bereits mit einem anderen Konto verbunden.',
    unverified_email: 'Bitte bestätige zuerst deine E-Mail-Adresse beim Anbieter.',
    expired: 'Diese Anmeldung ist abgelaufen.',
    failed: 'Die Anmeldung über den Anbieter ist fehlgeschlagen.',
  },
  login: {
    title: 'Willkommen zurück',
    subtitle: 'Melde dich in deinem Konto an',
    rememberMe: 'Angemeldet bleiben',
    forgotPassword: 'Passwort vergessen?',
    submit: 'Anmelden',
    submitting: 'Anmeldung läuft…',
    passkey: 'Mit Passkey anmelden',
    noAccount: 'Noch kein Konto?',
    signUpLink: 'Registrieren',
  },
  register: {
    title: 'Konto erstellen',
    subtitle: 'Starte mit deinem kostenlosen Konto',
    nameLabel: 'Vollständiger Name',
    namePlaceholder: 'Erika Musterfrau',
    passwordPlaceholder: 'Mindestens {min} Zeichen',
    confirmPasswordLabel: 'Passwort bestätigen',
    confirmPasswordPlaceholder: 'Passwort wiederholen',
    agreePrefix: 'Ich stimme den',
    termsOfService: 'Nutzungsbedingungen',
    agreeAnd: 'und der',
    privacyPolicy: 'Datenschutzerklärung',
    submit: 'Konto erstellen',
    submitting: 'Konto wird erstellt...',
    haveAccount: 'Du hast bereits ein Konto?',
    signInLink: 'Anmelden',
  },
  forgotPassword: {
    title: 'Passwort vergessen?',
    subtitle: 'Gib deine E-Mail ein und wir senden dir einen Link zum Zurücksetzen',
    checkEmailTitle: 'Prüfe dein Postfach',
    sentPrefix: 'Wir haben einen Link zum Zurücksetzen gesendet an',
    noEmailHint: 'Keine E-Mail erhalten? Prüfe deinen Spam-Ordner oder',
    tryAgain: 'versuche es erneut',
    submit: 'Link senden',
    submitting: 'Wird gesendet...',
  },
  resetPassword: {
    title: 'Neues Passwort wählen',
    subtitle: 'Lege das Passwort für deine Anmeldung fest',
    checking: 'Link wird geprüft',
    invalidTitle: 'Dieser Link funktioniert nicht mehr',
    invalidBody: 'Links zum Zurücksetzen laufen ab und können nur einmal verwendet werden.',
    sendNewLink: 'Neuen Link senden',
    successTitle: 'Passwort geändert',
    successBody: 'Du kannst dich jetzt mit deinem neuen Passwort anmelden.',
    goToSignIn: 'Zur Anmeldung',
    newPasswordLabel: 'Neues Passwort',
    confirmPasswordLabel: 'Neues Passwort bestätigen',
    confirmPasswordPlaceholder: 'Neues Passwort wiederholen',
    submit: 'Passwort ändern',
    submitting: 'Wird gespeichert...',
  },
  twoFactor: {
    title: 'Zwei-Faktor-Authentifizierung',
    subtitle: 'Gib einen 6-stelligen Code aus deiner Authenticator-App oder einen Wiederherstellungscode ein.',
    codeLabel: 'Bestätigungs- oder Wiederherstellungscode',
    codePlaceholder: '123456 oder Wiederherstellungscode',
    submit: 'Bestätigen und anmelden',
    submitting: 'Wird geprüft…',
  },
  magicLink: {
    failedTitle: 'Problem mit dem Anmeldelink',
    workingTitle: 'Anmeldung läuft',
    workingBody: 'Einen Moment bitte.',
    readyTitle: 'Weiter zur Anmeldung',
    readyBody: 'Tippe unten, um dich mit deinem E-Mail-Link anzumelden.',
    continueButton: 'Weiter',
  },
  accessTokens: {
    title: 'Zugriffstoken',
    subtitle: 'Persönliche API-Zugangsdaten erstellen und widerrufen.',
    createButton: 'Token erstellen',
    totalTokens: 'Token gesamt',
    active: 'Aktiv',
    expired: 'Abgelaufen',
    personalTitle: 'Persönliche Zugriffstoken',
    personalSubtitle: 'Vorhandene Tokenwerte sind gehasht und können nicht erneut angezeigt werden.',
    refresh: 'Aktualisieren',
    loadingLabel: 'Zugriffstoken werden geladen',
    signInTitle: 'Zum Verwalten von Token anmelden',
    signInDescription: 'Persönliche Zugriffstoken gehören zu einem angemeldeten Konto.',
    emptyTitle: 'Keine Zugriffstoken',
    emptyDescription: 'Erstelle einen Token mit Berechtigungen für Integrationen.',
    colToken: 'Token',
    colScopes: 'Berechtigungen',
    colStatus: 'Status',
    colExpires: 'Läuft ab',
    createdPrefix: 'Erstellt am {date}',
    never: 'Nie',
    unknown: 'Unbekannt',
    revoke: 'Widerrufen',
    revoking: 'Wird widerrufen...',
    revokeAria: '{name} widerrufen',
    revokeConfirmTitle: 'Dieses Zugriffstoken widerrufen?',
    revokeConfirmDescription: 'Dieses Token verliert sofort den Zugriff auf die API.',
    revokeConfirmNamed: '{name} verliert sofort den Zugriff auf die API.',
    tokenCreated: 'Token erstellt. Kopiere es jetzt, da es nicht erneut angezeigt wird.',
    tokenRevoked: 'Zugriffstoken widerrufen.',
    verifyAccountFailed: 'Das angemeldete Konto konnte nicht geprüft werden.',
    loadFailed: 'Zugriffstoken konnten nicht geladen werden.',
    createFailed: 'Das Zugriffstoken konnte nicht erstellt werden.',
    revokeFailed: 'Das Zugriffstoken konnte nicht widerrufen werden.',
  },
  accessTokenCreate: {
    title: 'Zugriffstoken erstellen',
    description: 'Vergib nur die Berechtigungen, die diese Integration benötigt.',
    newTokenLabel: 'Neues Token',
    newTokenAriaLabel: 'Neues Zugriffstoken',
    tokenNameLabel: 'Token-Name',
    tokenNamePlaceholder: 'CI-Bereitstellung',
    expiresAfterLabel: 'Gültig für',
    expiry1Hour: '1 Stunde',
    expiry1Day: '1 Tag',
    expiry7Days: '7 Tage',
    expiry30Days: '30 Tage',
    scopesLegend: 'Berechtigungen',
    scopeRead: 'Anwendungsressourcen lesen',
    scopeWrite: 'Ressourcen erstellen und aktualisieren',
    scopeDelete: 'Anwendungsressourcen löschen',
    scopeDeploy: 'Bereitstellungen ausführen',
    scopeAdmin: 'Administrative Aktionen ausführen',
    nameRequired: 'Gib einen Namen für dieses Token ein.',
    scopeRequired: 'Wähle mindestens eine Berechtigung aus.',
    clipboardUnavailable: 'Zwischenablage nicht verfügbar. Kopiere das Token manuell.',
    copied: 'Kopiert',
    copyToken: 'Token kopieren',
    creating: 'Wird erstellt...',
    createToken: 'Token erstellen',
    closeUncopiedTitle: 'Ohne Kopieren schließen?',
    closeUncopiedDescription: 'Dieses persönliche Zugriffstoken wird nach dem Schließen nicht erneut angezeigt.',
    closeAnyway: 'Trotzdem schließen',
  },
}

async function renderMarkup(markup: string): Promise<string> {
  const page = resolve(components, 'auth-i18n-test.stx')
  const html = await processDirectives(
    `<html><body><main>${markup}</main></body></html>`,
    {},
    page,
    { componentsDir: components, root: resolve('.'), buildMode: 'serve', debug: false } as never,
    new Set(),
  )
  return html.slice(html.indexOf('<main'), html.indexOf('</main>')).replace(/<script\b[\s\S]*?<\/script>/g, '')
}

beforeAll(() => {
  addTranslations('de', { auth: DE_AUTH })
})

afterAll(() => {
  setLocale('en')
})

describe('auth components i18n (stacksjs/stacks#3661)', () => {
  it('renders LoginDashboard in German with localized links and no English defaults', async () => {
    setLocale('de')
    const html = await renderMarkup('<LoginDashboard registration-disabled="false" passkeys="true"></LoginDashboard>')

    expect(html).toContain('Willkommen zurück')
    expect(html).toContain('Melde dich in deinem Konto an')
    expect(html).toContain('E-Mail-Adresse')
    expect(html).toContain('name@beispiel.de')
    expect(html).toContain('Passwort')
    expect(html).toContain('Passwort eingeben')
    expect(html).toContain('Angemeldet bleiben')
    expect(html).toContain('Passwort vergessen?')
    expect(html).toContain('Mit Passkey anmelden')
    expect(html).toContain('Noch kein Konto?')
    expect(html).toContain('href="/de/forgot-password"')
    expect(html).toContain('href="/de/register"')

    for (const english of [
      AUTH_DEFAULT_MESSAGES.login.title,
      AUTH_DEFAULT_MESSAGES.login.subtitle,
      AUTH_DEFAULT_MESSAGES.common.emailLabel,
      AUTH_DEFAULT_MESSAGES.common.emailPlaceholder,
      AUTH_DEFAULT_MESSAGES.common.passwordPlaceholder,
      AUTH_DEFAULT_MESSAGES.login.rememberMe,
      AUTH_DEFAULT_MESSAGES.login.forgotPassword,
      AUTH_DEFAULT_MESSAGES.login.passkey,
      AUTH_DEFAULT_MESSAGES.login.noAccount,
      AUTH_DEFAULT_MESSAGES.common.showPassword,
      AUTH_DEFAULT_MESSAGES.common.hidePassword,
    ]) {
      expect(html).not.toContain(english)
    }
  }, 60_000)

  it('renders RegisterDashboard in German with localized relative legal links and preserves external URLs', async () => {
    setLocale('de')
    const html = await renderMarkup('<RegisterDashboard terms-url="/legal/terms" privacy-url="https://acme.test/privacy"></RegisterDashboard>')

    expect(html).toContain('Konto erstellen')
    expect(html).toContain('Vollständiger Name')
    expect(html).toContain('Erika Musterfrau')
    expect(html).toContain('Passwort bestätigen')
    expect(html).toContain('Nutzungsbedingungen')
    expect(html).toContain('Datenschutzerklärung')
    expect(html).toContain('href="/de/login"')
    expect(html).toContain('href="/de/legal/terms"')
    expect(html).toContain('href="https://acme.test/privacy"')
    expect(html).toContain('aria-label="Passwortstärke"')
    // The password policy's minimum, filled into the translation (stacksjs/stacks#3604).
    expect(html).toContain('placeholder="Mindestens 8 Zeichen"')
    expect(html).not.toContain('{min}')

    for (const english of [
      AUTH_DEFAULT_MESSAGES.register.title,
      AUTH_DEFAULT_MESSAGES.register.subtitle,
      AUTH_DEFAULT_MESSAGES.register.nameLabel,
      AUTH_DEFAULT_MESSAGES.register.termsOfService,
      AUTH_DEFAULT_MESSAGES.register.privacyPolicy,
      AUTH_DEFAULT_MESSAGES.strength.ariaLabel,
    ]) {
      expect(html).not.toContain(english)
    }
  }, 60_000)

  it('renders ForgotPasswordDashboard and ResetPasswordDashboard in German with localized links', async () => {
    setLocale('de')
    const forgotHtml = await renderMarkup('<ForgotPasswordDashboard></ForgotPasswordDashboard>')
    expect(forgotHtml).toContain('Passwort vergessen?')
    expect(forgotHtml).toContain('Link senden')
    expect(forgotHtml).toContain('Zurück zur Anmeldung')
    expect(forgotHtml).toContain('href="/de/login"')
    expect(forgotHtml).not.toContain(AUTH_DEFAULT_MESSAGES.forgotPassword.title)
    expect(forgotHtml).not.toContain(AUTH_DEFAULT_MESSAGES.forgotPassword.submit)
    expect(forgotHtml).not.toContain(AUTH_DEFAULT_MESSAGES.common.backToSignIn)

    const resetHtml = await renderMarkup('<ResetPasswordDashboard></ResetPasswordDashboard>')
    expect(resetHtml).toContain('Neues Passwort wählen')
    expect(resetHtml).toContain('Link wird geprüft')
    expect(resetHtml).toContain('Dieser Link funktioniert nicht mehr')
    expect(resetHtml).toContain('Passwort geändert')
    expect(resetHtml).toContain('placeholder="Mindestens 8 Zeichen"')
    expect(resetHtml).not.toContain('{min}')
    expect(resetHtml).toContain('/de/forgot-password')
    expect(resetHtml).toContain('href="/de/login"')
    expect(resetHtml).not.toContain('href="/login"')
    expect(resetHtml).not.toContain(AUTH_DEFAULT_MESSAGES.resetPassword.title)
    expect(resetHtml).not.toContain(AUTH_DEFAULT_MESSAGES.resetPassword.invalidTitle)
    expect(resetHtml).not.toContain(AUTH_DEFAULT_MESSAGES.resetPassword.successTitle)
  }, 60_000)

  it('renders TwoFactorLogin, MagicLink, AccessTokens and AccessTokenCreateDialog in German', async () => {
    setLocale('de')
    const twoFactorHtml = await renderMarkup('<TwoFactorLogin></TwoFactorLogin>')
    expect(twoFactorHtml).toContain('Zwei-Faktor-Authentifizierung')
    expect(twoFactorHtml).toContain('Bestätigen und anmelden')
    expect(twoFactorHtml).not.toContain(AUTH_DEFAULT_MESSAGES.twoFactor.title)

    const magicHtml = await renderMarkup('<MagicLink></MagicLink>')
    expect(magicHtml).toContain('Problem mit dem Anmeldelink')
    expect(magicHtml).toContain('Weiter zur Anmeldung')
    expect(magicHtml).toContain('href="/de/login"')
    expect(magicHtml).not.toContain(AUTH_DEFAULT_MESSAGES.magicLink.failedTitle)
    expect(magicHtml).not.toContain(AUTH_DEFAULT_MESSAGES.magicLink.readyTitle)

    const tokensHtml = await renderMarkup('<AccessTokens></AccessTokens>')
    expect(tokensHtml).toContain('Persönliche Zugriffstoken')
    expect(tokensHtml).toContain('Token erstellen')
    expect(tokensHtml).toContain('/de/login?redirect=/access-tokens')
    expect(tokensHtml).not.toContain('"/login?redirect=/access-tokens"')
    expect(tokensHtml).not.toContain(AUTH_DEFAULT_MESSAGES.accessTokens.personalTitle)

    const dialogHtml = await renderMarkup('<AccessTokenCreateDialog></AccessTokenCreateDialog>')
    expect(dialogHtml).toContain('Zugriffstoken erstellen')
    expect(dialogHtml).toContain('Token-Name')
    expect(dialogHtml).not.toContain(AUTH_DEFAULT_MESSAGES.accessTokenCreate.title)
  }, 60_000)

  it('translates canonical server errors in describeAuthError and keeps English fallback without overrides', () => {
    expect(describeAuthError({ message: 'Invalid credentials' }, 'Fallback', DE_AUTH)).toBe('Ungültige Zugangsdaten')
    expect(describeAuthError({ error: 'Too many requests' }, 'Fallback', DE_AUTH)).toBe('Zu viele Versuche. Bitte warte kurz und versuche es erneut.')
    expect(describeAuthError(undefined, 'Ungültige Zugangsdaten', DE_AUTH)).toBe('Ungültige Zugangsdaten')
    expect(describeAuthError({ message: 'Invalid credentials' }, 'Fallback')).toBe('Invalid credentials')
  })

  it('prefixes only site-relative links in localizeAuthHref', () => {
    expect(localizeAuthHref('/login', '/de')).toBe('/de/login')
    expect(localizeAuthHref('/login?redirect=/dashboard', '/de')).toBe('/de/login?redirect=/dashboard')
    expect(localizeAuthHref('/de/login', '/de')).toBe('/de/login')
    expect(localizeAuthHref('https://example.com/terms', '/de')).toBe('https://example.com/terms')
    expect(localizeAuthHref('/login', '')).toBe('/login')
  })

  it('falls back to exact English defaults when no auth.* translations are registered for a locale', async () => {
    setLocale('en')
    const html = await renderMarkup('<LoginDashboard registration-disabled="false" passkeys="true"></LoginDashboard>')
    expect(html).toContain(AUTH_DEFAULT_MESSAGES.login.title)
    expect(html).toContain(AUTH_DEFAULT_MESSAGES.common.emailLabel)
    expect(html).toContain(AUTH_DEFAULT_MESSAGES.login.passkey)
    expect(html).toContain('href="/forgot-password"')
    expect(html).toContain('href="/register"')
  }, 60_000)
})
