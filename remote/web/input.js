'use strict';
// onEach registers each Guacamole event separately. on(array, callback) would
// instead subscribe to a single comma-joined name, silently dropping all input.
window.UmekoRemoteInput = {
  bindPointer(source, client, focus) {
    const types = ['mousedown', 'mousemove', 'mouseup'];
    const forward = (event) => {
      event.preventDefault();
      if (event.type === 'mousedown') focus();
      client.sendMouseState(event.state, true);
    };
    source.onEach(types, forward);
    return () => {
      source.reset();
      source.offEach(types, forward);
    };
  },
  bindText(display, input, pasteText) {
    const punctuation = /^[\u2014\u2018\u2019\u201c\u201d\u2026\u3000-\u3030\ufe10-\ufe1f\ufe30-\ufe6f\uff01-\uff0f\uff1a-\uff20\uff3b-\uff40\uff5b-\uff65\uffe0-\uffe6]$/u;
    const consumed = new Set();
    const keyId = (event) => event.code || event.key;
    let composing = false;
    let lastCommit = null;
    let clearCommit;

    function resetCommit() {
      clearTimeout(clearCommit);
      lastCommit = null;
    }

    display.addEventListener('keydown', (event) => {
      if (event.target !== input || event.defaultPrevented || event.isComposing || composing) return;
      resetCommit();
      if (event.metaKey || (event.ctrlKey && !event.getModifierState('AltGraph')) || !punctuation.test(event.key)) return;
      if (!pasteText(event.key)) return;
      consumed.add(keyId(event));
      event.preventDefault();
      event.stopImmediatePropagation();
    }, true);

    for (const type of ['keypress', 'keyup']) {
      display.addEventListener(type, (event) => {
        if (event.target !== input || !consumed.has(keyId(event))) return;
        if (type === 'keyup') consumed.delete(keyId(event));
        event.preventDefault();
        event.stopImmediatePropagation();
      }, true);
    }

    input.addEventListener('compositionstart', (event) => {
      event.stopPropagation();
      resetCommit();
      composing = true;
    });
    input.addEventListener('compositionend', (event) => {
      event.stopPropagation();
      composing = false;
      input.value = '';
      if (!event.data || !pasteText(event.data)) return;
      lastCommit = event.data;
      // Some IMEs also emit an input event for the same committed text.
      clearCommit = setTimeout(resetCommit, 0);
    });
    input.addEventListener('input', (event) => {
      event.stopPropagation();
      if (composing || event.isComposing) return;
      const text = event.data || input.value;
      input.value = '';
      if (text && text !== lastCommit) pasteText(text);
      resetCommit();
    });
    return () => {
      consumed.clear();
      composing = false;
      resetCommit();
      input.value = '';
    };
  },
};
