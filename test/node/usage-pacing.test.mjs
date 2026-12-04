import assert from "node:assert/strict";
import test from "node:test";

import { isShortWindow } from "../../home/dot_pi/private_agent/extensions/model-alias/usage-pacing.js";

test("short windows are identified by gauge class", () => {
  for (const id of ["five_hour", "rolling", "primary"]) assert.equal(isShortWindow(id), true);
  for (const id of ["seven_day", "weekly", "secondary", "monthly", "spend", "seven_day_opus", "nonsense"]) assert.equal(isShortWindow(id), false);
});
