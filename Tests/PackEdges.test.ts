import './env'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'

import fs from 'fs'
import os from 'os'
import path from 'path'

import { withFileLock } from '../Server/Core/ArchiveLock'
import { archivePathWithExt, cleanTempFiles, collectExistingImageFiles, compareArchiveImageNames, extractArchiveImages, isDownloadImageFile, packArchiveFormat, packArchives, pageFileName, validArchiveFilename } from '../Server/Core/Pack'

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(1020, 7), Buffer.from([0xff, 0xd9])])

let root: string
let n = 0
const dir = (name = `d${n++}`) => {
  const p = path.join(root, name)
  fs.mkdirSync(p, { recursive: true })
  return p
}
const names = async (file: string) => [...(await new Bun.Archive(Bun.file(file)).files()).keys()]
const quiet = (action: () => void) => {
  const saved = console.log
  console.log = () => {}
  try {
    action()
  } finally {
    console.log = saved
  }
}

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'nzip-pack-edges-'))
})

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true })
})

describe('names', () => {
  test('a page is named by number with the extension of its URL, whatever the query', () => {
    expect(pageFileName(3, 'https://i.example.test/galleries/1/3.JPG?x=1#y')).toBe('3.jpg')
    expect(pageFileName(12, 'https://i.example.test/a.b.webp')).toBe('12.webp')
    expect(pageFileName(1, '/relative/1.png')).toBe('1.png')
    expect(pageFileName(1, 'plain/2.gif')).toBe('1.gif')
  })

  test('a URL without a known image extension is refused', () => {
    for (const bad of ['https://i.example.test/1', 'https://i.example.test/1.exe', 'https://i.example.test/1.jpg.php', 'https://i.example.test/.jpg/x']) {
      expect(() => pageFileName(1, bad)).toThrow(/unsupported image extension/)
    }
  })

  test('an archive name is one plain file name', () => {
    expect(() => validArchiveFilename('[1] Title.zip')).not.toThrow()
    for (const bad of ['', '.', '..', '../x.zip', '/etc/passwd', 'a/b.zip', 'a\\b.zip', 'dir/']) {
      expect(() => validArchiveFilename(bad)).toThrow(/invalid filename/)
    }
  })

  test('image files are recognised by extension, case aside', () => {
    expect(['a.jpg', 'a.JPEG', 'a.png', 'a.gif', 'a.webp'].every(isDownloadImageFile)).toBe(true)
    expect(['a.zip', 'a.txt', 'a', '.jpg.tmp', 'a.bmp'].some(isDownloadImageFile)).toBe(false)
  })

  test('the archive name swaps only the last extension', () => {
    expect(archivePathWithExt('/d/[1] A.B.zip', '.cbz')).toBe('/d/[1] A.B.cbz')
    expect(archivePathWithExt('/d/noext', '.pdf')).toBe('/d/noext.pdf')
  })

  test('pages sort by number, and anything else by name', () => {
    const sorted = ['10.jpg', '2.jpg', '1.jpg', 'b.jpg', 'a.jpg', '+3.png', '2.png'].sort(compareArchiveImageNames)
    expect(sorted).toEqual(['1.jpg', '2.jpg', '2.png', '+3.png', '10.jpg', 'a.jpg', 'b.jpg'])
    expect(['9.jpg', '10.jpg', '100.jpg'].sort(compareArchiveImageNames)).toEqual(['9.jpg', '10.jpg', '100.jpg'])
    expect(compareArchiveImageNames('1.jpg', '1.jpg')).toBe(0)
    expect(compareArchiveImageNames('1.jpg', '1.png')).toBe(-1)
  })
})

describe('choosing the pages to pack', () => {
  test('from the page list: a page that is missing, empty or unnameable is left out and reported', () => {
    const d = dir()
    fs.writeFileSync(path.join(d, '1.jpg'), JPEG)
    fs.writeFileSync(path.join(d, '2.jpg'), '')
    fs.writeFileSync(path.join(d, '5.png'), JPEG)
    const images = ['https://i/1.jpg', 'https://i/2.jpg', 'https://i/3.jpg', 'https://i/4.exe', 'https://i/5.png']
    const { filePaths, skipped } = collectExistingImageFiles({ hash: 'h', images, downloadDir: d, filename: 'T.zip' })
    expect(filePaths).toEqual([path.join(d, '1.jpg'), path.join(d, '5.png')])
    expect(skipped).toEqual([2, 3, 4])
  })

  test('from the page list with no page present there is nothing to pack', () => {
    const d = dir()
    expect(() => collectExistingImageFiles({ hash: 'h', images: ['https://i/1.jpg'], downloadDir: d, filename: 'T.zip' })).toThrow('no files to pack for h')
  })

  test('without a page list the images of the directory are taken in page order; archives, temp files and folders are not', () => {
    const d = dir()
    for (const name of ['10.jpg', '2.jpg', '1.webp', 'cover.PNG']) fs.writeFileSync(path.join(d, name), JPEG)
    fs.writeFileSync(path.join(d, 'empty.jpg'), '')
    fs.writeFileSync(path.join(d, 'T.zip'), 'zip')
    fs.writeFileSync(path.join(d, '3.jpg.tmp'), 'half')
    fs.mkdirSync(path.join(d, 'folder.jpg'))
    const { filePaths, skipped } = collectExistingImageFiles({ hash: 'h', images: [], downloadDir: d, filename: 'T.zip' })
    expect(filePaths.map((file) => path.basename(file))).toEqual(['1.webp', '2.jpg', '10.jpg', 'cover.PNG'])
    expect(skipped).toEqual([])
  })

  test('without a page list a missing directory or no images is an error naming the gallery', () => {
    expect(() => collectExistingImageFiles({ hash: 'abc', images: [], downloadDir: path.join(root, 'nowhere'), filename: 'T.zip' })).toThrow(/read download directory for abc/)
    expect(() => collectExistingImageFiles({ hash: 'abc', images: [], downloadDir: dir(), filename: 'T.zip' })).toThrow('no files to pack for abc')
  })
})

