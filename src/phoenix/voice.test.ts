/*
 * Vesktop, a desktop app aiming to give you a snappier Discord Experience
 * Copyright (c) 2026 Voxland contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

import { expect, it, vi } from "vite-plus/test";

const source = readFileSync("phoenix/voxland-voice.js", "utf8");

type Fields = Record<string, { default: string; onChange(): void }>;
type Shortcut = { key: string; ctrl: boolean; alt: boolean; shift: boolean; run(): Promise<void> };

function load() {
    const shortcuts = new Set<Shortcut>();
    const values: Record<string, string> = {};
    let fields: Fields;
    const settings = {
        define(schema: Fields) {
            fields = schema;
            for (const [key, field] of Object.entries(fields)) values[key] = field.default;
            return values;
        }
    };
    const voice = vi.fn();
    const ui = {
        toast: vi.fn(),
        addShortcut(shortcut: Shortcut) {
            shortcuts.add(shortcut);
            return () => shortcuts.delete(shortcut);
        }
    };
    runInNewContext(source, { phoenix: { settings, discord: { voice }, ui } });
    function change(key: string, text: string) {
        values[key] = text;
        fields[key].onChange();
    }
    return { shortcuts, voice, change, toast: ui.toast };
}

it("only binds disconnect on request and releases stale and conflicting bindings", async () => {
    const { shortcuts, change, voice } = load();
    expect(shortcuts.size).toBe(2);
    expect(voice).not.toHaveBeenCalled();
    change("leave", "Ctrl+Shift+8");
    const leave = [...shortcuts].find(s => s.key === "8")!;
    expect(leave).toMatchObject({ ctrl: true, shift: true, alt: false });
    await leave.run();
    expect(voice).toHaveBeenCalledWith("leave");
    change("toggleMute", "alt + CTRL + D");
    expect([...shortcuts].map(s => s.key)).toEqual(["8"]);
    change("leave", "Shift+T");
    expect(shortcuts.size).toBe(0);
    change("toggleDeafen", "");
    expect(shortcuts.size).toBe(1);
    const [mute] = shortcuts;
    expect(mute).toMatchObject({ key: "d", ctrl: true, alt: true, shift: false });
    await mute.run();
    expect(voice).toHaveBeenLastCalledWith("toggleMute");
});

it("reports a failed voice action without retrying the toggle", async () => {
    const { shortcuts, voice, toast } = load();
    voice.mockRejectedValue(new Error("no window"));
    await [...shortcuts].find(s => s.key === "d")!.run();
    expect(voice).toHaveBeenCalledExactlyOnceWith("toggleDeafen");
    expect(toast).toHaveBeenCalledOnce();
});
