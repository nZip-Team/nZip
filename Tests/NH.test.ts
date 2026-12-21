import './env'
import { afterAll, afterEach, beforeAll, describe, expect, setSystemTime, test } from 'bun:test'

import nh from '../Server/Tools/nh'

let hits: string[] = []
let respond: (path: string) => Response | Promise<Response>
let server: ReturnType<typeof Bun.serve>
let api: nh

beforeAll(() => {
  server = Bun.serve({
    port: 0,
    fetch: (req) => {
      const url = new URL(req.url)
      hits.push(url.pathname + url.search)
      return respond(url.pathname)
    }
  })
})

afterAll(() => {
  void server.stop(true)
})

afterEach(() => {
  setSystemTime()
})

const gallery = (id: number) => ({ id, media_id: String(id), title: { english: `G${id}`, japanese: '', pretty: '' }, num_pages: 1, pages: [{ number: 1, path: 'p', width: 1, height: 1, thumbnail: 't', thumbnail_width: 1, thumbnail_height: 1 }], tags: [{ id: 3 }], cover: { path: 'c' }, thumbnail: { path: 't' }, comments: [{ id: 1 }], related: [{ id: 2 }] })

const reset = () => {
  hits = []
  api = new nh(`http://127.0.0.1:${server.port}/`)
  respond = (path) => Response.json(gallery(Number(path.split('/').pop())))
}

