/**
 * `dsh-lan-link` — browser half.
 *
 * ## What this module is
 *
 * The settings page for the LAN gateway: the interface it binds, the port a
 * phone opens, and the allow list that decides who may reach it. It fills the
 * shell's two seats at once — `sidebar.panellist` for the row in the left
 * column and `main` for the page body once that row is selected — so the page
 * needs no session and works while nothing is open.
 *
 * ## Where the values live
 *
 * Not in this module and not in a file of its own: saving writes the profile
 * row through the host's config editor, so the value the page shows is the
 * value the profile patch holds. That edit restarts the plugin row (the host
 * explains why in `src/routes.ts`), which is why saving answers `202`, and the
 * page then polls `/state` until the new values appear or an error is recorded.
 *
 * ## Shape of the page
 *
 * One column: status first (what is actually listening right now), then the
 * form, then the action row. Splitting status from settings matters here — the
 * interesting failure is not a rejected value but a listener that could not
 * bind, and the page has to show that next to the configuration that caused it.
 *
 * Nothing but `react` is imported: the page cannot break when an internal
 * client package moves, and it inherits light/dark/skin themes through the
 * `--dsw-alias-*` tokens in {@link PANEL_CSS}.
 *
 * @module dsh-lan-link/client
 */

import { en, zh } from './locale.js'

/** Locale namespace owned by this page. */
const NS = 'dsh-lan-link'

/** URL prefix served by the host half (kept in sync with `routes.ts`). */
const API = '/dsh-lan-link'

/** The one panel id shared by the sidebar row and the `main` occupant. */
const PANEL_ID = 'lan-link'

/** Position among the shell's global panel rows. */
const PANEL_ORDER = 40

/** How often the page re-reads the host's status while it is mounted. */
const POLL_MS = 2500

/** The lazy-CJS factory hands `require` to this module as a parameter. */
declare const require: (id: string) => unknown

/** The slice of React used here (declared structurally: React is the page's). */
interface ReactLike {
  createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): unknown
  Fragment: unknown
  useState<T>(initial: T | (() => T)): [T, (next: T | ((current: T) => T)) => void]
  useEffect(effect: () => void | (() => void), deps?: readonly unknown[]): void
  useCallback<T>(callback: T, deps: readonly unknown[]): T
  useMemo<T>(factory: () => T, deps: readonly unknown[]): T
  useRef<T>(initial: T): { current: T }
}

/** What a panel slot hands its occupant for the icon seat. */
interface PanelIconProps {
  /** Requested square edge in pixels. */
  size: number
  /** Whether this panel is the one selected in the main column. */
  active: boolean
}

/** The client services this half needs. */
interface ClientContext {
  effect(factory: () => (() => void) | void, label?: string): unknown
  locale: {
    register(ns: string, dictionaries: Record<string, Record<string, string>>): () => void
    bind(ns: string): (key: string) => string
  }
  slots: {
    inject(name: string, register: () => () => void): () => void
    register(options: Record<string, unknown>, component: unknown): () => void
  }
}

/** The gateway settings the form edits. */
interface GatewayConfig {
  enabled: boolean
  listenHost: string
  listenPort: number
  allowCidrs: string[]
  allowLoopback: boolean
  injectHostClaim: boolean
  verifySeam: boolean
  basicAuth: boolean
}

/** The `/state` payload, mirroring the host's `LanLinkSnapshot`. */
interface Snapshot {
  profile: { name?: string; dir?: string }
  file: string
  displayFile: string
  upstreamPort?: number
  links: { loopback?: string; lan: Array<{ iface: string; url: string }> }
  gateway: {
    configured: boolean
    listening: boolean
    boundPort?: number
    upstreamPort?: number
    sessionMinted?: boolean
    urls: string[]
    notes: string[]
    error?: string
  }
  config: {
    writeFile: boolean
    fileName: string
    fileNameIsExplicit: boolean
    intervalMs: number
    gateway: GatewayConfig
  }
  writtenAt?: string
  editable: boolean
  readOnlyReason?: 'no-entry' | 'no-editor'
  saveError?: string
}

