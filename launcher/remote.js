import { $, element, button } from './dom.js';
import { t } from './i18n.js';

// SSH 读取系统配置。界面只保存域名和端口，不读取私钥。
export function remoteFields() {
  const rows = $('preview-rows');
  const add = $('preview-add');
  const web = $('remote-domain');
  const ssh = $('remote-ssh');
  const isolated = $('remote-isolated');
  function sync() {
    web.required = !!ssh.value.trim();
    for (const node of rows.querySelectorAll('[data-domain]')) node.required = !!web.value.trim();
    add.disabled = rows.childElementCount >= 8;
  }
  function append(mapping = {}) {
    const row = element('div', 'preview-row');
    const port = (label, value, placeholder) => {
      const input = element('input');
      Object.assign(input, { type: 'number', min: '1024', max: '65535', required: true, value: value ?? '', placeholder });
      input.setAttribute('aria-label', t(label));
      return input;
    };
    const host = element('input');
    host.value = mapping.domain || '';
    host.placeholder = 'preview.example.com';
    host.setAttribute('aria-label', t('launcher.remote.previewDomain'));
    host.dataset.domain = '';
    const remove = button('', () => { row.remove(); sync(); }, 'trash', 'icon-button small');
    remove.setAttribute('aria-label', t('launcher.remote.remove'));
    remove.type = 'button';
    row.append(port('launcher.remote.local', mapping.target, '5173'),
      port('launcher.remote.listen', mapping.listen, '29449'), host, remove);
    rows.append(row);
    sync();
  }
  add.onclick = () => append();
  web.oninput = ssh.oninput = sync;
  return {
    load(instance) {
      const access = instance?.privateAccess ?? {};
      isolated.checked = !!access.isolatedWindow;
      isolated.closest('label').hidden = instance?.kind !== 'daily' || !/Mac/.test(navigator.platform);
      web.value = access.domain || '';
      ssh.value = access.sshHost || '';
      rows.replaceChildren();
      for (const item of access.previews ?? []) append(item);
      $('remote-settings').open = Boolean(ssh.value || web.value || isolated.checked || rows.childElementCount);
      sync();
    },
    read() {
      const previews = Array.from(rows.children, row => {
        const [target, listen, domain] = row.querySelectorAll('input');
        return { target: target.valueAsNumber, listen: listen.valueAsNumber, domain: domain.value.trim().toLowerCase() };
      });
      return { sshHost: ssh.value.trim(), domain: web.value.trim().toLowerCase(), isolatedWindow: isolated.checked, previews };
    }
  };
}
