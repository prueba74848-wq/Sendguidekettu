(function (exports, patcher, metro, utils, assets, toasts, ui) {
  "use strict";

  const { before, after } = patcher;
  const { findByProps, findByStoreName } = metro;
  const { findInReactTree } = utils;
  const { getAssetIDByName } = assets;
  const { showToast } = toasts;

  const React = findByProps("createElement", "useState");
  const RN = findByProps("View", "Text", "StyleSheet");
  const TokenStore = findByStoreName("UserAuthTokenStore") || findByStoreName("AuthenticationStore");
  const LazyActionSheet = findByProps("openLazy", "hideActionSheet");
  const sheetMod = findByProps("ActionSheetRow");
  const ActionSheetRow = sheetMod?.ActionSheetRow;
  const ActionSheet = sheetMod?.ActionSheet ?? findByProps("ActionSheet")?.ActionSheet;
  const TitleHeader = findByProps("BottomSheetTitleHeader")?.BottomSheetTitleHeader;

  const API_BASE = "https://discord.com/api/v9";

  // The IDs here are only the defaults; the IDs in the plugin settings win.
  const GUIDES = [
    { key: "resignId", label: "Resign", id: "1581777699628650658" },
    { key: "reregionId", label: "Reregion", id: "1581777637947215883" },
    { key: "decryptId", label: "Decrypt", id: "1581777541012656369" },
    { key: "encryptId", label: "Encrypt", id: "1581777471727083713" },
    { key: "accountIdId", label: "Account ID (hex)", id: "1581776858217713742" },
    { key: "quickCodesId", label: "Quick codes (gundawg)", id: "1581776792128061573" },
  ];

  const store = (typeof vendetta !== "undefined" && vendetta.plugin && vendetta.plugin.storage) || {};
  for (const g of GUIDES) if (store[g.key] === undefined) store[g.key] = g.id;
  if (store.guideChannelId === undefined) store.guideChannelId = "";
  if (!store.cache || typeof store.cache !== "object") store.cache = {};

  let unpatchSheet = null;

  function getToken() {
    const ts = TokenStore;
    return ts.getToken ? ts.getToken() : ts.token;
  }

  const idOf = (g) => String(store[g.key] || "").trim() || g.id;
  const valid = (id) => /^\d{15,25}$/.test(id);
  // Snowflakes compared as numbers without BigInt: longer is bigger, same length compares as text.
  const snowGte = (a, b) => (a.length !== b.length ? a.length > b.length : a >= b);

  async function api(path, init) {
    const res = await fetch(API_BASE + path, {
      ...init,
      headers: { Authorization: getToken(), "Content-Type": "application/json" },
    });
    let body = null;
    try { body = await res.json(); } catch (_) {}
    return { ok: res.ok, status: res.status, body };
  }

  // Does this channel hold the message? (the guide is among the 100 messages around its ID)
  async function holds(channelId, messageId) {
    try {
      const r = await api(`/channels/${channelId}/messages?around=${messageId}&limit=100`);
      return r.ok && Array.isArray(r.body) && r.body.some((m) => m?.id === messageId);
    } catch (_) { return false; }
  }

  // Forwarding needs the channel of the guide, not only its ID. The guides were sent in a DM, so look
  // through the DMs that have had a message since the guide was posted, and remember where it was found.
  async function findSourceChannel(messageId) {
    const set = String(store.guideChannelId || "").trim();
    if (set && (await holds(set, messageId))) return set;
    const cached = store.cache[messageId];
    if (cached && (await holds(cached, messageId))) return cached;

    const r = await api("/users/@me/channels");
    if (!r.ok || !Array.isArray(r.body)) return null;
    const dms = r.body
      .filter((c) => c?.id && c.last_message_id && snowGte(String(c.last_message_id), messageId))
      .slice(0, 60);
    for (let i = 0; i < dms.length; i += 4) {
      const batch = dms.slice(i, i + 4);
      const hits = await Promise.all(batch.map((c) => holds(c.id, messageId)));
      const at = hits.indexOf(true);
      if (at >= 0) {
        store.cache[messageId] = batch[at].id;
        return batch[at].id;
      }
    }
    return null;
  }

  async function sendGuide(guide, targetId) {
    try {
      const messageId = idOf(guide);
      if (!valid(messageId)) return showToast(`The ${guide.label} message ID in the plugin settings isn't valid`);
      const sourceId = await findSourceChannel(messageId);
      if (!sourceId) return showToast("Guide not found. Check the message ID, or set the guide channel ID in the plugin settings");
      const r = await api(`/channels/${targetId}/messages`, {
        method: "POST",
        body: JSON.stringify({
          content: "",
          nonce: String(Date.now()) + String(Math.floor(Math.random() * 1e6)),
          message_reference: { type: 1, message_id: messageId, channel_id: sourceId }, // type 1 = forward
        }),
      });
      if (!r.ok) showToast(`Couldn't send the ${guide.label} guide: ${r.body?.message ?? "HTTP " + r.status}`);
    } catch (e) {
      showToast(`Couldn't send the ${guide.label} guide: ${e?.message ?? e}`);
    }
  }

  function makeRow(label, iconName, onPress, key) {
    if (!ActionSheetRow) return null;
    const id = getAssetIDByName(iconName) ?? getAssetIDByName("ic_link");
    return React.createElement(ActionSheetRow, {
      key, label,
      icon: id ? React.createElement(ActionSheetRow.Icon, { source: id }) : undefined,
      onPress,
    });
  }

  const hide = () => { try { LazyActionSheet.hideActionSheet(); } catch (_) {} };

  // The little menu that opens after tapping "Send guide".
  function Picker(props) {
    const rows = GUIDES.map((g) => makeRow(g.label, "ic_message", () => { hide(); sendGuide(g, props.channelId); }, "guide-" + g.key));
    return React.createElement(ActionSheet, null,
      TitleHeader ? React.createElement(TitleHeader, { title: "Send guide", onClose: hide }) : null,
      React.createElement(ActionSheetRow.Group, null, ...rows.filter(Boolean)));
  }

  function openPicker(channelId) {
    hide();
    setTimeout(() => {
      LazyActionSheet.openLazy(Promise.resolve({ default: Picker }), "SendGuidePicker", { channelId });
    }, 250);
  }

  function onLoad() {
    unpatchSheet = before("openLazy", LazyActionSheet, ([component, sheetKey, props]) => {
      try {
        const message = props?.message;
        if (sheetKey !== "MessageLongPressActionSheet" || !message?.channel_id) return;
        if (!ActionSheetRow || typeof component?.then !== "function") return;
        const channelId = message.channel_id;

        component.then((instance) => {
          const unpatch = after("default", instance, (_, tree) => {
            try {
              React.useEffect(() => () => { unpatch(); }, []);
              const row = ActionSheet
                ? makeRow("Send guide", "ic_forward", () => openPicker(channelId), "ps4-guide")
                : null;
              // without the picker component, fall back to one row per guide
              const buttons = row ? [row] : GUIDES.map((g) => makeRow("Send guide: " + g.label, "ic_forward", () => { hide(); sendGuide(g, channelId); }, "guide-" + g.key));
              const groups = findInReactTree(tree, (c) => Array.isArray(c) && c[0]?.type?.name === "ActionSheetRowGroup");
              if (groups && groups.length) {
                for (const group of groups) {
                  const rows = findInReactTree(group, (c) => Array.isArray(c) && c.some((ch) => ch?.type?.name === "ActionSheetRow"));
                  if (rows) { rows.push(...buttons.filter(Boolean)); return; } // end of the first group (after Forward)
                }
                if (ActionSheetRow.Group) groups.splice(0, 0, React.createElement(ActionSheetRow.Group, null, ...buttons.filter(Boolean)));
              }
            } catch (e) {
              console.error("[SendGuide] action sheet patch", e);
            }
          });
        }).catch(() => {});
      } catch (e) {
        console.error("[SendGuide] openLazy", e);
      }
    });
  }

  function onUnload() {
    if (unpatchSheet) unpatchSheet();
    unpatchSheet = null;
  }

  function Settings() {
    const [, force] = React.useState(0);
    const text = ui.semanticColors?.TEXT_NORMAL;
    const muted = ui.semanticColors?.TEXT_MUTED;
    const border = ui.semanticColors?.BACKGROUND_MODIFIER_ACCENT;
    const FIELDS = [
      ...GUIDES.map((g) => [g.key, g.label + " guide: message ID", g.id]),
      ["guideChannelId", "Guide channel ID (optional)", "empty = found automatically in your DMs"],
    ];
    return React.createElement(RN.ScrollView, { style: { flex: 1 }, contentContainerStyle: { padding: 16 } },
      React.createElement(RN.Text, { style: { color: muted, marginBottom: 12 } },
        "Long-press any message, tap Send guide and pick one. The guide is forwarded into that channel. " +
        "To change a guide, paste its new message ID (Developer Mode, then Copy Message ID). Clear a box to go back to the original ID."),
      ...FIELDS.map(([key, label, hint]) => React.createElement(RN.View, { key, style: { marginBottom: 14 } },
        React.createElement(RN.Text, { style: { color: text, fontWeight: "600", marginBottom: 4 } }, label),
        React.createElement(RN.TextInput, {
          defaultValue: String(store[key] || ""),
          placeholder: hint,
          placeholderTextColor: muted,
          autoCapitalize: "none",
          autoCorrect: false,
          onChangeText: (v) => { store[key] = v.trim(); if (key !== "guideChannelId") store.cache = {}; force((n) => n + 1); },
          style: { color: text, borderWidth: 1, borderColor: border, borderRadius: 8, padding: 10 },
        }),
      )),
    );
  }


  exports.default = { onLoad, onUnload, settings: Settings };
  Object.defineProperty(exports, "__esModule", { value: true });
  return exports;
})({}, vendetta.patcher, vendetta.metro, vendetta.utils, vendetta.ui.assets, vendetta.ui.toasts, vendetta.ui);
