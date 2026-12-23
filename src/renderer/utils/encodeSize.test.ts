/*
 * Vesktop, a desktop app aiming to give you a snappier Discord Experience
 * Copyright (c) 2026 Vendicated and Vesktop contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { describe, expect, it } from "vite-plus/test";

import { getMaxCaptureSize, scaleToPixelCount, toHardwareScale } from "./encodeSize";

function encodedSize(width: number, height: number, scale: number) {
    const even = (side: number) => Math.floor(side / 2) * 2;
    return { width: Math.round(even(width) / scale), height: Math.round(even(height) / scale) };
}

describe("toHardwareScale", () => {
    it.each([
        [2541, 1386],
        [2832, 1386],
        [1919, 1079],
        [1047, 1080],
        [1003, 777],
        [4096, 1152],
        [701, 1399]
    ])("gives a size the hardware encoder accepts for %ix%i", (width, height) => {
        for (let scale = 1; scale < 12; scale += 0.0137) {
            const encoded = encodedSize(width, height, toHardwareScale({ width, height }, scale));

            expect(encoded.width % 2).toBe(0);
            expect(encoded.height % 2).toBe(0);
            expect(encoded.height).toBeGreaterThanOrEqual(360);
        }
    });

    it("stays close to the wanted scale", () => {
        expect(encodedSize(1920, 1080, toHardwareScale({ width: 1920, height: 1080 }, 1.5))).toEqual({
            width: 1280,
            height: 720
        });
    });

    it("leaves full size and short sources unscaled", () => {
        expect(toHardwareScale({ width: 2541, height: 1386 }, 1)).toBe(1);
        expect(toHardwareScale({ width: 1280, height: 360 }, 2)).toBe(1);
    });
});

describe("scaleToPixelCount", () => {
    it("scales down to what viewers want", () => {
        const { width, height } = scaleToPixelCount({ width: 1920, height: 1080 }, 1280 * 720);

        expect(width).toBeCloseTo(1280);
        expect(height).toBeCloseTo(720);
    });

    it("keeps the size when viewers want at least as much", () => {
        expect(scaleToPixelCount({ width: 1280, height: 720 }, 1920 * 1080)).toEqual({ width: 1280, height: 720 });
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
