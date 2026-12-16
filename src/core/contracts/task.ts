export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

/** One independently scheduled evaluation, from a single prompt to a complete session. */
export type EvaluationUnit = {
  id: string;
  recordKey: JsonValue;
  dimensions?: JsonValue;
};

export type TaskRef = EvaluationUnit;

export type TaskAttachment = {
  /** Public file relative to the solve workspace, using forward slashes. */
  path: string;
  sha256: string;
} & ({ kind: "image"; mediaType: "image/png" | "image/jpeg" | "image/webp" }
  | { kind: "pdf"; mode: "native" }
  | { kind: "pdf"; mode: "pages"; pages: number[]; dpi: number; rendererVersion: string });

export type InputModality = "text" | "image" | "pdf";

export type DataFile = {
  path: string;
  sha256: string;
  origin: string;
};

export type SourceLock = {
  source: string;
  revision: string;
  files: DataFile[];
  metadata: JsonValue;
};
