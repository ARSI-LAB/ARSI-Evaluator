import { expectNonEmptyString, expectRecord, rejectUnknown } from "../../core/validation/input.js";

export type DifyOptions = { baseUrl: string; appId?: string; registryPath?: string; filesInput?: string };

export function parseDifyOptions(value: unknown): DifyOptions {
  const config = expectRecord(value, "solver.config.dify");
  rejectUnknown(config, ["appId", "baseUrl", "registryPath", "filesInput"], "solver.config.dify");
  const baseUrl = expectNonEmptyString(config.baseUrl, "solver.config.dify.baseUrl").replace(/\/+$/, "");
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch (error) {
    throw new TypeError("solver.config.dify.baseUrl must be an absolute HTTP(S) URL", { cause: error });
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    /\/(?:v1|workflows\/run)$/.test(url.pathname)
  ) {
    throw new TypeError(
      "solver.config.dify.baseUrl must be an HTTP(S) service URL without credentials, query, fragment or /v1 suffix",
    );
  }
  return {
    baseUrl,
    ...(config.appId === undefined ? {} : { appId: expectNonEmptyString(config.appId, "dify.appId") }),
    ...(config.filesInput === undefined
      ? {}
      : { filesInput: expectNonEmptyString(config.filesInput, "solver.config.dify.filesInput") }),
    ...(config.registryPath === undefined
      ? {}
      : {
          registryPath: expectNonEmptyString(config.registryPath, "solver.config.dify.registryPath"),
        }),
  };
}
