import type { AgentBackend, BackendName } from "../types.ts";
import { commandBackend } from "./command.ts";
import { mockBackend } from "./mock.ts";
import { openCodeBackend } from "./opencode.ts";

const backends: Record<BackendName, AgentBackend> = {
  opencode: openCodeBackend,
  command: commandBackend,
  mock: mockBackend,
};

export function createBackend(name: BackendName): AgentBackend {
  const backend = backends[name];
  if (!backend) throw new Error(`Unknown backend: ${name}`);
  return backend;
}

export function listBackends(): AgentBackend[] {
  return Object.values(backends);
}
