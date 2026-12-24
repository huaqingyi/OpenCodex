import test from 'node:test';
import assert from 'node:assert/strict';
import { previewTarget } from '../src/enhancements/private-preview/links.mjs';

// 保留前端路由和文件名中的转义，外部链接继续走原生交互。
test('已配置的回环端口保留查询、中文路径和锚点', () => {
  for (const host of ['localhost', '127.0.0.1', '[::1]']) {
    assert.deepEqual(previewTarget('http://' + host + ':5173/卡片%20A?x=1&y=2#part', [5173]),
      { port: 5173, path: '/%E5%8D%A1%E7%89%87%20A?x=1&y=2#part' });
  }
  assert.deepEqual(previewTarget('http://localhost:5173', [5173]), { port: 5173, path: '/' });
});

test('未配置端口、其他来源和保留路径不拦截', () => {
  for (const url of ['http://localhost:5174', 'https://localhost:5173', 'file:///tmp/file',
    'http://localhost:5173@elsewhere.test/', 'http://localhost.example:5173/',
    'http://127.1:5173/', 'http://localhost:5173//elsewhere.test',
    'http://localhost:5173/.opencodex/accept', 'http://[::1]:5173/\\elsewhere.test']) {
    assert.equal(previewTarget(url, [5173]), null, url);
  }
});