describe('packing', () => {
  test('the download archive holds the present pages and reports the rest', async () => {
    const d = dir()
    fs.writeFileSync(path.join(d, '1.jpg'), JPEG)
    fs.writeFileSync(path.join(d, '3.jpg'), JPEG)
    const skipped = await packArchives({ hash: 'h', images: ['https://i/1.jpg', 'https://i/2.jpg', 'https://i/3.jpg'], downloadDir: d, filename: 'T.zip' }, AbortSignal.timeout(10000))
    expect(skipped).toEqual([2])
    expect(await names(path.join(d, 'T.zip'))).toEqual(['1.jpg', '3.jpg'])
    expect(fs.readdirSync(d).filter((name) => name.endsWith('.tmp'))).toEqual([])
  })

  test('a failed pack names the step, and a second pack of an existing archive changes nothing', async () => {
    const d = dir()
    await expect(packArchives({ hash: 'h', images: [], downloadDir: d, filename: 'T.zip' }, AbortSignal.timeout(5000))).rejects.toThrow('no files to pack for h')

    fs.writeFileSync(path.join(d, '1.jpg'), JPEG)
    await packArchives({ hash: 'h', images: [], downloadDir: d, filename: 'T.zip' }, AbortSignal.timeout(5000))
    const before = fs.readFileSync(path.join(d, 'T.zip'))
    fs.writeFileSync(path.join(d, '2.jpg'), JPEG)
    await packArchives({ hash: 'h', images: [], downloadDir: d, filename: 'T.zip' }, AbortSignal.timeout(5000))
    expect(fs.readFileSync(path.join(d, 'T.zip')).equals(before)).toBe(true)
  })

  test('a pack that was aborted leaves no archive and no temp file', async () => {
    const d = dir()
    fs.writeFileSync(path.join(d, '1.jpg'), JPEG)
    await expect(packArchives({ hash: 'h', images: [], downloadDir: d, filename: 'T.zip' }, AbortSignal.abort(new Error('stopped')))).rejects.toThrow('stopped')
    expect(fs.readdirSync(d)).toEqual(['1.jpg'])
  })

  test('an unknown format is refused after the pages are checked, and each format has its own file next to the zip', async () => {
    const d = dir()
    fs.writeFileSync(path.join(d, '1.jpg'), JPEG)
    const config = { hash: 'h', images: [], downloadDir: d, filename: 'T.zip' }
    await expect(packArchiveFormat(config, 'rar', AbortSignal.timeout(5000))).rejects.toThrow('unsupported archive format: rar')
    await expect(packArchiveFormat({ ...config, downloadDir: dir() }, 'zip', AbortSignal.timeout(5000))).rejects.toThrow('no files to pack')

    await packArchiveFormat(config, 'zip', AbortSignal.timeout(5000))
    await packArchiveFormat(config, 'cbz', AbortSignal.timeout(5000))
    // The locks are gone with the builds that held them
    expect(fs.readdirSync(d).sort()).toEqual(['1.jpg', 'T.cbz', 'T.zip'])
    expect(await names(path.join(d, 'T.cbz'))).toEqual(['1.jpg'])
  })
})

