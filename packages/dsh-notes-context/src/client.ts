/**
 * Browser half: renders the plugin's settings card on the official Plugins page.
 *
 * The seat is keyed by npm package name (`BUNDLE`) while `configForms` takes the
 * profile entry id (`ENTRY_ID`); mixing them fails silently. React and the
 * primitives kit load via `require`, so this bundle depends on no client package.
 */
import type { Context } from '@deepseek-ai/cordis'

/** Profile entry id of the row that owns this plugin's Config. */
const ENTRY_ID = 'notes-context'

/** npm package name the Plugins page dispatches the seat on. */
const BUNDLE = 'dsh-notes-context'

/** Locale namespace for this card's copy. */
const NS = 'notes-context.client'

/**
 * Fields this card edits; all are volatile on the host. Base compaction knobs are
 * omitted because the engine reads them by value at mount.
 */
const FIELD_IDS = {
  enabled: 'enabled',
  maxNotebookBytes: 'maxNotebookBytes',
  thresholdTokens: 'thresholdTokens',
  keepRecentTokens: 'keepRecentTokens',
  reserveTokens: 'reserveTokens',
  rolloverText: 'rolloverText',
  notebookSummaryMaxChars: 'notebookSummaryMaxChars',
  staticProvider: 'staticProvider',
  staticModel: 'staticModel',
  maxHistoryBytes: 'maxHistoryBytes',
  historySummaryMaxChars: 'historySummaryMaxChars',
  summaryTruncationMarker: 'summaryTruncationMarker',
  historyBoundaryMarker: 'historyBoundaryMarker',
} as const

/** A field id this card knows how to render. */
type FieldId = keyof typeof FIELD_IDS

/** Immediate-write toggles, matching the harness convention for `Switch`. */
const BOOLEAN_FIELDS = new Set<FieldId>(['enabled'])

const GROUPS: ReadonlyArray<{ id: string; fields: readonly FieldId[] }> = [
  { id: 'notebook', fields: ['enabled', 'maxNotebookBytes'] },
  {
    id: 'rollover',
    fields: [
      'thresholdTokens',
      'keepRecentTokens',
      'reserveTokens',
      'rolloverText',
      'notebookSummaryMaxChars',
      'staticProvider',
      'staticModel',
    ],
  },
  {
    id: 'history',
    fields: ['maxHistoryBytes', 'historySummaryMaxChars', 'summaryTruncationMarker', 'historyBoundaryMarker'],
  },
]

type Cell = { text: string; overridden: boolean; invalid: boolean }

const TEXT_FIELDS = new Set<FieldId>([
  'rolloverText',
  'staticProvider',
  'staticModel',
  'summaryTruncationMarker',
  'historyBoundaryMarker',
])

