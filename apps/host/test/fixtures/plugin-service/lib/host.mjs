// A Host module for plugin-services.test.ts: refuses to activate with the greeting `refuse`.
export default {
  activate(context) {
    if (context.settings.get('greeting') === 'refuse') throw new Error('refused')
  },
}
