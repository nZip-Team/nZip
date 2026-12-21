export type SearchKind = 'tag' | 'japanese' | 'long' | 'text'

// The nhentai query syntax of the nZip API: a namespace (tag:, artist:, pages:>20 ...), a quoted term or a -exclusion
const TAG_SYNTAX = /(?:^|\s)-\S|"|(?:^|\s)(?:tags?|artists?|groups?|parody|parodies|characters?|language|languages|categor(?:y|ies)|pages|favorites|uploaded|title|jtitle):/i
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u
const LONG_QUERY = 21

/**
 * Class of a search query, for the analytics event: the text itself is never recorded
 * @param query Trimmed search query
 * @returns tag for search syntax, japanese for CJK text, long for 21+ characters, text otherwise
 */
export function searchKind(query: string): SearchKind {
  if (TAG_SYNTAX.test(query)) return 'tag'
  if (CJK.test(query)) return 'japanese'
  return query.length >= LONG_QUERY ? 'long' : 'text'
}
