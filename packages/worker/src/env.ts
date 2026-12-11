export interface Env {
  DB: D1Database;
  MAIL: R2Bucket;
  DOMAIN: string;
  HOSTNAME: string;
  SLOPMAIL_VERSION: string;
  INDEX_MAX_BYTES: string;
  VAPID_PUBLIC_KEY: string;
  VAPID_PRIVATE_KEY: string;
  SESSION_SECRET: string;
  RESEND_API_KEY?: string;
  /** Updates from the web app (set by the CLI when turned on): account id and a Workers Scripts · Edit token. */
  CF_ACCOUNT_ID?: string;
  CF_UPDATE_TOKEN?: string;
  /** One-click DNS fixes (set by the CLI when allowed): a token that can only edit DNS in this zone, and the zone id. */
  CF_DNS_TOKEN?: string;
  CF_ZONE_ID?: string;
  /** npm registry override for development; defaults to https://registry.npmjs.org. */
  UPDATE_REGISTRY?: string;
  /** Workers AI, for the Clef spam check. Absent in tests and local dev: spam checking is then off. */
  AI?: Ai;
  /** Hibernating WebSocket hub for live mailbox invalidation broadcasts. */
  MAILBOX_HUB?: DurableObjectNamespace;
}
