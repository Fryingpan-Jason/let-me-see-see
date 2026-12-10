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
    /** Only pages served by AgentHub itself may ask for a draft fill. */
    const PANEL_ORIGIN = new URL(PANEL_URL).origin;
    /** Longest text a single fill accepts; a sync message is far shorter. */
    const MAX_FILL_CHARS = 100000;

    /**
     * Composer input faces of the mounted sessions, newest last. Each entry keeps a
     * zero-size probe node so a fill can prefer the composer that is actually on screen.
     */
    const composers = [];

    /** Invisible cell beside the submit button: lends this session's input actions to the sync bridge. */
    function SyncReceiver(props) {
      const actions = props.inputActions;
      const probe = React.useRef(null);
      React.useEffect(() => {
        if (!actions) return undefined;
        const entry = { actions, probe };
        composers.push(entry);
        return () => {
          const i = composers.indexOf(entry);
          if (i >= 0) composers.splice(i, 1);
        };
      }, [actions]);
      return h('span', {
        ref: probe,
        'aria-hidden': 'true',
        'data-agenthub-sync': 'receiver',
        style: { display: 'inline-block', width: 0, height: 0, overflow: 'hidden' },
      });
    }

    /**
     * Put the text into the draft of the conversation on screen, at the caret, without sending:
     * the user reviews it and presses Enter. Returns whether the composer accepted it.
     */
    function fillDraft(text) {
      const visible = composers.filter((c) => c.probe.current && c.probe.current.getClientRects().length > 0);
      const target = (visible.length > 0 ? visible : composers)[(visible.length > 0 ? visible : composers).length - 1];
      if (!target) return false;
      try {
        return target.actions.insertText(text, target.actions.captureInsertion()) === true;
      } catch {
        return false;
      }
    }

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

    /** AgentHub panel → this plugin: `hello` announces the bridge, `fill-draft` fills the composer draft. */
    function onPanelMessage(event) {
      if (event.origin !== PANEL_ORIGIN || !event.source) return;
      const data = event.data;
      if (!data || typeof data !== 'object') return;
      if (data.type === 'agenthub:hello') {
        event.source.postMessage({ type: 'agenthub:bridge-ready' }, PANEL_ORIGIN);
      } else if (data.type === 'agenthub:fill-draft' && typeof data.id === 'string' && typeof data.text === 'string') {
        const ok = data.text.trim() !== '' && data.text.length <= MAX_FILL_CHARS && fillDraft(data.text);
        event.source.postMessage({ type: 'agenthub:fill-result', id: data.id, ok }, PANEL_ORIGIN);
      }
    }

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

      // Stage three: "sync to master" from the panel lands in the composer draft of the conversation on screen.
      ctx.effect(
        () =>
          ctx.slots.inject('conversation.input.right', () =>
            ctx.slots.register({ name: 'conversation.input.right', id: 'agenthub-sync', order: 1000 }, SyncReceiver),
          ),
        'agenthub: composer sync receiver',
      );
      ctx.effect(() => {
        window.addEventListener('message', onPanelMessage);
        return () => window.removeEventListener('message', onPanelMessage);
      }, 'agenthub: panel sync bridge');
    }

    return { inject, apply };
  },
});
