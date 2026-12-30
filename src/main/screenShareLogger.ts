/*
 * Vesktop, a desktop app aiming to give you a snappier Discord Experience
 * Copyright (c) 2026 Vendicated and Vesktop contributors
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { join } from "path";

import { DATA_DIR } from "./constants";
import { createScreenShareLogger } from "./utils/screenShareLog";

export const screenShareLog = createScreenShareLogger({ dir: join(DATA_DIR, "logs") });