describe('extraction', () => {
  const store = async (d: string, files: Record<string, string | Uint8Array>, name = 'A.zip') => {
    await Bun.Archive.write(path.join(d, name), files, { format: 'zip', compress: 'store' })
    return path.join(d, name)
  }

  test('a page already on disk is kept as it is, and an empty one is replaced', async () => {
    const d = dir()
    const zip = await store(d, { '1.jpg': JPEG, '2.jpg': JPEG, '3.jpg': JPEG })
    fs.writeFileSync(path.join(d, '1.jpg'), 'my own page')
    fs.writeFileSync(path.join(d, '2.jpg'), '')
    await extractArchiveImages(zip, d)
    expect(fs.readFileSync(path.join(d, '1.jpg'), 'utf8')).toBe('my own page')
    expect(fs.readFileSync(path.join(d, '2.jpg')).equals(JPEG)).toBe(true)
    expect(fs.readFileSync(path.join(d, '3.jpg')).equals(JPEG)).toBe(true)
    expect(fs.readdirSync(d).sort()).toEqual(['1.jpg', '2.jpg', '3.jpg', 'A.zip'])
  })

  test('names with glob characters are extracted as themselves', async () => {
    const d = dir()
    const zip = await store(d, { '[1].jpg': JPEG, '*.png': JPEG, '2.jpg': JPEG })
    await extractArchiveImages(zip, d)
    expect(fs.readdirSync(d).sort()).toEqual(['*.png', '2.jpg', 'A.zip', '[1].jpg'])
  })

  test('extracted pages are readable by other users', async () => {
    const d = dir()
    const zip = await store(d, { '1.jpg': JPEG })
    await extractArchiveImages(zip, d)
    expect(fs.statSync(path.join(d, '1.jpg')).mode & 0o777).toBe(0o644)
  })

  test('an archive with no image is an error, and so is one that is not a zip', async () => {
    const d = dir()
    const empty = await store(d, { 'notes.txt': 'x', 'sub/1.jpg': JPEG }, 'B.zip')
    await expect(extractArchiveImages(empty, d)).rejects.toThrow('no images in B.zip')

    const fake = path.join(d, 'C.zip')
    fs.writeFileSync(fake, 'this is not a zip file at all')
    await expect(extractArchiveImages(fake, d)).rejects.toThrow(/open archive: not a zip archive/)
    await expect(extractArchiveImages(path.join(d, 'absent.zip'), d)).rejects.toThrow(/open archive/)
    expect(fs.readdirSync(d).filter((name) => name.startsWith('.extract-'))).toEqual([])
  })

  test('a zip with a damaged central directory is refused', async () => {
    const d = dir()
    const zip = await store(d, { '1.jpg': JPEG, '2.jpg': JPEG })
    const bytes = fs.readFileSync(zip)
    // The end-of-central-directory record gives the offset of the directory; point it past the end
    const eocd = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
    const outOfBounds = Buffer.from(bytes)
    outOfBounds.writeUInt32LE(bytes.length, eocd + 16)
    fs.writeFileSync(path.join(d, 'oob.zip'), outOfBounds)
    await expect(extractArchiveImages(path.join(d, 'oob.zip'), d)).rejects.toThrow(/central directory out of bounds/)

    const corrupt = Buffer.from(bytes)
    const directory = corrupt.readUInt32LE(eocd + 16)
    corrupt.writeUInt32LE(0, directory)
    fs.writeFileSync(path.join(d, 'bad.zip'), corrupt)
    await expect(extractArchiveImages(path.join(d, 'bad.zip'), d)).rejects.toThrow(/corrupt central directory/)
    expect(fs.existsSync(path.join(d, '1.jpg'))).toBe(false)
  })
})

describe('cleaning', () => {
  const old = new Date(Date.now() - 60 * 60000)
  const age = (file: string) => fs.utimesSync(file, old, old)

  test('an old temp file and an old staging folder go, young ones and pages stay', () => {
    const d = dir()
    fs.writeFileSync(path.join(d, '1.jpg'), JPEG)
    fs.writeFileSync(path.join(d, 'T.zip'), 'done')
    fs.writeFileSync(path.join(d, '.zip.1.tmp'), 'old')
    fs.writeFileSync(path.join(d, '.zip.2.tmp'), 'young')
    fs.mkdirSync(path.join(d, '.extract-old'))
    fs.writeFileSync(path.join(d, '.extract-old', 'x.jpg'), 'x')
    fs.mkdirSync(path.join(d, '.extract-young'))
    fs.mkdirSync(path.join(d, 'keep.tmp.d'))
    age(path.join(d, '.zip.1.tmp'))
    age(path.join(d, '.extract-old'))

    cleanTempFiles(d)
    expect(fs.readdirSync(d).sort()).toEqual(['.extract-young', '.zip.2.tmp', '1.jpg', 'T.zip', 'keep.tmp.d'])
  })

  test('nothing is removed while a build holds a lock in the directory', async () => {
    const d = dir()
    fs.writeFileSync(path.join(d, '.zip.1.tmp'), 'old')
    age(path.join(d, '.zip.1.tmp'))
    await withFileLock(path.join(d, '.zip.lock'), AbortSignal.timeout(5000), async () => {
      cleanTempFiles(d)
      expect(fs.existsSync(path.join(d, '.zip.1.tmp'))).toBe(true)
    })
    cleanTempFiles(d)
    expect(fs.existsSync(path.join(d, '.zip.1.tmp'))).toBe(false)
  })

  test('a directory that is not there is fine', () => {
    quiet(() => cleanTempFiles(path.join(root, 'never-made')))
  })
})
