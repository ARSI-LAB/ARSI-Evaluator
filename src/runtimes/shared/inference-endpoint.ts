/** Root used by OpenAI-compatible inference services behind an optional path prefix. */
export function inferenceServiceRoot(endpoint: string): string {
  const url = new URL(endpoint);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw new TypeError("Inference service requires a credential-free HTTP(S) endpoint");
  url.pathname = url.pathname.replace(/\/+$/u, "").replace(/\/(?:chat\/)?completions$/u, "").replace(/\/v1$/u, "") + "/";
  return url.href;
}
