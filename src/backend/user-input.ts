import type { UserInput } from "./backend.js";

/** Builds the wire `input` array: one text item plus one `localImage` per attachment. */
export function buildUserInput(text: string, images: readonly string[] = []): UserInput[] {
  return [
    { type: "text", text, text_elements: [] },
    ...images.map((path): UserInput => ({ type: "localImage", path })),
  ];
}
