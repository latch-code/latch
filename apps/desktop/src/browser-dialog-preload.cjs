'use strict'
// A sandboxed tab gets only the three web dialog functions. No IPC object, origin argument, application
// capabilities or resource names are exposed. Sync blocks the calling document as these DOM methods require.
// Main is asynchronous, validates the frame and owns the deadline. Chromium still blocks native dialogs and print.
const { contextBridge, ipcRenderer } = require('electron')

if (process.isMainFrame && ['http:', 'https:'].includes(Reflect.get(globalThis, 'location')?.protocol)) {
  contextBridge.executeInMainWorld({
    func: ask => {
      const request = (kind, message) => ask(kind, String(message ?? '').slice(0, 1024))
      Reflect.set(globalThis, 'alert', message => {
        request('alert', message)
      })
      Reflect.set(globalThis, 'confirm', message => request('confirm', message) === true)
      Reflect.set(globalThis, 'prompt', message => {
        const result = request('prompt', message)
        if (result === false) throw new Error('prompt is unavailable')
        return typeof result === 'string' ? result : null
      })
    },
    args: [(kind, message) => ipcRenderer.sendSync('latch:guest-dialog', kind, message)],
  })
}
