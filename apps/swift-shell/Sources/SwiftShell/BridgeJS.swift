import Foundation

/// JavaScript injected into the webview before page scripts run.
/// Re-creates the `window.aether` surface the Electron preload exposes.
let bridgeJS = #"""
(function () {
  const pending = new Map();
  let idc = 0;

  function invoke(channel, args) {
    return new Promise((resolve, reject) => {
      const id = "m" + (++idc) + "-" + Date.now();
      pending.set(id, { resolve, reject });
      window.webkit.messageHandlers.aetherInvoke.postMessage({
        id: id,
        channel: String(channel),
        args: args === undefined || args === null ? {} : args,
      });
    });
  }

  window.__aetherResolve = function (id, ok, payload) {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    if (ok) p.resolve(payload);
    else p.reject(new Error((payload && payload.message) || String(payload || "invoke failed")));
  };

  const listeners = new Map();
  window.__aetherEvent = function (channel, payload) {
    const list = listeners.get(channel) || [];
    for (const handler of [...list]) {
      try { handler(payload); } catch (e) { console.error(e); }
    }
  };

  function subscribe(channel, handler) {
    if (!listeners.has(channel)) listeners.set(channel, []);
    listeners.get(channel).push(handler);
    let disposed = false;
    return function () {
      if (disposed) return;
      disposed = true;
      const list = listeners.get(channel) || [];
      const i = list.indexOf(handler);
      if (i >= 0) list.splice(i, 1);
    };
  }

  window.aether = {
    isNative: true,
    platform: "macos",
    invoke: invoke,
    onConversationEvent: (handler) => subscribe("aether:conversation-event", handler),
    onRefreshData: (handler) => subscribe("aether:refresh-data", handler),
    onSpeechEvent: (handler) => subscribe("aether:speech-event", handler),
    onDaemonRestartDeferred: (handler) => subscribe("aether:daemon-restart-deferred", handler),
    onDaemonStatus: (handler) => subscribe("aether:daemon-status", handler),
    onNavigate: (handler) => subscribe("aether:navigate", (payload) => handler(payload && payload.view, payload && payload.extra)),
    onSelectConversation: (handler) =>
      subscribe("aether:select-conversation", (payload) => handler(typeof payload === "string" ? payload : payload && payload.instanceId)),
    emitSelectConversation: (instanceId) =>
      window.webkit.messageHandlers.aetherEmit.postMessage({
        channel: "aether:select-conversation",
        payload: { instanceId: instanceId },
      }),
    onNewConversation: (handler) => subscribe("aether:new-conversation", handler),
    onComposerPrefill: (handler) => subscribe("aether:composer-prefill", handler),
    onSendMessage: (handler) => subscribe("aether:send-message", handler),
    onAutoPilotEvent: (handler) => subscribe("aether:autopilot-event", handler),
    onRuntimeUpdateProgress: (handler) => subscribe("aether:runtime-update-progress", handler),
    onOAuthCallback: (handler) => subscribe("aether:oauth-callback", handler),
    onIslandState: (handler) => subscribe("aether:island-state", handler),
    onPetState: (handler) => subscribe("aether:pet-state", handler),
    onThemeSync: (handler) => subscribe("aether:theme-sync", handler),
  };
})();
"""#

enum BridgeEvents {
    static let channels = [
        "aether:conversation-event",
        "aether:refresh-data",
        "aether:speech-event",
        "aether:daemon-restart-deferred",
        "aether:daemon-status",
        "aether:navigate",
        "aether:select-conversation",
        "aether:new-conversation",
        "aether:composer-prefill",
        "aether:send-message",
        "aether:autopilot-event",
        "aether:runtime-update-progress",
        "aether:oauth-callback",
        "aether:island-state",
        "aether:pet-state",
        "aether:theme-sync",
    ]
}
