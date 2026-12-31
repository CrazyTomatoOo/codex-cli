import type { UserInput } from "./backend.js";

/**
 * Builds the wire `input` array: a text item (only when the text is non-empty) followed by one
 * `localImage` per attachment. An attachments-only send is valid and carries no empty text item.
 */
export function buildUserInput(text: string, images: readonly string[] = []): UserInput[] {
  const items: UserInput[] = text === "" ? [] : [{ type: "text", text, text_elements: [] }];
  return [...items, ...images.map((path): UserInput => ({ type: "localImage", path }))];
}
