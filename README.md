# nZip

nZip is a convenient tool for downloading doujinshi from nhentai.net as an archive.

> [!WARNING]
> This project is not affiliated with or endorsed by nhentai.net. Please use it responsibly.
> This project is intended for educational purposes only and should not be used for any other purposes.

## How to Use

1. **Modify the URL**: To download a doujinshi, simply replace `.net` with `.zip` in the URL. For example, to download the doujinshi at `https://nhentai.net/g/228922`, you would navigate to `https://nhentai.zip/g/228922`.

2. **Direct ID Input**: Alternatively, you can enter the doujinshi ID directly on the nZip homepage to generate your archive.

   Anything else you type there is a search (same syntax as nhentai, e.g. `artist:x language:english -tag:y`), served by the API at `API_URL`.

3. **Download the Archive**: Once you have entered the URL or ID, it will automatically fetch the images and prepare the archive. nZip supports `zip`, `cbz`, `pdf`, and `epub` downloads.

## How nZip Works?

nZip makes a downloadable archive from a gallery code you provide. Here is the simple flow:

- You enter a code to request a download.
- If a ready-made archive already exists for that code, nZip returns the download link right away.
- If not, nZip fetches the gallery images, downloads them, and packs them into a zip file.
- While that work is happening you see progress updates in your browser so you know what's happening.
- When the zip is ready, nZip gives you a link to download it.
- You can also choose `cbz`, `pdf`, or `epub` from the download page.
- The archive is kept temporarily on the server and removed after a short time to save space. With an S3 bucket configured, finished archives are kept there instead, so the next request for the same gallery is ready at once; they are evicted after `ARCHIVE_RETENTION_DAYS` without a download, and the least recently downloaded go first once the bucket passes `ARCHIVE_MAX_GB`.
- Pages the image host no longer has are left out, and the download page says how many; a gallery with no pages left cannot be downloaded. Such incomplete archives are not kept in S3, since the pages may come back.
- If something goes wrong, nZip shows a clear error message and you can try again.

That's it - enter a code, watch progress, and download the archive in the format you want.

## Running the Project

### Using Docker

