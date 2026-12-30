import { contextBridge, ipcRenderer, type IpcRendererEvent } from "electron";

export const REMOTE_HOST_IPC_CHANNELS = {
  command: "remote-host:command",
  answer: "remote-host:answer",
  ice: "remote-host:ice",
  input: "remote-host:input",
  state: "remote-host:state",
  ended: "remote-host:ended",
  hudState: "remote-hud:state",
  hudDisconnect: "remote-hud:disconnect",
  hudOpenPermission: "remote-hud:open-permission",
} as const;

export type RemoteHostPermissionKind = "screen" | "accessibility";

export interface RemoteHostBridge {
  onCommand: (cb: (command: unknown) => void) => () => void;
  sendAnswer: (sessionId: string, payload: unknown) => void;
  sendIce: (sessionId: string, candidate: unknown) => void;
  sendInput: (sessionId: string, rawMessage: unknown) => void;
  sendState: (sessionId: string, state: string, detail?: string) => void;
  sendEnded: (sessionId: string, reason: string) => void;
  onHudState: (cb: (state: unknown) => void) => () => void;
  requestDisconnect: () => void;
  openPermissionSettings: (kind: RemoteHostPermissionKind) => void;
}

function subscribeChannel(channel: string, cb: (payload: unknown) => void): () => void {
  const listener = (_event: IpcRendererEvent, payload: unknown) => {
    cb(payload);
  };
  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.removeListener(channel, listener);
  };
}

const bridge: RemoteHostBridge = {
  onCommand: (cb) => subscribeChannel(REMOTE_HOST_IPC_CHANNELS.command, cb),
  sendAnswer: (sessionId, payload) => {
    ipcRenderer.send(REMOTE_HOST_IPC_CHANNELS.answer, { sessionId, payload });
  },
  sendIce: (sessionId, candidate) => {
    ipcRenderer.send(REMOTE_HOST_IPC_CHANNELS.ice, { sessionId, candidate });
  },
  sendInput: (sessionId, rawMessage) => {
    ipcRenderer.send(REMOTE_HOST_IPC_CHANNELS.input, { sessionId, rawMessage });
  },
  sendState: (sessionId, state, detail) => {
    ipcRenderer.send(REMOTE_HOST_IPC_CHANNELS.state, {
      sessionId,
      state,
      ...(detail !== undefined ? { detail } : {}),
    });
  },
  sendEnded: (sessionId, reason) => {
    ipcRenderer.send(REMOTE_HOST_IPC_CHANNELS.ended, { sessionId, reason });
  },
  onHudState: (cb) => subscribeChannel(REMOTE_HOST_IPC_CHANNELS.hudState, cb),
  requestDisconnect: () => {
    ipcRenderer.send(REMOTE_HOST_IPC_CHANNELS.hudDisconnect);
  },
  openPermissionSettings: (kind) => {
    ipcRenderer.send(REMOTE_HOST_IPC_CHANNELS.hudOpenPermission, kind);
  },
};

contextBridge.exposeInMainWorld("mementoRemoteHost", bridge);
