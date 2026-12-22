import type { InspectResources } from "../../shared/resource-tree.mjs";
export const inspect: InspectResources;
export function parsePiDependencies(content: Uint8Array): Array<{
  module: string; package: string; pin: string; kind: string; platformLocked: boolean;
}>;
export function parsePiDocument(content: Uint8Array, label: string): Record<string, unknown>;
export function parsePiResourceServer(file: string, content: Uint8Array): {
  name: string; transport: "sse" | "http"; url: string;
};
