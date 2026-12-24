import { matchesThread } from './startup-layout.mjs';

// 草稿只留在本页。完整会话就绪后由用户转入原生编辑器，绝不自动提交或覆盖已有内容。
export function startupDraft(panel, label, path, options, refresh, leave) {
  const find = key => panel.querySelector('[data-' + key + ']');
  const writing = find('writing'), input = find('draft'), actions = find('actions');
  const copy = find('copy'), move = find('move'), back = find('return'), note = find('note');
  const same = () => location.pathname === path && !new URLSearchParams(location.search).has('oc_path');
  let revoked = false;
  const matches = node => !revoked && same() && matchesThread(path, node);
  const active = () => !writing.hidden && (document.activeElement === input || input.value.length > 0);
  // 用户正在本页输入时，阻止桌面自动聚焦抢走输入目标。仅在同一帧的焦点交接中恢复。
  input.addEventListener('blur', event => {
    if (event.relatedTarget?.closest?.('[data-codex-composer-root]') && !done && !writing.hidden) {
      queueMicrotask(() => {
        if (!options.signal.aborted && document.activeElement === event.relatedTarget && !done)
          input.focus({ preventScroll: true });
      });
    }
  }, options);
  const empty = node => node?.isConnected && node.isContentEditable &&
    !node.textContent.trim() && !node.querySelector('[contenteditable=false],img,video') &&
    node.getBoundingClientRect().width > 0;
  let editor, feedback = '', done = false;
  const title = label('先写草稿，加载后转入输入框', 'Write a draft while Codex loads');
  input.placeholder = title;
  input.setAttribute('aria-label', title);
  move.textContent = label('转入输入框', 'Move to composer');
  copy.textContent = label('复制', 'Copy');
  back.textContent = label('返回会话', 'Return to chat');
  input.addEventListener('input', () => { feedback = ''; refresh(); }, options);
  input.addEventListener('focus', () => {
    refresh();
    requestAnimationFrame(() => input.scrollIntoView({ block: 'nearest' }));
  }, options);
  input.addEventListener('blur', () => {
    if (!input.value) queueMicrotask(refresh);
  }, options);
  // 避免原生快捷键或回车在录入时触发会话动作。
  for (const type of ['keydown', 'keyup', 'keypress', 'paste']) {
    input.addEventListener(type, event => event.stopPropagation(), options);
  }
  addEventListener('beforeunload', event => {
    if (input.value && !done) { event.preventDefault(); event.returnValue = true; }
  }, options);
  copy.onclick = async () => {
    try {
      const value = input.value;
      await navigator.clipboard.writeText(value);
      if (value !== input.value) return;
      feedback = label('草稿已复制，可以返回会话粘贴。', 'Draft copied. Paste it in the chat.');
      back.hidden = false;
    } catch {
      input.focus();
      input.select();
      feedback = label('已选中草稿，请手动复制。', 'Draft selected. Copy it manually.');
    }
    refresh();
  };
  back.onclick = () => {
    done = true;
    input.value = '';
    writing.hidden = true;
    refresh();
  };
  move.onclick = () => {
    // 复核目标和输入状态，保留未成功交接的文字。只走编辑器的原生文本输入，避免模拟按键。
    if (!matches(editor) || !empty(editor) || !input.value) return refresh();
    const value = input.value;
    const target = editor;
    try {
      target.setAttribute('data-oc-draft-focus', '');
      try { target.focus({ preventScroll: true }); }
      finally { target.removeAttribute('data-oc-draft-focus'); }
      if (document.activeElement !== target || !matches(target) || !empty(target)) throw Error();
      if (!document.execCommand('insertText', false, value)) throw Error();
      if (target.innerText.replace(/\r|\n/g, '') !== value.replace(/\r|\n/g, '')) throw Error();
      done = true;
      input.value = '';
      writing.hidden = true;
      leave();
    } catch {
      feedback = label('请核对输入框，草稿已保留。可复制后粘贴。', 'Check the composer. Your draft is still here to copy.');
    }
    refresh();
  };
  return {
    active,
    revoke() {
      revoked = true;
      editor = null;
      if (!input.value) writing.hidden = true;
    },
    enable() { if (!done && !revoked && same()) writing.hidden = false; },
    update(target) {
      editor = target && matches(target) ? target : null;
      const editing = active();
      panel.toggleAttribute('data-writing-active', editing);
      actions.hidden = !input.value;
      move.hidden = !input.value || !empty(editor);
      if (!feedback) back.hidden = true;
      const hint = feedback || (!same() || revoked || (target && !editor)
        ? label('会话已切换，请复制草稿。', 'Chat changed. Copy this draft.')
        : !target ? label('草稿仅保留在此页，尚未发送。', 'Draft on this page only. Nothing sent.')
        : move.hidden ? label('输入框已有内容，请复制草稿。', 'Composer occupied. Copy this draft.')
        : label('转入后可继续修改，再手动发送。', 'Review the text in Codex before sending.'));
      if (note.textContent !== hint) note.textContent = hint;
      return editing;
    }
  };
}
