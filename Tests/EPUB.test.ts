import './env'
import { describe, expect, test } from 'bun:test'

import { escapeXML } from '../Server/Core/EPUB'

describe('escapeXML', () => {
  test('markup characters become entities', () => {
    expect(escapeXML(`<a href="x">Tom & 'Jerry'</a>`)).toBe('&lt;a href=&quot;x&quot;&gt;Tom &amp; &apos;Jerry&apos;&lt;/a&gt;')
  })

  test('characters XML 1.0 forbids are dropped, tab and newline kept', () => {
    expect(escapeXML('a\u0000b\u0008c\u000bd\u001fe\uffff\tf\ng')).toBe('abcde\tf\ng')
  })
})
