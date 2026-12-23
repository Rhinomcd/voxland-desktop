/*
 * Vesktop, a desktop app aiming to give you a snappier Discord Experience
 * Copyright (c) 2026 Vendicated and Vesktop contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { describe, expect, it } from "vite-plus/test";

import { getMaxCaptureSize, scaleToPixelCount, toHardwareScale } from "./encodeSize";

function encodedSize(width: number, height: number, scale: number) {
    return { width: Math.round(width / scale), height: Math.round(height / scale) };
}

describe("toHardwareScale", () => {
    it.each([
        [2541, 1386],
        [2540, 1385],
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

    it("leaves an even source at full size", () => {
        expect(toHardwareScale({ width: 2832, height: 1386 }, 1)).toBe(1);
    });

    it("trims an odd source by a few pixels", () => {
        const { width, height } = encodedSize(2541, 1386, toHardwareScale({ width: 2541, height: 1386 }, 1));

        expect(width).toBeGreaterThanOrEqual(2536);
        expect(height).toBeGreaterThanOrEqual(1382);
    });

    it("leaves sources that are too short for the hardware encoder alone", () => {
        expect(toHardwareScale({ width: 1280, height: 300 }, 2)).toBe(2);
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
