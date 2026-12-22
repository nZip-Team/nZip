import './env'
import { afterEach, describe, expect, test } from 'bun:test'

import { applyImages, getImagesMode, imagesMode, loadImage } from '../Server/Scripts/Shared/Images'

const globals = globalThis as unknown as { document?: unknown }

afterEach(() => {
  delete globals.document
})

describe('images preference', () => {
  test('the images cookie decides, and the old blur cookie counts until it is written', () => {
    expect(imagesMode('shown', '1')).toBe('shown')
    expect(imagesMode('hidden', '0')).toBe('hidden')
    expect(imagesMode('blurred', '0')).toBe('blurred')
    expect(imagesMode(null, '0')).toBe('shown')
    expect(imagesMode(null, '1')).toBe('blurred')
    expect(imagesMode(null, null)).toBe('blurred')
    expect(imagesMode('junk', null)).toBe('blurred')
    expect(imagesMode('junk', '0')).toBe('shown')
  })

  test('the mode is read from document.cookie', () => {
    const read = (cookie: string) => {
      globals.document = { cookie }
      return getImagesMode()
    }
    expect(read('theme=dark; blur=0')).toBe('shown')
    expect(read('blur=1')).toBe('blurred')
    expect(read('')).toBe('blurred')
    expect(read('blur=0; images=hidden')).toBe('hidden')
    expect(read('images=shown; blur=1')).toBe('shown')
  })

  test('a page switched to hidden drops the sources and a switch back loads them again', () => {
    const attributes = (initial: string | null) => {
      const values = new Map<string, string>(initial === null ? [] : [['src', initial]])
      return {
        dataset: { src: 'a.jpg' },
        getAttribute: (name: string) => values.get(name) ?? null,
        removeAttribute: (name: string) => void values.delete(name),
        set src(value: string) {
          values.set('src', value)
        },
        get src() {
          return values.get('src') ?? ''
        }
      }
    }
    const img = attributes('a.jpg')
    const classes = new Set<string>()
    const toggle = { pressed: '', setAttribute: (_name: string, value: string) => void (toggle.pressed = value) }
    globals.document = {
      documentElement: { classList: { toggle: (name: string, on: boolean) => void (on ? classes.add(name) : classes.delete(name)) } },
      getElementById: () => toggle,
      querySelectorAll: () => [img]
    }

    applyImages('hidden')
    expect([img.src, [...classes], toggle.pressed]).toEqual(['', ['images-hidden'], 'false'])
    applyImages('shown')
    expect([img.src, [...classes], toggle.pressed]).toEqual(['a.jpg', ['images-shown'], 'true'])
    applyImages('blurred')
    expect([img.src, [...classes], toggle.pressed]).toEqual(['a.jpg', [], 'false'])

    // An image that already has its source is left alone
    const loaded = attributes('b.jpg')
    loadImage(loaded as unknown as HTMLImageElement)
    expect(loaded.src).toBe('b.jpg')
  })
})
