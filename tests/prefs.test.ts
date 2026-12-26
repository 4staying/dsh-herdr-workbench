import { test } from "vitest";
import assert from "node:assert/strict";
import { cleanPrefs, defaults } from "../src/frontend/model/prefs.ts";

test("untrusted stored preferences keep defaults for wrong types and out-of-range values", () => {
  const base = defaults();
  for (const raw of [
    null,
    42,
    "x",
    [],
    { zoom: "2" },
    { zoom: NaN },
    { zoom: 0 },
    { zoom: 99 },
    { fontSize: -4 },
    { lineHeight: 0.1 },
    { fontWeight: 50 },
    { alerts: "yes" },
    { theme: "neon-invalid" },
    { theme: 123 },
    { touchBar: "always" },
    { touchBar: 123 },
    { mobileChrome: "drawer" },
    { mobileChrome: 99 },
    { keys: "nope" },
    { keys: { global: 5 } },
  ]) {
    const p = cleanPrefs(raw);
    assert.equal(p.theme, base.theme);
    assert.equal(p.touchBar, base.touchBar);
    assert.equal(p.mobileChrome, base.mobileChrome);
    assert.ok(p.zoom >= 0.5 && p.zoom <= 3, `zoom ${p.zoom}`);
    assert.ok(p.fontSize! >= 7 && p.fontSize! <= 60);
    assert.ok(p.lineHeight! >= 1 && p.lineHeight! <= 2);
    assert.equal(typeof p.alerts, "boolean");
    assert.deepEqual(Object.keys(p.keys).sort(), Object.keys(base.keys).sort());
  }
});

test("valid stored values are preserved and the key map is validated", () => {
  const keys = {
    ...defaults().keys,
    global: { ...defaults().keys.global, "ctrl-shift-y": "tab.new" },
  };
  const p = cleanPrefs({
    theme: "warm-dark",
    touchBar: "on",
    mobileChrome: "floating",
    zoom: 1.4,
    fontSize: 18,
    lineHeight: 1.2,
    fontWeight: 600,
    fontWeightBold: 800,
    scrollSpeed: 2,
    cellWidth: 1.1,
    alerts: true,
    sounds: false,
    copyOnSelect: false,
    clipboardWrite: false,
    paneScrollbars: false,
    fontFamily: "JetBrains Mono",
    keys,
  });
  assert.equal(p.theme, "warm-dark");
  assert.equal(p.touchBar, "on");
  assert.equal(p.mobileChrome, "floating");
  assert.equal(p.zoom, 1.4);
  assert.equal(p.fontSize, 18);
  assert.equal(p.fontWeight, 600);
  assert.equal(p.alerts, true);
  assert.equal(p.sounds, false);
  assert.equal(p.keys.global["ctrl-shift-y"], "tab.new");
  assert.equal(p.fontFamily, "JetBrains Mono");
  const local = cleanPrefs({
    keys: {
      ...keys,
      global: {
        ...keys.global,
        "ctrl-shift-y": { command: "layout.resize", args: { id: "sidebar", px: 320 } },
      },
    },
  });
  assert.deepEqual(local.keys.global["ctrl-shift-y"], {
    command: "layout.resize",
    args: { id: "sidebar", px: 320 },
  });
});

test("automatic contrast is distinct from explicit 1 and survives a preferences round trip", () => {
  assert.equal(defaults().minimumContrastRatio, undefined);
  assert.equal(
    cleanPrefs({ minimumContrastRatio: "1", softenDarkBackgrounds: "true" }).softenDarkBackgrounds,
    false,
  );
  for (const ratio of [undefined, 1, 2.2, 4.5]) {
    const restored = cleanPrefs(
      JSON.parse(
        JSON.stringify({ ...defaults(), minimumContrastRatio: ratio, softenDarkBackgrounds: true }),
      ),
    );
    assert.equal(restored.minimumContrastRatio, ratio);
    assert.equal(restored.softenDarkBackgrounds, true);
  }
});
