import type {
  ConnectionControl,
  ConnectionEvent,
  ConnectionState,
  ConnectionStatus,
  RestoreContext,
  RestoreHandler,
} from "../../src/backend/connection-manager.js";

/**
 * Scripted `ConnectionControl` for app-level reconnect tests. The app registers its restore
 * handler; tests flip state and invoke `restore()` as the manager would after a handshake.
 */
export class FakeConnection implements ConnectionControl {
  stateValue: ConnectionState = "connected";
  epochValue = 1;
  statusValue: ConnectionStatus = {
    state: "connected",
    epoch: 1,
    attempt: 0,
    maxAttempts: 5,
  };
  readonly logDir = "/tmp/codex-home/tui-logs";
  reconnectCalls = 0;
  stopCalls = 0;

  private readonly listeners = new Set<(event: ConnectionEvent) => void>();
  private handler: RestoreHandler | undefined;

  get connectionState(): ConnectionState {
    return this.stateValue;
  }

  get connectionEpoch(): number {
    return this.epochValue;
  }

  get connectionStatus(): ConnectionStatus {
    return this.statusValue;
  }

  onConnectionEvent(listener: (event: ConnectionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  reconnectNow(): void {
    this.reconnectCalls += 1;
  }

  stopReconnecting(): void {
    this.stopCalls += 1;
  }

  setRestoreHandler(handler: RestoreHandler): void {
    this.handler = handler;
  }

  /** Runs the app's restore handler exactly as a succeeded manager attempt would. */
  async restore(context: RestoreContext): Promise<void> {
    if (this.handler === undefined) throw new Error("the app did not register a restore handler");
    await this.handler(context);
  }

  setState(
    state: ConnectionState,
    patch: Partial<Omit<ConnectionStatus, "state" | "epoch" | "maxAttempts">> = {},
  ): void {
    const previous = this.stateValue;
    if (state !== "connected") this.epochValue += previous === "connected" ? 1 : 0;
    this.stateValue = state;
    this.statusValue = {
      state,
      epoch: this.epochValue,
      attempt: state === "connected" ? 0 : (patch.attempt ?? 1),
      maxAttempts: 5,
      ...patch,
    };
    for (const listener of [...this.listeners]) {
      listener({ type: "state", status: this.statusValue, previous });
    }
  }
}