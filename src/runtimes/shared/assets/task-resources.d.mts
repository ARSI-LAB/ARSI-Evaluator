type PackageFile = { path: string; data: string; executable?: boolean };
type StagedPlugin = { id: string; dir: string };

export function stageHomeFiles(
  files: PackageFile[] | undefined,
  root: string,
  format?: "md" | "toml" | "nested",
): Promise<void>;
export function stagePlugins(files: PackageFile[] | undefined, home: string): Promise<StagedPlugin[]>;
export function localMarketplace(plugins: StagedPlugin[], home: string, codex?: boolean): Promise<string>;
export function pluginCommand(
  home: string,
  executable: string,
  prefix: string[],
  extra?: Record<string, string>,
): (...args: string[]) => Promise<string>;
