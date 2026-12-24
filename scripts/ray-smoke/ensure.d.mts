export declare function deploymentFingerprint(packageDigest: string, workspace?: string): Promise<string>;

export type ServiceState = {
  id: string;
  imageId: string;
  running: boolean;
  health: string | null;
  resourceDirectory?: string | null;
};

export declare function deploymentPlan(
  fingerprint: string,
  image: { id: string; fingerprint: string | null } | null,
  states: Record<string, ServiceState | undefined>,
  expectedResourceDirectory?: string | null,
): { build: boolean; ready: boolean; forceRecreate: boolean };

export declare function stageDeploymentBuildContext(workspace?: string): Promise<{ directory: string; dispose(): Promise<void> }>;
export declare function prepareJobsToken(directory: string): Promise<string>;
