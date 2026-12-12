import { checkInstallation as checkFiles } from "../infrastructure/provenance/installation.js";
import { openPluginRegistry } from "./plugins/open-registry.js";

export { managedUninstallTarget } from "../infrastructure/provenance/installation.js";

// The installer runs this module directly with the candidate's Node.js.
if (import.meta.main) {
  await checkFiles();
  const registry = await openPluginRegistry();
  await registry.dispose();
}
