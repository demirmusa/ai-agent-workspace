import type { CodeHostProvider } from '../control-server/code-hosts.js';
import type { ControlState } from '../control-server/types.js';
import { azureDevOpsPlugin } from './azure-devops/index.js';
import { githubPlugin } from './github/index.js';

/**
 * Server code of the plugins that ship with AIWS; their manifests are under assets/plugins. It is compiled with AIWS and
 * runs inside the control service, which registers what it provides through the same extension points installed plugins
 * use (control-server/code-hosts.ts). The plugin's switch in Settings → Plugins turns its sync work on and off.
 */
export interface BuiltInPlugin {
  /** The id of the bundled plugin (assets/plugins/<folder>/plugin.json). */
  id: string;
  /**
   * Moves data older AIWS versions kept in fields of this plugin's own into the provider-neutral ones; true when
   * anything changed. The store runs it once, on data written before the relational schema (`ControlStoreOptions.upgrade`).
   */
  migrate?(state: ControlState): boolean;
  /** The code host this plugin provides. */
  codeHost?(): CodeHostProvider;
}

export const BUILT_IN_PLUGINS: readonly BuiltInPlugin[] = [githubPlugin, azureDevOpsPlugin];