/** Copy for this card, registered against the active locale via `ctx.locale`. */
const zh: Record<string, string> = {
  title: '笔记式上下文压缩',
  description: 'Agent 跨窗口维护一本持久笔记本，窗口滚动本身不产生模型调用。',
  overridden: '已覆盖',
  reset: '恢复默认',
  readOnly: '本部署的设置为只读。',
  unavailable: '该插件当前未加载，暂时无法配置。',
  save: '保存',
  saving: '保存中…',
  saveFailed: '本部署没有接受这些值，已保留供你修改。',
  invalidNumber: '请填数字；留空表示使用默认值。',
  enabled: '笔记本工具与提醒',
  enabledHint: '注册 context_notes 与 context_history，以及每窗口一次的滚动提醒。',
  maxNotebookBytes: '笔记本大小上限（字节）',
  maxNotebookBytesHint: 'UTF-8 硬上限。超限的写入在落盘前就被拒绝。',
  thresholdTokens: '滚动触发点（tokens，-1 = 跟随比例）',
  thresholdTokensHint:
    '绝对值优先于 thresholdRatio。填 -1 表示改用比例。实际触发点还受窗口与预留限制（DSH 0.2/0.3 还会扣除本次请求的输出预留）。',
  keepRecentTokens: '滚动后保留原文（tokens）',
  keepRecentTokensHint: '绝对值。取代 DSH 内置压缩的 retainRatio / retainTokens。',
  reserveTokens: '触发点下方的预留（tokens）',
  reserveTokensHint:
    '留空表示默认：模型窗口的 15%，且不低于 16384。触发点取它与「窗口 − 预留」两道里的低者（DSH 0.2/0.3 还要再扣本次请求的输出预留）。',
  footer: '触发点、保留量与预留改完立刻生效；滚动边界模板等要下一次窗口滚动才体现。',
  notebook: '笔记本',
  rollover: '滚动边界',
  history: '历史回读',
  rolloverText: '滚动边界模板',
  rolloverTextHint: '窗口滚动时写入的静态「摘要」全文。它不会被模型加工；下一次窗口滚动生效。',
  notebookSummaryMaxChars: '边界摘要里的笔记本字符上限',
  notebookSummaryMaxCharsHint:
    '默认与笔记本身的 16384 字节上限相同，即整本笔记都会被写进边界摘要；调低才会截断并附注提示，原始笔记本不受影响。',
  staticProvider: '摘要的 provider 标记',
  staticProviderHint: '写进 compaction/summary 的溯源标签，便于日后分辨「这段不是模型摘要」。',
  staticModel: '摘要的 model 标记',
  staticModelHint: '同上，作为模型字段写入。',
  maxHistoryBytes: '单页正文的字节预算',
  maxHistoryBytesHint:
    '每次 context_history 返回的正文切片上限（UTF-8 字节）。按完整结果切片；再用返回的 nextOffset 续读。页头不计入。',
  historySummaryMaxChars: '单条摘要字符上限',
  historySummaryMaxCharsHint: 'summary 视图里每条事件摘要多长。',
  summaryTruncationMarker: '截断标记',
  summaryTruncationMarkerHint: '摘要被截断时追加的后缀。',
  historyBoundaryMarker: '边界标记文字',
  historyBoundaryMarkerHint: '标出压缩/窗口滚动边界的那段文字。',
}

/** English copy: the fallback locale, so it must carry every key above. */
const en: Record<string, string> = {
  title: 'Notes-backed context compression',
  description: 'The agent keeps a durable notebook across context rollovers, so a window boundary costs no model call.',
  overridden: 'Overridden',
  reset: 'Reset to default',
  readOnly: 'This deployment stores settings read-only.',
  unavailable: 'This plugin is not loaded, so it cannot be configured right now.',
  save: 'Save',
  saving: 'Saving…',
  saveFailed: 'The deployment did not accept these values; they were left for you to correct.',
  invalidNumber: 'Enter a number, or leave blank to use the default.',
  enabled: 'Notebook tools and reminder',
  enabledHint: 'Registers context_notes and context_history, plus the per-window rollover reminder.',
  maxNotebookBytes: 'Notebook size cap (bytes)',
  maxNotebookBytesHint: 'Hard UTF-8 bound. A larger write is refused before anything is stored.',
  thresholdTokens: 'Rollover trigger (tokens, -1 follows the ratio)',
  thresholdTokensHint:
    "An absolute count wins over thresholdRatio. Use -1 to follow the ratio instead. The effective trigger is also capped by the window less the reserve (DSH 0.2/0.3 additionally deduct this request's output reservation).",
  keepRecentTokens: 'Recent history kept after a rollover (tokens)',
  keepRecentTokensHint: 'Absolute. Replaces the base backend retainRatio / retainTokens.',
  reserveTokens: 'Reserve held below the trigger (tokens)',
  reserveTokensHint:
    "Leave blank for the default: 15% of the model window, never below 16384. The trigger is the lower of your target and the window less the reserve (DSH 0.2/0.3 also deduct this request's output reservation).",
  footer:
    'Trigger, retention and reserve apply immediately; the boundary template and static labels apply at the next window rollover.',
  notebook: 'Notebook',
  rollover: 'Rollover boundary',
  history: 'History read-back',
  rolloverText: 'Rollover boundary template',
  rolloverTextHint:
    'The static "summary" written at a rollover. It is never processed by a model; applies at the next rollover.',
  notebookSummaryMaxChars: 'Notebook chars inside the boundary summary',
  notebookSummaryMaxCharsHint:
    "Defaults to the notebook's own 16,384-byte bound, so the whole notebook lands in the summary; lowering it truncates with a note. The stored notebook is untouched either way.",
  staticProvider: 'Summary provider label',
  staticProviderHint: 'Recorded on compaction/summary, so a later reader can tell this was not a model summary.',
  staticModel: 'Summary model label',
  staticModelHint: 'The same, written as the model field.',
  maxHistoryBytes: 'History page body bytes',
  maxHistoryBytesHint:
    'UTF-8 byte budget for each page of context_history body text. The complete result is sliced; pass nextOffset back as offset to continue. The page header is not counted.',
  historySummaryMaxChars: 'Per-entry summary length',
  historySummaryMaxCharsHint: 'How long each event summary is in the summary view.',
  summaryTruncationMarker: 'Truncation marker',
  summaryTruncationMarkerHint: 'Appended to a summary that was cut short.',
  historyBoundaryMarker: 'Boundary marker text',
  historyBoundaryMarkerHint: 'The text marking a compaction or rollover boundary.',
}

