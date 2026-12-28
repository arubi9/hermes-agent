import type * as Streamdown from '@assistant-ui/react-streamdown'
import { describe, expect, it, vi } from 'vitest'

import { normalizeFilePreviewMath } from '@/lib/markdown-preprocess'

describe('normalizeFilePreviewMath', () => {
  it('leaves single-dollar inline math untouched', () => {
    expect(normalizeFilePreviewMath('Price is $x^2 + y^2$ today')).toBe('Price is $x^2 + y^2$ today')
  })

  it('escapes currency dollar amounts so they are not parsed as math', () => {
    const output = normalizeFilePreviewMath('Rent $500 and utilities $150.')

    expect(output).toContain('\\$500')
    expect(output).toContain('\\$150')
  })

  it('does not escape dollars inside inline code spans', () => {
    expect(normalizeFilePreviewMath('Run `echo $HOME` now')).toBe('Run `echo $HOME` now')
  })

  it('normalizes latex delimiters to dollar math', () => {
    // `\(…\)` and `\[…\]` are rewritten to `$…$` / `$$…$$` so remark-math parses them.
    expect(normalizeFilePreviewMath('A formula \\(x + 1\\) inline.')).toBe('A formula $x + 1$ inline.')
  })

  it('leaves ```math fences untouched (rehype renders language-math directly)', () => {
    const input = ['```math', 'E = mc^2', '```'].join('\n')

    expect(normalizeFilePreviewMath(input)).toBe(input)
  })

  it('does not strip citation markers or autolink urls (chat-only transforms omitted)', () => {
    const input = 'See [3] and https://example.com'

    const output = normalizeFilePreviewMath(input)

    // A chat message would autolink the URL and strip the [3] citation marker;
    // a file's prose must stay verbatim.
    expect(output).toBe(input)
  })

  it('does not strip reasoning blocks (author content, not model output)', () => {
    const input = '<reasoning>keep me</reasoning>'

    expect(normalizeFilePreviewMath(input)).toBe(input)
  })

  it('skips normalizeMathDelimiters on plain prose while still rewriting every math trigger', async () => {
    const normalizeMathDelimitersSpy = vi.fn()
    vi.resetModules()
    vi.doMock('@assistant-ui/react-streamdown', async importOriginal => {
      const actual = await importOriginal<typeof Streamdown>()

      return {
        ...actual,
        normalizeMathDelimiters: (text: string) => {
          normalizeMathDelimitersSpy(text)

          return actual.normalizeMathDelimiters(text)
        }
      }
    })

    try {
      const { normalizeFilePreviewMath: freshNormalize } = await import('@/lib/markdown-preprocess')

      expect(freshNormalize('Plain prose with **bold**, `code`, and no math at all.')).toBe(
        'Plain prose with **bold**, `code`, and no math at all.'
      )
      expect(freshNormalize('Rent is $500 per month.')).toBe('Rent is \\$500 per month.')
      expect(normalizeMathDelimitersSpy).not.toHaveBeenCalled()

      expect(freshNormalize('Inline [/inline]x+1[/inline] tag.')).toBe('Inline $x+1$ tag.')
      expect(freshNormalize('Display [/math]x^2[/math] tag.')).toBe('Display $$x^2$$ tag.')
      expect(freshNormalize('Bracket \\[a + b\\] display.')).toBe('Bracket $$a + b$$ display.')
      expect(freshNormalize('Inline \\(a + b\\) form.')).toBe('Inline $a + b$ form.')
      expect(normalizeMathDelimitersSpy).toHaveBeenCalledTimes(4)
    } finally {
      vi.doUnmock('@assistant-ui/react-streamdown')
      vi.resetModules()
    }
  })
})