/** The editable form state; every value is a string so typing never fights it. */
interface Draft {
  writeFile: boolean
  enabled: boolean
  listenHost: string
  listenPort: string
  allowLoopback: boolean
  allowCidrs: string
}

/** One rejected field from the host. */
interface FieldIssue {
  field: string
  message: string
}

const react = require('react') as ReactLike
/** `createElement`, named so the tree below reads like markup. */
const h = react.createElement

/** Fill `{name}` placeholders in a locale string. */
function format(template: string, values: Record<string, string>): string {
  return template.replace(/\{([a-z][a-z0-9]*)\}/gi, (match, key: string) => values[key] ?? match)
}

/** Split a textarea into trimmed, non-empty lines. */
function lines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '')
}

/** The form state for one payload. */
function draftOf(snapshot: Snapshot | undefined): Draft | undefined {
  if (snapshot === undefined) return undefined
  const gateway = snapshot.config.gateway
  return {
    writeFile: snapshot.config.writeFile,
    enabled: gateway.enabled,
    listenHost: gateway.listenHost,
    listenPort: String(gateway.listenPort),
    allowLoopback: gateway.allowLoopback,
    allowCidrs: gateway.allowCidrs.join('\n'),
  }
}

/** Whether a draft differs from the running configuration. */
function isDirty(draft: Draft | undefined, snapshot: Snapshot | undefined): boolean {
  if (draft === undefined || snapshot === undefined) return false
  const gateway = snapshot.config.gateway
  return (
    draft.writeFile !== snapshot.config.writeFile ||
    draft.enabled !== gateway.enabled ||
    draft.listenHost !== gateway.listenHost ||
    draft.listenPort !== String(gateway.listenPort) ||
    draft.allowLoopback !== gateway.allowLoopback ||
    lines(draft.allowCidrs).join(',') !== gateway.allowCidrs.join(',')
  )
}

/** Client-side validation, mirroring the host's rules closely enough to help. */
function validate(draft: Draft, t: (key: string) => string): Record<string, string> {
  const issues: Record<string, string> = {}
  const port = Number(draft.listenPort)
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) issues.listenPort = t('invalidPort')
  if (draft.listenHost.trim() === '' || /[\s/\\]/.test(draft.listenHost)) issues.listenHost = t('invalidHost')
  for (const range of lines(draft.allowCidrs)) {
    if (!/^\d{1,3}(\.\d{1,3}){3}(\/\d{1,2})?$/.test(range)) {
      issues.allowCidrs = format(t('invalidCidr'), { value: range })
      break
    }
    const octets = (range.split('/')[0] ?? '').split('.').map(Number)
    if (octets.some((octet) => octet > 255)) {
      issues.allowCidrs = format(t('invalidCidr'), { value: range })
      break
    }
  }
  return issues
}

/** Read a JSON response, tolerating an HTML error page. */
async function readJson(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text()
  try {
    return JSON.parse(text) as Record<string, unknown>
  } catch {
    return { ok: false, error: { code: `http-${String(response.status)}`, message: text.slice(0, 300) } }
  }
}

/** Extract a human message from one error envelope. */
function errorMessage(body: Record<string, unknown>, fallback: string): string {
  const field = body.error
  if (field === null || typeof field !== 'object') return fallback
  const detail = field as { message?: unknown; issues?: unknown }
  const issues = Array.isArray(detail.issues) ? (detail.issues as FieldIssue[]) : []
  if (issues.length > 0) return issues.map((issue) => issue.message).join('; ')
  return typeof detail.message === 'string' && detail.message !== '' ? detail.message : fallback
}

/**
 * The page stylesheet.
 *
 * One scoped block: hover, focus and `:disabled` states cannot be expressed
 * inline, and every global page is judged against the shell's own. Every colour
 * comes from a `--dsw-*` token, so a light, dark or skin theme repaints the page
 * without touching it.
 */
