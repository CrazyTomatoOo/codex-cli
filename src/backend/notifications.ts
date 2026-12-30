/**
 * Best-effort silent desktop notifications (`docs/spec/reconnect-and-retry.md` §4.3).
 *
 * Only two triggers exist in this version: the automatic reconnect breaker tripping into
 * `offline-error`, and a modal request arriving while the terminal explicitly reports the
 * window unfocused. Routing is by `TERM_PROGRAM`; unsupported terminals receive no bytes at
 * all (never BEL), and `tui.toml [notifications] desktop = false` turns everything off.
 */

const KITTY_PROTOCOL = "\x1b]99;";
const OSC9_PREFIX = "\x1b]9;";
const ST = "\x1b\\";

export interface DesktopNotifierOptions {
  readonly enabled: boolean;
  readonly termProgram: string | undefined;
  readonly write: (data: string) => void;
}

export class DesktopNotifier {
  private readonly options: DesktopNotifierOptions;

  constructor(options: DesktopNotifierOptions) {
    this.options = options;
  }

  /**
   * Sends one notification. Returns false when disabled, unsupported, or when writing failed
   * — notification delivery is best effort and must never disturb the TUI.
   */
  notify(title: string, body: string): boolean {
    if (!this.options.enabled) return false;
    const encoded = encodeDesktopNotification(this.options.termProgram, title, body);
    if (encoded === undefined) return false;
    try {
      this.options.write(encoded);
      return true;
    } catch {
      return false;
    }
  }
}

export function encodeDesktopNotification(
  termProgram: string | undefined,
  title: string,
  body: string,
): string | undefined {
  const term = termProgram?.toLowerCase();
  if (term === "kitty") {
    return `${KITTY_PROTOCOL}i=codex-tui:d=0;${base64(title)}${ST}${KITTY_PROTOCOL}i=codex-tui:d=1:p=body;${base64(body)}${ST}`;
  }
  if (term === "iterm.app" || term === "ghostty" || term === "wezterm") {
    return `${OSC9_PREFIX}${sanitize(title)}：${sanitize(body)}\x07`;
  }
  return undefined;
}

function base64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

/** OSC 9 is a bare text payload: control characters would terminate or mangle it. */
function sanitize(text: string): string {
  return text.replace(/[\x00-\x1f\x7f]/g, " ");
}