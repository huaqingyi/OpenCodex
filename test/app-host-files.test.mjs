import assert from 'node:assert/strict';
import test from 'node:test';
import { createBindings } from '../src/browser/app-host/bindings.mjs';
import { pageServices } from '../src/browser/app-host/runtime.mjs';

test('本机文件函数和普通工作区方法在重连后都只调用一次，保留字节与读取限制', async () => {
  class Target {}
  class Stub extends Target {}
  const runtime = { Target, Stub };
  const request = { path: '/example.txt', maxBytes: 2 };
  const calls = [];
  const connect = version => ({
    // RPC 的 Stub 既可能指向函数，也可能指向带方法的对象。
    readLocalWorkspaceFileBytes: Object.setPrototypeOf(async options => {
      calls.push([version, options]);
      return { bytes: new Uint8Array([version, 255]) };
    }, Stub.prototype),
    workspaceFiles: Object.assign(new Stub(), { inspect: () => version })
  });
  let current = connect(1);
  const bindings = createBindings(runtime, async () => current);
  const page = pageServices(runtime, current, bindings);
  const read = page.readLocalWorkspaceFileBytes;
  assert.deepEqual((await read(request)).bytes, new Uint8Array([1, 255]));
  current = connect(2);
  await bindings.restore(current);
  assert.deepEqual((await read(request)).bytes, new Uint8Array([2, 255]));
  assert.equal(await page.workspaceFiles.inspect(request), 2);
  assert.deepEqual(calls, [[1, request], [2, request]]);
  assert.equal(pageServices(runtime, { readLocalWorkspaceFileBytes: null }, bindings).readLocalWorkspaceFileBytes, null);
  bindings.dispose();
});
