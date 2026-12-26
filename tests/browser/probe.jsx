import * as React from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { TerminalPane, XTERM_CSS, initialTerminalView } from "@probe/surface/TerminalPane.tsx";
import { Terminal } from "@xterm/xterm";
import { Workbench } from "@probe/ui/Workbench.tsx";
import { Settings, defaults, Prompt } from "@probe/ui/Panels.tsx";
import css from "@probe/ui/workbench.css";
import { hexOf, colorLuminance } from "@probe/surface/terminal-tools.ts";
// Return synthetic UI measurements and a synthetic launcher request only.
const style = document.createElement("style");
style.textContent = css + "\n" + XTERM_CSS;
document.head.append(style);
const host = document.getElementById("fixture");
host.className = "hd-work";
const result = {};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn) => {
  for (let i = 0; i < 250; i++) {
    if (fn()) return;
    await sleep(12);
  }
  throw Error("timeout");
};
let vt,
  options,
  start,
  oscAgrees = false,
  ready = false,
  sent = [],
  lastDisplay,
  packetSizes = [],
  pixels = [];
const root = createRoot(host);
const original = Terminal.prototype.open;
Terminal.prototype.open = function (...args) {
  vt = this;
  return original.apply(this, args);
};
const attach = async (_, o) => {
  options = o;
  await new Promise((r) => (start = r));
  return {
    focus() {},
    resize() {
      sent.push("resize");
    },
    input(b, automatic) {
      if (automatic) {
        if (new TextDecoder().decode(b).includes("11;rgb:1111/1111/1111")) oscAgrees = true;
        return;
      }
      packetSizes.push(b.length);
      if (vt._core.coreMouseService.activeEncoding === "SGR_PIXELS") {
        const match = /^\x1b\[<\d+;(\d+);(\d+)M/.exec(new TextDecoder().decode(b));
        if (match) pixels.push([Number(match[1]), Number(match[2])]);
      }
    },
    facts(d) {
      lastDisplay = d;
      sent.push(d.bg);
    },
    detach() {},
  };
};
const render = async (theme, ratio, visible = true, extra = {}, focused = false) => {
  host.dataset.theme = theme;
  host.style.display = visible ? "flex" : "none";
  root.render(
    <TerminalPane
      address="t1"
      focused={focused}
      visible={visible}
      settings={{ theme, minimumContrastRatio: ratio, ...extra }}
      attach={attach}
      onStatus={(_, s) => (ready = s === "ready")}
    />,
  );
  await sleep(90);
};
const readRow = (n) => {
  const el = host.querySelector(".xterm-rows")?.children[n]?.children[0];
  if (!el) return null;
  const s = getComputedStyle(el),
    fg = hexOf(s.color, "#000000"),
    bg = hexOf(s.backgroundColor, "#000000");
  const a = colorLuminance(fg),
    b = colorLuminance(bg);
  return { fg, bg, ratio: +((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)).toFixed(2) };
};
const data = async (bytes) => {
  const y = vt.buffer.active.cursorY;
  await options.onData(new TextEncoder().encode(bytes));
  await until(() => vt.buffer.active.cursorY > y);
  if (y !== 7)
    await until(() =>
      host.querySelector(".xterm-rows")?.children[y]?.children[0]?.textContent?.trim(),
    );
  await sleep(50);
};
// A line editor redraws a shorter history entry by moving up a known number
// of rows. An extra wrap makes that relative cursor movement miss the prompt.
async function gridProbe() {
  const arrows = [];
  const sizes = [];
  let viewer,
    release,
    peerCols,
    attached = false;
  const attach = async (_, o) => {
    viewer = o;
    peerCols = o.cols;
    await new Promise((done) => (release = done));
    return {
      input(bytes, automatic) {
        if (automatic) return;
        const up = bytes[2] === 65,
          down = bytes[2] === 66;
        const valid = bytes.length === 3 && bytes[0] === 27 && bytes[1] === 91 && (up || down);
        arrows.push(valid && (up ? 1 : -1));
        if (valid) {
          // Switch between a multiline entry with two soft wraps and a short entry.
          const edit = up
            ? "\r\x1b[40C\x1b[J" +
              "A".repeat(13) +
              "\r\n" +
              "B".repeat(2 * peerCols + 3) +
              "\r\nCCCC"
            : "\r\x1b[4A\x1b[40C\x1b[JZZ";
          void o.onData(new TextEncoder().encode(edit));
        }
      },
      detach() {},
      resize(cols, rows) {
        sizes.push([cols, rows]);
        peerCols = cols;
      },
    };
  };
  const show = (visible) => {
    host.style.display = visible ? "flex" : "none";
    flushSync(() =>
      root.render(
        <TerminalPane
          key="grid"
          address="grid"
          attach={attach}
          visible={visible}
          focused={visible}
          onStatus={(_, phase) => (attached = phase === "ready")}
        />,
      ),
    );
  };
  const redraw = (width) =>
    new TextEncoder().encode(
      "\x1b[2J\x1b[H" +
        "P".repeat(40) +
        "A".repeat(13) +
        "\r\n" +
        "B".repeat(width - 5) +
        "\r\nCCCC" +
        "\r\x1b[2A\x1b[40C\x1b[JZZ",
    );
  const clean = () => {
    const b = vt.buffer.active;
    return (
      b.cursorY === 0 &&
      b.cursorX === 42 &&
      b.getLine(b.baseY).translateToString(true) === "P".repeat(40) + "ZZ" &&
      b.getLine(b.baseY + 1).translateToString(true).length === 0
    );
  };
  host.style.width = "1400px";
  show(false);
  await sleep(100);
  const deferred = !viewer;
  show(true);
  await until(() => !!release);
  const wide = peerCols;
  const measured = wide > 100 && viewer.rows > 0 && wide === vt.cols;
  const early = redraw(wide);
  // Split both the relative motion and erase sequences across transport frames.
  for (let i = 0; i < early.length; i += 3) await viewer.onData(early.subarray(i, i + 3));
  host.style.width = "920px";
  await sleep(150);
  release();
  await until(() => attached && vt.cols < wide && vt.cols === peerCols);
  await sleep(100);
  result.grid = { deferred, measured, handshake: clean(), attachSizes: sizes.length };
  // xterm must not expose a narrower grid while the peer still uses the old one.
  let disagreed = false;
  const listener = vt.onResize(({ cols }) => {
    disagreed ||= peerCols !== cols;
  });
  host.style.width = "1400px";
  await until(() => vt.cols === wide && peerCols === wide);
  result.grid.synced = !disagreed;
  listener.dispose();
  show(false);
  await until(() => !host.clientWidth && document.activeElement !== vt.textarea);
  sizes.length = 0;
  host.style.width = "920px";
  await viewer.onData(redraw(wide));
  show(true);
  await until(() => vt.cols < wide && peerCols === vt.cols);
  await sleep(100);
  result.grid.hidden = clean();
  result.grid.restoreSizes = sizes.length;
  // Another attached client can change the PTY without resizing this DOM node.
  show(false);
  await until(() => document.activeElement !== vt.textarea);
  await sleep(60);
  peerCols = wide;
  show(true);
  await until(() => document.activeElement === vt.textarea);
  await sleep(100);
  result.grid.refocus = peerCols === vt.cols;
  peerCols = wide;
  host
    .querySelector(".hd-term-host")
    .dispatchEvent(
      new PointerEvent("pointerdown", { button: 0, pointerType: "mouse", bubbles: true }),
    );
  result.grid.reclaim = peerCols === vt.cols;
  const before = sizes.length;
  for (const w of [1080, 1180, 1300, 1400]) {
    host.style.width = w + "px";
    await sleep(24);
  }
  await until(() => vt.cols === wide && peerCols === wide);
  await sleep(100);
  result.grid.coalesced = sizes.length - before === 1;
  await viewer.onData(new TextEncoder().encode("\x1b[2J\x1b[H" + "P".repeat(40) + "ZZ"));
  await until(clean);
  const key = (name, keyCode) => {
    for (const type of ["keydown", "keyup"]) {
      vt.textarea.dispatchEvent(
        new KeyboardEvent(type, {
          key: name,
          code: name,
          keyCode,
          which: keyCode,
          bubbles: true,
          cancelable: true,
        }),
      );
    }
  };
  key("ArrowUp", 38);
  await sleep(100);
  result.grid.multiline = vt.buffer.active.cursorY === 4 && vt.buffer.active.cursorX === 4;
  key("ArrowDown", 40);
  for (let i = 0; i < 20; i++) {
    key("ArrowUp", 38);
    key("ArrowDown", 40);
  }
  await sleep(150);
  result.grid.arrowKeys = arrows.length === 42 && arrows.every((a, i) => a === (i % 2 ? -1 : 1));
  result.grid.history = clean();
}
async function launcherProbe() {
  sessionStorage.setItem("herdr.connected", "true");
  let commits = 0,
    streams = 0;
  const launches = [];
  const api = {
    async call(method, r) {
      if (method === "docGet") return { version: 1, value: { spaces: [] } };
      if (method === "machines") return { machines: [] };
      if (method === "installedAgents") return [];
      if (method === "run") {
        launches.push(r);
        return "fixture";
      }
      if (method === "docSet") return { version: 1 + ++commits };
      return {};
    },
    async stream(method, _, signal) {
      return {
        dispose() {},
        async *[Symbol.asyncIterator]() {
          streams++;
          try {
            yield method === "watch" ? { seq: 1, docs: true, terminals: [] } : { ready: true };
            if (!signal.aborted)
              await new Promise((done) => signal.addEventListener("abort", done, { once: true }));
          } finally {
            streams--;
          }
        },
      };
    },
    async attach() {
      return { input() {}, detach() {}, resize() {} };
    },
  };
  const styles = () => document.querySelectorAll("style[data-herdr-workbench]");
  const view = (key) => <Workbench key={key} api={api} />;
  root.render(
    <>
      {view(1)}
      {view(2)}
    </>,
  );
  await until(() => styles().length === 2 && streams === 4);
  const second = styles()[1];
  root.render(
    <>
      {null}
      {view(2)}
    </>,
  );
  await until(() => styles().length === 1 && streams === 2);
  result.keptSibling = styles()[0] === second;
  const action = () => host.querySelector(".hd-empty-canvas .hd-primary:enabled");
  await until(action);
  action().click();
  await until(() => host.querySelector("dialog[open] #hd-launch-folder"));
  const folder = host.querySelector("#hd-launch-folder");
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(
    folder,
    "/fixture/project",
  );
  folder.dispatchEvent(new Event("input", { bubbles: true }));
  folder.form.requestSubmit();
  await until(() => commits && !host.querySelector("dialog[open]"));
  result.launchRequests = launches;
  result.commits = commits;
  root.render(null);
  await until(() => !styles().length && streams === 0);
  sessionStorage.removeItem("herdr.connected");
}

async function run() {
  result.emptyLaunch = initialTerminalView(host, { theme: "paper-light" }, "space");
  await render("soft-dark");
  await until(() => !!options);
  await render("paper-light");
  start();
  await until(() => ready);
  await sleep(410);
  result.attach = {
    initial: options.display?.bg,
    now: vt.options.theme.background,
    updates: [...sent],
  };
  result.autoLight = vt.options.minimumContrastRatio;
  await render("paper-light", 1);
  result.explicitOne = vt.options.minimumContrastRatio;
  await render("paper-light", undefined, true, { softenDarkBackgrounds: true });
  const seq = "\x1b[38;2;248;248;242;48;2;50;50;50m";
  await data(seq + "A\r\n");
  result.light = readRow(0);
  result.raw = vt.buffer.active.getLine(0).getCell(0).getBgColor();
  await render("soft-dark");
  await data("B\r\n" + seq + "C\r\n");
  result.autoDark = vt.options.minimumContrastRatio;
  result.dark = [readRow(0), readRow(1), readRow(2)];
  await render("paper-light", undefined, true, { softenDarkBackgrounds: true });
  await data(seq + "D\r\n");
  result.returnLight = [readRow(2), readRow(3)];
  sent.length = 0;
  await render("paper-light", 1, false);
  await render("soft-dark", 1, false);
  await render("soft-dark");
  await sleep(130);
  result.hiddenUpdates = [...sent];
  await render("paper-light");
  await data("\x1b]11;#111111\x07" + seq + "E\r\n");
  result.launchDuringOsc = initialTerminalView(host, { theme: "paper-light" }, "tab");
  result.osc11 = {
    viewport: hexOf(
      getComputedStyle(host.querySelector(".xterm-viewport")).backgroundColor,
      "unknown",
    ),
    sent: sent.at(-1),
    options: vt.options.theme.background,
    surface: vt._core._themeService.colors.background.css,
    ratio: vt.options.minimumContrastRatio,
    cell: readRow(4),
  };
  await data("\x1b]111\x07\x1b[0;38;2;230;230;230;48;2;50;50;50m\u2580\r\n");
  result.block = readRow(5);
  await data("\x1b[0;38;2;248;248;242;48;2;50;50;50;7mF\r\n");
  result.inverse = readRow(6);
  await data("\x1b[0;38;2;48;2;4;58;2;5;6;7m\u{10eeee}\r\n");
  const c = vt.buffer.active.getLine(7).getCell(0);
  result.kittyAfterReset = c.hasExtendedAttrs() ? c.extended.underlineColor & 0xffffff : 0;
  const colors = vt._core._themeService.colors;
  result.effectiveBg = colors.background.css;
  await render("paper-light", 2.2);
  result.explicitOther = vt.options.minimumContrastRatio;
  await render("paper-light", 1);
  await data("\x1b[0m\x1b[38;2;10;20;30;48;2;50;50;50mG\r\n");
  result.darkFg = readRow(8);
  await data("\x1b[0m\x1b[38;2;248;248;242;48;2;20;20;20mH\r\n");
  await data("\x1b[0m\x1b[38;2;248;248;242;48;2;82;82;82mI\r\n");
  result.shades = [readRow(9), readRow(10)];
  await render("paper-light", undefined, true, { softenDarkBackgrounds: true });
  result.softened = [readRow(9), readRow(10), readRow(5), readRow(6)];
  await render("paper-light", 1, true, { softenDarkBackgrounds: true });
  result.manualOne = readRow(0);
  await data("\x1b[0m\x1b[38;2;248;248;242;48;2;50;50;50mJ\r\n");
  await render("soft-dark");
  await sleep(100);
  result.darkAgain = readRow(11);
  await render("follow-dsh");
  await sleep(90);
  result.followRatios = [vt.options.minimumContrastRatio];
  document.body.setAttribute("data-ds-dark-theme", "");
  document.body.style.setProperty("--dsw-alias-bg-base", "#111111");
  await sleep(130);
  result.followRatios.push(vt.options.minimumContrastRatio);
  document.body.removeAttribute("data-ds-dark-theme");
  document.body.style.removeProperty("--dsw-alias-bg-base");
  await sleep(130);
  result.followRatios.push(vt.options.minimumContrastRatio);
  await render("paper-light", 1);
  await data("\x1b[0m\x1b[48;2;50;50;50mK\r\n");
  result.noExplicitFg = readRow(12);
  await data("\x1b[0;30;107mL\r\n");
  result.ansiText = readRow(13);
  await data("\x1b[0;30;107m\u2580\r\n");
  result.ansiBlock = readRow(14);
  await data("\x1b[0;97;40mM\r\n");
  result.ansiOpposite = readRow(15);
  await data("\x1b[0;48;5;236mN\r\n");
  result.paletteDark = readRow(16);
  await data("\x1b[0;38;2;248;248;242;48:2::50:50:50mO\r\n");
  result.colonBg = readRow(17);
  await render("paper-light");
  result.onlyContrast = {
    white: readRow(0),
    block: readRow(5),
    noExplicitFg: readRow(12),
    ansiText: readRow(13),
    ansiBlock: readRow(14),
    paletteDark: readRow(16),
  };
  await render("paper-light", 1);
  const ctrl = async (s) => {
    await options.onData(new TextEncoder().encode(s));
    await sleep(100);
  };
  const wheel = async (col) => {
    packetSizes = [];
    const el = host.querySelector(".hd-term-host");
    const r = host.querySelector(".xterm-screen").getBoundingClientRect(),
      y = Math.round((3.5 * r.height) / vt.rows),
      x = Math.round(((col - 0.5) * r.width) / vt.cols);
    el.dispatchEvent(
      new WheelEvent("wheel", {
        deltaY: 2,
        deltaMode: 1,
        clientX: r.left + x,
        clientY: r.top + y,
        cancelable: true,
        bubbles: true,
      }),
    );
    await sleep(305);
    return { col, x, y, packetSizes, encoding: vt._core.coreMouseService.activeEncoding };
  };
  host.style.width = "1400px";
  await sleep(200);
  await ctrl("\x1b[?1000h");
  result.wheel = [vt.cols, await wheel(50), await wheel(96), await wheel(110)];
  await ctrl("\x1b[?1016h");
  result.pixelWheel = [await wheel(50), pixels];
  await ctrl("\x1b[?1016l\x1b[?1000l");
  let count = 0;
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: async () => {
        count++;
      },
    },
  });
  await render("paper-light", 1, false);
  await ctrl("\x1b]52;c;QQ==\x07");
  await sleep(210);
  result.hiddenClipboard = count;
  await render("paper-light", 1, false, { clipboardWrite: false });
  await ctrl("\x1b]52;c;QQ==\x07");
  await sleep(210);
  result.clipboardWithOptOut = count - result.hiddenClipboard;
  await render("paper-light", 1, true);
  await ctrl("\x1b]52;c;QQ==\x07");
  result.unfocusedClipboard = count;
  await render("paper-light", 1, false);
  await options.onData(new TextEncoder().encode("\x1b]52;c;QQ==\x07"));
  await render("paper-light", 1, true, {}, true);
  await until(() => document.activeElement === vt.textarea);
  result.delayedClipboard = count;
  await render("paper-light", 1, true, {}, false);
  await ctrl("\x1b]52;c;QQ==");
  await render("paper-light", 1, true, {}, true);
  await ctrl("\x07");
  result.splitClipboard = count;
  await ctrl("\x1b]52;c;QQ==\x07");
  result.focusedClipboard = count;
  // Keep the terminal mounted and receiving data while an interactive close is pending.
  const shell = document.createElement("div");
  host.after(shell);
  const prompt = createRoot(shell);
  const answers = [];
  const answer = (value) => {
    answers.push(value);
    prompt.render(null);
  };
  result.closeDialogs = [];
  for (const action of ["cancel", "escape", "confirm"]) {
    vt.focus();
    await until(() => document.activeElement === vt.textarea);
    prompt.render(<Prompt text="Close pane?" answer={answer} />);
    await until(() => shell.querySelector("dialog[open]"));
    await ctrl("\x1b]52;c;QQ==\x07");
    const cancel = shell.querySelector(".hd-dialog-footer button[type=button]");
    const safeFocus = document.activeElement === cancel;
    if (action === "cancel") cancel.click();
    if (action === "escape")
      shell.querySelector("dialog").dispatchEvent(new Event("cancel", { cancelable: true }));
    if (action === "confirm") shell.querySelector("button.hd-danger").click();
    await until(() => !shell.querySelector("dialog"));
    result.closeDialogs.push([safeFocus, document.activeElement === vt.textarea]);
  }
  result.closeAnswers = answers;
  result.modalClipboard = count - result.focusedClipboard;
  prompt.render(<Prompt text="Rename" initial="test" answer={() => prompt.render(null)} />);
  await until(() => shell.querySelector("dialog[open]"));
  const input = shell.querySelector("input");
  result.renameFocused =
    document.activeElement === input &&
    input.selectionStart === 0 &&
    input.selectionEnd === input.value.length;
  shell.querySelector(".hd-dialog-footer button[type=button]").click();
  await until(() => !shell.querySelector("dialog"));
  prompt.unmount();
  shell.remove();
  await render("paper-light", 1, true, { clipboardWrite: false }, true);
  await ctrl("\x1b]52;c;QQ==\x07");
  result.disabledClipboard = count - result.focusedClipboard;
  // A transparent RGBA pixel lets us sample the real virtual placement background.
  await ctrl(
    "\x1b[H\x1b_Ga=T,f=32,s=1,v=1,i=7,p=2,U=1,c=1,r=1,q=2;AAAAAA==\x1b\\\x1b[0;38;5;7;41;58;5;2m\u{10eeee}\x1b[0m",
  );
  const canvas = () => host.querySelector(".xterm-screen > canvas");
  await until(() => canvas());
  const red = () =>
    "#" +
    Array.from(canvas().getContext("2d").getImageData(2, 2, 1, 1).data.slice(0, 3), (x) =>
      x.toString(16).padStart(2, "0"),
    ).join("");
  result.red = [red()];
  await ctrl("\x1b]4;1;#223344\x07");
  result.red.push(red());
  await ctrl("\x1b]104;1\x07");
  result.red.push(red());
  await ctrl("\x1b_Ga=d,d=I,i=7\x1b\\");
  await until(() => !canvas());
  sent.length = 0;
  await ctrl("\x1b]11;#111111\x07");
  await ctrl("\x1b]11;?\x07");
  result.queryReportsOscBg = oscAgrees;
  host.style.width = "900px";
  await sleep(250);
  result.oscResize = { bg: vt._core._themeService.colors.background.css, facts: [...sent] };
  await ctrl("\x1b]111\x07");
  result.reset = sent.at(-1);
  await ctrl("\x1b]10;#234567\x07\x1b]12;#345678\x07");
  result.oscForeground = [lastDisplay.fg, lastDisplay.cursor];
  await ctrl("\x1b]110\x07\x1b]112\x07");
  result.resetForeground = [lastDisplay.fg, lastDisplay.cursor];
  const originalCell = lastDisplay.cell;
  await render("paper-light", undefined, false, { fontSize: 18 });
  await render("paper-light", undefined, true, { fontSize: 18 });
  await until(() => lastDisplay.cell[1] > originalCell[1]);
  result.fontRestored = lastDisplay.cell[1] > originalCell[1];
  await render("paper-light");
  const cacheSize = () =>
    Object.values(vt._core._themeService.colors.contrastCache._color._data).reduce(
      (n, b) => n + Object.keys(b).length,
      0,
    );
  result.pairs = [cacheSize()];
  for (let i = 0; i < 36; i++) {
    let msg = "\x1b[0m\x1b[H";
    for (let k = 0; k < 1000; k++) {
      const v = 1000 * i + k;
      msg += "\x1b[38;2;" + (v >> 8) + ";" + (v & 255) + ";130mX";
    }
    await ctrl(msg);
    result.pairs.push(cacheSize());
  }
  await ctrl("\x1b[2J\x1b[3J");
  result.afterClear = cacheSize();
  await render("soft-dark");
  await sleep(100);
  result.afterTheme = cacheSize();
  await render("paper-light", undefined, true, { softenDarkBackgrounds: true });
  await ctrl("\x1b[H\x1b[2J\x1b[3J" + seq + "X\x1b[0m" + "\r\n".repeat(vt.rows + 3));
  result.historyLength = vt.buffer.active.baseY;
  vt.scrollToTop();
  await until(() => vt.buffer.active.viewportY === 0 && readRow(0)?.bg === result.light.bg);
  await render("warm-dark");
  result.historyDark = readRow(0);
  await render("paper-light", undefined, true, { softenDarkBackgrounds: true });
  result.historyLight = readRow(0);
  result.historyRaw = vt.buffer.active.getLine(0).getCell(0).getBgColor();
  result.historyPosition = vt.buffer.active.viewportY;
  await gridProbe();

  // Use the actual settings controls after the terminal checks. Only the
  // manual mode should expose a numeric minimum, including an explicit 1.
  let prefs = defaults();
  function update(next) {
    prefs = next;
    root.render(<Settings prefs={prefs} set={update} />);
  }
  update(prefs);
  const switches = () => host.querySelectorAll('.hd-settings-pane input[role="switch"]');
  const manual = () => host.querySelector('.hd-settings-pane input[type="range"][max="21"]');
  await until(() => switches().length >= 2);
  result.settings = [switches()[0].checked, !!manual()];
  switches()[0].click();
  await until(() => manual());
  result.settings.push(manual().value);
  switches()[1].click();
  await until(() => prefs.softenDarkBackgrounds);
  switches()[0].click();
  await until(() => !manual());
  result.settings.push(prefs.minimumContrastRatio === undefined, prefs.softenDarkBackgrounds);
  await launcherProbe();
}
run()
  .catch((e) => {
    result.error = e.name;
    result.trace = e.stack.split("\n").slice(1, 3);
  })
  .finally(() => {
    Terminal.prototype.open = original;
    root.unmount();
    host.remove();
    return fetch("/result", { method: "POST", body: JSON.stringify(result) });
  });
