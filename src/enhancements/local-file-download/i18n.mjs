import { createI18n } from '../../i18n.mjs';

// 同一语义键对应简体中文和英文文案。
export const messages = {
  'enhancements.localFileDownload.title': ["本地文件链接下载", "Download linked local files"],
  'enhancements.localFileDownload.description': ["手机轻点、电脑右键聊天文件链接，可预览或下载到当前设备", "Tap or right-click a chat file to preview or download it."],
  'enhancements.localFileDownload.menu.download': ["下载文件", "Download file"],
  'enhancements.localFileDownload.menu.linkActions': ["链接操作", "Link actions"],
  'enhancements.localFileDownload.menu.actions': ["文件操作", "File actions"],
};

export const { t, localize, setMessage } = createI18n(messages);
