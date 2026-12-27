export function isCredentialFile(part: string): boolean;
export function isPrivateDirectory(part: string): boolean;
export type ResourceIdentity = {
  digest: string;
  hasSkills?: boolean;
  /** Relative files discovered through native plugin manifests. */
  skillFiles?: string[];
  harness: { name: string; versionRange: string; actualVersion?: string };
};
export type VisitResource = (path: string, content: Buffer, executable: boolean) => Promise<void>;
export type InspectResources<T extends ResourceIdentity = ResourceIdentity> =
  (root: string | undefined, expected?: string, visitFile?: VisitResource) => Promise<T>;
export function checkNativeSettings(settings: unknown, label: string): void;
export function assertCandidatePath(path: string): void;
export function scanTree(root: string | undefined, name: string, required: string[], expected?: string,
  visitFile?: VisitResource, validatePath?: (path: string) => void): Promise<{ result: ResourceIdentity; paths: Set<string> }>;