export const PANEL_CSS = `
.ll-root {
  --ll-gutter: clamp(24px, 4vw, 48px);
  --ll-content: 960px;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  width: 100%;
  min-width: 0;
  height: 100%;
  min-height: 0;
  overflow: hidden;
  background: var(--dsw-alias-bg-base);
  color: var(--dsw-alias-label-primary);
  font-size: 14px;
  line-height: 1.6;
}
.ll-root *, .ll-root *:before, .ll-root *:after { box-sizing: border-box; }
.ll-root button, .ll-root input, .ll-root textarea { font-family: inherit; }
.ll-scroll { flex: 1 1 auto; min-height: 0; overflow: auto; scrollbar-gutter: stable; }
.ll-content { width: 100%; max-width: var(--ll-content); margin: 0 auto; padding: 0 var(--ll-gutter) 40px; }
.ll-head { padding-top: 28px; margin-bottom: 18px; }
[data-platform='darwin'] .ll-head { padding-top: calc(28px + var(--dsh-frame-top-clearance, 0px)); }
.ll-title { margin: 0; font-size: 20px; font-weight: 500; line-height: 28px; }
.ll-subtitle { max-width: 680px; margin: 4px 0 0; font-size: 13px; line-height: 20px; color: var(--dsw-alias-label-tertiary); }
.ll-section { margin-top: 24px; }
.ll-section-head { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; margin-bottom: 10px; }
.ll-section-title { margin: 0; font-size: 13px; font-weight: 600; line-height: 20px; color: var(--dsw-alias-label-secondary); }
.ll-section-meta { font-size: 12px; line-height: 20px; color: var(--dsw-alias-label-caption); }
.ll-card { padding: 14px 16px; border-radius: 12px; background: var(--dsw-alias-bg-module-platform); }
.ll-rows { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(220px, 100%), 1fr)); gap: 8px 20px; margin: 0; }
.ll-row { display: flex; gap: 8px; min-width: 0; }
.ll-row dt { flex: none; color: var(--dsw-alias-label-tertiary); }
.ll-row dd { margin: 0; min-width: 0; overflow-wrap: anywhere; }
.ll-row dd code { font-size: 12px; }
.ll-badge { display: inline-flex; align-items: center; gap: 6px; padding: 0 8px; height: 20px; border-radius: 10px; font-size: 12px; line-height: 20px; background: var(--dsw-alias-bg-layer-4); color: var(--dsw-alias-label-secondary); }
.ll-badge[data-tone='ok'] { color: var(--dsw-alias-state-success-primary); }
.ll-badge[data-tone='warn'] { color: var(--dsw-alias-state-warn-label); }
.ll-badge[data-tone='error'] { color: var(--dsw-alias-state-error-primary); }
.ll-links { display: grid; gap: 6px; margin: 10px 0 0; padding: 0; list-style: none; }
.ll-link { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 8px; }
.ll-link code { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; }
.ll-form { display: grid; gap: 16px; }
.ll-field { display: grid; gap: 6px; }
.ll-field-head { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
.ll-label { font-size: 13px; color: var(--dsw-alias-label-primary); }
.ll-hint { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
.ll-error { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-state-error-primary); }
.ll-input, .ll-textarea {
  width: 100%;
  border: .5px solid var(--dsw-alias-border-l4);
  border-radius: 8px;
  background: var(--dsw-alias-bg-layer-3);
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  line-height: 20px;
  padding: 6px 10px;
}
.ll-textarea { min-height: 88px; resize: vertical; font-family: var(--dsh-font-family-code, Menlo, Consolas, monospace); }
.ll-input:focus-visible, .ll-textarea:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
  outline-offset: 1px;
}
.ll-toggle { display: flex; align-items: center; gap: 10px; font-size: 13px; }
.ll-switch {
  position: relative;
  flex: none;
  width: 36px;
  height: 20px;
  padding: 2px;
  border: 0;
  border-radius: 999px;
  background: var(--dsw-alias-border-l3);
  cursor: pointer;
}
.ll-switch[aria-checked='true'] { background: var(--dsw-alias-brand-primary); }
.ll-switch:disabled { opacity: .5; cursor: default; }
.ll-switch-thumb { display: block; width: 16px; height: 16px; border-radius: 50%; background: var(--dsw-alias-label-primary-foreground); transition: transform .12s ease; }
.ll-switch[aria-checked='false'] .ll-switch-thumb { background: var(--dsw-alias-switch-thumb); }
.ll-switch[aria-checked='true'] .ll-switch-thumb { transform: translateX(16px); }
.ll-switch:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
.ll-actions { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; margin-top: 20px; }
.ll-status { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: var(--dsw-alias-label-tertiary); }
.ll-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--dsw-alias-label-caption); }
.ll-dot[data-dirty='true'] { background: var(--dsw-alias-state-warn-primary); }
.ll-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 32px;
  padding: 0 14px;
  border: 0;
  border-radius: 16px;
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font-size: 13px;
  line-height: 20px;
  cursor: pointer;
}
.ll-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
.ll-btn:disabled { opacity: .4; cursor: not-allowed; }
.ll-btn--primary { background: var(--dsw-alias-button-primary-fill); color: var(--dsw-alias-label-primary-foreground); }
.ll-btn--primary:hover:not(:disabled) { background: var(--dsw-alias-button-primary-hover); }
.ll-btn--sm { height: 24px; padding: 0 10px; border-radius: 8px; font-size: 12px; }
.ll-btn--outline { box-shadow: inset 0 0 0 .5px var(--dsw-alias-border-l3); }
.ll-btn:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }
.ll-banner { display: flex; gap: 8px; margin: 0 0 16px; padding: 10px 12px; border-radius: 12px; font-size: 13px; line-height: 20px; }
.ll-banner--error { background: var(--dsw-alias-interactive-bg-hover-danger); color: var(--dsw-alias-state-error-primary); }
.ll-banner--warn { background: var(--dsw-alias-state-warn-tertiary); color: var(--dsw-alias-state-warn-label); }
.ll-banner-text { flex: 1 1 auto; min-width: 0; overflow-wrap: anywhere; }
.ll-notes { margin: 10px 0 0; padding-left: 18px; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-tertiary); }
`

