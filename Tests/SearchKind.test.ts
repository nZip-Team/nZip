import './env'
import { describe, expect, test } from 'bun:test'

import { searchKind } from '../Server/Tools/SearchKind'

describe('searchKind', () => {
  test.each(['tag:big breasts', 'artist:"some name"', 'language:english', 'parody:railgun', 'pages:>20', 'favorites:>1000', 'uploaded:7d', 'title:"x"', 'ARTIST:x', 'milf -yaoi', '-yaoi', '"big breasts"'])('%s is tag syntax', (query) => {
    expect(searchKind(query)).toBe('tag')
  })

  test.each(['好き', 'メイド', 'ひらがな text', '日本語 学校'])('%s is Japanese', (query) => {
    expect(searchKind(query)).toBe('japanese')
  })

  test('twenty-one characters or more of plain words are long', () => {
    expect(searchKind('a'.repeat(20))).toBe('text')
    expect(searchKind('a'.repeat(21))).toBe('long')
    expect(searchKind('school girl uniform summer beach')).toBe('long')
  })

  test.each(['school', 'school girl', 'x-ray', 'artist', 'pages 20'])('%s is text', (query) => {
    expect(searchKind(query)).toBe('text')
  })

  test('tag syntax wins over length and Japanese', () => {
    expect(searchKind('tag:' + 'a'.repeat(30))).toBe('tag')
    expect(searchKind('artist:好き')).toBe('tag')
  })
})
