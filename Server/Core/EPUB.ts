import path from 'path'
import type { BunFile } from 'bun'

import { abortReason } from './Async'

interface PageEntry {
  pageID: string
  pageHref: string
  label: string
  imageID: string
  imageHref: string
  imageMedia: string
}

const CONTAINER_XML = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles>
    <rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/>
  </rootfiles>
</container>
`

const STYLE_CSS = `html, body {
  margin: 0;
  padding: 0;
  background: #111;
}

body {
  text-align: center;
}

.page {
  margin: 0;
  padding: 0;
}

img {
  display: block;
  width: 100%;
  height: auto;
}
`

const XML_ESCAPES: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }

export function escapeXML(text: string): string {
  // Characters XML 1.0 forbids make a reader reject the whole file
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '').replace(/[&<>"']/g, (char) => XML_ESCAPES[char] ?? char)
}

export function epubIdentifier(src: string): string {
  return `urn:nzip:${new Bun.CryptoHasher('sha1').update(src).digest('hex')}`
}

export function epubMediaType(fileName: string): string {
  switch (path.extname(fileName).toLowerCase()) {
    case '.gif':
      return 'image/gif'
    case '.jpeg':
    case '.jpg':
      return 'image/jpeg'
    case '.png':
      return 'image/png'
    case '.webp':
      return 'image/webp'
    default:
      return 'application/octet-stream'
  }
}

function pageXHTML(pageNumber: number, imageSrc: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.1//EN" "http://www.w3.org/TR/xhtml11/DTD/xhtml11.dtd">
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="en" lang="en">
  <head>
    <title>Page ${pageNumber}</title>
    <meta http-equiv="Content-Type" content="application/xhtml+xml; charset=UTF-8"/>
    <link rel="stylesheet" type="text/css" href="../style.css"/>
  </head>
  <body>
    <div class="page">
      <img src="${escapeXML(imageSrc)}" alt="Page ${pageNumber}"/>
    </div>
  </body>
</html>
`
}

function tocNCX(title: string, identifier: string, entries: PageEntry[]): string {
  const navPoints = entries
    .map(
      (entry, i) => `    <navPoint id="navPoint-${i + 1}" playOrder="${i + 1}">
      <navLabel><text>${escapeXML(entry.label)}</text></navLabel>
      <content src="${escapeXML(entry.pageHref)}"/>
    </navPoint>
`
    )
    .join('')
  return `<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
  <head>
    <meta name="dtb:uid" content="${escapeXML(epubIdentifier(identifier))}"/>
    <meta name="dtb:depth" content="1"/>
    <meta name="dtb:totalPageCount" content="0"/>
    <meta name="dtb:maxPageNumber" content="0"/>
  </head>
  <docTitle><text>${escapeXML(title)}</text></docTitle>
  <navMap>
${navPoints}  </navMap>
</ncx>
`
}

function contentOPF(title: string, identifier: string, entries: PageEntry[]): string {
  // OPF 2.0 spells the cover this way; properties="cover-image" is EPUB 3
  const cover = entries[0] ? `    <meta name="cover" content="${escapeXML(entries[0].imageID)}"/>\n` : ''
  const manifest = entries.map((entry) => `    <item id="${entry.pageID}" href="${escapeXML(entry.pageHref)}" media-type="application/xhtml+xml"/>\n    <item id="${entry.imageID}" href="${escapeXML(entry.imageHref)}" media-type="${entry.imageMedia}"/>\n`).join('')
  const spine = entries.map((entry) => `    <itemref idref="${entry.pageID}"/>\n`).join('')
  return `<?xml version="1.0" encoding="UTF-8"?>
<package version="2.0" unique-identifier="bookid" xmlns="http://www.idpf.org/2007/opf">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">${escapeXML(epubIdentifier(identifier))}</dc:identifier>
    <dc:title>${escapeXML(title)}</dc:title>
    <dc:creator>nZip</dc:creator>
    <dc:language>en</dc:language>
    <meta name="generator" content="nZip"/>
${cover}  </metadata>
  <manifest>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="style" href="style.css" media-type="text/css"/>
${manifest}  </manifest>
  <spine toc="ncx">
${spine}  </spine>
</package>
`
}

/**
 * Writes an EPUB 2 with one fixed page per image to outPath.
 * Every entry is stored: the images are already compressed, and Bun's deflate would grow those over 1 MiB.
 */
export async function writeEPUB(filePaths: string[], outPath: string, title: string, identifier: string, signal: AbortSignal): Promise<void> {
  // Insertion order is archive order; the mimetype goes first so readers can sniff it at a fixed offset
  const files: Record<string, string | BunFile> = {
    mimetype: 'application/epub+zip',
    'META-INF/container.xml': CONTAINER_XML,
    'OEBPS/style.css': STYLE_CSS
  }

  const entries: PageEntry[] = []
  for (const [i, src] of filePaths.entries()) {
    const number = String(i + 1).padStart(4, '0')
    const pageID = `page-${number}`
    const pageHref = `pages/${pageID}.xhtml`
    const imageHref = `images/${pageID}${path.extname(src).toLowerCase()}`

    files[`OEBPS/${imageHref}`] = Bun.file(src)
    files[`OEBPS/${pageHref}`] = pageXHTML(i + 1, `../${imageHref}`)
    entries.push({ pageID, pageHref, label: `Page ${i + 1}`, imageID: `img-${number}`, imageHref, imageMedia: epubMediaType(imageHref) })
  }

  files['OEBPS/toc.ncx'] = tocNCX(title, identifier, entries)
  files['OEBPS/content.opf'] = contentOPF(title, identifier, entries)

  if (signal.aborted) throw abortReason(signal)
  await Bun.Archive.write(outPath, files, { format: 'zip', compress: 'store' })
}
