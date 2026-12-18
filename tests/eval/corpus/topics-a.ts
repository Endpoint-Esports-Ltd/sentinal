/** Synthetic eval topics, part A (fictional — see topics.ts). */

import type { Topic } from "./topics.js";

export const TOPICS_A: Topic[] = [
  {
    key: "invoice-batching",
    repo: "orbit-api",
    area: "invoice batching",
    files: [
      "services/billing/invoice-runner.ts",
      "services/billing/batch-window.ts",
      "services/billing/pdf-render.ts",
    ],
    idents: ["buildInvoiceBatch", "invoice_batch_window", "InvoiceRunner"],
    aspects: [
      {
        title: "Invoices are grouped per tenant before rendering",
        doc: "Invoices are grouped per tenant before rendering so one slow tenant cannot delay everybody else.",
        para: "why do we group invoices by customer account before generating them",
      },
      {
        title: "Batch window is fifteen minutes",
        doc: "The invoice batch window stays open fifteen minutes to collect late usage records before closing.",
        para: "how long do we wait for late usage before closing an invoice batch",
      },
    ],
    d: "bills bundled by client prior to producing documents",
    errors: [
      {
        line: "InvoiceRunner: batch window closed before all invoices were rendered",
        fix: "Extended invoice_batch_window to wait for the slowest tenant.",
      },
      {
        line: "TypeError: cannot read properties of undefined (reading 'lineItems')",
        fix: "Guarded buildInvoiceBatch against tenants without usage.",
      },
    ],
  },
  {
    key: "token-refresh",
    repo: "orbit-api",
    area: "access token refresh",
    files: [
      "packages/auth/token-refresher.ts",
      "packages/auth/clock-skew.ts",
      "packages/auth/session-store.ts",
    ],
    idents: ["refreshAccessToken", "token_skew_seconds", "TokenRefresher"],
    aspects: [
      {
        title: "Access tokens refresh one minute early",
        doc: "Access tokens refresh one minute before expiry to absorb clock skew between gateway and identity provider.",
        para: "when does the client renew its auth token ahead of expiration",
      },
      {
        title: "Concurrent refreshes share one request",
        doc: "Concurrent refresh attempts share a single in-flight request so the identity provider never sees duplicate grants.",
        para: "avoid duplicate token grant calls when many requests refresh at once",
      },
    ],
    d: "credentials renewed sixty seconds ahead of lapse due to time drift",
    errors: [
      {
        line: "AuthError: refresh token reused after rotation",
        fix: "TokenRefresher now stores the rotated refresh token before retrying.",
      },
      {
        line: "invalid_grant: token expired 3 seconds in the future",
        fix: "Raised token_skew_seconds and logged the measured drift.",
      },
    ],
  },
  {
    key: "search-indexing",
    repo: "mosaic-web",
    area: "product search indexing",
    files: [
      "src/search/indexer.ts",
      "src/search/analyzers.ts",
      "src/search/reindex-job.ts",
    ],
    idents: ["indexProductDocument", "search_shard_count", "ProductIndexer"],
    aspects: [
      {
        title: "Product index uses a custom folding analyzer",
        doc: "The product index uses a custom folding analyzer so accented and plain spellings match the same entries.",
        para: "make searches ignore accents in product names",
      },
      {
        title: "Full reindex runs behind an alias swap",
        doc: "A full reindex builds a fresh index behind an alias and swaps it atomically when the document counts agree.",
        para: "rebuild the catalogue search without downtime",
      },
    ],
    d: "diacritics stripped during catalog lookup normalisation",
    errors: [
      {
        line: "ProductIndexer: mapping conflict on field 'price' (long vs double)",
        fix: "Declared price as scaled_float in the analyzers mapping.",
      },
      {
        line: "reindex aborted: document count mismatch 18233 != 18240",
        fix: "indexProductDocument now retries rejected bulk items before counting.",
      },
    ],
  },
  {
    key: "thumbnail-pipeline",
    repo: "mosaic-web",
    area: "image thumbnails",
    files: [
      "workers/media/thumbnailer.ts",
      "workers/media/exif-strip.ts",
      "workers/media/queue-config.ts",
    ],
    idents: ["renderThumbnailSet", "thumb_max_edge", "ThumbnailWorker"],
    aspects: [
      {
        title: "Thumbnails are generated in three sizes on upload",
        doc: "Thumbnails are generated in three sizes on upload and written next to the original in object storage.",
        para: "which preview image sizes do we produce when a picture is uploaded",
      },
      {
        title: "Location metadata is stripped from photos",
        doc: "Location metadata is stripped from photos before any thumbnail is stored, to protect uploader privacy.",
        para: "remove gps coordinates from pictures people upload",
      },
    ],
    d: "small preview pictures made at triple resolutions when files arrive",
    errors: [
      {
        line: "ThumbnailWorker: unsupported colour profile CMYK in input image",
        fix: "Convert CMYK inputs to sRGB before renderThumbnailSet.",
      },
      {
        line: "heap limit reached while decoding 48 megapixel image",
        fix: "Downscale in two passes when the source exceeds thumb_max_edge.",
      },
    ],
  },
  {
    key: "email-queue",
    repo: "tern-jobs",
    area: "outbound email queue",
    files: [
      "jobs/mail/send-queue.ts",
      "jobs/mail/bounce-handler.ts",
      "jobs/mail/templates.ts",
    ],
    idents: ["enqueueOutboundMail", "mail_retry_limit", "BounceHandler"],
    aspects: [
      {
        title: "Transactional mail has its own priority lane",
        doc: "Transactional mail has its own priority lane so password resets never wait behind marketing campaigns.",
        para: "make password reset emails skip the newsletter backlog",
      },
      {
        title: "Hard bounces suppress the address",
        doc: "A hard bounce suppresses the recipient address for ninety days and records the provider diagnostic.",
        para: "stop sending to mailboxes that permanently reject messages",
      },
    ],
    d: "urgent account messages jump ahead of promotional blasts",
    errors: [
      {
        line: "SMTP 421 too many connections from this IP",
        fix: "Capped concurrent sockets per provider in send-queue.",
      },
      {
        line: "BounceHandler: unknown DSN status 5.7.26",
        fix: "Mapped 5.7.26 to an authentication failure and alerted on it.",
      },
    ],
  },
  {
    key: "feature-flags",
    repo: "orbit-api",
    area: "feature flag evaluation",
    files: [
      "packages/flags/evaluator.ts",
      "packages/flags/rollout-hash.ts",
      "packages/flags/flag-cache.ts",
    ],
    idents: ["evaluateFlagRule", "flag_rollout_salt", "FlagEvaluator"],
    aspects: [
      {
        title: "Percentage rollouts hash the user id with a salt",
        doc: "Percentage rollouts hash the user id with a per-flag salt so cohorts stay stable between deploys.",
        para: "keep the same users inside a gradual release across restarts",
      },
      {
        title: "Flag definitions are cached for thirty seconds",
        doc: "Flag definitions are cached for thirty seconds in process memory and refreshed in the background.",
        para: "how quickly does a toggle change reach running servers",
      },
    ],
    d: "consistent cohort membership for gradual launches via seeded digest of member identifiers",
    errors: [
      {
        line: "FlagEvaluator: rule references unknown segment 'beta-testers'",
        fix: "evaluateFlagRule treats a missing segment as no match and warns once.",
      },
      {
        line: "rollout drift: 12% of users switched cohort after deploy",
        fix: "Pinned flag_rollout_salt per flag instead of per environment.",
      },
    ],
  },
  {
    key: "rate-limiting",
    repo: "orbit-api",
    area: "API rate limiting",
    files: [
      "src/gateway/rate-limiter.ts",
      "src/gateway/token-bucket.ts",
      "src/gateway/quota-headers.ts",
    ],
    idents: ["consumeRateToken", "rate_bucket_capacity", "RateLimiter"],
    aspects: [
      {
        title: "Rate limits use a token bucket per API key",
        doc: "Rate limits use a token bucket per API key, refilled continuously, with bursts up to the bucket capacity.",
        para: "how are request quotas enforced for each client credential",
      },
      {
        title: "Throttled responses include retry headers",
        doc: "Throttled responses return status 429 with Retry-After and remaining quota headers so clients can back off.",
        para: "tell callers when they may try again after being throttled",
      },
    ],
    d: "refilling allowance container for every integration secret governs traffic",
    errors: [
      {
        line: "RateLimiter: redis script timeout while consuming token",
        fix: "consumeRateToken fails open after 50 ms and records a metric.",
      },
      {
        line: "negative token count -3 for key after clock change",
        fix: "Clamp refill to monotonic time in token-bucket.",
      },
    ],
  },
  {
    key: "presence",
    repo: "mosaic-web",
    area: "websocket presence",
    files: [
      "src/realtime/presence-hub.ts",
      "src/realtime/heartbeat.ts",
      "src/realtime/room-registry.ts",
    ],
    idents: ["broadcastPresence", "presence_ttl_ms", "PresenceHub"],
    aspects: [
      {
        title: "Presence expires after missed heartbeats",
        doc: "A member is shown offline after two missed heartbeats instead of waiting for the socket close event.",
        para: "mark someone away when their connection silently dies",
      },
      {
        title: "Presence updates are coalesced per room",
        doc: "Presence updates are coalesced per room every 250 milliseconds to avoid flooding large rooms.",
        para: "reduce the number of online status messages in busy channels",
      },
    ],
    d: "users flagged absent once periodic pings stop arriving",
    errors: [
      {
        line: "PresenceHub: room registry lost 412 members after failover",
        fix: "Rebuild the room registry from live sockets after leader change.",
      },
      {
        line: "heartbeat timer leaked after socket closed",
        fix: "broadcastPresence clears the heartbeat timer in the close handler.",
      },
    ],
  },
  {
    key: "csv-import",
    repo: "tern-jobs",
    area: "CSV contact import",
    files: [
      "jobs/import/csv-reader.ts",
      "jobs/import/column-mapper.ts",
      "jobs/import/import-report.ts",
    ],
    idents: ["parseContactRow", "import_max_rows", "ColumnMapper"],
    aspects: [
      {
        title: "CSV imports stream rows instead of loading the file",
        doc: "CSV imports stream rows instead of loading the whole file, keeping memory flat for very large uploads.",
        para: "handle huge spreadsheet uploads without running out of memory",
      },
      {
        title: "Invalid rows go to a downloadable report",
        doc: "Invalid rows are skipped and collected into a downloadable report with the reason for each rejection.",
        para: "show users which lines of their file were rejected and why",
      },
    ],
    d: "spreadsheet lines read incrementally rather than buffered entirely",
    errors: [
      {
        line: "ColumnMapper: duplicate header 'email' in uploaded file",
        fix: "Suffix duplicate headers and ask the user to map them.",
      },
      {
        line: "Unexpected quote in unquoted field at line 1043",
        fix: "parseContactRow enables relaxed quoting for spreadsheet exports.",
      },
    ],
  },
  {
    key: "pdf-export",
    repo: "mosaic-web",
    area: "report PDF export",
    files: [
      "src/reports/pdf-exporter.ts",
      "src/reports/fonts.ts",
      "src/reports/page-layout.ts",
    ],
    idents: ["exportReportPdf", "pdf_page_margin", "PdfExporter"],
    aspects: [
      {
        title: "PDF fonts are embedded and subset",
        doc: "PDF fonts are embedded and subset so exported reports render identically on every viewer.",
        para: "exported documents look different on other computers",
      },
      {
        title: "Long tables repeat their header on each page",
        doc: "Long tables repeat their header row on each printed page and never split a row across pages.",
        para: "keep column titles visible when a table spans several pages",
      },
    ],
    d: "typefaces packaged inside downloadable files so output matches anywhere",
    errors: [
      {
        line: "PdfExporter: glyph missing for U+20B9 in font Inter",
        fix: "Added a fallback font for currency symbols in fonts.ts.",
      },
      {
        line: "page overflow: row height 912 exceeds printable area",
        fix: "exportReportPdf wraps oversized cells instead of growing the row.",
      },
    ],
  },
];
