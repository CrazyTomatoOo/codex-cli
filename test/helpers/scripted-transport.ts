import type { FakeClock } from "./fake-clock.js";
import { FakeTransport } from "./fake-transport.js";

const INIT_RESULT = {
  userAgent: "codex_pitui/0.180.0",
  codexHome: "/tmp/codex-home",
  platformFamily: "unix",
  platformOs: "macos",
};

/**
 * Spawns scripted transports for the reconnect state machine.
 *
 * Each created transport answers `initialize` unless `autoInitialize` is off, which is how the
 * tests model a child that spawns but never completes the handshake. Reconnect attempts can be
 * failed outright with `failSpawn`.
 */
export class ScriptedTransportFactory {
  readonly transports: FakeTransport[] = [];
  readonly spawnTimes: number[] = [];
  spawnCalls = 0;
  autoInitialize = true;
  /** Sticky failure: every attempt throws until the test clears it. */
  failSpawn: Error | undefined;

  private readonly clock: FakeClock | undefined;

  constructor(clock?: FakeClock) {
    this.clock = clock;
  }

  readonly create = async (): Promise<FakeTransport> => {
    this.spawnCalls += 1;
    this.spawnTimes.push(this.clock?.now() ?? Date.now());
    if (this.failSpawn !== undefined) {
      throw this.failSpawn;
    }

    const transport = new FakeTransport();
    transport.writeHandler = (line, self) => {
      const frame = JSON.parse(line) as { id?: number; method?: string };
      if (!this.autoInitialize || frame.method !== "initialize") return;
      self.server({ id: frame.id, result: INIT_RESULT });
    };
    this.transports.push(transport);
    return transport;
  };

  get current(): FakeTransport {
    const transport = this.transports.at(-1);
    if (transport === undefined) throw new Error("no transport has been created yet");
    return transport;
  }
}
