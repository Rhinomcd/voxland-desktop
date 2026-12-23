/*
 * Vesktop, a desktop app aiming to give you a snappier Discord Experience
 * Copyright (c) 2026 Vendicated and Vesktop contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Chromium sends H.264 frames under 360 lines, or with an odd side, to the CPU encoder
const MIN_HARDWARE_HEIGHT = 360;
// H.264 hardware encoders reject anything larger
const MAX_HARDWARE_EDGE = 4096;

export interface Size {
    width: number;
    height: number;
}

export function getMaxCaptureSize(resolution: number): Size {
    if (!resolution) return { width: MAX_HARDWARE_EDGE, height: MAX_HARDWARE_EDGE };
    return { width: Math.min(Math.round((resolution * 16) / 9), MAX_HARDWARE_EDGE), height: resolution };
}

export function scaleToPixelCount<T extends Size>(size: T, pixelCount: number): T {
    const scale = Math.sqrt(pixelCount / (size.width * size.height));
    if (!(scale > 0 && scale < 1)) return size;
    return { ...size, width: size.width * scale, height: size.height * scale };
}

/**
 * Returns the scaleResolutionDownBy closest to `scale` that a hardware encoder accepts for this source.
 * WebRTC divides both sides by the scale and rounds to the nearest pixel, so an odd source needs one above 1.
 */
export function toHardwareScale({ width, height }: Size, scale: number): number {
    if (height < MIN_HARDWARE_HEIGHT) return scale;
    if (scale <= 1 && width % 2 === 0 && height % 2 === 0) return 1;

    const wanted = Math.max(height / Math.max(scale, 1), MIN_HARDWARE_HEIGHT);
    const nearest = Math.round(wanted / 2) * 2;
    for (let distance = 0; distance < height; distance += 2) {
        for (const scaledHeight of [nearest + distance, nearest - distance]) {
            if (scaledHeight > height || scaledHeight < MIN_HARDWARE_HEIGHT) continue;

            const scaledWidth = Math.round((width * scaledHeight) / height / 2) * 2;
            const lowest = Math.max(height / (scaledHeight + 0.5), width / (scaledWidth + 0.5), 1);
            const highest = Math.min(height / (scaledHeight - 0.5), width / (scaledWidth - 0.5));
            if (highest - lowest > 1e-6) return (lowest + highest) / 2;
        }
    }
    return scale;
}
