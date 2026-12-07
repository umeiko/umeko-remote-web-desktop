import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

test('real Guacamole mouse and touch events forward movement, clicks and wheel with display scaling', () => {
  const context = vm.createContext({ window: {}, navigator: { userAgent: '' } });
  vm.runInContext(readFileSync(new URL('../vendor/guacamole-common.js', import.meta.url), 'utf8'), context);
  vm.runInContext(readFileSync(new URL('../web/input.js', import.meta.url), 'utf8'), context);
  const Guacamole = context.Guacamole;
  for (const input of ['mouse', 'touch']) {
    const source = new Guacamole.Mouse.Event.Target();
    const sent = [];
    let focused = 0;
    const cleanup = context.window.UmekoRemoteInput.bindPointer(source, {
      sendMouseState(state, applyScale) { sent.push({ ...state, applyScale }); },
    }, () => focused++);
    source.move({ x: 320, y: 240 });
    source.press('left'); source.release('left');
    source.press('right'); source.release('right');
    source.press('up'); source.release('up');
    assert.equal(sent.length, 7, `${input}: each event must be registered separately`);
    assert.equal(sent[0].x, 320); assert.equal(sent[0].y, 240);
    assert.ok(sent.every((value) => value.applyScale === true));
    assert.equal(sent[1].left, true); assert.equal(sent[2].left, false);
    assert.equal(sent[3].right, true); assert.equal(sent[4].right, false);
    assert.equal(sent[5].up, true); assert.equal(sent[6].up, false);
    assert.equal(focused, 3, 'pressing a button focuses keyboard input');
    cleanup();
    const count = sent.length;
    source.move({ x: 40, y: 50 });
    assert.equal(sent.length, count, 'closed connections must not receive pointer events');
  }
});

test('full-width keys and IME commits are inserted once without intercepting ordinary keys', () => {
  const context = vm.createContext({ window: {}, setTimeout, clearTimeout });
  vm.runInContext(readFileSync(new URL('../web/input.js', import.meta.url), 'utf8'), context);
  const target = () => ({
    value: '',
    listeners: new Map(),
    addEventListener(name, listener) { this.listeners.set(name, listener); },
    emit(name, detail = {}) {
      const event = {
        target: this, defaultPrevented: false, stopped: false, getModifierState: () => false,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() { this.stopped = true; },
        stopImmediatePropagation() { this.stopped = true; },
        ...detail,
      };
      this.listeners.get(name)(event);
      return event;
    },
  });
  const display = target();
  const input = target();
  const sent = [];
  const reset = context.window.UmekoRemoteInput.bindText(display, input, (text) => { sent.push(text); return true; });
  const key = (type, options) => display.emit(type, { target: input, code: 'Comma', ...options });
  assert.equal(key('keydown', { key: ',' }).stopped, false);
  assert.equal(key('keydown', { key: '，', ctrlKey: true }).stopped, false);
  assert.equal(key('keydown', { key: '，' }).defaultPrevented, true);
  assert.equal(key('keypress', { key: '，' }).stopped, true);
  assert.equal(key('keyup', { key: ',' }).stopped, true);
  assert.equal(key('keyup', { key: ',' }).stopped, false);
  input.emit('compositionstart');
  input.emit('input', { data: '候选', isComposing: true });
  assert.equal(key('keydown', { key: '，', isComposing: true }).stopped, false);
  input.emit('compositionend', { data: '你好。' });
  input.emit('input', { data: '你好。' });
  input.emit('input', { data: '！' });
  input.emit('compositionstart');
  reset();
  assert.equal(key('keydown', { key: '「' }).stopped, true);
  assert.deepEqual(sent, ['，', '你好。', '！', '「']);
  reset();
});

test('inserting text uses the remote clipboard and leaves the browser clipboard alone', () => {
  const sent = [];
  const context = vm.createContext({
    AbortController, TextEncoder, Blob, setTimeout, clearTimeout,
    document: new EventTarget(), window: new EventTarget(),
    navigator: { clipboard: { writeText() { assert.fail('Should not write to the browser clipboard'); } } },
    Guacamole: {
      StringWriter: class {
        sendText(text) { sent.push(text); }
        sendEnd() { sent.push('end'); }
      },
    },
  });
  vm.runInContext(readFileSync(new URL('../web/clipboard.js', import.meta.url), 'utf8'), context);
  const bridge = context.UmekoRemoteClipboard.bind({
    display: new EventTarget(), ready: () => true,
    client: {
      createClipboardStream() { sent.push('clipboard'); },
      sendKeyEvent(pressed, keysym) { sent.push([pressed, keysym]); },
    },
    resetKeys() { sent.push('reset'); },
  });
  assert.equal(bridge.paste('【好！】'), true);
  assert.deepEqual(sent, ['clipboard', '【好！】', 'end', 'reset', [1, 0xffe3], [1, 0x76], [0, 0x76], [0, 0xffe3]]);
  bridge.close();
});