/** The small switch control the shell uses (36×20, `role="switch"`). */
function Switch(props: {
  checked: boolean
  label: string
  disabled?: boolean
  onChange: (next: boolean) => void
}): unknown {
  return h(
    'button',
    {
      type: 'button',
      className: 'll-switch',
      role: 'switch',
      'aria-checked': props.checked ? 'true' : 'false',
      'aria-label': props.label,
      disabled: props.disabled === true,
      onClick: () => props.onChange(!props.checked),
    },
    h('span', { className: 'll-switch-thumb' }),
  )
}

/** A copy-to-clipboard button that degrades to a notification. */
function CopyButton(props: {
  value: string
  t: (key: string) => string
  onCopied: (message: string) => void
}): unknown {
  return h(
    'button',
    {
      type: 'button',
      className: 'll-btn ll-btn--sm ll-btn--outline',
      onClick: () => {
        const clipboard = (globalThis as { navigator?: { clipboard?: { writeText(text: string): Promise<void> } } })
          .navigator?.clipboard
        if (clipboard === undefined) {
          props.onCopied(props.t('copyFailed'))
          return
        }
        clipboard.writeText(props.value).then(
          () => props.onCopied(props.t('copied')),
          () => props.onCopied(props.t('copyFailed')),
        )
      },
    },
    props.t('copy'),
  )
}

/** One labelled form field. */
function Field(props: { id: string; label: string; hint?: string; error?: string; children: unknown }): unknown {
  return h(
    'div',
    { className: 'll-field' },
    h('div', { className: 'll-field-head' }, h('label', { className: 'll-label', htmlFor: props.id }, props.label)),
    props.children,
    props.hint === undefined ? null : h('p', { className: 'll-hint', id: `${props.id}-hint` }, props.hint),
    props.error === undefined ? null : h('p', { className: 'll-error', role: 'alert' }, props.error),
  )
}

