// Run locally as a repository maintainer. PR jobs have read-only permissions.
import { execFileSync } from "node:child_process";

const repo = "repos/ARSI-LAB/ARSI-Evaluator";
const check = "install-required";
const api = (path, body) => JSON.parse(execFileSync("gh", ["api", repo + path,
  ...(body ? ["--method", "POST", "--input", "-"] : [])], {
  encoding: "utf8", input: body && JSON.stringify(body),
}));
const head = () => api("/commits/master").sha;
const sha = head();
const rules = () => api("/rules/branches/master");
function enabled() {
  return rules().some(rule => rule.type === "required_status_checks" &&
    rule.parameters.required_status_checks.some(item => item.context === check));
}
if (enabled()) {
  console.log("install-required already applies to master.");
  process.exit(0);
}

const runs = api("/actions/runs?branch=master&event=push&head_sha=" + sha).workflow_runs;
const run = runs.find(value => value.path === ".github/workflows/install-ci.yml" && value.head_sha === sha);
if (!run || run.status !== "completed") {
  console.error("No completed installation workflow on master at " + sha + ". No rules changed.");
  process.exit(1);
}
const job = api("/actions/runs/" + run.id + "/jobs").jobs.find(value => value.name === check);
if (job?.conclusion !== "success") throw Error("The required installation checks have not passed");
const app = api("/check-runs/" + job.check_run_url.split("/").at(-1)).app;
if (app.slug !== "github-actions" || head() !== sha) throw Error("Unexpected check source or master changed");
if (process.argv.length === 3 && process.argv[2] === "--apply") {
  api("/rulesets", {
    name: "Evaluator installation CI", target: "branch", enforcement: "active",
    conditions: { ref_name: { include: ["refs/heads/master"], exclude: [] } },
    rules: [{ type: "required_status_checks", parameters: {
      strict_required_status_checks_policy: false,
      required_status_checks: [{ context: check, integration_id: app.id }],
    } }],
  });
  if (!enabled()) throw Error("The created rule is not active on master");
  console.log("Verified active install-required rule on master.");
} else {
  console.log("Checks passed at " + sha + ". Use --apply to add the master rule.");
}
