/** Synthetic eval topics, part C (fictional — see topics.ts). */

import type { Topic } from "./topics.js";

export const TOPICS_C: Topic[] = [
  {
    key: "job-retries",
    repo: "tern-jobs",
    area: "background job retries",
    files: [
      "jobs/core/retry-policy.ts",
      "jobs/core/dead-letter.ts",
      "jobs/core/worker-pool.ts",
    ],
    idents: ["scheduleJobRetry", "job_max_attempts", "DeadLetterQueue"],
    aspects: [
      {
        title: "Job retries use jittered exponential backoff",
        doc: "Job retries use exponential backoff with full jitter so failed jobs do not retry in synchronized waves.",
        para: "spread out repeated attempts of failing tasks",
      },
      {
        title: "Exhausted jobs move to a dead letter queue",
        doc: "Jobs that exhaust their attempts move to a dead letter queue where they can be inspected and replayed.",
        para: "where do tasks go after they give up for good",
      },
    ],
    d: "randomised growing pauses between repeated tries of broken work",
    errors: [
      {
        line: "DeadLetterQueue: payload too large to store (2.3 MB)",
        fix: "Store large payloads by reference in the dead letter queue.",
      },
      {
        line: "job retried 41 times despite job_max_attempts=5",
        fix: "scheduleJobRetry reads attempts from the job row, not the message.",
      },
    ],
  },
  {
    key: "geo-lookup",
    repo: "mosaic-web",
    area: "IP geolocation",
    files: [
      "src/geo/ip-lookup.ts",
      "src/geo/db-updater.ts",
      "src/geo/region-mapping.ts",
    ],
    idents: ["lookupIpRegion", "geo_db_max_age_days", "GeoResolver"],
    aspects: [
      {
        title: "The geolocation database is refreshed weekly",
        doc: "The geolocation database file is refreshed weekly and swapped in without restarting the service.",
        para: "how do we keep the country lookup data up to date",
      },
      {
        title: "Unknown addresses default to the EU region",
        doc: "Addresses that cannot be located default to the EU region so data residency rules stay conservative.",
        para: "which region do we assume when we cannot place a visitor",
      },
    ],
    d: "address-to-country table replaced every seven days while running",
    errors: [
      {
        line: "GeoResolver: database file is 61 days old",
        fix: "Alert when the file exceeds geo_db_max_age_days.",
      },
      {
        line: "lookupIpRegion returned undefined for IPv6 address",
        fix: "Use the IPv6 table for addresses containing a colon.",
      },
    ],
  },
  {
    key: "refunds",
    repo: "orbit-api",
    area: "payment refunds",
    files: [
      "services/payments/refunds.ts",
      "services/payments/ledger-entries.ts",
      "services/payments/provider-client.ts",
    ],
    idents: ["issuePartialRefund", "refund_window_days", "RefundService"],
    aspects: [
      {
        title: "Refunds are idempotent per request key",
        doc: "Refunds are idempotent per request key, so a retried call never returns money twice.",
        para: "customer was paid back twice after a timeout",
      },
      {
        title: "Partial refunds are allowed within sixty days",
        doc: "Partial refunds are allowed within sixty days of capture and may not exceed the remaining captured amount.",
        para: "can we return part of a charge after a month",
      },
    ],
    d: "repeated reimbursement calls deduplicated by caller supplied keys",
    errors: [
      {
        line: "RefundService: amount exceeds remaining captured balance",
        fix: "issuePartialRefund subtracts earlier partial refunds first.",
      },
      {
        line: "provider returned 409 duplicate idempotency key with different body",
        fix: "Derive the idempotency key from the refund intent, not the attempt.",
      },
    ],
  },
  {
    key: "inventory-reservation",
    repo: "orbit-api",
    area: "inventory reservations",
    files: [
      "services/inventory/reservations.ts",
      "services/inventory/expiry-sweeper.ts",
      "services/inventory/stock-levels.ts",
    ],
    idents: [
      "reserveStockUnits",
      "reservation_hold_minutes",
      "ReservationSweeper",
    ],
    aspects: [
      {
        title: "Cart items hold stock for twenty minutes",
        doc: "Items in a cart hold stock for twenty minutes; the reservation lapses automatically if checkout does not finish.",
        para: "how long is product kept aside for a shopper",
      },
      {
        title: "Stock decrements use conditional updates",
        doc: "Stock decrements use a conditional update on the remaining quantity, which prevents overselling under load.",
        para: "we sold more units than we had during a flash sale",
      },
    ],
    d: "basket goods set aside temporarily pending purchase completion",
    errors: [
      {
        line: "ReservationSweeper: released 0 of 312 expired holds",
        fix: "Fixed the expiry index used by the sweeper query.",
      },
      {
        line: "negative stock level for SKU after concurrent checkout",
        fix: "reserveStockUnits decrements only where quantity >= requested.",
      },
    ],
  },
  {
    key: "notification-digest",
    repo: "tern-jobs",
    area: "notification digests",
    files: [
      "jobs/notify/digest-builder.ts",
      "jobs/notify/preferences.ts",
      "jobs/notify/quiet-hours.ts",
    ],
    idents: ["buildDailyDigest", "digest_send_hour", "DigestBuilder"],
    aspects: [
      {
        title: "Low priority notifications are batched into a daily digest",
        doc: "Low priority notifications are batched into a daily digest instead of being sent one by one.",
        para: "users get too many separate alerts each day",
      },
      {
        title: "Quiet hours delay non urgent pushes",
        doc: "Quiet hours delay non urgent push notifications until the recipient's morning in their own timezone.",
        para: "phones buzz in the middle of the night",
      },
    ],
    d: "minor alerts collected into a single summary each day",
    errors: [
      {
        line: "DigestBuilder: digest empty but marked as sent",
        fix: "buildDailyDigest skips recipients without pending items.",
      },
      {
        line: "quiet hours ignored for users without timezone",
        fix: "Default the timezone from the account region.",
      },
    ],
  },
  {
    key: "theming",
    repo: "mosaic-web",
    area: "dark mode theming",
    files: [
      "src/ui/theme-provider.ts",
      "src/ui/tokens.css.ts",
      "src/ui/contrast-check.ts",
    ],
    idents: ["applyColorScheme", "theme_storage_key", "ThemeProvider"],
    aspects: [
      {
        title: "Theme follows the system preference by default",
        doc: "The theme follows the operating system preference by default and remembers an explicit choice locally.",
        para: "app should match the computer's light or dark setting",
      },
      {
        title: "Design tokens are checked for contrast",
        doc: "Every design token pair is checked for WCAG contrast in both themes during the build.",
        para: "make sure text stays readable in both colour modes",
      },
    ],
    d: "appearance mirrors device settings unless user overrides",
    errors: [
      {
        line: "ThemeProvider: flash of light theme before hydration",
        fix: "applyColorScheme runs inline before the first paint.",
      },
      {
        line: "contrast ratio 3.1 below 4.5 for muted text on surface",
        fix: "Darkened the muted text token in tokens.css.",
      },
    ],
  },
  {
    key: "form-validation",
    repo: "mosaic-web",
    area: "form validation",
    files: [
      "src/forms/schema-validator.ts",
      "src/forms/async-rules.ts",
      "src/forms/error-summary.ts",
    ],
    idents: ["validateFormSchema", "form_debounce_ms", "FieldValidator"],
    aspects: [
      {
        title: "Client and server share one validation schema",
        doc: "Client and server share one validation schema, so a rule is written once and both sides agree.",
        para: "browser checks and backend checks disagree about a field",
      },
      {
        title: "Async checks are debounced",
        doc: "Asynchronous checks such as username availability are debounced and cancelled when the input changes.",
        para: "typing a username sends a request on every keystroke",
      },
    ],
    d: "identical input rules reused across frontend and backend code",
    errors: [
      {
        line: "FieldValidator: stale async result overwrote newer value",
        fix: "Cancel the previous async rule before starting the next.",
      },
      {
        line: "validateFormSchema threw on optional nested object",
        fix: "Treat undefined nested objects as empty for optional schemas.",
      },
    ],
  },
  {
    key: "graphql-pagination",
    repo: "orbit-api",
    area: "GraphQL pagination",
    files: [
      "src/graphql/connections.ts",
      "src/graphql/cursor-codec.ts",
      "src/graphql/complexity.ts",
    ],
    idents: ["encodePageCursor", "graphql_max_page_size", "ConnectionResolver"],
    aspects: [
      {
        title: "Lists use opaque cursor pagination",
        doc: "Lists use opaque cursor pagination keyed on creation time and id, so inserted rows never shift pages.",
        para: "items repeat or vanish when paging through results",
      },
      {
        title: "Query complexity is limited",
        doc: "Every query gets a complexity score, and requests above the limit are rejected before execution.",
        para: "stop clients from requesting enormous nested data",
      },
    ],
    d: "stable continuation tokens for browsing collections",
    errors: [
      {
        line: "ConnectionResolver: cursor decode failed (invalid base64)",
        fix: "encodePageCursor uses url-safe encoding.",
      },
      {
        line: "query complexity 4120 exceeds limit 1000",
        fix: "Raised costs for nested lists and documented the limit.",
      },
    ],
  },
  {
    key: "leader-election",
    repo: "tern-jobs",
    area: "cron leader election",
    files: [
      "jobs/cron/leader-lease.ts",
      "jobs/cron/cron-runner.ts",
      "jobs/cron/fencing.ts",
    ],
    idents: ["acquireLeaderLease", "lease_duration_ms", "CronRunner"],
    aspects: [
      {
        title: "Only the lease holder runs cron jobs",
        doc: "Only the instance holding the lease runs cron jobs; the lease is renewed every ten seconds.",
        para: "scheduled tasks executed on every replica at once",
      },
      {
        title: "Writes carry a fencing token",
        doc: "Writes made by cron jobs carry a fencing token so a paused former holder cannot overwrite newer data.",
        para: "an old process woke up and clobbered fresh results",
      },
    ],
    d: "single elected replica performs periodic tasks while it keeps ownership",
    errors: [
      {
        line: "CronRunner: two instances believe they hold the lease",
        fix: "acquireLeaderLease compares the lease version atomically.",
      },
      {
        line: "stale fencing token 41 rejected (current 42)",
        fix: "Abort the job when the fencing token is rejected.",
      },
    ],
  },
  {
    key: "log-redaction",
    repo: "tern-jobs",
    area: "log redaction",
    files: [
      "packages/logging/redactor.ts",
      "packages/logging/field-rules.ts",
      "packages/logging/sink.ts",
    ],
    idents: ["redactLogFields", "log_redact_patterns", "LogRedactor"],
    aspects: [
      {
        title: "Secrets are redacted before logs leave the process",
        doc: "Secrets and personal data are redacted before log lines leave the process, using field rules and patterns.",
        para: "passwords showed up in our log search",
      },
      {
        title: "Redaction rules are tested against samples",
        doc: "Every redaction rule ships with sample lines in a test so regressions are caught before release.",
        para: "how do we know masking still works after a change",
      },
    ],
    d: "sensitive values masked prior to emitting diagnostic output",
    errors: [
      {
        line: "LogRedactor: pattern catastrophic backtracking on long line",
        fix: "Anchored log_redact_patterns and capped line length.",
      },
      {
        line: "authorization header logged in plain text",
        fix: "redactLogFields matches header names case-insensitively.",
      },
    ],
  },
];
