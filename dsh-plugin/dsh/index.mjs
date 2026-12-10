/**
 * AgentHub Host half.
 *
 * Registers the local AgentHub MCP server (stdio) with `ctx.mcpManager` for the
 * lifetime of this plugin: disabling or removing the plugin withdraws the
 * registration, which unmounts the server and unregisters its tools. Nothing is
 * written to any DSH settings file and no credential is read here.
 */

/*
 * Filled in by `agenthub install-dsh` for this machine: the Node.js that runs AgentHub and
 * the MCP server entry point of the AgentHub build. Never edit the installed copy by hand;
 * run `agenthub install-dsh` again instead.
 */
const NODE_EXE = "__AGENTHUB_NODE_EXE__";
const MCP_SERVER_SCRIPT = "__AGENTHUB_MCP_SERVER_JS__";

/** This package's own name, used as the tab/plugin row identity downstream. */
export const name = 'agenthub';

/** The manager service must exist before `apply` runs. */
export const inject = ['mcpManager'];

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx - Host plugin context.
 */
export function apply(ctx) {
  ctx.effect(
    () =>
      ctx.mcpManager.register('agenthub', {
        transport: 'stdio',
        command: NODE_EXE,
        args: [MCP_SERVER_SCRIPT],
      }),
    'agenthub: MCP server registration',
  );
}
