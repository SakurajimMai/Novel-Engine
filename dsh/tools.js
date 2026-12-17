import { randomUUID } from 'node:crypto'
import { BridgeError, CONTRACT_VERSION } from './bridge.js'

export const HARNESS_RESULT_OUTPUT_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: true,
  properties: {
    contract: { type: 'integer', const: CONTRACT_VERSION, required: true },
    status: { type: 'string', required: true },
    version: { oneOf: [{ type: 'integer' }, { type: 'null' }] },
    warnings: { type: 'array' },
    sources: { type: 'array' },
    next: { type: 'array' },
  },
})

const CHANGE_ITEM_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: true,
  properties: {
    id: { type: 'string', required: true, description: 'Stable record ID.' },
  },
})

class DefaultArgsError extends Error {
  constructor(violations) {
    super(`invalid arguments: ${violations.join('; ')}`)
    this.name = 'ToolArgsError'
    this.code = 'INVALID_ARGS'
    this.violations = violations
  }
}

function isNonEmpty(value) {
  return typeof value === 'string' && value.trim().length > 0
}

function isNonNegativeInt(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

function assertNonEmptyString(value, field, violations) {
  if (!isNonEmpty(value)) {
    violations.push(`${field} must be a non-empty string`)
  }
}

function assertOptionalNonEmptyString(value, field, violations) {
  if (value !== undefined && !isNonEmpty(value)) {
    violations.push(`${field} must be a non-empty string when provided`)
  }
}

function assertNonNegativeInt(value, field, violations) {
  if (!isNonNegativeInt(value)) {
    violations.push(`${field} must be a non-negative integer`)
  }
}

function assertOptionalNonNegativeInt(value, field, violations) {
  if (value !== undefined && !isNonNegativeInt(value)) {
    violations.push(`${field} must be a non-negative integer when provided`)
  }
}

function assertChangesArray(changes, { required }, violations) {
  if (changes === undefined) {
    if (required) violations.push('changes must be a non-empty array')
    return
  }
  if (!Array.isArray(changes)) {
    violations.push('changes must be an array')
    return
  }
  if (required && changes.length === 0) {
    violations.push('changes must be a non-empty array')
    return
  }
  for (let i = 0; i < changes.length; i += 1) {
    const item = changes[i]
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      violations.push(`changes[${i}] must be an object`)
      continue
    }
    if (!isNonEmpty(item.id)) {
      violations.push(`changes[${i}].id must be a non-empty string`)
    }
  }
}

function throwIfViolations(violations, ArgsError) {
  if (violations.length > 0) {
    throw new ArgsError(violations)
  }
}

function resolveKey(key, idFactory) {
  return key !== undefined ? key : idFactory()
}

function renderHarnessResult(_args, value) {
  return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
}

function buildErrorMapper(wrapBridgeError) {
  return async (fn) => {
    try {
      return await fn()
    } catch (error) {
      if (error instanceof BridgeError && typeof wrapBridgeError === 'function') {
        throw wrapBridgeError(error)
      }
      throw error
    }
  }
}

function pickDefined(entries) {
  const out = {}
  for (const [key, value] of Object.entries(entries)) {
    if (value !== undefined) out[key] = value
  }
  return out
}

