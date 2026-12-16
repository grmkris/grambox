/**
 * Custom Oxlint anti-slop & Effect-invariant plugin:
 * - `grambox/no-chained-type-assertions`: rejects `x as A as B` / `x as unknown as T`
 * - `grambox/no-module-mocking`: rejects `vi.mock` / `mock.module` (use explicit dependency injection)
 * - `grambox/no-reflect-escape`: rejects `Reflect.get` / `Reflect.apply`
 * - `grambox/no-throw-in-effect-gen`: rejects `throw` inside `Effect.gen` / `Effect.fn` (yield* a TaggedError)
 * - `grambox/no-manual-tag-check`: rejects `x._tag === '...'` (use `Schema.is`, `Result.isFailure`, or `Effect.catchTag`)
 */
import { eslintCompatPlugin } from '@oxlint/plugins'

interface AstNode {
  readonly type: string
  readonly parent?: AstNode
  readonly expression?: AstNode
  readonly callee?: AstNode
  readonly object?: AstNode
  readonly property?: AstNode
  readonly computed?: boolean
  readonly name?: string
  readonly generator?: boolean
  readonly left?: AstNode
  readonly right?: AstNode
  readonly operator?: string
}

const isInsideEffectGen = (node: AstNode): boolean => {
  let current: AstNode | null | undefined = node.parent
  while (current !== undefined && current !== null) {
    if (current.type === 'FunctionExpression' && current.generator === true) {
      const parentCall = current.parent
      if (parentCall?.type === 'CallExpression') {
        const callee = parentCall.callee
        if (
          callee?.type === 'MemberExpression' &&
          callee.object?.name === 'Effect' &&
          (callee.property?.name === 'gen' || callee.property?.name === 'fn' || callee.property?.name === 'fnUntraced')
        ) {
          return true
        }
      }
      return false
    }
    if (current.type === 'FunctionDeclaration' || current.type === 'ArrowFunctionExpression') return false
    current = current.parent
  }
  return false
}

const isTagMember = (node: AstNode | undefined): boolean =>
  node?.type === 'MemberExpression' && node.computed !== true && node.property?.name === '_tag'

const plugin = eslintCompatPlugin({
  meta: { name: 'grambox' },
  rules: {
    'no-chained-type-assertions': {
      meta: {
        type: 'problem',
        schema: [],
        messages: { chained: 'Avoid chained type assertions (`as ... as ...`). Decode with Effect Schema instead.' },
      },
      create(context) {
        return {
          TSAsExpression(rawNode: unknown) {
            const node = rawNode as AstNode
            if (node.expression?.type === 'TSAsExpression') {
              context.report({ node: rawNode as never, messageId: 'chained' })
            }
          },
        }
      },
    },
    'no-module-mocking': {
      meta: {
        type: 'problem',
        schema: [],
        messages: { mock: 'Avoid module mocking (`vi.mock` / `mock.module`). Pass explicit test doubles instead.' },
      },
      create(context) {
        return {
          CallExpression(rawNode: unknown) {
            const node = rawNode as AstNode
            const callee = node.callee
            if (
              callee?.type === 'MemberExpression' &&
              ((callee.object?.name === 'vi' && callee.property?.name === 'mock') ||
                (callee.object?.name === 'mock' && callee.property?.name === 'module'))
            ) {
              context.report({ node: rawNode as never, messageId: 'mock' })
            }
          },
        }
      },
    },
    'no-reflect-escape': {
      meta: {
        type: 'problem',
        schema: [],
        messages: { reflect: 'Avoid Reflect.get / Reflect.apply; use typed access or Effect Schema.' },
      },
      create(context) {
        return {
          CallExpression(rawNode: unknown) {
            const node = rawNode as AstNode
            const callee = node.callee
            if (
              callee?.type === 'MemberExpression' &&
              callee.object?.name === 'Reflect' &&
              (callee.property?.name === 'get' || callee.property?.name === 'apply')
            ) {
              context.report({ node: rawNode as never, messageId: 'reflect' })
            }
          },
        }
      },
    },
    'no-throw-in-effect-gen': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          throwInGen: 'Do not throw inside Effect.gen/Effect.fn; return yield* Effect.fail(...) or Effect.die(...).',
        },
      },
      create(context) {
        return {
          ThrowStatement(rawNode: unknown) {
            if (isInsideEffectGen(rawNode as AstNode)) {
              context.report({ node: rawNode as never, messageId: 'throwInGen' })
            }
          },
        }
      },
    },
    'no-manual-tag-check': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          tagCheck: 'Avoid manual `._tag ===` comparisons; use `Schema.is`, `Result.isFailure`, or `Effect.catchTag`.',
        },
      },
      create(context) {
        return {
          BinaryExpression(rawNode: unknown) {
            const node = rawNode as AstNode
            if (
              (node.operator === '===' || node.operator === '!==') &&
              (isTagMember(node.left) || isTagMember(node.right))
            ) {
              context.report({ node: rawNode as never, messageId: 'tagCheck' })
            }
          },
        }
      },
    },
  },
})

export default plugin
