// @description Set mute, deafen and disconnect shortcuts while Discord has focus.
// @author Voxland contributors
// @version 0.1.0
// @platform linux-x86_64
// @permissions discord-write
// Copyright (c) 2026 Voxland contributors
// SPDX-License-Identifier: GPL-3.0-or-later

const actions = {
    toggleMute: "Toggle mute",
    toggleDeafen: "Toggle deafen",
    leave: "Disconnect from voice"
};

const removers = new Map();
let revision = 0;
/** @type {(() => void) | undefined} */
let dismissWarning;

/** @param {keyof typeof actions} action */
function binding(action, initial = "") {
    return {
        type: /** @type {const} */ ("text"),
        title: actions[action],
        default: initial,
        description: "Use Ctrl or Alt with a letter or digit. Shift is optional. Clear to disable.",
        async onChange() {
            removers.get(action)?.();
            removers.delete(action);
            dismissWarning?.();
            dismissWarning = undefined;
            // Sunbird reports each keystroke, including partial chords like Ctrl+S in Ctrl+Shift+8.
            const edit = ++revision;
            await phoenix.sleep(500);
            if (edit === revision) bind();
        }
    };
}

const settings = phoenix.settings.define({
    toggleMute: binding("toggleMute", "Ctrl+Alt+M"),
    toggleDeafen: binding("toggleDeafen", "Ctrl+Alt+D"),
    leave: binding("leave")
});

/** @param {string} text */
function parse(text) {
    const parts = text
        .toLowerCase()
        .split("+")
        .map(part => part.trim());
    const key = parts.pop();
    if (!key || !/^[a-z0-9]$/.test(key) || parts.some(part => !["ctrl", "alt", "shift"].includes(part))) return;
    const ctrl = parts.includes("ctrl");
    const alt = parts.includes("alt");
    if ((!ctrl && !alt) || new Set(parts).size !== parts.length) return;
    return { key, ctrl, alt, shift: parts.includes("shift") };
}

/** @param {keyof typeof actions} action */
async function run(action) {
    try {
        await phoenix.discord.voice(action);
    } catch {
        phoenix.ui.toast(`Could not run ${actions[action]}. Check your call and Sunbird build.`);
    }
}

function bind() {
    const { addShortcut } = phoenix.ui;
    if (!addShortcut || !phoenix.discord?.voice) {
        throw new Error("This Sunbird build lacks desktop voice shortcuts.");
    }
    for (const remove of removers.values()) remove();
    removers.clear();
    const bindings = new Map();
    let warning;
    const keys = /** @type {(keyof typeof actions)[]} */ (Object.keys(actions));
    for (const action of keys) {
        const text = settings[action].trim();
        if (!text) continue;
        const shortcut = parse(text);
        if (!shortcut) {
            warning ??= `Invalid shortcut for ${actions[action]}.`;
            continue;
        }
        const id = JSON.stringify(shortcut);
        if (bindings.has(id)) {
            bindings.set(id, null);
            warning ??= "Duplicate shortcut. Choose a different key for each action.";
        } else {
            bindings.set(id, { action, shortcut });
        }
    }
    for (const binding of bindings.values()) {
        if (!binding) continue;
        const { action, shortcut } = binding;
        removers.set(action, addShortcut({ ...shortcut, run: () => run(action) }));
    }
    if (warning) dismissWarning = phoenix.ui.notify({ title: warning });
}

bind();
