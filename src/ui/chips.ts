import {
  truncateToWidth,
  visibleWidth,
  type Component,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";

/**
 * The Editor's attachment bar (`timeline-layout.md` §6).
 *
 * Attachments are structured state only — never temporary paths typed into the Editor. The bar
 * renders **zero rows** when empty and exactly **one row** otherwise; overflow is collapsed into
 * `+N 个附件` on that same row so the input area is never squeezed by wrapping.
 */

export interface ImageAttachment {
  readonly id: string;
  /** Temp-file path handed to the backend as `{ type: "localImage", path }`. */
  readonly path: string;
  readonly name: string;
  readonly widthPx: number;
  readonly heightPx: number;
  readonly bytes: number;
  readonly mimeType: string;
}

/** Ordered attachment state shared by the Chip bar and the send paths. */
export class AttachmentStore {
  private items: ImageAttachment[] = [];

  get attachments(): readonly ImageAttachment[] {
    return this.items;
  }

  get size(): number {
    return this.items.length;
  }

  add(attachment: ImageAttachment): ImageAttachment {
    this.items.push(attachment);
    return attachment;
  }

  remove(id: string): void {
    this.items = this.items.filter((item) => item.id !== id);
  }

  clear(): void {
    this.items = [];
  }

  /** Wire paths for `{ type: "localImage", path }` items, in chip order. */
  paths(): readonly string[] {
    return this.items.map((item) => item.path);
  }
}

interface HitRegion {
  readonly start: number;
  readonly end: number;
  readonly action: "remove" | "clear";
  readonly id: string;
}

export interface AttachmentChipBarOptions {
  readonly store: AttachmentStore;
  readonly requestRender: () => void;
  readonly onRemove: (attachment: ImageAttachment) => void;
  readonly onClear: () => void;
}

/** Subtle dark chip background; the style resets with every chip so no color bleeds. */
const CHIP_BACKGROUND = "\x1b[48;2;38;43;58m";
const CHIP_FOREGROUND = "\x1b[38;2;192;202;245m";
const CHIP_RESET = "\x1b[0m";
const SEPARATOR = "  ";
const CLEAR_LABEL = "清空";
const MAX_NAME_COLUMNS = 22;

export class AttachmentChipBar implements Component {
  private readonly options: AttachmentChipBarOptions;
  private hitRegions: HitRegion[] = [];

  constructor(options: AttachmentChipBarOptions) {
    this.options = options;
  }

  render(width: number): readonly string[] {
    const attachments = this.options.store.attachments;
    if (attachments.length === 0) {
      this.hitRegions = [];
      return [];
    }

    const effectiveWidth = Math.max(1, Math.floor(width));
    const chips = attachments.map((attachment) => this.chipText(attachment));
    const clearText = ` ${CLEAR_LABEL}`;
    const clearWidth = visibleWidth(clearText);

    // Fit as many whole chips as possible, always reserving the overflow indicator whenever
    // some chips are hidden. Clear is kept only when it still fits after the chips.
    for (let visibleCount = chips.length; visibleCount >= 0; visibleCount--) {
      const hiddenCount = chips.length - visibleCount;
      const pieces = chips.slice(0, visibleCount);
      const overflow = hiddenCount > 0 ? ` +${String(hiddenCount)} 个附件` : "";
      const separators = Math.max(0, pieces.length - 1 + (overflow === "" ? 0 : pieces.length === 0 ? 0 : 1));
      let used = pieces.reduce((sum, piece) => sum + visibleWidth(piece), 0);
      used += separators * visibleWidth(SEPARATOR);
      used += visibleWidth(overflow);
      const withClear = used + (pieces.length === 0 && overflow === "" ? 0 : visibleWidth(SEPARATOR)) + clearWidth;
      const includeClear = withClear <= effectiveWidth;
      const total = includeClear ? withClear : used;

      if (total <= effectiveWidth || visibleCount === 0) {
        this.hitRegions = [];
        let styled = "";
        const regions: HitRegion[] = [];

        const append = (text: string): void => {
          styled += text;
        };
        const appendSeparator = (): void => {
          if (styled !== "" && visibleWidth(styled) > 0) append(SEPARATOR);
        };

        for (let index = 0; index < pieces.length; index++) {
          const attachment = attachments[index];
          if (attachment === undefined) continue;
          appendSeparator();
          const start = visibleWidth(styled);
          append(pieces[index] ?? "");
          regions.push({
            start,
            end: start + visibleWidth(pieces[index] ?? "") - 1,
            action: "remove",
            id: attachment.id,
          });
        }

        if (overflow !== "") {
          appendSeparator();
          append(`\x1b[2m${overflow}\x1b[22m`);
        }

        if (includeClear) {
          appendSeparator();
          const start = visibleWidth(styled);
          append(`\x1b[4m${clearText}\x1b[24m`);
          regions.push({ start, end: start + clearWidth - 1, action: "clear", id: "" });
        }

        this.hitRegions = regions.filter((region) => region.start < effectiveWidth);
        return [truncateToWidth(styled, effectiveWidth, "", true)];
      }
    }

    this.hitRegions = [];
    return [truncateToWidth("", effectiveWidth, "", true)];
  }

  invalidate(): void {
    // Rendered from live attachment state every frame; nothing is cached.
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.button !== "left") return undefined;
    const region = this.hitRegions.find((candidate) => event.x >= candidate.start && event.x <= candidate.end);
    if (region === undefined) return undefined;

    if (event.type === "press") return { handled: true };
    if (event.type !== "click") return undefined;

    if (region.action === "clear") {
      this.options.onClear();
    } else {
      const attachment = this.options.store.attachments.find((item) => item.id === region.id);
      if (attachment !== undefined) this.options.onRemove(attachment);
    }
    this.options.requestRender();
    return { handled: true };
  }

  private chipText(attachment: ImageAttachment): string {
    const name = truncateToWidth(attachment.name, MAX_NAME_COLUMNS, "…", false);
    const label = ` ▣ ${name} ${String(attachment.widthPx)}×${String(attachment.heightPx)} ✕ `;
    return `${CHIP_BACKGROUND}${CHIP_FOREGROUND}${label}${CHIP_RESET}`;
  }
}