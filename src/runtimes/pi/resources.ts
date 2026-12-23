import type { ErrorCode } from "../../core/errors/registry.js";
import { readdir, access, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { parsePiDependencies, parsePiDocument } from "./assets/resources.mjs";
import { isCredentialFile, isPrivateDirectory } from "../shared/resource-tree.mjs";


/** Stage Pi extensions from native package.json declarations in an isolated tree. */
export type PiResourcesOptions = {
  /** Root containing extensions/. */
  path?: string;
  /** Complete replacement for the selected settings.json, when provided. */
  settings?: Record<string, unknown>;
};

export type StagedPiResources = {
  /** Staging directory; the resources copy lives at `<root>/resources`. */
  root: string;
  /** Absolute path of the isolated resources copy. */
  resourcePath: string;
  /** Extension entry files, POSIX paths relative to the resources root. */
  entries: string[];
  /** pip install specifications from dependencies.lock, in lock order. */
  pythonPackages: string[];
  /** Modules the runtime probe must be able to import. */
  pythonRequiredModules: string[];
};

/** The command owns staging; runtime caches and attempt handles own their copies. */
export async function disposePiResources(staging: Promise<StagedPiResources> | undefined): Promise<void> {
  // stagePiResources removes its temporary directory before rejecting.
  const staged = await staging?.then(value => value, () => undefined);
  if (staged) await rm(staged.root, { recursive: true, force: true });
}

export class PiResourcesError extends Error {
  constructor(readonly code: ErrorCode, message: string, options?: ErrorOptions) {
    super(`${code}: ${message}`, options);
    this.name = "PiResourcesError";
  }
}

/** Normalize a manifest-relative path to a safe POSIX-relative form. */
function resourceRelative(value: string, label: string): string {
  const normalized = value.replace(/^\.\//u, "");
  if (normalized === "" || normalized.startsWith("/") || normalized.includes("\\")
    || normalized.split("/").some(part => part === "" || part === "." || part === "..")) {
    throw new PiResourcesError("ENV_RUNTIME_INSTALL_FAILED", `${label} is not a safe relative path: ${value}`);
  }
  return normalized;
}

async function readJson(path: string, label: string): Promise<Record<string, unknown>> {
  let value: unknown;
  try { value = parsePiDocument(await readFile(path), label); }
  catch (error) { throw new PiResourcesError("ENV_RUNTIME_INSTALL_FAILED", `${label} is not valid JSON`, { cause: error }); }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new PiResourcesError("ENV_RUNTIME_INSTALL_FAILED", `${label} must be an object`);
  }
  return value as Record<string, unknown>;
}

type PiResourcesManifest = { extensions: string[] };

async function readManifest(resourceRoot: string): Promise<PiResourcesManifest> {
  if(!(await readdir(resourceRoot)).includes("extensions"))return {extensions:[]};
  const entries=await readdir(join(resourceRoot,"extensions"),{withFileTypes:true}).catch((cause:unknown)=>{throw new PiResourcesError("ENV_RUNTIME_INSTALL_FAILED","Pi extensions directory is missing",{cause})});
  if(!entries.length||entries.some(e=>!e.isDirectory()))throw new PiResourcesError("ENV_RUNTIME_INSTALL_FAILED","Expected Pi extension packages in extensions/");
  return {extensions:entries.map(e=>"extensions/"+e.name).sort()};
}

/** Resolve the explicit entry files a manifest extension directory declares. */
async function extensionEntries(resourceRoot: string, directory: string): Promise<string[]> {
  const manifest = await readJson(join(resourceRoot, directory, "package.json"), `${directory}/package.json`);
  const pi = manifest.pi;
  if (pi === undefined || typeof pi !== "object" || Array.isArray(pi)) {
    throw new PiResourcesError("ENV_RUNTIME_INSTALL_FAILED", `${directory}/package.json has no pi field`);
  }
  const pkg=pi as Record<string,unknown>;
  if (pkg.extensions===undefined && Array.isArray(pkg.skills) && pkg.skills.length) return [];
  const declared = pkg.extensions;
  if (!Array.isArray(declared) || declared.length === 0
    || declared.some(item => typeof item !== "string" || item.trim() === "")) {
    throw new PiResourcesError("ENV_RUNTIME_INSTALL_FAILED", `${directory}/package.json pi.extensions must be a non-empty array`);
  }
  const entries: string[] = [];
  for (const item of declared) {
    const entry = resourceRelative(item, `${directory} pi.extensions entry`);
    entries.push(`${directory}/${entry}`);
    try {
      await access(join(resourceRoot, directory, entry));
    } catch (error) {
      throw new PiResourcesError("ENV_RUNTIME_INSTALL_FAILED", `${directory}/${entry} does not exist in the resources`, { cause: error });
    }
  }
  return entries;
}

async function readPythonDependencies(resourceRoot: string) {
  const source = await readFile(join(resourceRoot, "dependencies.lock")).catch(error => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return null;
    throw error;
  });
  if (source === null) return [];
  try { return parsePiDependencies(source); }
  catch (error) {
    const detail = error instanceof Error && error.message.startsWith("dependencies.lock ")
      ? error.message : "dependencies.lock is not valid JSON";
    throw new PiResourcesError("ENV_RUNTIME_INSTALL_FAILED", detail, { cause: error });
  }
}

/**
 * Stage an isolated copy of Pi resources and resolve what the runtime needs
 * from it. The copy keeps the selected relative layout, so extensions that
 * locate native resources relative to their own file keep working.
 */
export async function stagePiResources(options: PiResourcesOptions, signal: AbortSignal): Promise<StagedPiResources> {
  signal.throwIfAborted();
  const manifest = options.path ? await readManifest(options.path) : { extensions: [] };
  signal.throwIfAborted();
  const entries: string[] = [];
  for (const directory of manifest.extensions) entries.push(...await extensionEntries(options.path!, directory));
  signal.throwIfAborted();
  const dependencies = options.path ? await readPythonDependencies(options.path) : [];
  const installable = dependencies.filter(item => (item.kind === "required" || item.kind === "optional") && !item.platformLocked);
  const root = await mkdtemp(join(tmpdir(), "evaluator-pi-resources-"));
  try {
    const resourcesDir = join(root, "resources");
    if (!options.path) await mkdir(resourcesDir);
    else await cp(options.path, resourcesDir, {
      recursive: true,
      filter: path => {
        const name = basename(path);
        if (isCredentialFile(path) || isPrivateDirectory(name))
          throw new PiResourcesError("CONFIG_INVALID", "Remove private state from resource " + name);
        return ![".git", ".venv", "node_modules", "__pycache__"].includes(name);
      },
    });
    signal.throwIfAborted();
    if(entries.length)await access(join(resourcesDir, "extensions"));
    if (options.settings !== undefined) {
      await writeFile(join(resourcesDir, "settings.json"), `${JSON.stringify(options.settings, null, 2)}\n`, "utf8");
    }
    return {
      root,
      resourcePath: resourcesDir,
      entries,
      pythonPackages: installable.map(item => `${item.package}==${item.pin}`),
      pythonRequiredModules: dependencies.filter(item => item.kind === "required").map(item => item.module),
    };
  } catch (error) {
    await rm(root, { recursive: true, force: true });
    if (error instanceof PiResourcesError) throw error;
    throw new PiResourcesError("ENV_RUNTIME_INSTALL_FAILED", "failed to stage Pi resources", { cause: error });
  }
}