/**
 * Official settings-row text styles, transcribed inline: the primitives' hashed
 * CSS modules are not importable from a third-party bundle.
 */
const LABEL_STYLE = { fontSize: '13px', fontWeight: 500, lineHeight: 1.5, color: 'var(--dsw-alias-label-primary)' }
const HINT_STYLE = { fontSize: '12px', lineHeight: 1.5, color: 'var(--dsw-alias-label-tertiary)' }

type Translate = (key: string) => string

/** Provided by the lazy-CJS factory. */
declare const require: (id: string) => unknown

/** Structural React surface; React is served by the page, not imported at build time. */
interface ReactLike {
  createElement(type: unknown, props?: Record<string, unknown> | null, ...children: unknown[]): unknown
  useMemo<T>(factory: () => T, deps: readonly unknown[]): T
  useSyncExternalStore<T>(subscribe: (onChange: () => void) => () => void, get: () => T): T
}

interface PrimitivesLike {
  SettingsForm: unknown
  SettingsValueField: unknown
  Switch: unknown
  SettingsFormModel: new (scope: unknown, specs: unknown[]) => FormModelLike
  settingsNumberField(field: string): unknown
  settingsTextField(field: string): unknown
}

interface FormModelLike {
  bind<S>(project: () => S): { getSnapshot(): S; subscribe(listener: () => void): () => void }
  shell(): {
    available: boolean
    writable: boolean
    dirty: boolean
    invalid: boolean
    saving: boolean
    failed: boolean
  }
  field(field: string): { text: string; overridden: boolean; invalid: boolean }
  actions(): {
    edit(field: string, text: string): void
    resetField(field: string): void
    save(): void
    discard(): void
  }
}

interface LocaleServiceLike {
  bind(ns: string): Translate
  register(ns: string, dictionaries: { zh: object; en: object }): () => void
}

/** The slice of the seat's config form this card reads. */
interface ConfigFormLike {
  getSnapshot(): { status: string; value?: Record<string, unknown>; writable: boolean; revision?: number }
  /** Write one field immediately, bypassing the staged form. */
  set(field: string, value: unknown): Promise<boolean>
}

/** Load the official primitives; `undefined` when the page does not serve them. */
function loadPrimitives(): PrimitivesLike | undefined {
  try {
    return require('@deepseek-ai/dsh-client-ui-primitives') as PrimitivesLike
  } catch {
    return undefined
  }
}

function formLabels(t: Translate): Record<string, string> {
  return {
    unavailable: t('unavailable'),
    readOnly: t('readOnly'),
    saveFailed: t('saveFailed'),
    save: t('save'),
    saving: t('saving'),
  }
}

