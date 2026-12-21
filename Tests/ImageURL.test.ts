import './env'
import { describe, expect, test } from 'bun:test'

import { imageURL } from '../Server/Tools/ImageURL'

const host = 'https://images.example.test'

describe('imageURL', () => {
  test('builds the URL of a page below the image host', () => {
    expect(imageURL('galleries/123/1.webp', host)).toBe('https://images.example.test/galleries/123/1.webp')
    expect(imageURL('/galleries/123/1.webp', host)).toBe('https://images.example.test/galleries/123/1.webp')
  })

  test('refuses what leaves the origin', () => {
    for (const path of ['//evil.test/x.jpg', 'https://evil.test/x.jpg', 'http://images.example.test/x.jpg', 'https://images.example.test@evil.test/x.jpg', `/${String.fromCharCode(92)}evil.test/x.jpg`, 'javascript:alert(1)', 'data:text/plain,x']) {
      expect(imageURL(path, host)).toBeNull()
    }
  })

  test('refuses what leaves the path prefix of the host', () => {
    const prefixed = 'https://cdn.example.test/media'
    expect(imageURL('galleries/1.jpg', prefixed)).toBe('https://cdn.example.test/media/galleries/1.jpg')
    expect(imageURL('../secret.jpg', prefixed)).toBeNull()
    expect(imageURL('a/../../secret.jpg', prefixed)).toBeNull()
    expect(imageURL('/other/1.jpg', prefixed)).toBeNull()
    expect(imageURL('/media/1.jpg', prefixed)).toBe('https://cdn.example.test/media/1.jpg')
    expect(imageURL('%2e%2e/secret.jpg', prefixed)).toBeNull()
  })

  test('refuses an empty or non-string path', () => {
    for (const path of ['', undefined, null, 7, {}]) expect(imageURL(path, host)).toBeNull()
  })
})
