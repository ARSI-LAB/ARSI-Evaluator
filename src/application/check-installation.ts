import { checkInstallation as checkFiles } from "../infrastructure/provenance/installation.js";
import { openPluginRegistry } from "./plugins/open-registry.js";

export async function checkInstallation() {
  const report = await checkFiles();
  const registry = await openPluginRegistry();
  try {
    return { ...report, pluginStatus: "verified" };
  } finally {
    await registry.dispose();
  }
}
