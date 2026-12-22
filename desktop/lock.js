'use strict';

const SHORTCUTS = Object.freeze([
    'CommandOrControl+W',
    'CommandOrControl+Shift+W',
    'CommandOrControl+T',
    'CommandOrControl+Shift+T',
    'CommandOrControl+N',
    'CommandOrControl+Tab',
    'CommandOrControl+Shift+Tab',
    'CommandOrControl+PageUp',
    'CommandOrControl+PageDown',
    'Alt+Left',
    'Alt+Right',
    'F5',
    'CommandOrControl+R',
    'CommandOrControl+Shift+R',
    // Windows may reject this one; registration failures are logged and left to the OS.
    'Alt+F4'
]);

function createShortcutLock({ globalShortcut, shortcuts = SHORTCUTS, logger = console }) {
    if (!globalShortcut) throw new Error('globalShortcut is required');
    let requested = false, focused = false, enabled = false, disposed = false;
    let registered = [];
    const registrationWarnings = new Set();
    const warn = (message) => { if (logger && logger.warn) logger.warn(message); };
    const warnRegistration = (accelerator, detail = '') => {
        if (registrationWarnings.has(accelerator)) return;
        registrationWarnings.add(accelerator);
        warn(`Could not reserve ${accelerator}${detail}; the operating system will handle it`);
    };
    const unregister = () => {
        registered.forEach((accelerator) => {
            try { globalShortcut.unregister(accelerator); }
            catch (error) { warn(`Could not release ${accelerator}: ${error.message}`); }
        });
        registered = [];
    };
    const update = () => {
        if (disposed) return;
        const next = requested && focused;
        if (next === enabled) return;
        enabled = next;
        unregister();
        if (!enabled) return;
        shortcuts.forEach((accelerator) => {
            try {
                if (globalShortcut.register(accelerator, () => {})) {
                    registered.push(accelerator);
                    registrationWarnings.delete(accelerator);
                } else warnRegistration(accelerator);
            } catch (error) {
                warnRegistration(accelerator, `: ${error.message}`);
            }
        });
    };
    return {
        setGridLock(value) { requested = !!value; update(); },
        setFocused(value) { focused = !!value; update(); },
        dispose() {
            if (disposed) return;
            disposed = true;
            enabled = false;
            unregister();
        },
        get enabled() { return enabled; },
        get registered() { return registered.slice(); }
    };
}

module.exports = { SHORTCUTS, createShortcutLock };
