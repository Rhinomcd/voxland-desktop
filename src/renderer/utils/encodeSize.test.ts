/*
 * Vesktop, a desktop app aiming to give you a snappier Discord Experience
 * Copyright (c) 2026 Vendicated and Vesktop contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { describe, expect, it } from "vite-plus/test";

import { getMaxCaptureSize, scaleEncodeToSinkWants } from "./encodeSize";

const size = (width: number, height: number) => ({ width, height, framerate: 30 });

describe("scaleEncodeToSinkWants", () => {
    it("scales down to what viewers want", () => {
        expect(scaleEncodeToSinkWants(size(1920, 1080), 1280 * 720)).toEqual(size(1280, 720));
    });

    it("keeps the size when viewers want at least as much", () => {
        expect(scaleEncodeToSinkWants(size(1280, 720), 1920 * 1080)).toEqual(size(1280, 720));
    });

    it.each([
        ["16:9", size(1920, 1080)],
        ["ultrawide", size(4096, 1152)],
        ["ultrawide at the limit", size(1280, 360)],
        ["odd window", size(1746, 1386)],
        ["portrait window", size(700, 1400)]
    ])("never leaves the hardware encoder's range for a tiny %s viewer", (_name, encode) => {
        const scaled = scaleEncodeToSinkWants(encode, 160 * 90);

        expect(scaled.height).toBeGreaterThanOrEqual(360);
        expect(scaled.width % 2).toBe(0);
        expect(scaled.height % 2).toBe(0);
        expect(scaled.width / scaled.height).toBeCloseTo(encode.width / encode.height, 1);
    });

    it("does not enlarge a share that is already below the limit", () => {
        expect(scaleEncodeToSinkWants(size(600, 200), 160 * 90)).toEqual(size(600, 200));
    });
});

describe("getMaxCaptureSize", () => {
    it("caps source resolution at the hardware encoder's limit", () => {
        expect(getMaxCaptureSize(0)).toEqual({ width: 4096, height: 4096 });
    });

    it("fits a chosen resolution to 16:9", () => {
        expect(getMaxCaptureSize(1080)).toEqual({ width: 1920, height: 1080 });
    });
});
