/*
 * Vesktop, a desktop app aiming to give you a snappier Discord Experience
 * Copyright (c) 2026 Vendicated and Vesktop contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// Chromium hands H.264 frames under 360 lines to the CPU encoder. WebRTC rounds the
// size we ask for down a few lines, so stay above that.
export const MIN_HARDWARE_HEIGHT = 368;
// H.264 hardware encoders reject anything larger
export const MAX_HARDWARE_EDGE = 4096;

export interface EncodeSize {
    width: number;
    height: number;
    framerate: number;
}

export function getMaxCaptureSize(resolution: number) {
    if (!resolution) return { width: MAX_HARDWARE_EDGE, height: MAX_HARDWARE_EDGE };
    return { width: Math.min(Math.round((resolution * 16) / 9), MAX_HARDWARE_EDGE), height: resolution };
}

export function scaleEncodeToSinkWants(encode: EncodeSize, sinkPixelCount: number): EncodeSize {
    const wantedScale = Math.sqrt(sinkPixelCount / (encode.width * encode.height));
    if (!(wantedScale > 0 && wantedScale < 1)) return encode;

    const scale = Math.max(wantedScale, Math.min(1, MIN_HARDWARE_HEIGHT / encode.height));
    if (scale === 1) return encode;

    const landscape = encode.width >= encode.height;
    const shortEdge = Math.min(encode.width, encode.height);
    const scaledShortEdge = Math.max(2, Math.floor((shortEdge * scale) / 2) * 2);
    const longEdge = Math.max(encode.width, encode.height);
    const idealLongEdge = (scaledShortEdge * longEdge) / shortEdge;

    // Discord sends only the pixel count. WebRTC fits that area back to the capture
    // aspect ratio, so check which even dimension survives that second rounding.
    const lowerEven = Math.floor(idealLongEdge / 2) * 2;
    const projectedLongEdge = Math.round(Math.sqrt(idealLongEdge * lowerEven));
    const scaledLongEdge = projectedLongEdge === lowerEven ? lowerEven : lowerEven + 2;

    return {
        ...encode,
        width: landscape ? scaledLongEdge : scaledShortEdge,
        height: landscape ? scaledShortEdge : scaledLongEdge
    };
}
