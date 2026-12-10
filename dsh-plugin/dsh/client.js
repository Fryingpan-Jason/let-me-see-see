/* AgentHub client half: a right-sidebar tab type whose body frames the panel. */
window.__ModuleLoader__.load({
  // Must equal the name in dsh/package.json, or the graph row never resolves.
  id: 'agenthub-dsh-plugin',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    /** Tab-type identity: key for both the type registry and the body seat. */
    const TAB_ID = 'agenthub-dsh-plugin';
    /** Type discriminator opened by `openTab('agenthub')`. */
    const TAB_KIND = 'agenthub';

    /**
     * Panel address: AgentHub's own panel page, scoped to tasks DSH dispatched.
     * AgentHub allows exactly the dsh-app://app origin to frame it.
     * Filled in by `agenthub install-dsh` (the port follows AgentHub's configuration).
     */
    const PANEL_URL = "__AGENTHUB_PANEL_URL__";

    /** The framed panel, filling the docking pane's content box. */
    function AgentHubPanel() {
      return h(
        'div',
        {
          'data-agenthub-panel': 'root',
          style: { display: 'flex', width: '100%', height: '100%', minHeight: 0 },
        },
        h('iframe', {
          src: PANEL_URL,
          title: 'AgentHub',
          style: { flex: '1 1 auto', width: '100%', minHeight: 0, border: 0, background: 'transparent' },
          allow: 'clipboard-read; clipboard-write',
        }),
      );
    }

    const inject = ['slots', 'sidebarRightTabs'];

    /** @param {import('@deepseek-ai/cordis').Context} ctx - Client plugin context. */
    function apply(ctx) {
      // Stage one: the tab type and its guide entry on the right sidebar's start page.
      ctx.effect(
        () =>
          ctx.sidebarRightTabs.register({
            id: TAB_ID,
            kind: TAB_KIND,
            priority: 'extension',
            title: () => 'AgentHub',
            guide: [
              {
                id: 'agenthub',
                order: 30,
                title: () => 'AgentHub',
                description: () => '本机 AgentHub 面板（iframe）',
              },
            ],
          }),
        'agenthub: sidebar tab type',
      );

      // Stage two: the body rendered under the same key when the tab is open.
      ctx.effect(
        () =>
          ctx.slots.inject('sidebar.right.pane.tab', () =>
            ctx.slots.register(
              { name: 'sidebar.right.pane.tab', key: TAB_ID },
              AgentHubPanel,
            ),
          ),
        'agenthub: sidebar tab body',
      );
    }

    return { inject, apply };
  },
});