export function createNovelToolSpecs(bridge, options = {}) {
  const ArgsError = options.ArgsError ?? DefaultArgsError
  const idFactory = options.idFactory ?? randomUUID
  const run = buildErrorMapper(options.wrapBridgeError)

  const callBridge = (request, exec) => run(() => bridge.call(request, { signal: exec?.signal }))

  return [
    {
      name: 'novel_hello',
      description:
        'Negotiate contract version and inspect Novel-Engine DSH capabilities (poll mode, resume/model step support, confirm=false; author approvals stay in Web).',
      parameters: {},
      output: {
        schema: HARNESS_RESULT_OUTPUT_SCHEMA,
        render: renderHarnessResult,
      },
      isConcurrencySafe: () => true,
      presentCall: () => ({
        card: 'generic',
        title: 'Novel Engine: check capabilities',
        kind: 'read',
      }),
      async execute(_args, exec) {
        return callBridge({ contract: CONTRACT_VERSION, op: 'hello' }, exec)
      },
    },

    {
      name: 'novel_list',
      description: 'List all Novel-Engine books accessible to the local author with book ID, title, genre, and latest official version.',
      parameters: {},
      output: {
        schema: HARNESS_RESULT_OUTPUT_SCHEMA,
        render: renderHarnessResult,
      },
      isConcurrencySafe: () => true,
      presentCall: () => ({
        card: 'generic',
        title: 'Novel Engine: list books',
        kind: 'read',
      }),
      async execute(_args, exec) {
        return callBridge({ contract: CONTRACT_VERSION, op: 'list' }, exec)
      },
    },

    {
      name: 'novel_create',
      description: 'Create a new Novel-Engine book at official version 0. Supply a stable key to make retries idempotent.',
      parameters: {
        title: { type: 'string', required: true, description: 'Non-empty book title.' },
        genre: { type: 'string', description: 'Optional genre label (defaults to "其他").' },
        base: { type: 'integer', description: 'Baseline version for creation (defaults to 0).' },
        key: { type: 'string', description: 'Optional idempotency key; omit to generate one.' },
      },
      output: {
        schema: HARNESS_RESULT_OUTPUT_SCHEMA,
        render: renderHarnessResult,
      },
      isConcurrencySafe: () => false,
      presentCall: (args) => ({
        card: 'generic',
        title: `Novel Engine: create book "${args.title}"`,
        kind: 'edit',
        rawInput: pickDefined({ title: args.title, genre: args.genre }),
      }),
      async execute(args, exec) {
        const violations = []
        assertNonEmptyString(args.title, 'title', violations)
        assertOptionalNonEmptyString(args.genre, 'genre', violations)
        assertOptionalNonNegativeInt(args.base, 'base', violations)
        assertOptionalNonEmptyString(args.key, 'key', violations)
        throwIfViolations(violations, ArgsError)

        const params = pickDefined({ title: args.title, genre: args.genre })
        return callBridge({
          contract: CONTRACT_VERSION,
          op: 'create',
          base: args.base ?? 0,
          key: resolveKey(args.key, idFactory),
          params,
        }, exec)
      },
    },

    {
      name: 'novel_open',
      description: 'Open an official snapshot of a Novel-Engine book, returning title, genre, official records, and ordered volume/chapter/outline IDs.',
      parameters: {
        book: { type: 'string', required: true, description: 'Book ID.' },
        version: { type: 'integer', description: 'Optional official snapshot version (defaults to latest).' },
      },
      output: {
        schema: HARNESS_RESULT_OUTPUT_SCHEMA,
        render: renderHarnessResult,
      },
      isConcurrencySafe: () => true,
      presentCall: (args) => ({
        card: 'generic',
        title: args.version !== undefined
          ? `Novel Engine: open book ${args.book} (v${args.version})`
          : `Novel Engine: open book ${args.book}`,
        kind: 'read',
        rawInput: pickDefined({ book: args.book, version: args.version }),
      }),
      async execute(args, exec) {
        const violations = []
        assertNonEmptyString(args.book, 'book', violations)
        assertOptionalNonNegativeInt(args.version, 'version', violations)
        throwIfViolations(violations, ArgsError)

        const params = pickDefined({ version: args.version })
        return callBridge({
          contract: CONTRACT_VERSION,
          op: 'open',
          book: args.book,
          params,
        }, exec)
      },
    },

    {
      name: 'novel_search',
      description:
        'Search an authorized Novel-Engine book official snapshot by keyword, record ID, source chapter, unresolved threads, or newest summaries within a JSON character budget.',
      parameters: {
        book: { type: 'string', required: true, description: 'Book ID.' },
        version: { type: 'integer', description: 'Optional official snapshot version (defaults to latest).' },
        keyword: { type: 'string', description: 'Case-insensitive substring matched against record text.' },
        id: { type: 'string', description: 'Exact record ID filter.' },
        source: { type: 'string', description: 'Source chapter ID filter.' },
        unresolved: { type: 'boolean', description: 'When true, return only unresolved thread records.' },
        recent: { type: 'integer', description: 'Return at most N newest chapter summaries (non-negative integer).' },
        budget: { type: 'integer', description: 'Character budget across returned record JSON (non-negative integer, default 10000).' },
      },
      output: {
        schema: HARNESS_RESULT_OUTPUT_SCHEMA,
        render: renderHarnessResult,
      },
      isConcurrencySafe: () => true,
      presentCall: (args) => ({
        card: 'generic',
        title: `Novel Engine: search book ${args.book}`,
        kind: 'search',
        rawInput: pickDefined({
          book: args.book,
          version: args.version,
          keyword: args.keyword,
          id: args.id,
          source: args.source,
          unresolved: args.unresolved,
          recent: args.recent,
          budget: args.budget,
        }),
      }),
      async execute(args, exec) {
        const violations = []
        assertNonEmptyString(args.book, 'book', violations)
        assertOptionalNonNegativeInt(args.version, 'version', violations)
        assertOptionalNonEmptyString(args.id, 'id', violations)
        assertOptionalNonEmptyString(args.source, 'source', violations)
        assertOptionalNonNegativeInt(args.recent, 'recent', violations)
        assertOptionalNonNegativeInt(args.budget, 'budget', violations)
        throwIfViolations(violations, ArgsError)

        const params = pickDefined({
          version: args.version,
          keyword: args.keyword,
          id: args.id,
          source: args.source,
          unresolved: args.unresolved,
          recent: args.recent,
          budget: args.budget,
        })
        return callBridge({
          contract: CONTRACT_VERSION,
          op: 'search',
          book: args.book,
          params,
        }, exec)
      },
    },

    {
      name: 'novel_propose',
      description:
        'Propose candidate record changes against an explicit official baseline version. Creates a pending draft with diff, warnings, and preview hash; never approves or modifies official text (author must approve in Web).',
      parameters: {
        book: { type: 'string', required: true, description: 'Book ID.' },
        base: { type: 'integer', required: true, description: 'Expected official baseline version.' },
        changes: {
          type: 'array',
          required: true,
          description: 'Non-empty list of candidate record patches (each requires id; new records need type and text; deletion uses delete: true).',
          items: CHANGE_ITEM_SCHEMA,
        },
        key: { type: 'string', description: 'Optional idempotency key; omit to generate one.' },
      },
      output: {
        schema: HARNESS_RESULT_OUTPUT_SCHEMA,
        render: renderHarnessResult,
      },
      isConcurrencySafe: () => false,
      presentCall: (args) => ({
        card: 'generic',
        title: `Novel Engine: propose draft for ${args.book} (base v${args.base})`,
        kind: 'edit',
        rawInput: {
          book: args.book,
          base: args.base,
          changesCount: Array.isArray(args.changes) ? args.changes.length : 0,
        },
      }),
      async execute(args, exec) {
        const violations = []
        assertNonEmptyString(args.book, 'book', violations)
        assertNonNegativeInt(args.base, 'base', violations)
        assertChangesArray(args.changes, { required: true }, violations)
        assertOptionalNonEmptyString(args.key, 'key', violations)
        throwIfViolations(violations, ArgsError)

        return callBridge({
          contract: CONTRACT_VERSION,
          op: 'propose',
          book: args.book,
          base: args.base,
          key: resolveKey(args.key, idFactory),
          params: { changes: args.changes },
        }, exec)
      },
    },

    {
      name: 'novel_draft',
      description: 'Inspect a pending, approved, rejected, or superseded draft by book ID and draft ID, including changes, affected records, warnings, and preview hash.',
      parameters: {
        book: { type: 'string', required: true, description: 'Book ID.' },
        draft: { type: 'string', required: true, description: 'Draft ID.' },
      },
      output: {
        schema: HARNESS_RESULT_OUTPUT_SCHEMA,
        render: renderHarnessResult,
      },
      isConcurrencySafe: () => true,
      presentCall: (args) => ({
        card: 'generic',
        title: `Novel Engine: inspect draft ${args.draft}`,
        kind: 'read',
        rawInput: { book: args.book, draft: args.draft },
      }),
      async execute(args, exec) {
        const violations = []
        assertNonEmptyString(args.book, 'book', violations)
        assertNonEmptyString(args.draft, 'draft', violations)
        throwIfViolations(violations, ArgsError)

        return callBridge({
          contract: CONTRACT_VERSION,
          op: 'draft',
          book: args.book,
          params: { draft: args.draft },
        }, exec)
      },
    },

    {
      name: 'novel_start',
      description:
        'Start a multi-role (or single-chapter edit) Novel-Engine writing task bound to an official baseline version and target chapter ID. Returns task ID, step, one-time ticket, active role, and assistant instructions.',
      parameters: {
        book: { type: 'string', required: true, description: 'Book ID.' },
        base: { type: 'integer', required: true, description: 'Expected official baseline version.' },
        target: { type: 'string', required: true, description: 'Target chapter record ID.' },
        goal: { type: 'string', description: 'Optional writing or editing goal.' },
        edit: { type: 'boolean', description: 'When true, run single-chapter edit route instead of full 8-role route.' },
        mode: {
          type: 'string',
          enum: ['new', 'append', 'range', 'replace'],
          description: 'Optional chapter writing mode.',
        },
        span: {
          type: 'array',
          items: { type: 'integer' },
          description: 'Half-open character range [start, end], required if and only if mode is "range".',
        },
        key: { type: 'string', description: 'Optional idempotency key; omit to generate one.' },
      },
      output: {
        schema: HARNESS_RESULT_OUTPUT_SCHEMA,
        render: renderHarnessResult,
      },
      isConcurrencySafe: () => false,
      presentCall: (args) => ({
        card: 'generic',
        title: `Novel Engine: start task on ${args.target}`,
        kind: 'execute',
        rawInput: pickDefined({
          book: args.book,
          base: args.base,
          target: args.target,
          mode: args.mode,
          edit: args.edit,
        }),
      }),
      async execute(args, exec) {
        const violations = []
        assertNonEmptyString(args.book, 'book', violations)
        assertNonNegativeInt(args.base, 'base', violations)
        assertNonEmptyString(args.target, 'target', violations)
        assertOptionalNonEmptyString(args.key, 'key', violations)
        if (args.mode === 'range') {
          if (!Array.isArray(args.span) || args.span.length !== 2
            || !isNonNegativeInt(args.span[0]) || !isNonNegativeInt(args.span[1])
            || args.span[0] > args.span[1]) {
            violations.push('span must be a 2-element [start, end] array of non-negative integers with start <= end when mode is "range"')
          }
        } else if (args.span !== undefined) {
          violations.push('span is only allowed when mode is "range"')
        }
        throwIfViolations(violations, ArgsError)

        const params = pickDefined({
          target: args.target,
          goal: args.goal,
          edit: args.edit,
          mode: args.mode,
          span: args.span,
        })
        return callBridge({
          contract: CONTRACT_VERSION,
          op: 'start',
          book: args.book,
          base: args.base,
          key: resolveKey(args.key, idFactory),
          params,
        }, exec)
      },
    },

    {
      name: 'novel_checkpoint',
      description: 'Query a Novel-Engine task checkpoint after reconnect or ticket mismatch to retrieve current status, role, step, one-time ticket, reports, and candidate rows.',
      parameters: {
        book: { type: 'string', required: true, description: 'Book ID.' },
        task: { type: 'string', required: true, description: 'Task ID.' },
      },
      output: {
        schema: HARNESS_RESULT_OUTPUT_SCHEMA,
        render: renderHarnessResult,
      },
      isConcurrencySafe: () => true,
      presentCall: (args) => ({
        card: 'generic',
        title: `Novel Engine: checkpoint task ${args.task}`,
        kind: 'read',
        rawInput: { book: args.book, task: args.task },
      }),
      async execute(args, exec) {
        const violations = []
        assertNonEmptyString(args.book, 'book', violations)
        assertNonEmptyString(args.task, 'task', violations)
        throwIfViolations(violations, ArgsError)

        return callBridge({
          contract: CONTRACT_VERSION,
          op: 'checkpoint',
          book: args.book,
          params: { task: args.task },
        }, exec)
      },
    },

    {
      name: 'novel_submit',
      description:
        'Submit the active role output (report and role-permitted candidate changes) for a Novel-Engine task step using its current task, step, and one-time ticket. The final step produces a pending draft only (author approval stays in Web).',
      parameters: {
        book: { type: 'string', required: true, description: 'Book ID.' },
        base: { type: 'integer', required: true, description: 'Task baseline version.' },
        task: { type: 'string', required: true, description: 'Task ID.' },
        step: { type: 'integer', required: true, description: 'Current step index.' },
        ticket: { type: 'string', required: true, description: 'Current one-time ticket.' },
        report: { type: 'string', required: true, description: 'Non-empty role report.' },
        changes: {
          type: 'array',
          description: 'Optional candidate record patches permitted for the current role (must be empty/omitted for read-only roles).',
          items: CHANGE_ITEM_SCHEMA,
        },
        usage: { type: 'json', description: 'Optional model usage metadata.' },
        key: { type: 'string', description: 'Optional idempotency key; omit to generate one.' },
      },
      output: {
        schema: HARNESS_RESULT_OUTPUT_SCHEMA,
        render: renderHarnessResult,
      },
      isConcurrencySafe: () => false,
      presentCall: (args) => ({
        card: 'generic',
        title: `Novel Engine: submit step ${args.step} for task ${args.task}`,
        kind: 'edit',
        rawInput: {
          book: args.book,
          task: args.task,
          step: args.step,
          changesCount: Array.isArray(args.changes) ? args.changes.length : 0,
        },
      }),
      async execute(args, exec) {
        const violations = []
        assertNonEmptyString(args.book, 'book', violations)
        assertNonNegativeInt(args.base, 'base', violations)
        assertNonEmptyString(args.task, 'task', violations)
        assertNonNegativeInt(args.step, 'step', violations)
        assertNonEmptyString(args.ticket, 'ticket', violations)
        assertNonEmptyString(args.report, 'report', violations)
        assertChangesArray(args.changes, { required: false }, violations)
        assertOptionalNonEmptyString(args.key, 'key', violations)
        throwIfViolations(violations, ArgsError)

        const params = pickDefined({
          task: args.task,
          step: args.step,
          ticket: args.ticket,
          report: args.report,
          changes: args.changes,
          usage: args.usage,
        })
        return callBridge({
          contract: CONTRACT_VERSION,
          op: 'submit',
          book: args.book,
          base: args.base,
          key: resolveKey(args.key, idFactory),
          params,
        }, exec)
      },
    },

    {
      name: 'novel_pause',
      description: 'Pause a running Novel-Engine task using its current task ID, step, and one-time ticket.',
      parameters: {
        book: { type: 'string', required: true, description: 'Book ID.' },
        base: { type: 'integer', required: true, description: 'Task baseline version.' },
        task: { type: 'string', required: true, description: 'Task ID.' },
        step: { type: 'integer', required: true, description: 'Current step index.' },
        ticket: { type: 'string', required: true, description: 'Current one-time ticket.' },
        key: { type: 'string', description: 'Optional idempotency key; omit to generate one.' },
      },
      output: {
        schema: HARNESS_RESULT_OUTPUT_SCHEMA,
        render: renderHarnessResult,
      },
      isConcurrencySafe: () => false,
      presentCall: (args) => ({
        card: 'generic',
        title: `Novel Engine: pause task ${args.task}`,
        kind: 'other',
        rawInput: { book: args.book, task: args.task, step: args.step },
      }),
      async execute(args, exec) {
        const violations = []
        assertNonEmptyString(args.book, 'book', violations)
        assertNonNegativeInt(args.base, 'base', violations)
        assertNonEmptyString(args.task, 'task', violations)
        assertNonNegativeInt(args.step, 'step', violations)
        assertNonEmptyString(args.ticket, 'ticket', violations)
        assertOptionalNonEmptyString(args.key, 'key', violations)
        throwIfViolations(violations, ArgsError)

        return callBridge({
          contract: CONTRACT_VERSION,
          op: 'pause',
          book: args.book,
          base: args.base,
          key: resolveKey(args.key, idFactory),
          params: { task: args.task, step: args.step, ticket: args.ticket },
        }, exec)
      },
    },

    {
      name: 'novel_resume',
      description: 'Resume a paused Novel-Engine task using its latest task ID, step, and one-time ticket from checkpoint.',
      parameters: {
        book: { type: 'string', required: true, description: 'Book ID.' },
        base: { type: 'integer', required: true, description: 'Task baseline version.' },
        task: { type: 'string', required: true, description: 'Task ID.' },
        step: { type: 'integer', required: true, description: 'Current step index.' },
        ticket: { type: 'string', required: true, description: 'Latest one-time ticket.' },
        key: { type: 'string', description: 'Optional idempotency key; omit to generate one.' },
      },
      output: {
        schema: HARNESS_RESULT_OUTPUT_SCHEMA,
        render: renderHarnessResult,
      },
      isConcurrencySafe: () => false,
      presentCall: (args) => ({
        card: 'generic',
        title: `Novel Engine: resume task ${args.task}`,
        kind: 'other',
        rawInput: { book: args.book, task: args.task, step: args.step },
      }),
      async execute(args, exec) {
        const violations = []
        assertNonEmptyString(args.book, 'book', violations)
        assertNonNegativeInt(args.base, 'base', violations)
        assertNonEmptyString(args.task, 'task', violations)
        assertNonNegativeInt(args.step, 'step', violations)
        assertNonEmptyString(args.ticket, 'ticket', violations)
        assertOptionalNonEmptyString(args.key, 'key', violations)
        throwIfViolations(violations, ArgsError)

        return callBridge({
          contract: CONTRACT_VERSION,
          op: 'resume',
          book: args.book,
          base: args.base,
          key: resolveKey(args.key, idFactory),
          params: { task: args.task, step: args.step, ticket: args.ticket },
        }, exec)
      },
    },

    {
      name: 'novel_cancel',
      description: 'Cancel a running or paused Novel-Engine task using its current task ID, step, and one-time ticket.',
      parameters: {
        book: { type: 'string', required: true, description: 'Book ID.' },
        base: { type: 'integer', required: true, description: 'Current official book version (matches task or latest baseline).' },
        task: { type: 'string', required: true, description: 'Task ID.' },
        step: { type: 'integer', required: true, description: 'Current step index.' },
        ticket: { type: 'string', required: true, description: 'Current one-time ticket.' },
        key: { type: 'string', description: 'Optional idempotency key; omit to generate one.' },
      },
      output: {
        schema: HARNESS_RESULT_OUTPUT_SCHEMA,
        render: renderHarnessResult,
      },
      isConcurrencySafe: () => false,
      presentCall: (args) => ({
        card: 'generic',
        title: `Novel Engine: cancel task ${args.task}`,
        kind: 'other',
        rawInput: { book: args.book, task: args.task, step: args.step },
      }),
      async execute(args, exec) {
        const violations = []
        assertNonEmptyString(args.book, 'book', violations)
        assertNonNegativeInt(args.base, 'base', violations)
        assertNonEmptyString(args.task, 'task', violations)
        assertNonNegativeInt(args.step, 'step', violations)
        assertNonEmptyString(args.ticket, 'ticket', violations)
        assertOptionalNonEmptyString(args.key, 'key', violations)
        throwIfViolations(violations, ArgsError)

        return callBridge({
          contract: CONTRACT_VERSION,
          op: 'cancel',
          book: args.book,
          base: args.base,
          key: resolveKey(args.key, idFactory),
          params: { task: args.task, step: args.step, ticket: args.ticket },
        }, exec)
      },
    },
  ]
}