/** Replace the launch token in a URL with a fixed mask, keeping the rest readable. */
function maskedUrl(url: string): string {
  return url.replace(/([?&]token=)[^&]*/i, (_, prefix: string) => `${prefix}${'•'.repeat(8)}`)
}

/** The status block: what is listening right now. */
function StatusSection(props: {
  snapshot: Snapshot
  t: (key: string) => string
  onCopied: (message: string) => void
  revealed: boolean
  onToggleReveal: () => void
}): unknown {
  const { snapshot, t } = props
  const gateway = snapshot.gateway
  const tone =
    gateway.error !== undefined ? 'error' : gateway.listening ? 'ok' : gateway.configured ? 'warn' : undefined
  const gatewayLabel =
    gateway.error !== undefined
      ? t('gatewayOff')
      : gateway.listening
        ? t('gatewayOn')
        : gateway.configured
          ? t('gatewayOff')
          : t('gatewayDisabled')
  const links: Array<{ key: string; label: string; url: string }> = []
  if (snapshot.links.loopback !== undefined)
    links.push({ key: 'loopback', label: '127.0.0.1', url: snapshot.links.loopback })
  for (const entry of snapshot.links.lan) links.push({ key: entry.iface, label: entry.iface, url: entry.url })
  for (const url of gateway.urls) links.push({ key: `gw-${url}`, label: 'gateway', url })

  return h(
    'section',
    { className: 'll-section' },
    h(
      'div',
      { className: 'll-section-head' },
      h('h2', { className: 'll-section-title' }, t('statusTitle')),
      h('span', { className: 'll-badge', 'data-tone': tone }, gatewayLabel),
    ),
    h(
      'div',
      { className: 'll-card' },
      h(
        'dl',
        { className: 'll-rows' },
        h(
          'div',
          { className: 'll-row' },
          h('dt', null, t('upstream')),
          h('dd', null, snapshot.upstreamPort === undefined ? '—' : String(snapshot.upstreamPort)),
        ),
        h(
          'div',
          { className: 'll-row' },
          h('dt', null, t('boundPort')),
          h('dd', null, gateway.boundPort === undefined ? '—' : String(gateway.boundPort)),
        ),
        h(
          'div',
          { className: 'll-row' },
          h('dt', null, t('sessionMinted')),
          h(
            'dd',
            null,
            h(
              'span',
              {
                className: 'll-badge',
                'data-tone': gateway.sessionMinted === undefined ? undefined : gateway.sessionMinted ? 'ok' : 'warn',
              },
              gateway.sessionMinted === true ? t('sessionMinted') : t('sessionPending'),
            ),
          ),
        ),
        h(
          'div',
          { className: 'll-row' },
          h('dt', null, t('profileLabel')),
          h('dd', null, snapshot.profile.name ?? '—'),
        ),
        h(
          'div',
          { className: 'll-row' },
          h('dt', null, t('fileLabel')),
          h(
            'dd',
            null,
            snapshot.config.writeFile ? h('code', { title: snapshot.file }, snapshot.displayFile) : t('fileOff'),
          ),
        ),
        snapshot.config.writeFile
          ? h(
              'div',
              { className: 'll-row' },
              h('dt', null, null),
              h('dd', null, snapshot.writtenAt === undefined ? t('never') : snapshot.writtenAt),
            )
          : null,
      ),
      gateway.error === undefined ? null : h('p', { className: 'll-error', role: 'alert' }, gateway.error),
      gateway.notes.length === 0
        ? null
        : h(
            'ul',
            { className: 'll-notes' },
            ...gateway.notes.map((line, index) => h('li', { key: `note-${String(index)}` }, line)),
          ),
    ),
    h(
      'div',
      { className: 'll-section-head' },
      h('h2', { className: 'll-section-title' }, t('linksTitle')),
      links.some((link) => link.url.includes('token='))
        ? h(
            'button',
            {
              type: 'button',
              className: 'll-btn ll-btn--sm ll-btn--outline',
              onClick: props.onToggleReveal,
              'aria-pressed': props.revealed ? 'true' : 'false',
            },
            props.revealed ? t('hideTokens') : t('showTokens'),
          )
        : null,
    ),
    links.length === 0
      ? h('p', { className: 'll-hint' }, t('linksEmpty'))
      : h(
          'ul',
          { className: 'll-links' },
          ...links.map((link) =>
            h(
              'li',
              { key: link.key, className: 'll-link' },
              h(
                'code',
                { title: props.revealed ? link.url : t('tokenHiddenHint') },
                props.revealed ? link.url : maskedUrl(link.url),
              ),
              h(CopyButton, { value: link.url, t, onCopied: props.onCopied }),
            ),
          ),
        ),
    h('p', { className: 'll-hint' }, t('tokenHint')),
  )
}

