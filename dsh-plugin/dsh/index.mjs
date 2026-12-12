/**
 * let-me-see-see (让我看看) Host half.
 *
 * Registers the local lmss MCP server (stdio) with `ctx.mcpManager` for the
 * lifetime of this plugin: disabling or removing the plugin withdraws the
 * registration, which unmounts the server and unregisters its tools. Nothing is
 * written to any DSH settings file and no credential is read here.
 */

/*
 * Filled in by `lmss install-dsh` for this machine: the Node.js that runs lmss and
 * the MCP server entry point of the let-me-see-see build. Never edit the installed copy by hand;
 * run `lmss install-dsh` again instead.
 */
const NODE_EXE = "__LMSS_NODE_EXE__";
const MCP_SERVER_SCRIPT = "__LMSS_MCP_SERVER_JS__";

/** This package's own name, used as the tab/plugin row identity downstream. */
export const name = 'lmss';

/** The manager service must exist before `apply` runs. */
export const inject = ['mcpManager'];

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host plugin context.
 */
export function apply(ctx) {
  ctx.effect(
    () =>
      ctx.mcpManager.register('lmss', {
        transport: 'stdio',
        command: NODE_EXE,
        args: [MCP_SERVER_SCRIPT],
      }),
    'lmss: MCP server registration',
  );
}
