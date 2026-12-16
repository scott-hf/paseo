import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createHfSdkRunnerProvider, parseModels } from "./server/provider.js";
import { Roster, rosterOptionsFromEnv } from "./server/runner.js";

// Runner locations (daemon environment):
//   HF_SDK_RUNNER_URLS         explicit list, `name=http://host:8796,name2=http://host2:8796` (wins)
//   HF_FLEET_DASHBOARD_URL     the fleet hub dashboard; its /api/machines is the roster, runner = http://<host>:8796
//   HF_SDK_RUNNER_MODELS       model picker entries, `id=Label,id=Label` (default: the Claude set, see DEFAULT_MODELS)
//   HF_SDK_RUNNER_PORT         runner port for roster hosts (default 8796)
//   HF_DASHBOARD_URL           dashboard a new agent's ad hoc work item is created on (default the hub, :8789);
//                              the run starts on the first roster runner (the local one on a fleet daemon)
//   HF_ADHOC_PROJECT           tracker project of an item whose cwd folder is no tracker project (default AutomationPortal)
// With none of them set the plugin attaches to the runner on this machine (http://127.0.0.1:8796).
export default function contribute(server: Pick<PluginServerContext, "registerProvider">) {
  const roster = new Roster(rosterOptionsFromEnv(process.env));
  server.registerProvider(createHfSdkRunnerProvider({ roster, models: parseModels(process.env.HF_SDK_RUNNER_MODELS) }));
  return () => {};
}