/** The settings form. */
function FormSection(props: {
  snapshot: Snapshot
  draft: Draft
  t: (key: string) => string
  disabled: boolean
  issues: Record<string, string>
  onChange: (next: Draft) => void
}): unknown {
  const { draft, t, snapshot } = props
  const set = (patch: Partial<Draft>): void => props.onChange({ ...draft, ...patch })
  return h(
    'section',
    { className: 'll-section' },
    h(
      'div',
      { className: 'll-section-head' },
      h('h2', { className: 'll-section-title' }, t('formTitle')),
      h(
        'span',
        { className: 'll-section-meta' },
        snapshot.config.fileNameIsExplicit ? snapshot.displayFile : t('fileLabel'),
      ),
    ),
    h(
      'div',
      { className: 'll-form' },
      h(
        'div',
        { className: 'll-toggle' },
        h(Switch, {
          checked: draft.writeFile,
          label: t('writeFile'),
          disabled: props.disabled,
          onChange: (next: boolean) => set({ writeFile: next }),
        }),
        h('span', null, t('writeFile')),
        h('p', { className: 'll-hint' }, t('writeFileHint')),
      ),
      h(
        'div',
        { className: 'll-toggle' },
        h(Switch, {
          checked: draft.enabled,
          label: t('enabled'),
          disabled: props.disabled,
          onChange: (next: boolean) => set({ enabled: next }),
        }),
        h('span', null, t('enabled')),
        h('p', { className: 'll-hint' }, t('enabledHint')),
      ),
      h(
        Field,
        { id: 'll-host', label: t('listenHost'), hint: t('listenHostHint'), error: props.issues.listenHost },
        h('input', {
          id: 'll-host',
          className: 'll-input',
          type: 'text',
          value: draft.listenHost,
          disabled: props.disabled,
          spellCheck: false,
          autoComplete: 'off',
          'aria-describedby': 'll-host-hint',
          onChange: (event: { target: { value: string } }) => set({ listenHost: event.target.value }),
        }),
      ),
      h(
        Field,
        { id: 'll-port', label: t('listenPort'), hint: t('listenPortHint'), error: props.issues.listenPort },
        h('input', {
          id: 'll-port',
          className: 'll-input',
          type: 'number',
          min: 0,
          max: 65535,
          step: 1,
          value: draft.listenPort,
          disabled: props.disabled,
          'aria-describedby': 'll-port-hint',
          onChange: (event: { target: { value: string } }) => set({ listenPort: event.target.value }),
        }),
      ),
      h(
        'div',
        { className: 'll-toggle' },
        h(Switch, {
          checked: draft.allowLoopback,
          label: t('allowLoopback'),
          disabled: props.disabled,
          onChange: (next: boolean) => set({ allowLoopback: next }),
        }),
        h('span', null, t('allowLoopback')),
      ),
      h(
        Field,
        { id: 'll-cidrs', label: t('allowCidrs'), hint: t('allowCidrsHint'), error: props.issues.allowCidrs },
        h('textarea', {
          id: 'll-cidrs',
          className: 'll-textarea',
          value: draft.allowCidrs,
          placeholder: t('allowCidrsPlaceholder'),
          disabled: props.disabled,
          spellCheck: false,
          'aria-describedby': 'll-cidrs-hint',
          onChange: (event: { target: { value: string } }) => set({ allowCidrs: event.target.value }),
        }),
      ),
      h('p', { className: 'll-hint' }, t('security')),
    ),
  )
}

