import assert from "node:assert/strict";
import test from "node:test";

import { DEFAULT_PACING_SETTINGS, isShortWindow, usagePace } from "../../home/dot_pi/private_agent/extensions/model-alias/usage-pacing.js";

test("short windows are identified by gauge class", () => {
  for (const id of ["five_hour", "rolling", "primary"]) assert.equal(isShortWindow(id), true);
  for (const id of ["seven_day", "weekly", "secondary", "monthly", "spend", "seven_day_opus", "nonsense"]) assert.equal(isShortWindow(id), false);
});

test("the monthly gauge assumes a 30-day window and says so", () => {
  const window = { id: "monthly", usedPercent: 33, capturedAt: -296_000_000, resetsAt: 1_000_000_000 };
  const pace = usagePace(window, { provider: "opencode-go", capturedAt: -296_000_000 }, -296_000_000, 95, DEFAULT_PACING_SETTINGS);
  assert.equal(pace.startsAt, 1_000_000_000 - 2_592_000_000);
  assert.equal(pace.assumption, "assumes a 30-day window");
  assert.equal(Math.round(pace.projectedPercent), 66);
  assert.equal(pace.overPace, false);
});
