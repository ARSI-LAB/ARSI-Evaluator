import type { InspectResources, ResourceIdentity } from "../../shared/resource-tree.mjs";
export type GraphResources = ResourceIdentity & { factoryModule: string };
export const inspect: InspectResources<GraphResources>;