/** The page itself. */
function LanLinkPanel(props: { t: (key: string) => string }): unknown {
  const { t } = props
  const [snapshot, setSnapshot] = react.useState<Snapshot | undefined>(undefined)
  const [draft, setDraft] = react.useState<Draft | undefined>(undefined)
  const [error, setError] = react.useState<string | undefined>(undefined)
  const [notice, setNotice] = react.useState<string | undefined>(undefined)
  const [pending, setPending] = react.useState(false)
  const [revealed, setRevealed] = react.useState<boolean>(false)
  const alive = react.useRef(true)

  const load = react.useCallback(async (): Promise<void> => {
    try {
      const response = await fetch(`${API}/state`, { headers: { accept: 'application/json' } })
      const body = await readJson(response)
      if (!alive.current) return
      if (body.ok !== true) {
        setError(errorMessage(body, t('loadFailed')))
        return
      }
      const next = body as unknown as Snapshot
      setSnapshot(next)
      setError(undefined)
      setDraft((current) => {
        if (current === undefined) return draftOf(next)
        // A pending save: the row restarted, and the new values just landed.
        if (pending && !isDirty(current, next)) {
          setPending(false)
          setNotice(t('saved'))
          return draftOf(next)
        }
        return current
      })
      if (next.saveError !== undefined) setError(format(t('saveError'), {}) + `: ${next.saveError}`)
    } catch {
      // The row is reloading after a save; the next poll answers.
    }
  }, [t, pending])

  react.useEffect(() => {
    alive.current = true
    void load()
    const timer = setInterval(() => {
      void load()
    }, POLL_MS)
    return () => {
      alive.current = false
      clearInterval(timer)
    }
  }, [load])

  const editable = snapshot?.editable !== false
  const dirty = isDirty(draft, snapshot)
  const issues = draft === undefined ? {} : validate(draft, t)
  const invalid = Object.keys(issues).length > 0

  const save = async (): Promise<void> => {
    if (draft === undefined || !dirty || invalid || pending) return
    setPending(true)
    setError(undefined)
    setNotice(undefined)
    try {
      const response = await fetch(`${API}/config`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          writeFile: draft.writeFile,
          gateway: {
            enabled: draft.enabled,
            listenHost: draft.listenHost.trim(),
            listenPort: Number(draft.listenPort),
            allowLoopback: draft.allowLoopback,
            allowCidrs: lines(draft.allowCidrs),
          },
        }),
      })
      const body = await readJson(response)
      if (body.ok !== true) {
        setPending(false)
        setError(errorMessage(body, t('saveFailed')))
      }
    } catch (caught) {
      setPending(false)
      setError(`${t('saveFailed')}: ${caught instanceof Error ? caught.message : String(caught)}`)
    }
  }

  const readOnlyText =
    snapshot === undefined || snapshot.editable
      ? undefined
      : snapshot.readOnlyReason === 'no-editor'
        ? t('readOnlyNoEditor')
        : t('readOnlyNoEntry')

  return h(
    'div',
    { className: 'll-root' },
    h('style', null, PANEL_CSS),
    h(
      'div',
      { className: 'll-scroll' },
      h(
        'div',
        { className: 'll-content' },
        h(
          'header',
          { className: 'll-head' },
          h('h1', { className: 'll-title' }, t('title')),
          h('p', { className: 'll-subtitle' }, t('description')),
        ),
        error === undefined
          ? null
          : h(
              'div',
              { className: 'll-banner ll-banner--error', role: 'alert' },
              h('span', { className: 'll-banner-text' }, error),
              h(
                'button',
                {
                  type: 'button',
                  className: 'll-btn ll-btn--sm',
                  onClick: () => {
                    void load()
                  },
                },
                t('retry'),
              ),
            ),
        readOnlyText === undefined
          ? null
          : h(
              'div',
              { className: 'll-banner ll-banner--warn', role: 'status' },
              h('span', { className: 'll-banner-text' }, readOnlyText),
            ),
        snapshot === undefined
          ? h('p', { className: 'll-hint' }, t('statusIdle'))
          : h(StatusSection, {
              snapshot,
              t,
              onCopied: setNotice,
              revealed,
              onToggleReveal: () => setRevealed(!revealed),
            }),
        snapshot === undefined || draft === undefined
          ? null
          : h(FormSection, {
              snapshot,
              draft,
              t,
              disabled: !editable || pending,
              issues,
              onChange: setDraft,
            }),
        draft === undefined
          ? null
          : h(
              'div',
              { className: 'll-actions' },
              h(
                'div',
                { className: 'll-status', role: 'status' },
                h('span', {
                  className: 'll-dot',
                  'data-dirty': dirty || pending ? 'true' : 'false',
                  'aria-hidden': 'true',
                }),
                h('span', null, pending ? t('saving') : (notice ?? (dirty ? t('dirty') : t('clean')))),
              ),
              dirty && !pending
                ? h(
                    'button',
                    {
                      type: 'button',
                      className: 'll-btn',
                      onClick: () => {
                        setDraft(draftOf(snapshot))
                        setNotice(undefined)
                      },
                    },
                    t('discard'),
                  )
                : null,
              h(
                'button',
                {
                  type: 'button',
                  className: 'll-btn ll-btn--primary',
                  disabled: !dirty || pending || invalid || !editable,
                  onClick: () => {
                    void save()
                  },
                },
                pending ? t('saving') : t('save'),
              ),
            ),
      ),
    ),
  )
}