describe('nh', () => {
  test('concurrent lookups of one gallery make one request, later ones none', async () => {
    reset()
    respond = async (path) => {
      await Bun.sleep(20)
      return Response.json(gallery(Number(path.split('/').pop())))
    }
    const results = await Promise.all([api.get(7), api.get('7'), api.get(7)])
    expect(results.map((r) => r.id)).toEqual([7, 7, 7])
    await api.get(7)
    expect(hits).toEqual(['/api/v2/galleries/7'])
  })

  test('gallery metadata lasts an hour while searches expire after a minute', async () => {
    reset()
    respond = (path) => Response.json(path === '/api/v2/search' ? { result: [], total: 0 } : gallery(7))
    const now = Date.parse('2026-12-20T00:00:00Z')
    setSystemTime(new Date(now))
    await api.get(7)
    await api.search('english')

    setSystemTime(new Date(now + 60_000))
    await api.search('english')
    setSystemTime(new Date(now + 3_599_999))
    await api.get(7)
    expect(hits).toEqual(['/api/v2/galleries/7', '/api/v2/search?query=english&page=1', '/api/v2/search?query=english&page=1'])

    setSystemTime(new Date(now + 3_600_000))
    await api.get(7)
    expect(hits).toHaveLength(4)
    expect(hits.at(-1)).toBe('/api/v2/galleries/7')
  })

  test('a cached gallery drops the parts nothing reads', async () => {
    reset()
    const data = await api.get(8)
    expect(data.title.english).toBe('G8')
    expect([data.comments, data.related, data.tags, data.cover, data.thumbnail]).toEqual([undefined, undefined, undefined, undefined, undefined])
    expect([data.pages[0]!.thumbnail, data.pages[0]!.thumbnail_width, data.pages[0]!.thumbnail_height]).toEqual([undefined, undefined, undefined])
    expect(data.pages[0]!.path).toBe('p')
  })

  test.each([
    ['no pages', { pages: [] }],
    ['fewer pages than num_pages', { num_pages: 2 }]
  ])('a gallery with %s is not cached', async (_name, patch) => {
    reset()
    respond = (path) => Response.json({ ...gallery(Number(path.split('/').pop())), ...patch })
    expect((await api.get(12)).id).toBe(12)
    expect((await api.get(12)).id).toBe(12)
    expect(hits).toHaveLength(2)

    respond = (path) => Response.json(gallery(Number(path.split('/').pop())))
    await api.get(12)
    await api.get(12)
    expect(hits).toHaveLength(3)
  })

  test('a 404 is remembered for a few seconds, then asked again', async () => {
    reset()
    setSystemTime(new Date('2026-12-20T00:00:00Z'))
    respond = () => new Response('{"error":"does not exist"}', { status: 404 })
    await expect(api.get(404)).rejects.toThrow('status: 404')
    await expect(api.get(404)).rejects.toThrow('status: 404')
    expect(hits).toHaveLength(1)

    setSystemTime(new Date('2026-12-20T00:00:11Z'))
    respond = (path) => Response.json(gallery(Number(path.split('/').pop())))
    expect((await api.get(404)).id).toBe(404)
    expect(hits).toHaveLength(2)
  })

  test('other failures are not remembered', async () => {
    reset()
    respond = () => new Response('busy', { status: 503 })
    await expect(api.get(9)).rejects.toThrow('status: 503')
    respond = (path) => Response.json(gallery(Number(path.split('/').pop())))
    expect((await api.get(9)).id).toBe(9)
    expect(hits).toHaveLength(2)
  })

  test('an error body on a 200 is thrown and not cached', async () => {
    reset()
    respond = () => Response.json({ error: 'does not exist' })
    await expect(api.get(10)).rejects.toThrow('does not exist')
    await expect(api.get(10)).rejects.toThrow('does not exist')
    expect(hits).toHaveLength(2)
  })

  test('searches share one request per query, page and sort', async () => {
    reset()
    respond = async () => {
      await Bun.sleep(10)
      return Response.json({ result: [], num_pages: 1, per_page: 25, total: 0 })
    }
    await Promise.all([api.search('english'), api.search('english', 1), api.search('english', 2), api.search('english', 1, 'popular')])
    expect(hits.sort()).toEqual(['/api/v2/search?query=english&page=1', '/api/v2/search?query=english&page=1&sort=popular', '/api/v2/search?query=english&page=2'])
  })

  test('redirects are errors and the target is never fetched', async () => {
    reset()
    respond = (path) => (path.startsWith('/api/') ? new Response(null, { status: 302, headers: { Location: `http://127.0.0.1:${server.port}/elsewhere` } }) : Response.json(gallery(1)))
    await expect(api.get(11)).rejects.toThrow()
    expect(hits).toEqual(['/api/v2/galleries/11'])
  })

  test('the API is asked for an uncompressed body', async () => {
    reset()
    const encodings: (string | null)[] = []
    server.reload({
      fetch: (req) => {
        encodings.push(req.headers.get('accept-encoding'))
        return Response.json(gallery(12))
      }
    })
    await api.get(12)
    server.reload({ fetch: (req) => (hits.push(new URL(req.url).pathname), respond(new URL(req.url).pathname)) })
    expect(encodings).toEqual(['identity'])
  })

  test('a body over the limit is rejected by its length, streamed, or compressed', async () => {
    reset()
    const big = 3 * 1024 * 1024
    respond = () => new Response(Buffer.alloc(big, 32))
    await expect(api.get(13)).rejects.toThrow('too large')

    respond = () =>
      new Response(
        new ReadableStream({
          start(controller) {
            for (let i = 0; i < 48; i++) controller.enqueue(Buffer.alloc(big / 48, 32))
            controller.close()
          }
        })
      )
    await expect(api.get(14)).rejects.toThrow('too large')

    respond = () => new Response(Bun.gzipSync(Buffer.alloc(big * 4, 32)), { headers: { 'Content-Encoding': 'gzip' } })
    await expect(api.get(15)).rejects.toThrow('too large')
  })

  test('a streamed body under the limit is parsed', async () => {
    reset()
    const text = JSON.stringify(gallery(16))
    respond = () =>
      new Response(
        new ReadableStream({
          async start(controller) {
            controller.enqueue(Buffer.from(text.slice(0, 30)))
            await Bun.sleep(5)
            controller.enqueue(Buffer.from(text.slice(30)))
            controller.close()
          }
        })
      )
    expect((await api.get(16)).id).toBe(16)
  })

  test('an oversized error body still reports the status', async () => {
    reset()
    respond = () => new Response(Buffer.alloc(1024 * 1024, 120), { status: 503 })
    await expect(api.get(17)).rejects.toThrow('status: 503')
  })

  test('ids that are not digits never reach the API', async () => {
    reset()
    await expect(api.get('../x')).rejects.toThrow('Invalid gallery ID')
    expect(hits).toHaveLength(0)
  })
})
