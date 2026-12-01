/**
 * What the Semanggi Hub v1.0 build turns off and the update feed it may use. v1.0 is desktop-only;
 * remote environments and T3 Connect return in v1.1 through the Semanggi Managed Platform.
 * Browser-safe: no Node imports.
 */

export interface SemanggiEdition {
  /** Other devices and environments reaching this one: LAN, Tailscale, pairing links, peer links, guests. */
  readonly remoteEnvironments: boolean;
  /** T3 Connect: Clerk accounts, the relay, managed tunnels and relay push. */
  readonly t3Connect: boolean;
}

const SEMANGGI_V1_0_EDITION: SemanggiEdition = {
  remoteEnvironments: false,
  t3Connect: false,
};

export const semanggiEdition: SemanggiEdition = SEMANGGI_V1_0_EDITION;

export const SEMANGGI_EDITION_LABEL = "Semanggi Hub v1.0";

/** Upstream T3 release hosts; a Semanggi build never updates from them. */
const UPSTREAM_UPDATE_HOSTS: ReadonlyArray<string> = [
  "t3.codes",
  "github.com",
  "objects.githubusercontent.com",
];

export type SemanggiUpdateFeed =
  | { readonly ok: true; readonly url: string }
  | { readonly ok: false; readonly reason: "missing" | "invalid" | "not_https" | "upstream_host" };

/** Validates the Semanggi-owned update feed base URL (electron-updater generic provider). */
export function resolveSemanggiUpdateFeedUrl(raw: string | undefined): SemanggiUpdateFeed {
  const value = raw?.trim();
  if (!value) return { ok: false, reason: "missing" };
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, reason: "invalid" };
  }
  if (url.protocol !== "https:") return { ok: false, reason: "not_https" };
  if (url.username || url.password || url.search || url.hash)
    return { ok: false, reason: "invalid" };
  const host = url.hostname.toLowerCase();
  if (
    UPSTREAM_UPDATE_HOSTS.some((upstream) => host === upstream || host.endsWith(`.${upstream}`))
  ) {
    return { ok: false, reason: "upstream_host" };
  }
  return { ok: true, url: url.toString().replace(/\/+$/u, "") };
}

/** Whether an app-update.yml baked into this build points at a Semanggi feed. */
export function isSemanggiAppUpdateConfig(config: Readonly<Record<string, string>>): boolean {
  return config.provider === "generic" && resolveSemanggiUpdateFeedUrl(config.url).ok;
}