/** The sidebar row glyph. */
function PanelIcon(props: PanelIconProps): unknown {
  return h(
    'svg',
    {
      width: props.size,
      height: props.size,
      viewBox: '0 0 16 16',
      fill: 'none',
      'aria-hidden': 'true',
      focusable: 'false',
    },
    h('circle', { cx: 8, cy: 8, r: 1.6, fill: 'currentColor' }),
    h('path', {
      d: 'M8 1.5v3.2M8 11.3v3.2M1.5 8h3.2M11.3 8h3.2',
      stroke: 'currentColor',
      'stroke-width': 1.2,
      'stroke-linecap': 'round',
    }),
    h('path', {
      d: 'M3.2 3.2 5.4 5.4M10.6 10.6l2.2 2.2M12.8 3.2 10.6 5.4M5.4 10.6l-2.2 2.2',
      stroke: 'currentColor',
      'stroke-width': 1.2,
      'stroke-linecap': 'round',
    }),
  )
}

/** Locale + slot registration. */
export const inject = ['slots', 'locale'] as const

/**
 * Register this package's sidebar row and main-column page.
 *
 * Both seats belong to shell plugins, so each registration goes through
 * `ctx.slots.inject`: the callback runs once the owning entry declares the seat,
 * and a shell that cannot serve it leaves the page absent instead of failing
 * boot.
 *
 * @param ctx - the client context carrying `slots` and `locale`.
 */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-lan-link: dictionaries')
  const t = ctx.locale.bind(NS)
  ctx.effect(() => {
    const offRow = ctx.slots.inject('sidebar.panellist', () =>
      ctx.slots.register(
        {
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: PANEL_ORDER,
          label: () => t('nav'),
        },
        PanelIcon,
      ),
    )
    const offPanel = ctx.slots.inject('main', () =>
      ctx.slots.register(
        {
          name: 'main',
          key: PANEL_ID,
          inject: () => ({ t }),
        },
        LanLinkPanel,
      ),
    )
    return () => {
      offPanel()
      offRow()
    }
  }, 'dsh-lan-link: sidebar panel')
}

export { LanLinkPanel, PanelIcon, Switch, CopyButton, validate, draftOf, isDirty, lines, NS, PANEL_ID, PANEL_ORDER }
