/**
 * Why an in-progress item stopped (`reconnect-and-retry.md` §3.2 step 2).
 *
 * A user interrupt is the ordinary `已中断` terminal state; an item the server never confirmed
 * after a reconnect is `已中断（连接断开）` so the two are distinguishable on screen.
 */
export type InterruptReason = "user" | "disconnect";

/** The badge suffix every card renders for an interrupted item. */
export function interruptLabel(reason: InterruptReason): string {
  return reason === "disconnect" ? "已中断（连接断开）" : "已中断";
}
