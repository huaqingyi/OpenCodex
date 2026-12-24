import assert from 'node:assert/strict';
import test from 'node:test';
import { loadModule, settle } from './fixtures/module.mjs';

test('费率后台读取等待可用界面，旧版响应不能覆盖新配置，重连复用已下载版本', async () => {
  let ready;
  const rendered = [], requests = [];
  const { module } = await loadModule('../../src/browser/web-settings.mjs', {
    fetch: url => new Promise(resolve => requests.push({url, reply: rates =>
      resolve({ok: true, async json() { return {rates}; }})}))
  });
  const client = module.webSettings({update: value => rendered.push(value)},
    new Promise(resolve => { ready = resolve; }));
  const old = {tokenPriceVersion:'a'.repeat(64)}, current = {tokenPriceVersion:'b'.repeat(64)};
  client.update(old);
  await settle();
  assert.equal(requests.length, 0);
  ready();
  await settle();
  client.update(current);
  client.update({ ...current, lang:'en' });
  await settle();
  assert.equal(requests.length, 2);
  requests[1].reply({new:true});
  await settle();
  requests[0].reply({old:true});
  await settle();
  assert.equal(rendered.at(-1).lang, 'en');
  assert.equal(rendered.at(-1).tokenPrices.rates.new, true);
  client.update(current);
  assert.equal(rendered.at(-1).tokenPrices.rates.new, true);
  assert.equal(requests.length, 2);
  client.dispose();
});
