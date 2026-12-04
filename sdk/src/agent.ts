import { LiveSessionClient, type AgentSession, type ClientOptions } from "./client.js";
import { bindRoom, type Room } from "./room.js";

export interface RunContext {
  readonly room: Room;
  readonly signal: AbortSignal;
  /** Register cleanup during the run. Shutdown awaits callbacks in reverse registration order. */
  onShutdown(cleanup: () => void | Promise<void>): void;
  /** Requests shutdown. runAgent() awaits the completed cleanup. */
  shutdown(): void;
}

export interface AgentDefinition {
  /** Called once after Live admission. Returning completes setup, not the run. */
  entry(context: RunContext): Promise<void>;
}

interface RunLifecycleOptions {
  connection?: ClientOptions;
  signal?: AbortSignal;
}

export interface RunOptions extends RunLifecycleOptions {
  guestUrl: string;
}

export interface AgentRunOptions extends RunLifecycleOptions {
  agentSession: AgentSession;
  guestUrl?: never;
}

/** Define an agent's entry point without joining a session. Pass the result to `runAgent()`. */
export function defineAgent(definition: AgentDefinition): AgentDefinition {
  return definition;
}

/** Call `entry` once after Live admission. Resolves after shutdown and cleanup; abort `signal` to leave. */
export async function runAgent(definition: AgentDefinition, options: RunOptions | AgentRunOptions): Promise<void> {
  if (options.signal?.aborted) return;
  const client =
    "agentSession" in options
      ? new LiveSessionClient(options.connection)
      : new LiveSessionClient(options.guestUrl, options.connection);
  const controller = new AbortController();
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const cleanups: (() => void | Promise<void>)[] = [];
  const subscriptions = new Set<() => void>();
  const handlers = new Set<Promise<void>>();
  let stopping = false;
  let cleaningUp = false;
  let failure: unknown;
  let entry: Promise<void> | undefined;

  const stop = (error?: unknown) => {
    if (error !== undefined && failure === undefined) failure = error;
    if (stopping) return;
    stopping = true;
    controller.abort();
    try {
      client.disconnect();
    } catch (error) {
      failure ??= error;
    }
    finish();
  };
  const onAbort = () => stop();
  options.signal?.addEventListener("abort", onAbort, { once: true });

  function subscribe<T>(
    register: (handler: (value: T) => void) => () => void,
    listener: (value: T) => void | Promise<void>,
  ) {
    const unsubscribe = register((event) => {
      if (controller.signal.aborted) return;
      const task = Promise.resolve().then(() => listener(event));
      handlers.add(task);
      void task
        .catch((error) => {
          if (!stopping) stop(error);
        })
        .finally(() => handlers.delete(task));
    });
    const remove = () => {
      unsubscribe();
      subscriptions.delete(remove);
    };
    subscriptions.add(remove);
    return remove;
  }

  const unsubscribe = client.onEvent((event) => {
    // Deliver terminal events to application handlers before ending the run.
    if (event.type === "room.closed")
      queueMicrotask(() => {
        if (!stopping) stop();
      });
    if (event.type === "duplicate-session")
      queueMicrotask(() => {
        if (!stopping) stop(new Error("Live connection rejected: duplicate session"));
      });
    // During startup, the pending join or admission wait reports the specific failure.
    if (event.type === "disconnected" && entry)
      queueMicrotask(() => {
        if (!stopping) stop(new Error("Live connection closed"));
      });
  });

  try {
    if (options.signal?.aborted) stop();
    if (!stopping) {
      if ("agentSession" in options) {
        await client.joinAsAgent(options.agentSession);
      } else {
        const snapshot = await client.connect();
        if (!stopping && snapshot.area !== "Live") await client.knock();
      }
      if (!stopping) await client.room!.waitUntilLive({ signal: controller.signal });
      if (!stopping) {
        const room = client.room!;
        if (room.connectionState === "disconnected") throw new Error("Live connection closed");
        const context: RunContext = {
          room: bindRoom(client, room, room.on, subscribe),
          signal: controller.signal,
          onShutdown(cleanup) {
            if (cleaningUp) throw new Error("Cannot register cleanup during cleanup");
            cleanups.push(cleanup);
          },
          shutdown: () => stop(),
        };
        options.connection?.logger?.({ level: "info", operation: "agent.started" });
        entry = Promise.resolve()
          .then(() => definition.entry(context))
          .catch((error) => {
            if (!stopping) stop(error);
          });
        await finished;
      }
    }
  } catch (error) {
    if (!stopping) stop(error);
  } finally {
    stop();
    options.signal?.removeEventListener("abort", onAbort);
    unsubscribe();
    // Acquisitions may finish after cancellation; dispose only once their work has settled.
    await entry;
    await Promise.allSettled(handlers);
    for (const remove of subscriptions) remove();
    cleaningUp = true;
    for (const cleanup of cleanups.reverse()) {
      try {
        await cleanup();
      } catch (error) {
        failure ??= error;
      }
    }
    try {
      await client.close();
    } catch (error) {
      failure ??= error;
    }
    options.connection?.logger?.({
      level: failure === undefined ? "info" : "error",
      operation: "agent.stopped",
    });
  }
  if (failure !== undefined) throw failure;
}
