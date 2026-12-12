/* let-me-see-see (让我看看) client half: a right-sidebar tab type whose body frames the panel. */
window.__ModuleLoader__.load({
  // Must equal the name in dsh/package.json, or the graph row never resolves.
  id: 'lmss-dsh-plugin',
  factory(require) {
    const React = require('react');
    const h = React.createElement;

    /** Tab-type identity: key for both the type registry and the body seat. */
    const TAB_ID = 'lmss-dsh-plugin';
    /** Type discriminator opened by `openTab('lmss')`. */
    const TAB_KIND = 'lmss';

    /**
     * Panel address: let-me-see-see's own panel page, scoped to tasks DSH dispatched.
     * let-me-see-see allows exactly the dsh-app://app origin to frame it.
     * Filled in by `lmss install-dsh` (the port follows let-me-see-see's configuration).
     */
    const PANEL_URL = "__LMSS_PANEL_URL__";
    /** V2 3D peeking emoji icon (64x64 PNG data URI), filled in by `lmss install-dsh`. */
    const ICON_DATA_URI = "__LMSS_ICON_DATA_URI__";
    /** Only pages served by let-me-see-see itself may ask for a draft fill. */
    const PANEL_ORIGIN = new URL(PANEL_URL).origin;
    /** Longest text a single fill accepts; a sync message is far shorter. */
    const MAX_FILL_CHARS = 100000;

    /**
     * Composer input faces of the mounted sessions, newest last. Each entry keeps a
     * zero-size probe node so a fill can prefer the composer that is actually on screen.
     */
    const composers = [];

    /** V2 icon rendered inside the right-sidebar start page card. */
    function LmssGuideIcon(props) {
      const size = (props && props.size) || 26;
      return h('img', {
        src: ICON_DATA_URI,
        width: size,
        height: size,
        alt: '',
        'aria-hidden': 'true',
        style: { display: 'block', width: size, height: size, borderRadius: Math.round(size * 0.22) },
      });
    }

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
        'data-lmss-sync': 'receiver',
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
    function LmssPanel() {
      return h(
        'div',
        {
          'data-lmss-panel': 'root',
          style: { display: 'flex', width: '100%', height: '100%', minHeight: 0 },
        },
        h('iframe', {
          src: PANEL_URL,
          title: '让我看看',
          style: { flex: '1 1 auto', width: '100%', minHeight: 0, border: 0, background: 'transparent' },
          allow: 'clipboard-read; clipboard-write',
        }),
      );
    }

    const inject = ['slots', 'sidebarRightTabs'];

    /** let-me-see-see panel → this plugin: `hello` announces the bridge, `fill-draft` fills the composer draft. */
    function onPanelMessage(event) {
      if (event.origin !== PANEL_ORIGIN || !event.source) return;
      const data = event.data;
      if (!data || typeof data !== 'object') return;
      if (data.type === 'lmss:hello') {
        event.source.postMessage({ type: 'lmss:bridge-ready' }, PANEL_ORIGIN);
      } else if (data.type === 'lmss:fill-draft' && typeof data.id === 'string' && typeof data.text === 'string') {
        const ok = data.text.trim() !== '' && data.text.length <= MAX_FILL_CHARS && fillDraft(data.text);
        event.source.postMessage({ type: 'lmss:fill-result', id: data.id, ok }, PANEL_ORIGIN);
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
            title: () => '让我看看',
            guide: [
              {
                id: 'lmss',
                order: 30,
                icon: LmssGuideIcon,
                title: () => '让我看看',
                description: () => '本机「让我看看」子代理面板（iframe）',
              },
            ],
          }),
        'lmss: sidebar tab type',
      );

      // Stage two: the body rendered under the same key when the tab is open.
      ctx.effect(
        () =>
          ctx.slots.inject('sidebar.right.pane.tab', () =>
            ctx.slots.register(
              { name: 'sidebar.right.pane.tab', key: TAB_ID },
              LmssPanel,
            ),
          ),
        'lmss: sidebar tab body',
      );

      // Stage three: "sync to master" from the panel lands in the composer draft of the conversation on screen.
      ctx.effect(
        () =>
          ctx.slots.inject('conversation.input.right', () =>
            ctx.slots.register({ name: 'conversation.input.right', id: 'lmss-sync', order: 1000 }, SyncReceiver),
          ),
        'lmss: composer sync receiver',
      );
      ctx.effect(() => {
        window.addEventListener('message', onPanelMessage);
        return () => window.removeEventListener('message', onPanelMessage);
      }, 'lmss: panel sync bridge');
    }

    return { inject, apply };
  },
});