Install Docker (if you haven't already) with the following curl or wget:

```bash
curl -o- https://get.docker.com | bash
```

```bash
wget -qO- https://get.docker.com | bash
```

Next, create a directory for the Docker configuration files:

```bash
mkdir nzip
cd nzip
```

Then, copy the [compose.yml](compose.yml) file into the `nzip` directory.

Copy the [.env.example](.env.example) file into the `nzip` directory and rename it to `.env`, then open it in your favorite text editor and configure the environment variables.

To run in cluster mode, uncomment the `command` line in [compose.yml](compose.yml) and set the worker count.

Then, run the following command to run the Docker container:

```bash
docker compose up
```

Or use the following command to run the container in the background:

```bash
docker compose up -d
```

The nZip service should now be running on port 3000.

The `nzip-cache` volume holds the session database, the archive index and downloads in progress, so they survive restarts, image updates and rebuilds.

The container starts as root only to hand that volume to the unprivileged `bun` user (volumes from images before 1.15.4 hold root-owned files), then runs as `bun`.

### Configuration

Every variable lives in `.env`.

| Variable                                                                                         | Default                 | What it does                                                                                                                                                  |
| ------------------------------------------------------------------------------------------------ | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `HOST`                                                                                           | `http://localhost:3000` | Public origin used to build download links                                                                                                                    |
| `PORT`                                                                                           | `3000`                  | Port the server listens on                                                                                                                                    |
| `API_URL`                                                                                        | —                       | **Required.** Gallery API, absolute URL                                                                                                                       |
| `IMAGE_URL`                                                                                      | —                       | **Required.** Image host, absolute URL                                                                                                                        |
| `CONCURRENT_IMAGE_DOWNLOADS`                                                                     | `32`                    | Parallel image fetches per gallery                                                                                                                            |
| `CONCURRENT_PDF_BUILDS`                                                                          | `1`                     | Parallel PDF builds per instance, split between cluster workers (at least 1 each); extra PDFs wait in their own queue                                         |
| `RATE_LIMIT`                                                                                     | `10`                    | WebSocket upgrades per minute per client; `0` disables                                                                                                        |
| `WS_BLOCK_REJECTS`                                                                               | `5`                     | Refused WebSocket upgrades a client retries within a minute before its `Retry-After` is over, before it is blocked; `0` never blocks                          |
| `WS_BLOCK_SECONDS`                                                                               | `600`                   | How long a blocked client gets `429` with `Retry-After` without any work                                                                                      |
| `SEARCH_RATE_LIMIT`                                                                              | `20`                    | Searches per minute per client, after a burst of 1.5× this; `0` disables                                                                                      |
| `SEARCH_HOURLY_LIMIT`                                                                            | `300`                   | Searches per hour per client; `0` disables                                                                                                                    |
| `MAX_ACTIVE_DOWNLOADS`                                                                           | `16`                    | Galleries one instance downloads at once, split between the workers of a cluster; further starts wait in line; `0` disables                                   |
| `MAX_DOWNLOADS_PER_IP`                                                                           | `4`                     | Galleries one client has downloading at once on one instance, split between the workers of a cluster; further starts wait in line; `0` disables               |
| `MAX_DOWNLOADS_PER_IP_HOUR`                                                                      | `0`                     | New downloads a client may start per hour, split between cluster workers; over it the start is refused; stored archives do not count; `0` disables            |
| `CRAWLER_SEQUENTIAL_THRESHOLD`                                                                   | `0`                     | Galleries with ascending ids a client starts within an hour before its starts wait behind all others in line (2 or more); `0` disables                        |
| `MAX_GALLERY_PAGES`                                                                              | `5000`                  | Galleries with more pages are refused with an error                                                                                                           |
| `DOWNLOAD_MISS_LIMIT`                                                                            | `30`                    | File link requests per minute per client for archives that do not exist; over it the answer is 429; `0` disables                                              |
| `MAX_STREAMS_PER_IP`                                                                             | `16`                    | File downloads one client has open at once; over it the answer is 429; `0` disables                                                                           |
| `TRUST_X_FORWARDED_FOR`                                                                          | `false`                 | Read the client address from trusted proxies                                                                                                                  |
| `TRUSTED_PROXIES`                                                                                | —                       | Comma-separated IPs or CIDRs of those proxies                                                                                                                 |
| `LOG_CLIENT_IP`                                                                                  | `false`                 | Log raw client IPs instead of salted hash tags                                                                                                                |
| `LOG_CLIENT_SALT`                                                                                | random                  | Keeps the hash tags stable across restarts and instances                                                                                                      |
| `LOG_FORMAT`                                                                                     | `text`                  | `json` writes one JSON object per log line                                                                                                                    |
| `S3_ENDPOINT`, `S3_BUCKET`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_PREFIX` | —                       | Keep finished archives in S3; without `S3_BUCKET` they stay on local disk                                                                                     |
| `S3_VIRTUAL_HOSTED_STYLE`                                                                        | `false`                 | Address the bucket as `bucket.endpoint` instead of `endpoint/bucket`                                                                                          |
| `S3_PART_SIZE_MB`                                                                                | `64`                    | Archives up to this many MB upload as one request instead of 5 MB parts (5 to 5120)                                                                           |
| `S3_LOOKUP_TIMEOUT_MS`                                                                           | `1500`                  | Milliseconds a download start waits for the bucket to say whether an archive exists; after that it counts as not stored and the download proceeds (`0` waits) |
| `S3_UPLOAD_CONCURRENCY`                                                                          | `3`                     | Archive uploads running at once per instance; the rest wait                                                                                                   |
| `S3_UPLOADS_PAUSED`                                                                              | `false`                 | `true` = no uploads and no evictions; archives stay on local disk until their session ends                                                                    |
| `ARCHIVE_RETENTION_DAYS`                                                                         | `7`                     | Days without a download before an archive is evicted from S3 (`0` = never)                                                                                    |
| `ARCHIVE_MAX_GB`                                                                                 | `0`                     | Size cap for S3 archives, least recently downloaded go first (`0` = no cap)                                                                                   |
| `ARCHIVE_FSYNC`                                                                                  | `true`                  | Sync each finished archive to disk before it is renamed in; `false` skips the wait on ZFS, where a rename follows the write                                   |
| `DRAIN_TIMEOUT_SECONDS`                                                                          | `60`                    | How long a stopping instance lets running downloads finish; the whole shutdown takes up to this + 25 s, so keep `stop_grace_period` above that                |
| `ANALYTICS`                                                                                      | —                       | HTML inserted into `<head>` as is                                                                                                                             |
| `CONTENT_SECURITY_POLICY`                                                                        | derived                 | Policy of the pages; by default it allows `API_URL`, `IMAGE_URL` and the URLs in `ANALYTICS`. A full policy replaces it, `off` sends none                     |
| `NZIP_RUN_AS_ROOT`                                                                               | `false`                 | Docker only: keep running as root instead of the `bun` user                                                                                                   |
| `NODE_ENV`                                                                                       | `development`           | `development` (live reload) or `production`                                                                                                                   |

A number that does not parse (say `RATE_LIMIT=1O`) stops the start with an error naming the variable.

### Analytics

`ANALYTICS` takes the tracker's script tag. For nZip Analytics (Umami compatible) use:

```env
ANALYTICS=<script defer src="https://api.nhentai.zip/script.js" data-website-id="YOUR-ID" data-do-not-track="true"></script>
```

The derived `CONTENT_SECURITY_POLICY` allows the script's origin in `script-src` and `connect-src` (it posts to `<origin>/api/send`). `data-do-not-track="true"` makes the tracker skip browsers that send Do Not Track; nZip shows no consent banner and sets no cookies or storage for analytics. Without `ANALYTICS`, or with the script blocked, nothing is sent.

Besides page views the pages send these events through `umami.track` (`Server/Scripts/Shared/Track.ts`). Calls made before the script loaded wait up to 10 s (at most 20), identical events within 500 ms count once, and data holds numbers and short strings only, never search text or titles.

| Event                 | Data                                                         | When                                                                                                                                          |
| --------------------- | ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `download_start`      | `gallery`, `format`, `source` (`page` or `card`)             | A download starts (the download page, a search result button)                                                                                 |
| `download_ready`      | `gallery`, `format`, `pages`, `missing`, `seconds`, `source` | The archive is ready in the chosen format; `missing` pages were left out, `seconds` since the start (0.1 s)                                   |
| `file_download`       | `gallery`, `format`, `source`, `auto`                        | The file is handed to the browser; `auto` is 1 for the automatic start after finishing, 0 for a click on the button or card                   |
| `download_error`      | `gallery`, `format`, `stage`, `source`                       | A download failed; `stage` is `connect`, `download`, `pack` or `rate_limited`                                                                 |
| `format_change`       | `gallery`, `from`, `to`                                      | The format select on the download page changed                                                                                                |
| `search`              | `sort`, `page`, `results`, `length`, `kind`                  | A search results page is shown; `results` is the total found, `length` the query length, `kind` its class (`tag`, `japanese`, `long`, `text`) |
| `search_rate_limited` | `seconds`                                                    | A search was answered 429                                                                                                                     |
| `batch_download`      | `count`, `format`                                            | "Download all on this page"                                                                                                                   |
| `copy_link`           | `gallery`                                                    | Copy link on the download page                                                                                                                |
| `pref_change`         | `key`, `value`                                               | `language` (its code), `theme` (`light`, `dark`, `system`), `blur` or `notify` (`on`, `off`)                                                  |
| `history_clear`       | —                                                            | The download history was cleared                                                                                                              |
| `shortcut`            | `key`                                                        | A keyboard shortcut was used (`/`, `d`, `ArrowLeft`, `ArrowRight`)                                                                            |
| `ws_reconnect`        | `attempt`                                                    | A download socket reconnected after `attempt` tries                                                                                           |

`gallery` is the numeric gallery ID.

With the Umami-compatible snippet above, the server sends `ws_rejected` to the same collector in one-minute batches. Sum `count` in event data for the total, or `rate_limited` and `blocked` for the breakdown. Each batch carries the `server` tag and aggregate counts. `nzip_ws_upgrade_rejected_total` is the live Prometheus counter.

**Behind a reverse proxy or CDN, set `TRUST_X_FORWARDED_FOR=true` and `TRUSTED_PROXIES`**, or every request appears to come from the proxy and all visitors share one rate-limit bucket. List only the proxies themselves: a catch-all such as `0.0.0.0/0` lets anyone pick their own address. Behind Cloudflare the address comes from `CF-Connecting-IP`; otherwise it is the last `X-Forwarded-For` entry that is not a trusted proxy.

A gallery page accepts `?format=zip|cbz|pdf|epub` to preselect the archive format.

### Updating without downtime

[compose.ha.yml](compose.ha.yml) runs two instances that share the cache volume behind Caddy ([Caddyfile](Caddyfile)). Start it with `docker compose -f compose.ha.yml up -d`, and update with:

```bash
sh Scripts/rolling-update.sh
```

The stack also runs two `cloudflared` connectors for a Cloudflare Tunnel: create a remotely managed tunnel, point its public hostname at `http://nzip-lb:80`, and set `TUNNEL_TOKEN` in `.env`. Remove the `cloudflared` service if you put nZip behind something else.

The home page, search pages and gallery pages send `Cache-Control: public, max-age=0, s-maxage=120, stale-while-revalidate=60` when the visitor has no `language` cookie. Browsers revalidate; a Cloudflare Cache Rule for `/`, `/search` and `/g/*` with edge TTL set to use the origin Cache-Control keeps them for two minutes and refreshes them in the background for one more.

It replaces one instance at a time. A stopping instance fails its `/healthz` check, lets running downloads finish for up to `DRAIN_TIMEOUT_SECONDS` (archive downloads already sending get 15 s more), then hands the rest over: browsers reconnect on their own and the other instance resumes from the images already downloaded. `/healthz` also fails while a core worker does not answer.

Caddy listens twice: `:80` is for `cloudflared` only and is not published, so the `CF-Connecting-IP` it receives is Cloudflare's; `:81` is the LAN port (`NZIP_PORT`, default 3000), which drops `CF-Connecting-IP` and `X-Forwarded-For`, so nobody on the LAN can claim another client's address.

Cleanup jobs (orphaned download directories, archive eviction, the index rebuild) run on one instance at a time: they hold a lease in `Cache/leases.db` on the shared volume, and the other instance takes over when the holder stops.

### Metrics

`/metrics` serves Prometheus metrics, but only to requests that did not come through Cloudflare (no `CF-Connecting-IP`) from private addresses. Behind [compose.ha.yml](compose.ha.yml) scrape each instance through the LAN port:

```yaml
scrape_configs:
  - job_name: nzip
    metrics_path: /metrics/nzip-a # and a second target with /metrics/nzip-b
    static_configs:
      - targets: ['docker-host:3000']
```

Among them: `nzip_ws_sessions`, `nzip_ws_clients`, `nzip_downloads_in_flight`, `nzip_download_queue_length`, `nzip_download_queue_wait_seconds`, `nzip_download_streams_active`, `nzip_core_restarts_total`, `nzip_core_up`, `nzip_s3_requests_total` and `nzip_s3_request_duration_seconds`, `nzip_archive_evicted_bytes_total`, `nzip_archive_lookups_total{result="hit|miss"}`, `nzip_rate_limited_total{kind="search|ws_upgrade|ws_message"}`, `nzip_ws_upgrade_rejected_total{reason="rate_limit|blocked"}`, `nzip_ws_clients_blocked_total`, `nzip_archive_lookup_timeouts_total`, `nzip_downloads_refused_total{reason="ip_hourly_cap"}`, `nzip_crawler_detections_total`, `nzip_crawler_starts_queued_total`, `nzip_clients_over_downloads_hour{over}`, `nzip_metadata_cache_total` and `nzip_http_requests_total{route,method,status}`. Requests for `/healthz` and `/metrics` are not logged.

Download outcomes are counted once per download run, on the instance that ran it; an instance that relays another one's download counts nothing:

| Metric                             | Labels                                                                                       | Counts                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ---------------------------------- | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `nzip_downloads_total`             | `result`: `completed`, `partial`, `failed`, `stopped`, `archive_hit`, `not_found`, `refused` | Download runs by result. `refused` hit `MAX_DOWNLOADS_PER_IP_HOUR`, `partial` left missing pages out, `stopped` was cut off because the client left (a run handed to another instance on shutdown or a lost lock counts there, with its own result, so each download counts once), `archive_hit` was served from a stored archive without downloading, `not_found` asked for a gallery that does not exist                                                                                                                               |
| `nzip_download_failures_total`     | `stage`: `metadata`, `images`, `pack`, `internal`                                            | Failed runs by stage; the sum equals `result="failed"`. `metadata` is the gallery data (mismatch, over `MAX_GALLERY_PAGES`, image paths outside the image host), `images` is no page fetched, `pack` is the archive build, `internal` is an unexpected error. The `download_error` analytics stages `connect` and `rate_limited` happen before a run starts; `nzip_ws_upgrade_rejected_total` and `nzip_rate_limited_total` cover the refused connections, and the analytics `download` stage is `metadata`, `images` or `internal` here |
| `nzip_format_builds_total`         | `format`: `zip`, `cbz`, `pdf`, `epub`; `result`: `ready`, `cached`, `failed`                 | Format requests after a download: built now, already stored, or failed. Clients that join a build in progress count once                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `nzip_download_duration_seconds`   | none                                                                                         | Histogram of seconds from the start of a run to its link, for `completed`, `partial` and `archive_hit` runs (buckets 1 to 600 s)                                                                                                                                                                                                                                                                                                                                                                                                         |
| `nzip_download_pages`              | none                                                                                         | Histogram of the page count of each gallery a run downloads images for, plus galleries over `MAX_GALLERY_PAGES` (buckets 10 to 1000); refused runs and archive hits are not recorded                                                                                                                                                                                                                                                                                                                                                     |
| `nzip_download_queue_length`       | none (gauge)                                                                                 | Download starts waiting for a slot of the instance, behind `MAX_ACTIVE_DOWNLOADS` or `MAX_DOWNLOADS_PER_IP`; starts of detected crawlers are included                                                                                                                                                                                                                                                                                                                                                                                    |
| `nzip_download_queue_wait_seconds` | none                                                                                         | Histogram of seconds from joining the line to the start of the download (buckets 1 to 300 s); starts that leave the line without running are not recorded                                                                                                                                                                                                                                                                                                                                                                                |

#### Heavy clients

A few clients make most downloads: sequential id crawls and scripts. Two settings, both off by default, give real users priority over them.

`MAX_DOWNLOADS_PER_IP_HOUR` caps the downloads one client starts per rolling hour (at most 1000). A start over the cap gets an error that says when to retry, and the page shows it. Galleries that are already packed are served as before and do not count, and clients behind a private or unknown address are exempt.

`CRAWLER_SEQUENTIAL_THRESHOLD` finds clients that start galleries in ascending order (each id up to 10 above the last of its run, any number of interleaved runs). For the next hour their starts go behind every other start in the download queue; with a free slot they start at once.

`nzip_clients_over_downloads_hour{over="N"}` counts the clients that started at least N downloads in the last hour, with no addresses, so a cap can be picked from the graph before it is set. `nzip_downloads_refused_total`, `nzip_crawler_detections_total` and `nzip_crawler_starts_queued_total` count what the two settings do.

WebSocket rate limits are kept per instance; Caddy sends one URL to one instance, and `/search` per client, so in practice a client meets one set of limits.

### Using Bun

Follow the instructions in the [Development](#development) section to run the project locally.

## Development

nZip is built using [TypeScript](https://www.typescriptlang.org/) and [Bun](https://bun.sh/). Downloads, archive builds and the session store run in two Bun workers (`Server/Core/`).

### Requirements

- [Bun](https://bun.sh/) 1.5 or later

### Run locally

Clone the repository and execute the following commands after configuring the `.env` file:

```bash
bun install
bun start
```

### Optional scripts

- `bun test` - Run the tests in `Tests/`
- `bun run typecheck` - Type check
- `bun run format` - Format with `bun fmt`
- `bun run dev:docker` - Build and run the development Docker stack

## License

This project is licensed under the MIT License. See the [LICENSE](./LICENSE) file for more details.