/** The bundle's configuration card; `summary` renders the list one-liner. */
function NotesContextCard(props: { view?: 'summary' | 'page'; form?: ConfigFormLike; t?: Translate }): unknown {
  const react = require('react') as ReactLike
  const primitives = loadPrimitives()
  if (primitives === undefined) return null

  // Bound `t` reads the active locale at call time, so language switches apply.
  const t = props.t ?? ((key: string): string => key)
  if (props.view === 'summary') return t('description')

  const form = props.form
  if (form === undefined) return null

  const model = react.useMemo(
    () =>
      new primitives.SettingsFormModel(form, [
        primitives.settingsNumberField(FIELD_IDS.maxNotebookBytes),
        primitives.settingsNumberField(FIELD_IDS.thresholdTokens),
        primitives.settingsNumberField(FIELD_IDS.keepRecentTokens),
        primitives.settingsNumberField(FIELD_IDS.reserveTokens),
        primitives.settingsTextField(FIELD_IDS.rolloverText),
        primitives.settingsNumberField(FIELD_IDS.notebookSummaryMaxChars),
        primitives.settingsTextField(FIELD_IDS.staticProvider),
        primitives.settingsTextField(FIELD_IDS.staticModel),
        primitives.settingsNumberField(FIELD_IDS.maxHistoryBytes),
        primitives.settingsNumberField(FIELD_IDS.historySummaryMaxChars),
        primitives.settingsTextField(FIELD_IDS.summaryTruncationMarker),
        primitives.settingsTextField(FIELD_IDS.historyBoundaryMarker),
      ]),
    [form],
  )

  const store = react.useMemo(
    () =>
      model.bind((): Record<string, unknown> => ({
        ...model.shell(),
        maxNotebookBytes: model.field(FIELD_IDS.maxNotebookBytes),
        thresholdTokens: model.field(FIELD_IDS.thresholdTokens),
        keepRecentTokens: model.field(FIELD_IDS.keepRecentTokens),
        reserveTokens: model.field(FIELD_IDS.reserveTokens),
        rolloverText: model.field(FIELD_IDS.rolloverText),
        notebookSummaryMaxChars: model.field(FIELD_IDS.notebookSummaryMaxChars),
        staticProvider: model.field(FIELD_IDS.staticProvider),
        staticModel: model.field(FIELD_IDS.staticModel),
        maxHistoryBytes: model.field(FIELD_IDS.maxHistoryBytes),
        historySummaryMaxChars: model.field(FIELD_IDS.historySummaryMaxChars),
        summaryTruncationMarker: model.field(FIELD_IDS.summaryTruncationMarker),
        historyBoundaryMarker: model.field(FIELD_IDS.historyBoundaryMarker),
      })),
    [model],
  )

  const state = react.useSyncExternalStore(
    (cb: () => void) => store.subscribe(cb),
    () => store.getSnapshot(),
  )
  const actions = model.actions()
  const fields = state as unknown as { writable: boolean }
  /** Staged cells by field (non-boolean fields only). */
  const cells = state as unknown as Record<FieldId, Cell>
  /** Current host values for the immediate-write toggles. */
  const snapshotValues = (form.getSnapshot().value ?? {}) as Record<string, unknown>

  const group = (id: string, children: unknown[]): unknown =>
    react.createElement(
      'section',
      { key: id, style: { marginTop: '20px' } },
      // Smaller and lower-contrast than field labels, so it reads as a section marker.
      react.createElement(
        'h4',
        {
          style: {
            margin: '0 0 2px',
            fontSize: '12px',
            fontWeight: 600,
            lineHeight: 1.5,
            color: 'var(--dsw-alias-label-secondary)',
          },
        },
        t(id),
      ),
      ...children,
    )

  const row = (field: FieldId, numeric: boolean): unknown =>
    react.createElement(primitives.SettingsValueField, {
      id: `notes-context-${field}`,
      label: t(field),
      hint: t(`${field}Hint`),
      text: cells[field].text,
      overridden: cells[field].overridden,
      invalid: cells[field].invalid,
      overriddenLabel: t('overridden'),
      resetLabel: t('reset'),
      invalidLabel: t('invalidNumber'),
      disabled: !fields.writable,
      numeric,
      onEdit: (text: string) => actions.edit(FIELD_IDS[field], text),
      onReset: () => actions.resetField(FIELD_IDS[field]),
    })

  const toggle = (field: FieldId): unknown =>
    react.createElement(
      'div',
      {
        key: field,
        style: { display: 'flex', flexDirection: 'column', gap: '6px' },
      },
      react.createElement(primitives.Switch, {
        checked: snapshotValues[field] === true,
        label: t(field),
        disabled: !fields.writable,
        title: t(`${field}Hint`),
        onChange: (next: boolean) => {
          void form.set(FIELD_IDS[field], next)
        },
      }),
      react.createElement('div', { style: HINT_STYLE }, t(`${field}Hint`)),
    )

  /** The harness has no multi-line control, so long text uses a staged `textarea`. */
  const longText = (field: FieldId): unknown =>
    react.createElement(
      'div',
      {
        key: field,
        style: { display: 'flex', flexDirection: 'column', gap: '6px', padding: '12px 0' },
      },
      react.createElement('div', { style: LABEL_STYLE }, t(field)),
      react.createElement('div', { style: HINT_STYLE }, t(`${field}Hint`)),
      react.createElement('textarea', {
        rows: 9,
        spellCheck: false,
        disabled: !fields.writable,
        value: cells[field].text,
        style: {
          width: '100%',
          boxSizing: 'border-box',
          padding: '8px 12px',
          border: '0.5px solid var(--dsw-alias-border-l4)',
          borderRadius: 'var(--dsw-radius-md)',
          background: 'var(--dsw-alias-bg-layer-3)',
          color: 'var(--dsw-alias-label-primary)',
          fontFamily: 'monospace',
          fontSize: '13px',
          lineHeight: 1.5,
          resize: 'vertical',
        },
        onChange: (e: { target: { value: string } }) => actions.edit(FIELD_IDS[field], e.target.value),
      }),
    )

  const fieldRow = (field: FieldId): unknown => {
    if (BOOLEAN_FIELDS.has(field)) return toggle(field)
    if (field === 'rolloverText') return longText(field)
    return row(field, !TEXT_FIELDS.has(field))
  }

  return react.createElement(
    'div',
    null,
    react.createElement('h3', null, t('title')),
    react.createElement('p', null, t('description')),
    ...GROUPS.map((g) => group(g.id, g.fields.map(fieldRow))),
    react.createElement(
      primitives.SettingsForm as never,
      {
        labels: formLabels(t),
        state,
        onSave: () => actions.save(),
        onDiscard: () => actions.discard(),
      },
      null,
    ),
    react.createElement('p', null, t('footer')),
  )
}

/** Structural slots service; `inject` waits for the seat declaration, so a missing seat never throws. */
interface SlotsLike {
  inject(seat: string, contribution: () => () => void): void
  register(options: Record<string, unknown>, component: unknown): () => void
}

export const inject = ['slots', 'configForms', 'locale']

/** Register this bundle's configuration card on the official Plugins page. */
export function apply(ctx: Context): void {
  const services = ctx as unknown as {
    configForms?: { get(id: string): ConfigFormLike }
    slots: SlotsLike
    locale?: LocaleServiceLike
  }

  const forms = services.configForms
  if (forms === undefined) return

  // Addressed by profile entry id, not package name.
  const form = forms.get(ENTRY_ID)

  // Register dictionaries as an effect, then bind once; `t` reads the active locale live.
  const localeService = services.locale
  const t = localeService?.bind(NS)
  if (localeService !== undefined) {
    ctx.effect(() => localeService.register(NS, { zh, en }), 'notes-context: settings dictionaries')
  }

  services.slots.inject('plugins.bundle.config', () =>
    services.slots.register(
      {
        name: 'plugins.bundle.config',
        key: BUNDLE,
        locale: NS,
        inject: () => ({ form, t }),
      },
      NotesContextCard,
    ),
  )
}
